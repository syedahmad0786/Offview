import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANE, packGop, gopFrame, gopOffsets, shouldCut, gopIndexAt, frameIndexAt, decodePlan, nextLaneId, isScreenLane,
  encodeSize, bitrateFor, sizePerMinute, laneSpan, laneActivity } from '../extension/core/screen-lane.js';

const F = (ts, key, n) => ({ ts, key, data: new Uint8Array(n).fill(key ? 7 : 1) });

test('packGop keeps frame order, times, key flags and bytes', () => {
  const g = packGop([F(1000, true, 5), F(1100, false, 2), F(1350, false, 3)], { laneId: -1, codec: 'avc1.640033', w: 10, h: 8 });
  assert.equal(g.n, 3);
  assert.equal(g.t0, 1000);
  assert.equal(g.t1, 1350);
  assert.equal(g.bytes, 10);
  assert.deepEqual([...g.sizes], [5, 2, 3]);
  assert.deepEqual([...g.keys], [1, 0, 0]);
  const f = gopFrame(g, 2);
  assert.equal(f.ts, 1350);
  assert.equal(f.key, false);
  assert.deepEqual([...f.data], [1, 1, 1]);
  assert.deepEqual([...gopOffsets(g)], [0, 5, 7, 10]);
  assert.equal(g.codec, 'avc1.640033');
});

test('a GOP must start with a key frame and cannot be empty', () => {
  assert.throws(() => packGop([F(1, false, 1)]), /key frame/);
  assert.throws(() => packGop([]), /empty/);
});

test('shouldCut closes a GOP on time, size or frame count', () => {
  const g = { t0: 0, n: 3, bytes: 100 };
  assert.equal(shouldCut(g, LANE.keyMs - 1), false);
  assert.equal(shouldCut(g, LANE.keyMs), true);
  assert.equal(shouldCut(g, 10, LANE.maxGopBytes), true);
  assert.equal(shouldCut({ t0: 0, n: LANE.maxGopFrames, bytes: 1 }, 10), true);
  assert.equal(shouldCut(null, 1e9), false);
  assert.equal(shouldCut({ t0: 0, n: 0, bytes: 0 }, 1e9), false);
});

test('gopIndexAt finds the GOP on screen at T (the last that started at or before T)', () => {
  const t0s = [1000, 11000, 25000];
  assert.equal(gopIndexAt(t0s, 999), -1);
  assert.equal(gopIndexAt(t0s, 1000), 0);
  assert.equal(gopIndexAt(t0s, 10999), 0);
  assert.equal(gopIndexAt(t0s, 11000), 1);
  assert.equal(gopIndexAt(t0s, 24000), 1);  // idle gap: the last frame of GOP 1 stays on screen
  assert.equal(gopIndexAt(t0s, 9e12), 2);
  assert.equal(gopIndexAt([], 5), -1);
});

test('frameIndexAt finds the last frame at or before T', () => {
  const ts = [1000, 1100, 1350];
  assert.equal(frameIndexAt(ts, 999), -1);
  assert.equal(frameIndexAt(ts, 1000), 0);
  assert.equal(frameIndexAt(ts, 1349.9), 1);
  assert.equal(frameIndexAt(ts, 5000), 2);
});

test('decodePlan: forward inside a GOP continues, backward or another GOP restarts at the key frame', () => {
  const t0s = [0, 10000];
  const tsOf = [[0, 100, 200, 300], [10000, 10100]];
  const get = (g) => tsOf[g];
  assert.deepEqual(decodePlan(t0s, get, -5, null), { none: true });
  assert.deepEqual(decodePlan(t0s, get, 250, null), { gop: 0, from: 0, to: 2, reset: true });
  assert.deepEqual(decodePlan(t0s, get, 250, { gop: 0, frame: 2 }), { hold: true, gop: 0, frame: 2 });
  assert.deepEqual(decodePlan(t0s, get, 310, { gop: 0, frame: 1 }), { gop: 0, from: 2, to: 3, reset: false });
  assert.deepEqual(decodePlan(t0s, get, 120, { gop: 0, frame: 3 }), { gop: 0, from: 0, to: 1, reset: true });
  assert.deepEqual(decodePlan(t0s, get, 10050, { gop: 0, frame: 3 }), { gop: 1, from: 0, to: 0, reset: true });
  assert.deepEqual(decodePlan(t0s, () => null, 10050, null), { load: 1 });
});

