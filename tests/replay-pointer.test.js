import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pointerReplayEvents } from '../extension/stage/replay-pointer.js';

const meta = (t) => ({ type: 4, timestamp: t, data: { href: 'https://moons.example/', width: 1280, height: 720 } });
const full = (t) => ({ type: 2, timestamp: t, data: { node: { type: 0, id: 1, childNodes: [] }, initialOffset: { top: 0, left: 0 } } });
const mutation = (t) => ({ type: 3, timestamp: t, data: { source: 0, texts: [], attributes: [], removes: [{ parentId: 6, id: 7 }], adds: [] } });
const move = (t, offsets) => ({ type: 3, timestamp: t, data: { source: 1, positions: offsets.map((o, i) => ({ x: i, y: i, id: 6, timeOffset: o })) } });

test('a backdated move becomes zero-offset events at its sample times, ordered before the later mutation', () => {
  const events = [meta(0), full(1), mutation(24452), move(24659, [-376]), move(25100, [-420, -300, -150])];
  const copy = structuredClone(events);
  const out = pointerReplayEvents(events);
  assert.deepEqual(out.map((e) => [e.timestamp, e.data.source ?? null]), [[0, null], [1, null], [24283, 1], [24452, 0], [24680, 1], [24800, 1], [24950, 1]]);
  assert.ok(out.filter((e) => e.data.source === 1).every((e) => e.data.positions.length === 1 && e.data.positions[0].timeOffset === 0));
  assert.deepEqual(out.filter((e) => e.data.source === 1).map((e) => e.data.positions[0].x), [0, 0, 1, 2]);
  assert.deepEqual(events, copy);
});

test('samples are not moved before the snapshot that starts their document', () => {
  const out = pointerReplayEvents([meta(0), full(1), meta(25600), full(25601), move(25900, [-400, -200, -50])]);
  assert.deepEqual(out.slice(-3).map((e) => e.timestamp), [25601, 25700, 25850]);
  assert.equal(out[3].type, 2);
});

test('events with nothing to move are returned as they are; equal times keep their order', () => {
  const plain = [meta(0), full(1), move(100, [0]), mutation(200)];
  assert.equal(pointerReplayEvents(plain), plain);
  const early = [move(5, [-3]), meta(10), full(11)];
  assert.equal(pointerReplayEvents(early)[0].timestamp, 5);
  assert.equal(pointerReplayEvents(early)[0].data.positions[0].timeOffset, 0);
  const out = pointerReplayEvents([meta(0), full(1), mutation(300), move(500, [-200])]);
  assert.deepEqual(out.slice(2).map((e) => e.data.source), [0, 1]);
});
