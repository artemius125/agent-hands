const {spawnSync} = require('node:child_process');
const {join} = require('node:path');
for (const test of ['observe','perception','feedback','vision','session','dynamic','mcp','../../viewer/tests/handoff']) {
  console.log('Running',test);
  const result = spawnSync(process.execPath,[join(__dirname,test+'.js')],{
    stdio:'inherit',timeout:120000
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
