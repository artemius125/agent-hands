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
const { acquireControl, recordHandoff, profilePath } = require('../control');
const { accessNotice } = require('./access-notice');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { WebSocketServer } = require('ws');

const CDP = process.env.CDP_URL || 'http://127.0.0.1:9222';
const PORT = Number(process.argv.slice(2).find(value => value !== '--wait') || process.env.VIEWER_PORT || 8099);
const BIND = process.env.VIEWER_BIND || '127.0.0.1';
const STATE = process.env.VIEWER_STATE || '/tmp/agent-hands-viewer.json';
const TTL_MS = Number(process.env.VIEWER_TTL || 15 * 60 * 1000);
const IDLE_MS = Number(process.env.VIEWER_IDLE || 30000);
// Пресеты «картинка ↔ плавность». Меняются на лету: перезапуск скринкаста.
const PRESETS = {
  hd: { quality: 55, maxWidth: 1920, maxHeight: 1200 },
  balance: { quality: 42, maxWidth: 1600, maxHeight: 1000 },
  fast: { quality: 42, maxWidth: 1280, maxHeight: 800 }
};
let cast = { ...PRESETS.fast };
if (process.env.VIEWER_PRESET && PRESETS[process.env.VIEWER_PRESET]) cast = { ...PRESETS[process.env.VIEWER_PRESET] };

let token = crypto.randomBytes(24).toString('base64url');
let tokenUsed = false;
let client = null;
const MANUAL_IDLE_MS = Number(process.env.VIEWER_MANUAL_IDLE || 15 * 60 * 1000);
if (!Number.isFinite(MANUAL_IDLE_MS) || MANUAL_IDLE_MS <= 0) throw new Error('Invalid VIEWER_MANUAL_IDLE');
let manualUntil = 0;
let endedByIdle = false;
let lastSeen = Date.now();
let revokedAt = null;
let deadline = Date.now() + TTL_MS;
const adminKey = crypto.randomBytes(24).toString('base64url');

let cdp = null;          // { ws, send, on }
let session = null;      // { sessionId, targetId }
let currentTarget = process.env.VIEWER_TARGET || null;
let releaseViewer = null;
let releaseControl = null;
let requesting = false;
let originalTarget = null;
let finishing = false;
let recoveryDisabled = false;
let reopening = false;
const recoveryKey = crypto.randomBytes(32).toString('hex');
const recoveryFile = profilePath() + '.html';
let work = Promise.resolve();
function enqueue(action) {
  const result = work.then(action);
  work = result.catch(error => sendJson({ t: 'error', text: error.message }));
  return result;
}
function ownerState() {
  return releaseControl ? 'human' : requesting ? 'waiting' : 'agent';
}
async function takeControl() {
  if (requesting || releaseControl || revokedAt) return;
  requesting = true;
  sendJson({ t: 'owner', owner: ownerState() });
  try {
    const release = await acquireControl({ timeout: 8 });
    if (revokedAt) await release();
    else {
      originalTarget = currentTarget;
      try {
        await recordHandoff({ id: crypto.randomUUID(), manual: true, originalTarget });
      } catch (error) { await release(); throw error; }
      if (revokedAt) { await release(); return; }
      manualUntil = Date.now() + MANUAL_IDLE_MS;
      releaseControl = release;
      if (currentTarget && session) {
        await cdp.send('Target.activateTarget', { targetId: currentTarget });
      }
    }
  } catch (error) {
    sendJson({ t: 'error', text: error.message });
  } finally {
    requesting = false;
    sendJson({ t: 'owner', owner: ownerState() });
  }
}
async function finish(idle = false) {
  return enqueue(async () => {
    if (revokedAt || (idle && (!releaseControl || Date.now() < manualUntil))) return;
    finishing = true;
    try {
      if (releaseControl) {
        const pages = await listPages().catch(() => []);
        const selected = pages.find(p => p.id === currentTarget);
        await recordHandoff({ id: crypto.randomUUID(), targetId: selected?.id || null,
          url: selected?.url || null, originalTarget, originalOpen: pages.some(p => p.id === originalTarget) });
      }
      endedByIdle = idle;
      revokedAt = Date.now();
      client = null;
      for (const ws of sockets) ws.close(idle ? 4002 : 1000);
      await detach();
      if (releaseControl) await releaseControl();
      releaseControl = null;
      if (releaseViewer) await releaseViewer();
      releaseViewer = null;
    } finally { finishing = false; }
  });
}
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
    const timer = setTimeout(() => {
      waiters.delete(id);
      rej(new Error('CDP timeout: ' + method));
    }, 10000);
    waiters.set(id, m => { clearTimeout(timer); m.error ? rej(new Error(m.error.message)) : res(m); });
    try { ws.send(JSON.stringify({ id, method, params, sessionId })); } catch (e) { clearTimeout(timer); waiters.delete(id); return rej(e); }
  });

  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiters.has(m.id)) { const w = waiters.get(m.id); waiters.delete(m.id); return w(m); }
    if (m.method) for (const l of listeners) { try { l(m); } catch { /* не падаем из-за одного обработчика */ } }
  };
  ws.onclose = () => {
    for (const resolve of waiters.values()) resolve({ error: { message: 'CDP disconnected' } });
    waiters.clear();
    cdp = null;
    session = null;
  };

  cdp = { ws, send, on: (f) => { listeners.add(f); return () => listeners.delete(f); } };
  cdp.on((m) => {
    if (m.method === 'Target.detachedFromTarget' && session?.sessionId === m.params.sessionId) session = null;
    if (m.method !== 'Page.screencastFrame') return;
    if (!session || m.sessionId !== session.sessionId) return;
    const meta = m.params.metadata || {};
    if (meta.deviceWidth && meta.deviceHeight) {
      if (lastSize.w !== meta.deviceWidth || lastSize.h !== meta.deviceHeight) {
        lastSize = { w: meta.deviceWidth, h: meta.deviceHeight };
      }
      for (const socket of sockets) {
        // Keep the newest pending frame, including the final frame after a click.
        socket.pendingFrame = { data: m.params.data, size: lastSize, target: session.targetId };
        flushFrame(socket);
      }
    }
    // Prompt acknowledgements keep the final update of a static page visible.
    cdp.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, session.sessionId).catch(() => {});
  });
  return cdp;
}

