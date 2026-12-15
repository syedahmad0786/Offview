import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extension/agent/router.js';
import { validateRequest } from '../extension/agent/protocol.js';
import { toRequest } from '../agent/offview.mjs';
import { Offview } from '../agent/client.mjs';
import { fakeDeps } from './agent-fakes.mjs';

const req = (cmd, args = {}, agent = 'aside') => ({ v: 1, id: 'r', cmd, args, agent });
const native = { via: 'native' };
const pageIn = (groupId) => ({ via: 'page', callerTab: { id: 100 + groupId, groupId, windowId: 1 } });

test('ten keyed tasks with one agent name record separately; stop, mark, note and reads stay with their owner', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const ids = [];
  for (let i = 0; i < 10; i++) {
    const res = await r.handle(req('start', { sessionKey: 'task-' + i, scope: 'tabs', tabIds: [11] }), native);
    assert.equal(res.ok, true, JSON.stringify(res));
    ids.push(res.result.sessionId);
  }
  assert.equal(new Set(ids).size, 10);
  assert.ok(db.started.every((o, i) => o.startedBy.callerKey === 'task-' + i));
  for (let i = 0; i < 10; i++) {
    const st = (await r.handle(req('status', { sessionKey: 'task-' + i }), native)).result;
    assert.equal(st.sessionId, ids[i]);
    assert.deepEqual(st.startedBy, { agent: 'aside', via: 'native' }, 'the key is never projected');
    assert.equal((await r.handle(req('mark', { sessionKey: 'task-' + i, label: 'step ' + i }), native)).result.sessionId, ids[i]);
    assert.equal((await r.handle(req('note', { sessionKey: 'task-' + i, text: 'note ' + i }), native)).result.sessionId, ids[i]);
  }
  for (let i = 0; i < 10; i++) {
    const labels = db.steps.get(ids[i]).filter((s) => s.kind === 'marker' || s.kind === 'note').map((s) => (s.kind === 'note' ? s.text : s.label));
    assert.deepEqual(labels, ['step ' + i, 'note ' + i]);
  }
  // another task's id is invisible, for reads and for writes
  for (const cmd of ['recording.get', 'recording.sop', 'stop', 'mark', 'health', 'recording.keep', 'recording.delete']) {
    const res = await r.handle(req(cmd, { sessionKey: 'task-1', id: ids[2], ...(cmd === 'mark' ? { label: 'x' } : {}) }), native);
    assert.equal(res.ok, false, cmd);
    assert.equal(res.error.code, 'not_found', cmd);
  }
  let res = await r.handle(req('stop', { sessionKey: 'task-3' }), native);
  assert.equal(res.result.sessionId, ids[3]);
  assert.deepEqual(db.stops, [ids[3]]);
  for (let i = 0; i < 10; i++) assert.equal((await r.handle(req('status', { sessionKey: 'task-' + i }), native)).result.recording, i !== 3);
  // after stopping, "latest" and omitted ids select the caller's own recording only
  res = await r.handle(req('recording.get', { sessionKey: 'task-3', steps: false }), native);
  assert.equal(res.result.recording.id, ids[3]);
  res = await r.handle(req('recordings.list', { sessionKey: 'task-3' }), native);
  assert.deepEqual(res.result.recordings.map((x) => x.id), [ids[3], 's1000'], 'own recordings and the person\'s manual ones');
  assert.ok(!JSON.stringify(res.result).includes('task-'), 'keys are not in list rows');
});

test('start is idempotent per key, including concurrent retries; a different key starts a different recording', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const all = await Promise.all([1, 2, 3, 4].map(() => r.handle(req('start', { sessionKey: 'k1', label: 'begin' }), native)));
  assert.equal(new Set(all.map((x) => x.result.sessionId)).size, 1);
  assert.deepEqual(all.map((x) => x.result.reused).sort(), [false, true, true, true]);
  assert.equal(db.started.length, 1);
  assert.equal(db.steps.get(all[0].result.sessionId).filter((s) => s.kind === 'marker').length, 1, 'the label marks only the first start');
  const other = await r.handle(req('start', { sessionKey: 'k2' }), native);
  assert.notEqual(other.result.sessionId, all[0].result.sessionId);
});

test('an unkeyed caller never reaches keyed recordings and must use its key when its name is shared', async () => {
  const { deps } = fakeDeps();
  const r = createRouter(deps);
  const keyed = (await r.handle(req('start', { sessionKey: 'k1' }), native)).result.sessionId;
  for (const cmd of ['status', 'stop', 'mark', 'recording.get', 'start']) {
    const res = await r.handle(req(cmd, cmd === 'mark' ? { label: 'x' } : {}), native);
    assert.equal(res.error?.code, 'bad_request', cmd);
    assert.match(res.error.hint, /sessionKey/);
  }
  const res = await r.handle(req('recording.get', { id: keyed }, 'other-agent'), native);
  assert.equal(res.error.code, 'not_found');
  assert.equal((await r.handle(req('status', {}, 'other-agent'), native)).result.recording, false);
});

