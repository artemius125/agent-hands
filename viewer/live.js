// Agent Hands live: живой просмотр и управление через CDP-скринкаст.
//
// Отличия от viewer.js:
//   * кадры идут потоком по WebSocket (Page.startScreencast), а не опросом jpeg раз в 700 мс;
//   * движения мыши передаются на каждое событие (до 60 Гц), а не только в момент клика;
//   * клавиатура настоящая: keyDown/keyUp с key/code/keyCode/modifiers, Tab, Backspace,
//     стрелки — всё, что нужно для логина и 2FA;
//   * никакой эмуляции: ни Emulation.*, ни Runtime.enable, ни подмены UA. Ввод идёт через
//     Input.dispatch*, страница видит isTrusted=true.
//
// Запуск: CDP_URL=http://127.0.0.1:9223 node viewer/live.js [port]
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { WebSocketServer } = require('ws');

const CDP = process.env.CDP_URL || 'http://127.0.0.1:9222';
const PORT = Number(process.argv[2] || process.env.VIEWER_PORT || 8099);
const BIND = process.env.VIEWER_BIND || '127.0.0.1';
const STATE = process.env.VIEWER_STATE || '/tmp/agent-hands-viewer.json';
const TTL_MS = Number(process.env.VIEWER_TTL || 15 * 60 * 1000);
const IDLE_MS = Number(process.env.VIEWER_IDLE || 30000);
const QUALITY = Math.max(20, Math.min(90, Number(process.env.VIEWER_QUALITY || 55)));
const MAX_W = Number(process.env.VIEWER_MAX_WIDTH || 1920);
const MAX_H = Number(process.env.VIEWER_MAX_HEIGHT || 1200);

// Пресеты «картинка ↔ плавность». Меняются на лету: перезапуск скринкаста.
const PRESETS = {
  hd: { quality: 55, maxWidth: 1920, maxHeight: 1200 },
  balance: { quality: 42, maxWidth: 1600, maxHeight: 1000 },
  fast: { quality: 42, maxWidth: 1280, maxHeight: 800 }
};
let cast = { ...PRESETS.hd };
if (process.env.VIEWER_PRESET && PRESETS[process.env.VIEWER_PRESET]) cast = { ...PRESETS[process.env.VIEWER_PRESET] };

let token = crypto.randomBytes(24).toString('base64url');
let tokenUsed = false;
let client = null;
let lastSeen = Date.now();
let revokedAt = null;
let deadline = Date.now() + TTL_MS;
const adminKey = crypto.randomBytes(24).toString('base64url');

let cdp = null;          // { ws, send, on }
let session = null;      // { sessionId, targetId }
let currentTarget = null;
let lastSize = { w: 0, h: 0 };
const sockets = new Set(); // ws-клиенты браузера пользователя

function writeState(extra = {}) {
  const s = {
    token, adminKey, port: PORT, bind: BIND,
    url: `http://127.0.0.1:${PORT}/?t=${token}`,
    client: !!client, revoked: !!revokedAt, ...extra
  };
  try { fs.writeFileSync(STATE, JSON.stringify(s, null, 1), { mode: 0o600 }); } catch { /* подсказка, не критично */ }
  return s;
}

// ---------- CDP ----------
async function connectCDP() {
  if (cdp) return cdp;
  const ver = await (await fetch(CDP + '/json/version')).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP connect failed')); });
  const waiters = new Map();
  const listeners = new Set();
  let seq = 0;

  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq;
    waiters.set(id, res);
    try { ws.send(JSON.stringify({ id, method, params, sessionId })); } catch (e) { waiters.delete(id); return rej(e); }
    setTimeout(() => { if (waiters.delete(id)) rej(new Error('CDP timeout: ' + method)); }, 10000);
  });

  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiters.has(m.id)) { const w = waiters.get(m.id); waiters.delete(m.id); return w(m); }
    if (m.method) for (const l of listeners) { try { l(m); } catch { /* не падаем из-за одного обработчика */ } }
  };
  ws.onclose = () => { cdp = null; session = null; };

  cdp = { ws, send, on: (f) => { listeners.add(f); return () => listeners.delete(f); } };
  cdp.on((m) => {
    if (m.method !== 'Page.screencastFrame') return;
    if (!session || m.sessionId !== session.sessionId) return;
    const meta = m.params.metadata || {};
    if (meta.deviceWidth && (meta.deviceWidth !== lastSize.w || meta.deviceHeight !== lastSize.h)) {
      lastSize = { w: meta.deviceWidth, h: meta.deviceHeight };
      sendJson({ t: 'size', w: lastSize.w, h: lastSize.h });
    }
    const buf = Buffer.from(m.params.data, 'base64');
    for (const s of sockets) {
      // кадры не копим: сеть/клиент не успевают — лучше пропустить, чем раздувать буфер
      if (s.bufferedAmount < 1.5e6) s.send(buf, { binary: true });
    }
    cdp.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, session.sessionId).catch(() => {});
  });
  return cdp;
}

