# driver — руки агента

`patchright` подключается к уже запущенному Brave по CDP. Свой браузер не запускает.
Все действия человеческие: кривая мыши с дрожанием, посимвольный ввод, паузы 0.3–2 с, скролл колесом.

## Установка

```bash
cd driver
npm install
```

## Подключение

Запустите браузер по [инструкции](../README.md) и задайте адрес CDP.

```bash
export CDP_URL=http://127.0.0.1:9223
```

## API

```js
const d = require('./driver');

const { browser, context } = await d.connect(CDP_URL);
const page = await context.newPage();

await d.search(page, 'ozon', 'iphone 13');        // поиск
const list = await d.listResults(page, 'ozon', 5); // карточки: title, price, url
const item = await d.openItem(page, 'ozon', 0);    // открыть первую

await d.humanMove(page, 400, 300);   // кривая мыши
await d.humanClick(page, 'button');  // клик по селектору/locator
await d.humanType(page, 'input', 'текст');
await d.humanScroll(page, 600);
await d.sessionState(page);          // есть ли кнопка «Войти»
```

`SITES`: `avito`, `ozon`. Для Ozon `openItem` кликает саму ссылку карточки (не вложенный `<a>`).

## Проверки перед боем

```bash
CDP_URL=http://127.0.0.1:9223 npm run canary   # patchright_hits: 0 — обязательно
CDP_URL=http://127.0.0.1:9223 npm run smoke    # webdriver=false, WebGL, экран
CDP_URL=http://127.0.0.1:9223 npm run ozon     # ok: true и настоящий заголовок
npm run demo -- "iphone 13"                    # Avito: поиск → карточка
```

`canary` — страница считает вызовы `Error.prepareStackTrace`. `0` — драйвер не включает
`Runtime.enable`; `1` и больше — в бой нельзя.

## Правила

- Один контекст, одна вкладка на сайт, закрывать за собой.
- Никаких `page.addInitScript`, подмены UA, заголовков и отпечатка.
- Не логиниться скриптом: 2FA и 3-D Secure — руками через `viewer/`.
- Не делать ретраи на Ozon: один заход, пауза, иначе 429/403.
- Профиль один: второй агент на том же профиле создаёт гонки и палево.
