const { observePage } = require('./observe');
const { setTimeout: delay } = require('node:timers/promises');

// Keep action results independent of snapshot-local ids. Do not copy field values,
// request paths, query strings, stack traces or arbitrary script errors into reports.
function summary(item) {
  const out = {};
  for (const key of ['role', 'kind', 'label', 'context', 'checked', 'selected',
    'expanded', 'disabled', 'pressed', 'required', 'readOnly', 'invalid']) {
    const value = item[key];
    if (typeof value === 'string') out[key] = value.slice(0, key === 'context' ? 160 : 100);
    else if (typeof value === 'boolean' || typeof value === 'number') out[key] = value;
  }
  if (Array.isArray(item.options)) {
    out.selectedLabels = item.options.filter(o => o.selected).slice(0, 3).map(o => o.label.slice(0, 60));
  }
  return out;
}

// Multiset subtraction preserves duplicate rows and ignores reordering.
function diff(before, after) {
  const result = { added: [], removed: [], truncated: false };
  const rows = new Map();
  for (const [view, sign] of [[before, -1], [after, 1]]) {
    for (const item of view?.items ?? []) {
      const row = summary(item);
      const key = JSON.stringify(row);
      const entry = rows.get(key) ?? { row, count: 0 };
      entry.count += sign;
      rows.set(key, entry);
    }
  }
  for (const { row, count } of rows.values()) {
    const changes = count < 0 ? result.removed : result.added;
    for (let n = 0; n < Math.abs(count); n++) {
      if (changes.length === 8) { result.truncated = true; break; }
      changes.push(row);
    }
  }
  return result;
}

function monitor(page, report) {
  const inflight = new Set();
  const network = report.network;
  let activity = performance.now();
  const listeners = {
    request(request) {
      if (['websocket', 'eventsource'].includes(request.resourceType())) return;
      if (inflight.size < 100) inflight.add(request);
      else network.overflow = true;
      activity = performance.now();
    },
    requestfinished(request) {
      if (inflight.delete(request)) activity = performance.now();
    },
    requestfailed(request) {
      inflight.delete(request);
      network.failed++;
      if (network.errors.length < 5) network.errors.push({ type: request.resourceType(), status: null });
      activity = performance.now();
    },
    response(response) {
      network.responses++;
      const status = response.status();
      if (status >= 400) {
        network.httpErrors++;
        if (network.errors.length < 5) network.errors.push({ type: response.request().resourceType(), status });
      }
    },
    pageerror() { report.pageErrors++; },
    framenavigated(frame) {
      if (frame === page.mainFrame()) report.navigations++;
      activity = performance.now();
    },
    popup() { report.popups++; },
  };
  for (const [event, listener] of Object.entries(listeners)) page.on(event, listener);
  return {
    quiet: ms => !inflight.size && !network.overflow && performance.now() - activity >= ms,
    stop() {
      network.pending = inflight.size;
      for (const [event, listener] of Object.entries(listeners)) page.off(event, listener);
    },
  };
}

// An unresponsive page must not keep the caller's control lock forever.
async function bounded(promise, ms, discard) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (discard) promise.then(discard).catch(() => {});
      reject(new Error('Observation timeout'));
    }, ms);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

// Some CDP clients do not forward pageerror. Also count uncaught errors in the
// current document without reading their content or changing default handling.
async function watchDocument(page) {
  const stop = async handle => {
    try { return await handle.evaluate(cleanup => cleanup()); }
    finally { await handle.dispose(); }
  };
  // Patchright's fourth argument selects the document world. Isolated worlds
  // cannot see errors thrown by the site's own event handlers.
  const handle = await bounded(Promise.resolve().then(() => page.evaluateHandle(() => {
    let count = 0;
    const increment = () => { count++; };
    const cleanup = () => {
      clearTimeout(expiry);
      window.removeEventListener('error', increment);
      window.removeEventListener('unhandledrejection', increment);
      return count;
    };
    const expiry = setTimeout(cleanup, 60000);
    window.addEventListener('error', increment);
    window.addEventListener('unhandledrejection', increment);
    return cleanup;
  }, undefined, undefined, false)), 350, stop).catch(() => null);
  return () => handle ? bounded(stop(handle), 350).catch(() => 0) : 0;
}

async function settle(page, report, monitor, expect, timeoutMs, quietMs) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end && !page.isClosed()) {
    try {
      const result = await bounded(page.evaluate(({ expect, quietMs, remaining }) => new Promise(resolve => {
        let timer;
        const observer = new MutationObserver(reset);
        const deadline = setTimeout(() => finish(false), remaining);
        function reset() {
          clearTimeout(timer);
          timer = setTimeout(() => finish(true), quietMs);
        }
        function finish(quiet) {
          clearTimeout(deadline);
          clearTimeout(timer);
          observer.disconnect();
          const checks = {};
          if (expect.text) checks.text = !!document.body?.innerText.includes(expect.text);
          if (expect.url) checks.url = location.href.includes(expect.url);
          if (expect.selector) {
            try {
              checks.selector = Array.from(document.querySelectorAll(expect.selector))
                .some(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
            } catch { checks.selector = false; }
          }
          resolve({ checks, quiet });
        }
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        reset();
      }), { expect, quietMs, remaining: Math.max(1, end - performance.now() - 30) }), end - performance.now());
      report.settled = result.quiet && monitor.quiet(quietMs);
      if (report.checks) report.checks = result.checks;
      if (report.settled && Object.values(result.checks).every(Boolean)) return;
    } catch {
      // Navigation can destroy the old execution context. Retry only the read.
      report.settled = false;
      if (report.checks) report.checks = Object.fromEntries(Object.keys(expect).map(k => [k, false]));
    }
    await delay(Math.min(40, Math.max(0, end - performance.now())));
  }
}

async function observeAction(page, beforeOverview, execute, options = {}) {
  const { expect = {}, timeoutMs = 1800, quietMs = 180, snapshotMs = 3000 } = options;
  if (![timeoutMs, quietMs, snapshotMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 30000)) {
    throw new RangeError('Feedback timeouts must be integers between 1 and 30000 ms');
  }
  if (!expect || typeof expect !== 'object' || Array.isArray(expect) ||
      Object.entries(expect).some(([key, value]) => !['text', 'url', 'selector'].includes(key) ||
        typeof value !== 'string' || !value.trim() || value.length > 2000)) {
    throw new TypeError('Expected text, url or selector strings');
  }
  const report = {
    status: 'executed', settled: false,
    network: { responses: 0, failed: 0, httpErrors: 0, errors: [] },
    pageErrors: 0, navigations: 0, popups: 0,
  };
  if (Object.keys(expect).length) report.checks = Object.fromEntries(Object.keys(expect).map(k => [k, false]));
  const finishErrors = await watchDocument(page);
  const events = monitor(page, report);
  let snapshot = null;
  try {
    await execute();
    await settle(page, report, events, expect, timeoutMs, quietMs);
    if (report.checks) report.status = Object.values(report.checks).every(Boolean) ? 'verified' : 'unverified';
    try {
      snapshot = await bounded(observePage(page, options.observe), snapshotMs, late => late.dispose());
      report.diff = diff(beforeOverview, snapshot.overview);
    } catch {
      report.observationError = page.isClosed() ? 'PAGE_CLOSED' : 'OBSERVATION_FAILED';
    }
    return { snapshot, report };
  } finally {
    events.stop();
    report.pageErrors = Math.max(report.pageErrors, await finishErrors());
  }
}

module.exports = { observeAction };
