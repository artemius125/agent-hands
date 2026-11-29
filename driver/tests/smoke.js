// Дымовой тест: связь по CDP, нейтральная страница, базовые сигналы.
// Запуск: CDP_URL=http://127.0.0.1:9223 node tests/smoke.js
const d = require('../driver');

(async () => {
  const t0 = Date.now();
  const { context } = await d.connect(process.env.CDP_URL);
  const page = await context.newPage();
  try {
    await page.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const state = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
      return {
        webdriver: navigator.webdriver,
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
        screen: [screen.width, screen.height, screen.availWidth, screen.availHeight],
        webgl2: !!gl
      };
    });
    console.log(JSON.stringify({ ok: true, ms: Date.now() - t0, ...state }, null, 1));
  } finally {
    await page.close().catch(() => {});
  }
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.message.split('\n')[0]); process.exit(1); });
