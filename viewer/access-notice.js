function accessNotice(res, status, title) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer'
  });
  res.end(`<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Agent Hands</title>
<style>
:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10151c;color:#f4f6fa;font:1rem/1.5 system-ui}
main{max-width:32rem;padding:2rem}small{color:#91e6c7}h1{line-height:1.2}p{color:#c3cbd6}
</style><main><small>Agent Hands</small><h1>${title}</h1>
<p>Попросите агента прислать новую ссылку на просмотрщик и откройте её на рабочей станции.</p></main></html>`);
}
module.exports = { accessNotice };
