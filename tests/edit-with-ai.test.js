import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createEditJobs, EDIT_JOBS } from '../extension/agent/edit-jobs.js';
import { COMMANDS, checkValue, sessionKey } from '../extension/agent/protocol.js';
import { createRouter } from '../extension/agent/router.js';
import { withoutAuthority } from '../extension/core/authority.js';
import { buildMediaTimeline } from '../extension/core/media-timeline.js';
import { buildReplayOverview } from '../extension/core/session.js';
import { editPrompt } from '../extension/viewer-ai-edit.js';
import { toRequest } from '../agent/offview.mjs';
import { fakeDeps } from './agent-fakes.mjs';

const direct = { direction: { offviewDirection: 1, sequence: ['b1'] }, render: false };
const forbidden = (r) => assert.equal(r.error?.code, 'forbidden');
const memory = () => {
  const data = {};
  return { get: async (key) => ({ [key]: data[key] }), set: async (patch) => Object.assign(data, structuredClone(patch)) };
};
async function fixture() {
  const { deps, db, addSession, log } = fakeDeps();
  const session = addSession('private', { sourceRevision: 'sealed', startedBy: { agent: 'Recorder', callerKey: 'owner' } });
  db.agent.enabled = false;
  const saved = [], storage = memory(), clock = { time: 1000 };
  const jobs = createEditJobs({ storage, getSession: deps.getSession, now: () => clock.time });
  const issue = () => jobs.issue(session.id, session.sourceRevision);
  const { editHandle } = await issue();
  const media = {
    async timeline(s) {
      const index = { session: s, start: s.startedAt, end: s.endedAt, pages: [{ tabId: 11, t0: s.startedAt, t1: s.endedAt, firstFull: s.startedAt + 1 }] };
      return buildMediaTimeline(buildReplayOverview(index, db.tabs.get(s.id), db.steps.get(s.id)), {});
    },
    async stills(kind, s, { tiles }) {
      assert.equal(kind, 'sheet');
      assert.equal(s.id, session.id);
      return { sheet: { data: 'QUJD' }, tiles };
    },
  };
  const edits = {
    async save(id, row) { saved.push({ id, ...row }); return { ...row, version: saved.length }; },
    async shared() { return true; },
  };
  const router = createRouter({ ...deps, media, edits }, jobs);
  const call = (cmd, args = {}, via = 'native') => router.handle({ cmd, args: { editHandle, ...args }, agent: 'Test editor' }, { via });
  return { session, db, log, jobs, issue, editHandle, clock, storage, saved, call, media, router };
}

for (const { name } of COMMANDS.filter((c) => !['media.storyboard', 'direction.schema', 'media.direct'].includes(c.name))) {
  test(`an edit handle cannot call ${name}, even with Agent control on`, async () => {
    const { call, db, jobs, editHandle } = await fixture();
    db.agent.enabled = true;
    assert.equal((await call(name)).error?.code, 'bad_request');
    await assert.rejects(jobs.authorize(name, { editHandle }), { code: 'forbidden' });
  });
}

test('one recording only: no fallback to latest, another shared recording, an owner key or a new import', async () => {
  const { call, session, db, editHandle, storage, router } = await fixture();
  assert.ok(checkValue(sessionKey, editHandle));
  assert.deepEqual(withoutAuthority({ args: { editHandle } }), { args: {} });
  assert.ok(!JSON.stringify(await storage.get(EDIT_JOBS)).includes(editHandle));
  assert.equal((await router.handle({ cmd: 'media.storyboard', args: {} })).error.code, 'disabled');
  forbidden(await call('direction.schema', {}, 'message'));
  assert.ok((await call('direction.schema', {}, 'page')).result?.schema);
  db.agent.enabled = true;
  db.agent.allowRaw = true;
  for (const cmd of ['media.storyboard', 'media.direct']) {
    const args = cmd === 'media.direct' ? direct : {};
    forbidden(await call(cmd, { ...args, id: 's1000' }));
    forbidden(await call(cmd, { ...args, sessionKey: 'owner' }));
    forbidden(await call(cmd, { ...args, editHandle: 'edit~' + '0'.repeat(64) }));
    assert.equal((await call(cmd, { ...args, raw: true })).error.code, 'bad_request');
  }
  const board = await call('media.storyboard', { id: 'latest', sheets: 1 });
  assert.equal(board.result?.redacted, true);
  assert.equal(board.result.sheets[0].data, 'QUJD');
  assert.ok(!/sara\.ahmed|300 1234567|owner|private/.test(JSON.stringify(board)));
  session.sourceRevision = 'replacement';
  forbidden(await call('media.storyboard'));
  forbidden(await call('media.direct', direct));
});

