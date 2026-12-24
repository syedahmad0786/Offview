// The background tabs of an Aside task and the state of its chat: which open tabs belong to it, what is named when
// one is missing, and what the bridge reads from Aside's files (layout as seen in Aside on Windows, 23 Dec 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { asideNotice, asideSummary, asideTabs, matchTabs, studioAsideNotice } from '../extension/agent/aside-tabs.js';
import { asideTurn, chatReport, recordAside, sameTask } from '../extension/agent/aside-record.js';
import { mustWait, taskEnded } from '../extension/core/task-end.js';
import { asideRows } from '../extension/agent/aside-chat.js';
import { recordingResult } from '../extension/agent/recording-alert.js';
import { buildSession } from '../extension/core/session.js';
import { createAsideRecorder } from '../agent/aside-record.mjs';
import { callToken } from '../agent/task-text.mjs';
import { asideFiles } from './aside-files.mjs';
import { removeDir } from './agent-fakes.mjs';

const id = n => String(n).padStart(24, '0');
const maps = r => ({ own: [...r.own], claim: [...r.claim], missed: [...r.missed] });

test('a tab joins only when its address is this task’s alone and no more tabs show it than the task has', () => {
  const agent = (n, url) => ({ id: n, url, kind: 'agent' });
  const listed = [{ id: id(1), url: 'a' }, { id: id(2), url: 'b' }];
  assert.deepEqual(maps(matchTabs({ listed, open: [agent(5, 'a'), agent(6, 'c')] })), { own: [], claim: [[id(1), 5]], missed: [[id(2), 'gone']] });
  assert.deepEqual(maps(matchTabs({ listed, open: [agent(5, 'a'), agent(6, 'a')] })).missed, [[id(1), 'unsure'], [id(2), 'gone']]);
  assert.deepEqual(maps(matchTabs({ listed: [{ ...listed[0], shared: true }], open: [agent(5, 'a')] })), { own: [], claim: [], missed: [[id(1), 'unsure']] });
  const twins = [{ id: id(1), url: 'a' }, { id: id(2), url: 'a' }];
  assert.deepEqual(maps(matchTabs({ listed: twins, open: [agent(5, 'a'), agent(6, 'a')] })).claim, [[id(1), 5], [id(2), 6]]);
  for (const [kind, reason] of [['other', 'unsure'], ['removed', 'removed'], ['held', 'held']]) {
    assert.deepEqual(maps(matchTabs({ listed: [listed[0]], open: [{ id: 5, url: 'a', kind }] })), { own: [], claim: [], missed: [[id(1), reason]] });
  }
  // the person's tab at the task's address stays out beside the agent's own
  assert.deepEqual(maps(matchTabs({ listed: [listed[0]], open: [agent(5, 'a'), { id: 6, url: 'a', kind: 'other' }] })).claim, [[id(1), 5]]);
});

test('a recorded tab accounts for its row wherever it has been, once; a row Aside dropped takes no new tab', () => {
  const own = { id: 5, url: 'b', kind: 'own' };
  assert.deepEqual(maps(matchTabs({ listed: [{ id: id(1), url: 'a' }], open: [own], past: [{ id: 5, url: 'a' }] })), { own: [[id(1), 5]], claim: [], missed: [] });
  assert.deepEqual(maps(matchTabs({ listed: [{ id: id(1), url: 'b' }, { id: id(2), url: 'b' }], open: [own] })).missed, [[id(2), 'gone']]);
  assert.deepEqual(maps(matchTabs({ listed: [{ id: id(1), url: 'z' }], open: [own], seen: { [id(1)]: { tabId: 5 } } })), { own: [], claim: [], missed: [] });
  assert.deepEqual(maps(matchTabs({ listed: [{ id: id(1), url: 'a', dropped: true }], open: [{ id: 7, url: 'a', kind: 'agent' }] })).claim, []);
});

function world(answer = () => {}) {
  const w = { clock: 1e6, reply: { ok: true, tabs: [] }, tabs: [], groups: [{ id: 9, title: 'Agent Tabs' }, { id: 4, title: 'Work' }], claims: [], gaps: [], saved: [], allowed: true, connected: true };
  w.state = { sessionId: 's1', startedAt: 1e6, asideTask: 'taskMAIN01', startedBy: { agent: 'aside', via: 'page', callerKey: 'k' }, own: new Set([1]), before: new Set() };
  w.tabs.push({ id: 1, groupId: 9, url: 'https://a.test/' });
  w.finder = asideTabs(w.deps = {
    live: () => [w.state], edit: async (_, change) => { w.state = change(w.state); }, request: async m => { w.asked = m; return w.reply; },
    connected: () => w.connected, allowed: async () => w.allowed, openTabs: async () => w.tabs, groups: async () => w.groups,
    kindOf: (s, t) => s.own.has(t.id) ? 'own' : null, wasOpen: (s, t) => s.before.has(t.id),
    agentPage: () => false, excluded: url => url.includes('bank'), now: () => w.clock,
    claim: async (s, ids) => { w.claims.push(...ids); ids.forEach(i => s.own.add(i)); return ids.map(tabId => ({ tabId, outcome: 'added' })); },
    gap: async (_, gap) => { w.gaps.push(gap); return answer(gap); }, visited: async () => [], save: async (_, tabs) => w.saved.push(tabs),
  });
  return w;
}

test('a page that never answers, asleep in its tab, does not keep later tabs from being found', { timeout: 5000 }, async () => {
  const w = world(() => new Promise(() => {}));
  w.reply.tabs = [{ id: id(2), url: 'https://b.test/' }];
  w.tabs.push({ id: 2, groupId: 9, url: 'https://b.test/', frozen: true });
  w.finder.check('s1');
  w.finder.check('s1');
  await new Promise(done => setTimeout(done, 20));
  assert.deepEqual(w.claims, [2]);
  w.reply.tabs = [...w.reply.tabs, { id: id(3), url: 'https://c.test/' }];
  w.tabs.push({ id: 3, groupId: 9, url: 'https://c.test/' });
  w.finder.check('s1');
  await new Promise(done => setTimeout(done, 20));
  assert.deepEqual(w.claims, [2, 3]);
});

