import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRouter } from '../extension/agent/router.js';
import { MEDIA_LIMITS } from '../extension/agent/media-protocol.js';
import { buildReplayOverview } from '../extension/core/session.js';
import { neutralFileBase } from '../extension/core/format.js';
import { buildMediaTimeline } from '../extension/core/media-timeline.js';
import { fakeDeps } from './agent-fakes.mjs';
import { toRequest } from '../agent/offview.mjs';
import { coerceArgs, AgentError, stillSaving } from '../extension/agent/protocol.js';

const req = (cmd, args, extra = {}) => Object.assign({ v: 1, id: 'r1', cmd, args }, extra);
const A = { sessionKey: 'task-a' }, B = { sessionKey: 'task-b' };
const asA = { agent: 'claude-code' }, asB = { agent: 'codex' };
const BY_A = { agent: 'claude-code', via: 'native', callerKey: 'task-a' };
const BY_B = { agent: 'codex', via: 'native', callerKey: 'task-b' };

// A recording of two lanes over 60 s (1000..61000 on the recording clock of the fakes): mail acts at 2 and 3 s,
// HighLevel at 30 s.
function addRecording(h, id, extra = {}) {
  const s = h.addSession(id, extra);
  h.db.tabs.get(id).push({ sessionId: id, tabId: 12, windowId: 1, url: 'https://app.gohighlevel.com/contacts', title: 'Contacts', status: 'live' });
  h.db.steps.get(id).push({ sessionId: id, tabId: 12, ts: 30000, kind: 'click', label: 'Clicked "Add contact"', verb: 'Clicked', target: 'Add contact', context: '', url: 'https://app.gohighlevel.com/contacts', title: 'Contacts' });
  return s;
}
function rawTimeline(db, s) {
  const end = s.endedAt || 61000;
  const index = { session: s, start: s.startedAt, end, pages: [{ tabId: 11, t0: s.startedAt, t1: end, firstFull: s.startedAt + 1 }, { tabId: 12, t0: s.startedAt + 20000, t1: end, firstFull: s.startedAt + 20001 }, ...(db.morePages?.get(s.id) || [])] };
  return buildMediaTimeline(buildReplayOverview(index, db.tabs.get(s.id), db.steps.get(s.id)), {});
}

function setup({ bridge = true, consent = { allowFrames: true, allowEdit: true } } = {}) {
  const h = fakeDeps();
  const { deps, db, log } = h;
  const calls = { timeline: [], stills: [], saved: [], renders: [], cancels: [] };
  const jobs = new Map();
  const media = {
    limits: { ...MEDIA_LIMITS, renderWaitMs: 5 },
    bridge,
    async timeline(session, owner, signal) { calls.timeline.push({ id: session.id, owner, signal }); return rawTimeline(db, session); },
    async stills(kind, session, params, owner) {
      calls.stills.push({ kind, id: session.id, params, owner });
      if (kind === 'frames') {
        return { renderer: 'page-layout', fallback: 'not for callers', frames: params.t.map((t, i) => ({ t, lane: params.lane ?? 1, site: 'mail.google.com', coverage: i === 1 ? 'omitted' : 'page', width: params.width, height: Math.round(params.width * 9 / 16), mime: 'image/jpeg', bytes: 3, data: 'QUJD' })) };
      }
      return { renderer: 'text-rows', sheet: { width: 1280, height: 720, mime: 'image/jpeg', bytes: 3, data: 'REVG' }, tiles: params.tiles.map((x, i) => ({ n: i + 1, ...x, coverage: 'page' })) };
    },
    async saveImage(recording, name, image) {
      calls.saved.push({ recording, name, bytes: image.bytes });
      return media.bridge ? { path: '/home/me/Offview exports/media/' + recording + '/' + name, sha256: 'ab'.repeat(32) } : null;
    },
    async render(spec) {
      calls.renders.push(spec);
      const job = { jobId: crypto.randomUUID(), id: spec.session.id, edit: spec.edit, owner: spec.owner, status: 'queued', endedAt: null, finished: Promise.resolve() };
      jobs.set(job.jobId, job);
      return job;
    },
    view: (job) => ({ jobId: job.jobId, status: job.status, id: job.id, edit: job.edit, ...(job.status === 'queued' ? { position: 1 } : {}) }),
    job: (id) => jobs.get(id) || null,
    cancel(job) { calls.cancels.push(job.jobId); job.status = 'cancelled'; job.endedAt = 1; },
    bridgeConnected: () => media.bridge,
  };
  const rows = new Map();
  const shared = new Set();
  const edits = {
    rows, shared: async (id) => shared.has(id), sharedIds: shared,
    async list(id) { return (rows.get(id) || []).slice().reverse(); },
    async get(id, version) { return (rows.get(id) || []).find((r) => r.version === version) || null; },
    async save(id, row) {
      const list = rows.get(id) || [];
      if (list.length >= MEDIA_LIMITS.editVersions) return null;
      const saved = { ...row, version: (list.at(-1)?.version || 0) + 1 };
      rows.set(id, [...list, saved]);
      return saved;
    },
    async remove(id, version) { rows.set(id, (rows.get(id) || []).filter((r) => r.version !== version)); },
  };
  const state = { consent: { ...consent } };
  Object.assign(deps, { media, edits, mediaConsent: async () => state.consent });
  // the recorder's stop as the worker does it: the recording gets its end
  deps.stop = async ({ sessionId }) => { db.stops.push(sessionId); db.sessions.get(sessionId).endedAt = 61000; return { recording: false, sessionId }; };
  addRecording(h, 'mine', { startedBy: BY_A });
  addRecording(h, 'theirs', { startedBy: BY_B });
  addRecording(h, 'live', { startedBy: BY_A, startedAt: 1000, endedAt: null });
  const r = createRouter(deps);
  const call = (cmd, args, extra = asA, via = 'native') => r.handle(req(cmd, args, extra), { via });
  return { ...h, r, call, media, edits, calls, jobs, state };
}
const code = (res) => (res.ok ? 'ok' : res.error.code);
const GOOD_EDIT = { offviewEdit: 1, segments: [{ from: 0, to: 20000, lane: 1 }, { scene: 2 }] };

test('a 32:14.013 personal page replay becomes consecutive full-speed parts, not an over-limit job', async () => {
  const { media, r, db, call } = setup();
  const s = db.sessions.get('mine');
  s.endedAt = s.startedAt + 1934013;
  const batch = { results: [], since: 0 };
  const clips = [];
  const render = media.render;
  media.render = async spec => {
    assert.equal(spec.ownerRender, true);
    assert.equal(spec.download, undefined);
    assert.equal(spec.compiled.chat.length, 0);
    clips.push(...spec.compiled.items);
    return { ...await render(spec), status: 'done' };
  };
  await r.person.ownerRender(s, batch);
  assert.deepEqual(batch.results.map(x => x.range), [{ from: 0, to: 1800000 }, { from: 1800000, to: 1934013 }]);
  assert.equal(clips[0].from, 0);
  assert.equal(clips.at(-1).to, 1934013);
  assert.ok(clips.every(x => x.speed === 1));
  for (const { jobId } of batch.results) assert.equal((await call('media.job', { ...A, jobId })).error.code, 'not_found');
});

test('ownership: a keyed caller reaches its own recording by id and as latest', async () => {
  const { call, calls } = setup();
  for (const id of ['mine', undefined, 'latest']) {
    const res = await call('media.timeline', { ...A, ...(id ? { id } : {}) });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(res.result.id, id === 'mine' ? 'mine' : 'live', 'latest prefers the live recording');
  }
  assert.equal((await call('media.frame', { ...A, id: 'mine', t: [1000] })).ok, true);
  assert.equal((await call('media.sheet', { ...A, id: 'mine', tiles: 4 })).ok, true);
  assert.deepEqual(calls.timeline[0].owner, { agent: 'claude-code', callerKey: 'task-a' });
});

test('ownership: another sessionKey gets not_found for timeline, frame, sheet, edit.save, edit.list and render', async () => {
  const { call, calls } = setup();
  const theirs = { ...A, id: 'theirs' };
  assert.equal(code(await call('media.timeline', theirs)), 'not_found');
  assert.equal(code(await call('media.frame', { ...theirs, t: [1000] })), 'not_found');
  assert.equal(code(await call('media.sheet', theirs)), 'not_found');
  assert.equal(code(await call('edit.save', { ...theirs, edit: GOOD_EDIT })), 'not_found');
  assert.equal(code(await call('edit.list', theirs)), 'not_found');
  assert.equal(code(await call('edit.get', { ...theirs, version: 1 })), 'not_found');
  assert.equal(code(await call('media.render', theirs)), 'not_found');
  assert.equal(code(await call('media.timeline', { sessionKey: 'task-c' }, { agent: 'claude-code' })), 'not_found', 'a caller with no recording has no latest');
  assert.equal(calls.timeline.length, 0, 'nothing of their recording was read');
  assert.equal(calls.stills.length, 0);
  assert.equal(calls.renders.length, 0);
});

test('ownership: a shared recording can be read, pictured and edited by another caller, but never deleted', async () => {
  const { call, edits, db } = setup();
  edits.sharedIds.add('theirs');
  const theirs = { ...A, id: 'theirs' };
  assert.equal(code(await call('media.timeline', theirs)), 'ok');
  assert.equal(code(await call('media.frame', { ...theirs, t: [1000] })), 'ok');
  assert.equal(code(await call('media.sheet', theirs)), 'ok');
  const saved = await call('edit.save', { ...theirs, edit: GOOD_EDIT });
  assert.equal(code(saved), 'ok');
  assert.equal(saved.result.version, 1);
  assert.equal(code(await call('edit.list', theirs)), 'ok');
  assert.equal(code(await call('media.render', theirs)), 'ok');
  assert.equal(code(await call('media.timeline', { ...A })), 'ok', 'latest still means the caller\'s own');
  assert.notEqual((await call('media.timeline', { ...A })).result.id, 'theirs');
  assert.equal(code(await call('recording.delete', theirs)), 'not_found');
  assert.equal(code(await call('recording.delete', { ...theirs, force: true })), 'not_found');
  assert.deepEqual(db.deleted, []);
  assert.ok(db.sessions.has('theirs'));
});

