// The automatic camera of agent renders (core/media-camera.js): planned per clip from the lane's recorded clicks with
// Studio's camera, and placed in the frame by the painter's placement().
import test from 'node:test';
import assert from 'node:assert/strict';
import { clipActions, clipCamera } from '../extension/core/media-camera.js';
import { CAMERA } from '../extension/core/director.js';
import { placement, AREA } from '../extension/media/paint.js';

const T0 = 1_700_000_000_000;
const tab = (clicks, extra = {}) => ({ clicks: clicks.map(([at, x, y]) => ({ ts: T0 + at, x, y, id: 1 })), sizes: [{ ts: T0, w: 1280, h: 720 }], rois: [], ...extra });

test('clipActions: the clicks inside the clip, with the viewport size of their moment and the recorded region', () => {
  const t = tab([[500, 100, 100], [5000, 900, 500], [9000, 640, 360], [12000, NaN, 5]], {
    sizes: [{ ts: T0, w: 1280, h: 720 }, { ts: T0 + 8000, w: 1000, h: 600 }],
    rois: [{ ts: T0 + 4990, x: 800, y: 440, w: 300, h: 120, grow: false }, { ts: T0 + 5600, x: 800, y: 440, w: 300, h: 260, grow: true }],
  });
  const acts = clipActions(t, T0 + 1000, T0 + 12500);
  assert.deepEqual(acts.map((a) => [a.ts - T0, a.x, a.y, a.w, a.h]), [[5000, 900, 500, 1280, 720], [5600, 900, 500, 1280, 720], [9000, 640, 360, 1000, 600]], 'a click before the clip and one without a position are left out');
  assert.deepEqual(acts[0].roi, { x: 800, y: 440, w: 300, h: 120 });
  assert.deepEqual(acts[1].roi, { x: 800, y: 440, w: 300, h: 260 }, 'a container that grew after the click is followed');
  assert.equal(acts[2].roi, null);
  assert.deepEqual(clipActions(null, 0, 1), []);
  assert.deepEqual(clipActions({ clicks: [] }, 0, 1), []);
});

test('clipCamera: at rest before the click, on the click when it lands, at rest again after the lane goes quiet', () => {
  const cam = clipCamera(clipActions(tab([[5000, 1000, 600]]), T0, T0 + 20000));
  assert.equal(cam.moves, 2);
  assert.equal(cam.at(T0 + 1000), null, 'the whole page before the camera starts to move');
  const there = cam.at(T0 + 5000);
  assert.equal(Math.round(there.z * 100) / 100, CAMERA.zoom);
  assert.ok(Math.abs(there.cx - 1000) < 250 && Math.abs(there.cy - 600) < 200, 'the view is around the click, kept inside the page: ' + JSON.stringify(there));
  const arriving = cam.at(T0 + 5000 - CAMERA.leadMs - CAMERA.transitionMs / 2);
  assert.ok(arriving.z > 1 && arriving.z < CAMERA.zoom, 'it eases in before the click');
  assert.ok(cam.at(T0 + 5000 + CAMERA.holdMs - 1).z > 1.5, 'it holds after the click');
  assert.equal(cam.at(T0 + 5000 + CAMERA.holdMs + CAMERA.transitionMs + 1), null, 'and returns to the whole page');
});

test('clipCamera: clicks close together keep one view; no clicks, no camera; a fast clip moves as calmly', () => {
  const near = clipCamera(clipActions(tab([[3000, 600, 300], [4000, 640, 320], [5000, 620, 310]]), T0, T0 + 20000));
  assert.equal(near.moves, 2, 'one move in and one move out for three clicks in the same place');
  assert.equal(clipCamera([]).moves, 0);
  assert.equal(clipCamera([]).at(T0), null);
  const fast = clipCamera(clipActions(tab([[5000, 1000, 600]]), T0, T0 + 20000), { speed: 4 });
  assert.ok(fast.at(T0 + 5000 - CAMERA.leadMs * 4 - CAMERA.transitionMs * 2), 'at 4x the move in starts four times earlier on the recording clock');
});

test('the same clip gives the same camera', () => {
  const t = tab([[2000, 100, 100], [9000, 1200, 700]]);
  const a = clipCamera(clipActions(t, T0, T0 + 20000)), b = clipCamera(clipActions(t, T0, T0 + 20000));
  for (let at = 0; at < 20000; at += 333) assert.deepEqual(a.at(T0 + at), b.at(T0 + at));
});

test('the final automatic view stays wide when the last click leaves no time to pull back', () => {
  const actions = clipActions(tab([[1000, 80, 640], [5000, 1240, 40]]), T0, T0 + 6541);
  const lastFrame = T0 + 6467;
  const normal = clipCamera(actions, { from: T0 });
  assert.equal(normal.at(lastFrame).z, CAMERA.zoom);
  const final = clipCamera(actions, { from: T0, lastFrame });
  assert.deepEqual(final.at(T0 + 1000), normal.at(T0 + 1000));
  for (let t = T0 + 5000; t <= lastFrame; t += 33) assert.equal(final.at(t), null);
  assert.equal(final.at(lastFrame), null);
  const settled = clipCamera(actions, { from: T0, lastFrame: T0 + 7300 });
  assert.deepEqual(settled.at(T0 + 5000), normal.at(T0 + 5000));
  assert.equal(settled.at(T0 + 7300), null);
});

