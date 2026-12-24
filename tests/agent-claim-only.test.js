// An agent task's `open&start=true` with autopilot was refused,
// so it fell back to `start` with a key and no scope, which took the whole shared tab group and with it the person's
// own tabs. These tests hold the router's side of the fix: the same options on open, claim-only without a scope,
// URL patterns as a rule for later tabs only, and a readable reason when a recording ends itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extension/agent/router.js';
import { validateRequest, coerceArgs, BY_NAME } from '../extension/agent/protocol.js';
import { fakeDeps } from './agent-fakes.mjs';

const req = (cmd, args = {}, agent = 'aside') => ({ v: 1, id: 'r', cmd, args, agent });
const native = { via: 'native' };
const page = { via: 'page', callerTab: { id: 107, groupId: 7, windowId: 1 } };
const AUTOPILOT = { idleMinutes: 1, exportVideo: false, exportSop: false };

test('the whole sequence: open&start=true takes autopilot, and the fallback start with no scope claims nothing', async () => {
  // what the Aside task sent first: the address form, as the agent page decodes it
  const query = { sessionKey: 'glacier-1211-mxisz1ut', start: 'true', url: 'https://example.com/glacier', autopilot: JSON.stringify(AUTOPILOT) };
  const args = coerceArgs('open', query);
  assert.deepEqual(args.autopilot, AUTOPILOT);
  assert.equal(validateRequest(req('open', args)).ok, true, 'open accepts autopilot');
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' });
  // the person's own tabs share the agent group, as in Aside
  for (const id of [201, 202, 203, 204, 205, 206, 207, 208]) db.openTabs.push({ id, windowId: 1, groupId: 7, url: 'https://person.example/' + id });
  const r = createRouter(deps);
  const opened = await r.handle(req('open', args), page);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.result.started, true);
  assert.deepEqual([db.started[0].scope, db.started[0].tabIds], ['tabs', [107]], 'only the calling tab, by id');
  assert.equal(db.started[0].autopilot.idleMinutes, 1);
  assert.equal(db.started[0].startedBy.callerKey, 'glacier-1211-mxisz1ut');

  // what it fell back to: start with the key, autopilot and no scope, from a page in the shared group
  const f = fakeDeps();
  f.db.openTabs = db.openTabs;
  const fallback = await createRouter(f.deps).handle(req('start', { sessionKey: 'glacier-1211-mxisz1ut', autopilot: AUTOPILOT }), page);
  assert.equal(fallback.ok, true, JSON.stringify(fallback));
  const sent = f.db.started[0];
  assert.deepEqual([sent.scope, sent.tabIds, sent.claimOnly], ['tabs', [], true]);
  assert.equal(sent.groupId, undefined, 'the shared group is not the scope');
  assert.ok(![201, 202, 203, 204, 205, 206, 207, 208].some((id) => JSON.stringify(sent).includes(String(id))), 'none of the person\'s tabs is named');
  assert.match(fallback.result.hint, /no tab yet/);
});

test('open with start takes the same options as start, and they reach the recorder', async () => {
  const start = BY_NAME.get('start').args.properties;
  const open = BY_NAME.get('open').args.properties;
  for (const k of ['autopilot', 'quality', 'strict', 'label']) assert.deepEqual(open[k], start[k], k);
  assert.equal(open.follow.type, 'array');
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' });
  const r = createRouter(deps);
  const args = { sessionKey: 'k-open', start: true, url: 'https://example.com/a', quality: 'lite', strict: true, label: 'agent: begin', autopilot: { idleMinutes: 10, exportSop: true, maxMinutes: 30 }, follow: ['example.com'] };
  assert.equal(validateRequest(req('open', args)).ok, true);
  const res = await r.handle(req('open', args), page);
  assert.equal(res.ok, true, JSON.stringify(res));
  const sent = db.started[0];
  assert.deepEqual([sent.quality, sent.strict, sent.follow], ['lite', true, ['example.com']]);
  assert.deepEqual(sent.autopilot, { idleMinutes: 10, exportVideo: false, exportSop: true, maxMinutes: 30 });
  assert.equal(db.steps.get(res.result.sessionId).at(-1).label, 'agent: begin', 'the first marker is written');
  assert.equal(sent.claimOnly, undefined, 'an open start names its own tab');
  // an automatic video still needs "Agents can export"
  const off = fakeDeps();
  off.db.agent.allowExport = false;
  off.db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' });
  const refused = await createRouter(off.deps).handle(req('open', { ...args, autopilot: { exportVideo: true } }), page);
  assert.equal(refused.error.code, 'forbidden');
  assert.equal(off.db.started.length, 0);
  // an unknown option is still refused, on open as on start
  assert.equal(validateRequest(req('open', { url: 'https://example.com/', scope: 'group' })).ok, false);
});

