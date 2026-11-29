// Run with CHROMIUM_PATH set to a local Chromium binary.
const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('../../driver/node_modules/patchright');
const { withAgentControl, observePage, resumePage } = require('../../driver/driver');

async function waitFor(read) {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out');
}

(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hands-test-'));
  const args = { executablePath: process.env.CHROMIUM_PATH };
  const stateFile = join(dir, 'viewer.json');
  process.env.AGENT_HANDS_LOCK = join(dir, 'control');
  const site = require('node:http').createServer((req,res) => {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    if (req.url === '/detail') return res.end('<title>Рубашка Б</title><main><article><h1>Рубашка Б</h1><p>3900 ₽ · доставка за неделю</p><button onclick="this.textContent=1">Выбрать</button></article></main>');
    res.end('<title>Проверка адреса</title><input style="position:fixed;left:30%;top:40%;width:40%" placeholder="Введите текст">');
  });
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  let target, viewer, server;
  try {
    target = await chromium.launchPersistentContext(join(dir, 'browser'), {
      ...args, deviceScaleFactor: Number(process.env.TEST_DPR || 1), args: ['--remote-debugging-port=0'], viewport: { width: 1600, height: 900 }
    });
    const cdpPort = (await readFile(join(dir, 'browser/DevToolsActivePort'), 'utf8')).split('\n')[0];
    const page = target.pages()[0];
    await page.setContent(`<style>body{background:white}</style>
      <button style="position:fixed;right:10px;bottom:15px"
        onclick="document.body.style.background=document.body.style.background==='black'?'white':'black'">Target</button><main>${['А','Б','В'].map((name,i)=>'<article><a href="http://127.0.0.1:'+site.address().port+'/'+['a','detail','c'][i]+'">Рубашка '+name+'</a></article>').join('')}</main>`);
    const catalog = await observePage(page);
    assert.equal(catalog.overview.items.filter(item=>item.url).length,3);
    const chosen = catalog.overview.items.find(item=>item.label==='Рубашка Б');
    server = spawn(process.execPath, [require.resolve('../live')], { env: {
      ...process.env, VIEWER_MANUAL_IDLE: '9000', CDP_URL: 'http://127.0.0.1:' + cdpPort, VIEWER_PORT: process.env.TEST_PORT || '18499', VIEWER_STATE: stateFile
    }, stdio: ['ignore', 'ignore', 'inherit'] });
    const state = await waitFor(() => readFile(stateFile, 'utf8').then(JSON.parse).catch(() => null));
    viewer = await chromium.launch(args);
    const uiContext = await viewer.newContext({ viewport: { width: 920, height: 640 } });
    const ui = await uiContext.newPage();
    await ui.goto(state.url);
    await ui.waitForFunction(() => document.querySelector('#hint').textContent === '');
    let endStep;
    const active = new Promise(resolve => { endStep = resolve; });
    let started = false;
    const step = withAgentControl(async () => { started = true; await active; });
    await waitFor(() => started);
    await ui.getByText('Забрать управление').click();
    await ui.getByText('Ожидаем освобождения управления…').waitFor();
    endStep();
    await step;
    await ui.getByText('Вы управляете', { exact: true }).waitFor();
    let resumed = false;
    const queued = assert.rejects(withAgentControl(() => { resumed = true; }), {code:'HANDOFF_CHANGED'});
    let waiting = false;
    const continuation = resumePage(target,{onWait:()=>{waiting=true;}});
    await waitFor(()=>waiting);
    await ui.getByText('Изображение',{exact:true}).click();
    for (const quality of ['fast','hd']) {
      await ui.locator('#q').selectOption(quality);
      await ui.waitForFunction(q => document.querySelector('canvas').width === (q === 'fast' ? 1280 : 1600), quality);
      const canvas = await ui.locator('canvas').boundingBox();
      const button = await page.locator('button').boundingBox();
      for (let i = 0; i < 4; i++) {
        await ui.mouse.click(canvas.x + canvas.width * (button.x + button.width / 2) / 1600,
          canvas.y + canvas.height * (button.y + button.height / 2) / 900);
        // Check what the operator actually sees, including the last static frame.
        await ui.waitForFunction(dark => {
          const view = document.querySelector('canvas');
          const pixel = view.getContext('2d').getImageData(view.width >> 1, view.height >> 1, 1, 1);
          return dark ? pixel.data[0] < 30 : pixel.data[0] > 225;
        }, i % 2 === 0, { timeout: 4000 });
      }
    }
    await ui.getByText('Изображение',{exact:true}).click();
    const originalTab = await ui.locator('#tabs .on').innerText();
    await ui.getByRole('button', {name:'Новая вкладка',exact:false}).last().click();
    const address = ui.getByRole('textbox',{name:'Адрес сайта'});
    await ui.waitForFunction(()=>document.activeElement.id==='address');
    const url = 'http://127.0.0.1:' + site.address().port + '/';
    await address.click();
    await ui.keyboard.type(url);
    await address.press('Enter');
    await ui.locator('#tabs .on').filter({hasText:'Проверка адреса'}).waitFor();
    assert.equal(await address.inputValue(),url);
    const form = target.pages().find(tab=>tab.url()===url);
    assert.ok(form);
    const box = await form.locator('input').boundingBox();
    const size = await form.evaluate(()=>[innerWidth,innerHeight]);
    const canvas = await ui.locator('canvas').boundingBox();
    await ui.mouse.click(canvas.x+canvas.width*(box.x+box.width/2)/size[0],
      canvas.y+canvas.height*(box.y+box.height/2)/size[1]);
    await ui.keyboard.type('Agent ');
    await ui.keyboard.insertText('Привет');
    await ui.keyboard.press('Backspace');
    await ui.keyboard.insertText('т!');
    await waitFor(async()=>await form.locator('input').inputValue()==='Agent Привет!');
    await target.route('https://www.google.com/search?**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<title>Результаты поиска</title><a href="'+url+'detail">Карточка</a>'
    }));
    const query = 'атласная рубашка';
    await address.fill(query);
    await address.press('Enter');
    await form.waitForURL(u=>u.hostname==='www.google.com' && u.searchParams.get('q')===query);
    const link = await form.locator('a').boundingBox();
    await ui.mouse.click(canvas.x+canvas.width*(link.x+link.width/2)/size[0],
      canvas.y+canvas.height*(link.y+link.height/2)/size[1]);
    await waitFor(()=>form.url()===url+'detail');
    await ui.getByTitle('Назад',{exact:true}).click();
    await waitFor(()=>new URL(form.url()).hostname==='www.google.com');
    await ui.getByTitle('Вперёд',{exact:true}).click();
    await waitFor(()=>form.url()===url+'detail');
    await ui.locator('#tabs').getByRole('button',{name:originalTab.replace(/^\d+\. /,''),exact:false}).first().click();
    await waitFor(()=>address.inputValue().then(value=>value===''));
    await ui.locator('#tabs .tb').filter({hasText:'Рубашка Б'}).click();
    await ui.getByRole('button',{name:'Закрыть вкладку '+originalTab,exact:true}).click();
    await waitFor(()=>page.isClosed());
    assert.equal(target.pages().length,1);
    const endpoint = new URL('/state', state.url);
    await ui.goto('about:blank');
    await waitFor(async () => !(await (await fetch(endpoint)).json()).capturing);
    assert.equal(resumed, false);
    const duplicate = spawnSync(process.execPath, [require.resolve('../live')], {
      env: { ...process.env, VIEWER_PORT: '0' }, encoding: 'utf8', timeout: 3000
    });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /уже открыт просмотрщик/);
    await ui.goto(new URL('/', state.url).href);
    await ui.getByText('Вы управляете', { exact: true }).waitFor();
    assert.equal(resumed, false);
    const recoveryFile = require('node:url').pathToFileURL(process.env.AGENT_HANDS_LOCK+'.html').href;
    const previous = await ui.context().newPage();
    await ui.goto('about:blank');
    await previous.goto(new URL('/', state.url).href);
    await previous.getByText('Вы управляете',{exact:true}).waitFor();
    await ui.context().clearCookies();
    await ui.goto(recoveryFile);
    await ui.getByRole('button',{name:'Продолжить мой сеанс'}).click();
    await ui.getByText('Вы управляете',{exact:true}).waitFor();
    await previous.getByText('Сеанс продолжен в другом окне.').waitFor();
    await ui.getByRole('button', { name: /Готово/ }).click();
    await ui.getByText('Готово. Управление возвращено агенту.').waitFor();
    await queued;
    assert.equal(resumed, false);
    const {page:selected, handoff, snapshot} = await continuation;
    assert.equal(handoff.originalOpen,false);
    assert.equal(handoff.url,chosen.url);
    assert.equal(selected,form);
    assert.equal(snapshot.overview.title,chosen.label);
    assert.match((await snapshot.readRegion(0)).text,/3900 ₽ · доставка за неделю/);
    await assert.rejects(catalog.click(chosen.id),{code:'HANDOFF_CHANGED'});
    await catalog.dispose();
    const item = snapshot.overview.items.find(x=>x.label==='Выбрать');
    await snapshot.click(item.id);
    assert.equal(await form.locator('button').innerText(),'1');
    await assert.rejects(snapshot.click(item.id),/Page changed/);
    await snapshot.dispose();
    await ui.goto(recoveryFile);
    await ui.getByRole('button',{name:'Продолжить мой сеанс'}).click();
    await ui.getByRole('button',{name:'Забрать управление'}).click();
    await ui.getByText('Вы управляете',{exact:true}).waitFor();
    await ui.goto(recoveryFile);
    await ui.getByRole('button',{name:'Вернуть управление агенту'}).click();
    await ui.getByText('Готово. Управление возвращено агенту.').waitFor();
    await ui.goto(recoveryFile);
    await ui.getByRole('button',{name:'Продолжить мой сеанс'}).click();
    await ui.getByRole('button',{name:'Забрать управление'}).click();
    await ui.getByText('Вы управляете',{exact:true}).waitFor();
    const idleResume = resumePage(target);
    await delay(5000);
    await ui.locator('#address').fill('ещё работаю');
    await delay(5000);
    assert.equal((await (await fetch(endpoint)).json()).owner,'human');
    await ui.getByText('Сеанс завершён после бездействия. Управление возвращено агенту.').waitFor({timeout:12000});
    const afterIdle = await idleResume;
    assert.equal(afterIdle.page,form);
    await afterIdle.snapshot.dispose();
    assert.equal((await (await fetch(endpoint)).json()).endedByIdle,true);
    console.log('Passed: scaled clicks, in-flight agent step, manual takeover, reconnect, release.');
  } finally {
    site.close();
    server?.kill();
    await viewer?.close();
    await target?.close();
    await rm(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