test('consent: frames off forbids frame and sheet but not timeline; edit off forbids save and delete; export off forbids render', async () => {
  const { call, state, db, edits } = setup();
  state.consent = { allowFrames: false, allowEdit: true };
  for (const [cmd, args] of [['media.frame', { t: [1000] }], ['media.sheet', {}]]) {
    const res = await call(cmd, { ...A, id: 'mine', ...args });
    assert.equal(code(res), 'forbidden', cmd);
    assert.match(res.error.message, /Agents can view frames/);
  }
  assert.equal(code(await call('media.timeline', { ...A, id: 'mine' })), 'ok');
  assert.equal(code(await call('edit.save', { ...A, id: 'mine', edit: GOOD_EDIT })), 'ok');

  state.consent = { allowFrames: true, allowEdit: false };
  const save = await call('edit.save', { ...A, id: 'mine', edit: GOOD_EDIT });
  assert.equal(code(save), 'forbidden');
  assert.match(save.error.message, /Agents can edit/);
  const del = await call('edit.delete', { ...A, id: 'mine', version: 1 });
  assert.equal(code(del), 'forbidden');
  assert.match(del.error.message, /Agents can edit/);
  assert.equal(edits.rows.get('mine').length, 1, 'nothing was saved or deleted');
  assert.equal(code(await call('edit.list', { ...A, id: 'mine' })), 'ok', 'reading edits needs no edit switch');
  assert.equal(code(await call('media.frame', { ...A, id: 'mine', t: [1000] })), 'ok');

  state.consent = {};
  assert.equal(code(await call('media.frame', { ...A, id: 'mine', t: [1000] })), 'forbidden', 'a missing switch counts as off');

  state.consent = { allowFrames: true, allowEdit: true };
  db.agent = { enabled: true, allowExport: false };
  const render = await call('media.render', { ...A, id: 'mine' });
  assert.equal(code(render), 'forbidden');
  assert.match(render.error.message, /Agents can export/);
  db.agent = { enabled: false };
  assert.equal(code(await call('media.timeline', { ...A, id: 'mine' })), 'disabled');
});

test('a running recording: timeline works from the runner; frame, sheet, edit.save and render answer conflict', async () => {
  const { call, calls } = setup();
  const live = { ...A, id: 'live' };
  const tl = await call('media.timeline', live);
  assert.equal(tl.ok, true);
  assert.equal(tl.result.recording, true);
  assert.equal(calls.timeline.at(-1).id, 'live');
  assert.ok(tl.result.lanes.length >= 1);
  for (const [cmd, args] of [['media.frame', { t: [1000] }], ['media.sheet', {}], ['edit.save', { edit: GOOD_EDIT }], ['media.render', {}]]) {
    const res = await call(cmd, { ...live, ...args });
    assert.equal(code(res), 'conflict', cmd);
    assert.match(res.error.message, /still running/);
  }
  assert.equal(calls.stills.length, 0);
  assert.equal(calls.renders.length, 0);
});

test('media.timeline: the public shape, step paging and redaction', async () => {
  const { call } = setup();
  const res = await call('media.timeline', { ...A, id: 'mine', limit: 1, offset: 1 });
  const out = res.result;
  assert.equal(out.recording, false);
  assert.equal(out.redacted, true);
  assert.equal(out.durationMs, 60000);
  assert.deepEqual(out.lanes.map((l) => [l.lane, l.site]), [[1, 'mail.google.com'], [2, 'app.gohighlevel.com']]);
  assert.equal(out.steps.length, 1);
  assert.equal(out.stepsTotal, 3);
  assert.equal(out.stepsTruncated, true);
  assert.equal((await call('media.timeline', { ...A, id: 'mine', steps: false })).result.steps, undefined);
  const json = JSON.stringify((await call('media.timeline', { ...A, id: 'mine' })).result);
  for (const bad of ['sara.ahmed', 'northwind', '1234567', 'tabId', 'https://', 'task-a', 'callerKey']) assert.ok(!json.toLowerCase().includes(bad.toLowerCase()), bad);
});

test('media.timeline: health problems are named by their code, whether stored as text or as a record', async () => {
  const { call, db } = setup();
  db.sessions.get('mine').health = { state: 'degraded', problems: ['tab_blank', { code: 'tab_closed_uncaptured', tabId: 77, message: 'A tab closed before recording could start.' }, {}] };
  const out = (await call('media.timeline', { ...A, id: 'mine', steps: false })).result;
  assert.deepEqual(out.health, { state: 'degraded', problems: ['tab_blank', 'tab_closed_uncaptured', 'problem'] });
});

test('media.frame: a time past the end or an unknown lane is bad_request', async () => {
  const { call, calls } = setup();
  const late = await call('media.frame', { ...A, id: 'mine', t: [1000, 60001] });
  assert.equal(code(late), 'bad_request');
  assert.match(late.error.message, /Time 60001 is after the end of the recording \(60000 ms\)/);
  const lane = await call('media.frame', { ...A, id: 'mine', t: [1000], lane: 3 });
  assert.equal(code(lane), 'bad_request');
  assert.match(lane.error.message, /No lane 3/);
  assert.equal(code(await call('media.frame', { ...A, id: 'mine', t: [60000], lane: 2 })), 'ok', 'the last millisecond and a real lane are fine');
  assert.equal(calls.stills.length, 1);
  assert.equal(code(await call('media.frame', { ...A, id: 'mine', t: [0, 1, 2, 3, 4] })), 'bad_request');
});

test('media.frame over the native bridge returns file paths and hashes, never the image data or caller keys', async () => {
  const { call, calls, log } = setup();
  log.length = 0;
  const res = await call('media.frame', { ...A, id: 'mine', t: [1000, 2000], width: 641 });
  assert.equal(res.ok, true);
  assert.deepEqual(calls.stills[0].params, { t: [1000, 2000], width: 642, zoom: [], blur: [] });
  assert.deepEqual(calls.stills[0].owner, { agent: 'claude-code', callerKey: 'task-a' });
  assert.equal(res.result.renderer, 'page-layout', 'the result names the frame source');
  assert.ok(!('fallback' in res.result), 'why the page layout could not run stays in the local log');
  assert.deepEqual(calls.saved.map((s) => s.name), ['frames/t000001000-l1-w642.jpg', 'frames/t000002000-l1-w642.jpg']);
  for (const f of res.result.frames) {
    assert.match(f.path, /\/media\/mine\/frames\/t\d{9}-l1-w642\.jpg$/);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.ok(!('data' in f));
  }
  const json = JSON.stringify(res);
  for (const bad of ['callerKey', 'sessionKey', 'task-a', 'QUJD']) assert.ok(!json.includes(bad), bad);
  const viewed = log.filter((e) => e.type === 'agent.media.viewed');
  assert.deepEqual(viewed, [{ type: 'agent.media.viewed', kind: 'frame', pictures: 2, omitted: 1, agent: 'claude-code', via: 'native' }]);
  assert.ok(!JSON.stringify(log).includes('QUJD'), 'no picture content in the log');
  assert.ok(!JSON.stringify(log).includes('mail.google'), 'no recording content in the log');
});

test('media.frame without a file channel, or from another transport, carries the image data', async () => {
  const { call, media, log } = setup({ bridge: false });
  const page = await call('media.frame', { ...A, id: 'mine', t: [1000] }, asA, 'page');
  assert.equal(page.ok, true);
  assert.equal(page.result.frames[0].data, 'QUJD');
  assert.equal(page.result.frames[0].path, undefined);
  const native = await call('media.frame', { ...A, id: 'mine', t: [1000] });
  assert.equal(native.result.frames[0].data, 'QUJD', 'without the bridge even native gets the data');
  media.bridge = true;
  const both = await call('media.frame', { ...A, id: 'mine', t: [1000] }, asA, 'page');
  assert.equal(both.result.frames[0].data, 'QUJD');
  assert.ok(both.result.frames[0].path, 'the agent page gets the file and the data');
  for (const res of [page, native, both]) assert.ok(!JSON.stringify(res).includes('task-a'));
  assert.deepEqual(log.filter((e) => e.type === 'agent.media.viewed').map((e) => e.via), ['page', 'native', 'page']);
});

test('media.sheet: tiles come from the timeline, bad scenes are bad_request, and the view is logged', async () => {
  const { call, calls, log } = setup();
  const res = await call('media.sheet', { ...A, id: 'mine', tiles: 6, lane: 1 });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.equal(res.result.fromMs, 0);
  assert.equal(res.result.toMs, 60000);
  assert.ok(res.result.tiles.length >= 1 && res.result.tiles.length <= 6);
  for (const t of res.result.tiles) assert.equal(t.lane, 1);
  assert.match(res.result.sheet.path, /\/sheets\/s-000000000-000060000-\d+-l1\.jpg$/);
  assert.ok(!('data' in res.result.sheet));
  assert.equal(calls.stills[0].kind, 'sheet');
  assert.equal(res.result.renderer, 'text-rows');
  const bad = await call('media.sheet', { ...A, id: 'mine', scene: 99 });
  assert.equal(code(bad), 'bad_request');
  assert.match(bad.error.message, /No scene 99/);
  assert.equal(code(await call('media.sheet', { ...A, id: 'mine', from: 70000 })), 'bad_request');
  assert.deepEqual(log.filter((e) => e.type === 'agent.media.viewed').map((e) => [e.kind, e.pictures]), [['sheet', res.result.tiles.length]]);
});