test('autopilot.maxMinutes: a whole number of minutes up to a day, passed on only when the caller gives it', async () => {
  for (const bad of [0, 1441, 1.5, '60']) assert.equal(validateRequest(req('start', { autopilot: { maxMinutes: bad } })).ok, false, String(bad));
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  await r.handle(req('start', { sessionKey: 'k-max', autopilot: { maxMinutes: 45 } }), native);
  assert.deepEqual(db.started[0].autopilot, { exportVideo: false, exportSop: false, maxMinutes: 45 });
  await r.handle(req('start', { sessionKey: 'k-none' }), native);
  assert.equal(db.started[1].autopilot, undefined, 'the recorder applies its own default limit');
});

test('tabs.add: neither an id nor a URL pattern takes a tab that was open before the start', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const id = (await r.handle(req('start', { sessionKey: 'k-add' }), native)).result.sessionId;
  db.baseline.add(11).add(12);
  // by URL: both open tabs match and both were open before the start
  let res = await r.handle(req('tabs.add', { sessionKey: 'k-add', urls: ['mail.google.com', 'gohighlevel.com'] }), native);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(db.claims.at(-1), { sessionId: id, tabIds: [11, 12], share: false, byRule: true });
  assert.deepEqual(res.result.tabs.map((t) => t.outcome), ['preexisting', 'preexisting']);
  assert.match(res.result.hint, /new tab of your own/);
  // by id: naming the exact tab is not enough either
  res = await r.handle(req('tabs.add', { sessionKey: 'k-add', tabIds: [11] }), native);
  assert.deepEqual(db.claims.at(-1), { sessionId: id, tabIds: [11], share: false });
  assert.deepEqual(res.result.tabs.map((t) => t.outcome), ['not_yours']);
  assert.match(res.result.hint, /new tab of your own/);
  // both at once
  const before = db.claims.length;
  res = await r.handle(req('tabs.add', { sessionKey: 'k-add', tabIds: [11], urls: ['mail.google.com', 'gohighlevel.com'] }), native);
  assert.deepEqual(db.claims.slice(before), [{ sessionId: id, tabIds: [11], share: false }, { sessionId: id, tabIds: [12], share: false, byRule: true }]);
  assert.deepEqual(res.result.tabs, [{ tabId: 11, outcome: 'not_yours' }, { tabId: 12, outcome: 'preexisting' }]);
  assert.equal(res.result.sessionId, id);
  // a tab opened after the start is taken by pattern
  db.baseline.delete(12);
  res = await r.handle(req('tabs.add', { sessionKey: 'k-add', urls: ['gohighlevel.com'] }), native);
  assert.deepEqual(res.result.tabs, [{ tabId: 12, outcome: 'added' }]);
  db.baseline.delete(11);
  res = await r.handle(req('tabs.add', { sessionKey: 'k-add', tabIds: [11] }), native);
  assert.deepEqual([res.result.tabs, res.result.hint], [[{ tabId: 11, outcome: 'added' }], undefined]);
});

