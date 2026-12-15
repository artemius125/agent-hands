const assert = require('node:assert/strict');
const { chromium } = require('patchright');
const { observePage } = require('../observe');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

(async () => {
  const temp = await mkdtemp(join(tmpdir(), 'perception-'));
  process.env.AGENT_HANDS_LOCK = join(temp, 'lock');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage();
    await page.setContent(`<main>
      <span id="desc">Address</span><input aria-labelledby="desc">
      <input type="password" value="s3cret" aria-label="Password">
      <label><input type="checkbox" checked>Allow</label>
      <label>Time<select><option value="am">Morning</option><option value="pm">Evening</option></select></label>
      <button disabled>Disabled</button><input type=file>
      <div id="host"></div><iframe></iframe></main>`);
    await page.locator('#host').evaluate(e => {
      e.attachShadow({ mode: 'open' }).innerHTML = '<button aria-expanded="true">Open</button>';
    });
    const child = page.mainFrame().childFrames()[0];
    await child.setContent('<iframe></iframe>');
    await child.childFrames()[0].setContent('<button onclick="this.textContent=123">Book</button>');
    const s = await observePage(page);
    const { items } = s.overview;
    const byName = name => items.find(i => i.label === name);
    assert.doesNotMatch(JSON.stringify(s.overview), /s3cret/);
    assert.equal(byName('Address').role, 'textbox');
    assert.equal(byName('Open').expanded, true);
    assert.equal(byName('Disabled').disabled, true);
    assert.equal(byName('Allow').checked, true);
    assert.equal(byName('Book').frameDepth, 2);
    assert.ok((await s.bounds(byName('Book').id)).y > 0);
    const select = items.find(i => i.kind === 'select');
    assert.equal(select.options[1].label, 'Evening');
    assert.deepEqual(select.selected, ['am']);
    await assert.rejects(s.perform(select.id, 'select'), TypeError);
    assert.equal(await page.locator('select').inputValue(), 'am');
    await s.perform(select.id, 'select', 'pm');
    await assert.rejects(s.perform(select.id, 'select', 'am'), /Page changed/);
    await s.perform(byName('Address').id, 'fill', 'Home');
    await s.perform(byName('Allow').id, 'uncheck');
    await s.perform(items.find(i => i.type === 'file').id, 'upload', __filename);
    await s.click(byName('Book').id);
    assert.equal(await child.childFrames()[0].locator('button').innerText(), '123');
    assert.equal(await page.locator('select').inputValue(), 'pm');
    assert.equal(await page.locator('[aria-labelledby]').inputValue(), 'Home');
    assert.equal(await page.locator('[type=checkbox]').isChecked(), false);
    assert.match(await page.locator('[type=file]').inputValue(), /perception.js/);
    await s.dispose();
    let offset = 0;
    do {
      const slice = await observePage(page, { maxChars: 512, offset });
      const { items: part, nextOffset } = slice.overview;
      assert.ok(part.length && JSON.stringify(part).length <= 512);
      offset += part.length;
      await slice.dispose();
      if (nextOffset === null) break;
      assert.equal(nextOffset, offset);
    } while (offset < 20);
    assert.equal(offset, items.length);
    await page.setContent('<main><iframe></iframe><iframe></iframe><textarea>PRIVATE</textarea><button>Last</button></main>');
    const first = await observePage(page, { limit: 1 });
    assert.equal(first.overview.nextOffset, 1);
    assert.doesNotMatch(JSON.stringify(first.overview), /PRIVATE/);
    for (const id of [0, 1]) assert.doesNotMatch((await first.readRegion(id)).text, /PRIVATE/);
    await first.dispose();
    const last = await observePage(page, { offset: 1, limit: 1 });
    assert.equal(last.overview.items[0].label, 'Last');
    assert.equal(last.overview.nextOffset, null);
    await last.dispose();
    console.log('Perception checks passed');
  } finally {
    await browser.close();
    await rm(temp, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