test('edit.save: an invalid edit is bad_request naming the first errors; dryRun saves nothing', async () => {
  const { call, edits } = setup();
  const bad = await call('edit.save', { ...A, id: 'mine', edit: { offviewEdit: 1, segments: 'x', fps: 24, zoom: [{}] } });
  assert.equal(code(bad), 'bad_request');
  assert.match(bad.error.message, /^The edit list is not valid: segments must be an array; zoom\[0\]\.from is required; zoom\[0\]\.to is required; zoom\[0\]\.rect is required; fps must be 15 or 30$/);
  assert.match((await call('edit.save', { ...A, id: 'mine', edit: { offviewEdit: 2 } })).error.message, /offviewEdit must be 1/);
  const misfit = await call('edit.save', { ...A, id: 'mine', edit: { offviewEdit: 1, segments: [{ scene: 42 }] } });
  assert.equal(code(misfit), 'bad_request');
  assert.match(misfit.error.message, /does not fit this recording/);
  const dry = await call('edit.save', { ...A, id: 'mine', edit: GOOD_EDIT, dryRun: true, label: 'Try' });
  assert.equal(dry.ok, true);
  assert.equal(dry.result.saved, false);
  assert.equal(dry.result.version, undefined);
  assert.ok(dry.result.output.durationMs > 0);
  assert.ok(Array.isArray(dry.result.output.clips) && dry.result.output.clips.length >= 2);
  assert.equal(edits.rows.get('mine'), undefined);
});

test('edit.save: versions count up, agent text is redacted, and the 51st version is a conflict', async () => {
  const { call, edits } = setup();
  const edit = { ...GOOD_EDIT, title: { text: 'Mail for sara.ahmed@northwind.io', subtitle: 'call +92 300 1234567' }, segments: [...GOOD_EDIT.segments, { card: { title: 'Then jane@corp.com', text: 'Sara at Northwind' } }], captions: { items: [{ at: 1500, ms: 2500, text: 'Reply to sara.ahmed@northwind.io' }] } };
  const one = await call('edit.save', { ...A, id: 'mine', edit, label: 'Cut for sara.ahmed@northwind.io' });
  assert.equal(one.ok, true, JSON.stringify(one.error));
  assert.equal(one.result.saved, true);
  assert.equal(one.result.version, 1);
  const two = await call('edit.save', { ...A, id: 'mine', edit: GOOD_EDIT });
  assert.equal(two.result.version, 2);
  const row = edits.rows.get('mine')[0];
  assert.equal(row.edit.captions.items[0].text, 'Reply to [email]');
  assert.ok(!row.edit.title.text.includes('sara.ahmed'));
  assert.match(row.edit.title.text, /\[email\]/);
  assert.ok(!row.edit.title.subtitle.includes('1234567'));
  const card = row.edit.segments.find((s) => s.card).card;
  assert.ok(!card.title.includes('jane@corp.com'));
  assert.ok(!/northwind/i.test(card.text), 'the person\'s blur terms apply too');
  assert.ok(!row.label.includes('sara.ahmed'));
  assert.equal(one.result.label, row.label);
  assert.equal(row.by.agent, 'claude-code');
  assert.equal(row.by.via, 'native');
  assert.ok(!JSON.stringify(one.result).includes('sara.ahmed'));

  const list = await call('edit.list', { ...A, id: 'mine' });
  assert.deepEqual(list.result.edits.map((e) => [e.version, e.by]), [[2, 'claude-code'], [1, 'claude-code']]);
  assert.ok(!JSON.stringify(list.result).includes('task-a'), 'the list names the agent, never its key');

  for (let i = 3; i <= MEDIA_LIMITS.editVersions; i++) edits.rows.get('mine').push({ ...edits.rows.get('mine')[1], version: i });
  const full = await call('edit.save', { ...A, id: 'mine', edit: GOOD_EDIT });
  assert.equal(code(full), 'conflict');
  assert.match(full.error.message, /already has 50 edit versions/);
  assert.equal(edits.rows.get('mine').length, 50);
});

test('edit.get returns the edit and its output; edit.delete only by the task that saved it, never a person\'s version', async () => {
  const { call, edits } = setup();
  await call('edit.save', { ...A, id: 'mine', edit: GOOD_EDIT, label: 'Short' });
  const got = await call('edit.get', { ...A, id: 'mine', version: 1 });
  assert.equal(got.ok, true);
  assert.deepEqual(got.result.edit, GOOD_EDIT);
  assert.equal(got.result.version, 1);
  assert.equal(got.result.label, 'Short');
  assert.equal(got.result.by, 'claude-code');
  assert.ok(got.result.output.durationMs > 0);
  assert.ok(got.result.output.clips.length >= 2);
  assert.equal(code(await call('edit.get', { ...A, id: 'mine', version: 9 })), 'not_found');

  edits.sharedIds.add('mine');
  const other = await call('edit.delete', { ...B, id: 'mine', version: 1 }, asB);
  assert.equal(code(other), 'forbidden');
  assert.match(other.error.message, /Only the task that saved this version/);
  assert.equal(code(await call('edit.delete', { sessionKey: 'task-c', id: 'mine', version: 1 }, asA)), 'forbidden', 'the same agent name with another key is another task');
  assert.equal(edits.rows.get('mine').length, 1);

  const del = await call('edit.delete', { ...A, id: 'mine', version: 1 });
  assert.deepEqual(del.result, { id: 'mine', version: 1, deleted: true });
  assert.deepEqual(edits.rows.get('mine'), []);
  assert.equal(code(await call('edit.delete', { ...A, id: 'mine', version: 1 })), 'not_found');

  edits.rows.set('mine', [{ version: 7, edit: GOOD_EDIT, by: { person: true }, at: 1, summary: {} }]);
  const person = await call('edit.delete', { ...A, id: 'mine', version: 7 });
  assert.equal(code(person), 'forbidden');
  assert.equal(edits.rows.get('mine').length, 1);
  assert.equal((await call('edit.list', { ...A, id: 'mine' })).result.edits[0].by, 'person');
});

test('a recording the person made by hand: timeline by id, but pictures and edits only once shared; only the saving task may delete', async () => {
  const { call, edits } = setup();
  assert.equal(code(await call('media.timeline', { ...A, id: 's1000' })), 'ok');
  for (const [cmd, args] of [['media.frame', { t: [0] }], ['media.sheet', {}], ['edit.save', { edit: { offviewEdit: 1 } }], ['media.render', {}]]) {
    const res = await call(cmd, { ...A, id: 's1000', ...args });
    assert.equal(code(res), 'forbidden', cmd);
    assert.match(res.error.hint, /Share with agents/);
  }
  edits.sharedIds.add('s1000');
  const saved = await call('edit.save', { ...A, id: 's1000', edit: { offviewEdit: 1 } });
  assert.equal(saved.ok, true, JSON.stringify(saved.error));
  assert.equal(code(await call('edit.delete', { ...B, id: 's1000', version: 1 }, asB)), 'forbidden');
  assert.equal(code(await call('edit.delete', { ...A, id: 's1000', version: 1 })), 'ok');
  assert.deepEqual(edits.rows.get('s1000'), []);
});

test('media.render: no bridge is unavailable; with a bridge it queues compiled items and returns the job view', async () => {
  const { call, media, calls } = setup({ bridge: false });
  const none = await call('media.render', { ...A, id: 'mine' });
  assert.equal(code(none), 'unavailable');
  assert.match(none.error.message, /bridge/);
  assert.equal(calls.renders.length, 0);

  media.bridge = true;
  const plain = await call('media.render', { ...A, id: 'mine' });
  assert.equal(plain.ok, true, JSON.stringify(plain.error));
  const spec = calls.renders[0];
  assert.equal(spec.session.id, 'mine');
  assert.equal(spec.edit, null);
  assert.deepEqual(spec.owner, { agent: 'claude-code', callerKey: 'task-a' });
  assert.ok(spec.compiled.items.length >= 1 && spec.compiled.items.every((i) => i.kind === 'clip'));
  assert.equal(spec.compiled.fps, 15);
  assert.deepEqual(plain.result, { jobId: spec.jobId ?? plain.result.jobId, status: 'queued', id: 'mine', edit: null, position: 1 });
  assert.match(plain.result.jobId, /^[0-9a-f-]{36}$/);
  const side = spec.sidecar({ omitted: [] });
  assert.equal(side.recording, 'mine');
  assert.deepEqual(side.omitted, []);
  assert.equal(typeof await spec.sop(), 'string');

  await call('edit.save', { ...A, id: 'mine', edit: { ...GOOD_EDIT, segments: [{ card: { title: 'Intro' } }, ...GOOD_EDIT.segments] } });
  const edited = await call('media.render', { ...A, id: 'mine', edit: 1, fps: 30, sop: false });
  assert.equal(edited.ok, true, JSON.stringify(edited.error));
  const spec2 = calls.renders[1];
  assert.equal(spec2.edit, 1);
  assert.equal(spec2.compiled.fps, 30);
  assert.deepEqual(spec2.compiled.items.map((i) => i.kind).slice(0, 2), ['card', 'clip']);
  assert.equal(await spec2.sop(), null);
  assert.equal(edited.result.edit, 1);
  assert.equal(code(await call('media.render', { ...A, id: 'mine', edit: 5 })), 'not_found');
});

test('media.render hands the runner the stop count it read before its first check', async () => {
  const { call, media, calls } = setup();
  let n = 4;
  media.stops = () => n++;
  assert.equal((await call('media.render', { ...A, id: 'mine' })).ok, true);
  assert.equal(calls.renders[0].since, 4, 'read once, before the export check and the timeline');
  assert.equal(n, 5);
});