test('a recording that ended itself says why in status and recording.get, in fixed words', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const id = (await r.handle(req('start', { sessionKey: 'k-ended' }), native)).result.sessionId;
  assert.equal((await r.handle(req('status', { sessionKey: 'k-ended' }), native)).result.stopped, undefined, 'nothing while it records');
  // the recorder ends it: no tab was claimed
  db.live.delete(id);
  Object.assign(db.sessions.get(id), { endedAt: 9000, stopReason: 'no_tabs', stopNote: 'https://secret.example/ text from the row is never shown' });
  const st = (await r.handle(req('status', { sessionKey: 'k-ended' }), native)).result;
  assert.equal(st.recording, false);
  assert.deepEqual(Object.keys(st.stopped), ['sessionId', 'reason', 'note']);
  assert.deepEqual([st.stopped.sessionId, st.stopped.reason], [id, 'no_tabs']);
  assert.match(st.stopped.note, /No tab was claimed within 2 minutes/);
  const got = (await r.handle(req('recording.get', { sessionKey: 'k-ended', id, steps: false }), native)).result;
  assert.equal(got.stopped.reason, 'no_tabs');
  assert.ok(!JSON.stringify([st, got]).includes('secret'));
  // another caller learns nothing about it
  assert.equal((await r.handle(req('status', { sessionKey: 'k-other' }), native)).result.stopped, undefined);
  db.sessions.get(id).stopReason = 'max_duration';
  assert.match((await r.handle(req('status', { sessionKey: 'k-ended' }), native)).result.stopped.note, /maximum duration/);
  db.sessions.get(id).stopReason = 'interrupted';
  assert.match((await r.handle(req('status', { sessionKey: 'k-ended' }), native)).result.stopped.note, /stopped without warning/);
  db.sessions.get(id).stopReason = 'something-else';
  assert.equal((await r.handle(req('status', { sessionKey: 'k-ended' }), native)).result.stopped, undefined, 'an unknown reason is not passed through');
});

test('a recording a crash ended is said so in status, health, recording.get and recordings.list, to its caller only', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const id = (await r.handle(req('start', { sessionKey: 'k-crash' }), native)).result.sessionId;
  const live = (await r.handle(req('health', { sessionKey: 'k-crash' }), native)).result;
  assert.equal(live.state, 'ok');
  assert.equal(live.interrupted, undefined);
  db.live.delete(id);
  Object.assign(db.sessions.get(id), { endedAt: 9000, stopReason: 'interrupted', interrupted: { at: 9500, keptUntil: 8800, path: '/secret/file' }, damaged: { chunks: 2, all: false, names: ['secret'] } });
  const st = (await r.handle(req('status', { sessionKey: 'k-crash' }), native)).result;
  assert.deepEqual(st.stopped.interrupted, { at: 9500, keptUntil: 8800 });
  assert.match(st.stopped.note, /kept up to its last saved moment/);
  // the worker answers health for a caller with nothing live
  const asked = [];
  deps.health = async (o) => { asked.push(o); return o.callerKey === 'k-crash' ? { sessionId: id, state: 'stopped', tabs: [], problems: [], gaps: [{ tabId: 4, from: 1, to: 2, reason: 'stale' }], interrupted: { at: 9500, keptUntil: 8800 } } : null; };
  const h = (await r.handle(req('health', { sessionKey: 'k-crash' }), native)).result;
  assert.deepEqual([h.sessionId, h.state, h.tabs, h.problems], [id, 'stopped', [], []]);
  assert.deepEqual(h.interrupted, { at: 9500, keptUntil: 8800 });
  assert.equal(h.stopped.reason, 'interrupted');
  assert.equal(h.gaps.length, 1);
  assert.equal(asked[0].sessionId, null);
  const other = await r.handle(req('health', { sessionKey: 'k-other' }), native);
  assert.equal(other.ok, false, 'another caller is simply not recording');
  // a worker that names somebody else's recording is not believed
  deps.health = async () => ({ sessionId: id, state: 'stopped', interrupted: { at: 1, keptUntil: 1 } });
  assert.equal((await r.handle(req('health', { sessionKey: 'k-other' }), native)).ok, false);
  const got = (await r.handle(req('recording.get', { sessionKey: 'k-crash', id, steps: false }), native)).result;
  assert.deepEqual(got.recording.interrupted, { at: 9500, keptUntil: 8800 });
  assert.deepEqual(got.recording.damaged, { chunks: 2, all: false });
  const list = (await r.handle(req('recordings.list', { sessionKey: 'k-crash' }), native)).result.recordings;
  assert.deepEqual(list.find((x) => x.id === id).damaged, { chunks: 2, all: false });
  assert.ok(!JSON.stringify([st, h, got, list]).includes('secret'));
});
