import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentVideoRunner } from '../extension/agent/video.js';
import { createRouter } from '../extension/agent/router.js';
import { validVideoJobId } from '../extension/agent/protocol.js';
import { OffviewError } from '../agent/client.mjs';
import { toRequest } from '../agent/offview.mjs';
import { toolList } from '../agent/mcp.mjs';
import { fakeDeps } from './agent-fakes.mjs';

const id = 's1000';
const url = `viewer.html?session=${id}`;
const restore = 'Show the browser window containing Offview Studio; export will continue';
const resume = (attempt = 1) => ({ type: 'resume', attempt });
const resumed = (attempt = 1, surface = 'person') => ({ type: 'resume', attempt, surface });
const rendered = { status: 'done', bytes: 2000, frames: 15, mime: 'video/mp4', delivery: 'viewer-requested',
  omittedScenes: [], omittedDurationMs: 0, timelineDurationMs: 1000 };

function channel() {
  const list = new Set();
  return { addListener: f => list.add(f), removeListener: f => list.delete(f), emit: x => Promise.all([...list].map(f => f(x))) };
}

function bench() {
  const state = { enabled: true, allowExport: true, offline: true, revision: 'rev', window: 'minimized',
    tab: { id: 12, windowId: 21, url, status: 'complete', active: true } };
  const ports = [];
  const runner = agentVideoRunner({
    browser: { runtime: { getURL: path => path }, windows: { get: async () => ({ state: state.window }) },
      tabs: { query: async () => [{ ...state.tab }], get: async () => ({ ...state.tab }), connect() {
        const port = { sent: [], onMessage: channel(), onDisconnect: channel(), closed: false,
          postMessage(payload) { this.sent.push(payload); },
          disconnect() { this.closed = true; } };
        ports.push(port);
        return port;
      } } },
    prepare: async () => state.revision,
    validateRevision: async (recording, rev) => recording === id && state.revision === rev,
    getConsent: async () => ({ enabled: state.enabled, allowExport: state.enabled && state.allowExport }),
    offline: async () => state.offline,
  });
  const { deps } = fakeDeps({ exportVideo: runner.start, videoStatus: runner.poll });
  const router = createRouter(deps);
  const call = (cmd, args, via = 'native', signal) => router.handle({ v: 1, id: 1, cmd, args }, { via, signal });
  const deferred = async (reason = 'omitted-majority', signal) => {
    const initial = call('video.export', { id }, 'native', signal);
    await setImmediate();
    const port = ports.at(-1);
    assert.ok(port);
    await port.onMessage.emit({ type: 'defer', status: 'failed', reason });
    return { reply: await initial, port };
  };
  return { state, runner, call, deferred, ports };
}

test('a window minimized during export is checked when the failed offer arrives', async () => {
  const { state, runner, call, ports } = bench();
  state.window = 'normal';
  const initial = call('video.export', { id });
  await setImmediate();
  state.window = 'minimized';
  await ports[0].onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
  const { error } = await initial;
  assert.equal(error.message, restore);
  assert.equal((await runner.poll(id, error.jobId)).status, 'waiting_for_visibility');
  runner.cancel(error.jobId);
});

test('a covered non-minimized owner can defer majority omissions, not unrelated render failures', async () => {
  const { state, runner, deferred } = bench();
  state.window = 'normal';
  const covered = await deferred('omitted-majority');
  assert.equal(covered.reply.error.message, restore);
  assert.equal((await runner.poll(id, covered.reply.error.jobId)).status, 'waiting_for_visibility');
  runner.cancel(covered.reply.error.jobId);
  const checksum = await deferred('privacy-checksum');
  assert.equal(checksum.reply.error.code, 'needs_person');
  assert.equal(checksum.reply.error.jobId, undefined);
  assert.equal(checksum.port.closed, true);
});

