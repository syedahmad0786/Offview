// The media runner in the service worker, with a fake browser and a scripted media page: the page is opened
// as an offscreen document or an inactive tab, one job runs at a time, and a render can be cancelled at any point
// before it is done, including while its files are being delivered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaRunner, MEDIA_PORT } from '../extension/agent/media.js';
import { compileEdit } from '../extension/core/edit-list.js';
import { MEDIA_NAME } from '../agent/media-store.mjs';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, label) => { for (let i = 0; i < 400; i++) { if (await fn()) return; await tick(5); } throw new Error('timed out: ' + label); };
const tl = { durationMs: 4000, lanes: [{ lane: 1, kind: 'page', site: 'a.test', viewable: true }], scenes: [{ scene: 1, lane: 1, fromMs: 0, toMs: 4000 }], steps: [], notes: [] };
const session = { id: 'rec1', endedAt: 5 };
const A = { agent: 'a', callerKey: 'k-a' }, B = { agent: 'b', callerKey: 'k-b' };

// page(job, port): what the fake media page does with a job. Default: answer frames at once.
function setup({ offscreen = true, offscreenFails = false, page = null, limits = {} } = {}) {
  const listeners = [], calls = { created: [], closed: 0, tabs: [], removed: [], files: [], log: [] };
  let pagePort = null;
  const connect = (url) => {
    const toPage = [], toWorker = [];
    let down = [];
    const port = { name: MEDIA_PORT, sender: { id: 'ext', url }, postMessage: (m) => { toPage.forEach((f) => f(m)); }, onMessage: { addListener: (f) => toWorker.push(f) },
      onDisconnect: { addListener: (f) => down.push(f) }, disconnect() { pagePort = null; } };
    pagePort = { send: (m) => toWorker.forEach((f) => f(m)), onMessage: (f) => toPage.push(f), drop() { pagePort = null; down.forEach((f) => f()); } };
    listeners.forEach((f) => f(port));
    pagePort.onMessage(async (m) => { if (m.type === 'job') await (page || defaultPage)(m.job, pagePort, m); else if (m.type === 'cancel') calls.cancelled = (calls.cancelled || 0) + 1; else if (m.type === 'ack') acks.shift()?.(m); });
    pagePort.send({ type: 'ready' });
  };
  const acks = [];
  const browser = {
    runtime: { id: 'ext', lastError: null, getURL: (p) => 'chrome-extension://ext/' + p, onConnect: { addListener: (f) => listeners.push(f) } },
    tabs: { create: async (o) => { calls.tabs.push(o); queueMicrotask(() => connect('chrome-extension://ext/' + o.url)); return { id: 7 }; }, remove: async (id) => { calls.removed.push(id); } },
  };
  if (offscreen) browser.offscreen = {
    hasDocument: async () => false,
    createDocument: async (o) => { if (offscreenFails) throw new Error('no'); calls.created.push(o); queueMicrotask(() => connect('chrome-extension://ext/' + o.url)); },
    closeDocument: async () => { calls.closed++; },
  };
  const defaultPage = (job, port) => port.send({ type: 'done', id: job.id, result: job.kind === 'timeline' ? { timeline: tl } : { frames: job.params.t.map((t) => ({ t, lane: 1, data: 'AAAA', bytes: 3 })) } });
  // a fake bridge file channel that records every step
  // gates: { [file name]: promise } holds that file's open; closeGate holds the video's close
  let connected = true;
  const gates = {};
  const channel = { connected: () => connected, async open(recording, name, size) {
    const f = { recording, name, size, chunks: 0, closed: false, aborted: false };
    calls.files.push(f);
    await gates[name];
    return { chunk: async () => { f.chunks++; }, close: async () => { f.closing = true; if (name.endsWith('.mp4')) await gates.close; f.closed = true; return { path: '/media/' + recording + '/' + name, bytes: 9, sha256: 'x' }; }, abort: async () => { f.aborted = true; } };
  } };
  const runner = createMediaRunner({ browser, prepare: async () => 'rev1', privacy: async () => ({ settings: {}, knownNames: [], self: [] }), liveTimeline: async () => tl,
    files: () => channel, log: (type, fields) => calls.log.push({ type, ...fields }), limits: { idleCloseMs: 30, pageStartMs: 200, stillQueueMs: 500, ...limits } });
  // the page side of a file transfer step: resolves with the worker's ack
  const send = (m) => new Promise((resolve) => { acks.push(resolve); pagePort.send(m); });
  return { runner, calls, send, gates, page: () => pagePort, bridge: (on) => { connected = on; } };
}
const spec = (over = {}) => ({ session, edit: null, owner: A, compiled: compileEdit({ offviewEdit: 1 }, tl), sidecar: (extra) => ({ format: 'offview-video', ...extra }), sop: async () => '# Guide', ...over });
// a media page that streams a video file and then finishes
const renderPage = (hold = {}) => async (job, port) => {
  if (job.kind !== 'render') return;
  const step = (m) => hold.send({ type: 'file', id: job.id, ...m });
  await step({ op: 'open', role: 'video', size: 6 });
  await step({ op: 'chunk', seq: 0, data: 'AAAAAAAA', bytes: 6 });
  await step({ op: 'close', bytes: 6 });
  if (hold.beforeDone) await hold.beforeDone();
  port.send({ type: 'done', id: job.id, result: { frames: 60, fps: 15, width: 1280, height: 720, durationMs: 4000, mime: 'video/mp4', omitted: [], omittedMs: 0, renderMs: 5 } });
};

