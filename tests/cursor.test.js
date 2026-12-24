import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSession } from '../extension/core/session.js';
import { buildTrack, sampleTrack, Spring, rippleAt, bubbleAt, bubbleTiming } from '../extension/core/cursor.js';

const sample = JSON.parse(fs.readFileSync(new URL('../samples/sample-session.json', import.meta.url)));

test('track is built from mouse moves and interactions, sorted', () => {
  const m = buildSession(sample);
  const tr = buildTrack(m.tabs[0].events);
  const total = m.tabs.reduce((n, t) => n + buildTrack(t.events).length, 0);
  assert.ok(tr.length > 5 && total > 30);
  for (let i = 1; i < tr.length; i++) assert.ok(tr[i].t >= tr[i - 1].t);
});

test('sampling passes through samples and holds before the first move after a long gap', () => {
  const tr = [{ t: 0, x: 0, y: 0 }, { t: 100, x: 100, y: 0 }, { t: 200, x: 200, y: 0 }, { t: 5000, x: 500, y: 500 }];
  assert.equal(sampleTrack(tr, -1), null);
  assert.deepEqual(sampleTrack(tr, 100), { x: 100, y: 0 });
  const mid = sampleTrack(tr, 150);
  assert.ok(mid.x > 100 && mid.x < 200);
  assert.deepEqual(sampleTrack(tr, 3000), { x: 200, y: 0 }, 'holds still during the gap');
  assert.deepEqual(sampleTrack(tr, 9999), { x: 500, y: 500 });
});

for (const speed of [1, 2, 4, 8]) {
  test(`spring-smoothed cursor has no jumps at ${speed}x on the sample session`, () => {
    const m = buildSession(sample);
    const tr = buildTrack(m.tabs[2].events);
    const sp = new Spring();
    let T = tr[0].t, maxStep = 0, px = null, py = null, maxRawStep = 0, rx = null, ry = null;
    const frame = 1000 / 60;
    while (T < tr[tr.length - 1].t) {
      const target = sampleTrack(tr, T);
      sp.step(target, frame);
      if (px != null) maxStep = Math.max(maxStep, Math.hypot(sp.x - px, sp.y - py));
      if (rx != null) maxRawStep = Math.max(maxRawStep, Math.hypot(target.x - rx, target.y - ry));
      px = sp.x; py = sp.y; rx = target.x; ry = target.y;
      T += frame * speed;
    }
    assert.ok(maxStep <= maxRawStep + 1e-6, 'spring never moves further per frame than the raw track');
    assert.ok(Number.isFinite(maxStep));
  });
}

test('spring converges and is stable for large dt', () => {
  const sp = new Spring();
  sp.snap({ x: 0, y: 0 });
  for (let i = 0; i < 120; i++) sp.step({ x: 100, y: 50 }, 16);
  assert.ok(Math.abs(sp.x - 100) < 0.5 && Math.abs(sp.y - 50) < 0.5);
  sp.step({ x: 0, y: 0 }, 5000);
  assert.ok(Number.isFinite(sp.x) && Math.abs(sp.x) <= 100);
});

test('ripples last ~450 ms of wall time at any speed', () => {
  const clicks = [{ ts: 1000, x: 1, y: 1 }];
  assert.equal(rippleAt(clicks, 1200, 1).length, 1);
  assert.equal(rippleAt(clicks, 1500, 1).length, 0);
  assert.equal(rippleAt(clicks, 2500, 4).length, 1);
  assert.ok(Math.abs(rippleAt(clicks, 1225, 1)[0].u - 0.5) < 1e-9);
});

test('bubbles fade in, hold and out; hold shrinks at high speed in wall time', () => {
  const b = [{ ts: 0, text: 'Clicked Send' }];
  assert.equal(bubbleAt(b, 60, 1).phase, 'in');
  assert.equal(bubbleAt(b, 1000, 1).phase, 'hold');
  assert.equal(bubbleAt(b, 1800, 1).phase, 'out');
  assert.equal(bubbleAt(b, 2000, 1), null);
  const w1 = bubbleTiming(1).total, w8 = bubbleTiming(8).total / 8;
  assert.ok(w8 < w1, 'shorter on screen at 8x');
});

test('a pointer has a place only where it is known: not at 0,0 after Enter, and inside a frame only with the frame', () => {
  const at = (t, data) => ({ type: 3, timestamp: t, data }), move = (t, id, x, y) => at(t, { source: 1, positions: [{ id, x, y, timeOffset: 0 }] });
  const inner = { id: 20, type: 0, childNodes: [{ id: 21, type: 2, tagName: 'button', attributes: {}, childNodes: [] }] };
  const events = [{ type: 2, timestamp: 0, data: { node: { id: 1, type: 0, childNodes: [{ id: 2, type: 2, tagName: 'iframe', attributes: {}, childNodes: [] }] } } },
    at(1, { source: 0, isAttachIframe: true, adds: [{ parentId: 2, nextId: null, node: inner }], removes: [], texts: [], attributes: [] }),
    move(100, 1, 50, 60), at(200, { source: 2, type: 2, id: 1, x: 0, y: 0 }), move(3000, 21, 7, 8), move(6000, 1, 90, 90)];
  const track = buildTrack(events), place = p => p.frames ? { x: p.x + 300, y: p.y + 200 } : p;
  assert.deepEqual(track.map(p => [p.t, p.x, p.y, p.frames]), [[100, 50, 60, undefined], [3000, 7, 8, [2]], [6000, 90, 90, undefined]]);
  assert.deepEqual(sampleTrack(track, 1000), { x: 50, y: 60 }, 'after Enter it stays where it was');
  assert.deepEqual(sampleTrack(track, 3000, place), { x: 307, y: 208 });
  assert.equal(sampleTrack(track, 3500, p => p.frames ? null : p), null, 'without the frame there is no pointer');
});
