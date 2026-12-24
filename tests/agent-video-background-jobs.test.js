import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentVideoRunner } from '../extension/agent/video.js';
import { createRouter } from '../extension/agent/router.js';
import { validVideoJobId } from '../extension/agent/protocol.js';
import { fakeDeps } from './agent-fakes.mjs';

const id = 's1000';
const url = `viewer.html?session=${id}`;
const restore = 'Show the browser window containing Offview Studio; export will continue';
const rendered = { status: 'done', bytes: 2000, frames: 15, mime: 'video/mp4', delivery: 'viewer-requested',
  omittedScenes: [], omittedDurationMs: 0, timelineDurationMs: 1000 };
const doneKeys = ['bytes', 'delivery', 'frames', 'id', 'jobId', 'mime', 'omittedDurationMs', 'omittedScenes', 'status', 'surface', 'timelineDurationMs'];

function channel() {
  const list = new Set();
  return { addListener: f => list.add(f), removeListener: f => list.delete(f), emit: x => Promise.all([...list].map(f => f(x))) };
}

function bench(options = {}) {
  // Studio (tab 12) and the person's tab (7) share window 21; `updates` records every tab the worker selected.
  const state = { enabled: true, offline: true, revision: 'rev', window: 'normal', keepalive: 0, person: 7, updates: [],
    tab: { id: 12, windowId: 21, url, status: 'complete', active: false } };
  const activeTab = () => (state.tab.active ? { ...state.tab } : { id: state.person, windowId: 21, url: 'https://example.test/', active: true });
  const ports = [];
  const runner = agentVideoRunner({
    browser: { runtime: { getURL: path => path, getPlatformInfo: async () => { state.keepalive++; return {}; } },
      windows: { get: async () => ({ state: state.window, focused: state.focused ?? true }) },
      tabs: { query: async q => (q.active ? [activeTab()] : [{ ...state.tab }]),
        get: async tabId => (tabId === state.tab.id ? { ...state.tab } : tabId === state.person ? activeTab() : undefined),
        async update(tabId, { active }) {
          state.updates.push(tabId);
          if (state.refuseSelect) return { id: tabId, active: false };
          if (active && tabId === state.tab.id) state.tab.active = true;
          else if (active) { state.tab.active = false; state.person = tabId; }
          return { id: tabId, active };
        },
        connect() {
        const port = { sent: [], onMessage: channel(), onDisconnect: channel(), closed: false,
          postMessage(payload) { this.sent.push(payload); },
          disconnect() { this.closed = true; } };
        ports.push(port);
        return port;
      } } },
    prepare: async () => state.revision,
    validateRevision: async (recording, rev) => recording === id && state.revision === rev,
    getConsent: async () => ({ enabled: state.enabled }),
    offline: async () => state.offline,
    ...options,
  });
  const { deps } = fakeDeps({ exportVideo: runner.start, videoStatus: runner.poll });
  const router = createRouter(deps);
  const call = (cmd, args, via = 'native', signal) => router.handle({ v: 1, id: 1, cmd, args }, { via, signal });
  // Hidden Studio: the viewer reports that it chose the background renderer, and the export call answers at once.
  const started = async (via = 'native', signal) => {
    const initial = call('video.export', { id }, via, signal);
    await setImmediate();
    const port = ports.at(-1);
    assert.ok(port);
    await port.onMessage.emit({ type: 'background' });
    return { reply: await initial, port };
  };
  return { state, runner, call, started, ports };
}

