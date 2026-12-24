// Autopilot auto-export (extension/agent/auto-export.js) with fakes: the real agent video runner over a fake
// Studio port, the real router's recording.sop over the in-memory recorder, and an in-memory session store whose
// edits behave like db.js editSessionRecord (read-modify-write, null = no write).
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentVideoRunner } from '../extension/agent/video.js';
import { createRouter } from '../extension/agent/router.js';
import { AgentError } from '../extension/agent/protocol.js';
import { configureAutoExport, autoExportOnStop, resumeAutoExports, autoExportAlarm, autoExportSummary, AUTO_EXPORT_ALARM, AUTO_EXPORT_AGENT } from '../extension/agent/auto-export.js';
import { fakeDeps } from './agent-fakes.mjs';

const id = 's1000';
const url = 'viewer.html?session=' + id;
const RESTORE = 'Show the browser window containing Offview Studio; export will continue';
const rendered = { status: 'done', bytes: 2000, frames: 15, mime: 'video/mp4', delivery: 'viewer-requested',
  omittedScenes: [], omittedDurationMs: 0, timelineDurationMs: 1000 };

function channel() {
  const list = new Set();
  return { addListener: (f) => list.add(f), removeListener: (f) => list.delete(f), emit: (x) => Promise.all([...list].map((f) => f(x))) };
}

