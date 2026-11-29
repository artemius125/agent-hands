const { mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');
const { chromium } = require('patchright');
const { observePage } = require('../driver');

(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hands-observe-'));
  process.env.AGENT_HANDS_LOCK = join(dir, 'control');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage();
    await page.setContent('<nav><a href="/home">Home</a></nav><main><article><a href="https://example.org/a">Silk</a><span>3900 ₽</span></article><article><a href="https://example.org/b">Linen</a><span>3200 ₽</span></article></main>');
    const catalog = await observePage(page);
    const link = catalog.overview.items.find(item => item.label === 'Linen');
    assert.equal(link.url, 'https://example.org/b');
    assert.match(link.context, /3200/);
    assert.doesNotMatch((await catalog.readRegion(link.id)).text, /3900/);
    assert.ok(!catalog.overview.items.some(item => item.label === 'Home'));
    await page.locator('article').last().evaluate(el => el.remove());
    await assert.rejects(catalog.readRegion(link.id), /changed/);
    await catalog.dispose();

    await page.setContent('<header><a href="/help">Help</a></header><main><h1>Timetable</h1><ul><li><button>Train A</button> 14:25</li></ul><p hidden>Unavailable</p></main>');
    const first = await observePage(page, { limit: 1 });
    assert.equal(first.overview.nextOffset, 1);
    const next = await observePage(page, { offset: 1 });
    assert.equal(next.overview.nextOffset, null);
    const train = next.overview.items.find(item => item.kind === 'button');
    assert.match(train.context, /14:25/);
    assert.doesNotMatch((await next.readRegion(0)).text, /Unavailable/);
    assert.equal((await next.readRegion(train.id, { limit: 3 })).nextOffset, 3);
    await first.dispose();
    await next.dispose();
    await page.setContent('<main><article>А · 3100 ₽ <button>Выбрать</button></article><article>Б · <span>3900 ₽</span> <button>Выбрать</button></article></main>');
    await page.evaluate(() => {
      for (const button of document.querySelectorAll('button')) {
        button.onclick = () => { document.title = button.parentElement.innerText; };
      }
    });
    const choices = await observePage(page);
    const second = choices.overview.items.find(item => item.context.includes('3900'));
    await choices.click(second.id);
    assert.match(await page.title(), /Б · 3900/);
    await page.locator('article span').evaluate(el => { el.textContent = '4200 ₽'; });
    await assert.rejects(choices.click(second.id), /Page changed/);
    assert.match(await page.title(), /3900/);
    await choices.dispose();
    console.log('Observation checks passed');
  } finally {
    await browser.close();
    await rm(dir, {recursive:true, force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