test('Stop waits for what a tab taken just before it still has to say', async () => {
  const said = [];
  const w = world(async ({ tabId }) => { await new Promise(done => setTimeout(done, 50)); said.push(tabId); });
  w.reply.tabs = [{ id: id(2), url: 'https://b.test/' }];
  w.tabs.push({ id: 2, groupId: 9, url: 'https://b.test/' });
  await w.finder.check('s1');
  assert.deepEqual([w.claims, said], [[2], []]);
  await w.finder.finish(w.state);
  assert.deepEqual(said, [2]);
});

test('Aside’s group is known by the task’s own first tab, in any window by its name, never by a tab the person had', async () => {
  const w = world();
  w.groups.push({ id: 12, title: 'Agent Tabs' });
  w.reply.tabs = [{ id: id(1), url: 'https://a.test' }, { id: id(2), url: 'https://b.test/x', helper: true }, { id: id(3), url: 'https://c.test/' }, { id: id(4), url: 'https://bank.test/' }];
  w.tabs.push({ id: 2, groupId: 12, url: 'https://b.test/x' }, { id: 3, groupId: 4, url: 'https://c.test/' });
  await w.finder.check('s1');
  assert.deepEqual(w.asked, { type: 'aside-record', tabs: true, session: 'taskMAIN01', from: 1e6, to: 1e6 });
  assert.deepEqual(w.claims, [2]);
  assert.deepEqual(w.gaps, [{ tabId: 2, early: false, from: 1e6, to: 1e6 }]);
  assert.equal(w.finder.missed(w.state), 0, 'an address may still be changing');
  w.clock += 6000;
  assert.equal(w.finder.missed(w.state), 0, 'counted only once a check has named it');
  await w.finder.check('s1');
  assert.equal(w.finder.missed(w.state), 1);
  assert.deepEqual(w.saved.at(-1), { recorded: 2, missed: [{ url: 'https://c.test/', reason: 'unsure', at: 1e6 }] });
  assert.ok(!JSON.stringify(w.state.asideTabs).includes('/x'), 'addresses are not kept');

  // a tab the task itself had open before the recording is one of its tabs too
  const earlier = world();
  earlier.state.before.add(2);
  earlier.tabs.push({ id: 2, groupId: 9, url: 'https://b.test/' }, { id: 3, groupId: -1, url: 'https://c.test/' });
  earlier.reply.tabs = [{ id: id(2), url: 'https://b.test/' }, { id: id(3), url: 'https://c.test/' }];
  await earlier.finder.check('s1');
  assert.deepEqual([earlier.claims, earlier.gaps[0].early], [[2], true]);

  const mine = world();
  mine.state.before.add(1);
  mine.tabs[0].groupId = 4;
  mine.tabs.push({ id: 3, groupId: 4, url: 'https://c.test/' });
  mine.reply.tabs = [{ id: id(3), url: 'https://c.test/' }];
  await mine.finder.check('s1');
  assert.deepEqual(mine.claims, [], 'a claimed tab of the person says nothing about the group it is in');
});

test('a group that gets its name after its first tab is known as Aside’s as soon as it has it', async () => {
  const soon = () => new Promise(done => setTimeout(done, 20)), w = world();
  w.state.own.clear();
  w.groups = [{ id: 9, title: '' }];
  Object.assign(w.state, await w.finder.begin({ id: 1, groupId: 9 }));
  w.finder.named();
  await soon();
  w.groups[0].title = 'Agent Tabs';
  await w.finder.check('s1');
  assert.deepEqual(w.state.asideTabs.home, { id: 9, title: 'Agent Tabs' });
  w.groups = [{ id: 12, title: '' }];
  w.tabs = [{ id: 2, groupId: 12, url: 'https://b.test/' }];
  w.reply.tabs = [{ id: id(2), url: 'https://b.test/' }];
  w.finder.changed(w.tabs[0]);
  await soon();
  assert.deepEqual(w.claims, [], 'a group without a name could be anyone’s');
  w.groups[0].title = 'Agent Tabs';
  w.finder.named();
  await soon();
  assert.deepEqual(w.claims, [2]);
});

test('a recording started without a page knows Aside’s group from the page that started it, gone or not', async () => {
  const w = world();
  w.state.own.clear();
  w.tabs = [{ id: 2, groupId: 9, url: 'https://b.test/' }];
  w.reply.tabs = [{ id: id(2), url: 'https://b.test/' }];
  Object.assign(w.state, await w.finder.begin({ id: 1, groupId: 9 }));
  await w.finder.check('s1');
  assert.deepEqual(w.claims, [2]);
  assert.deepEqual(await w.finder.begin({ id: 1, groupId: -1 }), {});
});

test('tabs closed in an earlier turn are not missed; one that closes before it is taken is; an unread list is said', async () => {
  const w = world();
  w.reply.tabs = [{ id: id(7), url: 'https://old.test/' }];
  await w.finder.check('s1');
  w.clock += 20000;
  w.reply.tabs = [{ id: id(7), url: 'https://old.test/' }, { id: id(8), url: 'https://quick.test/' }];
  await w.finder.check('s1');
  w.reply.tabs = [];
  await w.finder.check('s1');
  assert.deepEqual((await w.finder.finish(w.state)).missed, [{ url: 'https://quick.test/', reason: 'gone', at: 1020000 }]);
  for (const [change, unread] of [[w => { w.allowed = false; }, 'off'], [w => { w.connected = false; }, 'bridge'], [w => { w.reply = { ok: false, code: 'schema' }; }, 'layout'],
    [w => { w.reply = { ok: true, messages: [] }; }, 'old'], [w => { w.state.restartedAt = 1; }, 'restarted']]) {
    const x = world();
    change(x);
    const report = await x.finder.finish(x.state);
    assert.equal(report.unread, unread);
    assert.match(asideNotice(asideSummary({ asideReport: { tabs: report } })), /a missed tab cannot be ruled out/);
  }
  const last = world();
  last.tabs.push({ id: 2, groupId: 9, url: 'https://b.test/' });
  last.reply.tabs = [{ id: id(2), url: 'https://b.test/' }];
  assert.equal((await last.finder.finish(last.state)).missed[0].reason, 'late');
  assert.deepEqual(last.claims, [], 'Stop takes nothing more');
  w.state.asideTask = null;
  assert.equal(await w.finder.finish(w.state), null);
});

