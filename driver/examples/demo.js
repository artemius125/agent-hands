// Пример: поиск на Avito → список → карточка. Запуск: node examples/demo.js "iphone 13"
const d = require('../driver');

(async () => {
  const query = process.argv[2] || 'iphone 13';
  const { context } = await d.connect(process.env.CDP_URL);
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  try {
    await d.search(page, 'avito', query);
    const list = await d.listResults(page, 'avito', 5);
    console.log(`найдено карточек: ${list.total}`);
    for (const it of list.items) console.log(`${it.i + 1}. ${it.title} — ${it.price || 'цена не прочитана'}`);
    const item = await d.openItem(page, 'avito', 0);
    console.log('открыто:', item.url);
    console.log('  заголовок:', item.title);
    console.log('  цена:', item.price || 'не прочитана');
  } finally {
    await page.close().catch(() => {});
  }
  process.exit(0);
})().catch((e) => { console.error('ОШИБКА:', e.message.split('\n')[0]); process.exit(1); });
