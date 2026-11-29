// Открывает URL в уже запущенном Brave по «голому» CDP — без Playwright и его флагов.
// Использование: CDP=http://127.0.0.1:9223 node tools/cdp-open.js <url> [--eval "выражение"]
const { withAgentControl } = require('../control');
const url = process.argv[2];
const evalExpr = process.argv[3] === '--eval' ? process.argv[4] : null;
const EP = process.env.CDP || 'http://127.0.0.1:9222';

withAgentControl(async () => {
  const ver = await (await fetch(EP + '/json/version')).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  let id = 0;
  const w = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise(res => { const i = ++id; w.set(i, res); ws.send(JSON.stringify({id: i, method, params, sessionId})); });
  await new Promise(r => ws.onopen = r);

  const t = await send('Target.createTarget', {url});
  const targetId = t.result.targetId;
  const a = await send('Target.attachToTarget', {targetId, flatten: true});
  const sid = a.result.sessionId;
  // ждём готовности страницы, если попросили
  const waitExpr = process.env.WAIT_EXPR;
  if (waitExpr) {
    const deadline = Date.now() + Number(process.env.WAIT_MS || 60000);
    while (Date.now() < deadline) {
      const r = await send('Runtime.evaluate', {expression: waitExpr, returnByValue: true}, sid);
      if (r.result && r.result.result && r.result.result.value) break;
      await new Promise(r2 => setTimeout(r2, 1000));
    }
  } else {
    await new Promise(r => setTimeout(r, 6000));
  }

  if (evalExpr) {
    const r = await send('Runtime.evaluate', {expression: evalExpr, returnByValue: true, awaitPromise: true}, sid);
    console.log(JSON.stringify(r.result.result.value ?? r.result, null, 1));
  }
  console.log('target:', targetId);
  ws.close();
}).catch(error => { console.error(error.message); process.exitCode = 1; });