test('at Stop each tab says which agent had it and when, also one that was missed and one that moved on', async () => {
  const w = world(), helper = 'b'.repeat(24);
  const row = (n, url, ...by) => ({ id: id(n), url, by });
  w.reply.tabs = [row(1, 'https://a.test/', '')];
  await w.finder.check('s1');
  w.clock += 3000;
  w.tabs.push({ id: 2, groupId: 9, url: 'https://b.test/' });
  w.finder.changed({ id: 2, groupId: -1, url: 'https://b.test/' });
  w.clock += 700;
  w.reply.tabs = [row(1, 'https://a.test/', ''), row(2, 'https://b.test/', helper), row(3, 'https://lost.test/', helper, 'nonsense')];
  await w.finder.check('s1');
  w.clock += 5000;
  w.reply.tabs = [row(1, 'https://a.test/', '', helper), row(3, 'https://lost.test/', helper)];
  await w.finder.check('s1');
  w.clock += 5000;
  w.reply.tabs = [row(1, 'https://a.test/', '')];
  const { used, missed } = await w.finder.finish(w.state);
  assert.deepEqual(used, [
    { tabId: 1, spans: [{ by: '', from: 1e6 }, { by: helper, from: 1008700, to: 1008700 }] },
    { tabId: 2, spans: [{ by: helper, from: 1003000, to: 1003700 }] },
    { missed: 0, spans: [{ by: helper, from: 1003700, to: 1008700 }] },
  ]);
  assert.equal(missed.length, 1);
});

test('the notice names sites and reasons, blurred like other names, and says nothing for a complete recording', () => {
  const session = { asideReport: { tabs: { recorded: 3, missed: [{ url: 'https://shop.test/', reason: 'gone', at: 5, helper: true }, { url: 'https://me.test/', reason: 'unsure', at: 6 }] }, chat: { helpersMissing: 1, reply: 'missing' } } };
  const aside = asideSummary(session, s => s.replace('me.test', '[site]'));
  const said = recordingResult('stop', {}, { saved: true, recordingSummary: { tabs: 1, capturedTabs: 1, closedTabs: 0, aside } }).recordingAlert;
  assert.equal(said, '2 tabs of this Aside task are not recorded: shop.test, opened by a helper (not found among the open tabs); [site] (could not be told apart from another tab at the same address). ' +
    'Messages of 1 helper are not in this recording. The final reply did not arrive within three minutes of Stop and is not in this recording.');
  assert.equal(asideNotice(asideSummary({ asideReport: { tabs: { recorded: 3, missed: [] }, chat: { helpers: 1, reply: 'pending' } } })), '');
  assert.equal(asideNotice(asideSummary({})), '');
  assert.equal(studioAsideNotice(undefined), '');
  assert.match(studioAsideNotice({ tabs: { recorded: 1, missed: session.asideReport.tabs.missed, unread: 'layout' } }), /^Aside’s list of this task’s tabs could not be read/);
  assert.match(asideNotice({ chat: chatReport(undefined) }), /not in this recording: Aside’s task log is off in Offview Settings/);
  assert.match(asideNotice({ chat: chatReport({ code: 'schema' }) }), /the layout of Aside’s files is not one Offview knows/);
  assert.match(asideNotice({ chat: chatReport({ unknown: true }) }), /this task was not found/);
  assert.deepEqual(chatReport({ truncated: true, introTruncated: true }), {});
});

test('a missed tab is listed in Studio with its reason and counted apart', () => {
  const m = buildSession({ session: { id: 's', startedAt: 1, startedBy: { agent: 'aside' }, scope: { mode: 'tabs' } }, chunks: [], steps: [],
    tabs: [{ tabId: 2 ** 40, status: 'uncaptured', uncapturedReason: 'task_gone', url: 'https://shop.test/', firstSeen: 5 }] });
  assert.deepEqual(m.uncaptured.map(u => [u.host, u.label, u.at]), [['shop.test', 'Opened by the Aside task, not found among the open tabs', 5]]);
  assert.equal(m.accounting.taskMissed, 1);
  assert.equal(m.accounting.stoppedEarly, undefined);
});

function files(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-tabs-'));
  const aside = asideFiles(dir, options);
  t.after(() => { aside.close(); removeDir(dir); });
  const now = Date.now(), from = now - 60000;
  const rec = createAsideRecorder({ dbPath: path.join(dir, 'bayside.sqlite') });
  const tab = (session, target, url) => aside.state.prepare('INSERT INTO session_tabs (session_id, target_id, url) VALUES (?, ?, ?)').run(session, target, url);
  return { ...aside, dir, tab, from, now, run: o => rec.run({ from, to: Date.now() + 1000, session: 'taskMAIN01', ...o }) };
}

test('bridge: the task’s own list and its helpers’, never another task’s; a shared address is only marked', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c1' });
  f.session('helperTWO2', { parent: 'helperONE1', call: 'c2' });
  f.session('taskOTHER1');
  f.state.prepare('INSERT INTO sessions (id, parent_id, trigger) VALUES (?, ?, ?)').run('branchAAA1', 'taskMAIN01', '{"type":"user"}');
  f.tab('taskMAIN01', 'T1', 'https://a.test');
  f.tab('taskMAIN01', 'T0', 'chrome://newtab/');
  f.tab('helperTWO2', 'T2', 'https://b.test/');
  f.tab('branchAAA1', 'T4', 'https://branch.test/');
  f.tab('taskOTHER1', 'T3', 'https://a.test/');
  f.tab('taskOTHER1', 'T5', 'https://secret.test/');
  const r = await f.run({ tabs: true });
  assert.deepEqual(r.tabs.map(({ id, ...t }) => t), [{ url: 'https://a.test', by: [''], shared: true }, { url: 'https://b.test/', by: [callToken('c2')], helper: true }]);
  assert.ok(r.tabs.every(t => /^[a-f0-9]{24}$/.test(t.id)));
  assert.doesNotMatch(JSON.stringify(r), /secret|branch|T1|taskOTHER/);
  // a task that has done nothing since the recording started cannot have opened a new tab
  f.state.prepare('UPDATE sessions SET updated_at = 1').run();
  assert.equal((await f.run({ tabs: true })).tabs[0].shared, undefined);
  f.write('taskOTHER1', 'message', {});
  assert.equal((await f.run({ tabs: true })).tabs[0].shared, true);
  assert.equal((await f.run({ tabs: true, session: 'no' })).code, 'bad_request');
});