test('a hidden-Studio export answers with a job at once and the status carries the protected result', async () => {
  for (const via of ['native', 'page']) {
    const { state, runner, call, started } = bench();
    const { reply, port } = await started(via);
    assert.equal(reply.ok, true);
    const { jobId } = reply.result;
    assert.ok(validVideoJobId(jobId));
    assert.deepEqual(reply.result, { id, status: 'rendering', jobId, surface: 'background' });
    assert.deepEqual(port.sent, [{ id, revision: 'rev', allowDefer: true, onScreen: false }]);
    assert.equal(port.closed, false);
    assert.deepEqual((await call('video.status', { id, jobId }, via)).result, { id, jobId, status: 'rendering', surface: 'background' });
    assert.equal((await call('video.export', { id }, via)).error.code, 'conflict', 'one agent video at a time');
    assert.equal((await call('video.status', { id, jobId }, 'message')).error.code, 'forbidden');
    await port.onMessage.emit({ type: 'progress' });
    assert.deepEqual((await call('video.status', { id, jobId }, via)).result.status, 'rendering');
    await port.onMessage.emit({ ...rendered, title: 'private title', url: 'https://private.example/', path: '/private/video.mp4' });
    assert.equal(port.closed, true);
    const done = (await call('video.status', { id, jobId }, via)).result;
    assert.deepEqual(Object.keys(done).sort(), doneKeys);
    assert.deepEqual(done, { id, jobId, ...rendered, surface: 'background' });
    assert.deepEqual(state.updates, [], 'stay hidden: the worker never selects a tab');
    assert.deepEqual(await runner.poll(id, jobId), done, 'the outcome stays pollable');
    const next = await started(via);
    assert.equal(next.reply.result.status, 'rendering', 'a finished job releases the single-video lock');
    runner.cancel(next.reply.result.jobId);
  }
});

test('background job failures report the same fixed errors, with omission numbers for a majority omission', async () => {
  const omissions = { omittedScenes: [{ tab: 1, fromMs: 0, toMs: 4000, durationMs: 4000 }], omittedDurationMs: 4000, timelineDurationMs: 6000 };
  for (const [message, code, extra] of [
    [{ status: 'failed', reason: 'omitted-majority', ...omissions, title: 'private' }, 'needs_person', omissions],
    [{ status: 'failed', reason: 'privacy-checksum' }, 'needs_person', {}],
    [{ status: 'cancelled', reason: 'user' }, 'cancelled', {}],
    [{ status: 'failed', reason: 'stalled' }, 'export_failed', {}],
  ]) {
    const { call, started } = bench();
    const { reply, port } = await started();
    const { jobId } = reply.result;
    await port.onMessage.emit(message);
    const { error } = await call('video.status', { id, jobId });
    assert.equal(error.code, code, JSON.stringify(error));
    assert.equal(error.jobId, undefined);
    for (const [k, v] of Object.entries(extra)) assert.deepEqual(error[k], v);
    assert.ok(!JSON.stringify(error).includes('private'));
    if (message.reason === 'privacy-checksum') assert.match(error.message, /privacy checksum/);
  }
});

test('only painting or preparing a video holds the recording against a delayed Aside reply', async () => {
  const { state, runner, started } = bench();
  state.window = 'minimized';
  const { reply, port } = await started();
  try {
    assert.equal(runner.rendering(id), true);
    await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
    assert.equal((await runner.poll(id, reply.result.jobId)).status, 'waiting_for_visibility');
    assert.equal(runner.rendering(id), false);
    state.window = 'normal';
    state.tab.active = true;
    await port.onMessage.emit({ type: 'resume', attempt: 1 });
    assert.equal(runner.rendering(id), true);
  } finally { runner.cancel(reply.result.jobId); }
  assert.equal(runner.rendering(id), false);
});

test('a background job that must wait for Studio becomes waiting_for_visibility, then resumes to done', async () => {
  const { state, call, started } = bench();
  state.window = 'minimized';
  const { reply, port } = await started();
  const { jobId } = reply.result;
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  assert.equal(port.sent[1].type, 'deferred');
  assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, status: 'waiting_for_visibility', message: restore });
  state.window = 'normal';
  state.tab.active = true;
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  assert.deepEqual(port.sent.at(-1), { type: 'resume', attempt: 1, surface: 'person' });
  assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, status: 'rendering', surface: 'person' });
  await port.onMessage.emit(rendered);
  assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, ...rendered, surface: 'person' });
  assert.deepEqual(state.updates, [], 'a minimized window is never brought forward by the worker');
});