test('media.job and media.cancel answer not_found for another caller\'s job and for ids that are not job ids', async () => {
  const { call, calls } = setup();
  const started = await call('media.render', { ...A, id: 'mine' });
  const jobId = started.result.jobId;
  assert.equal(code(await call('media.job', { ...B, jobId }, asB)), 'not_found');
  assert.equal(code(await call('media.cancel', { ...B, jobId }, asB)), 'not_found');
  assert.equal(code(await call('media.job', { jobId }, asA)), 'not_found', 'the same agent name without the key is another caller');
  assert.deepEqual(calls.cancels, []);
  assert.equal(code(await call('media.job', { ...A, jobId: crypto.randomUUID() })), 'not_found');
  assert.equal(code(await call('media.job', { ...A, jobId: 'x'.repeat(36) })), 'bad_request');

  const mine = await call('media.job', { ...A, jobId });
  assert.deepEqual(mine.result, started.result);
  const cancelled = await call('media.cancel', { ...A, jobId });
  assert.equal(cancelled.result.status, 'cancelled');
  assert.deepEqual(calls.cancels, [jobId]);
  assert.equal((await call('media.cancel', { ...A, jobId })).result.status, 'cancelled', 'cancelling an ended job only reports it');
  assert.deepEqual(calls.cancels, [jobId]);
});

test('edit.schema needs no recording and lists the version limit', async () => {
  const { call } = setup();
  const res = await call('edit.schema', {});
  assert.equal(res.ok, true);
  assert.equal(res.result.limits.versionsPerRecording, 50);
  assert.equal(res.result.example.offviewEdit, 1);
});

test('without a media runner the picture commands are unavailable', async () => {
  const h = setup();
  delete h.deps.media;
  assert.equal(code(await createRouter(h.deps).handle(req('media.timeline', { ...A, id: 'mine' }, asA), { via: 'native' })), 'unavailable');
});

// ---------- the director: storyboard, direct, direction.schema ----------
test('storyboard: beats, the proposed cut with reasons, redacted; pictures only on request and with the switch', async () => {
  const { call, calls, state } = setup();
  const res = await call('media.storyboard', { ...A, id: 'mine' });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const b = res.result;
  assert.deepEqual([b.id, b.recording, b.redacted, b.truncated], ['mine', false, true, false]);
  assert.deepEqual(b.lanes.map((l) => [l.lane, l.role]), [[1, 'work'], [2, 'work']]);
  assert.deepEqual(b.beats.map((x) => [x.id, x.lane, x.steps]), [['b1', 1, 2], ['b2', 2, 1]]);
  assert.deepEqual(b.cut.sequence, ['b1', 'b2']);
  assert.deepEqual(b.cut.why.map((w) => [w.at, w.code]), [['b1', 'open'], ['b2', 'handoff']]);
  assert.ok(!JSON.stringify(b).includes('gohighlevel.com/contacts'), 'no address');
  assert.equal(calls.stills.length, 0, 'no picture is drawn unless asked');

  const pics = await call('media.storyboard', { ...A, id: 'mine', sheets: 2 });
  assert.equal(pics.ok, true, JSON.stringify(pics.error));
  assert.equal(pics.result.sheets.length, 1, 'two beats fit one sheet');
  assert.deepEqual(pics.result.sheets[0].tiles.map((t) => [t.n, t.lane, t.beat]), [[1, 1, 'b1'], [2, 2, 'b2']]);
  assert.match(pics.result.sheets[0].path, /media\/mine\/sheets\/story-/);
  assert.deepEqual(calls.stills[0].params.tiles.map((t) => t.lane), [1, 2]);
  state.consent.allowFrames = false;
  assert.equal(code(await call('media.storyboard', { ...A, id: 'mine', sheets: 1 })), 'forbidden');
  assert.equal(code(await call('media.storyboard', { ...A, id: 'mine' })), 'ok', 'the text needs no picture switch');
  assert.equal(code(await call('media.storyboard', { ...B, id: 'mine' }, asB)), 'not_found', 'another task\'s recording');
  assert.equal(code(await call('media.storyboard', { ...A, id: 'live' })), 'ok', 'a running recording has a storyboard of what is recorded so far');
});

test('direct without a direction: the director\'s cut is saved as a version with its reasons and rendered', async () => {
  const { call, calls, edits, state } = setup();
  state.consent.allowEdit = false;
  const res = await call('media.direct', { ...A, id: 'mine' });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const r = res.result;
  assert.deepEqual([r.saved, r.version, r.label, r.status, r.edit], [true, 1, 'Walkthrough', 'queued', 1], 'the default cut needs only "Agents can export"');
  assert.deepEqual(r.why.map((w) => [w.n, w.beat, w.code]), [[1, 'b1', 'open'], [2, 'b2', 'handoff']]);
  assert.deepEqual(r.dropped, []);
  assert.equal(r.output.clips.length, 2);
  const row = edits.rows.get('mine')[0];
  assert.deepEqual(row.by, { agent: 'claude-code', via: 'native', key: 'task-a', director: true });
  assert.equal(row.edit.camera, 'auto');
  assert.deepEqual(row.why, r.why);
  assert.equal(calls.renders.length, 1);
  const spec = calls.renders[0];
  assert.equal(spec.edit, 1);
  assert.equal(spec.compiled.camera, 'auto');
  assert.deepEqual(spec.sidecar({}).director, { why: r.why, dropped: [] }, 'the sidecar carries the reasons');

  const again = await call('media.direct', { ...A, id: 'mine' });
  assert.equal(again.result.version, 1, 'the same cut asked for again is the version already saved');
  assert.equal(edits.rows.get('mine').length, 1);
  const full = await call('media.direct', { ...A, id: 'mine', cut: 'full', zoom: false, render: false });
  assert.deepEqual([full.result.version, full.result.saved, full.result.jobId], [2, true, undefined]);
  assert.equal(edits.rows.get('mine')[1].edit.camera, undefined);
  const list = await call('edit.list', { ...A, id: 'mine' });
  assert.deepEqual(list.result.edits.map((e) => [e.version, e.by, e.directed]), [[2, 'director', true], [1, 'director', true]]);
});

test('only the default walkthrough asks for a wide finish, without changing the saved edit', async () => {
  const { call, calls, edits } = setup();
  for (const options of [{}, { zoom: true }, { direction: { offviewDirection: 1, camera: 'auto' } }]) {
    const { result } = await call('media.direct', { ...A, id: 'mine', ...options });
    assert.equal(result.version, 1);
  }
  await call('media.render', { ...A, id: 'mine', edit: 1 });
  assert.deepEqual(calls.renders.map(s => !!s.finishWide), [true, false, false, false]);
  assert.equal(edits.rows.get('mine')[0].edit.finishWide, undefined);
});

test('direct: a recording with a conversation gets the panel, with the text the caller may read; a direction turns it off', async () => {
  const { call, calls, edits, db } = setup();
  const start = db.sessions.get('mine').startedAt;
  const chat = (at, role, intent, text) => db.steps.get('mine').push({ sessionId: 'mine', tabId: 0, ts: start + at, kind: 'chat', role, ...(intent ? { intent } : {}), text, verb: role === 'person' ? 'Person' : 'Agent', label: '', url: '', title: '', src: 'post', mid: 'm' + at });
  chat(200, 'person', 'instruction', 'Add the contact sara.ahmed@northwind.io and tell me when it is done. I will be away, so keep working.');
  chat(900, 'agent', 'plan', 'Open the contacts, add her, confirm.');
  const res = await call('media.direct', { ...A, id: 'mine' });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const r = res.result;
  assert.equal(edits.rows.get('mine')[0].edit.conversation, 'panel');
  assert.match(r.description, /conversation panel/);
  assert.ok(r.why.every((w) => !/cannot be drawn/.test(w.text)), JSON.stringify(r.why));
  const said = calls.renders[0].compiled.chat;
  assert.deepEqual(said.map((m) => [m.role, m.intent]), [['person', 'instruction'], ['agent', 'plan']]);
  assert.match(said[0].text, /^Add the contact \[email\] and tell me when it is done\./);
  assert.doesNotMatch(JSON.stringify(calls.renders[0].compiled), /sara\.ahmed|northwind/i, 'the panel gets the redacted words, never the stored ones');
  assert.deepEqual(calls.renders[0].compiled.captions, [], 'the plan is in the panel, not a caption over the page');
  const card = r.output.cards.find((c) => c.title === 'The request');
  assert.match(card.text, /keep working\.$/);

  const off = await call('media.direct', { ...A, id: 'mine', direction: { offviewDirection: 1, conversation: 'off' } });
  assert.equal(off.ok, true, JSON.stringify(off.error));
  assert.deepEqual(calls.renders[1].compiled.chat, []);
  assert.equal(edits.rows.get('mine').at(-1).edit.conversation, undefined);
  assert.deepEqual(calls.renders[1].compiled.captions.map((c) => c.text), ['Open the contacts, add her, confirm.']);
});

test('direct with a direction: needs "Agents can edit", keeps the rules, redacts what the agent writes', async () => {
  const { call, calls, edits, state } = setup();
  const direction = { offviewDirection: 1, title: 'Add jane@corp.com as a contact', sequence: ['b2', { card: { title: 'Then the mail', text: 'to jane@corp.com' } }, { beat: 'b1', caption: 'Send to jane@corp.com' }] };
  const dry = await call('media.direct', { ...A, id: 'mine', direction, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry.error));
  assert.deepEqual([dry.result.saved, dry.result.why.length], [false, 3]);
  assert.equal(edits.rows.get('mine'), undefined);
  assert.equal(calls.renders.length, 0);

  const res = await call('media.direct', { ...A, id: 'mine', direction, label: 'Contact first' });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const row = edits.rows.get('mine')[0];
  assert.deepEqual(row.by, { agent: 'claude-code', via: 'native', key: 'task-a' });
  assert.equal(row.label, 'Contact first');
  assert.ok(!JSON.stringify(row.edit).includes('jane@corp.com'), 'titles, cards and captions pass the redaction of notes');
  assert.deepEqual(row.edit.segments.map((s) => (s.card ? 'card' : s.lane)), [2, 'card', 1]);
  assert.ok(res.result.why.every((w) => w.by === 'agent'));

  const bad = await call('media.direct', { ...A, id: 'mine', direction: { offviewDirection: 1, sequence: ['b1', 'b9'] } });
  assert.equal(code(bad), 'bad_request');
  assert.match(bad.error.message, /The direction does not fit this recording: sequence\[1\] names beat b9, which the storyboard does not have/);
  assert.match(bad.error.hint, /storyboard/);
  state.consent.allowEdit = false;
  assert.equal(code(await call('media.direct', { ...A, id: 'mine', direction })), 'forbidden');
  assert.equal(code(await call('media.direct', { ...A, id: 'mine', direction, dryRun: true })), 'ok', 'a dry run saves nothing, so it needs no edit switch');
});