test('minimized background omission defers, native caller may leave, verified result remains pollable', async () => {
  const { state, runner, call, deferred } = bench();
  const client = new AbortController();
  const { reply, port } = await deferred('omitted-majority', client.signal);
  assert.deepEqual(port.sent[0], { id, revision: 'rev', allowDefer: true, onScreen: false });
  assert.equal(port.sent[1].type, 'deferred');
  assert.ok(port.sent[1].expiresAt > Date.now());
  assert.equal(reply.ok, false);
  const { jobId } = reply.error;
  assert.ok(validVideoJobId(jobId));
  assert.deepEqual(reply.error, { code: 'needs_person', message: restore, jobId, recordingId: id });
  assert.deepEqual(new OffviewError(reply.error.code, reply.error.message, null, reply.error).toJSON(), reply.error);
  client.abort();
  assert.equal(port.closed, false);
  assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, status: 'waiting_for_visibility', message: restore });
  assert.equal((await call('video.export', { id })).error.code, 'conflict');
  const other = await call('video.status', { id: 'wrong-recording', jobId });
  assert.deepEqual(other.error, (await call('video.status', { id, jobId: crypto.randomUUID() })).error);
  assert.equal((await call('video.status', { id, jobId }, 'message')).error.code, 'forbidden');
  assert.equal((await call('video.status', { id, jobId }, 'page')).result.status, 'waiting_for_visibility');
  assert.equal((await call('video.status', { id: 'latest', jobId })).error.code, 'bad_request');

  state.window = 'normal';
  await Promise.all([port.onMessage.emit(resume()), port.onMessage.emit(resume())]);
  assert.deepEqual(port.sent.slice(2), [resumed()]);
  await port.onMessage.emit(resume());
  assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, status: 'rendering', surface: 'person' });
  await port.onMessage.emit({ ...rendered, title: 'private title', path: '/private/video.mp4' });
  await port.onMessage.emit({ ...rendered, bytes: 9999 });
  assert.equal(port.closed, true);
  state.revision = 'edited after download';
  state.offline = false;
  assert.deepEqual(await runner.poll(id, jobId), { id, jobId, ...rendered, surface: 'person' });
});

test('ineligible reasons and non-majority failures in normal windows cannot enqueue a deferred job', async () => {
  for (const scenario of [{ window: 'normal', reason: 'unsupported' }, { window: 'minimized', reason: 'source' },
    { window: 'minimized', reason: 'forbidden' }]) {
    const { state, deferred } = bench();
    state.window = scenario.window;
    const { reply, port } = await deferred(scenario.reason);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.jobId, undefined);
    assert.equal(port.sent.length, 1);
    assert.equal(port.closed, true);
  }
});

test('an unavailable background codec can wait for the protected visible renderer', async () => {
  const { runner, deferred } = bench();
  const { reply } = await deferred('unsupported');
  assert.equal(reply.error.message, restore);
  assert.equal((await runner.poll(id, reply.error.jobId)).status, 'waiting_for_visibility');
  runner.cancel(reply.error.jobId);
});

test('resume reauthorizes ownership, source revision, consent and offline policy', async () => {
  for (const change of [
    { field: 'enabled', value: false, code: 'disabled' },
    { field: 'allowExport', value: false, code: 'forbidden' },
    { field: 'offline', value: false, code: 'forbidden' },
    { field: 'revision', value: 'edited', code: 'conflict' },
    { field: 'tab', value: { id: 12, windowId: 99, active: true, url }, code: 'cancelled' },
  ]) {
    const { state, runner, deferred } = bench();
    const { reply, port } = await deferred('privacy-checksum');
    state.window = 'normal';
    state[change.field] = change.value;
    await port.onMessage.emit(resume());
    assert.equal(port.closed, true);
    assert.equal(port.sent.length, 2);
    await assert.rejects(runner.poll(id, reply.error.jobId), { code: change.code });
  }
});

