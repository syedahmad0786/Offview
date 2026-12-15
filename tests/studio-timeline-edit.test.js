import test from 'node:test';
import assert from 'node:assert/strict';
import { installAgentMedia } from '../extension/agent/media-sw.js';
import { createRouter } from '../extension/agent/router.js';
import { EDIT_LIMITS } from '../extension/core/edit-list.js';
import { fakeDeps } from './agent-fakes.mjs';

const studio = { id: 'ext', url: 'chrome-extension://ext/viewer.html?session=s1000' };
const request = { cmd: 'agent.media', op: 'timeline-edit', id: 's1000', segments: [{ from: 0, to: 1000 }], hidden: [] };
const zoom = { from: 250, to: 750, rect: [0.2, 0.25, 0.5, 0.5] };

function setup(t, tabIds = [91, 11, 37]) {
  const before = globalThis.chrome;
  t.after(() => { if (before === undefined) delete globalThis.chrome; else globalThis.chrome = before; });
  globalThis.chrome = { runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p, onConnect: { addListener() {} } } };
  const { db, deps } = fakeDeps();
  const session = db.sessions.get(request.id);
  const recordings = { transaction: () => ({ objectStore: () => ({ get(id) {
    const r = { result: db.sessions.get(id) };
    queueMicrotask(() => r.onsuccess());
    return r;
  } }) }) };
  const owners = [], rows = [];
  deps.media = { limits: { editVersions: 2, renderOutputMs: 60000 }, async timeline(s, owner) {
    owners.push(owner);
    return { start: s.startedAt, durationMs: s.endedAt - s.startedAt, scenes: [{ lane: 1, scene: 1, fromMs: 0, toMs: 60000 }],
      lanes: tabIds.map((tabId, i) => ({ lane: i + 1, tabId, kind: 'page', viewable: true })), steps: [], notes: [], marks: [], gaps: [] };
  } };
  deps.edits = {
    list: async () => [...rows],
    get: async (id, version) => rows.find((r) => r.sessionId === id && r.version === version),
    async save(id, row) {
      if (rows.length >= deps.media.limits.editVersions) return null;
      const saved = { ...row, sessionId: id, version: rows.length + 1 };
      rows.push(saved);
      return saved;
    },
  };
  const router = createRouter(deps);
  const worker = installAgentMedia({ db: async () => recordings, person: () => router.person });
  const send = (fields, sender = studio) => worker.onPerson({ ...request, ...fields }, sender);
  return { db, deps, session, owners, rows, router, send };
}

function rejected(result) {
  assert.deepEqual(Object.keys(result).sort(), ['errors', 'ok']);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length && result.errors.every((e) => typeof e === 'string' && e));
  assert.doesNotMatch(JSON.stringify(result), /private-text/);
}

test('Studio saves a person edit on the recording clock, with the first and last raw tabs removed', async (t) => {
  const { send, owners, rows, db } = setup(t);
  db.agent.enabled = false;
  const segments = [{ from: 0, to: 1000 }, { from: 58000, to: 60000 }];
  const result = await send({ segments, hidden: [37, 91], zoom: [zoom] });
  assert.deepEqual(result, { ok: true, version: 1, durationMs: 3000 });
  assert.deepEqual(owners, [{ agent: null, callerKey: ':person' }]);
  assert.deepEqual(rows[0].edit, { offviewEdit: 1, segments, lanes: { drop: [1, 3] }, zoom: [zoom] });
  assert.deepEqual(rows[0].by, { person: true });
  assert.equal(rows[0].label, 'Timeline cut');
  assert.equal(rows[0].summary.zooms, 1);
  assert.deepEqual(rows[0].summary.lanes, [2]);
  const view = await send({ op: 'describe', version: result.version });
  assert.deepEqual(view.clips.map((x) => [x.lane, x.srcFromMs, x.srcToMs]), [[2, 0, 1000], [2, 58000, 60000]]);
});

test('exclusions beyond 200 are all applied, and a missing tab or no remaining lane fails closed', async (t) => {
  const ids = Array.from({ length: 202 }, (_, i) => 500 - i);
  const { send, rows } = setup(t, ids);
  const hidden = ids.slice(1);
  assert.equal((await send({ hidden })).ok, true);
  assert.deepEqual(rows[0].edit.lanes.drop, hidden.map((_, i) => i + 2));
  rejected(await send({ hidden: [...hidden, 999] }));
  rejected(await send({ hidden: ids }));
  assert.equal(rows.length, 1);
});

