// Linux flock attaches to the shared open file description. Node keeps that
// descriptor alive after flock exits; closing it also works on process exit.
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const scope = new AsyncLocalStorage();

async function acquireControl() {
  const directory = join(tmpdir(), 'agent-hands-' + process.getuid());
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = await fs.open(process.env.AGENT_HANDS_LOCK || join(directory, 'profile.lock'), 'a', 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'inherit', file.fd] });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('flock failed: ' + code)));
    });
  } catch (error) {
    await file.close();
    throw error;
  }
  return () => file.close();
}

async function withAgentControl(action) {
  if (scope.getStore()?.active) return action();
  const release = await acquireControl();
  const owner = { active: true };
  try {
    return await scope.run(owner, action);
  } finally {
    owner.active = false;
    await release();
  }
}

module.exports = { acquireControl, withAgentControl };