async function until(cond, what = 'condition') {
  for (let i = 0; i < 2000; i++) {
    const v = await cond();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error('timed out waiting for ' + what);
}

const runners = [];
test.afterEach(() => { for (const r of runners.splice(0)) r.revoke(); });

// One "browser": the session store, consent and Studio survive a worker restart; boot() is a new worker.
function world({ autopilot = { idleMinutes: 5, exportVideo: true, exportSop: true }, steps } = {}) {
  const fake = fakeDeps();
  const { db } = fake;
  const rec = db.sessions.get(id);
  Object.assign(rec, { autopilot, sourceRevision: 'rev', sealedAt: 61500 });
  if (steps) db.steps.get(id).push(...steps);
  const W = { db, consent: { enabled: true }, window: 'normal', offline: true, revision: 'rev', ports: [], alarms: new Map(),
    calls: { exportVideo: 0, sop: 0 }, logs: [], edits: [], clock: 1_000_000 };
  db.agent = W.consent;
  W.tab = { id: 12, windowId: 21, url, status: 'complete', active: true };
  W.session = () => db.sessions.get(id);
  W.ae = () => W.session().autoExport;
  W.store = {
    getSession: async (sid) => { const s = db.sessions.get(sid); return s ? structuredClone(s) : null; },
    editSession: async (sid, edit) => {
      await setImmediate();
      const cur = db.sessions.get(sid);
      const next = edit(cur ? structuredClone(cur) : undefined);
      if (next != null) { db.sessions.set(sid, next); W.edits.push(structuredClone(next.autoExport || null)); }
      return next;
    },
    listSessions: async () => [...db.sessions.values()].map((s) => structuredClone(s)),
  };
  W.boot = ({ exportVideo } = {}) => {
    const browser = { runtime: { getURL: (p) => p }, windows: { get: async () => ({ state: W.window }) },
      tabs: { query: async () => [{ ...W.tab }], get: async () => ({ ...W.tab }), connect() {
        const port = { sent: [], onMessage: channel(), onDisconnect: channel(), closed: false,
          postMessage(m) { this.sent.push({ msg: m, stage: W.ae()?.video?.stage || null }); }, disconnect() { this.closed = true; } };
        W.ports.push(port);
        return port;
      } } };
    const runner = agentVideoRunner({ browser, prepare: async () => W.revision,
      validateRevision: async (rid, rev) => rid === id && W.revision === rev,
      getConsent: async () => W.consent, offline: async () => W.offline });
    const router = createRouter(Object.assign(fake.deps, { agentSettings: async () => W.consent }));
    W.runner = runner;
    runners.push(runner);
    configureAutoExport({
      ...W.store,
      getConsent: async () => W.consent,
      status: async () => db.state,
      exportVideo: async (...a) => { W.calls.exportVideo++; return (exportVideo || runner.start)(...a); },
      videoStatus: runner.poll,
      cancelVideoJob: runner.cancel,
      sop: async (sid) => { W.calls.sop++; return router.handle({ v: 1, id: 'auto', cmd: 'recording.sop', args: { id: sid }, agent: AUTO_EXPORT_AGENT }, { via: 'message' }); },
      alarms: { create: (n, info) => W.alarms.set(n, info), clear: (n) => W.alarms.delete(n) },
      keepAlive: async () => {},
      log: (type, f) => W.logs.push({ type, ...f }),
      now: () => W.clock,
      pollMs: 2, keepAliveMs: 5,
    });
    return runner;
  };
  W.port = () => W.ports.at(-1);
  W.requests = () => W.ports.filter((p) => p.sent.some((x) => x.msg && x.msg.id === id && x.msg.allowDefer === true)).length;
  return W;
}

test('stop with autopilot exports a redacted SOP and one protected video, then clears its alarm', async () => {
  const W = world();
  W.boot();
  const run = autoExportOnStop(id);
  await until(() => W.ports.length === 1, 'Studio request');
  assert.equal(W.alarms.has(AUTO_EXPORT_ALARM + id), true);
  assert.equal(W.ae().sop.state, 'done');
  assert.equal(W.ae().video.state, 'running');
  assert.equal(W.ae().video.stage, 'render', 'the render stage is on record before Studio is asked');
  assert.equal(W.port().sent[0].stage, 'render');
  await W.port().onMessage.emit(rendered);
  await run;
  const ae = W.ae();
  assert.equal(ae.video.state, 'done');
  assert.equal(ae.video.bytes, 2000);
  assert.equal(ae.video.attempt, 1);
  assert.equal(ae.sop.delivery, 'recording.sop');
  assert.equal(ae.sop.redacted, true);
  assert.match(ae.sop.sha256, /^[0-9a-f]{64}$/);
  const sop = await createRouter(fakeDeps().deps).handle({ v: 1, cmd: 'recording.sop', args: { id } }, { via: 'test' });
  assert.ok(!sop.result.markdown.includes('sara.ahmed@northwind.io'));
  assert.equal(W.requests(), 1);
  assert.equal(W.alarms.has(AUTO_EXPORT_ALARM + id), false);
  for (const s of ['queued', 'running', 'done']) assert.ok(W.edits.some((e) => e?.video?.state === s), 'video went through ' + s);
  assert.deepEqual(Object.keys(autoExportSummary(ae)), ['video', 'sop']);
  assert.equal(autoExportSummary(ae).video.jobId, undefined);
});

test('stop is idempotent: repeated stops, boot resume and alarms run one export', async () => {
  const W = world();
  W.boot();
  const runs = [autoExportOnStop(id), autoExportOnStop(id), resumeAutoExports()];
  assert.equal(autoExportAlarm(AUTO_EXPORT_ALARM + id), true);
  await until(() => W.ports.length === 1, 'Studio request');
  await W.port().onMessage.emit(rendered);
  await Promise.all(runs);
  await autoExportOnStop(id);
  await resumeAutoExports();
  assert.equal(W.calls.exportVideo, 1);
  assert.equal(W.calls.sop, 1);
  assert.equal(W.requests(), 1);
  assert.equal(W.ae().video.state, 'done');
  assert.equal(autoExportAlarm('abx-finalize:' + id), false);
});

test('a worker restart before Studio was asked resumes the export exactly once', async () => {
  const W = world({ autopilot: { exportVideo: true } });
  W.boot({ exportVideo: () => new Promise(() => {}) });
  void autoExportOnStop(id);
  await until(() => W.ae()?.video?.state === 'running', 'running');
  assert.equal(W.ae().video.stage, 'prepare');
  assert.equal(W.ports.length, 0);
  W.boot();
  const runs = [resumeAutoExports(), resumeAutoExports()];
  autoExportAlarm(AUTO_EXPORT_ALARM + id);
  await until(() => W.ports.length === 1, 'resumed Studio request');
  await W.port().onMessage.emit(rendered);
  await Promise.all(runs);
  await resumeAutoExports();
  assert.equal(W.calls.exportVideo, 2, 'one hung start before the restart, one resumed start after it');
  assert.equal(W.requests(), 1, 'Studio was asked to render once');
  assert.equal(W.ae().video.state, 'done');
  assert.equal(W.ae().video.attempt, 2);
  assert.equal(W.ae().sop, undefined);
});

test('a worker restart after Studio was asked never renders again: needs_person, no second download', async () => {
  const W = world({ autopilot: { exportVideo: true } });
  W.boot();
  void autoExportOnStop(id);
  await until(() => W.ports.length === 1, 'Studio request');
  W.boot();
  await resumeAutoExports();
  autoExportAlarm(AUTO_EXPORT_ALARM + id);
  await until(() => W.ae().video.state === 'needs_person', 'interrupted');
  await setImmediate();
  assert.equal(W.ae().video.code, 'interrupted');
  assert.match(W.ae().video.reason, /Downloads/);
  assert.equal(W.ae().video.jobId, undefined);
  assert.equal(W.ports.length, 1);
  assert.equal(W.calls.exportVideo, 1);
  assert.equal(W.alarms.has(AUTO_EXPORT_ALARM + id), false);
});

test('consent off at stop: both exports skipped with the reason, nothing built or rendered', async () => {
  const W = world();
  W.consent.enabled = false;
  W.boot();
  await autoExportOnStop(id);
  const ae = W.ae();
  assert.equal(ae.video.state, 'skipped');
  assert.equal(ae.sop.state, 'skipped');
  assert.match(ae.video.reason, /Agent control is off/);
  assert.equal(ae.video.code, 'disabled');
  assert.equal(W.calls.exportVideo, 0);
  assert.equal(W.calls.sop, 0);
  assert.equal(W.ports.length, 0);
  assert.equal(W.alarms.size, 0);
});

// Seen live in Aside: a start that never claimed a tab ended itself and still "exported" a 269-byte SOP that was
// only a heading. A recording with nothing in it exports nothing, whoever stopped it.
test('screen-only autopilot exports the local video but not a page guide', async () => {
  const W = world();
  W.session().tabCount = 0;
  W.store.hasAutomaticScreen = async () => true;
  W.boot();
  const run = autoExportOnStop(id);
  await until(() => W.ports.length === 1, 'Studio request');
  await W.port().onMessage.emit(rendered);
  await run;
  assert.equal(W.ae().video.state, 'done');
  assert.equal(W.ae().sop.state, 'skipped');
});

test('a recording that never held a tab exports nothing: SOP and video skipped with code no_tabs', async (t) => {
  for (const [fields, what] of [[{ stopReason: 'no_tabs', tabCount: 0 }, 'ended by the no-tab rule'], [{ stopReason: 'agent', tabCount: 0 }, 'stopped by the agent with no tab rows'], [{ stopReason: 'no_tabs' }, 'the reason alone']]) {
    const W = world();
    Object.assign(W.session(), fields);
    W.boot();
    // an export that does start is the failure here: do not wait for a video nobody will render
    await Promise.race([autoExportOnStop(id), until(() => W.calls.sop + W.calls.exportVideo > 0).catch(() => {})]);
    t.after(() => W.boot());
    const ae = W.ae();
    assert.deepEqual([ae.sop.state, ae.sop.code, ae.video.state, ae.video.code], ['skipped', 'no_tabs', 'skipped', 'no_tabs'], what);
    assert.match(ae.sop.reason, /never held a tab/);
    assert.equal(ae.sop.bytes, undefined, 'no SOP was built');
    assert.deepEqual([W.calls.sop, W.calls.exportVideo, W.ports.length, W.alarms.size], [0, 0, 0, 0], what);
    await resumeAutoExports();
    autoExportAlarm(AUTO_EXPORT_ALARM + id);
    await setImmediate();
    assert.deepEqual([W.calls.sop, W.calls.exportVideo, W.ports.length], [0, 0, 0], 'boot and a late alarm do not export it either');
  }
  // one tab row is enough: an idle one-tab recording still exports
  const W = world({ autopilot: { exportSop: true } });
  Object.assign(W.session(), { stopReason: 'idle', tabCount: 1 });
  W.boot();
  await autoExportOnStop(id);
  assert.equal(W.ae().sop.state, 'done');
  assert.equal(W.calls.sop, 1);
});

test('consent revoked while Studio holds a deferred video: the job ends skipped and never downloads', async () => {
  const W = world({ autopilot: { exportVideo: true } });
  W.window = 'minimized';
  W.boot();
  const run = autoExportOnStop(id);
  await until(() => W.ports.length === 1, 'Studio request');
  await W.port().onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
  await until(() => W.ae().video.state === 'needs_person', 'deferred');
  W.consent.enabled = false;
  W.runner.revoke();
  await run;
  assert.equal(W.ae().video.state, 'skipped');
  assert.equal(W.ae().video.code, 'disabled');
  assert.equal(W.port().sent.filter((x) => x.msg?.type === 'resume').length, 0);
});

test('hidden window: needs_person with the 60-minute continuation, then the export continues once visible', async () => {
  const W = world({ autopilot: { exportVideo: true } });
  W.window = 'minimized';
  W.boot();
  const run = autoExportOnStop(id);
  await until(() => W.ports.length === 1, 'Studio request');
  const port = W.port();
  await port.onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
  await until(() => W.ae().video.state === 'needs_person', 'deferred');
  let v = W.ae().video;
  assert.equal(v.reason, RESTORE);
  assert.equal(v.stage, 'waiting');
  assert.equal(v.until, W.clock + 60 * 60 * 1000);
  assert.ok(v.jobId);
  assert.equal(port.sent[1].msg.type, 'deferred');
  assert.equal(W.alarms.has(AUTO_EXPORT_ALARM + id), true, 'the alarm stays while the job waits');
  W.window = 'normal';
  await port.onMessage.emit({ type: 'resume', attempt: 1 });
  const resume = port.sent.find((x) => x.msg?.type === 'resume');
  assert.ok(resume);
  assert.equal(resume.stage, 'render', 'the resumed render is on record before Studio is told to render');
  await port.onMessage.emit(rendered);
  await run;
  v = W.ae().video;
  assert.equal(v.state, 'done');
  assert.equal(v.jobId, undefined);
  assert.equal(W.requests(), 1);
  assert.equal(W.calls.exportVideo, 1);
});

test('restart while Studio waits: the lost job restarts within the original window, then expires', async () => {
  const W = world({ autopilot: { exportVideo: true } });
  W.window = 'minimized';
  W.boot();
  void autoExportOnStop(id);
  await until(() => W.ports.length === 1, 'Studio request');
  await W.port().onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
  await until(() => W.ae().video.state === 'needs_person', 'deferred');
  const first = W.ae().video;
  W.clock += 10 * 60 * 1000;
  W.boot();
  const run = resumeAutoExports();
  await until(() => W.ports.length === 2, 'second Studio request');
  await W.port().onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
  await until(() => W.ae().video.attempt === 2 && W.ae().video.state === 'needs_person', 'deferred again');
  assert.equal(W.ae().video.until, first.until, 'the 60-minute window is not extended by a restart');
  assert.notEqual(W.ae().video.jobId, first.jobId);
  W.clock = first.until + 1;
  await run;
  assert.equal(W.ae().video.state, 'failed');
  assert.equal(W.ae().video.code, 'timeout');
  W.boot();
  await resumeAutoExports();
  assert.equal(W.ports.length, 2, 'an expired export is not restarted');
});

test('more than half omitted: needs_person with omissions, no download, no retry', async () => {
  const W = world({ autopilot: { exportVideo: true } });
  W.boot();
  const run = autoExportOnStop(id);
  await until(() => W.ports.length === 1, 'Studio request');
  await W.port().onMessage.emit({ status: 'failed', reason: 'omitted-majority',
    omittedScenes: [{ tab: 1, fromMs: 0, toMs: 700, durationMs: 700 }], omittedDurationMs: 700, timelineDurationMs: 1000 });
  await run;
  const v = W.ae().video;
  assert.equal(v.state, 'needs_person');
  assert.equal(v.jobId, undefined);
  assert.match(v.reason, /More than half of the video could not be rendered/);
  assert.match(v.reason, /No download was requested/);
  assert.deepEqual(v.omissions, { omittedDurationMs: 700, timelineDurationMs: 1000, scenes: 1 });
  await resumeAutoExports();
  autoExportAlarm(AUTO_EXPORT_ALARM + id);
  await setImmediate();
  assert.equal(W.calls.exportVideo, 1);
  assert.equal(W.alarms.size, 0);
});

test('a privacy checksum failure fails closed as needs_person; invalid omission details fail', async () => {
  for (const [msg, state, re] of [
    [{ status: 'failed', reason: 'privacy-checksum' }, 'needs_person', /privacy checksum/],
    [{ ...rendered, omittedDurationMs: 5 }, 'failed', /invalid video omission/],
    // a recording with nothing to show says so on its record, instead of blaming Studio
    [{ status: 'failed', reason: 'no-tabs', message: 'No active, non-hidden page tabs are available to export.' }, 'failed', /no page to show in a video/],
  ]) {
    const W = world({ autopilot: { exportVideo: true } });
    W.boot();
    const run = autoExportOnStop(id);
    await until(() => W.ports.length === 1, 'Studio request');
    await W.port().onMessage.emit(msg);
    await run;
    assert.equal(W.ae().video.state, state);
    assert.match(W.ae().video.reason, re);
  }
});

test('a busy renderer leaves the video queued for the next alarm', async () => {
  const W = world({ autopilot: { exportVideo: true } });
  W.boot();
  const held = W.runner.start(id).catch(() => {});
  await until(() => W.ports.length === 1, 'an agent video export holds the renderer');
  await autoExportOnStop(id);
  assert.equal(W.ae().video.state, 'queued');
  assert.equal(W.ae().video.code, 'conflict');
  assert.equal(W.alarms.has(AUTO_EXPORT_ALARM + id), true);
  W.ports[0].onMessage.emit(rendered);
  await held;
  autoExportAlarm(AUTO_EXPORT_ALARM + id);
  await until(() => W.ports.length === 2, 'Studio request');
  await W.port().onMessage.emit(rendered);
  await until(() => W.ae().video.state === 'done', 'done');
  assert.equal(W.ae().video.attempt, 1, 'a start refused by a busy renderer is not an attempt');
});

test('a renderer held by another export for many alarms does not use up the retry budget; the wait ends at its own deadline', async () => {
  // another recording's export waits for its window and keeps the single renderer: every start answers conflict
  const busy = () => { throw new AgentError('conflict', 'An agent video export is already in progress.'); };
  const W = world({ autopilot: { exportVideo: true } });
  let held = true;
  const runner = W.boot({ exportVideo: (...a) => held ? busy() : runner.start(...a) });
  await autoExportOnStop(id);
  for (let i = 0; i < 6; i++) {
    W.clock += 60000;
    autoExportAlarm(AUTO_EXPORT_ALARM + id);
    await until(() => W.calls.exportVideo === i + 2, 'start ' + (i + 2));
    await until(() => W.ae().video.state === 'queued', 'requeued');
    assert.equal(W.ae().video.code, 'conflict');
    assert.equal(W.ae().video.attempt, 0, 'conflict ' + (i + 2) + ' is not an attempt');
  }
  assert.equal(W.ports.length, 0, 'nothing was rendered for the waiting recording');
  // the renderer comes free: the same queued export renders, as its first attempt
  held = false;
  autoExportAlarm(AUTO_EXPORT_ALARM + id);
  await until(() => W.ports.length === 1, 'Studio request');
  await W.port().onMessage.emit(rendered);
  await until(() => W.ae().video.state === 'done', 'done');
  assert.equal(W.ae().video.attempt, 1);

  // a renderer that never comes free ends the wait at the conflict deadline, not before
  const L = world({ autopilot: { exportVideo: true } });
  L.boot({ exportVideo: busy });
  await autoExportOnStop(id);
  L.clock += 80 * 60000;
  autoExportAlarm(AUTO_EXPORT_ALARM + id);
  await until(() => L.calls.exportVideo === 2, 'second start');
  await until(() => L.ae().video.state === 'queued', 'still inside the wait');
  L.clock += 15 * 60000;
  autoExportAlarm(AUTO_EXPORT_ALARM + id);
  await until(() => L.ae().video.state === 'failed', 'deadline');
  assert.equal(L.ae().video.code, 'conflict');
  assert.equal(L.calls.exportVideo, 3);
});

test('SOP notes are sections in the auto-exported SOP, redacted like step text', async () => {
  const note = { sessionId: id, tabId: 0, ts: 2500, kind: 'note', verb: 'Note', target: 'Reply to sara.ahmed@northwind.io', label: 'Reply to sara.ahmed@northwind.io', text: 'Called +92 300 1234567 first.\n# not a heading' };
  const W = world({ autopilot: { exportSop: true }, steps: [note] });
  W.boot();
  await autoExportOnStop(id);
  const sop = W.ae().sop;
  assert.equal(sop.state, 'done');
  assert.equal(sop.notes, 1);
  const res = await createRouter(Object.assign(fakeDeps().deps, { getSteps: async () => [], loadSession: async () => {
    const d = await fakeDeps().deps.loadSession(id); d.steps = d.steps.concat([note]); return d; } })).handle({ v: 1, cmd: 'recording.sop', args: { id } }, { via: 'test' });
  const md = res.result.markdown;
  assert.match(md, /^### Reply to \\?\[email\\?\]$/m);
  assert.match(md, /^Called \\?\[phone\\?\] first\.$/m);
  assert.match(md, /^\\# not a heading$/m);
  assert.ok(!md.includes('sara.ahmed@northwind.io') && !md.includes('1234567'));
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(md))).toString('hex');
  assert.equal(digest, sop.sha256, 'the agent reads the same verified SOP on demand');
});

test('a recording whose typed-text protection cannot be verified leaves the SOP at needs_person', async () => {
  const W = world({ autopilot: { exportSop: true } });
  W.boot();
  W.db.sessions.get(id).typed = { overflow: true };
  await autoExportOnStop(id);
  const s = W.ae().sop;
  assert.equal(s.state, 'needs_person');
  assert.equal(s.code, 'forbidden');
  assert.match(s.reason, /typed-text protection/);
  assert.equal(s.sha256, undefined);
});

test('no autopilot, discarded or errored recordings are not exported', async () => {
  const W = world({ autopilot: null });
  W.boot();
  await autoExportOnStop(id);
  assert.equal(W.session().autoExport, undefined);
  const D = world();
  D.boot();
  Object.assign(D.session(), { discardedAt: 5 });
  await autoExportOnStop(id);
  assert.equal(D.ae().video.state, 'skipped');
  assert.equal(D.ae().sop.state, 'skipped');
  assert.equal(D.calls.sop + D.calls.exportVideo, 0);
});

test('boot queues a stopped autopilot recording the worker never queued', async () => {
  const W = world({ autopilot: { exportSop: true } });
  W.clock = 61000 + 60000;
  W.boot();
  assert.deepEqual(await resumeAutoExports(), [id]);
  assert.equal(W.ae().sop.state, 'done');
  const old = world({ autopilot: { exportSop: true } });
  old.clock = 61000 + 2 * 24 * 60 * 60 * 1000;
  old.boot();
  assert.deepEqual(await resumeAutoExports(), []);
  assert.equal(old.session().autoExport, undefined);
});

test('"Agents can export" off: both exports skipped, and a waiting video is cancelled when it is turned off', async () => {
  const W = world();
  W.consent.allowExport = false;
  W.boot();
  await autoExportOnStop(id);
  assert.equal(W.ae().video.state, 'skipped');
  assert.equal(W.ae().sop.state, 'skipped');
  assert.equal(W.ae().video.code, 'export_off');
  assert.match(W.ae().sop.reason, /Agents can export/);
  assert.equal(W.calls.exportVideo + W.calls.sop, 0);

  const V = world({ autopilot: { exportVideo: true } });
  V.window = 'minimized';
  V.boot();
  const run = autoExportOnStop(id);
  await until(() => V.ports.length === 1, 'Studio request');
  await V.port().onMessage.emit({ type: 'defer', status: 'failed', reason: 'omitted-majority' });
  await until(() => V.ae().video.state === 'needs_person', 'deferred');
  V.consent.allowExport = false;
  await run;
  assert.equal(V.ae().video.state, 'skipped');
  assert.equal(V.ae().video.code, 'export_off');
  assert.equal(V.port().closed, true, 'the deferred job was cancelled');
  assert.equal(V.port().sent.filter((x) => x.msg?.type === 'resume').length, 0);
});

test('recording.get and recordings.list report the auto-export state without job ids', async () => {
  const W = world({ autopilot: { exportSop: true } });
  W.boot();
  await autoExportOnStop(id);
  const router = createRouter(Object.assign(fakeDeps().deps, { getSession: async () => W.session(), listSessions: async () => [W.session()] }));
  const got = await router.handle({ v: 1, cmd: 'recording.get', args: { id, steps: false } }, { via: 'test' });
  assert.equal(got.result.recording.autoExport.sop.state, 'done');
  assert.equal(got.result.recording.autoExport.sop.delivery, 'recording.sop');
  assert.equal(got.result.recording.autoExport.video, null);
  const list = await router.handle({ v: 1, cmd: 'recordings.list', args: {} }, { via: 'test' });
  assert.equal(list.result.recordings[0].autoExport.sop.state, 'done');
  assert.ok(!JSON.stringify(list).includes('jobId'));
});

test('off unless asked: a plain agent recording, or autopilot without export flags, exports nothing on stop, alarm or boot', async () => {
  for (const autopilot of [undefined, null, { idleMinutes: 5 }, { idleMinutes: 5, exportVideo: false, exportSop: false }, { exportVideo: 'true', exportSop: 1 }]) {
    const W = world({ autopilot });
    if (autopilot === undefined) delete W.session().autopilot;
    Object.assign(W.session(), { startedBy: { agent: 'aside', via: 'page' } });
    W.clock = 61000 + 60000;
    W.boot();
    await autoExportOnStop(id);
    assert.deepEqual(await resumeAutoExports(), [], JSON.stringify(autopilot));
    autoExportAlarm(AUTO_EXPORT_ALARM + id);
    await setImmediate(); await setImmediate();
    assert.equal(W.session().autoExport, undefined, JSON.stringify(autopilot));
    assert.equal(W.calls.exportVideo + W.calls.sop, 0);
    assert.equal(W.ports.length, 0);
    assert.equal(W.alarms.size, 0);
  }
});

test('only the flag that is true is exported', async () => {
  const W = world({ autopilot: { exportVideo: false, exportSop: true } });
  W.boot();
  await autoExportOnStop(id);
  assert.equal(W.ae().video, undefined);
  assert.equal(W.ae().sop.state, 'done');
  assert.equal(W.calls.exportVideo, 0);
});
