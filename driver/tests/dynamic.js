const assert = require('node:assert/strict');
const {mkdtemp, rm} = require('node:fs/promises');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {chromium} = require('patchright');
const {withAgentControl, createSession} = require('../driver');

(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hands-dynamic-'));
  process.env.AGENT_HANDS_LOCK = join(dir, 'control');
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try {
    const page = await browser.newPage();
    const session = createSession(page);
    const order = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const first = withAgentControl(async () => { order.push(1); await gate; });
    const expired = withAgentControl(() => order.push(2), {deadline:performance.now()+80});
    const failed = withAgentControl(() => { order.push(3); throw Error('rejected'); });
    const last = withAgentControl(() => order.push(4));
    await assert.rejects(expired, {code:'QUEUE_EXPIRED'});
    assert.ok(order.length <= 1);
    release();
    await Promise.all([first, assert.rejects(failed,/rejected/),last]);
    assert.deepEqual(order,[1,3,4]);

    // Same visible button and id, but layout, node identity or context changed.
    for (const change of ['shift','replace','price','complete']) {
      await page.setContent('<title>0</title><article><span>300</span><button onclick="document.title=1">Buy</button></article><p>Waiting</p>');
      const {revision} = await session.observe();
      const mutation = withAgentControl(() => page.evaluate(change => {
        const button = document.querySelector('button');
        if (change === 'shift') button.style.transform = 'translateY(50px)';
        if (change === 'replace') button.replaceWith(button.cloneNode(true));
        if (change === 'price') document.querySelector('span').textContent = '900';
        if (change === 'complete') document.querySelector('p').textContent = 'Complete';
      }, change));
      const queued = session.act({revision, action:'click', id:1, expect:{text:'Complete'}, skipIfMet:true});
      await mutation;
      if (change === 'complete') {
        const {report} = await queued;
        assert.equal(report.skipped,true);
        assert.equal(report.status,'verified');
      } else {
        await assert.rejects(queued,/Page changed/);
      }
      assert.equal(await page.title(),'0');
    }
    await page.setContent('<button>Load</button><span id="clock"></span>');
    await page.evaluate(() => {
      document.querySelector('button').onclick = () => {
        document.title = String(Number(document.title)+1);
        setInterval(() => document.getElementById('clock').textContent = Date.now(), 30);
        setTimeout(() => document.body.insertAdjacentHTML('beforeend','<a href="/product/1">Coffee</a>'),2100);
      };
    });
    const {revision} = await session.observe();
    const loaded = await session.act({revision,action:'click',id:1,expect:{selector:'a[href*="/product/"]'}});
    assert.equal(loaded.report.status,'verified');
    assert.equal(loaded.report.settled,false);
    assert.ok(loaded.overview.items.some(i=>i.label==='Coffee'));
    assert.equal(await page.title(),'1');
    await session.dispose();
    console.log('FIFO, expiry, stale actions and delayed results passed');
  } finally {
    await browser.close();
    await rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1});