test('bridge: a tab of an earlier turn is idle until the task uses it; one attached to the chat is the person’s', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  const row = (target, ownership, source, updated) => f.state.prepare('INSERT INTO session_tabs (session_id, target_id, url, ownership, source, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('taskMAIN01', target, `https://${target.toLowerCase()}.test/`, ownership, source, updated);
  const before = Math.floor(f.from / 1000) - 5, since = Math.floor(f.from / 1000) + 5;
  row('OLD', 'owned', 'open_tab', before);
  row('NEW', 'owned', 'open_tab', since);
  row('POPUP', 'borrowed', 'popup', since);
  row('LENT', 'borrowed', 'attachment', since);
  row('LENTOLD', 'borrowed', 'attachment', before);
  const r = await f.run({ tabs: true });
  const at = (r, name) => r.tabs.find(t => t.url.includes(name));
  assert.deepEqual(r.tabs.map(({ id, by, ...t }) => t).sort((a, b) => a.url < b.url ? -1 : 1), [{ url: 'https://new.test/' }, { url: 'https://old.test/', idle: true }, { url: 'https://popup.test/', popup: true }]);
  assert.equal(r.lent, 1);
  assert.doesNotMatch(JSON.stringify(r), /lent\.test/i, 'the address of the person’s tab does not leave the bridge');
  f.state.prepare("UPDATE session_tabs SET updated_at = ? WHERE target_id = 'OLD'").run(since);
  assert.equal(at(await f.run({ tabs: true }), 'old').idle, undefined);
});

test('bridge: the tab Aside wrote to last is named, unless two share that second', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c1' });
  const row = (task, target, updated) => f.state.prepare('INSERT INTO session_tabs (session_id, target_id, url, updated_at) VALUES (?, ?, ?, ?)').run(task, target, `https://${target.toLowerCase()}.test/`, updated);
  const since = Math.floor(f.from / 1000) + 5, wrote = (target, at) => f.state.prepare('UPDATE session_tabs SET updated_at = ? WHERE target_id = ?').run(at, target);
  row('taskMAIN01', 'A', since + 2);
  row('taskMAIN01', 'B', since);
  row('helperONE1', 'C', since + 1);
  const last = async () => { const r = await f.run({ tabs: true }); return r.last && [r.tabs.find(x => x.id === r.last.id).url, r.last.at]; };
  assert.deepEqual(await last(), ['https://a.test/', (since + 2) * 1000]);
  wrote('C', since + 9);
  assert.deepEqual(await last(), ['https://c.test/', (since + 9) * 1000], 'a helper’s too');
  wrote('B', since + 9);
  assert.equal(await last(), undefined);
  f.state.prepare('UPDATE session_tabs SET updated_at = 1').run();
  assert.equal(await last(), undefined, 'nothing since the recording started');
});

test('the tab Aside wrote to last is passed on once it is a recorded tab', async () => {
  const w = world(), said = [];
  w.deps.worked = (...a) => said.push(a);
  w.reply.tabs = [{ id: id(1), url: 'https://a.test/' }, { id: id(2), url: 'https://missing.test/' }];
  w.reply.last = { id: id(1), at: 1e6 + 5 };
  await w.finder.check('s1');
  w.reply.last = { id: id(2), at: 1e6 + 9 };
  await w.finder.check('s1');
  delete w.reply.last;
  await w.finder.check('s1');
  assert.deepEqual(said, [[1, 1e6 + 5]]);
});

test('bridge: a helper’s message to its task is in the chat in its own words; the task’s to a helper is a step', async t => {
  const f = files(t);
  const send = (id, args) => f.agent(id, '', [{ id: 'm' + id, name: 'message_agent', arguments: args }]);
  f.session('taskMAIN01');
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c1' });
  f.turn('taskMAIN01');
  f.spawn('taskMAIN01', 'c1');
  const pause = () => new Promise(r => setTimeout(r, 3));
  send('helperONE1', { message: 'The page is\nabout domains.' });
  await pause();
  send('taskMAIN01', { to: 'helperONE1', message: 'Look once more' });
  await pause();
  send('helperONE1', { action: 'list' });
  const { messages } = await f.run({ detail: true, trace: true, linkCalls: true, report: true });
  const rows = asideRows(messages, false, 'aside').filter(m => m.trace?.tool === 'message_agent');
  assert.deepEqual(rows.map(m => [m.task, m.kind, m.text]), [[2, undefined, 'The page is\nabout domains.'], [1, 'action', 'Message to a helper: Look once more'], [2, 'action', 'Used message_agent']]);
});

// A helper of the task starts the recording. Its events are stored under parent/id. The task ended its
// turn to wait; a sibling was launched in the same turn, and another task works beside them.
async function helperRecords(t) {
  const f = files(t), pause = () => new Promise(r => setTimeout(r, 3)), at = n => f.from - 50000 + n;
  const call = id => ({ message: { role: 'assistant', content: [{ type: 'toolCall', id, name: 'subagent', arguments: { action: 'spawn' } }] } });
  f.session('taskMAIN01');
  f.session('helperSIB1', { parent: 'taskMAIN01', call: 'c1' });
  f.session('helperREC2', { parent: 'taskMAIN01', call: 'c2' });
  f.session('taskOTHER1');
  f.person('taskMAIN01', 'An earlier request', at(0));
  f.write('taskMAIN01', 'turnStart', {}, at(1));
  f.write('taskMAIN01', 'turnEnd', {}, at(2));
  f.person('taskMAIN01', 'Compare two shops and record it', at(10));
  f.write('taskMAIN01', 'turnStart', {}, at(11));
  f.agent('taskMAIN01', 'I will send two helpers', [], at(12));
  f.write('taskMAIN01', 'message', call('c1'), at(13));
  f.write('taskMAIN01', 'message', call('c2'), at(14));
  f.write('taskMAIN01', 'turnEnd', {}, at(14));
  const sib = 'taskMAIN01/helperSIB1', rec = 'taskMAIN01/helperREC2';
  for (const id of [sib, rec]) { f.person(id, 'Look at one shop', at(20)); f.write(id, 'turnStart', {}, at(21)); f.agent(id, 'Before Record', [], at(22)); }
  f.agent(rec, 'Looking at shop two');
  await pause();
  f.agent(sib, 'Looking at shop one');
  f.agent('taskOTHER1', 'Another task');
  await pause();
  f.spawn(rec, 'c3');
  f.session('helperSUB3', { parent: 'helperREC2', call: 'c3' });
  f.turn(rec + '/helperSUB3');
  f.agent(rec + '/helperSUB3', 'Reading reviews');
  const read = o => f.run({ session: 'helperREC2', detail: true, trace: true, linkCalls: true, parts: true, ...o });
  return { ...f, sib, rec, sub: rec + '/helperSUB3', pause, read };
}

