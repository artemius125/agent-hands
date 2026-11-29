// Драйвер «рук»: patchright подключается к уже запущенному Brave по CDP.
// Свой браузер не запускает. Все действия — человеческие: кривая мыши,
// посимвольный ввод, паузы, скролл колесом.
const { chromium } = require('patchright');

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
  const loc = typeof target === 'string' ? page.locator(target).first() : target;
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  await pause(150, 400);
  const box = await loc.boundingBox();
  if (!box) throw new Error('элемент без геометрии: ' + (typeof target === 'string' ? target : 'locator'));
  const x = box.x + box.width * rnd(0.3, 0.7);
  const y = box.y + box.height * rnd(0.3, 0.7);
  await humanMove(page, x, y);
  await pause(80, 260);
  await page.mouse.down();
  await sleep(rnd(45, 120));
  await page.mouse.up();
  await pause(200, 700);
}

async function humanType(page, target, text) {
  const loc = typeof target === 'string' ? page.locator(target).first() : target;
  await humanClick(page, loc);
  await loc.fill('').catch(() => {}); // не дописывать к старому запросу
  for (const ch of text) {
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

// ---------- сценарии площадок ----------
const SITES = {
  avito: {
    name: 'Avito',
    searchUrl: (q) => `https://www.avito.ru/all?q=${encodeURIComponent(q)}`,
    items: '[data-marker="item"]',
    title: '[itemprop="name"], [data-marker="item-title"]',
    price: '[itemprop="price"], [data-marker="item-price"]',
    link: 'a[data-marker="item-title"], a[itemprop="url"]'
  },
  ozon: {
    name: 'Ozon',
    searchUrl: (q) => `https://www.ozon.ru/search/?text=${encodeURIComponent(q)}&from_global=true`,
    items: 'a[href*="/product/"]'
  }
};

async function search(page, siteId, query) {
  const site = SITES[siteId];
  if (!site) throw new Error('неизвестная площадка: ' + siteId);
  await page.goto(site.searchUrl(query), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await pause(1200, 2200);
  await page.waitForSelector(site.items, { timeout: 45000 });
  await humanScroll(page, 300);
  return site;
}

async function listResults(page, siteId, limit = 5) {
  if (siteId === 'ozon') return listOzon(page, limit);
  const site = SITES[siteId];
  if (!site) throw new Error('неизвестная площадка: ' + siteId);
  const items = page.locator(site.items);
  const total = await items.count();
  const out = [];
  for (let i = 0; i < Math.min(total, limit); i++) {
    const it = items.nth(i);
    const title = (await it.locator(site.title).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    const price = (await it.locator(site.price).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    const href = await it.locator(site.link).first().getAttribute('href').catch(() => null);
    out.push({ i, title: title.slice(0, 90), price, url: href });
  }
  return { total, items: out };
}

// Ozon: вёрстка на CSS-модулях, поэтому карточки собираем по ссылкам и тексту.
async function listOzon(page, limit = 5) {
  const raw = await page.evaluate((lim) => {
    const seen = new Map();
    for (const a of document.querySelectorAll('a[href*="/product/"]')) {
      const href = a.getAttribute('href');
      const key = href ? href.split('?')[0] : null;
      if (!key) continue;
      let title = '';
      for (const sp of a.querySelectorAll('span')) {
        const t = (sp.innerText || '').replace(/\s+/g, ' ').trim();
        if (t.length > title.length) title = t;
      }
      if (!title) title = (a.innerText || '').replace(/\s+/g, ' ').trim();
      if (title.length < 10) continue;
      let tile = a;
      for (let up = 0; up < 6 && tile; up++) {
        if ((tile.innerText || '').includes('₽')) break;
        tile = tile.parentElement;
      }
      const priceMatch = (tile?.innerText || '').match(/(\d[\d\s\u00a0]*)\s?₽/);
      const prev = seen.get(key);
      if (prev && prev.title.length >= title.length) continue;
      seen.set(key, {
        title: title.slice(0, 120),
        price: priceMatch ? priceMatch[0].replace(/\s+/g, ' ').trim() : '',
        url: key
      });
      if (seen.size >= lim * 12) break;
    }
    return [...seen.values()];
  }, limit);
  return { total: raw.length, items: raw.slice(0, limit).map((x, i) => ({ i, ...x })) };
}

async function openItem(page, siteId, index = 0) {
  const site = SITES[siteId];
  if (!site) throw new Error('неизвестная площадка: ' + siteId);
  // Для Ozon site.items — это и есть ссылка на товар; вкладывать link в неё нельзя.
  const link = siteId === 'ozon'
    ? page.locator(site.items).nth(index)
    : page.locator(site.items).nth(index).locator(site.link).first();
  await humanClick(page, link);
  await page.waitForLoadState('domcontentloaded', { timeout: 60000 });
  await pause(800, 1600);
  const title = (await page.locator('h1').first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const price = siteId === 'ozon'
    ? (await page.locator('[data-widget="webPrice"]').first().innerText().catch(() => ''))
        .replace(/\s+/g, ' ').trim()
    : (await page.locator('[itemprop="price"], [data-marker="item-view/item-price"]').first().innerText().catch(() => ''))
        .replace(/\s+/g, ' ').trim();
  return { url: page.url(), title, price };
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
  connect, pause, humanMove, humanClick, humanType, humanScroll,
  search, listResults, openItem, sessionState, SITES, CDP_URL
};