test('a late selection or hidden preflight re-arms the same job, ignoring stale attempt tokens', async () => {
  const { state, runner, deferred } = bench();
  const { reply, port } = await deferred();
  const { jobId } = reply.error;
  state.window = 'normal';
  state.tab.active = false;
  await port.onMessage.emit(resume());
  assert.deepEqual(port.sent.at(-1), { type: 'wait', attempt: 1 });
  assert.equal((await runner.poll(id, jobId)).status, 'waiting_for_visibility');

  state.tab.active = true;
  await port.onMessage.emit(resume(2));
  assert.deepEqual(port.sent.at(-1), resumed(2));
  await port.onMessage.emit({ type: 'wait', attempt: 1 });
  assert.equal((await runner.poll(id, jobId)).status, 'rendering');
  await port.onMessage.emit({ type: 'wait', attempt: 2 });
  assert.deepEqual(port.sent.at(-1), { type: 'wait', attempt: 2 });
  assert.equal((await runner.poll(id, jobId)).status, 'waiting_for_visibility');

  await port.onMessage.emit(resume(2));
  await port.onMessage.emit(resume(3));
  assert.deepEqual(port.sent.at(-1), resumed(3));
  await port.onMessage.emit(rendered);
  assert.equal((await runner.poll(id, jobId)).frames, rendered.frames);
  assert.equal(port.closed, true);
});

test('viewer cancellation, bridge loss and cleared consent do not leave resumable jobs', async () => {
  for (const action of ['cancel', 'disconnect', 'bridge-lost', 'request-lost', 'revoke']) {
    const { state, runner, deferred } = bench();
    const { reply, port } = await deferred();
    if (action === 'cancel') await port.onMessage.emit({ type: 'cancel' });
    if (action === 'disconnect') await port.onDisconnect.emit();
    if (action === 'bridge-lost') runner.invalidate();
    if (action === 'request-lost') runner.cancel(reply.error.jobId);
    if (action === 'revoke') runner.revoke();
    state.window = 'normal';
    state.revision = 'edited after cancellation';
    await port.onMessage.emit(resume());
    assert.equal(port.sent.length, 2);
    assert.equal(port.closed, true);
    await assert.rejects(runner.poll(id, reply.error.jobId), { code: action === 'revoke' ? 'not_found' : 'cancelled' });
  }
});

test('"Agents can export" turned off: a waiting job cannot resume or be polled, a finished one is not handed out, a new start is refused', async () => {
  const off = { code: 'forbidden', message: /Agents can export/ };
  const waitingJob = bench();
  const { reply, port } = await waitingJob.deferred();
  waitingJob.state.allowExport = false;
  await assert.rejects(waitingJob.runner.poll(id, reply.error.jobId), off);
  waitingJob.state.window = 'normal';
  await port.onMessage.emit(resume());
  assert.equal(port.sent.filter((m) => m.type === 'resume').length, 0, 'Studio is never told to render');
  assert.equal(port.closed, true);
  // turned back on: the job the person cut off stays dead
  waitingJob.state.allowExport = true;
  await assert.rejects(waitingJob.runner.poll(id, reply.error.jobId), { code: 'forbidden' });

  const finished = bench();
  const done = await finished.deferred();
  finished.state.window = 'normal';
  await done.port.onMessage.emit(resume());
  await done.port.onMessage.emit(rendered);
  assert.equal((await finished.runner.poll(id, done.reply.error.jobId)).status, 'done');
  finished.state.allowExport = false;
  await assert.rejects(finished.runner.poll(id, done.reply.error.jobId), off);

  const fresh = bench();
  fresh.state.allowExport = false;
  await assert.rejects(fresh.runner.start(id), off);
  assert.equal(fresh.ports.length, 0, 'Studio is not opened');
});

