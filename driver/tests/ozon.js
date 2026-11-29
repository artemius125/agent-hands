// Приёмочный тест Ozon: страница должна открыться, а не отдать челлендж.
// Запуск: CDP_URL=http://127.0.0.1:9223 node tests/ozon.js
const d = require('../driver');

(async () => {
  const { context } = await d.connect(process.env.CDP_URL);
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  try {
    await page.goto('https://www.ozon.ru/', { waitUntil: 'domcontentloaded' });
    await d.pause(4000, 6000);
    const state = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
      return {
        url: location.href,
        title: document.title,
        textLen: document.body ? document.body.innerText.length : 0,
        webdriver: navigator.webdriver,
        gpc: navigator.globalPrivacyControl,
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null
      };
    });
    const blocked = /Похоже, нет соединения|Antibot Challenge/i.test(state.title) || state.textLen < 500;
    console.log(JSON.stringify({ ...state, ok: !blocked }, null, 1));
    if (blocked) process.exitCode = 1;
  } finally {
    await page.close().catch(() => {});
  }
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.message.split('\n')[0]); process.exit(1); });