test('a second prompt replaces the first; revoke, expiry at 30 minutes and deletion fail closed', async () => {
  const { jobs, issue, session, call, clock, db } = await fixture();
  const next = await issue();
  forbidden(await call('media.storyboard'));
  await jobs.revoke(session.id);
  forbidden(await call('media.direct', { ...direct, editHandle: next.editHandle }));
  const { editHandle, expiresAt } = await issue();
  assert.equal(expiresAt - clock.time, 30 * 60 * 1000);
  clock.time = expiresAt - 1;
  assert.ok((await call('direction.schema', { editHandle })).ok);
  clock.time++;
  forbidden(await call('direction.schema', { editHandle }));
  forbidden(await call('media.direct', { ...direct, editHandle }));
  const last = await issue();
  db.sessions.delete(session.id);
  forbidden(await call('media.storyboard', { editHandle: last.editHandle }));
  await assert.rejects(issue(), { code: 'conflict' });
});

test('validation, dry run and rendering attempts cannot spend the one draft; two racing saves write once', async () => {
  const { call, saved, log, editHandle } = await fixture();
  forbidden(await call('media.direct', { direction: direct.direction }));
  forbidden(await call('media.direct', { ...direct, render: true }));
  forbidden(await call('media.direct', { render: false }));
  assert.equal((await call('media.direct', { ...direct, direction: { offviewDirection: 1, sequence: ['b999'] } })).error.code, 'bad_request');
  assert.equal((await call('media.direct', { ...direct, dryRun: true })).result.saved, false);
  assert.equal(saved.length, 0);
  const responses = await Promise.all([call('media.direct', direct), call('media.direct', direct)]);
  assert.deepEqual(responses.map((r) => r.result?.draft || r.error.code).sort(), ['forbidden', true]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].draft, true);
  assert.equal(saved[0].by.agent, 'Test editor');
  assert.ok(saved[0].why[0].text);
  assert.ok(!JSON.stringify([saved, log, responses]).includes(editHandle));
  assert.ok(!Object.hasOwn(saved[0].by, 'key'));
  forbidden(await call('media.storyboard'));
});

test('a revoke during timeline preparation blocks both late reads and late writes', async () => {
  for (const cmd of ['media.storyboard', 'media.direct']) {
    const { jobs, media, saved, call, session } = await fixture();
    const timeline = media.timeline;
    media.timeline = async (s) => { await jobs.revoke(session.id); return timeline(s); };
    forbidden(await call(cmd, cmd === 'media.direct' ? direct : {}));
    assert.equal(saved.length, 0);
  }
});

test('the storyboard and saved direction honor Hide conversation and redact typed and sensitive text', async () => {
  const { session, db, call, saved } = await fixture();
  session.chatHidden = true;
  const text = 'Check our secret internal appointment schedule';
  db.steps.get(session.id).push({ tabId: 0, ts: 1050, kind: 'chat', role: 'person', text, src: 'post' });
  const board = await call('media.storyboard');
  assert.ok(board.result.conversation.length);
  const res = await call('media.direct', { render: false, label: text,
    direction: { offviewDirection: 1, title: { text }, sequence: [{ beat: 'b1', caption: 'mail sara.ahmed@northwind.test' }] } });
  assert.equal(res.result?.saved, true);
  assert.ok(!/appointment schedule|sara\.ahmed|300 1234567/.test(JSON.stringify([board, saved, res])));
});