test('a covered background job waiting after a majority omission reports the numeric omission fields', async () => {
  const { state, runner, call, started } = bench();
  state.tab.active = true;
  const omissions = { omittedScenes: [{ tab: 1, fromMs: 1000, toMs: 6000, durationMs: 5000 }], omittedDurationMs: 5000, timelineDurationMs: 6000 };
  const { reply, port } = await started();
  const { jobId } = reply.result;
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority', ...omissions, title: 'private' });
  assert.deepEqual((await call('video.status', { id, jobId })).result,
    { id, jobId, status: 'waiting_for_visibility', message: restore, ...omissions });
  runner.cancel(jobId);
  await assert.rejects(runner.poll(id, jobId), { code: 'cancelled' });
});

test('a background failure that cannot wait ends the job with the manual-export error', async () => {
  const { state, call, started } = bench();
  state.tab.active = true;
  const { reply, port } = await started();
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  assert.equal(port.closed, true);
  const { error } = await call('video.status', { id, jobId: reply.result.jobId });
  assert.equal(error.code, 'needs_person');
  assert.match(error.message, /No download was requested/);
});

test('cancel before the job id: the caller abort reaches Studio and no job is left', async () => {
  const { runner, call, ports } = bench();
  const client = new AbortController();
  const initial = call('video.export', { id }, 'native', client.signal);
  await setImmediate();
  client.abort();
  const reply = await initial;
  assert.equal(reply.error.code, 'cancelled');
  assert.equal(ports[0].closed, true);
  await ports[0].onMessage.emit({ type: 'background' });
  const again = call('video.export', { id });
  await setImmediate();
  await ports[1].onMessage.emit({ type: 'background' });
  assert.equal((await again).result.status, 'rendering');
  runner.revoke();
});

test('Studio cancel, Studio closing, invalidation, request loss and revoke end a background job', async () => {
  for (const action of ['studio-cancel', 'viewer-cancel', 'disconnect', 'source-changed', 'bridge-lost', 'request-lost', 'revoke', 'settings']) {
    const { state, runner, started } = bench();
    const { reply, port } = await started();
    const { jobId } = reply.result;
    if (action === 'studio-cancel') await port.onMessage.emit({ status: 'cancelled', reason: 'user' });
    if (action === 'viewer-cancel') await port.onMessage.emit({ type: 'cancel' });
    if (action === 'disconnect') await port.onDisconnect.emit();
    if (action === 'source-changed') runner.invalidate(id);
    if (action === 'bridge-lost') runner.invalidate();
    if (action === 'request-lost') runner.cancel(jobId);
    if (action === 'revoke') runner.revoke();
    if (action === 'settings') state.offline = false;
    const code = { 'source-changed': 'conflict', revoke: 'not_found', settings: 'forbidden' }[action] || 'cancelled';
    await assert.rejects(runner.poll(id, jobId), { code }, action);
    assert.equal(port.closed, true, action);
    await port.onMessage.emit(rendered);
    await assert.rejects(runner.poll(id, jobId), { code }, `${action}: a late result is not published`);
  }
});

test('a background job may run past the initial 110 s limit, up to its own hour deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  const { state, runner, started } = bench();
  const { reply, port } = await started();
  const { jobId } = reply.result;
  t.mock.timers.tick(5 * 60 * 1000);
  assert.equal((await runner.poll(id, jobId)).status, 'rendering', 'past 110 s the job is still rendering');
  assert.equal(port.closed, false);
  assert.ok(state.keepalive >= 14, `the worker keeps itself alive while rendering (${state.keepalive} calls)`);
  await port.onMessage.emit(rendered);
  let calls = state.keepalive;
  t.mock.timers.tick(60000);
  assert.ok(state.keepalive > calls, 'the finished outcome is kept alive until a caller reads it');
  assert.equal((await runner.poll(id, jobId)).status, 'done');
  t.mock.timers.tick(20000);
  calls = state.keepalive;
  t.mock.timers.tick(120000);
  assert.equal(state.keepalive, calls, 'keepalive stops once no video is active and every outcome was read');

  const late = await started();
  t.mock.timers.tick(60 * 60 * 1000);
  assert.equal(late.port.closed, true, 'the worker timer ends an overdue job');
  await assert.rejects(runner.poll(id, late.reply.result.jobId), { code: 'timeout', message: /60 minutes/ });
});