test('Studio timing never primes an agent timeline or grants access to frames', async () => {
  const jobs = [];
  const { runner } = setup({ page: (job, port) => {
    jobs.push(job.kind);
    port.send({ type: 'done', id: job.id, ...(job.kind === 'studioTimeline'
      ? { result: { timeline: tl } } : { error: { code: 'forbidden', message: 'Canvas recording' } }) });
  } });
  const person = { person: true, callerKey: ':person' };
  for (let i = 0; i < 2; i++) assert.deepEqual(await runner.timeline(session, person, null, true), tl);
  await assert.rejects(runner.timeline(session, A, null, true), { code: 'forbidden' });
  await assert.rejects(runner.timeline(session, person), { code: 'forbidden' });
  await assert.rejects(runner.stills('frames', session, { t: [1] }, A), { code: 'forbidden' });
  assert.deepEqual(jobs, ['studioTimeline', 'timeline', 'timeline', 'frames']);
});

test('a delivered Plain loading omission remains partial when the job is recovered', async () => {
  const omitted = [{ lane: 1, outFromMs: 1000, outToMs: 1267, srcMs: 1000, reason: 'loading' }];
  const hold = {}, send = renderPage(hold);
  const s = setup({ page: (job, port) => send(job, { send: reply => {
    Object.assign(reply.result, { omitted, omittedMs: 267 });
    port.send(reply);
  } }) });
  hold.send = s.send;
  let map;
  const job = await s.runner.render(spec({
    plain: true, pageOnly: true, walkthrough: { report: true, warnings: [], clips: [] },
    sidecar: extra => (map = { presentation: 'plain', clips: [], cards: [], ...extra }),
  }));
  await job.finished;
  const recovered = s.runner.view(s.runner.job(job.jobId));
  assert.equal(recovered.status, 'done');
  assert.equal(recovered.partial, true);
  assert.equal(map.partial, true);
  assert.deepEqual(recovered.omitted, omitted);
  assert.deepEqual(map.omitted, omitted);
  assert.match(recovered.captureNote, /Partial video.*lane 1 at 1000–1267 ms/);
  assert.equal(s.calls.files.filter(f => f.closed).length, 3);
});

test('pictures run on an offscreen document, which is closed when idle', async () => {
  const { runner, calls } = setup();
  const r = await runner.stills('frames', session, { t: [0, 1000] }, A);
  assert.equal(r.frames.length, 2);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].url, 'media.html');
  assert.deepEqual(calls.tabs, []);
  assert.equal(runner.state().page, 'offscreen');
  await until(() => calls.closed === 1, 'idle close');
  assert.equal(runner.state().page, null);
  assert.ok(calls.log.some((e) => e.type === 'media.job' && e.kind === 'frames' && e.ok));
});