async function listPages() {
  const list = await (await fetch(CDP + '/json/list')).json();
  return list.filter((t) => t.type === 'page' && !/^devtools/i.test(t.url));
}

async function startScreencast() {
  if (!session) return;
  const c = await connectCDP();
  await c.send('Page.startScreencast', {
    format: 'jpeg', quality: cast.quality, maxWidth: cast.maxWidth, maxHeight: cast.maxHeight, everyNthFrame: 1
  }, session.sessionId).catch(() => {});
}

async function attach(targetId) {
  const c = await connectCDP();
  if (session) await c.send('Page.stopScreencast', {}, session.sessionId).catch(() => {});
  const a = await c.send('Target.attachToTarget', { targetId, flatten: true });
  session = { sessionId: a.result.sessionId, targetId };
  currentTarget = targetId;
  await startScreencast();
  // активируем вкладку: фоновая в Brave троттлится, челленджи и видео в ней не живут
  await c.send('Target.activateTarget', { targetId }).catch(() => {});
}

async function pickPage() {
  const pages = await listPages();
  const hit = currentTarget && pages.find((t) => t.id === currentTarget);
  const good = pages.filter((t) => /^https?:/i.test(t.url));
  const page = hit || good[0] || pages[0];
  if (!page) throw new Error('нет вкладок');
  await attach(page.id);
}

function sendJson(obj) {
  const s = JSON.stringify(obj);
  for (const c of sockets) if (c.readyState === 1) c.send(s);
}

// ---------- ввод ----------
const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

async function onInput(msg) {
  if (!session) return;
  const c = await connectCDP();
  const sid = session.sessionId;
  const x = Math.max(0, Math.round(msg.x || 0));
  const y = Math.max(0, Math.round(msg.y || 0));
  const modifiers = Number(msg.mod || 0);

  if (msg.t === 'm') {
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers }, sid).catch(() => {});
    maybeCursor(x, y);
  } else if (msg.t === 'd' || msg.t === 'u') {
    await c.send('Input.dispatchMouseEvent', {
      type: msg.t === 'd' ? 'mousePressed' : 'mouseReleased',
      x, y, button: msg.button || 'left', clickCount: msg.clicks || 1, modifiers
    }, sid).catch(() => {});
  } else if (msg.t === 'w') {
    await c.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX: msg.dx || 0, deltaY: msg.dy || 0, modifiers
    }, sid).catch(() => {});
  } else if (msg.t === 'k') {
    const down = msg.phase === 'down';
    const text = down && typeof msg.text === 'string' && msg.text.length ? msg.text : undefined;
    const p = {
      type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
      key: msg.key || '',
      code: msg.code || '',
      windowsVirtualKeyCode: Number(msg.kc) || 0,
      nativeVirtualKeyCode: Number(msg.kc) || 0,
      modifiers
    };
    if (text) { p.text = text; p.unmodifiedText = text; }
    await c.send('Input.dispatchKeyEvent', p, sid).catch(() => {});
  } else if (msg.t === 'paste') {
    await c.send('Input.insertText', { text: String(msg.text || '') }, sid).catch(() => {});
  }
}

// Стиль курсора как у страницы: над ссылкой — рука, над полем — текстовый.
let cursorBusy = false;
let cursorLast = 0;
async function maybeCursor(x, y) {
  const now = Date.now();
  if (cursorBusy || now - cursorLast < 150) return;
  cursorBusy = true;
  cursorLast = now;
  try {
    const c = await connectCDP();
    if (!session) return;
    const r = await c.send('Runtime.evaluate', {
      expression: `(function(){try{var e=document.elementFromPoint(${x},${y})||document.body;return getComputedStyle(e).cursor||'auto'}catch(_){return 'auto'}})()`,
      returnByValue: true
    }, session.sessionId);
    const v = r.result?.result?.value;
    if (typeof v === 'string' && v) sendJson({ t: 'cur', v });
  } catch { /* курсор — украшение */ }
  finally { cursorBusy = false; }
}

