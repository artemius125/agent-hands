// Isolated local shop, real stdio MCP transport and a disposable CDP browser.
const http = require('node:http');
const { mkdtemp, rm, readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require('patchright');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const pages = {
  '/': '<h1>Лавка</h1><a href="/store">Продукты</a> <a href="/services">Услуги</a>',
  '/store': `<h1>Продукты</h1><article>Чай 450 ₽ <button onclick="add(0)">Добавить</button></article>
    <article>Молоко 95 ₽ <button onclick="add(1)">Добавить</button></article>
    <article>Хлеб 60 ₽ <button onclick="add(2)">Добавить</button></article>
    <p id="cart">Пусто</p><a href="/delivery">Доставка</a>
    <script>function add(i){let a=JSON.parse(sessionStorage.items||'[0,0,0]');a[i]++;
    sessionStorage.items=JSON.stringify(a);cart.innerText='В корзине '+a.reduce((x,y)=>x+y)+' шт.'}</script>`,
  '/delivery': `<h1>Доставка</h1><p id="total"></p><label>Время<select id="slot"><option value="am">Утро</option><option value="pm">Вечер</option></select></label>
    <label><input id="swap" type="checkbox" checked>Разрешить замены</label><label>Комментарий<input id="note"></label>
    <button onclick="preview()">Проверить</button><p id="summary"></p><a href="/services">Услуги</a>
    <script>const [t,m,b]=JSON.parse(sessionStorage.items||'[0,0,0]');
    total.innerText='Чай '+t+', молоко '+m+', хлеб '+b+'. Итого '+(450*t+95*m+60*b)+' ₽';
    function preview(){summary.innerText=slot.selectedOptions[0].text+' / '+(swap.checked?'с заменами':'без замен')+' / '+note.value}</script>`,
  '/services': `<h1>Салон</h1><iframe title="Запись" src="/slots"></iframe><p id="answer"></p>
    <div id="more"></div><script>more.attachShadow({mode:'open'}).innerHTML='<a href="/hours">График работы</a>'</script>`,
  '/slots': '<button onclick="parent.document.querySelector(\'#answer\').innerText=\'Выбрано 12:00\'">Стрижка 12:00</button><button onclick="parent.document.querySelector(\'#answer\').innerText=\'Выбрано 16:00\'">Стрижка 16:00</button>',
  '/hours': '<h1>График работы</h1><p>Суббота с 10 до 18</p><a href="/" target="_blank">В начало</a>',
};
async function lab(run) {
  const dir = await mkdtemp(join(tmpdir(), 'hands-lab-'));
  const server = http.createServer((req, res) => {
    res.writeHead(pages[req.url] ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset=utf-8><title>Лавка</title><main>' + (pages[req.url] || '') + '</main>');
  });
  const client = new Client({ name: 'hands-lab', version: '1' });
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    browser = await chromium.launchPersistentContext(dir, {
      executablePath: process.env.CHROMIUM_PATH, args: ['--remote-debugging-port=0']
    });
    const port = (await readFile(join(dir,'DevToolsActivePort'),'utf8')).split('\n')[0];
    await client.connect(new StdioClientTransport({command:process.execPath, args:[require.resolve('../mcp')],
      env: { CDP_URL: 'http://127.0.0.1:' + port, AGENT_HANDS_LOCK: join(dir,'control') }}));
    const call = async (name, args = {}) => {
      if (args.action === 'navigate' && new URL(args.value).origin !== new URL(url).origin) throw Error('Lab URLs only');
      const result = await client.callTool({ name, arguments: args });
      const data = JSON.parse(result.content[0].text);
      if (result.isError) throw Object.assign(Error(data.message),{code:data.code});
      if (result.content[1]) data.imageBytes = Buffer.from(result.content[1].data, 'base64').length;
      return data;
    };
    await run({call,url,client});
  } finally {
    await client.close();
    if (browser) await browser.close();
    server.close();
    await rm(dir, {recursive:true,force:true});
  }
}
module.exports = {lab};
if (require.main === module) lab(async ({call,url}) => {
  const lines = require('node:readline').createInterface({ input: process.stdin });
  console.log(JSON.stringify({url, tools: ['observe','act','vision','read']}));
  let revision;
  for await (const line of lines) {
    if (line.trim() === 'exit') { lines.close(); process.stdin.pause(); break; }
    try {
      const {tool, ...args} = JSON.parse(line);
      if (tool !== 'observe') args.revision = revision;
      const result = await call(tool,args);
      if ('revision' in result) revision = result.revision;
      console.log(JSON.stringify(result));
    } catch (e) { console.log(JSON.stringify({error:e.message})); }
  }
}).catch(e => { console.error(e); process.exitCode = 1; });
