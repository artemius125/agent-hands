const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtemp, rm } = require('node:fs/promises');
const { chromium } = require('patchright');
const { recordHandoff } = require('../../control');
const { createSession, humanClick } = require('../driver');

(async () => {
  const dir = await mkdtemp(join(tmpdir(),'session-'));
  process.env.AGENT_HANDS_LOCK = join(dir,'lock');
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try {
    const page = await (await browser.newContext()).newPage();
    await page.setContent('<button id="a" onclick="document.title=Number(document.title)+1">Add</button>');
    const s = createSession(page);
    const {revision} = await s.observe();
    const click = () => s.act({revision,action:'click',id:1});
    const results = await Promise.allSettled([click(), click()]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(await page.title(),'1');
    await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend',
      '<button style="position:fixed;inset:0;width:100%;height:100%" onclick="document.title=999">Cover</button>'));
    await assert.rejects(humanClick(page,'#a'),/Timeout/);
    assert.equal(await page.title(),'1');
    const before = await s.observe();
    const second = await page.context().newPage();
    await second.setContent('<h1>Returned</h1>');
    const cdp = await page.context().newCDPSession(second);
    const {targetInfo} = await cdp.send('Target.getTargetInfo');
    await cdp.detach();
    await recordHandoff({id:'manual',targetId:targetInfo.targetId});
    await assert.rejects(s.read(before.revision,0),{code:'HANDOFF_CHANGED'});
    await assert.rejects(s.observe(),{code:'HANDOFF_CHANGED'});
    assert.equal((await s.resume()).overview.items[0].label,'Returned');
    await s.dispose();
    console.log('Session race, overlay and handoff passed');
  } finally {
    await browser.close();
    await rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1});