test('bridge: a recording that a helper started has the whole task: the request, the main task, every helper and tab', async t => {
  const f = await helperRecords(t);
  const said = r => asideRows(r.messages, false, 'aside').filter(m => m.kind !== 'action').map(m => [m.task, m.text]);
  const whole = [[1, 'Compare two shops and record it'], [1, 'I will send two helpers'], [3, 'Looking at shop two'], [2, 'Looking at shop one'], [4, 'Reading reviews']];
  const live = await f.read({ since: f.from, live: true }), stop = await f.read({ report: true });
  assert.deepEqual(said(live), whole);
  assert.deepEqual(said(stop), whole, 'Stop gives every agent the number the checkpoints gave it');
  for (const r of [live, stop]) {
    assert.deepEqual(r.agents.map(a => [a.id, a.parentId, a.title]), [[1, null, 'Task taskMAIN01'], [2, 1, 'Task helperSIB1'], [3, 1, 'Task helperREC2'], [4, 3, 'Task helperSUB3']]);
    assert.deepEqual(r.messages.filter(m => m.trace?.tool === 'subagent').map(m => [m.task, m.trace.call]), [[1, callToken('c1')], [1, callToken('c2')], [3, callToken('c3')]]);
  }
  assert.deepEqual(stop.helpers, { read: 3, missing: 0, working: true });
  assert.equal(stop.unknown, undefined);
  assert.doesNotMatch(JSON.stringify([live, stop]), /Another task|An earlier request|Before Record|taskOTHER/);
  f.tab('taskMAIN01', 'T1', 'https://main.test/');
  f.tab('helperSIB1', 'T2', 'https://one.test/');
  f.tab('helperREC2', 'T3', 'https://two.test/');
  f.tab('helperSUB3', 'T4', 'https://reviews.test/');
  f.tab('taskOTHER1', 'T5', 'https://other.test/');
  assert.deepEqual((await f.read({ tabs: true })).tabs.map(t => [t.url, t.by[0]]).sort(), [['https://main.test/', ''], ['https://one.test/', callToken('c1')], ['https://reviews.test/', callToken('c3')], ['https://two.test/', callToken('c2')]]);
  assert.equal((await f.read({ session: 'taskNONE99', report: true })).unknown, true);
});

test('bridge: Stop by the helper that records waits for the others, not for itself; a forgotten Stop waits for all', async t => {
  const f = await helperRecords(t);
  const turn = async () => (await f.read({ turn: true })).turn;
  assert.equal((await turn()).helpers, 2);
  f.turn(f.sib, false);
  f.turn(f.sub, false);
  const alone = await turn();
  assert.equal(alone.state, 'running', 'the task goes on while the recording helper works');
  assert.equal(mustWait(alone), false);
  assert.equal(taskEnded(alone, f.from, Date.now() + 120000), false);
  const to = Date.now();
  await f.pause();
  f.agent(f.rec, 'Shop two is cheaper');
  f.agent('taskMAIN01', 'Not the closing reply');
  const at = f.turn(f.rec, false);
  assert.deepEqual(await turn(), { state: 'ended', at });
  assert.equal(taskEnded(await turn(), f.from, at + 60000), true);
  const known = (await f.read({ report: true })).agents;
  const tail = await f.read({ to, tailTo: Date.now() });
  assert.deepEqual([tail.done, tail.messages.map(m => [m.text, m.task, m.actor.id, m.actor.parentId])], [true, [['Shop two is cheaper', 3, 3, 1]]]);
  const session = { id: 's', startedAt: f.from, endedAt: to, stopReason: 'agent', agents: known, startedBy: { agent: 'aside', via: 'page', callerKey: 'k' } };
  const kept = [];
  const bridge = { connected: () => true, asideRequest: async () => structuredClone(tail) };
  let saved;
  await withConsent(async () => { saved = await recordAside(session, bridge, async o => { kept.push(o); return { ok: true, added: o.rows.length }; }, 'helperREC2', { tail: true }); });
  assert.equal(saved.reply, 'saved');
  assert.deepEqual(kept.map(o => [o.agents, o.rows.map(r => [r.text, r.task, r.actor.call])]), [[undefined, [['Shop two is cheaper', 3, callToken('c2')]]]]);
});

test('bridge: a helper that records is found by its key alone, and a second recording of the same task is told', async t => {
  const f = await helperRecords(t), extensionId = 'a'.repeat(32);
  f.result(f.rec, 'open', 'repl', { content: [{ type: 'text', text: `chrome-extension://${extensionId}/agent.html?cmd=open&key=secret-key` }] });
  const keyed = await f.read({ session: undefined, key: 'secret-key', extensionId, report: true });
  assert.deepEqual(keyed.agents.map(a => a.id), [1, 2, 3, 4]);
  assert.ok(keyed.messages.some(m => m.task === 3 && m.text === 'Looking at shop two'));
  const child = async (session, ...activeParents) => (await f.read({ session, activeParents })).child;
  assert.equal(await child('helperSIB1', 'helperREC2'), true);
  assert.equal(await child('helperSUB3', 'taskMAIN01'), true);
  const same = async (session, ...activeParents) => (await f.read({ session, activeParents })).same;
  assert.deepEqual(await same('taskMAIN01', 'helperREC2', 'taskOTHER1'), ['helperREC2'], 'the main task, while its helper records');
  assert.deepEqual(await same('helperREC2', 'helperREC2'), ['helperREC2'], 'the same helper with another key');
  assert.equal(await same('taskOTHER1', 'helperREC2'), undefined);
  assert.equal(await child('taskOTHER1', 'helperREC2'), false);
  assert.equal(await child('helperSIB1', 'taskOTHER1'), false);
});