test('direct: exports off, a running recording, another task, and no bridge', async () => {
  const { call, db, edits, media, calls } = setup();
  assert.equal(code(await call('media.direct', { ...A, id: 'live' })), 'conflict');
  assert.equal(code(await call('media.direct', { ...B, id: 'mine' }, asB)), 'not_found');
  media.bridge = false;
  const res = await call('media.direct', { ...A, id: 'mine' });
  assert.equal(code(res), 'ok', 'no bridge is not a refusal: ' + JSON.stringify(res.error));
  assert.equal(calls.renders.at(-1).download, 'offview-mine-edit-1.mp4', 'the render is told the name the browser downloads under');
  assert.equal(edits.rows.get('mine').length, 1);
  db.agent.allowExport = false;
  assert.equal(code(await call('media.direct', { ...A, id: 'mine' })), 'forbidden');
  assert.equal(code(await call('media.direct', { ...A, id: 'mine', render: false })), 'ok', 'saving the cut without rendering is not an export');
});

test('direction.schema returns the schema, an example, limits and the rules', async () => {
  const { call } = setup();
  const res = await call('direction.schema', {});
  assert.equal(res.ok, true);
  assert.equal(res.result.schema.properties.offviewDirection.const, 1);
  assert.equal(res.result.example.offviewDirection, 1);
  assert.equal(res.result.limits.maxBytes, 32768);
  assert.ok(res.result.notes.length >= 3);
});

test('direct: the guide follows the cut; a tab the direction drops is not in it', async () => {
  const { call, calls, deps } = setup();
  const seen = [], tabs = [];
  const build = deps.buildSop;
  deps.buildSop = async (dump, o) => { seen.push(dump.steps.map((x) => [x.tabId, x.kind])); tabs.push(dump.tabs.map((t) => t.tabId)); return build(dump, o); };
  const whole = await call('media.direct', { ...A, id: 'mine' });
  assert.equal(whole.ok, true, JSON.stringify(whole.error));
  assert.deepEqual(whole.result.output.clips.map((c) => c.lane), [1, 2]);
  const guide = await calls.renders.at(-1).sop();
  assert.equal(typeof guide, 'string');
  assert.ok(seen[0].some(([tab]) => tab === 11) && seen[0].some(([tab]) => tab === 12), 'both tabs of the cut are in the guide: ' + JSON.stringify(seen[0]));
  const one = await call('media.direct', { ...A, id: 'mine', direction: { offviewDirection: 1, drop: [2] } });
  assert.equal(one.ok, true, JSON.stringify(one.error));
  assert.deepEqual(one.result.output.clips.map((c) => c.lane), [1]);
  await calls.renders.at(-1).sop();
  assert.ok(seen[1].length > 0 && seen[1].length < seen[0].length);
  assert.ok(seen[1].every(([tab, kind]) => tab === 11 || ['note', 'marker', 'chat'].includes(kind)), 'no step of the dropped tab: ' + JSON.stringify(seen[1]));
  assert.deepEqual([tabs[0], tabs[1]], [[11, 12], [11]], 'nor the page it opened');
  // render keeps the whole recording's guide: it is not a walkthrough
  await call('media.render', { ...A, id: 'mine' });
  await calls.renders.at(-1).sop();
  assert.ok(seen[2].length >= seen[0].length);
});

test('stop with a shared screen uses a caller-owned local download job, never the agent file bridge', async () => {
  const { deps, call, calls } = setup();
  const jobId = crypto.randomUUID();
  deps.hasAutomaticScreen = async () => true;
  deps.exportVideo = async id => ({ id, jobId, status: 'rendering' });
  deps.videoStatus = async id => ({ id, jobId, status: 'done', delivery: 'viewer-requested' });
  const reply = await call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  assert.equal(reply.result.walkthrough.jobId, jobId);
  assert.match(reply.result.walkthrough.warnings[0], /Downloads/);
  assert.equal(calls.renders.length, 0);
  assert.equal((await call('media.job', { ...B, jobId }, asB)).error.code, 'not_found');
  const { result } = await call('media.job', { ...A, jobId });
  assert.equal(result.delivery, 'download');
  assert.equal(result.video.name, neutralFileBase(1000) + '-16x9.mp4');
  assert.ok(result.sop.markdown);
});

test('the projected cut requires the owner and export consent, not a share or edit grant', async () => {
  const { db, media, call, calls, edits } = setup();
  const settings = { recordCanvas: true, saveImages: true };
  db.sessions.get('live').settings = settings;
  db.sessions.get('theirs').settings = settings;
  edits.sharedIds.add('theirs');
  const timeline = media.timeline;
  media.timeline = (s, owner, signal, pageOnly) => {
    if (!pageOnly) throw new AgentError('forbidden', 'Captured pictures');
    return timeline(s, owner, signal);
  };
  const job = (await call('stop', { ...A, id: 'live', export: { walkthrough: true } })).result.walkthrough;
  assert.equal(job.saved, false);
  assert.match(job.warnings.join(' '), /omits saved images/);
  assert.equal(calls.renders[0].pageOnly, true);
  assert.match(await calls.renders[0].sop(), /omits saved images/);
  assert.equal((await call('media.job', { ...B, jobId: job.jobId }, asB)).error.code, 'not_found');
  assert.equal(edits.rows.size, 0);
  assert.equal(code(await call('media.direct', { ...A, id: 'theirs' })), 'forbidden');
  assert.equal(code(await call('media.direct', { ...A, id: 'live', direction: { offviewDirection: 1, drop: [2] } })), 'forbidden');
  assert.equal(code(await call('media.render', { ...A, id: 'live' })), 'forbidden');
  db.agent.allowExport = false;
  assert.equal(code(await call('media.direct', { ...A, id: 'live' })), 'forbidden');
  assert.equal(calls.renders.length, 1);
});

test('stop with export walkthrough: stops, then makes the director\'s cut and starts its render, in one call', async () => {
  const { call, calls, edits, db } = setup();
  const res = await call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.equal(res.result.recording, false);
  assert.deepEqual(db.stops, ['live']);
  const w = res.result.walkthrough;
  assert.deepEqual([w.id, w.saved, w.version, w.label, w.status], ['live', true, 1, 'Walkthrough', 'queued'], JSON.stringify(w).slice(0, 300));
  assert.match(w.jobId, /^[0-9a-f-]{36}$/);
  assert.ok(w.why.length >= 1 && w.output.clips.length >= 1);
  assert.equal(calls.renders.length, 1);
  assert.equal(calls.renders[0].download, 'offview-live-edit-1.mp4');
  assert.equal(edits.rows.get('live')[0].by.director, true);
  assert.deepEqual(res.result.export, { video: false, sop: false }, 'the walkthrough is not the old automatic video');
});

test('Plain keeps the full page clock, reports both tabs and never changes Guided versions', async () => {
  const { call, calls, edits, db } = setup();
  db.agent.allowRaw = false;
  db.agent.autoExportVideo = true;
  const args = { ...A, id: 'live', presentation: 'plain' };
  const stop = await call('stop', { ...args, export: { walkthrough: true } });
  assert.deepEqual(db.stops, ['live']);
  assert.equal(stop.result.export.video, false);
  assert.equal(stop.result.walkthrough.saved, false);
  const [render] = calls.renders;
  assert.ok(render.plain && render.walkthrough.report);
  assert.equal(render.edit, null);
  assert.equal(render.compiled.camera, 'off');
  assert.deepEqual(render.compiled.chat, []);
  const map = render.sidecar({});
  assert.deepEqual([map.cards, map.captions], [[], []]);
  assert.deepEqual([...new Set(map.clips.map(c => c.lane))], [1, 2]);
  assert.equal(map.clips[0].srcFromMs, 1);
  assert.equal(map.clips.at(-1).srcToMs, 60000);
  assert.ok(map.clips.every((c, i) => c.speed === 1 && c.outFromMs === (map.clips[i - 1]?.outToMs ?? 0)));
  assert.equal(edits.rows.size, 0);
  const guided = await call('media.direct', { ...args, presentation: 'guided', cut: 'full', zoom: false });
  assert.ok(guided.result.saved);
  const saved = structuredClone(edits.rows);
  const exported = await call('media.direct', args);
  assert.equal(exported.result.saved, false);
  assert.deepEqual(edits.rows, saved);
  assert.deepEqual(calls.renders.at(-1).sidecar({}), map);
});

test('Stop returns only an allowlisted Plain export refusal reason before a job starts', async () => {
  for (const [presentation, code, frameReason, allowed] of [
    ['plain', 'export_failed', 'loading', true], ['plain', 'export_failed', 'unknown', false],
    ['plain', 'conflict', 'loading', false], ['guided', 'export_failed', 'loading', false],
  ]) {
    const { media, calls, call } = setup();
    media.timeline = async () => { throw Object.assign(new AgentError(code, 'No video.'), { extra: { frameReason, detail: 'private' } }); };
    const reply = await call('stop', { ...A, id: 'live', presentation, export: { walkthrough: true } });
    assert.deepEqual(reply.result.walkthrough, { skipped: 'No video.', code, ...(allowed ? { frameReason } : {}) });
    assert.equal(calls.renders.length, 0);
  }
});

