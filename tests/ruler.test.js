import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rulerConfig, rulerMarks, rulerLabel, MIN_LABEL_SPACING_PX, MIN_TICK_SPACING_PX } from '../extension/core/ruler.js';

const ZOOMS = [0.005, 0.02, 0.1, 0.5, 1, 2.5, 8, 22, 60, 150, 420, 800, 1600, 4000];

test('ruler: intervals at several zooms (pixels per second)', () => {
  assert.deepEqual(rulerConfig(2000), { labelMs: 100, tickMs: 20 });
  assert.deepEqual(rulerConfig(800), { labelMs: 200, tickMs: 50 });
  assert.deepEqual(rulerConfig(300), { labelMs: 500, tickMs: 100 });
  assert.deepEqual(rulerConfig(100), { labelMs: 2000, tickMs: 200 });
  assert.deepEqual(rulerConfig(20), { labelMs: 10000, tickMs: 1000 });
  assert.deepEqual(rulerConfig(5), { labelMs: 30000, tickMs: 5000 });
  assert.deepEqual(rulerConfig(1), { labelMs: 120000, tickMs: 30000 });
});

test('ruler: labels are at least 120 px apart, ticks at least 18 px, and every label lands on a tick', () => {
  for (const pps of ZOOMS) {
    const { labelMs, tickMs } = rulerConfig(pps);
    assert.ok((labelMs / 1000) * pps >= MIN_LABEL_SPACING_PX, `labels at ${pps} px/s are ${(labelMs / 1000) * pps} px apart`);
    assert.equal(MIN_LABEL_SPACING_PX, 120);
    assert.ok((tickMs / 1000) * pps >= MIN_TICK_SPACING_PX || tickMs === labelMs, `ticks at ${pps} px/s`);
    assert.equal(labelMs % tickMs, 0, `tick ${tickMs} divides label ${labelMs}`);
  }
});

test('ruler: zooming in never widens the label interval', () => {
  let last = Infinity;
  for (const pps of ZOOMS) { const { labelMs } = rulerConfig(pps); assert.ok(labelMs <= last); last = labelMs; }
});

test('ruler: marks in a view, laid out on a 1280 px timeline, never come closer than 120 px', () => {
  for (const spanMs of [2000, 9000, 45000, 74618, 600000, 3 * 3600000, 30 * 3600000]) {
    const W = 1280, pps = (W / spanMs) * 1000, from = spanMs * 0.37;
    const { labels, ticks, labelMs, tickMs } = rulerMarks(from, from + spanMs, pps);
    assert.ok(labels.length >= 1, `a label in a ${spanMs} ms view`);
    const xs = labels.map((t) => ((t - from) / spanMs) * W);
    for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= 120 - 1e-6, `labels ${xs[i - 1]} and ${xs[i]}`);
    assert.ok(labels.every((t) => t >= from && t <= from + spanMs));
    assert.ok(ticks.every((t) => t % labelMs !== 0 && t % tickMs === 0), 'ticks subdivide labels and skip label positions');
    if (tickMs < labelMs) assert.ok(ticks.length >= labels.length, 'ticks subdivide');
  }
});

test('ruler: a view starting before the recording gets no negative labels', () => {
  const { labels, ticks } = rulerMarks(-5000, 20000, 50);
  assert.ok(labels[0] === 0 && ticks.every((t) => t > 0));
});

test('ruler: labels read m:ss, h:mm:ss past an hour, and tenths between seconds', () => {
  assert.equal(rulerLabel(0, 1000), '0:00');
  assert.equal(rulerLabel(90000, 10000), '1:30');
  assert.equal(rulerLabel(3723000, 60000), '1:02:03');
  assert.equal(rulerLabel(1500, 500), '0:01.5');
  assert.equal(rulerLabel(2000, 500), '0:02');
  assert.equal(rulerLabel(1200, 200), '0:01.2');
});