test('lane ids are negative and never reuse an id in the session', () => {
  assert.equal(nextLaneId([]), -1);
  assert.equal(nextLaneId([5, 12, -1]), -2);
  assert.equal(nextLaneId([-1, -3]), -4);
  assert.equal(isScreenLane(-2), true);
  assert.equal(isScreenLane(42), false);
  assert.equal(isScreenLane('x'), false);
});

test('encodeSize caps the long edge and keeps sides even; bitrate grows with pixels', () => {
  assert.deepEqual(encodeSize(3840, 2160, 'standard'), { w: 3840, h: 2160 });
  assert.deepEqual(encodeSize(3840, 2160, 'light'), { w: 2560, h: 1440 });
  assert.deepEqual(encodeSize(1565, 1005, 'standard'), { w: 1564, h: 1004 });
  assert.deepEqual(encodeSize(7680, 4320, 'standard'), { w: 3840, h: 2160 });
  assert.ok(bitrateFor(3840, 2160, 'standard') > bitrateFor(1920, 1080, 'standard'));
  assert.equal(bitrateFor(1920, 1080, 'standard'), 900_000);
  assert.ok(bitrateFor(100, 100, 'standard') >= 300_000);
});

test('sizePerMinute: idle costs nothing, 4K costs more than 1080p, light costs less than standard', () => {
  const k4 = sizePerMinute(3840, 2160), hd = sizePerMinute(1920, 1080), l4 = sizePerMinute(3840, 2160, 'light');
  assert.equal(k4.idle, 0);
  assert.ok(k4.active > hd.active);
  assert.ok(l4.active < k4.active);
  assert.ok(k4.busy > k4.active);
  // the fitted model against the measured points (docs/SCREEN-CAPTURE.md): 1080p 3-5 / 14, 4K 6-8.5 / 20-28 MB a minute
  assert.ok(hd.active >= 3 && hd.active <= 5 && hd.busy >= 12 && hd.busy <= 16, JSON.stringify(hd));
  assert.ok(k4.active >= 6 && k4.active <= 8.5 && k4.busy >= 20 && k4.busy <= 28, JSON.stringify(k4));
});

test('laneSpan runs from the capture start to its end, even long after the last frame', () => {
  assert.deepEqual(laneSpan({ startedAt: 100, endedAt: 9000, lastFrameAt: 500 }, [100]), { start: 100, end: 9000 });
  assert.deepEqual(laneSpan({ lastFrameAt: 500 }, [100]), { start: 100, end: 500 });
});

test('laneActivity puts changed frames into buckets', () => {
  const d = laneActivity([{ t0: 0, t1: 1000, n: 3, ts: [0, 600, 1000] }], 0, 2000, 500);
  assert.equal(d.length, 5);
  assert.equal(d[0], 0.25);
  assert.equal(d[1], 0.25);
  assert.equal(d[2], 0.25);
  assert.equal(d[3], 0);
});

test('planScreenTrim keeps the GOP on screen at "from" and drops the rest outside the range', async () => {
  const { planScreenTrim } = await import('../extension/core/screen-lane.js');
  const t0s = [0, 10000, 20000, 30000, 40000];
  assert.deepEqual(planScreenTrim(t0s, 15000, 31000), [0, 40000]);
  assert.deepEqual(planScreenTrim(t0s, -5, 100000), []);
  assert.deepEqual(planScreenTrim(t0s, 20000, 20000), [0, 10000, 30000, 40000]);
});
