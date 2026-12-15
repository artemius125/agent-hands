const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('patchright');
const { PNG } = require('pngjs');
const { recordHandoff } = require('../../control');
const { captureVision, pointAction } = require('../vision');
const { observePage } = require('../observe');

(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hands-vision-'));
  process.env.AGENT_HANDS_LOCK = join(dir, 'control');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
    await page.setContent(`<main>
      <canvas style="position:absolute;left:100px;top:100px" width="200" height="120"
          onclick="document.title=this.offsetLeft+':'+event.offsetX+':'+event.offsetY"></canvas>
      <input type="password" value="sensitive" style="position:absolute;left:300px;top:300px;width:180px;height:40px">
      <iframe style="position:absolute;left:500px;top:320px" srcdoc="<input autocomplete=one-time-code value=123456>"></iframe>
      <button style="position:absolute;top:900px">Below fold</button>
    </main>`);
    const snapshot = await observePage(page);
    const canvas = snapshot.overview.items.find(i => i.kind === 'canvas');
    assert.ok(canvas);
    const capture = () => captureVision(page, snapshot, { maxDimension: 400 });
    const click = v => pointAction(page, snapshot, v, 90, 75);
    try {
      const vision = await capture();
      assert.equal(vision.width, 400);
      assert.equal(vision.height, 300);
      const marker = vision.markers.find(m => m.id === canvas.id);
      assert.equal(marker.x, 50);
      assert.equal(marker.width, 100);
      assert.ok(vision.markers.every(m => m.y < 300));
      const png = PNG.sync.read(Buffer.from(vision.data, 'base64'));
      const pixel = (x, y) => png.data.readUInt32BE((y * png.width + x) * 4);
      assert.equal(pixel(50, 50), 0x0045baff);
      assert.equal(pixel(170, 160), 0x343a40ff);
      assert.equal(pixel(280, 170), 0x343a40ff);
      await click(vision);
      assert.equal(await page.title(), '100:80:50');
      await assert.rejects(click(vision), /changed/);
      await assert.rejects(pointAction(page, snapshot, await capture(), 405, 20), RangeError);
      await assert.rejects(pointAction(page, snapshot, await capture(), 350, 50), /unambiguous/);
      const before = await capture();
      await page.locator('canvas').evaluate(el => el.getContext('2d').fillRect(5, 5, 60, 30));
      await assert.rejects(click(before), /changed/);
      await page.evaluate(() => {
        const overlay = document.createElement('button');
        overlay.style = 'position:fixed;inset:0;opacity:0;width:100%;height:100%';
        overlay.onclick = () => document.title = 'wrong';
        document.body.append(overlay);
      });
      await assert.rejects(click(await capture()));
      assert.equal(await page.title(), '100:80:50');
      await page.locator('body > button').evaluate(el => el.remove());
      const old = await capture();
      await recordHandoff({ id: 'manual' });
      await assert.rejects(click(old), { code: 'HANDOFF_CHANGED' });
    } finally { await snapshot.dispose(); }
    console.log('Vision checks passed');
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