function flushFrame(socket) {
  if (socket.sendingFrame || !socket.pendingFrame || socket.readyState !== 1) return;
  const frame = socket.pendingFrame;
  socket.pendingFrame = null;
  if (frame.target !== session?.targetId) return;
  socket.sendingFrame = true;
  if (socket.sentSize !== frame.size || socket.sentTarget !== frame.target) {
    socket.send(JSON.stringify({ t: 'size', ...frame.size, target: frame.target }));
    socket.sentSize = frame.size;
    socket.sentTarget = frame.target;
  }
  socket.send(Buffer.from(frame.data, 'base64'), { binary: true }, error => {
    socket.sendingFrame = false;
    if (!error) flushFrame(socket);
  });
}

let tabOrder = [];
async function listPages() {
  const list = await (await fetch(CDP + '/json/list')).json();
  const pages = list.filter(t => t.type === 'page' && !/^devtools/i.test(t.url));
  const byId = new Map(pages.map(page => [page.id, page]));
  tabOrder = tabOrder.filter(id => byId.has(id));
  for (const page of pages) if (!tabOrder.includes(page.id)) tabOrder.push(page.id);
  return tabOrder.map(id => byId.get(id));
}

async function startScreencast() {
  if (!session || !sockets.size || revokedAt) return;
  const c = await connectCDP();
  await c.send('Page.startScreencast', {
    format: 'jpeg', quality: cast.quality, maxWidth: cast.maxWidth, maxHeight: cast.maxHeight, everyNthFrame: 1
  }, session.sessionId).catch(() => {});
}

async function detach() {
  const old = session;
  session = null;
  lastSize = { w: 0, h: 0 };
  if (old && cdp) {
    await cdp.send('Page.stopScreencast', {}, old.sessionId).catch(() => {});
    await cdp.send('Target.detachFromTarget', { sessionId: old.sessionId }).catch(() => {});
  }
}

async function attach(targetId) {
  const c = await connectCDP();
  await detach();
  const a = await c.send('Target.attachToTarget', { targetId, flatten: true });
  session = { sessionId: a.result.sessionId, targetId };
  currentTarget = targetId;
  await startScreencast();
  // активируем вкладку: фоновая в Brave троттлится, челленджи и видео в ней не живут
  if (releaseControl) await c.send('Target.activateTarget', { targetId }).catch(() => {});
}

