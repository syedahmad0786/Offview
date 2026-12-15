import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portraitBounds, portraitTransform } from '../extension/stage/portrait.js';
import { coverTransform, Stage } from '../extension/stage/stage.js';

const tab = (extra = {}) => ({ tabId: 7, start: 0, end: 3000, sizes: [{ ts: 0, w: 1280, h: 800 }],
  clicks: [{ ts: 400, x: 150, y: 230 }, { ts: 2100, x: 1210, y: 210 }], events: [], ...extra });
const view = bounds => portraitTransform(984, 1500, 1280, 800, bounds);
const visible = (vt, x) => vt.tx + x * vt.s >= -0.01 && vt.tx + x * vt.s <= 984.01;

test('one fixed portrait crop per visit: no drift, no later visits, no action keeps centre cover', () => {
  const tile = { tab: tab() }, stage = { model: {}, pageClip: { from: 0, to: 2000 } };
  const focus = () => Stage.prototype.portraitFor.call(stage, tile);
  const first = focus();
  assert.equal(first, focus());
  assert.ok(Math.abs(view(first).s - coverTransform(984, 1500, 1280, 800, null).s) < 1e-12);
  assert.equal(view(first).tx, 0);
  stage.pageClip = { from: 401, to: 2100 };
  assert.equal(focus(), null);
  stage.pageClip = { from: 2100, to: 3000 };
  assert.ok(visible(view(focus()), 1210));
  assert.ok(!visible(view(focus()), 150));
});

test('one shot contains the entire clicked control and removed, added, edited or moved results', () => {
  const page = tab({ clicks: [{ ts: 400, id: 8, x: 155, y: 100 }], events: [
    { timestamp: 399, type: 3, data: { source: 0, adds: [{ node: { id: 99 } }] } },
    { timestamp: 403, type: 3, data: { source: 0, removes: [{ id: 10 }], adds: [{ node: { id: 12 } }], texts: [{ id: 14 }], attributes: [{ id: 16 }] } },
    { timestamp: 500, type: 3, data: { source: 0, adds: [{ node: { id: 98 } }] } },
  ] });
  let times;
  const bounds = portraitBounds(page, { from: 400, to: 500 }, (_, checks, include) => {
    times = checks.map(([at, ids]) => [at, ...ids]);
    include(400, 75, 210);
    include(404, 765, 280);
  });
  assert.deepEqual(times, [[400, 8], [403, 10, 14, 16], [404, 12, 14, 16]]);
  const vt = view(bounds);
  assert.ok(visible(vt, 75) && visible(vt, 1045));
  assert.ok(vt.s < 1.6 && vt.s > 984 / 1280);
});

test('a growing input region and two opposite clicks can widen the shot all the way to fit-width', () => {
  const page = tab({ changes: [{ ts: 410, id: 8 }], rois: [
    { ts: 400, x: 400, y: 110, w: 220, h: 90 },
    { ts: 1300, x: 150, y: 110, w: 960, h: 220, grow: true },
  ] });
  const grown = view(portraitBounds(page, { from: 405, to: 2000 }, (_, checks, include) => {
    assert.ok(checks[0][1].has(8));
    include(410, 410, 140);
  }));
  assert.ok(visible(grown, 150) && visible(grown, 1110));
  assert.ok(grown.s > 984 / 1280);
  const both = view(portraitBounds(tab({ clicks: [{ ts: 1, x: 20 }, { ts: 2, x: 1270 }] }), {}));
  assert.equal(both.s, 984 / 1280);
  assert.equal(both.tx, 0);
});

test('an overloaded or incomplete shot stays at fit-width without probing an unbounded replay', () => {
  const page = tab({ clicks: [], changes: Array.from({ length: 200 }, (_, i) => ({ ts: 1200 + i, id: 4 })) });
  let count = 0;
  const measure = () => count++;
  const range = { from: 0, to: 1000 };
  assert.equal(view(portraitBounds(page, {}, measure)).s, 984 / 1280);
  assert.equal(view(portraitBounds(tab({ clicks: [] }), {}, measure, range, [{ tabId: 7, ts: 2200 }])).s, 984 / 1280);
  assert.equal(portraitBounds(tab({ clicks: [] }), {}, measure, range, [{ tabId: 8, ts: 2200 }]), null);
  assert.equal(count, 0);
});
