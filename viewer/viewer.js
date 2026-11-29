// Живой просмотр браузера агента: скриншот, клики, клавиатура.
// Доступ — одноразовая ссылка с токеном, одна сессия, TTL и закрытие по простою.
// Запуск: CDP_URL=http://127.0.0.1:9223 node viewer/viewer.js [port]
// Слушает только 127.0.0.1: доступ — через тот же SSH-туннель, что и CDP.
const { accessNotice } = require('./access-notice');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');

const CDP = process.env.CDP_URL || 'http://127.0.0.1:9222';
const PORT = Number(process.argv[2] || process.env.VIEWER_PORT || 8099);
const BIND = process.env.VIEWER_BIND || '127.0.0.1';
const STATE = process.env.VIEWER_STATE || '/tmp/agent-hands-viewer.json';
const TTL_MS = Number(process.env.VIEWER_TTL || 15 * 60 * 1000);
const IDLE_MS = Number(process.env.VIEWER_IDLE || 30000);
const RPC_TIMEOUT_MS = 10000;

let ws = null;
let sessionId = null;
let send = null;
let lastFrame = null;
let lastMeta = { url: '', title: '' };
let grabbing = false;
let currentTarget = null; // вкладка, которая показана в просмотрщике

let token = crypto.randomBytes(24).toString('base64url');
let tokenUsed = false;
let client = null;
let lastSeen = Date.now();
let revokedAt = null;
let deadline = Date.now() + TTL_MS;
const adminKey = crypto.randomBytes(24).toString('base64url');

function writeState(extra = {}) {
  const s = {
    token, adminKey, port: PORT, bind: BIND,
    url: `http://127.0.0.1:${PORT}/?t=${token}`,
    client: !!client, revoked: !!revokedAt, ...extra
  };
  try {
    fs.writeFileSync(STATE, JSON.stringify(s, null, 1), { mode: 0o600 });
  } catch { /* состояние — подсказка, не критично */ }
  return s;
}

async function connect() {
  if (ws) return;
  const ver = await (await fetch(CDP + '/json/version')).json();
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  const waiters = new Map();
  let id = 0;

  send = (method, params = {}, sid) => new Promise((resolve, reject) => {
    const i = ++id;
    const timer = setTimeout(() => {
      waiters.delete(i);
      reject(new Error('CDP timeout: ' + method));
    }, RPC_TIMEOUT_MS);
    waiters.set(i, { resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ id: i, method, params, sessionId: sid }));
    } catch (e) {
      clearTimeout(timer);
      waiters.delete(i);
      reject(e);
    }
  });

  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const w = waiters.get(m.id);
    if (w) {
      clearTimeout(w.timer);
      waiters.delete(m.id);
      w.resolve(m);
    }
  };
  ws.onclose = () => {
    ws = null; send = null; sessionId = null;
    for (const w of waiters.values()) {
      clearTimeout(w.timer);
      w.reject(new Error('CDP closed'));
    }
    waiters.clear();
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP connect failed'));
  });
}

async function listPages() {
  const list = await (await fetch(CDP + '/json/list')).json();
  return list.filter((t) => t.type === 'page' && !/^devtools/i.test(t.url));
}

async function attach(targetId) {
  const a = await send('Target.attachToTarget', { targetId, flatten: true });
  sessionId = a.result.sessionId;
  currentTarget = targetId;
  // активируем вкладку, иначе фоновая живёт в троттлинге и челленджи не проходятся
  await send('Target.activateTarget', { targetId }).catch(() => {});
}

async function pickPage() {
  const pages = await listPages();
  const hit = currentTarget && pages.find((t) => t.id === currentTarget);
  const good = pages.filter((t) => /^https?:/i.test(t.url));
  const page = hit || good[0] || pages.find((t) => !/^devtools/i.test(t.url)) || pages[0];
  if (!page) throw new Error('нет вкладок');
  await attach(page.id);
}