test('without chrome.offscreen, or when it refuses, the page is one inactive tab', async () => {
  for (const o of [{ offscreen: false }, { offscreenFails: true }]) {
    const { runner, calls } = setup(o);
    await runner.stills('frames', session, { t: [0] }, A);
    assert.deepEqual(calls.tabs, [{ url: 'media.html?tab=1', active: false }]);
    assert.equal(runner.state().page, 'tab');
    await runner.revoke();
    assert.deepEqual(calls.removed, [7]);
  }
});

test('one job at a time; a caller may have two waiting and the queue holds eight', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const { runner } = setup({ limits: { queue: 3, queuePerCaller: 2, stillQueueMs: 5000 }, page: async (job, port) => { order.push(job.params.t[0]); await gate; port.send({ type: 'done', id: job.id, result: { frames: [] } }); } });
  const first = runner.stills('frames', session, { t: [1] }, A);
  await until(() => order.length === 1, 'first job started');
  const waiting = [runner.stills('frames', session, { t: [2] }, A), runner.stills('frames', session, { t: [3] }, A)];
  await tick(10);
  await assert.rejects(runner.stills('frames', session, { t: [4] }, A), (e) => e.code === 'conflict', 'a third waiting job of one caller');
  const other = runner.stills('frames', session, { t: [5] }, B);
  await tick(10);
  await assert.rejects(runner.stills('frames', session, { t: [6] }, B), (e) => e.code === 'conflict', 'a full queue');
  assert.deepEqual(order, [1], 'nothing else started');
  release();
  await Promise.all([first, ...waiting, other]);
  assert.deepEqual(order, [1, 2, 3, 5]);
});

test('a job that does not finish in time is cancelled on the page and the page is reopened next time', async () => {
  const { runner, calls } = setup({ limits: { stillMs: 30 }, page: async () => {} });
  await assert.rejects(runner.stills('frames', session, { t: [0] }, A), (e) => e.code === 'timeout');
  assert.equal(calls.cancelled, 1);
  await until(() => calls.closed === 1, 'page closed after a timeout');
});

test('a page that goes away fails the running job', async () => {
  const s = setup({ page: async () => { await tick(10); s.page().drop(); } });
  await assert.rejects(s.runner.stills('frames', session, { t: [0] }, A), (e) => e.code === 'internal');
});

test('render: the video file is put in place last, after the SOP and the sidecar', async () => {
  const hold = {};
  const s = setup({ page: renderPage(hold) });
  hold.send = s.send;
  const job = await s.runner.render(spec());
  await job.finished;
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  assert.deepEqual(s.calls.files.map((f) => [f.name, f.closed, f.aborted]), [['video.mp4', true, false], ['sop.md', true, false], ['video.json', true, false]]);
  const v = s.runner.view(job);
  assert.equal(v.video.path, '/media/rec1/video.mp4');
  assert.ok(v.sidecar && v.sop && v.status === 'done');
  assert.equal(s.runner.job(job.jobId), job);
});

test('only a refused page-only render reports the observed omission classes, never frame details', async () => {
  const s = setup({ page: (job, port) => port.send({ type: 'done', id: job.id, error: {
    code: 'export_failed', message: 'No video', extra: { omittedFrames: 4, clipFrames: 7,
      omissionCounts: { viewport: 3, loading: 1, 'private.example': 2, replay: 'not a count', gap: -1 },
      reason: 'private.example', lane: 1, srcMs: 1000 },
  } }) });
  for (const pageOnly of [true, false]) {
    const job = await s.runner.render(spec({ pageOnly }));
    await job.finished;
    const view = s.runner.view(job);
    assert.equal(view.status, 'failed');
    assert.deepEqual(view.error, { code: 'export_failed', message: 'No video', omittedFrames: 4, clipFrames: 7,
      ...(pageOnly ? { omissionCounts: { viewport: 3, loading: 1 } } : {}) });
    assert.doesNotMatch(JSON.stringify(s.calls.log), /private\.example|viewport|loading|omissionCounts/);
    assert.equal(s.calls.files.length, 0);
  }
});