test('invalid time ranges, zooms, tab IDs, text and additional fields never produce a version or echo input', async (t) => {
  const { send, rows, router, session } = setup(t);
  const span = request.segments[0];
  for (const segments of [undefined, null, [], Array(1), [null], [1], [{ from: 0 }], [{ from: -1, to: 1000 }], [{ from: 0, to: 1.5 }],
    [{ from: '0', to: 1000 }], [{ from: 1, to: 1 }], [{ from: 0, to: 60001 }], [span, { from: 999, to: 1500 }],
    [{ from: 2000, to: 3000 }, span], [{ card: { title: 'private-text' } }], [{ scene: 1 }], [{ ...span, speed: 2 }], [{ ...span, lane: 1 }],
    Array.from({ length: EDIT_LIMITS.maxSegments + 1 }, (_, from) => ({ from, to: from + 1 }))]) rejected(await send({ segments }));
  for (const item of [null, span, { ...zoom, from: 0.1 }, { ...zoom, to: 60001 }, { ...zoom, to: 100 }, { ...zoom, lane: 1 }, { ...zoom, 'private-text': true },
    ...[Array(4), [0, 0, 1], [0, 0, 'private-text', 1], [0, 0, 0.01, 1], [0, 0, 1, Infinity], [0.8, 0, 0.5, 1]].map((rect) => ({ ...zoom, rect }))]) rejected(await send({ zoom: [item] }));
  for (const fields of [{ hidden: undefined }, { hidden: ['91'] }, { hidden: [11.5] }, { zoom: null }, { zoom: Array(EDIT_LIMITS.maxZooms + 1).fill(zoom) },
    { title: 'private-text' }, { label: 'private-text' }, { version: 2 }, { blur: [] }, { by: { agent: 'private-text' } }]) rejected(await send(fields));
  rejected(await router.person.timelineEdit(session, { segments: [span], hidden: [], text: 'private-text' }));
  assert.equal(rows.length, 0);
});

test('only Studio can save, and only for a stopped, available recording', async (t) => {
  const { send, session, owners, rows, router } = setup(t);
  for (const sender of [null, { ...studio, id: 'other' }, { ...studio, url: 'chrome-extension://ext/agent.html?session=s1000' }]) rejected(await send({}, sender));
  rejected(await send({ id: 'absent' }));
  rejected(await send({ id: [request.id] }));
  session.discardedAt = 61001;
  rejected(await send());
  delete session.discardedAt;
  session.endedAt = null;
  rejected(await send());
  assert.equal((await router.handle({ v: 1, id: 'r1', cmd: 'media.timeline-edit', args: {} }, { via: 'native' })).ok, false);
  assert.deepEqual(owners, []);
  assert.deepEqual(rows, []);
});

test('concurrent and repeated cuts reuse a person version even at capacity; compiled frame rounding and output limits apply', async (t) => {
  const { send, rows, deps } = setup(t);
  const cut = { segments: [{ from: 0, to: 1 }, { from: 1, to: 2 }] };
  const first = { ok: true, version: 1, durationMs: 133 };
  assert.deepEqual(await Promise.all([send(cut), send({ ...cut, zoom: [] })]), [first, first]);
  assert.equal(rows.length, 1);
  deps.media.limits.renderOutputMs = 1000;
  rejected(await send({ segments: [{ from: 0, to: 60000 }] }));
  assert.equal((await send()).version, 2);
  rejected(await send({ zoom: [zoom] }));
  assert.deepEqual(await send(cut), first);
  assert.equal(rows.length, 2);
});

test('a matching agent edit is not reused as the person’s timeline cut', async (t) => {
  const { send, rows, deps } = setup(t);
  await deps.edits.save(request.id, { edit: { offviewEdit: 1, segments: request.segments }, by: { agent: 'fixture' } });
  assert.equal((await send()).version, 2);
  assert.deepEqual(rows[1].by, { person: true });
});

test('hidden conversation masks apply at save, and unreadable chat or a failing store does not leak details', async (t) => {
  const { send, rows, db, session, deps } = setup(t);
  session.chatHidden = true;
  db.steps.get(session.id).push({ kind: 'chat', ts: 3001, role: 'person', text: 'Timeline cut' });
  assert.equal((await send()).ok, true);
  assert.equal(rows[0].label, '[hidden]');
  assert.equal((await send()).version, 1);
  const fail = async () => { throw new Error('private-text'); };
  deps.loadSession = fail;
  rejected(await send({ zoom: [zoom] }));
  session.chatHidden = false;
  const save = deps.edits.save;
  deps.edits.save = fail;
  rejected(await send({ zoom: [zoom] }));
  deps.edits.save = save;
  assert.equal((await send({ zoom: [zoom] })).version, 2);
});
