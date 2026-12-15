import assert from 'node:assert/strict';
import { appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaBrowser } from './agent-media-lib.mjs';

const b = await mediaBrowser({ name: 'screen-tail', dumps: [], bridge: false, patch: ext =>
  appendFile(join(ext, 'screen/encoder-worker.js'), `
    class VideoEncoder extends globalThis.VideoEncoder {
      constructor(init) {
        const held = [];
        super({ ...init, output: (...args) => held.push(args) });
        this.drain = () => held.splice(0).forEach(args => init.output(...args));
      }
      encode(...args) {
        super.encode(...args);
        postMessage({ type: 'queued', ts: args[0].timestamp / 1000 });
      }
      async flush() {
        await super.flush();
        this.drain();
      }
    }
  `) });
try {
  const rows = await b.settings.evaluate(async () => {
    const worker = new Worker('screen/encoder-worker.js', { type: 'module' });
    const send = (msg, type, transfers = []) => new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === type) resolve(data.lane);
        if (data.type === 'error') reject(new Error(data.message));
      };
      worker.onerror = e => reject(new Error(e.message));
      worker.postMessage(msg, transfers);
    });
    let controller;
    const readable = new ReadableStream({ start(c) { controller = c; } });
    const lane = { startedAt: Date.now() - 100, source: 'session-share', surface: 'window' };
    const options = { lane, laneId: -1, quality: 'standard' };
    await send({ ...options, type: 'start', sessionId: 'one', readable }, 'joined', [readable]);
    await send({ ...options, type: 'join', sessionId: 'two' }, 'joined');
    const cv = new OffscreenCanvas(320, 180);
    cv.getContext('2d').fillRect(0, 0, 320, 180);
    await new Promise(resolve => {
      worker.onmessage = ({ data }) => { if (data.type === 'queued') resolve(); };
      controller.enqueue(new VideoFrame(cv, { timestamp: 0 }));
    });
    const leave = sessionId => send({ sessionId, type: 'leave', endedAt: Date.now() + 1 }, 'stopped');
    const rows = [await leave('one'), await leave('two')];
    worker.terminate();
    return rows.map(l => l.frames);
  });
  assert.deepEqual(rows, [1, 1]);
  console.log('PASS buffered final frame survives both overlapping stops');
  const overlap = await b.settings.evaluate(async () => {
    const { openScreenDB, getLane } = await import('./screen/store.js');
    const db = await openScreenDB();
    const worker = new Worker('screen/encoder-worker.js', { type: 'module' });
    const expect = type => new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === type) resolve(data);
        if (data.type === 'error') reject(new Error(data.message));
      };
      worker.onerror = e => reject(new Error(e.message));
    });
    let controller;
    const readable = new ReadableStream({ start(c) { controller = c; } });
    const lane = { startedAt: Date.now() - 100, source: 'session-share', surface: 'window' };
    const options = { lane, laneId: -1, quality: 'standard' };
    worker.postMessage({ ...options, type: 'start', sessionId: 'early', readable }, [readable]);
    await expect('joined');
    const cv = new OffscreenCanvas(320, 180);
    cv.getContext('2d').fillRect(0, 0, 320, 180);
    controller.enqueue(new VideoFrame(cv, { timestamp: 0 }));
    const { ts } = await expect('queued');
    worker.postMessage({ ...options, type: 'join', sessionId: 'late', lane: { ...lane, startedAt: ts + 100 } });
    await expect('joined');
    controller.enqueue(new VideoFrame(cv, { timestamp: 200000 }));
    const second = await expect('queued');
    worker.postMessage({ type: 'leave', sessionId: 'early', endedAt: ts + 300 });
    await expect('stopped');
    const live = await getLane(db, 'late', -1);
    worker.postMessage({ type: 'leave', sessionId: 'late', endedAt: ts + 400 });
    const saved = await expect('stopped');
    worker.terminate();
    db.close();
    return { live: live.frames, correctStart: live.firstFrameAt === second.ts, saved: saved.lane.frames };
  });
  assert.deepEqual(overlap, { live: 1, correctStart: true, saved: 1 });
  console.log('PASS a buffered pre-join frame does not delay the first valid keyframe until Stop');
} finally {
  await b.close();
  await rm(b.dir, { recursive: true, force: true });
}
