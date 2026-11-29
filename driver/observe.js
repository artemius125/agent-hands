const { withAgentControl, lastHandoff, changed } = require('../control');
// The remote handle owns the DOM references for exactly one observation.
async function observePage(page, { offset = 0, limit = 30, scope = 'main' } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) ||
      limit < 1 || limit > 100 || !['main', 'page'].includes(scope)) {
    throw new RangeError('Invalid observation range or scope');
  }
  const generation = (await lastHandoff())?.id;
  const handle = await page.evaluateHandle(({ offset, limit, scope }) => {
    const compact = text => (text || '').replace(/\s+/g, ' ').trim();
    const visible = el => el.getClientRects().length &&
      getComputedStyle(el).visibility === 'visible' && !el.closest('[inert],[aria-hidden="true"]');
    const main = [...document.querySelectorAll('main,[role="main"]')].find(visible);
    const root = (scope === 'main' && main) || document.body;
    const records = [];
    const items = [];
    let count = 0;
    let more = false;
    const selector = 'h1,h2,h3,h4,h5,h6,a[href],button,input,textarea,select,summary,p,dl,table,section[aria-label],article,li,[role="button"],[role="link"],[role="heading"]';
    for (const el of root.querySelectorAll(selector)) {
      if (!visible(el)) continue;
      if (scope === 'main' && el.closest('nav,footer,[role="navigation"],[role="contentinfo"]')) continue;
      if (el.matches('article,li') && el.querySelector('a[href],button,input,select,textarea')) continue;
      if (count++ < offset) continue;
      if (items.length === limit) { more = true; break; }
      const label = compact(el.getAttribute('aria-label') || el.labels?.[0]?.innerText ||
        el.innerText || el.querySelector('img[alt]')?.alt || el.getAttribute('placeholder') ||
        el.getAttribute('title')).slice(0, 100);
      const url = el.tagName === 'A' && /^https?:$/.test(el.protocol) ? el.href : undefined;
      let region = el;
      if (el.matches('a,button,[role="link"],[role="button"]')) {
        // Prefer a card/list row. Avoid attaching a whole results grid to each link.
        const row = el.closest('article,li,tr,[role="listitem"]');
        if (row) region = row;
        else {
          for (let parent = el.parentElement; parent && parent !== root; parent = parent.parentElement) {
            if (parent.querySelectorAll('a[href]').length > 2) break;
            if (compact(parent.innerText) !== compact(el.innerText)) { region = parent; break; }
          }
        }
      }
      const id = items.length + 1;
      items.push({ id, kind: el.getAttribute('role') || el.localName, label, url,
        context: region === el ? undefined : compact(region.innerText).slice(0, 180) });
      records.push({ el, region, url, text: region.innerText, aria: el.getAttribute('aria-label') });
    }
    return { records, root, overview: { title: document.title, url: location.href, items,
      nextOffset: more ? offset + items.length : null } };
  }, { offset, limit, scope });
  try {
    const overview = await handle.evaluate(state => state.overview);
    return {
      overview,
      async click(id) {
        if (!Number.isInteger(id) || id < 1 || id > overview.items.length) throw new RangeError('Invalid item id');
        return withAgentControl(async () => {
          const handoff = await lastHandoff();
          if (generation !== handoff?.id) throw changed(handoff);
          await new Promise(resolve => setTimeout(resolve, 300));
          const resolveItem = (state, index) => {
            const { el, region, url, text, aria } = state.records[index];
            if (!el.isConnected || !region.contains(el) || region.innerText !== text ||
                el.getAttribute('aria-label') !== aria || (url && el.href !== url) ||
                location.href !== state.overview.url) throw new Error('Page changed; take a new observation');
            return el;
          };
          const element = await handle.evaluateHandle(resolveItem, id - 1);
          try {
            await element.asElement().click({ trial: true, timeout: 3000 });
            const verified = await handle.evaluateHandle(resolveItem, id - 1);
            await verified.dispose();
            await element.asElement().click({ timeout: 1000 });
          } finally { await element.dispose(); }
        });
      },
      async readRegion(id, { offset = 0, limit = 2400 } = {}) {
        if (!Number.isInteger(id) || id < 0 || id > overview.items.length ||
            !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 8000) {
          throw new RangeError('Invalid region or text range');
        }
        return handle.evaluate((state, { id, offset, limit }) => {
          const { el, region, url } = id === 0 ? { el: state.root, region: state.root } : state.records[id - 1];
          if (!el.isConnected || !region.contains(el) || (url && el.href !== url) ||
              location.href !== state.overview.url) throw new Error('Page changed; take a new observation');
          const text = region.innerText.trim();
          return { text: text.slice(offset, offset + limit),
            nextOffset: offset + limit < text.length ? offset + limit : null };
        }, { id, offset, limit });
      },
      dispose: () => handle.dispose()
    };
  } catch (error) {
    await handle.dispose();
    throw error;
  }
}

module.exports = { observePage };
