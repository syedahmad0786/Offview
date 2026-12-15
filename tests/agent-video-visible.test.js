// Stay hidden (regression contract, superseding regression's select-before-render): an agent video export never changes
// the tab or window the person is looking at. A missing Studio tab opens unselected and renders in the background, a
// hidden Studio renders in the background, and a visible Studio paints natively. Only when the background renderer
// cannot deliver does the worker select Studio in its shown window for a native paint (select-and-restore), then the
// person's previous tab comes back; a minimized window keeps the deferred path. No window is ever focused or raised.
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentVideoRunner } from '../extension/agent/video.js';
import { createRouter } from '../extension/agent/router.js';
import { fakeDeps } from './agent-fakes.mjs';

const id = 's1000';
const url = 'viewer.html?session=' + id;
const rendered = { status: 'done', bytes: 2000, frames: 15, mime: 'video/mp4', delivery: 'viewer-requested',
  omittedScenes: [], omittedDurationMs: 0, timelineDurationMs: 1000 };
const RESTORE = 'Open the Aside window; export will continue';

function channel() {
  const list = new Set();
  return { addListener: (f) => list.add(f), removeListener: (f) => list.delete(f), emit: (x) => Promise.all([...list].map((f) => f(x))) };
}

function fakeBrowser() {
  const B = { tabs: new Map(), windows: new Map(), calls: [], ports: [], nextId: 100 };
  const select = (tabId) => {
    const t = B.tabs.get(tabId);
    for (const o of B.tabs.values()) if (o.windowId === t.windowId) o.active = o.id === tabId;
  };
  B.window = (wid, state = 'normal', type = 'normal') => B.windows.set(wid, { id: wid, state, type, focused: false });
  B.tab = (tid, wid, tabUrl, active = false) => { B.tabs.set(tid, { id: tid, windowId: wid, url: tabUrl, status: 'complete', active: false, lastAccessed: tid }); if (active) select(tid); return B.tabs.get(tid); };
  B.select = select;
  B.activeIn = (wid) => [...B.tabs.values()].find((t) => t.windowId === wid && t.active)?.id ?? null;
  B.api = {
    runtime: { getURL: (p) => p },
    windows: {
      get: async (wid) => ({ ...B.windows.get(wid), focused: wid === B.lastFocused }),
      getLastFocused: async (o) => { B.calls.push(['windows.getLastFocused', o]); return { ...B.windows.get(B.lastFocused) }; },
      update: async (...a) => { B.calls.push(['windows.update', ...a]); throw new Error('never focus a window'); },
    },
    tabs: {
      query: async (q = {}) => [...B.tabs.values()].filter((t) => (q.active == null || t.active === q.active) && (q.windowId == null || t.windowId === q.windowId)).map((t) => ({ ...t })),
      get: async (tid) => { const t = B.tabs.get(tid); if (!t) throw new Error('No tab with id ' + tid); return { ...t }; },
      create: async (o) => {
        B.calls.push(['tabs.create', o]);
        const wid = o.windowId ?? B.lastFocused;
        const t = B.tab(B.nextId++, wid, o.url);
        if (o.active) select(t.id);
        return { ...t };
      },
      update: async (tid, o) => { B.calls.push(['tabs.update', tid, o]); if (!B.tabs.has(tid)) throw new Error('No tab'); if (o.active) select(tid); return { ...B.tabs.get(tid) }; },
      connect(tid) {
        const port = { tabId: tid, sent: [], onMessage: channel(), onDisconnect: channel(), closed: false,
          postMessage(m) { this.sent.push({ m, studioActive: B.tabs.get(tid)?.active === true }); }, disconnect() { this.closed = true; } };
        B.ports.push(port);
        return port;
      },
    },
  };
  return B;
}

function bench() {
  const B = fakeBrowser();
  const state = { enabled: true, offline: true };
  const runner = agentVideoRunner({ browser: B.api, prepare: async () => 'rev', validateRevision: async () => true,
    getConsent: async () => ({ enabled: state.enabled }), offline: async () => state.offline });
  return { B, state, runner };
}

async function portOpened(B, n = 1) {
  for (let i = 0; i < 500 && B.ports.length < n; i++) await setImmediate();
  assert.equal(B.ports.length, n, 'Studio was asked to render');
  return B.ports[n - 1];
}


const untouched = (B) => {
  assert.ok(!B.calls.some((c) => c[0] === 'tabs.update'), 'no tab is selected');
  assert.ok(!B.calls.some((c) => c[0] === 'windows.update'), 'no window is ever focused');
};

async function background(B, runner, n = 1) {
  const job = runner.start(id);
  const port = await portOpened(B, n);
  await port.onMessage.emit({ type: 'background' });
  return { port, reply: await job };
}