test('Plain refuses unsupported edits, missing pages, non-owners and disabled exports without fallback', async () => {
  const { call, calls, db, media, deps } = setup();
  const args = { ...A, id: 'mine', presentation: 'plain' };
  deps.exportVideo = async () => assert.fail('unexpected browser video');
  for (const extra of [{ direction: { offviewDirection: 1 } }, { render: false }, { cut: 'walkthrough' }, { zoom: true }, { presentation: 'raw' }]) {
    assert.equal(code(await call('media.direct', { ...args, ...extra })), 'bad_request');
  }
  assert.equal(code(await call('stop', { ...args, id: 'live', export: { sop: true } })), 'bad_request');
  assert.deepEqual(db.stops, []);
  assert.equal(code(await call('media.direct', { ...args, ...B }, asB)), 'not_found');
  const original = media.timeline;
  for (const kind of ['screen', 'page']) {
    media.timeline = async (...a) => {
      const tl = await original(...a);
      Object.assign(tl.lanes[1], { kind, viewable: false });
      return tl;
    };
    assert.equal(code(await call('media.direct', args)), 'unavailable');
  }
  db.agent.allowExport = false;
  assert.equal(code(await call('media.direct', args)), 'forbidden');
  const stopped = await call('stop', { ...args, id: 'live', export: { walkthrough: true } });
  assert.equal(stopped.result.walkthrough.code, 'forbidden');
  assert.equal(calls.renders.length, 0);
});

test('stop with export walkthrough never blocks the stop: exports off, or a recording that is still being saved', async () => {
  const off = setup();
  off.db.agent.allowExport = false;
  const refused = await off.call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  assert.equal(refused.ok, true, JSON.stringify(refused.error));
  assert.equal(refused.result.recording, false);
  assert.deepEqual([refused.result.walkthrough.code, /Agents can export/.test(refused.result.walkthrough.skipped)], ['forbidden', true]);
  assert.equal(off.calls.renders.length, 0);

  // the media page answers "not finished saving" twice, then the recording is ready
  const slow = setup();
  slow.deps.walkthroughRetryMs = 1;
  let busy = 2;
  const timeline = slow.media.timeline;
  slow.media.timeline = async (...a) => { if (busy-- > 0) throw stillSaving('The recording is still saving.'); return timeline(...a); };
  const later = await slow.call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  assert.equal(later.result.walkthrough.status, 'queued', JSON.stringify(later.result.walkthrough).slice(0, 300));

  // still saving after the whole wait: reported, and the stop has answered
  const stuck = setup();
  Object.assign(stuck.deps, { walkthroughRetryMs: 1, walkthroughWaitMs: 20 });
  let asked = 0;
  stuck.media.timeline = async () => { asked++; throw stillSaving('The recording is still saving.', 'Try again in a few seconds.'); };
  const never = await stuck.call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  assert.deepEqual([never.ok, never.result.recording, never.result.walkthrough.code, never.result.walkthrough.hint], [true, false, 'conflict', 'Try again in a few seconds.']);
  assert.ok(asked >= 2 && asked < 40, 'asked again for 20 ms only: ' + asked);

  // media work of another task is in the way: not asked again, so the stop answers before the caller's deadline
  const queued = setup();
  queued.deps.walkthroughRetryMs = 1;
  let tries = 0;
  queued.media.timeline = async () => { tries++; throw new AgentError('conflict', 'Offview is busy with other media work.', 'A render is running.'); };
  const busyStop = await queued.call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  assert.deepEqual([busyStop.ok, busyStop.result.recording, busyStop.result.walkthrough.code, tries], [true, false, 'conflict', 1]);
  assert.match(busyStop.result.walkthrough.skipped, /busy with other media work/);
  assert.equal(queued.calls.renders.length, 0);

  const plain = setup();
  const none = await plain.call('stop', { ...A, id: 'live' });
  assert.equal(none.result.walkthrough, undefined);
  assert.equal(plain.calls.renders.length, 0);
});

test('a lost native Stop reply can be recovered by the task key without another render', async () => {
  const { call, media, db, jobs, calls } = setup();
  db.sessions.get('live').startedAt = 1100;
  db.sessions.get('live').stopReason = 'agent';
  media.stopJob = id => [...jobs.values()].find(job => job.id === id && job.fromStop);
  const render = media.render;
  media.render = async spec => {
    const job = await render(spec);
    job.finished = new Promise(() => {});
    return job;
  };
  const reply = await call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  const jobId = reply.result.walkthrough.jobId;
  const check = async key => (await call('status', key)).result.stopped?.walkthrough;
  assert.deepEqual(await check(A), { jobId, status: 'queued' });
  assert.equal(await check(B), undefined);
  assert.equal(await check({}), undefined);
  await call('media.cancel', { ...A, jobId });
  assert.deepEqual(await check(A), { jobId, status: 'cancelled' });
  jobs.clear();
  assert.equal(await check(A), undefined);
  assert.equal(calls.renders.length, 1);
  assert.deepEqual(db.stops, ['live']);
});

test('a render refused before queue admission is not reported as a pending Stop job', async () => {
  const { call, media } = setup();
  media.render = async () => {
    const job = { status: 'queued', jobId: null };
    job.finished = new Promise(resolve => setImmediate(() => { job.status = 'failed'; resolve(); }));
    return job;
  };
  const reply = await call('stop', { ...A, id: 'live', export: { walkthrough: true } });
  assert.equal(reply.result.walkthrough.status, 'failed');
  assert.equal(reply.result.walkthrough.jobId, null);
});

test('stop --export walkthrough on the command line and in an agent page address', () => {
  assert.deepEqual(toRequest(['stop', '--export', 'walkthrough']).args, { export: { video: false, sop: false, walkthrough: true } });
  assert.deepEqual(toRequest(['stop', '--export', 'video,sop']).args, { export: { video: true, sop: true } });
  assert.deepEqual(coerceArgs('stop', { export: 'walkthrough', sessionKey: 'k' }), { export: { video: false, sop: false, walkthrough: true }, sessionKey: 'k' });
  assert.equal(coerceArgs('stop', { export: 'walkthrough,none' }).export, 'walkthrough,none', 'a wrong word list is left for validation to name');
});

test('Studio, for the person: Offview\'s cut, a change to it checked and saved as a new version, and its export as a download', async () => {
  const { r, db, edits, calls, call, state } = setup();
  state.consent = { allowFrames: false, allowEdit: false };   // the agent switches are not the person's
  db.agent.allowExport = false;
  const s = db.sessions.get('mine');
  const cut = await r.person.direct(s, { save: true });
  assert.deepEqual([cut.ok, cut.version, cut.changeable], [true, 1, true]);
  assert.deepEqual(cut.direction, { offviewDirection: 1, waits: 'auto', camera: 'auto' });
  const row = edits.rows.get('mine')[0];
  assert.deepEqual([row.label, row.by, row.direction], ['Walkthrough', { person: true, director: true }, cut.direction]);
  assert.equal((await r.person.direct(s, { save: true })).version, 1, 'the same cut again is the same version');

  // what the dialog shows: each clip with its reason, what was done, and the tabs that can be shown in its place
  const shown = await r.person.describe(s, 1);
  assert.equal(shown.changeable, true);
  assert.deepEqual(shown.track.items.map((c) => [c.kind, c.beat, c.lane, c.why.code, c.what, c.tabs.map((t) => t.lane)]),
    [['clip', 'b1', 1, 'open', 'Clicked an item', [1]], ['clip', 'b2', 2, 'handoff', 'Clicked Add contact', [1, 2]]]);
  assert.deepEqual(shown.track.leftOut, { lanes: [], beats: [] });
  assert.deepEqual(shown.clips.map((c) => c.site), ['mail.google.com', 'app.gohighlevel.com']);
  const pictures = await r.person.describe(s, 1, { sheet: true });
  assert.equal(pictures.sheet.mime, 'image/jpeg');
  assert.equal(calls.stills.at(-1).owner.person, true);

  // a change is only described until the person saves it
  const change = { ...row.direction, show: [{ beat: 'b2', lane: 1 }] };
  const dry = await r.person.direct(s, { base: 1, direction: change });
  assert.equal(dry.version, undefined);
  assert.equal(edits.rows.get('mine').length, 1);
  assert.deepEqual(dry.track.items.map((c) => [c.beat, c.lane, c.ownLane, c.why.code, c.why.by, c.what]), [['b1', 1, 1, 'open', 'person', 'Clicked an item'], ['b2', 1, 2, 'show', 'person', undefined]]);
  const dropped = await r.person.direct(s, { base: 1, direction: { ...row.direction, drop: ['b1'] } });
  assert.deepEqual(dropped.track.items.map((c) => c.beat), ['b2']);
  assert.deepEqual(dropped.track.leftOut.beats.map((b) => [b.beat, b.lane, b.fromMs, b.toMs, b.what]), [['b1', 1, 300, 3500, 'Clicked an item']]);
  const none = await r.person.direct(s, { base: 1, direction: { ...row.direction, drop: ['b1', 'b2'] } });
  assert.deepEqual([none.ok, none.errors], [false, ['The direction leaves nothing to show.']]);
  const early = await r.person.direct(s, { base: 1, direction: { ...row.direction, show: [{ beat: 'b1', lane: 2 }] } });
  assert.equal(early.ok, false, 'a tab that was not open then cannot be shown');
  assert.match(early.errors[0], /^show\[0\] shows lane 2 for b1 \(0:00 to 0:03\), but that lane had a page only from 0:20 to/);

  const saved = await r.person.direct(s, { base: 1, direction: change, save: true });
  assert.equal(saved.version, 2);
  const mine = edits.rows.get('mine')[1];
  assert.deepEqual([mine.label, mine.by, mine.direction.show, mine.edit.segments.map((x) => x.lane)], ['Your cut of Walkthrough', { person: true }, [{ beat: 'b2', lane: 1 }], [1, 1]]);
  assert.equal(mine.why[1].code, 'show');
  assert.deepEqual(edits.rows.get('mine')[0], row, 'the version it came from is unchanged');
  assert.equal((await r.person.direct(s, { base: 1, direction: change, save: true })).version, 2, 'the same change saved again is the same version');
  assert.equal((await r.person.describe(s, 2)).changeable, true, 'and it can be changed again from where it is');

  // export: the browser downloads it, bridge or not, and "Agents can export" is not the person's switch
  const job = await r.person.export(s, 2);
  assert.deepEqual([job.ok, job.status, job.edit], [true, 'queued', 2]);
  const spec = calls.renders[0];
  assert.deepEqual([spec.download, spec.browser, spec.owner.person, spec.edit, await spec.sop()], ['offview-mine-edit-2.mp4', true, true, 2, null]);
  assert.equal(r.person.job(job.jobId).status, 'queued');
  assert.equal(code(await call('media.job', { ...A, jobId: job.jobId })), 'not_found', 'the person\'s export is not an agent\'s job');
  assert.equal((await r.person.cancel(job.jobId)).status, 'cancelled');
  assert.equal(calls.cancels.length, 1);
  assert.throws(() => r.person.job('nope'), /no longer known/);
  await assert.rejects(r.person.describe(s, 9), /no longer saved/);
});