test('bridge: when Aside takes its files in the middle of a read, the answer is whole or none', async t => {
  const f = await helperRecords(t);
  const o = { from: f.from, to: Date.now() + 1000, session: 'helperREC2', detail: true, trace: true, linkCalls: true, parts: true };
  for (const [read, atLeast] of [[{ report: true }, 20], [{ since: f.from, live: true }, 10], [{ tabs: true }, 5], [{ turn: true }, 3]]) {
    let left = Infinity, count = 0;
    const taken = () => { count++; if (left-- === 0) throw Object.assign(new Error('database is locked'), { errcode: 5 }); };
    class Taken extends DatabaseSync {
      prepare(sql) {
        const stmt = super.prepare(sql);
        const run = name => (...args) => { taken(); return stmt[name](...args); };
        return { get: run('get'), all: run('all'), iterate: run('iterate') };
      }
    }
    const ask = () => createAsideRecorder({ dbPath: path.join(f.dir, 'bayside.sqlite'), sqlite: { DatabaseSync: Taken } }).run({ ...o, ...read });
    const whole = await ask(), steps = count;
    assert.ok(whole.ok && steps > atLeast, `${JSON.stringify(read)}: ${steps} steps`);
    let refused = 0;
    for (let n = 0; n < steps; n++) {
      left = n;
      const r = await ask();
      if (r.ok && !r.turn?.unsure) assert.deepEqual(r, whole, `${JSON.stringify(read)}, taken at step ${n}`);
      else if (!r.ok) { assert.ok(['busy', 'error'].includes(r.code), `${JSON.stringify(read)}, taken at step ${n}: ${r.code}`); refused++; }   // both are asked again
    }
    assert.ok(refused > 0);
  }
});

test('Start: a task that is recorded already is found though Aside is busy at first; no answer is not a no', async () => {
  const ask = async (...answers) => {
    const asked = [];
    const r = await sameTask({ asideRequest: async m => { asked.push(m); const a = answers.length > 1 ? answers.shift() : answers[0]; if (a instanceof Error) throw a; return a; } }, 'taskMAIN01', ['helperREC2']);
    return [r, asked.length];
  };
  const yes = { ok: true, child: false, same: ['helperREC2'] };
  assert.deepEqual(await ask({ ok: false, code: 'busy' }, new Error('no answer'), yes), [yes, 3]);
  assert.deepEqual(await ask({ ok: false, code: 'schema' }), [null, 1]);
  assert.deepEqual(await ask({ ok: false, code: 'slow' }), [null, 3]);
});

test('bridge: a helper whose events are under its own id alone still records its whole task', async t => {
  const f = files(t), read = o => f.run({ session: 'helperONE1', detail: true, trace: true, linkCalls: true, parts: true, ...o });
  const at = f.from - 900;
  f.session('taskMAIN01');
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c1' });
  f.person('taskMAIN01', 'Record both shops', at);
  f.write('taskMAIN01', 'turnStart', {}, at + 1);
  f.write('taskMAIN01', 'message', { message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'subagent', arguments: { action: 'spawn' } }] } }, at + 2);
  f.turn('helperONE1');
  f.agent('helperONE1', 'Looking');
  f.agent('taskMAIN01', 'Waiting');
  f.tab('taskMAIN01', 'T1', 'https://main.test/');
  for (const o of [{ since: f.from, live: true }, { report: true }]) {
    const rows = asideRows((await read(o)).messages, false, 'aside').filter(m => m.kind !== 'action');
    assert.deepEqual(rows.map(m => [m.task, m.text]).sort(), [[1, 'Record both shops'], [1, 'Waiting'], [2, 'Looking']]);
  }
  assert.deepEqual((await read({ tabs: true })).tabs.map(t => t.url), ['https://main.test/']);
  assert.deepEqual((await read({ turn: true })).turn.helpers, undefined);
  const to = Date.now();
  await new Promise(r => setTimeout(r, 5));
  f.agent('helperONE1', 'Done here');
  f.turn('helperONE1', false);
  assert.deepEqual((await read({ to, tailTo: Date.now() })).messages.map(m => [m.task, m.text]), [[2, 'Done here']]);
});

test('bridge: a helper launched in an earlier turn counts when it was still at work at Record', async t => {
  const f = files(t), at = n => f.from - 9000 + n;
  const call = id => ({ message: { role: 'assistant', content: [{ type: 'toolCall', id, name: 'subagent', arguments: { action: 'spawn' } }] } });
  f.session('taskMAIN01');
  for (const [n, id] of ['helperBUSY1', 'helperDONE2'].entries()) {
    f.session(id, { parent: 'taskMAIN01', call: id });
    f.write('taskMAIN01', 'message', call(id), at(n));
    f.write('taskMAIN01/' + id, 'turnStart', {}, at(10));
  }
  f.write('taskMAIN01/helperDONE2', 'turnEnd', {}, at(20));
  f.write('taskMAIN01', 'turnEnd', {}, at(30));
  f.write('taskMAIN01', 'turnStart', {}, at(40));
  for (const id of ['helperBUSY1', 'helperDONE2']) f.agent('taskMAIN01/' + id, id);
  for (const o of [{ since: f.from, live: true }, { report: true }]) {
    const r = await f.run({ detail: true, trace: true, linkCalls: true, parts: true, ...o });
    assert.deepEqual(asideRows(r.messages, false, 'aside').filter(m => m.actor).map(m => [m.task, m.text]), [[2, 'helperBUSY1']]);
  }
});

test('bridge: while Aside holds its list, a helper’s recording is asked for again, never read as another task', async t => {
  const f = await helperRecords(t);
  f.state.exec('PRAGMA journal_mode = DELETE');
  f.state.exec('BEGIN EXCLUSIVE');
  for (const o of [{ since: f.from, live: true }, { report: true }, { turn: true }, { tabs: true }]) assert.equal((await f.read(o)).code, 'busy');
  f.state.exec('COMMIT');
  assert.equal((await f.read({ report: true })).agents.length, 4);
});

test('an idle tab is neither taken nor missed, and leaves a tab at its address in doubt', () => {
  const agent = (n, url) => ({ id: n, url, kind: 'agent' });
  assert.deepEqual(maps(matchTabs({ listed: [{ id: id(1), url: 'a', idle: true }], open: [agent(5, 'a')] })), { own: [], claim: [], missed: [] });
  assert.deepEqual(maps(matchTabs({ listed: [{ id: id(1), url: 'a', idle: true }, { id: id(2), url: 'a' }], open: [agent(5, 'a'), agent(6, 'a')] })), { own: [], claim: [], missed: [[id(2), 'unsure']] });
  assert.deepEqual(maps(matchTabs({ listed: [{ id: id(1), url: 'a', idle: true }], open: [{ id: 5, url: 'a', kind: 'own' }] })).own, [[id(1), 5]]);
});

