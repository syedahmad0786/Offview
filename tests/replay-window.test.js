import test from 'node:test';
import assert from 'node:assert/strict';
import { fromCheckpoint, replayPagesAt, replayWindow } from '../extension/core/replay-window.js';
import '../extension/shared/recorder.js';

test('minute windows preserve the same origin across playback, including exact end', () => {
  const start = 1000, end = start + 8 * 3600000;
  assert.deepEqual(replayWindow(start, end, start + 7 * 3600000 + 250), { from: start + 7 * 3600000, to: start + 7 * 3600000 + 120000 });
  assert.deepEqual(replayWindow(start, end, Infinity), { from: end - 120000, to: end });
});

test('page selection preserves each current tab and future navigation, not historical pages', () => {
  const pages = [
    { tabId: 1, firstFull: 1 }, { tabId: 1, firstFull: 60 },
    { tabId: 2, firstFull: 80 }, { tabId: 1, firstFull: 130 },
    { tabId: 2, firstFull: 180 },
  ];
  assert.deepEqual(replayPagesAt(pages, 100, 150), [pages[1], pages[2], pages[3]]);
});

test('a checkpoint replays its own viewport and the following deltas, not pre-checkpoint mutations', () => {
  const events = [2, 3, 4, 3, 2, 3].map((type, timestamp) => ({ type, timestamp }));
  assert.deepEqual(fromCheckpoint(events, 4), [events[2], events[4], events[5]]);
});

test('capture does not split checkout metadata and snapshot at the batch event limit', () => {
  const q = globalThis.ABX.rec.createQueue({ maxEvents: 2 });
  assert.equal(q.push({ type: 3, timestamp: 20 }), false);
  assert.equal(q.push({ type: 4, timestamp: 21 }), false);
  assert.equal(q.push({ type: 2, timestamp: 22 }), true);
  const msg = q.build({});
  assert.equal(msg.checkpoint, 22);
  assert.deepEqual(JSON.parse(msg.json).map((e) => e.type), [3, 4, 2]);
});
