// Канарейка CDP: страница считает вызовы Error.prepareStackTrace.
// patchright не должен включать Runtime.enable — счётчик обязан остаться 0.
const d = require('../driver');

(async () => {
  const { context } = await d.connect(process.env.CDP_URL);
  const page = await context.newPage();
  try {
    await page.goto('about:blank');
    await page.evaluate(() => {
      window.__canary = 0;
      const orig = Error.prepareStackTrace;
      Error.prepareStackTrace = function (e, frames) {
        window.__canary++;
        return orig ? orig(e, frames) : e.stack;
      };
    });
    await page.evaluate(() => { console.log(new Error('canary')); });
    await d.pause(600, 900);
    const hits = await page.evaluate(() => window.__canary);
    console.log(JSON.stringify({ patchright_hits: hits, ok: hits === 0 }));
    if (hits !== 0) process.exitCode = 1;
  } finally {
    await page.close().catch(() => {});
  }
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error('FAIL:', e.message.split('\n')[0]); process.exit(1); });
