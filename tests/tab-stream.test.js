// The encoder of background tabs (extension/screen/tab-stream.js) with a stand-in for the video database and for the
// browser's encoder: what happens to later tabs when one tab's video could not be started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const standIn = new URL('./fixtures/screen-store-stand-in.mjs', import.meta.url).href;
registerHooks({ resolve: (specifier, context, next) => (specifier === './store.js' && context.parentURL?.endsWith('/screen/tab-stream.js') ? { url: standIn, shortCircuit: true } : next(specifier, context)) });
globalThis.chrome = { runtime: { sendMessage: async () => {} } };
globalThis.VideoEncoder = class {
  static async isConfigSupported() { return { supported: true }; }
  constructor(o) { this.o = o; this.state = 'unconfigured'; }
  configure() { this.state = 'configured'; }
  encode(frame, { keyFrame }) { queueMicrotask(() => this.o.output({ byteLength: 10, timestamp: frame.timestamp, type: keyFrame ? 'key' : 'delta', copyTo() {} }, {})); }
  close() { this.state = 'closed'; }
  async flush() {}
};
globalThis.BroadcastChannel = class { postMessage() {} };
globalThis.VideoFrame = class { constructor(image, o) { this.timestamp = o.timestamp; } close() {} };
globalThis.ImageDecoder = class { async decode() { return { image: { displayWidth: 1280, displayHeight: 720, visibleRect: { x: 0, y: 0 }, close() {} } }; } close() {} };
const { state } = await import(standIn);
await import('../extension/screen/tab-stream.js');
const stream = globalThis.offviewTabStream;

test('a tab whose video could not be started on a full disk starts again, and so does every tab after it', async () => {
  let ts = 1000;
  // the answer to a picture, and what became of it a moment later (the first pictures of a tab are taken over at once)
  const picture = async (tabId) => {
    const answer = await stream.picture({ tabId, ts: ts += 100, kind: 'video', fps: 10 }, 'AAAA').then((r) => r, (e) => ({ error: e.message }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    return answer;
  };
  const lanesOf = (tabId) => state.lanes.filter((l) => l.tabId === tabId).length;
  const gopsOf = (tabId) => state.gops.filter((g) => g.laneId === state.lanes.find((l) => l.tabId === tabId)?.laneId).length;
  await stream.open('s1798064663669995');
  await picture(1);
  await picture(1);
  assert.equal(lanesOf(1), 1);
  assert.ok(gopsOf(1) >= 1, 'the first tab has video');

  state.full = true;
  await picture(2);
  await picture(2);
  assert.equal(lanesOf(2), 0, 'nothing of the second tab could be stored');
  state.full = false;

  // the first tab goes on as before
  const before = gopsOf(1);
  await picture(1);
  await picture(1);
  assert.ok(gopsOf(1) >= before);
  // the tab that began while the disk was full gets its lane with its next pictures
  for (let i = 0; i < 4; i++) await picture(2);
  assert.equal(lanesOf(2), 1, 'the second tab has a lane now');
  assert.ok(gopsOf(2) >= 1, 'and video in it');
  // and a tab opened afterwards is not answered with the old failure: the database is asked, and it gets video
  state.calls.length = 0;
  const answers = [];
  for (let i = 0; i < 3; i++) answers.push(await picture(3));
  assert.ok(state.calls.includes('putLane'), 'the database was asked for the third tab');
  assert.ok(answers.every((a) => !a.error), JSON.stringify(answers));
  assert.equal(lanesOf(3), 1);
  assert.ok(gopsOf(3) >= 1, 'the third tab has video');
  assert.deepEqual(state.lanes.map((l) => l.laneId).sort(), [...new Set(state.lanes.map((l) => l.laneId))].sort(), 'no lane number was given twice');
});