test('Studio, for the person: an agent\'s cut keeps its direction and can be changed; a hand-written edit is shown with what it has', async () => {
  const { r, db, edits, call, calls } = setup();
  const s = db.sessions.get('mine');
  const agentCut = await call('media.direct', { ...A, id: 'mine', render: false });
  assert.equal(agentCut.ok, true, JSON.stringify(agentCut.error));
  assert.deepEqual(edits.rows.get('mine')[0].direction, { offviewDirection: 1, waits: 'auto', camera: 'auto' });
  const directed = await call('media.direct', { ...A, id: 'mine', render: false, zoom: false, direction: { offviewDirection: 1, drop: ['b1'] } });
  assert.deepEqual(edits.rows.get('mine')[1].direction, { offviewDirection: 1, drop: ['b1'], waits: 'auto', camera: 'off' });
  const theirs = await r.person.describe(s, directed.result.version);
  assert.equal(theirs.changeable, true);
  assert.deepEqual(theirs.track.leftOut.beats.map((b) => b.beat), ['b1'], 'what the agent left out can be put back by the person');
  const back = await r.person.direct(s, { base: 2, direction: { offviewDirection: 1, waits: 'cut', camera: 'off' }, save: true });
  assert.deepEqual([back.version, edits.rows.get('mine')[2].by, edits.rows.get('mine')[2].edit.segments.length], [3, { person: true }, 2]);
  // a person's export of an agent's version does not need the bridge either
  await r.person.export(s, 2);
  assert.equal(calls.renders.at(-1).browser, true);

  const byHand = await call('edit.save', { ...A, id: 'mine', edit: GOOD_EDIT });
  const plain = await r.person.describe(s, byHand.result.version);
  assert.deepEqual([plain.ok, plain.track, plain.changeable, plain.clips.length > 0], [true, undefined, undefined, true]);
  // a cut whose direction no longer gives the same edit (the recording was read differently then) is read only
  const row = edits.rows.get('mine')[0];
  row.edit = { ...row.edit, segments: row.edit.segments.slice(0, 1) };
  const stale = await r.person.describe(s, 1);
  assert.deepEqual([stale.changeable, stale.track.items.length, stale.track.items[0].why.code], [false, 1, 'open']);
});

test('the documented walkthrough\'s say lines are the command line\'s own words, and its four rules are in the text', async () => {
  const { readFileSync } = await import('node:fs');
  assert.deepEqual(toRequest(['say', 'Please order the parts', '--role', 'person', '--kind', 'instruction', '--at', '2026-12-11T10:00:00Z']).args, { text: 'Please order the parts', role: 'person', kind: 'instruction', at: '2026-12-11T10:00:00Z' });
  assert.deepEqual(toRequest(['say', 'I will open the shop first', '--kind', 'plan']).args, { text: 'I will open the shop first', kind: 'plan' });
  assert.deepEqual(toRequest(['say', 'The order is placed', '--kind', 'result']).args, { text: 'The order is placed', kind: 'result' });
  assert.deepEqual(coerceArgs('say', { text: 'Please order the parts', role: 'person', kind: 'instruction', sessionKey: 'k' }), { text: 'Please order the parts', role: 'person', kind: 'instruction', sessionKey: 'k' });
  for (const file of ['../docs/AGENT-CONTROL.md']) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\s+/g, ' ');
    // The plan was also sent as a reply, and a tab stayed open
    for (const rule of [/The plan is that one message\. Do not post the same text again as a reply/, /Post each later reply you give the person/,
      /Only after step [67] .{0,90}, close every tab you opened for this task/, /Never close a tab the person had open/]) assert.match(text, rule, file);
    assert.ok(text.indexOf('close every tab you opened') > text.indexOf('export=walkthrough') || text.indexOf('close every tab you opened') > text.indexOf('--export walkthrough'), file + ': closing the tabs comes after the stop');
    for (const rule of [/the person's request word for word/, /[Yy]our plan,? once,? before you act/, /Whenever the person writes again during the task, post that message the same way/, /Post only what was said\. Never put a password, a code or any other value typed into a page in a message/, /before you stop the recording,? your final answer/]) assert.match(text, rule, file);
  }
});

test('hidden conversation text: any edit that repeats the words is hidden at save, read and render, whoever wrote it; a version saved before hiding gets its words back', async () => {
  const { call, calls, edits, db, deps } = setup();
  const s = db.sessions.get('mine');
  const chat = (at, role, text) => db.steps.get('mine').push({ sessionId: 'mine', tabId: 0, ts: s.startedAt + at, kind: 'chat', role, text, verb: role === 'person' ? 'Person' : 'Agent', label: role, url: '', title: '' });
  chat(200, 'person', 'Book the dentist for Thursday at nine and tell me the price');
  chat(900, 'agent', 'Booked for Thursday at nine, the visit costs ninety');
  const WORDS = /dentist|Thursday at nine|costs ninety/i;
  const agentEdit = (title) => ({ offviewEdit: 1, title: { text: title }, segments: [{ card: { title: 'Second site', text: 'Booked for Thursday at nine, as asked' } }, ...GOOD_EDIT.segments],
    captions: { items: [{ at: 2500, text: 'The visit costs ninety' }, { at: 3000, text: 'Adding the contact' }] } });
  const before = await call('edit.save', { ...A, id: 'mine', edit: agentEdit('Book the dentist for Thursday') });
  assert.equal(before.ok, true, JSON.stringify(before.error));
  assert.match(JSON.stringify(edits.rows.get('mine')[0].edit), WORDS, 'shown: saved as written');

  s.chatHidden = true;
  const during = await call('edit.save', { ...A, id: 'mine', label: 'Dentist, Thursday at nine', edit: agentEdit('Book the dentist for Thursday') });
  assert.equal(during.ok, true, JSON.stringify(during.error));
  const stored = edits.rows.get('mine')[1].edit;
  assert.doesNotMatch(JSON.stringify(stored), WORDS, 'saved while hidden: the words never reach the store');
  assert.doesNotMatch(JSON.stringify(edits.rows.get('mine')[1]), WORDS, 'the whole row: edit, name and all');
  assert.doesNotMatch(JSON.stringify(during), WORDS, 'the whole answer');
  assert.equal(stored.segments[0].card.title, 'Second site', 'the agent\'s own words stay');
  assert.deepEqual(stored.captions.items.map((c) => c.text), ['[hidden]', 'Adding the contact']);
  assert.equal(stored.title.text, '[hidden]');
  for (const version of [1, 2]) {
    const got = await call('edit.get', { ...A, id: 'mine', version });
    assert.equal(got.ok, true, JSON.stringify(got.error));
    assert.doesNotMatch(JSON.stringify(got.result), WORDS, 'edit.get of version ' + version);
    const r = await call('media.render', { ...A, id: 'mine', edit: version });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.doesNotMatch(JSON.stringify(calls.renders.at(-1).compiled), WORDS, 'render of version ' + version);
    assert.doesNotMatch(JSON.stringify(calls.renders.at(-1).sidecar({})), WORDS, 'sidecar of version ' + version);
  }
  // the version list and every version read, whole
  const listed = await call('edit.list', { ...A, id: 'mine' });
  assert.equal(listed.ok, true, JSON.stringify(listed.error));
  const directed = await call('media.direct', { ...A, id: 'mine', label: 'Book the dentist for Thursday', direction: { offviewDirection: 1, title: { text: 'Dentist for Thursday at nine' }, closing: { title: 'Done', text: 'Booked for Thursday at nine' }, conversation: 'off' } });
  assert.equal(directed.ok, true, JSON.stringify(directed.error));
  assert.doesNotMatch(JSON.stringify([edits.rows.get('mine').at(-1), calls.renders.at(-1).compiled, directed.result]), WORDS, 'a directed cut: the whole saved row (edit, name, direction), the render and the answer');
  // a version saved before hiding with the words in its name and direction, read while hidden
  edits.rows.get('mine')[0] = { ...edits.rows.get('mine')[0], label: 'Dentist Thursday at nine', direction: { offviewDirection: 1, title: { text: 'Booked for Thursday at nine' } } };
  for (const r of [await call('edit.list', { ...A, id: 'mine' }), await call('edit.get', { ...A, id: 'mine', version: 1 })]) {
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.doesNotMatch(JSON.stringify(r.result), WORDS, 'the whole answer: ' + JSON.stringify(r.result).slice(0, 300));
  }

  // a note that restates the request becomes a card and a caption inside the compile (cards.notes, captions.notes)
  db.steps.get('mine').push({ sessionId: 'mine', tabId: 11, ts: s.startedAt + 2500, kind: 'note', target: 'Book the dentist for Thursday at nine', label: 'Book the dentist for Thursday at nine', text: 'The visit costs ninety', verb: 'Note', url: '', title: '' });
  db.steps.get('mine').push({ sessionId: 'mine', tabId: 11, ts: s.startedAt + 2700, kind: 'marker', target: 'Booked for Thursday at nine', label: 'Booked for Thursday at nine', verb: 'Marker', url: '', title: '' });
  const noted = await call('edit.save', { ...A, id: 'mine', edit: { ...GOOD_EDIT, cards: { notes: true }, captions: { notes: true } } });
  assert.equal(noted.ok, true, JSON.stringify(noted.error));
  const nr = await call('media.render', { ...A, id: 'mine', edit: noted.result.version });
  assert.equal(nr.ok, true, JSON.stringify(nr.error));
  assert.doesNotMatch(JSON.stringify([noted.result, calls.renders.at(-1).compiled, calls.renders.at(-1).sidecar({})]), WORDS, 'notes and marks that restate a message');
  const tlRead = await call('media.timeline', { ...A, id: 'mine' });
  assert.doesNotMatch(JSON.stringify(tlRead.result.notes || []), WORDS, 'the notes as the timeline gives them');

  // the words cannot be read: nothing is shown, saved or rendered rather than shown unmasked
  const load = deps.loadSession;
  deps.loadSession = async () => { throw new Error('IndexedDB closed'); };
  assert.equal(code(await call('edit.get', { ...A, id: 'mine', version: 1 })), 'unavailable');
  assert.equal(code(await call('edit.save', { ...A, id: 'mine', edit: agentEdit('x') })), 'unavailable');
  assert.equal(code(await call('media.render', { ...A, id: 'mine', edit: 1 })), 'unavailable');
  deps.loadSession = load;

  // Hide off again: the version saved before hiding has its words back; the one saved while hidden keeps [hidden]
  s.chatHidden = false;
  assert.match(JSON.stringify((await call('edit.get', { ...A, id: 'mine', version: 1 })).result.edit), /Thursday at nine/);
  const after = (await call('edit.get', { ...A, id: 'mine', version: 2 })).result.edit;
  assert.equal(after.title.text, '[hidden]');
  assert.equal(after.segments[0].card.text, '[hidden]');
});