async function pickPage() {
  const pages = await listPages();
  const hit = currentTarget && pages.find((t) => t.id === currentTarget);
  const good = pages.filter((t) => /^https?:/i.test(t.url));
  if (currentTarget && !hit && (releaseControl || process.env.VIEWER_TARGET)) {
    await pushTabs();
    throw new Error('Вкладка закрыта. Выберите вкладку для просмотра.');
  }
  const page = hit || good[0] || pages[0];
  if (!page) throw new Error('нет вкладок');
  await attach(page.id);
}

function sendJson(obj) {
  const s = JSON.stringify(obj);
  for (const c of sockets) if (c.readyState === 1) c.send(s);
}

// ---------- ввод ----------
async function onInput(msg) {
  if (!session || msg.target !== session.targetId) return;
  const c = await connectCDP();
  const sid = session.sessionId;
  const x = Math.max(0, Math.round(msg.x || 0));
  const y = Math.max(0, Math.round(msg.y || 0));
  const modifiers = Number(msg.mod || 0);

  if (msg.t === 'm') {
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: msg.buttons || 0, modifiers }, sid);

  } else if (msg.t === 'd' || msg.t === 'u') {
    await c.send('Input.dispatchMouseEvent', {
      type: msg.t === 'd' ? 'mousePressed' : 'mouseReleased',
      x, y, button: msg.button || 'left', clickCount: msg.clicks || 1, modifiers
    }, sid);
  } else if (msg.t === 'w') {
    await c.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX: msg.dx || 0, deltaY: msg.dy || 0, modifiers
    }, sid);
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
    await c.send('Input.dispatchKeyEvent', p, sid);
  } else if (msg.t === 'paste') {
    await c.send('Input.insertText', { text: String(msg.text || '') }, sid);
  }
}