// consent.js keeps the switches in IndexedDB: one key-value store is all it uses
function fakeIndexedDB() {
  const kv = new Map();
  const request = (run) => { const r = {}; queueMicrotask(() => { r.result = run(); r.onsuccess?.(); }); return r; };
  const db = { transaction() {
    const tx = { objectStore: () => ({ get: (k) => request(() => kv.get(k)), put: (v, k) => request(() => { kv.set(k, structuredClone(v)); queueMicrotask(() => tx.oncomplete?.()); }) }) };
    return tx;
  } };
  return { open: () => request(() => db) };
}

test('Settings turning "Agents can export" off ends a waiting or rendering video export; other switches leave it alone', async () => {
  const store = {};
  globalThis.indexedDB = fakeIndexedDB();
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p, connectNative() { throw new Error('no host'); } },
    alarms: { onAlarm: { addListener() {} }, create() {}, clear: async () => {} },
    storage: { session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) }, local: { remove: async () => {} } },
  };
  const { installAgent } = await import('../extension/agent/sw-agent.js');
  const { getConsent } = await import('../extension/agent/consent.js');
  const state = { window: 'minimized', tab: { id: 12, windowId: 21, url, status: 'complete', active: true } };
  const ports = [];
  const runner = agentVideoRunner({
    browser: { runtime: { getURL: path => path }, windows: { get: async () => ({ state: state.window }) },
      tabs: { query: async () => [{ ...state.tab }], get: async () => ({ ...state.tab }), connect() {
        const port = { sent: [], onMessage: channel(), onDisconnect: channel(), closed: false,
          postMessage(payload) { this.sent.push(payload); }, disconnect() { this.closed = true; } };
        ports.push(port);
        return port;
      } } },
    prepare: async () => 'rev', validateRevision: async () => true, getConsent, offline: async () => true,
  });
  let revoked = 0;
  const { deps } = fakeDeps({ exportVideo: runner.start, videoStatus: runner.poll });
  const agent = installAgent(Object.assign(deps, { revokeDeferredVideo: () => { revoked++; runner.revoke(); } }));
  const settings = { id: 'ext', url: 'chrome-extension://ext/settings.html' };
  const waiting = async () => {
    const started = runner.start(id).catch((e) => e);
    const at = ports.length;
    for (let i = 0; i < 50 && ports.length === at; i++) await setImmediate();
    const port = ports.at(-1);
    await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
    const e = await started;
    assert.equal(e.code, 'needs_person');
    return { jobId: e.jobId, port };
  };
  assert.equal((await agent.onConsent({ set: { enabled: true } }, settings)).allowExport, true);
  const job = await waiting();
  await agent.onConsent({ set: { allowRaw: true, autoExportSop: true, autoStopMinutes: 5 } }, settings);
  assert.equal(revoked, 0);
  assert.equal((await runner.poll(id, job.jobId)).status, 'waiting_for_visibility');

  // an agent page cannot flip the switch; Settings can
  assert.match((await agent.onConsent({ set: { allowExport: false } }, { id: 'ext', url: 'chrome-extension://ext/agent.html' })).error, /Only Offview Settings/);
  assert.equal(revoked, 0);
  const next = await agent.onConsent({ set: { allowExport: false } }, settings);
  assert.deepEqual([next.enabled, next.allowExport], [true, false]);
  assert.equal(revoked, 1);
  assert.equal(job.port.closed, true);
  await assert.rejects(runner.poll(id, job.jobId), { code: 'forbidden', message: /Agents can export/ });
  state.window = 'normal';
  await job.port.onMessage.emit(resume());
  assert.equal(job.port.sent.filter((m) => m.type === 'resume').length, 0);
  await assert.rejects(runner.start(id), { code: 'forbidden' });

  // back on: the old job is gone for good and the renderer is free for a new export
  await agent.onConsent({ set: { allowExport: true } }, settings);
  await assert.rejects(runner.poll(id, job.jobId), { code: 'not_found' });
  const again = await waiting();
  assert.notEqual(again.jobId, job.jobId);
  await agent.onConsent({ set: { enabled: false } }, settings);
  assert.equal(revoked, 2);
  assert.equal(again.port.closed, true);

  // a hidden-Studio background job that is still rendering ends the same way
  const on = await agent.onConsent({ set: { enabled: true, allowExport: true } }, settings);
  assert.deepEqual([on.enabled, on.allowExport], [true, true]);
  state.tab.active = false;
  const starting = runner.start(id);
  const at = ports.length;
  for (let i = 0; i < 50 && ports.length === at; i++) await setImmediate();
  const bg = ports.at(-1);
  await bg.onMessage.emit({ type: 'background' });
  const rendering = await starting;
  assert.deepEqual([rendering.status, rendering.surface], ['rendering', 'background']);
  assert.equal((await runner.poll(id, rendering.jobId)).status, 'rendering');
  await agent.onConsent({ set: { allowExport: false } }, settings);
  assert.equal(revoked, 3);
  assert.equal(bg.closed, true, 'the background render is stopped');
  await assert.rejects(runner.poll(id, rendering.jobId), { code: 'forbidden' });
  await bg.onMessage.emit(rendered);
  await agent.onConsent({ set: { allowExport: true } }, settings);
  await assert.rejects(runner.poll(id, rendering.jobId), { code: 'not_found' }, 'a late result is never handed out');
  await agent.onConsent({ set: { enabled: false } }, settings);
  runner.revoke();
  delete globalThis.chrome;
  delete globalThis.indexedDB;
});