test('agent page without a key: an unkeyed claim-only recording; tab groups are never session keys or default scopes', async () => {
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' });
  const r = createRouter(deps);
  const a = await r.handle(req('start'), pageIn(7));
  assert.deepEqual([db.started[0].scope, db.started[0].tabIds, db.started[0].claimOnly, db.started[0].groupId], ['tabs', [], true, undefined]);
  assert.equal(db.started[0].startedBy.callerKey, undefined, 'no key is derived from the group');
  const k = await r.handle(req('start', { sessionKey: 'task-k' }), pageIn(7));
  assert.notEqual(k.result.sessionId, a.result.sessionId, 'a keyed task in the same group gets its own recording');
  assert.equal((await r.handle(req('status', { sessionKey: 'task-k' }), pageIn(7))).result.sessionId, k.result.sessionId);
  assert.equal((await r.handle(req('stop'), pageIn(7))).result.sessionId, a.result.sessionId);
  assert.equal((await r.handle(req('status', { sessionKey: 'task-k' }), pageIn(7))).result.recording, true);
});

test('autopilot options are stored and shown in status', async () => {
  const { deps } = fakeDeps();
  const r = createRouter(deps);
  let res = await r.handle(req('start', { sessionKey: 'k1', autopilot: { exportVideo: true } }), { via: 'message' });
  assert.equal(res.error.code, 'forbidden', 'automatic video needs the bridge or the agent page');
  res = await r.handle(req('start', { sessionKey: 'k1', autopilot: { idleMinutes: 15, exportVideo: true, exportSop: true } }), native);
  assert.equal(res.ok, true);
  const st = (await r.handle(req('status', { sessionKey: 'k1' }), native)).result;
  assert.deepEqual(st.autopilot, { idleMinutes: 15, exportVideo: true, exportSop: true });
  assert.equal(validateRequest(req('start', { autopilot: { idleMinutes: 0 } })).ok, false);
});

test('add-tabs and health route to the caller\'s own live recording', async () => {
  const { deps } = fakeDeps();
  const r = createRouter(deps);
  assert.equal((await r.handle(req('health', { sessionKey: 'k1' }), native)).error.code, 'conflict');
  const id = (await r.handle(req('start', { sessionKey: 'k1' }), native)).result.sessionId;
  const added = await r.handle(req('tabs.add', { sessionKey: 'k1', tabIds: [12, 404, 12] }), native);
  assert.deepEqual(added.result, { sessionId: id, tabs: [{ tabId: 12, outcome: 'added' }, { tabId: 404, outcome: 'not_found' }] });
  assert.equal((await r.handle(req('health', { sessionKey: 'k1' }), native)).result.state, 'ok');
});

test('session keys on the wire: validation, CLI flag and environment, SDK default', async () => {
  assert.equal(validateRequest(req('status', { sessionKey: 'has space' })).ok, false);
  assert.equal(validateRequest(req('status', { sessionKey: 'x'.repeat(121) })).ok, false);
  assert.equal(validateRequest(req('status', { sessionKey: 'aside.task-42:a_b' })).ok, true);
  assert.deepEqual(toRequest(['--session-key', 'k9', 'stop']).client.sessionKey, 'k9');
  assert.deepEqual(toRequest(['add-tabs', '3,4', '--id', 's1']).args, { tabIds: [3, 4], id: 's1' });
  const sent = [];
  const offview = new Offview({ dir: '/nonexistent', sessionKey: 'k9' });
  offview.call = new Proxy(offview.call, { apply: (f, self, a) => { sent.push(a); return Reflect.apply(f, self, a); } });
  await assert.rejects(offview.status(), (e) => e.code === 'unavailable');
  await assert.rejects(new Offview({ dir: '/nonexistent', sessionKey: 'bad key' }).call('status'), (e) => e.code === 'bad_request');
});

test('regression (Aside live): a second task\'s start gets its own recording by key instead of a conflict', async () => {
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' });
  const r = createRouter(deps);
  const a = await r.handle(req('start', { sessionKey: 'task-a' }), pageIn(7));
  const b = await r.handle(req('start', { sessionKey: 'task-b' }), pageIn(7));
  assert.equal(a.ok && b.ok, true);
  assert.notEqual(a.result.sessionId, b.result.sessionId, 'two tasks in one shared group');
  assert.equal(b.result.joined, undefined);
});

