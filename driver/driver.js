// Драйвер «рук»: patchright подключается к уже запущенному Brave по CDP.
// Свой браузер не запускает.
const { chromium } = require('patchright');
const { withAgentControl, lastHandoff } = require('../control');
const { observePage } = require('./observe');

const CDP_URL = process.env.CDP_URL || 'http://127.0.0.1:9222';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const pause = (min = 300, max = 1200) => sleep(Math.round(rnd(min, max)));

// Позиция курсора живёт в процессе драйвера, а не в странице: после навигации
// window.__mx обнуляется, и «человеческое» движение каждый раз начиналось бы из (0,0).
let cursor = { x: 0, y: 0 };

async function connect(cdpUrl = CDP_URL) {
  const browser = await chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  return { browser, context };
}

async function resumePage(context, { onWait } = {}) {
  return withAgentControl(async () => {
    const handoff = await lastHandoff();
    if (!handoff?.targetId) throw new Error('Нет выбранной вкладки. Запросите ручной выбор вкладки.');
    for (const page of context.pages()) {
      if (page.isClosed()) continue;
      const session = await context.newCDPSession(page);
      try {
        const { targetInfo } = await session.send('Target.getTargetInfo');
        if (targetInfo.targetId === handoff.targetId) {
          return { page, handoff, snapshot: await observePage(page) };
        }
      } finally { await session.detach().catch(() => {}); }
    }
    throw new Error('Выбранная вкладка закрыта. Запросите ручной выбор вкладки.');
  }, { acceptHandoff: true, onWait });
}

async function humanMove(page, x, y) {
  const start = cursor;
  const steps = 12 + Math.floor(Math.random() * 12);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const jx = (Math.random() - 0.5) * 2;
    const jy = (Math.random() - 0.5) * 2;
    await page.mouse.move(start.x + (x - start.x) * ease + jx, start.y + (y - start.y) * ease + jy);
    await sleep(rnd(6, 22));
  }
  await page.mouse.move(x, y);
  cursor = { x, y };
}

async function humanClick(page, target) {
  const loc = typeof target === 'string' ? page.locator(target) : target;
  await loc.click({ trial: true, timeout: 3000 });
  await pause(150, 400);
  const box = await loc.boundingBox();
  if (!box) throw new Error('элемент без геометрии: ' + (typeof target === 'string' ? target : 'locator'));
  const x = box.x + box.width * rnd(0.3, 0.7);
  const y = box.y + box.height * rnd(0.3, 0.7);
  await humanMove(page, x, y);
  await pause(80, 260);
  // Recheck the target after movement. Never dispatch blindly to an overlay.
  await loc.click({ timeout: 3000 });
  await pause(200, 700);
}

async function humanType(page, target, text) {
  const loc = typeof target === 'string' ? page.locator(target) : target;
  await humanClick(page, loc);
  await loc.fill('', { timeout: 3000 });
  for (const ch of text) {
    if (!await loc.evaluate(el => el.matches(':focus'))) throw new Error('Input lost focus');
    await page.keyboard.type(ch);
    await sleep(rnd(45, 150));
  }
  await pause(150, 400);
}

async function humanScroll(page, dy = 600) {
  const steps = Math.max(3, Math.round(Math.abs(dy) / 120));
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, Math.round(dy / steps));
    await sleep(rnd(50, 140));
  }
  await pause(200, 500);
}

// Состояние сессии без попытки входа: есть ли кнопка «Войти» в шапке.
async function sessionState(page) {
  return page.evaluate(() => ({
    url: location.href,
    hasLoginCta: /Вход и регистрация|Войти/i.test(document.body.innerText),
    header: (document.querySelector('header')?.innerText || '')
      .replace(/\s+/g, ' ').slice(0, 200)
  }));
}

module.exports = {
  createSession: page => new (require('./session').DriverSession)(page),
  connect, pause, withAgentControl, lastHandoff, resumePage,
  humanMove: (...args) => withAgentControl(() => humanMove(...args)),
  humanClick: (...args) => withAgentControl(() => humanClick(...args)),
  humanType: (...args) => withAgentControl(() => humanType(...args)),
  humanScroll: (...args) => withAgentControl(() => humanScroll(...args)),
  sessionState, observePage, CDP_URL
};