function destination(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error('Введите запрос или адрес сайта.');
  const explicit = /^https?:\/\//i.test(text);
  if (explicit || !/\s/.test(text)) {
    try {
      const url = new URL(explicit ? text : 'https://' + text);
      if (explicit || (/^(localhost|\[.*\]|[^:]+\.[^:]+)$/i.test(url.hostname) && !url.username && !url.password)) return url.href;
    } catch {
      if (explicit) throw new Error('Проверьте адрес сайта.');
    }
  }
  const search = new URL('https://www.google.com/search');
  search.searchParams.set('q', text);
  return search.href;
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
 #owner{padding:5px 10px;background:#243144;color:#fff;border-radius:6px;font-weight:bold}
 #owner[data-mode="human"]{background:#174b38;color:#c3ffdf}
 #notice:not(:empty){padding:8px!important;background:#372e20}
 #hint{position:absolute;color:#777;font:13px system-ui;pointer-events:none}
 button{background:#1e1e1e;border:1px solid #333;color:#eee;border-radius:6px;padding:4px 9px;cursor:pointer;font:12px system-ui}
 select{background:#1e1e1e;border:1px solid #333;color:#eee;border-radius:6px;padding:4px 6px;font:12px system-ui;cursor:pointer}
 button:hover{background:#262626}
 details{position:relative}summary{cursor:pointer;padding:5px}.settings{position:absolute;z-index:2;padding:10px;background:#252930;border-radius:6px;display:grid;gap:6px}
 header{justify-content:space-between;flex-wrap:wrap}
 .strip,form,.session{display:flex;align-items:center;gap:5px}
 .strip{padding:4px 8px 0;background:#141414}
 #tabs{border:0;padding:0;min-width:0}
 .tab{display:flex;align-items:center;border-radius:8px 8px 0 0;background:#202329}
 .tab:has(.on){background:#323944}
 .tab button{border:0;background:transparent}
 .tab .on{background:transparent;color:white}
 form{padding:5px 8px;background:#323944}
 #address{flex:1;min-width:0;border:1px solid #56606d;border-radius:20px;background:#191c20;color:white;padding:7px 14px;font:14px system-ui}
 button:disabled{opacity:.48;cursor:default}
</style></head><body>
<header><b>Agent Hands</b><details><summary>Изображение</summary><div class="settings"><span id="fps">—</span>
<select id="q" title="Качество потока">
 <option value="hd">До 1920 px</option><option value="balance">До 1600 px</option><option value="fast">До 1280 px</option>
</select></div></details><div class="session"><span id="owner" role="status" aria-live="polite">Подключаемся…</span><button id="take" disabled>Забрать управление</button><button id="done" disabled>Готово — вернуть агенту</button></div></header>
<div class="strip"><div id="tabs" aria-label="Вкладки"></div><button id="newTab" type="button" title="Новая вкладка" aria-label="Новая вкладка" disabled>＋</button></div>
<form id="addressForm"><button id="back" type="button" title="Назад" disabled>←</button><button id="forward" type="button" title="Вперёд" disabled>→</button><button id="rl" type="button" title="Обновить страницу" disabled>⟳</button><input id="address" aria-label="Адрес сайта или запрос в Google" placeholder="Поиск в Google или адрес сайта" autocomplete="off" spellcheck="false" disabled><button id="go" disabled>Перейти</button></form>
<div role="status" id="notice" style="padding:0 8px;color:#ffce94"></div>
<div id="stage"><textarea id="ime" aria-label="Ввод на удалённой странице" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none"></textarea><canvas id="c" tabindex="0" width="1280" height="720"></canvas><div id="hint">нет кадров</div></div>
<script>
history.replaceState(null,'','/');
const cv=document.getElementById('c'), ctx=cv.getContext('2d',{alpha:false});
const ime=document.getElementById('ime');
const address=document.getElementById('address'), notice=document.getElementById('notice');
let selectedTab=null, lastAddress='', editingAddress=false;
const fpsEl=document.getElementById('fps'), tabsEl=document.getElementById('tabs'), hint=document.getElementById('hint');
let frameTarget=null, geometry=null, remoteW=0, remoteH=0, heartbeat, finished=false;
let ws=null, frames=0, t0=performance.now();

function send(o){ if(ws && ws.readyState===1) ws.send(JSON.stringify({...o,target:frameTarget})); }

function connect(){
  ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
  ws.binaryType='blob';
  ws.onopen=()=>{ hint.textContent='подключено'; if(savedQ) send({t:'cast',preset:savedQ}); heartbeat=setInterval(()=>send({t:'ping'}),5000); };
  ws.onclose=(event)=>{
    clearInterval(heartbeat);
    if(event.code===4001){document.body.textContent='Сеанс продолжен в другом окне.';return;}
    if(finished) return;
    if(event.code===4002){document.body.textContent='Сеанс завершён после бездействия. Управление возвращено агенту.';return;}
    document.getElementById('owner').textContent='Связь прервана';
    for(const id of ['take','done','newTab','address','go','rl','back','forward']) document.getElementById(id).disabled=true;
    updateNavigation();
    hint.textContent='Восстанавливаем связь…';
    setTimeout(async()=>{
      try {
        const state=await (await fetch('/state',{cache:'no-store'})).json();
        if(state.revoked){document.body.textContent=state.endedByIdle?'Сеанс завершён после бездействия. Управление возвращено агенту.':'Сеанс завершён.';return;}
      }catch{}
      connect();
    },1500);
  };
  ws.onmessage=onMessage;
}

let decoding=false, pending=null;
async function onMessage(ev){
  if(typeof ev.data==='string'){
    let m; try{ m=JSON.parse(ev.data); }catch(e){ return; }
    if(m.t==='size'){ geometry={w:m.w,h:m.h,target:m.target}; }
    else if(m.t==='owner'){
      document.getElementById('owner').dataset.mode=m.owner;
      document.getElementById('owner').textContent=({human:'Вы управляете',waiting:'Ожидаем освобождения управления…',agent:'Агент управляет'})[m.owner];
      document.getElementById('take').disabled=m.owner!=='agent';
      document.getElementById('done').disabled=m.owner!=='human';
      for(const id of ['newTab','address','go','rl','back','forward']) document.getElementById(id).disabled=m.owner!=='human';
      document.getElementById('take').hidden=m.owner==='human';
      document.getElementById('done').hidden=m.owner!=='human';
      updateNavigation();
      if(m.owner==='human'){notice.textContent='';if(!selectedTab || !lastAddress){address.focus();address.select();}else{ime.focus({preventScroll:true});}}
    }
    else if(m.t==='error'){notice.textContent=m.text;}
    else if(m.t==='tabs'){ renderTabs(m.tabs); historyState=m.history; updateNavigation(); }
    else if(m.t==='cur'){ cv.style.cursor=m.v; }
    else if(m.t==='navigated'){editingAddress=false;ime.focus({preventScroll:true});}
    else if(m.t==='focusAddress'){address.focus();address.select();}
    return;
  }
  // бинарный кадр: держим только последний, чтобы не копить задержку
  if(!geometry) return;
  pending={data:ev.data, geometry};
  if(decoding) return;
  decoding=true;
  while(pending){
    const frame=pending; pending=null;
    try{
      const bmp=await createImageBitmap(frame.data);
      if(cv.width!==bmp.width || cv.height!==bmp.height){ cv.width=bmp.width; cv.height=bmp.height; }
      ctx.drawImage(bmp,0,0); bmp.close();
      frameTarget=frame.geometry.target; remoteW=frame.geometry.w; remoteH=frame.geometry.h; hint.textContent='';
      frames++;
    }catch(e){}
  }
  decoding=false;
}

let historyState=null, tabKey='';
function updateNavigation(){
  const locked=address.disabled;
  document.querySelector('#back').disabled=locked || !historyState?.back;
  document.querySelector('#forward').disabled=locked || !historyState?.forward;
  for(const close of tabsEl.querySelectorAll('.close')) close.disabled=locked;
}
function renderTabs(tabs){
  const current=tabs.find(tab=>tab.current);
  const url=current?.url==='about:blank'?'':(current?.url || '');
  if(current?.id!==selectedTab || !editingAddress) address.value=url;
  selectedTab=current?.id; lastAddress=url;
  const key=JSON.stringify(tabs);
  if(key===tabKey) return;
  tabKey=key;
  tabsEl.innerHTML='';
  tabs.forEach(t=>{
    const b=document.createElement('button');
    b.type='button';
    b.dataset.target=t.id;
    b.className='tb'+(t.current?' on':'');
    b.textContent=(t.title && t.title!=='about:blank' ? t.title : t.url==='about:blank'?'Новая вкладка':t.url||'Вкладка');
    b.title=t.url;
    b.onclick=()=>{editingAddress=false;send({t:'tab',id:t.id});if(!address.disabled) ime.focus({preventScroll:true});};
    const tab=document.createElement('div'), close=document.createElement('button');
    tab.className='tab';
    close.type='button';close.className='close';close.textContent='×';
    close.setAttribute('aria-label','Закрыть вкладку '+b.textContent);
    close.title='Закрыть вкладку';
    close.onclick=()=>send({t:'closeTab',id:t.id});
    tab.append(b,close);tabsEl.appendChild(tab);
    if(t.current) b.scrollIntoView({block:'nearest',inline:'nearest'});
  });
}

setInterval(()=>{
  const now=performance.now();
  fpsEl.textContent=Math.round(frames*1000/(now-t0))+' fps';
  frames=0; t0=now;
},1000);

function pos(e){
  const r=cv.getBoundingClientRect();
  return {x:Math.round((e.clientX-r.left)*remoteW/r.width), y:Math.round((e.clientY-r.top)*remoteH/r.height)};
}
function mods(e){ return (e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0); }

// мышь: событие на каждое движение, но не чаще кадра
let pm=null, scheduled=false;
cv.addEventListener('mousemove',(e)=>{
  pm={...pos(e),buttons:e.buttons};
  if(!scheduled){ scheduled=true; requestAnimationFrame(()=>{ scheduled=false; if(pm){ send({t:'m',...pm}); pm=null; } }); }
});
cv.addEventListener('mousedown',(e)=>{ ime.focus({preventScroll:true}); const p=pos(e); send({t:'d',x:p.x,y:p.y,button:['left','middle','right'][e.button]||'left',clicks:e.detail||1,mod:mods(e)}); e.preventDefault(); });
cv.addEventListener('mouseup',(e)=>{ const p=pos(e); send({t:'u',x:p.x,y:p.y,button:['left','middle','right'][e.button]||'left',clicks:e.detail||1,mod:mods(e)}); e.preventDefault(); });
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
  if(document.activeElement!==ime || e.isComposing) return;
  let text;
  if(e.key.length===1 && !e.ctrlKey && !e.metaKey) text=e.key;
  else if(TEXT_KEYS[e.key]) text=TEXT_KEYS[e.key];
  send({t:'k',phase:'down',key:e.key,code:e.code,kc:e.keyCode,mod:mods(e),text});
  if(e.key.length===1 && !e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault();
  if(['Tab','Backspace','ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' ','PageUp','PageDown','Home','End'].includes(e.key)) e.preventDefault();
},true);
window.addEventListener('keyup',(e)=>{
  if(document.activeElement!==ime || e.isComposing) return;
  send({t:'k',phase:'up',key:e.key,code:e.code,kc:e.keyCode,mod:mods(e)});
},true);
ime.addEventListener('input', e=>{
  if(e.isComposing) return;
  if(ime.value){send({t:'paste',text:ime.value});ime.value='';}
});
ime.addEventListener('compositionend', ()=>{
  if(ime.value){send({t:'paste',text:ime.value});ime.value='';}
});
window.addEventListener('paste',(e)=>{
  if(document.activeElement!==ime || e.isComposing) return;
  const t=(e.clipboardData||window.clipboardData).getData('text');
  if(t){ send({t:'paste',text:t}); e.preventDefault(); }
});

const qSel=document.getElementById('q');
const savedQ=localStorage.getItem('ah_q');
qSel.value=savedQ || ${JSON.stringify(Object.keys(PRESETS).find(key => PRESETS[key].maxWidth === cast.maxWidth))};
qSel.onchange=()=>{ localStorage.setItem('ah_q',qSel.value); send({t:'cast',preset:qSel.value}); };

address.oninput=()=>{send({t:'activity'});editingAddress=true;notice.textContent='';};
address.onkeydown=e=>{if(e.key==='Escape'){editingAddress=false;address.value=lastAddress;ime.focus({preventScroll:true});}};
document.getElementById('newTab').onclick=()=>{editingAddress=false;notice.textContent='';send({t:'newTab'});};
document.getElementById('addressForm').onsubmit=e=>{
  e.preventDefault();
  if(!address.value.trim()) return;
  notice.textContent='';
  send({t:'navigate',tab:selectedTab,url:address.value.trim()});
};
document.getElementById('back').onclick=()=>send({t:'history',tab:selectedTab,delta:-1});
document.getElementById('forward').onclick=()=>send({t:'history',tab:selectedTab,delta:1});
document.getElementById('rl').onclick=()=>send({t:'reload'});
document.getElementById('take').onclick=()=>{notice.textContent='Запрошено ручное управление…';send({t:'take'});};
document.getElementById('done').onclick=async()=>{
  finished=true;
  notice.textContent='Возвращаем управление агенту…';
  try {
    const result=await fetch('/done',{method:'POST'});
    if(!result.ok) throw new Error();
    document.body.textContent='Готово. Управление возвращено агенту.';
  } catch { finished=false; notice.textContent='Не удалось вернуть управление. Нажмите «Готово» ещё раз.'; }
};

connect();
</script></body></html>`;

const cookiePrefix = `ah_viewer_${PORT}=`;
const cookieOf = (req) => (req.headers.cookie || '').split(';').map((s) => s.trim())
  .find((s) => s.startsWith(cookiePrefix))?.slice(cookiePrefix.length);

function sameOrigin(req) {
  const o = req.headers.origin || '';
  return o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;
}

async function serve(req, res) {
  const url = new URL(req.url, 'http://x');
  const sid = cookieOf(req);
  const alive = !revokedAt && (Date.now() <= deadline || (client && (releaseControl || requesting)));

  if (url.pathname === '/recover' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) {
      if (body.length + chunk.length > 512) { res.writeHead(413); return res.end(); }
      body += chunk;
    }
    const form = new URLSearchParams(body);
    if (form.get('key') !== recoveryKey) return accessNotice(res, 403, 'Откройте личную страницу восстановления');
    if (recoveryDisabled) return accessNotice(res, 410, 'Доступ отозван');
    if (form.get('action') === 'done') {
      if (!releaseControl) return accessNotice(res, 409, 'Сейчас управляет агент');
      await finish();
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Готово. Управление возвращено агенту.');
    }
    if (form.get('action') !== 'resume') { res.writeHead(400); return res.end(); }
    if (!alive) {
      if (reopening) return accessNotice(res, 409, 'Сеанс уже открывается');
      reopening = true;
      try {
        if (!releaseViewer) releaseViewer = await acquireControl({ viewer: true, timeout: 0 });
        revokedAt = null;
        endedByIdle = false;
        currentTarget = null;
        deadline = Date.now() + TTL_MS;
      } catch { return accessNotice(res, 409, 'Для профиля открыт другой просмотрщик'); }
      finally { reopening = false; }
    }
    for (const old of sockets) old.close(4001, 'Session moved');
    client = crypto.randomBytes(12).toString('base64url');
    tokenUsed = true;
    lastSeen = Date.now();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'set-cookie': `${cookiePrefix}${client}; HttpOnly; SameSite=Strict; Path=/` });
    return res.end(PAGE);
  }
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
        'set-cookie': `${cookiePrefix}${client}; HttpOnly; SameSite=Strict; Path=/`
      });
      return res.end(PAGE);
    }
    return accessNotice(res, 401, 'Для входа нужна одноразовая ссылка');
  }

  if (url.pathname === '/revoke') {
    if (url.searchParams.get('k') !== adminKey) { res.writeHead(403); return res.end(); }
    recoveryDisabled = true;
    await finish();
    res.writeHead(200); return res.end('closed');
  }
  if (url.pathname === '/state') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      owner: ownerState(), revoked: !!revokedAt, client: !!client, connected: sockets.size,
      capturing: !!session, endedByIdle, manual_idle_left: releaseControl ? Math.max(0, manualUntil - Date.now()) : null, ttl_left: Math.max(0, deadline - Date.now()), target: currentTarget, size: lastSize
    }));
  }
  if (url.pathname === '/done' && req.method === 'POST') {
    if (!sameOrigin(req) || !client || sid !== client || !releaseControl) { res.writeHead(403); return res.end(); }
    await finish();
    res.writeHead(204); return res.end();
  }
  res.writeHead(404); res.end();
}
const server = http.createServer((req, res) => serve(req, res).catch(() => {
  if (!res.headersSent) res.writeHead(503);
  res.end();
}));

// ---------- WebSocket ----------
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, sock, head) => {
  const url = new URL(req.url, 'http://x');
  const alive = !revokedAt && (Date.now() <= deadline || (client && (releaseControl || requesting)));
  const sid = cookieOf(req);
  if (sockets.size || !sameOrigin(req) || url.pathname !== '/ws' || !alive || !client || sid !== client) {
    sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return sock.destroy();
  }
  wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', async (ws) => {
  ws.viewerClient = client;
  sockets.add(ws);
  lastSeen = Date.now();

  ws.on('message', (raw, isBinary) => {
    if (revokedAt || finishing || ws.viewerClient !== client) return;
    if (isBinary) return;
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    lastSeen = Date.now();
    if (!m || typeof m !== 'object') return;
    if (releaseControl && Date.now() >= manualUntil) { void finish(true).catch(console.error); return; }
    if (m.t === 'ping') return;
    if (releaseControl && ['activity','m','d','u','w','paste','k','tab','newTab','closeTab','history','navigate','reload'].includes(m.t)) {
      manualUntil = Date.now() + MANUAL_IDLE_MS;
    }
    if (m.t === 'activity') return;
    if (m.t === 'take') { void takeControl(); return; }
    if (!releaseControl && !['tab','cast'].includes(m.t)) return;
    enqueue(async () => {
      if (revokedAt || ws.readyState !== 1 || ws.viewerClient !== client) return;
      if (m.t === 'tab') {
        const pages = await listPages();
        if (pages.some(page => page.id === m.id)) await attach(m.id);
        await pushTabs();
      } else if (m.t === 'newTab') {
        const c = await connectCDP();
        const result = await c.send('Target.createTarget', { url: 'about:blank' });
        await attach(result.result.targetId);
        await pushTabs();
        sendJson({ t: 'focusAddress' });
      } else if (m.t === 'closeTab') {
        const pages = await listPages();
        const index = pages.findIndex(page => page.id === m.id);
        if (index < 0) return;
        const c = await connectCDP();
        if (m.id === currentTarget || pages.length === 1) {
          const next = pages[index + 1] || pages[index - 1];
          const id = next?.id || (await c.send('Target.createTarget', { url: 'about:blank' })).result.targetId;
          await attach(id);
        }
        await c.send('Target.closeTarget', { targetId: m.id });
        await pushTabs();
        if (pages.length === 1) sendJson({ t: 'focusAddress' });
      } else if (m.t === 'history') {
        if (!session || m.tab !== session.targetId || ![-1, 1].includes(m.delta)) return;
        const sid = session.sessionId;
        const { result } = await cdp.send('Page.getNavigationHistory', {}, sid);
        const entry = result.entries[result.currentIndex + m.delta];
        if (entry) await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, sid);
        await pushTabs();
      } else if (m.t === 'navigate') {
        if (!session || m.tab !== session.targetId) throw new Error('Выберите вкладку или нажмите «Новая вкладка».');
        const url = destination(m.url);
        const { result } = await cdp.send('Page.navigate', { url }, session.sessionId);
        if (result.errorText) throw new Error('Не удалось открыть адрес: ' + result.errorText);
        sendJson({ t: 'navigated' });
        await pushTabs();
      } else if (m.t === 'cast') {
        if (!Object.hasOwn(PRESETS, m.preset)) return;
        const next = PRESETS[m.preset];
        if (next.maxWidth === cast.maxWidth) return;
        cast = next;
        if (session) await cdp.send('Page.stopScreencast', {}, session.sessionId);
        await startScreencast();
      } else if (m.t === 'reload') {
        if (session) await cdp.send('Page.reload', {}, session.sessionId);
      } else {
        await onInput(m);
      }
    });
  });

  ws.on('close', () => {
    sockets.delete(ws);
    enqueue(async () => { if (!sockets.size) await detach(); });
  });
  sendJson({ t: 'owner', owner: ownerState() });

  try {
    await enqueue(pickPage);
    await pushTabs();
  } catch (e) {
    console.error('viewer: не удалось подключиться к вкладке:', e.message);
  }
});

async function pushTabs() {
  try {
    const pages = await listPages();
    const tabs = pages.map((p) => ({ id: p.id, title: p.title, url: p.url, current: p.id === currentTarget }));
    const active = session;
    let history = null;
    if (active) {
      const { result } = await cdp.send('Page.getNavigationHistory', {}, active.sessionId);
      if (session !== active) return;
      history = { back: result.currentIndex > 0, forward: result.currentIndex < result.entries.length - 1 };
    }
    sendJson({ t: 'tabs', tabs, history });

  } catch { /* CDP мигнул */ }
}

setInterval(() => {
  if (sockets.size) pushTabs();
}, 3000);

setInterval(() => {
  if (releaseControl && !finishing && Date.now() >= manualUntil) {
    finish(true).catch(console.error);
  } else if (releaseViewer && !revokedAt && !requesting && !releaseControl && (Date.now() > deadline || (client && Date.now() - lastSeen > IDLE_MS))) {
    finish().catch(console.error);
    console.log('viewer: сессия закрыта по простою');
  }
}, 2000);

(async () => {
  const waitForViewer = process.argv.includes('--wait');
  if (waitForViewer) {
    fs.mkdirSync(require('node:path').dirname(recoveryFile), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(recoveryFile, `<!doctype html><html lang="ru"><meta charset="utf-8"><meta http-equiv="refresh" content="3">
<title>Мой браузер</title><main style="max-width:36em;margin:12vh auto;font:18px system-ui">
<h1>Мой браузер</h1><p>Нажмите «Готово» в предыдущем окне. Эта страница обновится автоматически.</p></main></html>`,
        { flag: 'wx', mode: 0o600 });
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  releaseViewer = await acquireControl({ viewer: true, timeout: waitForViewer ? undefined : 0 });
  deadline = Date.now() + TTL_MS;
  await connectCDP().catch((e) => console.error('viewer: CDP пока недоступен:', e.message));
  setInterval(() => {
    if (revokedAt) return;
    if (!sockets.size) return;
    if (!session) enqueue(pickPage);
  }, 5000);
  server.listen(PORT, BIND, () => {
    const temp = recoveryFile + '.' + crypto.randomUUID();
    fs.writeFileSync(temp, `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Мой браузер · Agent Hands</title>
<style>body{font:16px system-ui;max-width:38rem;margin:12vh auto;padding:1rem;color-scheme:light dark}button{padding:.6rem;margin:.3rem}</style>
<h1>Мой браузер</h1><form method="post" action="http://127.0.0.1:${PORT}/recover">
<input type="hidden" name="key" value="${recoveryKey}">
<button name="action" value="resume">Продолжить мой сеанс</button><button name="action" value="done">Вернуть управление агенту</button></form></html>`,
      { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, recoveryFile);
    console.log('viewer: личная страница восстановления', recoveryFile);
    const s = writeState({ cdp: CDP });
    console.log(`viewer: ${s.url}`);
    console.log(`viewer: отзыв  curl "http://127.0.0.1:${PORT}/revoke?k=${adminKey}"`);
  });
})().catch(error => { console.error(error.message); process.exit(1); });
