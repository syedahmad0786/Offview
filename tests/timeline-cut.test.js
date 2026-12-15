import test from 'node:test';
import assert from 'node:assert/strict';
import { initialClips, keptZooms, nextKept, removeRange, splitClip, trimEdge, zoomLimit } from '../extension/core/timeline-cut.js';
import { EDIT_LIMITS } from '../extension/core/edit-list.js';

test('a wait between steps can be removed without cutting either step', () => {
  const clips = initialClips(15000, [1000, 13000]);
  assert.deepEqual(clips, [{ from: 0, to: 2500 }, { from: 2500, to: 12300, idle: true }, { from: 12300, to: 15000 }]);
  const kept = removeRange(clips, clips[1].from, clips[1].to);
  assert.equal(nextKept(kept, 2499), 2499);
  assert.equal(nextKept(kept, 2500), 12300);
  assert.equal(nextKept(kept, 15000), null);
  assert.equal(removeRange(kept, 0, 15000), kept);
  assert.equal(removeRange(kept, 2500, 12300), kept);
  assert.equal(removeRange(kept, 250, 250), kept);
});

test('middle deletion by range and by two splits produce the same source intervals', () => {
  const clips = initialClips(12000, []);
  const split = splitClip(splitClip(clips, 3000), 8000);
  assert.equal(split.length, 3);
  assert.equal(splitClip(split, 2999), split);
  assert.equal(splitClip(split, 8000), split);
  const kept = removeRange(clips, 3000, 8000);
  assert.deepEqual(kept, removeRange(split, 3000, 8000));
  assert.deepEqual(kept, [{ from: 0, to: 3000 }, { from: 8000, to: 12000 }]);
  assert.deepEqual(clips, [{ from: 0, to: 12000 }]);
  assert.equal(trimEdge(kept, 0, 'to', 9999, 12000)[0].to, 8000);
  assert.equal(trimEdge(kept, 1, 'from', 2000, 12000)[1].from, 3000);
  assert.equal(trimEdge(kept, 1, 'from', 12000, 12000)[1].from, 11900);
  assert.equal(trimEdge(kept, 0, 'from', -2000, 12000), kept);
});

test('a long task retains the tail and respects the edit segment limit', () => {
  const clips = initialClips(5e6, Array.from({ length: 400 }, (_, i) => i * 10000));
  assert.ok(clips.length <= EDIT_LIMITS.maxSegments);
  assert.equal(clips.reduce((sum, c) => sum + c.to - c.from, 0), 5e6);
  const full = Array.from({ length: EDIT_LIMITS.maxSegments }, (_, i) => ({ from: i * 1000, to: (i + 1) * 1000 }));
  assert.equal(splitClip(full, 500), full);
  assert.equal(removeRange(full, 500, 800), full);
});

test('zooms span a split, skip cuts and stop at the next zoom', () => {
  const clips = splitClip(initialClips(8000, []), 3000);
  const zooms = [{ from: 1000, to: 5000, depth: 1.6 }, { from: 6100, to: 7200, depth: 2 }];
  assert.equal(zoomLimit(clips, zooms, 1000), 5100);
  assert.deepEqual(keptZooms(clips, zooms), zooms);
  const kept = removeRange(clips, 1800, 3800);
  assert.equal(zoomLimit(kept, zooms, 1000), 800);
  assert.equal(zoomLimit(kept, zooms, 2200), 0);
  assert.deepEqual(keptZooms(kept, zooms), [{ from: 1000, to: 1800, depth: 1.6 }, { from: 3800, to: 5000, depth: 1.6 }, zooms[1]]);
  assert.deepEqual(keptZooms(removeRange(kept, 0, 5200), zooms), [zooms[1]]);
});
