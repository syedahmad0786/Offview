// Recorded video and audio across a seek (stage/replay-media.js). In a browser: tests/e2e/jump-state.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holdMedia } from '../extension/stage/replay-media.js';

function replay() {
  const on = {}, node = { currentTime: 0, duration: 60, readyState: 4, paused: true, play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } };
  const events = [];
  const r = { on: (name, f) => { on[name] = f; }, getMirror: () => ({ getNode: (id) => (id === 2 ? node : null) }), getMetaData: () => ({ startTime: 1000 }),
    config: { speed: 1 }, now: 0, running: false, getCurrentTime: () => r.now, service: { state: { matches: () => r.running, context: { events } } } };
  const build = () => on['fullsnapshot-rebuilded']({ timestamp: 1000, data: { node: { id: 1, childNodes: [{ id: 2, tagName: 'video', attributes: { rr_mediaState: 'paused', rr_mediaCurrentTime: 4 } }] } } });
  const cast = (time, data) => events.push({ type: 3, timestamp: 1000 + time, data: { source: 7, id: 2, ...data } });
  const at = async (now, running = false) => { holdMedia(r); build(); r.now = now; r.running = running; on.flush(); await null; return [node.currentTime, node.paused]; };
  return { r, node, cast, at, on };
}

test('a paused element stands at its recorded place', async () => {
  const { at, cast } = replay();
  assert.deepEqual(await at(9000), [4, true]);
  cast(10000, { type: 2, currentTime: 20 });
  assert.deepEqual(await at(12000), [20, true]);
});

test('a playing element has moved on by the time played, runs only while the replay runs, and stops at its end', async () => {
  const { at, cast } = replay();
  cast(10000, { type: 0, currentTime: 20 });
  assert.deepEqual(await at(15000), [25, true]);
  assert.deepEqual(await at(16000, true), [26, false]);
  assert.deepEqual(await at(90000, true), [60, true]);
  cast(20000, { type: 3, currentTime: 30, volume: 0.5, muted: true });
  assert.deepEqual(await at(21000), [31, true]);
  cast(22000, { type: 1, currentTime: 32 });
  assert.deepEqual(await at(40000), [32, true]);
});

test('a looping element wraps round', async () => {
  const { at, cast, node } = replay();
  node.loop = true;
  cast(0, { type: 0, currentTime: 50 });
  assert.deepEqual(await at(15000), [5, true]);
});

test('an element keeps pace when the replay changes speed', async () => {
  const { r, at, cast, node, on } = replay();
  cast(10000, { type: 0, currentTime: 20 });
  await at(15000, true);
  assert.equal(node.playbackRate, 1);
  r.config.speed = 0.5;
  on['state-change']({ speed: {} });
  await null;
  assert.equal(node.playbackRate, 0.5);
});

test('another clip in the same element starts at its beginning', async () => {
  const { at, cast, on, r, node } = replay();
  cast(10000, { type: 2, currentTime: 30, volume: 0.5 });
  assert.deepEqual(await at(12000), [30, true]);
  on['event-cast']({ type: 3, timestamp: 14000, data: { source: 0, adds: [], attributes: [{ id: 2, attributes: { src: 'next' } }] } });
  node.currentTime = 0;
  r.now = 15000;
  on.flush();
  await null;
  assert.deepEqual([node.currentTime, node.paused, node.volume], [0, true, 0.5]);
});