test('regression (Aside live): stop under another key is refused and does not stop that recording', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const b = (await r.handle(req('start', { sessionKey: 'task-b' }), native)).result.sessionId;
  await r.handle(req('start', { sessionKey: 'task-a' }), native);
  const res = await r.handle(req('stop', { sessionKey: 'task-a', id: b }), native);
  assert.equal(res.error.code, 'not_found');
  assert.deepEqual(db.stops, []);
  assert.equal((await r.handle(req('status', { sessionKey: 'task-b' }), native)).result.recording, true);
});

test('unkeyed: a second start joins the running recording and says to pass a key', async () => {
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' });
  const r = createRouter(deps);
  const first = await r.handle(req('start'), pageIn(7));
  assert.equal(first.result.joined, undefined);
  const again = await r.handle(req('start'), pageIn(7));
  assert.equal(again.result.sessionId, first.result.sessionId);
  assert.equal(again.result.joined, true);
  assert.match(again.result.hint, /sessionKey/);
  assert.deepEqual(again.result.startedBy, { agent: 'aside', via: 'page' });
  assert.equal((await r.handle(req('start', { sessionKey: 'k' }), native)).result.joined, undefined);
  assert.equal((await r.handle(req('start', { sessionKey: 'k' }), native)).result.joined, undefined, 'a keyed retry is reuse, not a join');
  const mark = await r.handle(req('mark', { label: 'phase 2' }), pageIn(7));
  assert.equal(mark.result.tabId, 0, 'a page mark without tabId belongs to the recording, not the first scoped tab');
});

test('health lists unclaimed web tabs of the calling page\'s group when two or more keyed tasks run', async () => {
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' }, { id: 41, windowId: 1, groupId: 7, url: 'https://a.example/' }, { id: 42, windowId: 1, groupId: 9, url: 'https://b.example/' });
  const r = createRouter(deps);
  await r.handle(req('start', { sessionKey: 'k1', scope: 'tabs', tabIds: [11] }), native);
  let h = await r.handle(req('health', { sessionKey: 'k1' }), pageIn(7));
  assert.deepEqual(h.result.problems, [], 'one keyed task: nothing to tell apart');
  await r.handle(req('start', { sessionKey: 'k2', scope: 'tabs', tabIds: [11] }), native);
  for (const key of ['k1', 'k2']) {
    h = await r.handle(req('health', { sessionKey: key }), pageIn(7));
    assert.equal(h.result.state, 'degraded');
    assert.deepEqual(h.result.problems.map((p) => [p.code, p.tabId]), [['unclaimed_tab', 41]]);
    assert.doesNotMatch(JSON.stringify(h.result), /a\.example/);
  }
  // the browser discarded k1's tab 11 and gave it the id 41: the row keeps 11 and lists 41 as an alias
  const sid = (await r.handle(req('status', { sessionKey: 'k1' }), native)).result.sessionId;
  db.tabs.get(sid)[0].aliases = [41];
  for (const key of ['k1', 'k2']) {
    h = await r.handle(req('health', { sessionKey: key }), pageIn(7));
    assert.deepEqual(h.result.problems, [], 'a recording\'s own replaced tab is not reported as unclaimed');
  }
  h = await r.handle(req('health', { sessionKey: 'k1' }), native);
  assert.deepEqual(h.result.problems, [], 'only an agent page has a group to check');
});

test('a start without a key warns when other agent recordings are running', async () => {
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 107, windowId: 1, groupId: 7, url: 'chrome-extension://x/agent.html' });
  const r = createRouter(deps);
  let res = await r.handle(req('start'), pageIn(7));
  assert.equal(res.result.warning, undefined, 'alone: nothing to warn about');
  await r.handle(req('start', { sessionKey: 'other' }), native);
  res = await r.handle(req('start'), pageIn(7));
  assert.equal(res.result.joined, true);
  assert.match(res.result.warning, /Other agent recordings are running \(1\).*sessionKey/);
  res = await r.handle(req('start', { sessionKey: 'k2', scope: 'tabs', tabIds: [11] }), native);
  assert.equal(res.result.warning, undefined, 'keyed callers are told apart');
});