test('only a Plain refusal exposes a known frame reason, never raw details', async () => {
  for (const [plain, frameReason, expected] of [[true, 'replay', 'replay'], [true, 'masked', 'masked'],
    [true, 'private.example'], [true, '__proto__'], [true, ['origin']], [false, 'viewport']]) {
    const s = setup({ page: (job, port) => port.send({ type: 'done', id: job.id, error: {
      code: 'export_failed', message: 'No video', extra: { frameReason, reason: 'private.example' },
    } }) });
    const job = await s.runner.render(spec({ plain, pageOnly: true }));
    await job.finished;
    assert.deepEqual(s.runner.view(job).error, { code: 'export_failed', message: 'No video', ...(expected ? { frameReason: expected } : {}) });
    assert.doesNotMatch(JSON.stringify(s.calls.log), /private\.example|frameReason/);
  }
});

test('the frame source that drew a job is in its result and in the log, with the reason for a fallback only in the log', async () => {
  const page = async (job, port) => {
    if (job.kind === 'frames') { port.send({ type: 'done', id: job.id, result: { renderer: 'text-rows', fallback: 'probe', decoder: 'page', frames: [{ t: 0, lane: 1, data: 'AAAA', bytes: 3 }] } }); return; }
    await s.send({ type: 'file', id: job.id, op: 'open', role: 'video', size: 6 });
    await s.send({ type: 'file', id: job.id, op: 'chunk', seq: 0, data: 'AAAAAAAA', bytes: 6 });
    await s.send({ type: 'file', id: job.id, op: 'close', bytes: 6 });
    port.send({ type: 'done', id: job.id, result: { frames: 60, fps: 15, width: 1280, height: 720, durationMs: 4000, mime: 'video/mp4', omitted: [], omittedMs: 0, renderMs: 5, renderer: 'text-rows', fallback: 'probe', source: { pages: 1 } } });
  };
  const s = setup({ page });
  assert.equal((await s.runner.stills('frames', session, { t: [0] }, A)).renderer, 'text-rows');
  const job = await s.runner.render(spec());
  await job.finished;
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  const v = s.runner.view(job);
  assert.equal(v.renderer, 'text-rows');
  assert.ok(!('fallback' in v) && !('source' in v));
  assert.equal(job.stats.fallback, 'probe');
  const logged = s.calls.log.filter((e) => e.type === 'media.job');
  assert.deepEqual(logged.map((e) => [e.kind, e.renderer, e.fallback, e.decoder]), [['frames', 'text-rows', 'probe', 'page'], ['render', 'text-rows', 'probe', undefined]]);
});

test('render: later edits and re-exports cannot replace a different guide returned at Stop', async () => {
  const hold = {};
  const s = setup({ page: renderPage(hold) });
  hold.send = s.send;
  const render = async (edit, text) => {
    const job = await s.runner.render(spec({ edit, sop: async () => text }));
    await job.finished;
    return s.runner.view(job);
  };
  const first = await render(1, 'Still checking.');
  const later = await render(2, 'Verified on Monday.');
  assert.equal(first.status, 'done');
  assert.notEqual(first.sop.path, later.sop.path);
  assert.equal((await render(1, 'Still checking.')).sop.path, first.sop.path);
  assert.notEqual((await render(1, 'Different cut.')).sop.path, first.sop.path);
  assert.equal((await render(1, null)).sop, undefined);
  s.gates['video-edit-3.json'] = { then: (_, reject) => reject(new Error('Sidecar refused')) };
  const failed = await render(3, 'Not delivered.');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.sop, undefined);
  assert.equal(s.calls.files.find(f => f.name === 'video-edit-3.mp4').aborted, true);
});

test('page-only: each new job keeps its own movie, sidecar and guide together', async () => {
  const hold = {};
  const s = setup({ page: renderPage(hold) });
  hold.send = s.send;
  for (const text of ['Before the reply', 'After the reply', 'After the reply']) {
    const job = await s.runner.render(spec({ pageOnly: true, sop: async () => text }));
    await job.finished;
    const view = s.runner.view(job);
    assert.equal(view.status, 'done');
    for (const file of [view.video, view.sidecar, view.sop]) assert.ok(file.path.includes(job.jobId));
    assert.deepEqual(s.runner.view(s.runner.job(job.jobId)), view);
  }
  assert.ok(s.calls.files.every(f => MEDIA_NAME.test(f.name)));
  assert.equal(new Set(s.calls.files.map(f => f.name)).size, 9);
});

