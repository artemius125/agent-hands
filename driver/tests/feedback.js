const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium } = require('patchright');
const { observePage } = require('../observe');
const { observeAction } = require('../feedback');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/abort')) return req.socket.destroy();
    if (req.url.startsWith('/fail')) res.statusCode = 503;
    res.setHeader('content-type', 'text/html');
    res.end('<main><button onclick="throw Error(12345)">Checkout</button><p>Item</p><p>Item</p></main>');
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    const page = await browser.newPage();
    await page.goto(url);
    const counts = () => ['pageerror', 'popup', 'framenavigated', 'request', 'response',
      'requestfinished', 'requestfailed'].map(event => page.listenerCount(event));
    const old = await observePage(page);
    const initial = counts();
    const before = { ...old.overview, items: old.overview.items.map(item => ({ ...item, id: item.id + 100 })) };
    const same = await observeAction(page, before, async () => {});
    assert.deepEqual(same.report.diff, { added: [], removed: [], truncated: false });
    assert.equal(same.report.status, 'executed');
    assert.equal(same.report.settled, true);
    await same.snapshot.dispose();
    let runs = 0;
    const changed = await observeAction(page, before, async () => {
      runs++;
      await page.evaluate(() => {
        fetch('/fail?token=private123');
        fetch('/abort').catch(() => {});
        document.querySelector('p').remove();
        setTimeout(() => {
          document.querySelector('button').disabled = true;
          document.querySelector('main').insertAdjacentHTML('beforeend', '<p id="receipt">Complete</p>');
        }, 330);
      });
    }, { expect: { text: 'Complete', selector: '#receipt', url: url + '/' } });
    assert.equal(runs, 1);
    assert.equal(changed.report.status, 'verified');
    assert.equal(changed.report.network.httpErrors, 1);
    assert.ok(changed.report.network.failed >= 1);
    assert.equal(changed.report.network.errors.some(e => e.status === 503), true);
    assert.doesNotMatch(JSON.stringify(changed.report), /private123/);
    assert.equal(changed.report.diff.removed.filter(i => i.label === 'Item').length, 1);
    assert.ok(changed.report.diff.added.some(i => i.label === 'Complete'));
    assert.ok(changed.report.diff.added.some(i => i.label === 'Checkout' && i.disabled));
    await changed.snapshot.dispose();
    await old.dispose();
    const missing = await observeAction(page, before, () => { runs++; },
      { expect: { text: 'Missing' }, timeoutMs: 350, quietMs: 50 });
    assert.equal(runs, 2);
    assert.equal(missing.report.status, 'unverified');
    await missing.snapshot.dispose();
    // The result appears after the last poll but before the final DOM capture.
    const frame = page.mainFrame();
    const original = frame.evaluateHandle;
    frame.evaluateHandle = async function(fn, arg, ...rest) {
      if (arg?.expect?.selector === '#late') {
        await page.evaluate(() => document.querySelector('main').insertAdjacentHTML(
          'beforeend','<p id="late">Late result</p>'));
      }
      return original.call(this, fn, arg, ...rest);
    };
    try {
      const late = await observeAction(page, before, async () => {},
        {expect:{selector:'#late'}, timeoutMs:100, quietMs:30});
      assert.equal(late.report.status, 'verified');
      assert.ok(late.snapshot.overview.items.some(i=>i.label==='Late result'));
      await late.snapshot.dispose();
    } finally { frame.evaluateHandle = original; }
    await assert.rejects(observeAction(page, before, () => { runs++; },
      {skipIfMet:true, expect:{selector:'['}}), /Invalid expect.selector/);
    await assert.rejects(observeAction(page, before, () => { throw Error('original'); }), /original/);
    await assert.rejects(observeAction(page, before, () => { runs++; }, { expect: { other: 'x' } }));
    assert.equal(runs, 2);
    assert.deepEqual(counts(), initial);
    const nav = await observeAction(page, before, () => page.goto(url + '/next?token=private123'));
    assert.ok(nav.report.navigations >= 1);
    assert.doesNotMatch(JSON.stringify(nav.report), /private123/);
    await nav.snapshot.dispose();
    const popup = await observeAction(page, before, () => page.evaluate(() => { window.open('/popup'); }));
    assert.equal(popup.report.popups, 1);
    await popup.snapshot.dispose();
    await page.evaluate(() => {
      document.querySelector('main').insertAdjacentHTML('beforeend',
        '<select><option>Morning</option><option value="private123">Evening</option></select>');
    });
    const form = await observePage(page);
    const choice = await observeAction(page, form.overview, () => page.locator('select').selectOption('private123'));
    assert.ok(choice.report.diff.added.some(i => i.selectedLabels?.includes('Evening')));
    assert.doesNotMatch(JSON.stringify(choice.report), /private123/);
    await choice.snapshot.dispose();
    await form.dispose();
    const many = await observeAction(page, before, async () => {
      await page.locator('button').click();
      await page.evaluate(() => {
        document.querySelector('main').innerHTML = '<p>Duplicate row</p>'.repeat(12);
      });
    });
    assert.equal(many.report.pageErrors, 1);
    assert.doesNotMatch(JSON.stringify(many.report), /12345/);
    assert.equal(many.report.diff.truncated, true);
    assert.equal(many.report.diff.added.length, 8);
    await many.snapshot.dispose();
    const unavailable = await observeAction(page, before, () => { runs++; }, { observe: { limit: 0 } });
    assert.equal(runs, 3);
    assert.equal(unavailable.report.status, 'executed');
    assert.equal(unavailable.report.observationError, 'OBSERVATION_FAILED');
    assert.equal(unavailable.snapshot, null);
    assert.deepEqual(counts(), initial);
    const closed = await observeAction(page, before, () => page.close());
    assert.equal(closed.snapshot, null);
    assert.equal(closed.report.observationError, 'PAGE_CLOSED');
    console.log('Action feedback checks passed');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
