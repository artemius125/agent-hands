const { withAgentControl, lastHandoff, changed } = require('../control');

// Runs inside each frame. Keep DOM identities and stale-action guards in the
// document, never serialize form secrets into a public snapshot.
function capture({ scope, max, expect, checksOnly, strictSelector }) {
  // Evaluate the final postcondition in the same JS turn as the main DOM
  // snapshot. An earlier poll may have seen a different render or document.
  const checks = {};
  if (expect?.text) checks.text = !!document.body?.innerText.includes(expect.text);
  if (expect?.url) checks.url = location.href.includes(expect.url);
  if (expect?.selector) {
    try {
      checks.selector = Array.from(document.querySelectorAll(expect.selector))
        .some(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
    } catch {
      if (strictSelector) throw new Error('Invalid expect.selector');
      checks.selector = false;
    }
  }
  if (checksOnly) return checks;
  const compact = text => (text || '').replace(/\s+/g, ' ').trim();
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const main = [...document.querySelectorAll('main,[role="main"]')].find(visible);
  const root = (scope === 'main' && main) || document.body || document.documentElement;
  const records = [];
  let localCount = 0;
  const selector = 'h1,h2,h3,h4,h5,h6,a[href],button,input,textarea,select,summary,p,dl,table,section[aria-label],article,li,canvas,iframe,frame,[contenteditable=true],[role]:not([role="main"],[role="none"],[role="presentation"])';
  function* walk(node) {
    for (const el of node.children) {
      if (el.matches('script,style,[inert],[aria-hidden=true]') ||
          (scope === 'main' && el.matches('nav,footer,[role=navigation],[role=contentinfo]'))) continue;
      if (el.matches(selector) && visible(el)) yield el;
      if (el.shadowRoot) yield* walk(el.shadowRoot);
      yield* walk(el);
    }
  }
  const docURL = location.href;
  for (const el of walk(root)) {
    if (el.matches('article,li') && el.querySelector('a[href],button,input,select,textarea')) continue;
    const frame = el.matches('iframe,frame');
    const url = el.tagName === 'A' && /^https?:$/.test(el.protocol) ? el.href : undefined;
    let region = el;
    if (el.matches('a,button,[role="link"],[role="button"]')) {
      const row = el.closest('article,li,tr,[role="listitem"]');
      if (row) region = row;
      else {
        for (let parent = el.parentElement; parent && parent !== root; parent = parent.parentElement) {
          if (parent.querySelectorAll('a[href]').length > 2) break;
          if (compact(parent.innerText) !== compact(el.innerText)) { region = parent; break; }
        }
      }
    }
    const label = () => compact(el.getAttribute('aria-label') ||
      (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => el.getRootNode().getElementById(id)?.textContent).join(' ').trim() ||
      el.labels?.[0]?.innerText || el.innerText || el.querySelector('img[alt]')?.alt ||
      el.getAttribute('placeholder') || el.getAttribute('title'));
    const fingerprint = () => JSON.stringify([location.href, region.innerText, label(), el.href, el.type,
      el.value, el.checked, el.disabled, el.name, el.form?.action, el.getAttribute('aria-label'),
      el.getAttribute('aria-checked'), el.getAttribute('aria-selected'), el.getAttribute('aria-disabled'),
      el.getAttribute('aria-expanded'), el.getAttribute('aria-pressed'),
      el.selectedOptions && Array.from(el.selectedOptions, o => o.index)]);
    const before = fingerprint();
    const rect = el.getBoundingClientRect();
    const left = rect.left + scrollX, top = rect.top + scrollY;
    const moved = () => {
      const now = el.getBoundingClientRect();
      return Math.abs(now.left + scrollX - left) > 1 || Math.abs(now.top + scrollY - top) > 1 ||
        Math.abs(now.width - rect.width) > 1 || Math.abs(now.height - rect.height) > 1;
    };
    const check = (strict = true) => {
      if (!el.isConnected || !region.contains(el) || location.href !== docURL || (url && el.href !== url) ||
          (strict && (!visible(el) || el.closest('[inert],[aria-hidden=true]') ||
            before !== fingerprint() || moved()))) throw new Error('Page changed; take a new observation');
      return el;
    };
    const box = [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(',');
    const role = el.getAttribute('role')?.trim().split(/\s+/)[0]?.slice(0, 50) || undefined;
    const item = { kind: role || el.localName, role, label: label().slice(0, 100),
      context: region === el ? undefined : compact(region.innerText).slice(0, 180), url };
    if (el.matches('input')) item.type = el.type;
    if (el.matches('input[type=checkbox],input[type=radio]')) item.checked = el.indeterminate ? 'mixed' : el.checked;
    if (el.matches('input,button,textarea,select')) item.disabled = el.matches(':disabled') || !!el.closest('[aria-disabled=true]');
    for (const key of ['checked', 'expanded', 'pressed', 'disabled', 'selected']) {
      const state = el.getAttribute('aria-' + key);
      if (item[key] === undefined && (state === 'true' || state === 'false')) item[key] = state === 'true';
    }
    if (el.matches('select')) {
      item.selected = Array.from(el.selectedOptions, o => o.value.slice(0, 100)).slice(0, 20);
      item.options = Array.from(el.options).slice(0, 20).map(o => ({ label: o.label.slice(0, 100),
        value: o.value.slice(0, 100), disabled: o.matches(':disabled'), selected: o.selected }));
      if (el.options.length > 20) item.optionCount = el.options.length;
    }
    records.push({ check, region, meta: { frame, box, item } });
    // An iframe can contribute zero items; counting its placeholder here
    // could incorrectly end pagination before the rest of the parent frame.
    if (!frame && ++localCount === max) break;
  }
  return { records, root, docURL, title: document.title, checks };
}

const checkExpected = (page, expect, strictSelector = false) =>
  page.evaluate(capture, {expect, checksOnly:true, strictSelector});

// Use Playwright's computed ARIA semantics, including name-from-content.
// A box match is only a hint for annotation. Never target by geometry.
async function semantics(frame) {
  const index = new Map();
  function visit(nodes) {
    for (const node of nodes) {
      if (node.box) {
        const { x, y, width, height } = node.box;
        const key = [x, y, width, height].join(',');
        index.set(key, index.has(key) ? null : node);
      }
      if (node.children) visit(node.children);
    }
  }
  const tree = await frame.locator('body').ariaSnapshotJSON({ boxes: true, timeout: 2000 });
  visit(tree);
  return index;
}

function enrich(item, node) {
  if (!node) return;
  item.role = node.role;
  if (node.name) item.label = node.name.slice(0, 100);
  for (const key of ['checked', 'disabled', 'expanded', 'pressed', 'selected', 'invalid', 'level']) {
    if (item[key] === undefined && node[key] !== undefined) item[key] = node[key];
  }
}

async function observePage(page, { offset = 0, limit = 30, scope = 'main', maxChars = 30000 } = {}, expect) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) ||
      limit < 1 || limit > 100 || !['main', 'page'].includes(scope) ||
      !Number.isSafeInteger(maxChars) || maxChars < 512) throw new RangeError('Invalid observation range or scope');
  const generation = (await lastHandoff())?.id;
  const handles = [], entries = [], items = [];
  const dispose = async () => { await Promise.all(handles.map(h => h.dispose())); };
  let skip = offset, remaining = maxChars - 2;
  const overview = { items, nextOffset: null };
  let checks;
  async function collect(frame, depth, ancestors = []) {
    const handle = await frame.evaluateHandle(capture, { scope, max: skip + limit + 1, expect: depth ? undefined : expect });
    handles.push(handle);
    const { title, docURL, metas, checks: currentChecks } = await handle.evaluate(s => ({
      title: s.title, docURL: s.docURL, metas: s.records.map(r => r.meta), checks:s.checks
    }));
    if (!depth) checks = currentChecks;
    if (!depth) Object.assign(overview, { title, url: docURL });
    const ax = await semantics(frame).catch(() => { overview.partialAX = true; return new Map(); });
    for (const [index, meta] of metas.entries()) {
      if (meta.frame) {
        const element = await handle.evaluateHandle((s, i) => s.records[i].check(false), index);
        try {
          const child = await element.asElement().contentFrame();
          if (child) {
            if (await collect(child, depth + 1, [...ancestors, {handle,index}])) return true;
            continue;
          }
        } finally { await element.dispose(); }
      }
      if (skip) { skip--; continue; }
      if (items.length >= limit) return true;
      let item = { id: items.length + 1, ...meta.item };
      if (depth) item.frameDepth = depth;
      enrich(item, ax.get(meta.box));
      let cost = JSON.stringify(item).length + (items.length ? 1 : 0);
      if (cost > remaining) {
        if (items.length) return true;
        // A single huge URL or select must not stall pagination.
        delete item.url;
        delete item.context;
        delete item.options;
        delete item.selected;
        item.truncated = true;
        item.label = item.label.slice(0, 24);
        item.kind = item.kind.slice(0, 16);
        cost = JSON.stringify(item).length;
        if (cost > remaining) {
          item = { id: item.id, truncated: true, kind: item.kind, label: item.label };
          cost = JSON.stringify(item).length;
        }
      }
      remaining -= cost;
      items.push(item);
      entries.push({ handle, index, ancestors });
    }
    return false;
  }
  function entry(id) {
    if (!Number.isInteger(id) || id < 1 || id > entries.length) throw new RangeError('Invalid item id');
    return entries[id - 1];
  }
  async function withElement(id, fn) {
    const { handle, index, ancestors } = entry(id);
    return withAgentControl(async () => {
      const handoff = await lastHandoff();
      if (generation !== handoff?.id) throw changed(handoff);
      if (page.url() !== overview.url) throw new Error('Page changed; take a new observation');
      const verifyFrames = () => Promise.all(ancestors.map(a =>
        a.handle.evaluate((s, i) => { s.records[i].check(); }, a.index)));
      await verifyFrames();
      const element = await handle.evaluateHandle((s, i) => s.records[i].check(), index);
      const verify = async () => {
        await verifyFrames();
        await handle.evaluate((s, i) => { s.records[i].check(); }, index);
      };
      try { return await fn(element.asElement(), verify); }
      finally { await element.dispose(); }
    });
  }
  async function perform(id, action, value) {
    return withElement(id, async (el, verify) => {
      const opts = { timeout: 3000 };
      if (action === 'point') {
        const box = await el.boundingBox();
        const [left, top, width, height] = await el.evaluate(e => [e.clientLeft, e.clientTop, e.clientWidth, e.clientHeight]);
        if (!box || !Number.isFinite(value?.x) || !Number.isFinite(value?.y)) throw new RangeError('Invalid point');
        const x = value.x - box.x - left, y = value.y - box.y - top;
        if (x < 0 || y < 0 || x >= width || y >= height) throw new RangeError('Point outside element');
        opts.position = { x, y };
        action = 'click';
      }
      switch (action) {
        case 'click': case 'hover': case 'check': case 'uncheck':
          await el[action]({ ...opts, trial: true });
          await verify();
          return el[action](opts);
        case 'fill':
          if (typeof value !== 'string') throw new TypeError('Expected string');
          await el.fill(value, opts);
          // Compare in-page and return only the outcome, never the entered value.
          return el.evaluate((e, expected) => e.isConnected &&
            (e.isContentEditable ? e.innerText : e.value) === expected, value).catch(() => null);
        case 'press':
          if (typeof value !== 'string') throw new TypeError('Expected string');
          return el[action](value, opts);
        case 'select': case 'upload':
          if (typeof value !== 'string' && !(Array.isArray(value) && value.every(v => typeof v === 'string')))
            throw new TypeError('Expected string or string array');
          return action === 'select' ? el.selectOption(value, opts) : el.setInputFiles(value, opts);
        default: throw new RangeError('Invalid action');
      }
    });
  }
  async function readRegion(id, { offset = 0, limit = 2400 } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 8000)
      throw new RangeError('Invalid region or text range');
    const { handle, index } = id === 0 ? { handle: handles[0], index: -1 } : entry(id);
    return handle.evaluate((state, { index, offset, limit }) => {
      const record = state.records[index];
      if (record) record.check(false);
      if (location.href !== state.docURL || !state.root.isConnected) throw new Error('Page changed; take a new observation');
      const text = ((record?.region || state.root).innerText || '').trim();
      return { text: text.slice(offset, offset + limit), nextOffset: offset + limit < text.length ? offset + limit : null };
    }, { index, offset, limit });
  }
  try {
    if (await collect(page.mainFrame(), 0)) overview.nextOffset = offset + items.length;
    const assertCurrent = () => handles[0].evaluate(state => {
      if (location.href !== state.docURL || !state.root.isConnected)
        throw new Error('Page changed; take a new observation');
    });
    return { overview, checks, assertCurrent, perform, click: id => perform(id, 'click'), readRegion,
      bounds: id => withElement(id, el => el.boundingBox()), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

module.exports = { observePage, checkExpected };