test('render: cancelling while the files are being delivered leaves no video and ends cancelled', async () => {
  const hold = {};
  let release;
  const s = setup({ page: renderPage(hold) });
  hold.send = s.send;
  s.gates['sop.md'] = new Promise((r) => { release = r; });
  const job = await s.runner.render(spec());
  await until(() => job.status === 'delivering' && s.calls.files.some((f) => f.name === 'sop.md'), 'delivery started');
  s.runner.cancel(job);
  release();
  await job.finished;
  assert.equal(job.status, 'cancelled');
  assert.equal(s.runner.view(job).error.code, 'cancelled');
  const video = s.calls.files.find((f) => f.name === 'video.mp4');
  assert.ok(video.aborted && !video.closed, 'the video transfer is aborted, never closed');
  assert.ok(!s.calls.files.some((f) => f.name === 'video.json'), 'no sidecar after the cancel');
});

test('render: delivery has its own deadline', async () => {
  const hold = {};
  const s = setup({ page: renderPage(hold), limits: { deliverMs: 30 } });
  hold.send = s.send;
  s.gates['video.json'] = new Promise(() => {});
  const job = await s.runner.render(spec());
  await job.finished;
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'timeout');
  const video = s.calls.files.find((f) => f.name === 'video.mp4');
  assert.ok(video.aborted && !video.closed);
});

test('render: once the video is being put in place a cancel is too late and the deadline no longer applies', async () => {
  const hold = {};
  let release;
  const s = setup({ page: renderPage(hold), limits: { deliverMs: 40 } });
  hold.send = s.send;
  s.gates.close = new Promise((r) => { release = r; });
  const job = await s.runner.render(spec());
  await until(() => s.calls.files.find((f) => f.name === 'video.mp4')?.closing, 'the close was sent');
  s.runner.cancel(job);
  s.runner.forget('rec1');
  await tick(80);
  assert.equal(job.status, 'delivering', 'still finishing, neither cancelled nor timed out');
  assert.equal(job.error, null);
  release();
  await job.finished;
  assert.equal(job.status, 'done');
  assert.equal(job.error, null);
  assert.equal(s.runner.view(job).video.path, '/media/rec1/video.mp4');
});

test('render: the guide is ready before the video transfer opens', async () => {
  const hold = {};
  let releaseSop;
  const s = setup({ page: renderPage(hold) });
  hold.send = s.send;
  const job = await s.runner.render(spec({ sop: () => new Promise((r) => { releaseSop = r; }) }));
  await until(() => job.status === 'rendering', 'the render started');
  await tick(40);
  assert.deepEqual(s.calls.files, [], 'no transfer is open while the guide is being written');
  releaseSop('# Guide');
  await job.finished;
  assert.equal(job.status, 'done');
  assert.deepEqual(s.calls.files.map((f) => f.name), ['video.mp4', 'sop.md', 'video.json']);
});

test('render: cancelling while it renders stops the page and aborts the transfer; deleting the recording cancels too', async () => {
  for (const how of ['cancel', 'forget', 'revoke']) {
    const hold = { beforeDone: () => new Promise(() => {}) };
    const s = setup({ page: renderPage(hold) });
    hold.send = s.send;
    const job = await s.runner.render(spec());
    await until(() => s.calls.files[0]?.chunks === 1, 'the video is streaming');
    await tick(10);
    if (how === 'cancel') s.runner.cancel(job); else if (how === 'forget') s.runner.forget('rec1'); else s.runner.revoke();
    await job.finished;
    assert.equal(job.status, 'cancelled', how);
    assert.ok(s.calls.files[0].aborted && !s.calls.files[0].closed, how);
  }
});

test('render: "Agents can export" going off ends render jobs and leaves pictures alone', async () => {
  const hold = { beforeDone: () => new Promise(() => {}) };
  const s = setup({ page: renderPage(hold) });
  hold.send = s.send;
  const job = await s.runner.render(spec());
  await until(() => s.calls.files[0]?.chunks === 1, 'the video is streaming');
  await tick(10);
  s.runner.revokeRenders();
  await job.finished;
  assert.equal(job.status, 'cancelled');
  assert.match(s.runner.view(job).error.message, /Agents can export/);
  assert.ok(s.calls.files[0].aborted && !s.calls.files[0].closed);
  assert.notEqual(s.runner.state().page, null, 'the media page stays for pictures');
  s.runner.revokeRenders();
  assert.equal(job.status, 'cancelled', 'a second call changes nothing');
});