test('after a slow look the next one waits, unless a command asks; a read that took too long is said', async () => {
  const w = world();
  const slow = w.reply;
  let looks = 0;
  Object.defineProperty(w, 'reply', { get: () => { looks++; w.clock += 2000; return slow; } });
  await w.finder.check('s1');
  await w.finder.check('s1');
  assert.equal(looks, 1);
  await w.finder.check('s1', true);
  assert.equal(looks, 2);
  const [quiet, asked] = [w.finder.check('s1', true).then(() => w.finder.check('s1')), w.finder.check('s1', true)];
  await Promise.all([quiet, asked]);
  assert.equal(looks, 4, 'a command that joins a look gets one of its own');
  w.clock += 4100;
  await w.finder.check('s1');
  assert.equal(looks, 5);
  const late = world();
  late.reply = { ok: false, code: 'slow' };
  assert.match(asideNotice(asideSummary({ asideReport: { tabs: await late.finder.finish(late.state) } })), /took too long to read/);
  assert.match(asideNotice({ chat: chatReport({ code: 'slow' }, 5000) }), /^The Aside chat after .* is not in this recording: Aside’s files took too long to read/);
  assert.match(asideNotice({ chat: chatReport({ code: 'bridge' }) }), /^The Aside chat is not in this recording: the Offview bridge did not answer/);
});

test('bridge: a list it does not know is said, not guessed', async t => {
  const f = files(t, { tabs: false });
  f.session('taskMAIN01');
  assert.equal((await f.run({ tabs: true })).code, 'schema');
  f.close();   // Windows deletes no file that is open
  fs.rmSync(path.join(f.dir, 'state.db'));
  assert.deepEqual(await f.run({ tabs: true }), { messages: [], ok: false, code: 'no_file' });
});

test('bridge: a turn that ended to wait for a helper is still running until the helper’s ends', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c1' });
  f.turn('taskMAIN01');
  f.turn('taskMAIN01/helperONE1');
  const main = f.turn('taskMAIN01', false);
  assert.deepEqual((await f.run({ turn: true })).turn.state, 'running');
  f.write('taskMAIN01/helperONE1', 'turnEnd', {}, main + 500);
  assert.deepEqual((await f.run({ turn: true, to: main + 900 })).turn, { state: 'ended', at: main + 500 });
  f.write('taskMAIN01/helperONE1', 'turnStart', {}, main + 600);
  assert.equal((await f.run({ turn: true, to: main + 1000 })).turn.state, 'running');
  assert.equal((await f.run({ turn: true, to: main + 11 * 60000 })).turn.state, 'ended', 'a helper silent for ten minutes holds nothing up');
});

test('bridge: helpers are read between checkpoints under stable numbers, and Stop says which it could not read', async t => {
  const f = files(t);
  const read = o => f.run({ detail: true, trace: true, linkCalls: true, ...o });
  f.session('taskMAIN01');
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c|1' });
  f.session('helperTWO2', { parent: 'helperONE1', call: 'c2' });
  f.session('helperOLD3', { parent: 'taskMAIN01', call: 'earlier' });
  f.spawn('taskMAIN01', 'c|1');
  f.agent('helperONE1', 'One');
  f.agent('helperOLD3', 'Not launched here');
  const said = r => r.messages.filter(m => m.actor && !m.trace).map(m => [m.task, m.actor.parentId, m.text]);
  assert.deepEqual(said(await read({ since: f.from, live: true })), [[2, 1, 'One']]);
  await new Promise(r => setTimeout(r, 5));
  f.spawn('helperONE1', 'c2');
  f.agent('helperTWO2', 'Two');
  const live = await read({ since: f.from, live: true });
  assert.deepEqual(said(live), [[2, 1, 'One'], [3, 2, 'Two']]);
  assert.deepEqual(asideRows(live.messages, false, 'aside', true).filter(m => m.actor && !m.trace).map(m => m.text), ['One', 'Two']);
  assert.deepEqual(asideRows(live.messages.filter(m => m.actor), false, 'aside'), [], 'without its launch only a checkpoint is believed');
  assert.deepEqual((await read({ report: true })).helpers, { read: 2, missing: 1 });
  f.turn('helperTWO2');
  assert.equal((await read({ report: true })).helpers.working, true);
  assert.equal((await read({ report: true, session: 'taskNONE99' })).unknown, true);
});

test('bridge: a helper launched just before Record is read between checkpoints, from Record on', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c1' });
  f.session('helperOLD2', { parent: 'taskMAIN01', call: 'c0' });
  const call = id => ({ message: { role: 'assistant', content: [{ type: 'toolCall', id, name: 'subagent', arguments: { action: 'spawn' } }] } });
  f.write('taskMAIN01', 'message', call('c0'), f.from - 900);
  f.write('taskMAIN01', 'turnEnd', {}, f.from - 800);
  f.write('taskMAIN01', 'turnStart', {}, f.from - 500);
  f.write('taskMAIN01', 'message', call('c1'), f.from - 400);
  f.agent('helperONE1', 'Too early', [], f.from - 300);
  f.agent('helperONE1', 'Still going', [], f.from + 300);
  f.agent('helperOLD2', 'An earlier turn’s helper', [], f.from + 300);
  const r = await f.run({ detail: true, trace: true, linkCalls: true, since: f.from, live: true });
  assert.deepEqual(r.messages.filter(m => m.actor).map(m => m.text), ['Still going']);
});

test('bridge: an attachment leaves a mark, and the account that has the task is the one read', async t => {
  const first = files(t), second = files(t);
  second.person('taskMAIN01', [{ type: 'text', text: 'Use these' }, { type: 'image' }, { type: 'image' }, { type: 'file' }]);
  second.person('taskMAIN01', [{ type: 'image' }]);
  const rec = createAsideRecorder({ dbPaths: () => [first.dir, second.dir].map(d => path.join(d, 'bayside.sqlite')) });
  const r = await rec.run({ from: first.from, to: Date.now(), session: 'taskMAIN01', detail: true });
  assert.deepEqual(r.messages.map(m => m.text), ['Use these\n[2 images and 1 file attached]', '[1 image attached]']);
});

