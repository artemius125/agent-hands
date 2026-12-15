const { randomUUID } = require('node:crypto');
const { withAgentControl, lastHandoff, changed } = require('../control');
const { observePage } = require('./observe');
const { observeAction } = require('./feedback');
const { captureVision, pointAction } = require('./vision');

// Snapshot ids are local to one document. Never bind an old id to a new snapshot,
// even when two concurrent calls arrive with the same revision.
class DriverSession {
  constructor(page) {
    this.page = page;
    this.context = page.context();
    this.observeOptions = {};
    this.pages = new Map();
    this.track = tab => {
      if (this.pages.has(tab) || tab.isClosed()) return;
      const forget = () => {
        this.pages.delete(tab);
        tab.off('popup', this.track);
      };
      this.pages.set(tab, { id: randomUUID(), forget });
      tab.on('popup', this.track);
      tab.once('close', forget);
    };
    this.track(page);
  }

  tabs(tabId) {
    return withAgentControl(async () => {
      const current = await lastHandoff();
      if (this.started && current?.id !== this.generation) throw changed(current);
      if (tabId) {
        const selected = [...this.pages].find(([, info]) => info.id === tabId);
        if (!selected) throw new Error('Unknown or closed tab');
        const [page] = selected;
        await page.bringToFront();
        await this.replace(null);
        this.page = page;
        this.observeOptions = {};
      }
      return { tabs: await Promise.all([...this.pages].map(async ([page, info]) => ({
        tabId: info.id, current: page === this.page, title: (await page.title().catch(() => '')).slice(0, 160)
      }))) };
    });
  }

  async replace(snapshot) {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    this.image = null;
    this.revision = snapshot ? randomUUID() : null;
    if (previous) await previous.dispose().catch(() => {});
    return { revision: this.revision, overview: snapshot?.overview };
  }

  async guard(revision) {
    const current = await lastHandoff();
    if (current?.id !== this.generation) throw changed(current);
    if (!this.snapshot || revision !== this.revision || this.page.isClosed()) {
      throw Object.assign(new Error('Stale revision. Observe the page again before deciding.'), {code:'STALE_REVISION'});
    }
  }

  observe(options = {}) {
    return withAgentControl(async () => {
      const current = await lastHandoff();
      if (this.started && current?.id !== this.generation) throw changed(current);
      const snapshot = await observePage(this.page, options);
      this.started = true;
      this.generation = current?.id;
      this.observeOptions = options;
      return this.replace(snapshot);
    });
  }

  resume() {
    return withAgentControl(async () => {
      const { page, snapshot, handoff } = await require('./driver').resumePage(this.context);
      this.page = page;
      this.track(page);
      this.generation = handoff.id;
      this.started = true;
      this.observeOptions = {};
      return this.replace(snapshot);
    }, { acceptHandoff: true });
  }

  read(revision, id, options) {
    return withAgentControl(async () => {
      await this.guard(revision);
      return this.snapshot.readRegion(id, options);
    });
  }

  vision(revision, options) {
    return withAgentControl(async () => {
      await this.guard(revision);
      this.image = await captureVision(this.page, this.snapshot, options);
      this.imageId = randomUUID();
      const { data, mimeType, width, height, markers } = this.image;
      return { data, mimeType, width, height, markers, imageId: this.imageId };
    });
  }

  async act({ revision, action, id, value, x, y, imageId, expect, compact = false,
    queueMs = 15000, timeoutMs, skipIfMet = false }) {
    if (!Number.isInteger(queueMs) || queueMs < 1 || queueMs > 30000)
      throw new RangeError('queueMs must be between 1 and 30000');
    const deadline = performance.now() + queueMs;
    // The caller must not be able to mutate a queued decision.
    expect = structuredClone(expect);
    value = structuredClone(value);
    return withAgentControl(async () => {
      await this.guard(revision);
      const page = this.page;
      let inputMatched;
      const execute = async () => {
        await this.snapshot.assertCurrent();
        if (performance.now() >= deadline)
          throw Object.assign(new Error('Queued action expired. Observe again.'), {code:'QUEUE_EXPIRED'});
        switch (action) {
          case 'navigate': {
            const url = new URL(value);
            if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
              throw new Error('Use an HTTP(S) URL without credentials');
            return page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
          }
          case 'back': case 'forward':
            return page[action === 'back' ? 'goBack' : 'goForward']({ waitUntil: 'domcontentloaded', timeout: 15000 });
          case 'scroll':
            if (!Number.isInteger(value) || Math.abs(value) > 4000) throw new RangeError('Scroll range is ±4000 CSS px');
            return page.mouse.wheel(0, value);
          case 'point':
            if (!this.image || this.imageId !== imageId) throw new Error('Capture a fresh image first');
            return pointAction(page, this.snapshot, this.image, x, y);
          case 'fill':
            inputMatched = await this.snapshot.perform(id, action, value);
            return;
          case 'click': case 'select': case 'press':
          case 'check': case 'uncheck': case 'hover': case 'upload':
            return this.snapshot.perform(id, action, value);
          default: throw new Error('Unsupported action');
        }
      };
      try {
        const observe = { ...this.observeOptions };
        if (['navigate','back','forward'].includes(action)) observe.offset = 0;
        const { snapshot, report } = await observeAction(page, this.snapshot.overview, execute,
          { expect, observe, timeoutMs, skipIfMet });
        if (action === 'fill' && !report.skipped) {
          report.inputMatched = inputMatched;
          if (inputMatched !== true) report.status = 'unverified';
        }
        this.observeOptions = observe;
        const result = await this.replace(snapshot);
        if (compact) delete result.overview;
        return { ...result, report };
      } catch (error) {
        // The page may have processed the input even if transport or observation failed.
        await this.replace(null);
        throw error;
      }
    }, {deadline});
  }

  async dispose() {
    for (const [page, { forget }] of this.pages) {
      page.off('close', forget);
      forget();
    }
    await this.replace(null);
  }
}
module.exports = { DriverSession };
