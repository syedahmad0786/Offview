import { test } from 'node:test';
import assert from 'node:assert/strict';
import { containFit, toNorm, dragToBox, boxToRect, boxToVideo, activeBoxes, sanitizeBoxes, boxAt, moveBox, drawBoxes, BLUR_PAD, MASK_FILL } from '../extension/core/screen-blur.js';

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) <= e, a + ' != ' + b);

test('containFit letterboxes a 16:9 video in a 4:3 box and pillarboxes it in a tall box', () => {
  const f = containFit(1920, 1080, 800, 600);
  near(f.s, 800 / 1920); near(f.w, 800); near(f.h, 450); near(f.x, 0); near(f.y, 75);
  const g = containFit(1920, 1080, 400, 900);
  near(g.w, 400); near(g.y, (900 - 225) / 2);
  const p = containFit(1000, 1000, 1600, 900);
  near(p.x, 350); near(p.w, 900);
  assert.deepEqual(containFit(0, 0, 10, 10), { x: 0, y: 0, w: 0, h: 0, s: 0 });
});

test('a drag in tile pixels becomes the same normalised box whatever the tile size', () => {
  const small = containFit(3840, 2160, 640, 360), big = containFit(3840, 2160, 1920, 1080);
  const a = dragToBox(64, 36, 320, 180, small), b = dragToBox(192, 108, 960, 540, big);
  for (const k of ['x', 'y', 'w', 'h']) near(a[k], b[k]);
  near(a.x, 0.1); near(a.y, 0.1); near(a.w, 0.4); near(a.h, 0.4);
});

test('drag direction does not matter and the letterbox is excluded', () => {
  const f = containFit(1920, 1080, 800, 600); // picture from y=75 to y=525
  const box = dragToBox(700, 590, 100, 10, f);
  near(box.y, 0); near(box.y + box.h, 1);
  near(box.x, 100 / 800); near(box.w, 600 / 800);
});

test('a click or a sliver is not a box', () => {
  const f = containFit(1920, 1080, 800, 450);
  assert.equal(dragToBox(10, 10, 12, 200, f), null);
  assert.equal(dragToBox(10, 10, 200, 13, f), null);
  assert.notEqual(dragToBox(10, 10, 20, 20, f), null);
});

test('boxToRect inverts dragToBox', () => {
  const f = containFit(1280, 720, 900, 700);
  const box = dragToBox(100, 200, 400, 380, f);
  const r = boxToRect(box, f);
  near(r.x, 100, 1e-6); near(r.y, 200, 1e-6); near(r.w, 300, 1e-6); near(r.h, 180, 1e-6);
});

test('boxToVideo rounds outwards with padding and stays inside the frame', () => {
  const r = boxToVideo({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, 1000, 500);
  assert.equal(r.x, Math.floor((0.1 - BLUR_PAD) * 1000));
  assert.equal(r.x + r.w, Math.ceil((0.1 + 0.2 + BLUR_PAD) * 1000));
  assert.equal(r.y, Math.floor((0.1 - BLUR_PAD) * 500));
  const edge = boxToVideo({ x: 0.9, y: 0.95, w: 0.1, h: 0.05 }, 1000, 500);
  assert.equal(edge.x + edge.w, 1000);
  assert.equal(edge.y + edge.h, 500);
  const whole = boxToVideo({ x: 0, y: 0, w: 1, h: 1 }, 3840, 2160);
  assert.deepEqual(whole, { x: 0, y: 0, w: 3840, h: 2160 });
});

test('drawBoxes paints every box as an opaque fill over its whole outward-rounded pixel rect, tiny boxes included', () => {
  const calls = [];
  const ctx = { save() {}, restore() {}, set fillStyle(v) { this.fs = v; }, set globalAlpha(v) { this.ga = v; }, set globalCompositeOperation(v) { this.op = v; }, fillRect(x, y, w, h) { calls.push({ x, y, w, h, fs: this.fs, ga: this.ga, op: this.op }); } };
  const tiny = { x: 200 / 1280, y: 200 / 720, w: 10 / 1280, h: 10 / 720 }, big = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  drawBoxes(ctx, [tiny, big], 1280, 720);
  assert.equal(calls.length, 2);
  for (const [c, b] of [[calls[0], tiny], [calls[1], big]]) {
    assert.deepEqual({ x: c.x, y: c.y, w: c.w, h: c.h }, boxToVideo(b, 1280, 720));
    assert.equal(c.fs, MASK_FILL); assert.equal(c.ga, 1); assert.equal(c.op, 'source-over');
    assert.ok(c.x <= b.x * 1280 && c.y <= b.y * 720 && c.x + c.w >= (b.x + b.w) * 1280 && c.y + c.h >= (b.y + b.h) * 720);
  }
});

test('activeBoxes: whole-lane boxes always, ranged boxes only inside their range, other lanes never', () => {
  const boxes = [
    { id: 'a', laneId: -1, x: 0, y: 0, w: 0.1, h: 0.1, from: null, to: null },
    { id: 'b', laneId: -1, x: 0, y: 0, w: 0.1, h: 0.1, from: 1000, to: 2000 },
    { id: 'c', laneId: -2, x: 0, y: 0, w: 0.1, h: 0.1, from: null, to: null },
    { id: 'd', laneId: -1, x: 0, y: 0, w: 0.1, h: 0.1, from: 1500, to: null },
  ];
  assert.deepEqual(activeBoxes(boxes, -1, 500).map((b) => b.id), ['a']);
  assert.deepEqual(activeBoxes(boxes, -1, 1000).map((b) => b.id), ['a', 'b']);
  assert.deepEqual(activeBoxes(boxes, -1, 1800).map((b) => b.id), ['a', 'b', 'd']);
  assert.deepEqual(activeBoxes(boxes, -1, 2001).map((b) => b.id), ['a', 'd']);
  assert.deepEqual(activeBoxes(boxes, -2, 0).map((b) => b.id), ['c']);
});

test('sanitizeBoxes clamps into the frame and drops malformed boxes', () => {
  const out = sanitizeBoxes([
    { id: 1, laneId: -1, x: -0.2, y: 0.5, w: 0.5, h: 0.9, from: null, to: null },
    { id: 2, laneId: -1, x: 0.5, y: 0.5, w: 0, h: 0.1 },
    { id: 3, laneId: 'x', x: 0, y: 0, w: 1, h: 1 },
    { id: 4, laneId: -1, x: 0, y: 0, w: 1, h: 1, from: 50, to: 10 },
    { id: 5, laneId: -1, x: 0.2, y: 0.2, w: NaN, h: 0.1 },
    null,
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { id: '1', laneId: -1, x: 0, y: 0.5, w: 0.5, h: 0.5, from: null, to: null });
  assert.deepEqual(sanitizeBoxes('nope'), []);
});

test('boxAt picks the topmost box under the pointer; moveBox keeps the box inside', () => {
  const f = containFit(1000, 1000, 1000, 1000);
  const boxes = [{ id: 'low', x: 0, y: 0, w: 0.5, h: 0.5 }, { id: 'top', x: 0.25, y: 0.25, w: 0.5, h: 0.5 }];
  assert.equal(boxAt(boxes, 300, 300, f).id, 'top');
  assert.equal(boxAt(boxes, 100, 100, f).id, 'low');
  assert.equal(boxAt(boxes, 900, 900, f), null);
  const m = moveBox({ x: 0.8, y: 0.1, w: 0.3, h: 0.2 }, 0.5, -0.5);
  near(m.x, 0.7); near(m.y, 0);
});