test('the film Studio makes for an agent has the cut of the agent\'s own walkthrough, not the person\'s with its closing hold', async () => {
  const { r, db, media, call } = setup(), s = db.sessions.get('mine'), { timeline } = media, asked = [];
  media.timeline = async (session, owner, signal, pageOnly, plain, fps, covered) => {
    asked.push([!!owner.person, pageOnly, covered]);
    const raw = await timeline(session, owner, signal);
    return owner.person && pageOnly ? { ...raw, lanes: raw.lanes.map(l => ({ ...l, firstPageMs: (l.firstPageMs || 0) + 700 })) } : raw;
  };
  const film = await r.person.walkthrough(s, { agentFilm: true }), again = await r.person.walkthrough(s, { recorded: true });
  assert.deepEqual(asked, [[false, false, false], [true, true, true]]);
  const own = (await call('media.direct', { ...A, id: 'mine', dryRun: true })).result;
  assert.deepEqual([film.ok, film.frames, film.durationMs], [true, own.output.frames, own.output.durationMs]);
  assert.ok(again.ok);
});

test('Studio, for the person: with the conversation hidden, a tab ticked by hand does not bring its words back', async () => {
  const { r, db } = setup();
  const s = db.sessions.get('mine'), ask = 'Please book the table at the river for Thursday at nine';
  db.steps.get('mine').push({ sessionId: 'mine', tabId: 0, ts: s.startedAt + 100, kind: 'chat', src: 'post', role: 'person', intent: 'instruction', text: ask });
  Object.assign(s, { name: ask, autoName: false });
  const words = async (options) => JSON.stringify((await r.person.walkthrough(s, options)).story);
  assert.match(await words({}), /Thursday at nine/, 'the film opens on the name');
  s.chatHidden = true;
  for (const options of [{}, { keep: [12] }, { keep: [11, 12] }]) {
    const said = await words(options);
    assert.ok(said.includes('[hidden]') && !/Thursday/.test(said), JSON.stringify(options) + ' ' + said.slice(0, 300));
  }
});

test('Studio, for the person: with more tabs than one walkthrough has room for, a tab left out is never shown and never named', async () => {
  const { r, db } = setup();
  const s = db.sessions.get('mine'), tab = db.tabs.get('mine').find((t) => t.tabId === 11), pages = [];
  s.endedAt = s.startedAt + 60000;
  for (let n = 0; n < 40; n++) {
    db.tabs.get('mine').push({ ...tab, tabId: 100 + n, url: `https://part${n}.example/`, title: 'Part ' + n });
    pages.push({ tabId: 100 + n, t0: s.startedAt + 100, t1: s.endedAt, firstFull: s.startedAt + 101 });
    for (let k = 0; k < 5; k++) db.steps.get('mine').push({ sessionId: 'mine', tabId: 100 + n, ts: s.startedAt + 1000 + k * 11000 + n * 250, kind: 'click', label: 'Clicked "Next"', verb: 'Clicked', target: 'Next', context: '', url: '', title: '' });
  }
  db.morePages = new Map([['mine', pages]]);
  const shown = (w) => new Set(w.story.items.filter((x) => x.kind === 'clip').map((x) => w.story.lanes.find((l) => l.lane === x.lane).tabId));
  const all = await r.person.walkthrough(s, {});
  assert.ok(all.ok && all.durationMs <= 60000, JSON.stringify(all).slice(0, 200));
  assert.ok(shown(all).size < 40, 'not every tab fits');
  for (const count of [1, 8, 20]) {
    const without = Array.from({ length: 40 }, (_, n) => 100 + n).filter((id) => !shown(all).has(id)).slice(0, count);
    for (const id of shown(all)) if (without.length < count && id >= 100) without.push(id);
    const w = await r.person.walkthrough(s, { hidden: without });
    assert.deepEqual(without.filter((id) => shown(w).has(id)), [], count + ' left out');
    const cards = w.story.items.filter((x) => x.kind === 'card').map((x) => x.title + ' ' + x.text).join(' | ');
    if (/more tab/.test(cards)) for (const id of without) assert.ok(!new RegExp(`part${id - 100}\\.example`).test(cards), cards);
  }
});

test('Studio, for the person: the walkthrough as Studio\'s export plays it; a hidden tab is never shown, a tab ticked by hand is put back', async () => {
  const { r, db } = setup();
  const s = db.sessions.get('mine');
  // a third tab: a second copy of the mail address, opened at 40 s and never used. The director leaves it out.
  const mail = db.tabs.get('mine').find((t) => t.tabId === 11);
  db.tabs.get('mine').push({ ...mail, tabId: 13 });
  db.morePages = new Map([['mine', [{ tabId: 13, t0: s.startedAt + 40000, t1: s.endedAt, firstFull: s.startedAt + 40001 }]]]);
  const clips = (w) => w.story.items.filter((x) => x.kind === 'clip').map((x) => x.lane);
  const own = await r.person.walkthrough(s, { fps: 15 });
  assert.equal(own.ok, true, JSON.stringify(own.errors));
  assert.deepEqual(clips(own), [1, 2]);
  assert.deepEqual(own.story.lanes.map((l) => [l.lane, l.tabId]), [[1, 11], [2, 12], [3, 13]]);
  assert.equal(own.frames, own.story.items.reduce((n, x) => n + x.frames, 0));
  assert.deepEqual([own.story.fps, own.story.speed, own.story.start], [15, 1, s.startedAt]);
  // the same cut at 30 fps and at 2x: twice the frames; clips play twice as fast
  const smooth = await r.person.walkthrough(s, { fps: 30 });
  assert.deepEqual(smooth.story.items.map((x) => x.frames), own.story.items.map((x) => x.frames * 2));
  const fast = await r.person.walkthrough(s, { fps: 15, speed: 2 });
  assert.deepEqual(fast.story.items.filter((x) => x.kind === 'clip').map((x) => x.speed), own.story.items.filter((x) => x.kind === 'clip').map((x) => x.speed * 2));
  // a tab the person left out is never shown
  assert.deepEqual(clips(await r.person.walkthrough(s, { hidden: [12] })), [1]);
  // a tab the person ticked by hand is shown at least once: the copy gets its one read shot
  const kept = await r.person.walkthrough(s, { keep: [13] });
  assert.deepEqual(clips(kept), [1, 2, 3]);
  const shot = kept.story.items.findLast((x) => x.kind === 'clip');
  assert.deepEqual([shot.lane, shot.to - shot.from], [3, 3000], 'for three seconds');
  assert.deepEqual(clips(await r.person.walkthrough(s, { keep: [11, 12] })), [1, 2], 'a tab already in the cut is as it was');
  assert.deepEqual(clips(await r.person.walkthrough(s, { keep: [13], hidden: [13] })), [1, 2], 'left out wins');
  // the agent's own cut is not changed by what the person ticks
  assert.deepEqual(clips(await r.person.walkthrough(s, {})), [1, 2]);
  // a recording with more work than one walkthrough holds has no single cut: Studio is told so, and shows its own
  s.endedAt = s.startedAt + 2000000;
  for (let k = 0; k < 260; k++) db.steps.get('mine').push({ sessionId: 'mine', tabId: k % 2 ? 11 : 12, ts: s.startedAt + 62000 + k * 7000, kind: 'click', label: 'Clicked "Next"', verb: 'Clicked', target: 'Next', context: '', url: '', title: '' });
  const long = await r.person.walkthrough(s, {});
  assert.deepEqual([long.ok, long.partial, long.story], [false, true, undefined], JSON.stringify(long).slice(0, 300));
});