test('no Studio tab: the worker opens one unselected and the background job renders there, hidden', async () => {
  const { B, runner } = bench();
  B.window(1); B.window(2); B.lastFocused = 2;
  B.tab(10, 1, 'https://a.example/', true);
  B.tab(20, 2, 'https://agent.example/', true);
  const { port, reply } = await background(B, runner);
  assert.deepEqual(B.calls.find((c) => c[0] === 'tabs.create'), ['tabs.create', { url, active: false }]);
  assert.equal(port.sent[0].studioActive, false, 'Studio is not selected when it is asked to render');
  assert.deepEqual({ ...reply, jobId: !!reply.jobId }, { id, status: 'rendering', jobId: true, surface: 'background' });
  await port.onMessage.emit(rendered);
  assert.deepEqual(await runner.poll(id, reply.jobId), { id, jobId: reply.jobId, ...rendered, surface: 'background' });
  assert.equal(B.activeIn(1), 10);
  assert.equal(B.activeIn(2), 20);
  assert.ok(B.tabs.has(port.tabId), 'the Studio tab is left as before (not closed by the runner)');
  untouched(B);
});

test('an existing hidden Studio tab is never selected; the job renders in the background', async () => {
  const { B, runner } = bench();
  B.window(3); B.window(4); B.lastFocused = 4;
  B.tab(30, 3, 'https://work.example/', true);
  B.tab(31, 3, url);
  B.tab(40, 4, 'https://x.example/', true);
  const { port, reply } = await background(B, runner);
  assert.equal(port.tabId, 31);
  assert.ok(!B.calls.some((c) => c[0] === 'tabs.create'));
  assert.equal(reply.surface, 'background');
  await port.onMessage.emit(rendered);
  assert.equal((await runner.poll(id, reply.jobId)).status, 'done');
  assert.equal(B.activeIn(3), 30);
  assert.equal(B.activeIn(4), 40);
  untouched(B);
});

test('a Studio that is already visible paints natively and reports surface visible', async () => {
  const { B, runner } = bench();
  B.window(1); B.lastFocused = 1;
  B.tab(10, 1, 'https://a.example/');
  B.tab(11, 1, url, true);
  const job = runner.start(id);
  const port = await portOpened(B);
  assert.equal(port.sent[0].studioActive, true);
  await port.onMessage.emit(rendered);
  assert.deepEqual(await job, { id, ...rendered, surface: 'visible' });
  assert.equal(B.activeIn(1), 11);
  untouched(B);
});

test('fallback: a background render that fails its checks selects Studio in its shown window, then the previous tab comes back', async () => {
  const { B, runner } = bench();
  B.window(1); B.window(2); B.lastFocused = 1;
  B.tab(10, 1, 'https://a.example/', true);
  B.tab(11, 1, url);
  B.tab(20, 2, 'https://b.example/', true);
  const { port, reply } = await background(B, runner);
  assert.equal(B.activeIn(1), 10, 'nothing is selected while the background renderer works');
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  assert.deepEqual(B.calls.filter((c) => c[0] === 'tabs.update'), [['tabs.update', 11, { active: true }]]);
  assert.equal(port.sent[1].m.type, 'deferred');
  assert.deepEqual(await runner.poll(id, reply.jobId), { id, jobId: reply.jobId, status: 'rendering', surface: 'selected' });
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  assert.deepEqual(port.sent.at(-1), { m: { type: 'resume', attempt: 1, surface: 'selected' }, studioActive: true });
  await port.onMessage.emit(rendered);
  await setImmediate();
  assert.equal((await runner.poll(id, reply.jobId)).surface, 'selected');
  assert.equal(B.activeIn(1), 10, 'the tab the person had selected is selected again');
  assert.equal(B.activeIn(2), 20, 'other windows are untouched');
  assert.ok(!B.calls.some((c) => c[0] === 'windows.update'), 'no window is ever focused');
});

test('fallback: a person who selected another tab meanwhile is left where they are', async () => {
  const { B, runner } = bench();
  B.window(1); B.lastFocused = 1;
  B.tab(10, 1, 'https://a.example/', true);
  B.tab(11, 1, url);
  B.tab(12, 1, 'https://b.example/');
  const { port } = await background(B, runner);
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'encode' });
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  B.select(12);
  await port.onMessage.emit(rendered);
  await setImmediate();
  assert.equal(B.activeIn(1), 12);
  assert.ok(!B.calls.some((c) => c[0] === 'tabs.update' && c[1] === 10));
});

test('fallback: the previous tab closed meanwhile: nothing more is selected, the result stands', async () => {
  const { B, runner } = bench();
  B.window(1); B.lastFocused = 1;
  B.tab(10, 1, 'https://a.example/', true);
  B.tab(11, 1, url);
  const { port, reply } = await background(B, runner);
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'timeout' });
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  B.tabs.delete(10);
  await port.onMessage.emit(rendered);
  await setImmediate();
  assert.equal((await runner.poll(id, reply.jobId)).status, 'done');
  assert.equal(B.activeIn(1), 11);
});