test('a keyed call that names no agent takes the name its recording was started with; an explicit name wins', async () => {
  const { deps, db, log } = fakeDeps();
  const r = createRouter(deps);
  await r.handle(req('start', { sessionKey: 'k1', scope: 'tabs', tabIds: [11] }, 'aside'), pageIn(7));
  const id = db.started[0] && (await r.handle(req('status', { sessionKey: 'k1' }, null), pageIn(7))).result.sessionId;
  await r.handle(req('mark', { sessionKey: 'k1', label: 'unnamed' }, null), pageIn(7));
  await r.handle(req('note', { sessionKey: 'k1', text: 'unnamed note' }, null), pageIn(7));
  await r.handle(req('mark', { sessionKey: 'k1', label: 'named' }, 'aside-2'), pageIn(7));
  const rows = db.steps.get(id).filter((s) => s.kind === 'marker' || s.kind === 'note');
  assert.deepEqual(rows.map((s) => [s.kind, s.agent]), [['marker', 'aside'], ['note', 'aside'], ['marker', 'aside-2']]);
  const logged = log.filter((e) => e.type === 'agent.cmd').map((e) => [e.cmd, e.agent]);
  assert.deepEqual(logged, [['start', 'aside'], ['status', 'aside'], ['mark', 'aside'], ['note', 'aside'], ['mark', 'aside-2']]);
  await r.handle(req('stop', { sessionKey: 'k1' }, null), pageIn(7));
  await r.handle(req('recording.get', { sessionKey: 'k1', steps: false }, null), native);
  assert.equal(log.filter((e) => e.type === 'agent.cmd').at(-1).agent, 'aside', 'after stop: the key\'s latest recording');
  await r.handle(req('status', { sessionKey: 'never-used' }, null), pageIn(7));
  await r.handle(req('status', {}, null), pageIn(7));
  assert.deepEqual(log.filter((e) => e.type === 'agent.cmd').slice(-2).map((e) => e.agent), ['browser', 'browser'], 'unknown key and unkeyed page calls: "browser" as before');
  await r.handle(req('status', {}, null), native);
  assert.equal(log.filter((e) => e.type === 'agent.cmd').at(-1).agent, null, 'unkeyed bridge calls unchanged');
});

test('the bridge\'s last-command record uses the same defaulted agent name', async () => {
  const store = {};
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p },
    alarms: { onAlarm: { addListener() {} } },
    storage: { session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } },
  };
  const { installAgent } = await import('../extension/agent/sw-agent.js');
  const { BRIDGE_KEY } = await import('../extension/agent/protocol.js');
  const { deps } = fakeDeps();
  const agent = installAgent(deps);
  const sender = { id: 'ext', url: 'chrome-extension://ext/agent.html?cmd=mark', tab: { id: 20, groupId: -1 } };
  await agent.onMessage({ cmd: 'agent', via: 'page', req: { cmd: 'start', args: { sessionKey: 'k1', scope: 'tabs', tabIds: [11] }, agent: 'aside' } }, sender);
  await agent.onMessage({ cmd: 'agent', via: 'page', req: { cmd: 'mark', args: { sessionKey: 'k1', label: 'x' } } }, sender);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store[BRIDGE_KEY].last.cmd, 'mark');
  assert.equal(store[BRIDGE_KEY].last.agent, 'aside');
  delete globalThis.chrome;
});

test('a keyed start that names a tab by id carries the worker\'s answer back: ids, outcomes and the pre-existing flag only', async () => {
  for (const [said, hint] of [[{ tabId: 12, outcome: 'added', preexisting: true }, undefined], [{ tabId: 12, outcome: 'owned' }, 'held by another task'], [{ tabId: 12, outcome: 'not_recordable' }, 'cannot be recorded']]) {
    const { deps, db } = fakeDeps();
    const start = deps.start;
    deps.start = async (opts) => ({ ...(await start(opts)), tabs: [{ ...said, url: 'https://secret.example/', title: 'Secret' }], ...(hint ? { hint } : {}) });
    const res = await createRouter(deps).handle(req('start', { sessionKey: 'task-tab', scope: 'tab', tabIds: [12] }), native);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(db.started[0].scope, 'tab');
    assert.deepEqual(db.started[0].tabIds, [12]);
    assert.equal(db.started[0].startedBy.callerKey, 'task-tab');
    assert.deepEqual(res.result.tabs, [said]);
    assert.equal(res.result.hint, hint);
    assert.ok(!JSON.stringify(res.result).includes('secret'));
  }
  // "the active tab" (scope tab with no id) is refused for agent recordings, keyed or not: nothing reaches the worker
  for (const args of [{ sessionKey: 'task-active', scope: 'tab' }, { scope: 'tab' }]) {
    const f = fakeDeps();
    const refused = await createRouter(f.deps).handle(req('start', args), native);
    assert.equal(refused.error.code, 'bad_request');
    assert.equal(f.db.started.length, 0);
  }
  // window with no id goes to the worker as it is, and a start with no tab outcome answers as before
  const { deps, db } = fakeDeps();
  const res = await createRouter(deps).handle(req('start', { sessionKey: 'task-win', scope: 'window' }), native);
  assert.equal(res.ok, true);
  assert.deepEqual([db.started[0].scope, db.started[0].windowId], ['window', null]);
  assert.ok(!('tabs' in res.result) && !('hint' in res.result));
});
