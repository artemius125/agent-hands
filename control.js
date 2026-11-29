// Linux flock attaches to the shared open file description. Node keeps that
// descriptor alive after flock exits; closing it also works on process exit.
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const scope = new AsyncLocalStorage();
const directory = join(tmpdir(), 'agent-hands-' + process.getuid());
function profilePath() {
  return process.env.AGENT_HANDS_LOCK || join(directory, 'profile.lock');
}
async function lastHandoff() {
  try { return JSON.parse(await fs.readFile(profilePath() + '.handoff', 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function recordHandoff(details) {
  const file = profilePath() + '.handoff';
  const tmp = file + '.' + require('node:crypto').randomUUID();
  await fs.writeFile(tmp, JSON.stringify(details), { mode: 0o600, flag: 'wx' });
  await fs.rename(tmp, file);
}
function changed(handoff) {
  return Object.assign(new Error('Управление вернулось от человека. Вызовите resumePage(context) и прочитайте новый обзор.'), {
    code: 'HANDOFF_CHANGED', handoff
  });
}

async function acquireControl({ viewer = false, timeout } = {}) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const profile = profilePath();
  const file = await fs.open(viewer ? profile + '.viewer' : profile, 'a', 0o600);
  try {
    await new Promise((resolve, reject) => {
      const options = timeout === undefined ? [] : ['-w', String(timeout)];
      const child = spawn('flock', ['-x', ...options, '3'], { stdio: ['ignore', 'ignore', 'inherit', file.fd] });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(Object.assign(new Error(code === 1 && timeout !== undefined
        ? (viewer ? 'Для этого профиля уже открыт просмотрщик.' : 'Управление занято. Завершите предыдущий ручной сеанс или дождитесь окончания действия агента и повторите попытку.')
        : 'flock failed: ' + code), { code: code === 1 ? 'CONTROL_BUSY' : 'FLOCK_FAILED' })));
    });
  } catch (error) {
    await file.close();
    throw error;
  }
  return () => file.close();
}

async function withAgentControl(action, { acceptHandoff = false, onWait } = {}) {
  if (scope.getStore()?.active) return action();
  const before = await lastHandoff();
  let release;
  if (onWait) {
    try { release = await acquireControl({ timeout: 0 }); }
    catch (error) {
      if (error.code !== 'CONTROL_BUSY') throw error;
      onWait();
    }
  }
  release ||= await acquireControl();
  const owner = { active: true };
  try {
    let after = await lastHandoff();
    // A manual marker under our exclusive lock means the viewer exited before Done.
    if (after?.manual) {
      after = { id: require('node:crypto').randomUUID(), interrupted: true, targetId: null };
      await recordHandoff(after);
    }
    if (!acceptHandoff && before?.id !== after?.id) throw changed(after);
    return await scope.run(owner, action);
  } finally {
    owner.active = false;
    await release();
  }
}

module.exports = { acquireControl, withAgentControl, lastHandoff, recordHandoff, changed, profilePath };