test('failed, refused (>50% omitted) and cancelled hidden exports that cannot continue select nothing', async () => {
  for (const reply of [{ status: 'failed', reason: 'privacy-checksum' },
    { status: 'failed', reason: 'omitted-majority', omittedScenes: [{ tab: 1, fromMs: 0, toMs: 700, durationMs: 700 }], omittedDurationMs: 700, timelineDurationMs: 1000 },
    { status: 'cancelled' }]) {
    const { B, runner } = bench();
    B.window(1); B.lastFocused = 1;
    B.tab(10, 1, 'https://a.example/', true);
    const job = runner.start(id);
    const port = await portOpened(B);
    await port.onMessage.emit(reply);
    const err = await job.then(() => null, (e) => e);
    assert.ok(err && ['needs_person', 'cancelled'].includes(err.code), JSON.stringify(err));
    assert.equal(err.jobId, undefined, 'no deferred job for a refusal');
    assert.equal(B.activeIn(1), 10, reply.reason || reply.status);
    untouched(B);
  }
});

test('minimized window: the deferred path is unchanged, nothing is selected and nothing restores the window', async () => {
  const { B, runner } = bench();
  B.window(1, 'minimized'); B.lastFocused = 1;
  B.tab(10, 1, 'https://a.example/', true);
  const job = runner.start(id);
  const port = await portOpened(B);
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
  const err = await job.then(() => null, (e) => e);
  assert.equal(err.code, 'needs_person');
  assert.equal(err.message, RESTORE);
  assert.ok(err.jobId);
  assert.equal(port.sent[1].m.type, 'deferred');
  assert.equal(B.activeIn(1), 10);
  assert.equal(B.windows.get(1).state, 'minimized');
  untouched(B);
  // the person restores the window; Studio selects its own tab (viewer-deferred-video.js) and resumes
  B.windows.get(1).state = 'normal';
  B.select(port.tabId);
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  assert.deepEqual(port.sent.at(-1).m, { type: 'resume', attempt: 1, surface: 'person' });
  await port.onMessage.emit(rendered);
  const done = await runner.poll(id, err.jobId);
  assert.equal(done.status, 'done');
  assert.equal(done.surface, 'person');
  untouched(B);
});

test('the agent page reaches the same hidden path through the router and stays selected', async () => {
  const { B, runner } = bench();
  B.window(1); B.lastFocused = 1;
  B.tab(10, 1, 'chrome-extension://x/agent.html?ran=video.export', true);
  const { deps } = fakeDeps({ exportVideo: runner.start, videoStatus: runner.poll });
  deps.getSession = async () => ({ id, startedAt: 1000, endedAt: 61000 });
  const router = createRouter(deps);
  const call = router.handle({ v: 1, id: 1, cmd: 'video.export', args: { id } }, { via: 'page' });
  const port = await portOpened(B);
  assert.equal(port.sent[0].studioActive, false);
  await port.onMessage.emit({ type: 'background' });
  const res = await call;
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.deepEqual(Object.keys(res.result).sort(), ['id', 'jobId', 'status', 'surface']);
  assert.equal(res.result.surface, 'background');
  await port.onMessage.emit(rendered);
  const status = await router.handle({ v: 1, id: 2, cmd: 'video.status', args: { id, jobId: res.result.jobId } }, { via: 'page' });
  assert.equal(status.result.status, 'done');
  assert.equal(B.activeIn(1), 10, 'the agent page stays selected throughout');
  untouched(B);
});

test('fallback: a browser that refuses the tab selection ends in the manual-export error and selects nothing else', async () => {
  const { B, runner } = bench();
  B.window(1); B.lastFocused = 1;
  B.tab(10, 1, 'https://a.example/', true);
  B.tab(11, 1, url);
  B.api.tabs.update = async (...a) => { B.calls.push(['tabs.update', ...a]); throw new Error('refused'); };
  const { port, reply } = await background(B, runner);
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  assert.equal(port.closed, true);
  await assert.rejects(runner.poll(id, reply.jobId), { code: 'needs_person' });
  assert.equal(B.activeIn(1), 10);
  assert.ok(!B.calls.some((c) => c[0] === 'windows.update'));
});

test('fallback: Studio in a window the person is not looking at is never selected', async () => {
  const { B, runner } = bench();
  B.window(1); B.window(2); B.lastFocused = 2;
  B.tab(10, 1, 'https://a.example/', true);
  B.tab(11, 1, url);
  B.tab(20, 2, 'https://b.example/', true);
  const { port, reply } = await background(B, runner);
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'privacy-checksum' });
  await assert.rejects(runner.poll(id, reply.jobId), { code: 'needs_person' });
  assert.equal(B.activeIn(1), 10);
  untouched(B);
});