test('an unread outcome keeps the worker only for its retention time', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  const { state, runner, started } = bench();
  const { reply, port } = await started();
  await port.onMessage.emit(rendered);
  t.mock.timers.tick(10 * 60 * 1000 + 20000);
  const calls = state.keepalive;
  t.mock.timers.tick(120000);
  assert.equal(state.keepalive, calls, 'an outcome nobody reads stops keeping the worker after ten minutes');
  await assert.rejects(runner.poll(id, reply.result.jobId), { code: 'not_found' });
});

test('poll enforces the job deadline even when worker timers have not fired', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { runner, started } = bench();
  const { reply, port } = await started();
  t.mock.timers.tick(60 * 60 * 1000);
  await assert.rejects(runner.poll(id, reply.result.jobId), { code: 'timeout' });
  assert.equal(port.closed, true);
});

test('the visible native path still answers with the direct result after the render', async () => {
  const { runner, call, ports } = bench();
  const initial = call('video.export', { id });
  await setImmediate();
  await ports[0].onMessage.emit({ ...rendered, title: 'private' });
  const reply = await initial;
  assert.deepEqual(reply.result, { id, ...rendered, surface: 'visible' });
  assert.equal(ports[0].closed, true);
  const next = call('video.export', { id });
  await setImmediate();
  await ports[1].onMessage.emit(rendered);
  assert.equal((await next).result.status, 'done');
  runner.revoke();
});

test('fallback: a background render that fails its checks selects Studio in its shown window, then restores the earlier tab', async () => {
  for (const reason of ['privacy-checksum', 'omitted-majority']) {
    const { state, call, started } = bench();
    const extra = reason === 'omitted-majority' ? { omittedScenes: [{ tab: 1, fromMs: 0, toMs: 4000, durationMs: 4000 }], omittedDurationMs: 4000, timelineDurationMs: 6000 } : {};
    const { reply, port } = await started();
    const { jobId } = reply.result;
    assert.deepEqual(state.updates, [], 'nothing is selected while the background renderer works');
    await port.onMessage.emit({ type: 'defer', status: 'failed', reason, ...extra });
    assert.deepEqual(state.updates, [12], 'the continuation offer selects Studio once, without a window focus');
    assert.equal(port.sent[1].type, 'deferred');
    assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, status: 'rendering', surface: 'selected' });
    await port.onMessage.emit({ type: 'resume', attempt: 1 });
    assert.deepEqual(port.sent.at(-1), { type: 'resume', attempt: 1, surface: 'selected' });
    await port.onMessage.emit(rendered);
    await setImmediate();
    assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, ...rendered, surface: 'selected' });
    assert.deepEqual(state.updates, [12, 7], 'the earlier tab is selected again when the job ends');
    assert.equal(state.tab.active, false);
  }
});

test('fallback: a tab the person selected meanwhile is left alone', async () => {
  const { state, call, started } = bench();
  const { reply, port } = await started();
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'encode' });
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  state.tab.active = false;
  state.person = 9;
  await port.onMessage.emit(rendered);
  await setImmediate();
  assert.equal((await call('video.status', { id, jobId: reply.result.jobId })).result.surface, 'selected');
  assert.deepEqual(state.updates, [12], 'no restore over the person\'s own choice');
  assert.equal(state.person, 9);
});