test('terminal jobs are bounded and expired outcomes are no longer published', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { runner, deferred } = bench();
  const ids = [];
  for (let i = 0; i < 17; i++) {
    const { reply, port } = await deferred();
    ids.push(reply.error.jobId);
    await port.onMessage.emit({ type: 'cancel' });
  }
  await assert.rejects(runner.poll(id, ids[0]), { code: 'not_found' });
  await assert.rejects(runner.poll(id, ids[1]), { code: 'cancelled' });
  t.mock.timers.tick(600000);
  await assert.rejects(runner.poll(id, ids[16]), { code: 'not_found' });
});

test('wall expiry is enforced by both poll and resume even before worker timers fire', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  for (const action of ['poll', 'resume']) {
    const { state, runner, deferred } = bench();
    const { reply, port } = await deferred();
    t.mock.timers.tick(3600000);
    state.window = 'normal';
    if (action === 'resume') await port.onMessage.emit(resume());
    await assert.rejects(runner.poll(id, reply.error.jobId), { code: 'timeout' });
    assert.equal(port.sent.length, 2);
    assert.equal(port.closed, true);
  }
});

test('re-arming keeps the original hour deadline, while an accepted render has its own timeout', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { state, runner, deferred } = bench();
  for (const rearm of [true, false]) {
    const { reply, port } = await deferred();
    const { jobId } = reply.error;
    const expiry = port.sent[1].expiresAt;
    assert.equal(expiry - Date.now(), 3600000);
    t.mock.timers.tick(3599999);
    state.window = 'normal';
    await port.onMessage.emit(resume());
    assert.equal((await runner.poll(id, jobId)).status, 'rendering');
    t.mock.timers.tick(2);
    if (rearm) {
      await port.onMessage.emit({ type: 'wait', attempt: 1 });
      await assert.rejects(runner.poll(id, jobId), { code: 'timeout' });
    } else {
      await port.onMessage.emit(rendered);
      assert.equal((await runner.poll(id, jobId)).status, 'done');
    }
    state.window = 'minimized';
  }
});

test('CLI and MCP expose only explicit session and opaque job id for polling', () => {
  const jobId = crypto.randomUUID();
  assert.deepEqual(toRequest(['video-status', id, jobId]).args, { id, jobId });
  assert.deepEqual(toolList().find(t => t.name === 'offview_export_video_status').inputSchema.required, ['id', 'jobId']);
});