test('render: one still being prepared when "Agents can export" or Agent control goes off never starts', async () => {
  for (const how of ['revokeRenders', 'revoke']) {
    const hold = {};
    const s = setup({ page: renderPage(hold) });
    hold.send = s.send;
    const since = s.runner.stops();
    s.runner[how]();
    await assert.rejects(s.runner.render(spec({ since })), (e) => e.code === 'cancelled' && (how === 'revoke' || /Agents can export/.test(e.message)), how);
    assert.equal(s.runner.state().jobs, 0, how);
    assert.equal(s.calls.files.length, 0, how + ': no file is opened');
    const job = await s.runner.render(spec({ since: s.runner.stops() }));
    await job.finished;
    assert.equal(job.status, 'done', how + ': a render asked for afterwards runs');
  }
});

test('render needs the bridge', async () => {
  const s = setup();
  s.bridge(false);
  await assert.rejects(s.runner.render(spec()), (e) => e.code === 'unavailable');
  assert.equal(s.runner.bridgeConnected(), false);
});

test('render with a download name and no bridge: the page hands the video to the browser and the job ends done', async () => {
  const jobs = [];
  const page = async (job, port) => {
    if (job.kind !== 'render') return;
    jobs.push(job);
    port.send({ type: 'done', id: job.id, result: { file: { name: job.params.download, bytes: 6, sha256: 'cd'.repeat(32), download: true }, frames: 60, fps: 15, width: 1280, height: 720, durationMs: 4000, mime: 'video/mp4', omitted: [], omittedMs: 0, renderMs: 5 } });
  };
  const s = setup({ page });
  s.bridge(false);
  const job = await s.runner.render(spec({ download: 'offview-rec1-edit-2.mp4', edit: 2 }));
  await job.finished;
  assert.equal(jobs[0].params.download, 'offview-rec1-edit-2.mp4');
  const view = s.runner.view(job);
  assert.equal(view.status, 'done', JSON.stringify(view));
  assert.equal(view.delivery, 'download');
  assert.deepEqual(view.video, { name: 'offview-rec1-edit-2.mp4', bytes: 6, sha256: 'cd'.repeat(32), mime: 'video/mp4', durationMs: 4000, frames: 60, fps: 15, width: 1280, height: 720 });
  assert.equal(view.video.path, undefined);
  assert.deepEqual([view.bridge.connected, view.bridge.code], [false, 'no_bridge']);
  assert.equal(view.error, undefined, 'no bridge is information, not an error');
  assert.equal(view.sop.markdown, '# Guide');
  assert.equal(view.sidecar, undefined);
  assert.deepEqual(s.calls.files, [], 'nothing goes through the bridge');
  assert.ok(s.calls.log.some((l) => l.type === 'media.delivered' && l.download === true));
});

test('render with a download name and a bridge: the bridge is used and the page is not asked to download', async () => {
  const hold = {}, jobs = [];
  const inner = renderPage(hold);
  const s = setup({ page: (job, port) => { jobs.push(job); return inner(job, port); } });
  hold.send = s.send;
  const job = await s.runner.render(spec({ download: 'offview-rec1.mp4' }));
  await job.finished;
  assert.equal(jobs[0].params.download, undefined);
  const view = s.runner.view(job);
  assert.equal(view.status, 'done', JSON.stringify(view));
  assert.ok(view.video.path && !view.delivery && !view.bridge);
});

test('render with a download name and no bridge: a page that did not download fails the job', async () => {
  const page = async (job, port) => { if (job.kind === 'render') port.send({ type: 'done', id: job.id, result: { frames: 1, fps: 15, width: 1280, height: 720, durationMs: 66, mime: 'video/mp4', omitted: [], omittedMs: 0, renderMs: 5 } }); };
  const s = setup({ page });
  s.bridge(false);
  const job = await s.runner.render(spec({ download: 'x.mp4' }));
  await job.finished;
  assert.equal(s.runner.view(job).status, 'failed');
});