test('Stop never deletes what a checkpoint saved and Stop could not read; a failed read is asked again', async () => {
  const kept = [];
  globalThis.navigator ??= {};
  const session = { id: 's1', startedAt: 1000, endedAt: 9000, stopReason: 'agent', asideChat: true, startedBy: { agent: 'aside', via: 'page', callerKey: 'k' } };
  const main = (at, text) => ({ role: 'agent', text, at, task: 1 });
  const ask = async reply => {
    const bridge = { connected: () => true, asideRequest: async () => { if (reply instanceof Error) throw reply; return reply; } };
    return recordAside(session, bridge, async o => { kept.push(o.reconcileAside); return { ok: true, added: o.rows.length }; }, 'taskMAIN01');
  };
  await withConsent(async () => {
    await ask({ ok: true, messages: [main(5000, 'late')], truncated: true });
    const covered = kept.pop();
    assert.deepEqual([covered({ ts: 4000 }), covered({ ts: 5000 }), covered({ ts: 6000, actor: {} })], [false, true, false]);
    await ask({ ok: true, messages: [main(5000, 'all')], helpers: { read: 1, missing: 1 } });
    assert.deepEqual([kept.at(-1)({ ts: 4000 }), kept.pop()({ ts: 4000, actor: {} })], [true, false]);
    await ask({ ok: true, messages: [main(5000, 'all')] });
    assert.equal(kept.pop(), true);
    assert.deepEqual(await ask(new Error('gone')), { code: 'bridge', pending: false, retry: true });
    assert.equal((await ask({ ok: false, code: 'schema' })).retry, undefined);
    const closing = async (messages, done = true) => {
      const bridge = { connected: () => true, asideRequest: async () => ({ ok: true, messages, done }) };
      return (await recordAside(session, bridge, async () => ({ ok: true }), 'taskMAIN01', { tail: true })).reply;
    };
    assert.deepEqual([await closing([main(9500, 'All done')]), await closing([]), await closing([], false)], ['saved', 'none', 'missing'], 'a turn that ended without a word left nothing out');
  });
});

test('the closing reply is saved while the answer to an earlier question is awaited; an answer that never ends is named', () => withConsent(async () => {
  const stop = Date.now() - 20000, said = (at, text) => ({ role: 'agent', text, at: stop + at, task: 1 });
  const messages = [said(3000, 'Result: done'), said(7000, 'The tide page')];
  const read = async (reply, endedAt = stop) => {
    const session = { id: 's1', startedAt: endedAt - 60000, endedAt, stopReason: 'agent', asideChat: true, startedBy: { agent: 'aside', via: 'page', callerKey: 'k' } };
    const rows = [], bridge = { connected: () => true, asideRequest: async () => ({ ok: true, messages, ...reply }) };
    const r = await recordAside(session, bridge, async o => { rows.push(...o.rows.map(x => x.text)); return { ok: true, added: o.rows.length }; }, 'taskMAIN01', { tail: true });
    return { ...r, rows };
  };
  const waiting = await read({ done: false, closedAt: stop + 3010 });
  assert.deepEqual([waiting.pending, waiting.rows], [true, ['Result: done']], 'only turns that ended');
  const closed = await read({ done: true });
  assert.deepEqual([!!closed.pending, closed.reply, closed.rows], [false, 'saved', ['Result: done', 'The tide page']]);
  assert.deepEqual([(await read({ done: false })).pending, (await read({ done: false })).rows], [true, []]);
  const over = Date.now() - 200000;
  const late = await read({ done: false, closedAt: over + 3010, messages: [{ role: 'agent', text: 'Result: done', at: over + 3000, task: 1 }] }, over);
  assert.deepEqual([!!late.pending, late.reply, late.rows], [false, 'unanswered', ['Result: done']]);
  assert.match(asideNotice({ chat: { reply: 'unanswered' } }), /answer to a message sent before Stop was not finished within three minutes/);
}));

test('Stop waits when no answer came in time, and not when there can never be one', () => withConsent(async () => {
  const ask = answer => asideTurn({ connected: () => true, asideRequest: async () => { if (answer instanceof Error) throw answer; return answer; } }, 1000, 'taskMAIN01', true);
  for (const answer of [new Error('The bridge did not answer'), { ok: false, code: 'slow' }, { ok: false, code: 'late' }, { ok: false, code: 'busy' }, { ok: false, code: 'error' }]) {
    const turn = await ask(answer);
    assert.equal(mustWait(turn), true, String(answer.code || answer));
    assert.equal(taskEnded(turn, 1000, 9e6), false);
  }
  for (const code of ['no_file', 'schema', 'no_sqlite', 'unlinked']) assert.equal(await ask({ ok: false, code }), null, code);
  assert.equal(mustWait(await ask({ ok: true, turn: { state: 'running', at: 1000 } })), false);
  assert.equal(mustWait(await ask({ ok: true, turn: { state: 'running', at: 1000, helpers: 1 } })), true);
  // the bridge's own connection is gone: a new one is asked
  const before = globalThis.chrome, away = { connected: () => false, asideRequest: () => assert.fail('not connected') };
  const heard = [], port = { disconnect() {}, onDisconnect: { addListener() {} }, onMessage: { addListener: f => heard.push(f) },
    postMessage: m => heard[0]({ type: 'aside-record', id: m.id, ok: true, turn: { state: 'running', at: 1000, helpers: 2 } }) };
  globalThis.chrome = { runtime: { connectNative: () => port } };
  try {
    assert.equal((await asideTurn(away, 1000, 'taskMAIN01', true)).helpers, 2);
    globalThis.chrome.runtime.connectNative = () => { throw new Error('no host'); };
    assert.equal(mustWait(await asideTurn(away, 1000, 'taskMAIN01', true)), true);
  } finally { globalThis.chrome = before; }
}));

// The consent record as Settings writes it, in the storage the module falls back to.
async function withConsent(run) {
  const store = new Map([['consent', { enabled: true, asideChat: true, asideDetail: true }]]);
  const request = result => { const r = {}; queueMicrotask(() => r.onsuccess?.({ target: { result } })); r.result = result; return r; };
  const db = { transaction: () => ({ objectStore: () => ({ get: k => request(store.get(k) ?? [...store.values()][0]) }) }), createObjectStore() {} };
  const before = globalThis.indexedDB;
  globalThis.indexedDB = { open: () => request(db) };
  try { await run(); } finally { globalThis.indexedDB = before; }
}
