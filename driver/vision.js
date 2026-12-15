const { createHash } = require('node:crypto');
const { PNG } = require('pngjs');
const { lastHandoff, changed, withAgentControl } = require('../control');

// Keep pixels and dispatch metadata separate. A client cannot supply its own boxes.
const observations = new WeakMap();
const editable = 'input:not([type=button],[type=submit],[type=reset],[type=checkbox],[type=radio]),textarea,[contenteditable],[role=textbox],[role=searchbox]';
const targets = new Set('a link button summary checkbox radio combobox switch tab menuitem option canvas input select textarea textbox searchbox'.split(' '));
const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');
const stale = () => new Error('Vision changed; take a new observation and screenshot');

async function pixels(page) {
  const mask = page.frames().map(frame => frame.locator(editable));
  return page.screenshot({ scale: 'css', type: 'png', mask, maskColor: '#343a40', timeout: 5000 });
}

// Tiny 3x5 digit glyphs. Annotate locally, never pass screenshot data to the site.
const digits = ['75557','26227','71747','71717','55711','74717','74757','71111','75757','75717'];
function annotate(image, { id, x, y, width, height }) {
  function rect(left, top, w, h, color) {
    for (let row = top; row < Math.min(top+h, image.height); row++) {
      for (let col = left; col < Math.min(left+w, image.width); col++) {
        image.data.writeUInt32BE(color, 4 * (row * image.width + col));
      }
    }
  }
  const blue = 0x0045baff;
  rect(x, y, width, 1, blue);
  rect(x, y + height - 1, width, 1, blue);
  rect(x, y, 1, height, blue);
  rect(x + width - 1, y, 1, height, blue);
  const label = String(id);
  const top = y >= 14 ? y - 14 : y;
  const left = Math.max(0, Math.min(x, image.width - (8 * label.length + 4)));
  rect(left, top, 8 * label.length + 4, 14, blue);
  [...label].forEach((n, i) => {
    [...digits[n]].forEach((bits, row) => {
      for (let k = 0; k < 3; k++) {
        if (bits & (4 >> k)) rect(left + 3 + i*8 + 2*k, top + 2 + row*2, 2, 2, 0xffffffff);
      }
    });
  });
}

function render(source, boxes, limit) {
  const ratio = Math.min(1, limit / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * ratio));
  const height = Math.max(1, Math.round(source.height * ratio));
  const sx = width / source.width, sy = height / source.height;
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (Math.floor(y / sy) * source.width + Math.floor(x / sx)) * 4;
      image.data.writeUInt32BE(source.data.readUInt32BE(offset), (y * width + x) * 4);
    }
  }
  const markers = [];
  for (const { id, box } of boxes) {
    const x = Math.max(0, Math.floor(box.x * sx)), y = Math.max(0, Math.floor(box.y * sy));
    const right = Math.min(width, Math.ceil((box.x + box.width) * sx));
    const bottom = Math.min(height, Math.ceil((box.y + box.height) * sy));
    if (right <= x || bottom <= y) continue;
    const marker = { id, x, y, width: right - x, height: bottom - y };
    markers.push(marker);
    annotate(image, marker);
  }
  return { width, height, sx, sy, markers, png: PNG.sync.write(image) };
}

async function captureVision(page, snapshot, { maxDimension = 1280, maxBytes = 2_000_000 } = {}) {
  if (!Number.isInteger(maxDimension) || maxDimension < 128 || maxDimension > 2048 ||
      !Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 4_000_000) {
    throw new RangeError('Invalid screenshot budget');
  }
  return withAgentControl(async () => {
    const generation = (await lastHandoff())?.id;
    const url = page.url();
    if (url !== snapshot.overview.url) throw stale();
    const items = snapshot.overview.items.filter(i => targets.has(i.kind) || targets.has(i.role));
    const boxes = (await Promise.all(items.map(async ({ id }) =>
      ({ id, box: await snapshot.bounds(id) })))).filter(b => b.box);
    const bytes = await pixels(page);
    if (page.url() !== url) throw stale();
    const source = PNG.sync.read(bytes);
    let result = render(source, boxes, maxDimension);
    while (result.png.length > maxBytes) {
      const limit = Math.floor(Math.max(result.width, result.height) * .75);
      if (limit < 128) throw new RangeError('Screenshot exceeds byte budget');
      result = render(source, boxes, limit);
    }
    const { width, height, markers, png, sx, sy } = result;
    const vision = { data: png.toString('base64'), mimeType: 'image/png', width, height, markers };
    observations.set(vision, { page, snapshot, generation, url, hash: fingerprint(bytes), boxes, sx, sy, width, height });
    return vision;
  });
}

async function pointAction(page, snapshot, vision, x, y) {
  return withAgentControl(async () => {
    const state = observations.get(vision);
    if (!state || state.page !== page || state.snapshot !== snapshot || state.url !== page.url()) throw stale();
    observations.delete(vision);
    const handoff = await lastHandoff();
    if (handoff?.id !== state.generation) throw changed(handoff);
    if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= state.width || y >= state.height)
      throw new RangeError('Point outside screenshot');
    const point = { x: x / state.sx, y: y / state.sy };
    const hits = state.boxes.filter(({ box: b }) => point.x >= b.x && point.x < b.x+b.width &&
      point.y >= b.y && point.y < b.y+b.height);
    if (hits.length !== 1) throw new Error('Point must be inside one unambiguous target');
    const { id, box } = hits[0];
    const current = await snapshot.bounds(id);
    if (!current || Object.keys(box).some(k => current[k] !== box[k]) ||
        fingerprint(await pixels(page)) !== state.hash) throw stale();
    // ElementHandle.click(position) checks interception, unlike page.mouse.click.
    return snapshot.perform(id, 'point', point);
  });
}

module.exports = { captureVision, pointAction };