// ---------- страница ----------
const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Hands</title>
<style>
 :root{color-scheme:dark}
 *{box-sizing:border-box}
 body{margin:0;background:#0f0f0f;color:#ddd;font:13px system-ui;display:flex;flex-direction:column;height:100vh;overflow:hidden}
 header{padding:6px 10px;background:#171717;border-bottom:1px solid #262626;display:flex;gap:10px;align-items:center;flex:0 0 auto}
 header b{color:#fff;font-size:13px}
 #u{color:#8a8a8a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
 #fps{color:#5aa469;font-variant-numeric:tabular-nums;min-width:64px;text-align:right}
 #tabs{display:flex;gap:6px;padding:5px 8px;background:#141414;border-bottom:1px solid #262626;overflow-x:auto;flex:0 0 auto}
 .tb{background:#1d1d1d;border:1px solid #2c2c2c;color:#bbb;border-radius:6px;padding:3px 9px;max-width:230px;
     overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;font:12px system-ui;flex:0 0 auto}
 .tb.on{background:#2d6cdf;border-color:#2d6cdf;color:#fff}
 #stage{flex:1 1 auto;display:flex;align-items:center;justify-content:center;background:#000;overflow:hidden;position:relative}
 canvas{max-width:100%;max-height:100%;display:block;outline:none;cursor:default}
 #hint{position:absolute;color:#777;font:13px system-ui;pointer-events:none}
 button{background:#1e1e1e;border:1px solid #333;color:#eee;border-radius:6px;padding:4px 9px;cursor:pointer;font:12px system-ui}
 select{background:#1e1e1e;border:1px solid #333;color:#eee;border-radius:6px;padding:4px 6px;font:12px system-ui;cursor:pointer}
 button:hover{background:#262626}
</style></head><body>
<header><b>Agent Hands</b><span id="u"></span><span id="fps">—</span>
<select id="q" title="Качество потока">
 <option value="hd">1080p, максимум деталей</option>
 <option value="balance">Баланс 1600</option>
 <option value="fast">Скорость 1280</option>
</select>
<button id="rl" title="Перезагрузить страницу">⟳ Reload</button>
<button id="done">Готово</button></header>
<div id="tabs"></div>
<div id="stage"><canvas id="c" tabindex="0" width="1280" height="720"></canvas><div id="hint">нет кадров</div></div>
<script>
const cv=document.getElementById('c'), ctx=cv.getContext('2d',{alpha:false});
const uEl=document.getElementById('u'), fpsEl=document.getElementById('fps'), tabsEl=document.getElementById('tabs'), hint=document.getElementById('hint');
let ws=null, frames=0, t0=performance.now();

function send(o){ if(ws && ws.readyState===1) ws.send(JSON.stringify(o)); }

function connect(){
  ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
  ws.binaryType='blob';
  ws.onopen=()=>{ hint.textContent='подключено'; setInterval(()=>send({t:'ping'}),5000); };
  ws.onclose=()=>{ hint.textContent='соединение закрыто'; setTimeout(connect,1500); };
  ws.onmessage=onMessage;
}

let decoding=false, pending=null;
async function onMessage(ev){
  if(typeof ev.data==='string'){
    let m; try{ m=JSON.parse(ev.data); }catch(e){ return; }
    if(m.t==='size'){ cv.width=m.w; cv.height=m.h; hint.textContent=''; }
    else if(m.t==='tabs'){ renderTabs(m.tabs); }
    else if(m.t==='cur'){ cv.style.cursor=m.v; }
    else if(m.t==='url'){ uEl.textContent=m.v; }
    return;
  }
  // бинарный кадр: держим только последний, чтобы не копить задержку
  pending=ev.data;
  if(decoding) return;
  decoding=true;
  while(pending){
    const blob=pending; pending=null;
    try{
      const bmp=await createImageBitmap(blob);
      if(cv.width!==bmp.width || cv.height!==bmp.height){ cv.width=bmp.width; cv.height=bmp.height; }
      ctx.drawImage(bmp,0,0); bmp.close();
      frames++;
    }catch(e){}
  }
  decoding=false;
}

function renderTabs(tabs){
  tabsEl.innerHTML='';
  tabs.forEach((t,i)=>{
    const b=document.createElement('div');
    b.className='tb'+(t.current?' on':'');
    b.textContent=(i+1)+'. '+(t.title||t.url||'вкладка');
    b.title=t.url;
    b.onclick=()=>send({t:'tab',id:t.id});
    tabsEl.appendChild(b);
  });
}

setInterval(()=>{
  const now=performance.now();
  fpsEl.textContent=Math.round(frames*1000/(now-t0))+' fps';
  frames=0; t0=now;
},1000);

function pos(e){
  const r=cv.getBoundingClientRect();
  return {x:Math.round((e.clientX-r.left)*cv.width/r.width), y:Math.round((e.clientY-r.top)*cv.height/r.height)};
}
function mods(e){ return (e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0); }

// мышь: событие на каждое движение, но не чаще кадра
let pm=null, scheduled=false;
cv.addEventListener('mousemove',(e)=>{
  pm=pos(e);
  if(!scheduled){ scheduled=true; requestAnimationFrame(()=>{ scheduled=false; if(pm){ send({t:'m',x:pm.x,y:pm.y}); pm=null; } }); }
});
cv.addEventListener('mousedown',(e)=>{ cv.focus(); const p=pos(e); send({t:'d',x:p.x,y:p.y,button:['left','middle','right'][e.button]||'left',clicks:e.detail||1,mod:mods(e)}); e.preventDefault(); });
cv.addEventListener('mouseup',(e)=>{ const p=pos(e); send({t:'u',x:p.x,y:p.y,button:['left','middle','right'][e.button]||'left',clicks:e.detail||1,mod:mods(e)}); e.preventDefault(); });
cv.addEventListener('dblclick',(e)=>{ const p=pos(e); send({t:'d',x:p.x,y:p.y,button:'left',clicks:2,mod:mods(e)}); send({t:'u',x:p.x,y:p.y,button:'left',clicks:2,mod:mods(e)}); });
cv.addEventListener('contextmenu',(e)=>e.preventDefault());
cv.addEventListener('wheel',(e)=>{
  e.preventDefault();
  const k=e.deltaMode===1?40:(e.deltaMode===2?cv.height:1);
  const p=pos(e);
  send({t:'w',x:p.x,y:p.y,dx:Math.round(e.deltaX*k),dy:Math.round(e.deltaY*k),mod:mods(e)});
},{passive:false});

// клавиатура: настоящие keyDown/keyUp, иначе в поля логина ничего не попадёт
const TEXT_KEYS={Enter:'\\r'};
window.addEventListener('keydown',(e)=>{
  if(e.target && e.target.matches && e.target.matches('input,textarea')) return;
  let text;
  if(e.key.length===1) text=e.key;
  else if(TEXT_KEYS[e.key]) text=TEXT_KEYS[e.key];
  send({t:'k',phase:'down',key:e.key,code:e.code,kc:e.keyCode,mod:mods(e),text});
  if(['Tab','Backspace','ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' ','PageUp','PageDown','Home','End'].includes(e.key)) e.preventDefault();
},true);
window.addEventListener('keyup',(e)=>{
  if(e.target && e.target.matches && e.target.matches('input,textarea')) return;
  send({t:'k',phase:'up',key:e.key,code:e.code,kc:e.keyCode,mod:mods(e)});
},true);
window.addEventListener('paste',(e)=>{
  const t=(e.clipboardData||window.clipboardData).getData('text');
  if(t){ send({t:'paste',text:t}); e.preventDefault(); }
});

const qSel=document.getElementById('q');
const savedQ=localStorage.getItem('ah_q');
if(savedQ){ qSel.value=savedQ; send({t:'cast',preset:savedQ}); }
qSel.onchange=()=>{ localStorage.setItem('ah_q',qSel.value); send({t:'cast',preset:qSel.value}); };

document.getElementById('rl').onclick=()=>send({t:'reload'});
document.getElementById('done').onclick=async()=>{ await fetch('/done',{method:'POST'}); location.reload(); };

connect();
</script></body></html>`;

const cookieOf = (req) => (req.headers.cookie || '').split(';').map((s) => s.trim())
  .find((s) => s.startsWith('v='))?.slice(2);

function sameOrigin(req) {
  const o = req.headers.origin || '';
  return o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const sid = cookieOf(req);
  const alive = !revokedAt && Date.now() <= deadline;

  if (url.pathname === '/') {
    const given = url.searchParams.get('t');
    if (alive && client && sid === client) {
      lastSeen = Date.now();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(PAGE);
    }
    if (given) {
      if (!alive) { res.writeHead(410); return res.end('Доступ закрыт'); }
      if (tokenUsed || given !== token) { res.writeHead(410); return res.end('Ссылка уже использована'); }
      tokenUsed = true;
      client = crypto.randomBytes(12).toString('base64url');
      lastSeen = Date.now();
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'set-cookie': `v=${client}; HttpOnly; SameSite=Strict; Path=/`
      });
      return res.end(PAGE);
    }
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Нужна одноразовая ссылка');
  }

  if (url.pathname === '/revoke') {
    const local = req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::1';
    if (url.searchParams.get('k') !== adminKey && !local) { res.writeHead(403); return res.end(); }
    revokedAt = revokedAt || Date.now(); client = null;
    for (const s of sockets) { try { s.close(); } catch { /* уже закрыт */ } }
    res.writeHead(200); return res.end('closed');
  }
  if (url.pathname === '/state') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      revoked: !!revokedAt, client: !!client, connected: sockets.size,
      ttl_left: Math.max(0, deadline - Date.now()), target: currentTarget, size: lastSize
    }));
  }
  if (url.pathname === '/done' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
    revokedAt = revokedAt || Date.now(); client = null;
    for (const s of sockets) { try { s.close(); } catch { /* уже закрыт */ } }
    res.writeHead(204); return res.end();
  }
  res.writeHead(404); res.end();
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, sock, head) => {
  const url = new URL(req.url, 'http://x');
  const alive = !revokedAt && Date.now() <= deadline;
  const sid = cookieOf(req);
  if (url.pathname !== '/ws' || !alive || !client || sid !== client) {
    sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return sock.destroy();
  }
  wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', async (ws) => {
  sockets.add(ws);
  lastSeen = Date.now();

  ws.on('message', async (raw, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    lastSeen = Date.now();
    try {
      if (m.t === 'ping') return;
      if (m.t === 'tab') {
        const pages = await listPages();
        if (!pages.some((p) => p.id === m.id)) return;
        await attach(m.id);
        await pushTabs();
        return;
      }
      if (m.t === 'cast') {
        if (PRESETS[m.preset]) cast = { ...PRESETS[m.preset] };
        else cast = {
          quality: Math.max(20, Math.min(90, Number(m.q) || cast.quality)),
          maxWidth: Math.max(640, Math.min(2560, Number(m.w) || cast.maxWidth)),
          maxHeight: Math.max(400, Math.min(1600, Number(m.h) || cast.maxHeight))
        };
        await startScreencast();
        return;
      }
      if (m.t === 'reload') {
        if (!session) return;
        const c = await connectCDP();
        await c.send('Page.reload', {}, session.sessionId).catch(() => {});
        return;
      }
      await onInput(m);
    } catch (e) { /* одно плохое событие не должно рвать сессию */ }
  });

  ws.on('close', () => sockets.delete(ws));

  try {
    if (!session) await pickPage();
    else await startScreencast();
    await pushTabs();
    if (session) {
      const c = await connectCDP();
      const r = await c.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, session.sessionId);
      if (r.result?.result?.value) sendJson({ t: 'url', v: r.result.result.value });
    }
  } catch (e) {
    console.error('viewer: не удалось подключиться к вкладке:', e.message);
  }
});

async function pushTabs() {
  try {
    const pages = await listPages();
    const tabs = pages.map((p) => ({ id: p.id, title: p.title, url: p.url, current: p.id === currentTarget }));
    sendJson({ t: 'tabs', tabs });
  } catch { /* CDP мигнул */ }
}

setInterval(() => {
  if (sockets.size) {
    pushTabs();
    if (session) {
      connectCDP().then((c) => c.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, session.sessionId))
        .then((r) => { const v = r?.result?.result?.value; if (v) sendJson({ t: 'url', v }); })
        .catch(() => {});
    }
  }
}, 3000);

setInterval(() => {
  if (client && !revokedAt && Date.now() - lastSeen > IDLE_MS) {
    revokedAt = Date.now(); client = null;
    for (const s of sockets) { try { s.close(); } catch { /* уже */ } }
    console.log('viewer: сессия закрыта по простою');
  }
}, 2000);

(async () => {
  await connectCDP().catch((e) => console.error('viewer: CDP пока недоступен:', e.message));
  setInterval(() => {
    if (revokedAt) return;
    if (!sockets.size) return;
    if (!session) pickPage().catch(() => {});
    else startScreencast().catch(() => {});
  }, 5000);
  server.listen(PORT, BIND, () => {
    const s = writeState({ cdp: CDP });
    console.log(`viewer: ${s.url}`);
    console.log(`viewer: отзыв  curl "http://127.0.0.1:${PORT}/revoke?k=${adminKey}"`);
  });
})();