test('final framing accounts for playback speed, nearby clicks and a growing region', () => {
  const actions = clipActions(tab([[3000, 610, 320], [3500, 620, 330]], {
    rois: [{ ts: T0 + 3500, x: 500, y: 300, w: 240, h: 90 }, { ts: T0 + 3800, x: 500, y: 300, w: 240, h: 240, grow: true }],
  }), T0, T0 + 7000);
  assert.equal(actions.at(-1).ts, T0 + 3800);
  const lastFrame = T0 + 6500;
  assert.equal(clipCamera(actions, { from: T0, lastFrame, speed: 2 }).moves, 0);
  assert.ok(clipCamera(actions, { from: T0, lastFrame }).at(T0 + 3500));
  assert.equal(clipCamera(actions, { from: T0, lastFrame: T0 + 5900 }).at(T0 + 5900), null);
  const burst = Array.from({ length: 24 }, (_, i) => [i * 5, i % 2 ? 1200 : 50, 100]);
  const retimed = clipCamera(clipActions(tab(burst), T0, T0 + 2500), { from: T0, lastFrame: T0 + 2450 });
  assert.equal(retimed.at(T0 + 2450), null, 'even when retiming the opening moves pushes the return past the final frame');
});

test('placement: a camera view fills the page area with the part of the page around it, never outside the page', () => {
  const rest = placement(1280, 720, null);
  assert.deepEqual([Math.round(rest.page.w), rest.page.h, rest.scale], [996, AREA.h, 1]);
  const v = placement(1280, 720, { z: 1.6, cx: 640, cy: 360 });
  assert.equal(v.scale, 1.6);
  assert.deepEqual([Math.round(v.view.w), Math.round(v.view.h)], [Math.round(rest.page.w / 1.6), Math.round(rest.page.h / 1.6)]);
  assert.ok(Math.abs(v.view.x + v.view.w / 2 - (rest.page.x + rest.page.w / 2)) < 0.01, 'centred on the page centre');
  for (const [cx, cy] of [[0, 0], [1280, 720], [-500, 9999]]) {
    const c = placement(1280, 720, { z: 1.8, cx, cy }).view;
    assert.ok(c.x >= rest.page.x - 0.01 && c.y >= rest.page.y - 0.01 && c.x + c.w <= rest.page.x + rest.page.w + 0.01 && c.y + c.h <= rest.page.y + rest.page.h + 0.01, 'inside the page for ' + cx + ',' + cy);
  }
  assert.equal(placement(1280, 720, { z: 1, cx: 5, cy: 5 }).scale, 1);
  assert.equal(placement(1280, 720, { z: 99, cx: 5, cy: 5 }).scale, 4, 'never past the painter\'s own ceiling');
  assert.equal(placement(1280, 720, { z: 1.6, cx: NaN, cy: 5 }).scale, 1);
  assert.ok(placement(1280, 720, [0.5, 0.5, 0.25, 0.25]).scale > 1, 'a zoom rectangle works as before');
});

test('clipCamera: a click right at the start of a clip still starts on the whole page', () => {
  const from = T0 + 4300;   // the beat starts 0.7 s before its first click; the camera would already be moving
  const acts = clipActions(tab([[5000, 1000, 600]]), from, T0 + 20000);
  assert.ok(clipCamera(acts).at(from), 'without the clip start the view is caught halfway');
  const cam = clipCamera(acts, { from });
  assert.equal(cam.at(from), null);
  assert.ok(cam.at(from + 300).z > 1);
  assert.equal(Math.round(cam.at(T0 + 5000).z * 100) / 100, CAMERA.zoom, 'and is on the click when it lands');
  const late = clipCamera(clipActions(tab([[5000, 1000, 600]]), T0 + 4990, T0 + 20000), { from: T0 + 4990 });
  assert.equal(late.at(T0 + 4990), null, 'even when the click is 10 ms in');
  assert.ok(late.at(T0 + 5200).z > 1.5);
});

test('clipCamera: several distant clicks right at the start of a clip open on the whole page and move without a jump', () => {
  const from = T0 + 5000;
  const acts = clipActions(tab([[5000, 100, 80], [5300, 1200, 660], [5450, 100, 660]]), from, T0 + 20000);
  const cam = clipCamera(acts, { from });
  assert.equal(cam.at(from), null, 'the first frame is the whole page');
  assert.equal(cam.at(from - 1), null);
  const rest = { z: 1, cx: 640, cy: 360 };
  let last = rest;
  for (let t = from; t <= from + 3000; t += 1) {   // each millisecond: a fast move is fine, a break in it is not
    const v = cam.at(t) || rest;
    assert.ok(Math.abs(v.z - last.z) < 0.02 && Math.abs(v.cx - last.cx) < 25 && Math.abs(v.cy - last.cy) < 25, 'no jump at ' + (t - from) + ' ms: ' + JSON.stringify([last, v]));
    last = v;
  }
  const settled = cam.at(from + 1400);
  assert.ok(settled.z > 1.5 && settled.cx < 640 && settled.cy > 360, 'it ends on the last click, low on the left: ' + JSON.stringify(settled));
});
