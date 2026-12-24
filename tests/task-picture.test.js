// The Task film's picture of a tab: where the tab shows its own video, its rebuilt page is not made and decoded under it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

// What a browser gives the picture, as little of it as update() touches.
class Watch { observe() {} disconnect() {} takeRecords() { return []; } }
let stamp = 0;
class Canvas { getContext() { return { drawImage() {}, getImageData: () => {
  const data = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 16; i++) if (stamp & (1 << i)) { const a = (((i >> 2) * 4 + 2) * 16 + (i % 4) * 4 + 2) * 4; data[a] = data[a + 1] = data[a + 2] = 255; }
  return { data };
} }; } }
Object.assign(globalThis, { MutationObserver: Watch, OffscreenCanvas: Canvas });
const { TaskPicture } = await import('../extension/stage/task-picture.js');

// A snapshotter that answers as core/dom-snapshot.js does: it leaves out what skip names, and asks windowFrame for the
// picture of a canvas unless a mask lies over it.
function scene({ masked = false } = {}) {
  const page = { contentDocument: { scrollingElement: { scrollLeft: 0, scrollTop: 0 } } }, canvas = {}, made = [], decoded = [];
  const picture = { canvas, drawnT: 1000 };
  const snapper = { render(root, opts) {
    const parts = [];
    if (!opts.skip?.(page)) parts.push('<page ' + opts.frame(page).key + '>');
    const src = !masked && opts.windowFrame?.(canvas);
    parts.push(src ? '<img ' + src + '>' : '<canvas>');
    made.push(parts.join(''));
    return { pieces: ['<svg>' + parts.join('') + '</svg>'], units: [], stats: { elements: parts.length, reused: 0, masked: 0, bytes: 100 } };
  } };
  const decode = async pieces => {
    decoded.push(pieces.join(''));
    stamp = 0;
    for (const m of pieces.at(-1).matchAll(/<rect x="(\d+)" y="(\d+)" width="4" height="4" fill="#fff"\/>/g)) stamp |= 1 << (Number(m[2]) / 4 * 4 + Number(m[1]) / 4);
    return { close() {} };
  };
  return { page, picture, made, decoded, snapper, decode };
}
const task = (s, film) => new TaskPicture({ snapper: s.snapper, decode: s.decode, frame: () => ({ key: 'page-1' }), privacy: null, stats: { serialiseMs: 0, decodeMs: 0, elements: 0, reused: 0, masked: 0, bytes: 0, maxBytes: 0 }, canvas: () => null, film });
const root = {};
const draw = (t, s, T) => t.update(t.part(7, root), { width: 640, height: 400, T, fonts: false, page: s.page, picture: s.picture });

test('a tab that shows its own video is drawn without the rebuilt page under it', async () => {
  const s = scene(), t = task(s, (el, T) => 'data:image/jpeg;base64,' + T);
  assert.equal(await draw(t, s, 1000), true);
  assert.deepEqual(s.made, ['<img data:image/jpeg;base64,1000>'], 'the page is not in the markup, and the part is made once');
  assert.ok(!s.decoded[0].includes('<page'), 'nor is it decoded');
  // the next picture of the video: again only the picture
  s.picture.drawnT = 1100;
  assert.equal(await draw(t, s, 1100), true);
  assert.equal(s.made.length, 2);
  assert.ok(!s.made[1].includes('<page'));
  // nothing new: nothing is made
  assert.equal(await draw(t, s, 1100), false);
  assert.equal(s.made.length, 2);
});

test('a tab without its own picture at this moment keeps its rebuilt page', async () => {
  // no video picture here (a gap, an excluded page, something hidden by hand): film gives nothing
  const s = scene(), t = task(s, () => null);
  assert.equal(await draw(t, s, 1000), true);
  assert.deepEqual(s.made, ['<page page-1><canvas>']);
  // no tab video in this export at all
  const plain = scene(), p = task(plain, undefined);
  assert.equal(await draw(p, plain, 1000), true);
  assert.deepEqual(plain.made, ['<page page-1><canvas>']);
});

test('where the picture is not taken after all, the part is made once more with its page', async () => {
  // a mask lies over the canvas: the snapshot does not ask for the picture, so the page must not be missing
  const s = scene({ masked: true }), t = task(s, () => 'data:image/jpeg;base64,AAAA');
  assert.equal(await draw(t, s, 1000), true);
  assert.deepEqual(s.made, ['<canvas>', '<page page-1><canvas>']);
  assert.ok(s.decoded.at(-1).includes('<page page-1>'), 'what is decoded and drawn holds the page');
  assert.equal(s.decoded.length, 1, 'the markup without page and picture is never decoded');
});