test('the documented prompt is exact and the CLI never treats an edit handle as a general command option', () => {
  const docs = readFileSync(new URL('../docs/AGENT-CONTROL.md', import.meta.url), 'utf8');
  assert.ok(docs.includes(editPrompt('REQUEST', 'HANDLE')));
  for (const verb of ['storyboard', 'direct', 'direction-schema']) assert.equal(toRequest([verb, '--edit-handle', 'HANDLE']).args.editHandle, 'HANDLE');
  for (const verb of ['stop', 'call', 'telemetry', 'aside-import']) assert.throws(() => toRequest([verb, '--edit-handle', 'HANDLE']), /--edit-handle/);
});

test('only consenting Studio can open a restricted bridge; no backup, file channel, Aside, telemetry or forged agent page', async (t) => {
  const before = { chrome: globalThis.chrome, indexedDB: globalThis.indexedDB };
  t.after(() => Object.assign(globalThis, before));
  const sent = [], alarms = new Map();
  let incoming, disconnected = false;
  const port = {
    onMessage: { addListener(fn) { incoming = fn; } },
    onDisconnect: { addListener() {} },
    postMessage(msg) { sent.push(msg); },
    disconnect() { disconnected = true; },
  };
  const request = (result) => { const r = { result }; queueMicrotask(() => r.onsuccess()); return r; };
  globalThis.indexedDB = { open: () => request({ transaction: () => ({ objectStore: () => ({ get: () => request({ enabled: false }) }) }) }) };
  const getURL = (p) => 'chrome-extension://ext/' + p;
  globalThis.chrome = {
    storage: { session: memory() },
    runtime: { id: 'ext', getURL, connectNative: () => port },
    alarms: { onAlarm: { addListener() {} }, create: (name, opts) => alarms.set(name, opts), clear: async (name) => alarms.delete(name) },
  };
  const { installAgent, bridge } = await import('../extension/agent/sw-agent.js');
  const { deps, db } = fakeDeps();
  db.agent.enabled = false;
  db.sessions.get('s1000').sourceRevision = 'sealed';
  const worker = installAgent(deps);
  const issue = { op: 'issue', id: 's1000', revision: 'sealed', consent: true };
  const studio = { id: 'ext', url: getURL('viewer.html?session=s1000') };
  for (const sender of [{ ...studio, id: 'other' }, { ...studio, url: getURL('agent.html') }, { ...studio, url: getURL('viewer.html?session=other') }]) {
    assert.ok((await worker.onEditJob(issue, sender)).error);
  }
  assert.ok((await worker.onEditJob({ ...issue, consent: false }, studio)).error);
  assert.equal(incoming, undefined);
  const { editHandle, expiresAt } = await worker.onEditJob(issue, studio);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(editHandle);
  assert.equal(alarms.get('abx-edit-expiry').when, expiresAt);
  incoming({ type: 'hello', listening: true });
  assert.equal(bridge.connected(), false);
  assert.equal(worker.files.connected(), false);
  const req = { cmd: 'direction.schema', args: { editHandle } };
  forbidden(await worker.onMessage({ via: 'page', req }, studio));
  assert.ok((await worker.onMessage({ via: 'page', req }, { id: 'ext', url: getURL('agent.html') })).ok);
  for (const msg of [{ type: 'aside-start' }, { type: 'req', req: { cmd: 'status' } },
    { type: 'req', req: { cmd: 'telemetry.set', args: { editHandle, enabled: true } } }]) {
    incoming({ ...msg, id: 1 });
    assert.equal(JSON.parse(sent.at(-1).json).ok, false);
  }
  await worker.onEditJob({ op: 'revoke', id: 's1000' }, studio);
  assert.equal(disconnected, true);
  assert.equal(alarms.has('abx-edit-expiry'), false);
});