async function grab() {
  if (grabbing) return; // кадр не должен накладываться на предыдущий
  grabbing = true;
  try {
    await connect();
    if (!sessionId) await pickPage();
    const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 72, captureBeyondViewport: false }, sessionId);
    if (shot.result?.data) lastFrame = Buffer.from(shot.result.data, 'base64');
    const meta = await send('Runtime.evaluate', {
      expression: 'JSON.stringify({url:location.href,title:document.title,w:innerWidth,h:innerHeight})',
      returnByValue: true
    }, sessionId);
    if (meta.result?.result?.value) {
      const v = JSON.parse(meta.result.result.value);
      lastMeta = { url: v.url, title: v.title, viewport: { w: v.w, h: v.h } };
    }
  } catch (e) {
    if (process.env.VIEWER_DEBUG) console.error('viewer grab:', e.message);
    sessionId = null; // переподключимся на следующем тике
  } finally {
    grabbing = false;
  }
}

const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Agent Hands</title>
<style>
 body{margin:0;background:#111;color:#ddd;font:13px system-ui;display:flex;flex-direction:column;height:100vh}
 header{padding:8px 12px;background:#171717;border-bottom:1px solid #262626;display:flex;gap:12px;align-items:center}
 #u{color:#888;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
 #tabs{display:flex;gap:6px;padding:6px 10px;background:#141414;border-bottom:1px solid #262626;overflow-x:auto}
 .tb{background:#1d1d1d;border:1px solid #2c2c2c;color:#bbb;border-radius:6px 6px 0 0;padding:4px 10px;
     max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;font:12px system-ui}
 .tb.on{background:#2d6cdf;border-color:#2d6cdf;color:#fff}
 #v{flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative}
 #img{max-width:100%;max-height:100%;cursor:crosshair}
 input{background:#1e1e1e;border:1px solid #333;color:#eee;border-radius:6px;padding:4px 8px}
 #done{background:#2d6cdf;border:0;color:#fff;border-radius:6px;padding:6px 12px;cursor:pointer}
 #rl{background:#1e1e1e;border:1px solid #333;color:#eee;border-radius:6px;padding:5px 9px;cursor:pointer}
</style></head><body>
<header><b>Agent Hands</b><span id="u"></span>
<button id="rl" title="Перезагрузить страницу">⟳</button>
<input id="t" placeholder="текст + Enter" size="24">
<button id="done">Готово</button></header>
<div id="tabs"></div>
<div id="v"><img id="img" src="/frame.jpg"></div>
<script>
const img=document.getElementById('img'), u=document.getElementById('u'), tabsEl=document.getElementById('tabs');
async function tick(){
  try{
    const r=await fetch('/meta');
    if(r.status===410){document.body.innerHTML='<h2 style="padding:24px">Доступ закрыт агентом</h2>';return}
    const m=await r.json();
    u.textContent=(m.title||'')+' — '+(m.url||'');
    img.src='/frame.jpg?'+Date.now();
  }catch(e){}
  setTimeout(tick,700);
}
tick();
async function loadTabs(){
  try{
    const r=await fetch('/tabs');
    if(r.ok){
      const d=await r.json();
      tabsEl.innerHTML='';
      d.tabs.forEach((t,i)=>{
        const b=document.createElement('div');
        b.className='tb'+(t.current?' on':'');
        b.textContent=(i+1)+'. '+(t.title||t.url||'вкладка');
        b.title=t.url;
        b.onclick=()=>fetch('/tab?id='+encodeURIComponent(t.id),{method:'POST'});
        tabsEl.appendChild(b);
      });
    }
  }catch(e){}
  setTimeout(loadTabs,2500);
}
loadTabs();
document.getElementById('rl').onclick=()=>fetch('/reload',{method:'POST'});
img.addEventListener('click', async (e)=>{
  const r=img.getBoundingClientRect();
  await fetch('/click?x='+((e.clientX-r.left)/r.width)+'&y='+((e.clientY-r.top)/r.height),{method:'POST'});
});
img.addEventListener('wheel', async (e)=>{
  e.preventDefault();
  await fetch('/wheel?dy='+Math.round(e.deltaY),{method:'POST'});
},{passive:false});
document.getElementById('t').addEventListener('keydown', async (e)=>{
  if(e.key!=='Enter') return; e.preventDefault();
  await fetch('/type?text='+encodeURIComponent(e.target.value),{method:'POST'}); e.target.value='';
});
document.getElementById('done').addEventListener('click', async ()=>{
  await fetch('/done',{method:'POST'}); location.reload();
});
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
      if (revokedAt) return accessNotice(res, 410, 'Сеанс просмотра завершён');
      if (!alive) return accessNotice(res, 410, 'Срок действия ссылки истёк');
      if (given !== token) return accessNotice(res, 401, 'Ссылка недействительна');
      if (tokenUsed) return accessNotice(res, 410, 'Одноразовая ссылка уже использована');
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
    return accessNotice(res, 401, 'Для входа нужна одноразовая ссылка');
  }

  const authorized = alive && client && sid === client;
  if (authorized) lastSeen = Date.now();

  if (url.pathname === '/revoke') {
    const local = req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::1';
    if (url.searchParams.get('k') !== adminKey && !local) { res.writeHead(403); return res.end(); }
    revokedAt = revokedAt || Date.now(); client = null;
    res.writeHead(200); return res.end('closed');
  }
  if (url.pathname === '/state') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ revoked: !!revokedAt, client: !!client, ttl_left: Math.max(0, deadline - Date.now()) }));
  }

  if (!authorized) { res.writeHead(revokedAt ? 410 : 401); return res.end(); }

  if (url.pathname === '/done' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
    revokedAt = revokedAt || Date.now(); client = null;
    res.writeHead(204); return res.end();
  }
  if (url.pathname === '/frame.jpg') {
    if (!lastFrame) { res.writeHead(503); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
    return res.end(lastFrame);
  }
  if (url.pathname === '/meta') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(lastMeta));
  }
  if (url.pathname === '/tabs') {
    let pages = [];
    try { pages = await listPages(); } catch { /* CDP может мигнуть */ }
    const tabs = pages.map((t) => ({ id: t.id, title: t.title, url: t.url, current: t.id === currentTarget }));
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ tabs }));
  }
  if (url.pathname === '/tab' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
    if (!send) { res.writeHead(503); return res.end(); }
    const id = url.searchParams.get('id') || '';
    try {
      const pages = await listPages();
      if (!pages.some((t) => t.id === id)) { res.writeHead(404); return res.end(); }
      await attach(id);
      sessionId && (await grab());
      res.writeHead(204); return res.end();
    } catch (e) {
      res.writeHead(500); return res.end(String(e.message || e));
    }
  }
  if (url.pathname === '/reload' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
    if (!send) { res.writeHead(503); return res.end(); }
    await send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
    res.writeHead(204); return res.end();
  }
  if (url.pathname === '/wheel' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
    if (!send) { res.writeHead(503); return res.end(); }
    const vp = lastMeta.viewport || { w: 1600, h: 900 };
    const dy = Math.max(-1500, Math.min(1500, Number(url.searchParams.get('dy')) || 0));
    await send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: Math.round(vp.w / 2), y: Math.round(vp.h / 2), deltaX: 0, deltaY: dy
    }, sessionId).catch(() => {});
    res.writeHead(204); return res.end();
  }
  if (url.pathname === '/click' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
    if (!send) { res.writeHead(503); return res.end(); }
    const vp = lastMeta.viewport || { w: 1600, h: 900 };
    const x = Math.round(Number(url.searchParams.get('x')) * vp.w);
    const y = Math.round(Number(url.searchParams.get('y')) * vp.h);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
    await new Promise((r) => setTimeout(r, 60));
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
    res.writeHead(204); return res.end();
  }
  if (url.pathname === '/type' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403); return res.end(); }
    if (!send) { res.writeHead(503); return res.end(); }
    const text = url.searchParams.get('text') || '';
    for (const ch of text) await send('Input.dispatchKeyEvent', { type: 'char', text: ch }, sessionId);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId);
    res.writeHead(204); return res.end();
  }
  res.writeHead(404); res.end();
});

(async () => {
  await connect().catch((e) => console.error('viewer: CDP пока недоступен:', e.message));
  setInterval(() => { grab().catch(() => {}); }, 700);
  setInterval(() => {
    if (client && !revokedAt && Date.now() - lastSeen > IDLE_MS) {
      revokedAt = Date.now(); client = null;
      console.log('viewer: сессия закрыта по простою');
    }
  }, 2000);
  server.listen(PORT, BIND, () => {
    const s = writeState({ cdp: CDP });
    console.log(`viewer: ${s.url}`);
    console.log(`viewer: отзыв  curl "http://127.0.0.1:${PORT}/revoke?k=${adminKey}"`);
  });
})();