test('fallback: a selected render that fails again gives the earlier tab back and waits for the person', async () => {
  const { state, call, started } = bench();
  const { reply, port } = await started();
  const { jobId } = reply.result;
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'timeout' });
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  await port.onMessage.emit({ type: 'wait', attempt: 1 });
  await setImmediate();
  assert.deepEqual(state.updates, [12, 7]);
  assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, status: 'waiting_for_visibility', message: restore });
  state.tab.active = true;
  await port.onMessage.emit({ type: 'resume', attempt: 2 });
  assert.deepEqual(port.sent.at(-1), { type: 'resume', attempt: 2, surface: 'person' });
  await port.onMessage.emit(rendered);
  assert.equal((await call('video.status', { id, jobId })).result.surface, 'person');
  assert.deepEqual(state.updates, [12, 7], 'the person\'s own selection is not undone');
});

test('fallback: a refused selection ends in the manual-export error without a restore', async () => {
  const { state, call, started } = bench();
  state.refuseSelect = true;
  const { reply, port } = await started();
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  assert.equal(port.closed, true);
  assert.equal((await call('video.status', { id, jobId: reply.result.jobId })).error.code, 'needs_person');
  assert.deepEqual(state.updates, [12]);
});

test('fallback: a hidden Studio that cannot start the background renderer is selected and answers with a job', async () => {
  const { state, call, ports } = bench();
  const initial = call('video.export', { id });
  await setImmediate();
  await ports[0].onMessage.emit({ type: 'defer', status: 'failed', reason: 'unsupported' });
  const { result } = await initial;
  assert.deepEqual(Object.keys(result).sort(), ['id', 'jobId', 'status', 'surface']);
  assert.deepEqual({ ...result, jobId: 0 }, { id, jobId: 0, status: 'rendering', surface: 'selected' });
  await ports[0].onMessage.emit({ type: 'resume', attempt: 1 });
  await ports[0].onMessage.emit(rendered);
  await setImmediate();
  assert.equal((await call('video.status', { id, jobId: result.jobId })).result.surface, 'selected');
  assert.deepEqual(state.updates, [12, 7]);
});

test('fallback: Studio in an unfocused (possibly covered) window is never selected', async () => {
  const { state, call, started } = bench();
  state.focused = false;
  const { reply, port } = await started();
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  assert.equal(port.closed, true);
  assert.equal((await call('video.status', { id, jobId: reply.result.jobId })).error.code, 'needs_person');
  const majority = bench();
  majority.state.focused = false;
  const next = await majority.started();
  await next.port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority',
    omittedScenes: [{ tab: 1, fromMs: 0, toMs: 4000, durationMs: 4000 }], omittedDurationMs: 4000, timelineDurationMs: 6000 });
  assert.equal((await majority.call('video.status', { id, jobId: next.reply.result.jobId })).result.status, 'waiting_for_visibility');
  assert.deepEqual([state.updates, majority.state.updates], [[], []]);
  majority.runner.revoke();
});

test('fallback: a selected Studio that does not start painting gives the tab back and waits for the person', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, runner, call, started } = bench({ selectMs: 5000 });
  const { reply, port } = await started();
  const { jobId } = reply.result;
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  assert.equal((await call('video.status', { id, jobId })).result.surface, 'selected');
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.deepEqual(state.updates, [12, 7], 'the earlier tab is selected again');
  assert.deepEqual((await call('video.status', { id, jobId })).result, { id, jobId, status: 'waiting_for_visibility', message: restore });
  assert.equal(port.closed, false, 'the continuation stays open for the person');
  runner.revoke();
});

test('the worker, not the page, decides whether Studio is on screen: selected tab in a window that is not minimized', async () => {
  for (const [active, window, onScreen] of [[true, 'normal', true], [true, 'maximized', true], [true, 'minimized', false],
    [false, 'normal', false], [false, 'minimized', false]]) {
    const { state, runner, ports, call } = bench();
    Object.assign(state, { window });
    state.tab.active = active;
    const initial = call('video.export', { id });
    await setImmediate();
    assert.deepEqual(ports[0].sent, [{ id, revision: 'rev', allowDefer: true, onScreen }], `${active} ${window}`);
    await ports[0].onMessage.emit({ type: 'background' });
    assert.equal((await initial).result.status, 'rendering');
    runner.revoke();
  }
});
