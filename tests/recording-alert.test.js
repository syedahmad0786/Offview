import test from 'node:test';
import assert from 'node:assert/strict';
import { recordingResult } from '../extension/agent/recording-alert.js';
import { configureAgent } from '../agent/install-agents.mjs';
import { createRouter } from '../extension/agent/router.js';
import { fakeDeps } from './agent-fakes.mjs';

const tab = { tabId: 7, state: 'ok', lastWriteAt: 12, pageReady: true };
const live = { state: 'ok', tabs: [tab] };
const alert = (result, args = { check: 'pages' }) => recordingResult('health', args, result).recordingAlert;

test('live status keeps health advice and gaps alongside the refreshed counts exactly once', () => {
  const tabCounts = { tabs: 3, capturedTabs: 1, closedTabs: 0, readyTabs: 1, unreadyTabs: 2 };
  for (const problem of [{ tabs: [{ state: 'write_failed' }] }, { tabs: [{ state: 'stale' }] }, { gaps: [{ reason: 'stale' }] }]) {
    const recordingAlert = alert({ ...live, ...problem, tabCounts });
    const status = recordingResult('status', {}, { recording: true, last: { recording: true, ...tabCounts }, recordingAlert });
    assert.match(recordingAlert, /Check storage|reconnection|gap/);
    assert.equal(status.recordingAlert, recordingAlert);
    assert.equal(status.recordingAlert.match(/1 of 3/g).length, 1);
  }
});

test('historical step batches and repeated snapshots cannot inflate saved tab coverage', async () => {
  const { db, deps } = fakeDeps();
  const router = createRouter(deps);
  const run = async cmd => (await router.handle({ cmd, args: { sessionKey: 'owner' } }, { via: 'native' })).result;
  const { sessionId } = await run('start');
  Object.assign(db.sessions.get(sessionId), { indexedReplay: true, tabCount: 20, capturedTabs: 15 });
  db.tabs.set(sessionId, Array.from({ length: 20 }, (_, i) => ({ tabId: i, status: i < 5 ? 'closed' : 'live' })));
  deps.getReplayPages = async () => [
    ...Array.from({ length: 19 }, (_, i) => ({ tabId: i % 8, firstFull: 5100 + i })),
    { tabId: 9, firstFull: Infinity }, { tabId: 11, firstFull: null }, { tabId: 22, firstFull: 5800 },
  ];
  const stop = await run('stop');
  assert.equal(db.sessions.get(sessionId).capturedTabs, 15);
  const status = await run('status');
  const show = await run('recording.get');
  for (const summary of [stop.recordingSummary, status.last, show.recording]) {
    assert.deepEqual([summary.tabs, summary.capturedTabs, summary.closedTabs], [20, 8, 5]);
  }
  assert.match(recordingResult('stop', {}, stop).recordingAlert, /8 of 20 observed tabs\. 12 without a snapshot/);
  deps.getReplayPages = async () => { throw new Error('unavailable'); };
  const unknown = await run('status');
  assert.equal(unknown.last.capturedTabs, null);
  assert.match(recordingResult('status', {}, unknown).recordingAlert, /unverified/);
});

test('activity checks need the expected task pages and saved activity, not a green session or a helper reply', () => {
  assert.equal(alert(live), undefined);
  assert.match(alert(null), /unverified/);
  assert.match(alert({ ...live, tabs: [] }), /No task page/);
  assert.match(alert(live, { check: 'pages', tabIds: [7, 9] }), /missing/);
  assert.match(alert(live, { check: 'delegated' }), /unverified/);
  assert.match(alert(live, { check: 'delegated', tabIds: [9] }), /unverified/);
  assert.match(alert({ ...live, tabs: [{ ...tab, pageReady: false }] }), /unverified/);
  assert.match(alert({ ...live, tabs: [{ tabId: 7, state: 'ok', lastWriteAt: 12 }] }), /unverified/);
  for (const state of ['stale', 'write_failed', 'blank', 'excluded', 'unsupported', 'not_attached', 'loading', 'discarded']) {
    assert.ok(alert({ ...live, tabs: [tab, { tabId: 8, state }] }), state);
  }
  const gap = { reason: 'no_task_tabs', from: 1, to: 9, message: 'must not echo' };
  assert.match(alert({ ...live, gaps: [gap] }), /gap/);
  assert.match(alert({ ...live, state: 'degraded', problems: [{ code: gap.reason }] }), /No task page/);
  for (const cmd of ['status', 'stop', 'recording.get']) {
    const msg = recordingResult(cmd, {}, { pageGap: gap }).recordingAlert;
    assert.match(msg, /gap/);
    assert.doesNotMatch(msg, /must not echo/);
  }
});

test('helper claims must have saved pages and receipts never reveal private values', () => {
  const done = { issued: 2, claimed: 2, captured: 2, pending: 0, pages: 3, pendingPages: 0 };
  const check = value => recordingResult('delegations', {}, value).recordingAlert;
  assert.equal(check(done), undefined);
  for (const patch of [{ issued: 0 }, { claimed: 1 }, { captured: 1 }, { pending: 1 }, { pendingPages: 1 }, { pages: 1 }]) {
    const msg = check({ ...done, ...patch, private: 'do-not-forward' });
    assert.match(msg, /Delegated page coverage is unverified/);
    assert.doesNotMatch(msg, /do-not-forward/);
  }
});

test('a successful Stop or a file is not proof of task coverage', () => {
  const complete = { status: 'done', video: { path: 'private' }, sop: { path: 'private' }, sidecar: { path: 'private' } };
  const check = (walkthrough, capturedTabs = 1, interactions = 1) => recordingResult('stop', { presentation: 'plain' },
    { recording: false, walkthrough, recordingSummary: { capturedTabs, interactions } }).recordingAlert;
  assert.equal(check(complete), undefined);
  assert.match(check(complete, 0), /No captured/);
  assert.match(check(complete, 1, 0), /read-only/);
  assert.match(check({ ...complete, partial: true }), /incomplete/);
  assert.match(check({ ...complete, video: null }), /No video/);
  assert.match(check({ ...complete, sidecar: null }), /missing/);
  assert.match(check({ skipped: 'private' }), /No video/);
  assert.match(check({ status: 'failed' }), /No video/);
  assert.equal(check({ status: 'done', delivery: 'download', video: { name: 'file' }, sop: { markdown: 'guide' } }), undefined);
});

test('Stop and the same terminal job distinguish held images from omitted work', () => {
  const held = [[600, 733], [2800, 2867], [5000, 5400], [7267, 7333]].map(([outFromMs, outToMs]) => ({ outFromMs, outToMs }));
  const job = { status: 'done', video: { path: 'movie' }, sop: { path: 'guide' }, sidecar: { path: 'map' }, held, omitted: [] };
  const expected = 'The video held the last verified image 4 times while pages loaded (666 ms total).';
  assert.equal(recordingResult('stop', {}, { walkthrough: job }).recordingAlert, expected);
  for (const cmd of ['media.direct', 'media.job']) {
    assert.equal(recordingResult(cmd, {}, job).recordingAlert, expected);
    assert.equal(recordingResult(cmd, {}, { ...job, held: [] }).recordingAlert, undefined);
    assert.equal(recordingResult(cmd, {}, { ...job, status: 'rendering' }).recordingAlert, undefined);
    const mixed = recordingResult(cmd, {}, { ...job, omitted: [{ outFromMs: 9000, outToMs: 9600 }] });
    assert.match(mixed.recordingAlert, /omitted/);
    assert.ok(mixed.recordingAlert.includes(expected));
  }
});

test('the installed Aside skill leaves recording to the main task and names every loss', () => {
  const skill = configureAgent('aside', null, null);
  assert.match(skill, /If you are a subagent, make neither call/);
  assert.match(skill, /Start, before any other work/);
  assert.match(skill, /If work had already begun, say that it is not in the recording/);
  assert.match(skill, /On an error, say that nothing is recorded, and why/);
  assert.match(skill, /Already recording this task\? Go on with that recording and run nothing/);
  assert.match(skill, /Never call a recording complete when something is missing/);
  assert.match(skill, /`waitingForHelpers`: it saves itself when your subagents are done.*Do not stop again/);
});

test('a Stop after the recording ended by itself gets that recording and the reason; a second Stop is still refused', async () => {
  const { db, deps } = fakeDeps();
  const router = createRouter(deps);
  const run = (cmd, args = {}) => router.handle({ cmd, args: { sessionKey: 'owner', ...args }, agent: 'aside' }, { via: 'page' });
  const { sessionId } = (await run('start')).result;
  db.live.clear();
  Object.assign(db.sessions.get(sessionId), { endedAt: 125000, stopReason: 'no_tabs', tabCount: 0, capturedTabs: 0 });
  db.tabs.set(sessionId, []);
  const late = (await run('stop')).result;
  assert.deepEqual([late.recording, late.sessionId, late.saved, late.stopped.reason], [false, sessionId, true, 'no_tabs']);
  assert.deepEqual(db.stops, [], 'nothing is stopped twice');
  assert.match(recordingResult('stop', {}, late).recordingAlert, /already ended when you stopped it.*No tab was claimed.*No page is in this recording/);
  assert.equal((await router.handle({ cmd: 'stop', args: { sessionKey: 'other' }, agent: 'aside' }, { via: 'page' })).error.code, 'conflict', 'another key learns nothing');
  assert.equal((await router.handle({ cmd: 'stop', args: { sessionKey: 'other', id: sessionId }, agent: 'aside' }, { via: 'page' })).error.code, 'not_found');
  for (const stopReason of ['agent', 'person']) {
    db.sessions.get(sessionId).stopReason = stopReason;
    assert.equal((await run('stop')).error.code, 'conflict');
  }
});

test('that the person has not said yet whether Offview may film is a note of Start, once, and never an alert', async () => {
  const { db, deps } = fakeDeps(), create = deps.start;
  let answer = null;
  deps.start = async (o) => { const st = await create(o); if (!st.reused && answer === null) db.sessions.get(st.sessionId).tabVideoLost = 'ask'; return st; };
  const router = createRouter(deps);
  const run = async (sessionKey, cmd) => { const { result, error } = await router.handle({ cmd, args: { sessionKey }, agent: 'aside' }, { via: 'page' }); assert.ok(result, error?.message); return recordingResult(cmd, {}, result); };
  const first = await run('one', 'start');
  assert.match(first.filmNote, /asks the person once/);
  for (const r of [first, await run('one', 'start'), await run('one', 'status'), await run('one', 'health'), await run('one', 'stop')]) {
    assert.doesNotMatch(r.recordingAlert || '', /film/);
    assert.equal(r.tabVideoLost, undefined);
    if (r !== first) assert.equal(r.filmNote, undefined);
  }
  for (answer of [false, true]) assert.equal((await run('after-' + answer, 'start')).filmNote, undefined, 'not again after an answer');
  db.sessions.get((await run('lost', 'start')).sessionId).tabVideoLost = 'cancelled';
  assert.match((await run('lost', 'status')).recordingAlert, /notice about Offview was closed/, 'what is really lost is still an alert');
});

test('that the window was minimized and drew nothing is said once while it is so, and at Stop with how long it was', async () => {
  const { db, deps } = fakeDeps(), clock = deps.now();
  const router = createRouter({ ...deps, now: () => clock, awayTold: async (id) => { db.sessions.get(id).tabVideoAway.told = true; } });
  const run = async (sessionKey, cmd) => { const { result, error } = await router.handle({ cmd, args: { sessionKey }, agent: 'aside' }, { via: 'page' }); assert.ok(result, error?.message); return recordingResult(cmd, {}, result); };
  const session = db.sessions.get((await run('one', 'start')).sessionId);
  assert.equal((await run('one', 'status')).filmNote, undefined);
  session.tabVideoAway = { since: clock - 40000, ms: 0 };
  const said = await run('one', 'status');
  assert.match(said.filmNote, /^Aside has been minimized for 40 seconds\. .*no real video; the pages, clicks and chat are complete.*open behind others/);
  assert.doesNotMatch(said.recordingAlert || '', /minimized/);
  assert.equal((await run('one', 'status')).filmNote, undefined, 'once');
  session.tabVideoAway = { since: null, ms: 178000, told: true };
  assert.equal((await run('one', 'status')).filmNote, undefined, 'the window is back');
  assert.match((await run('one', 'stop')).filmNote, /^Aside was minimized for 3 minutes\./);
  const lost = db.sessions.get((await run('two', 'start')).sessionId);
  Object.assign(lost, { tabVideoAway: { since: null, ms: 60000 }, tabVideoLost: 'cancelled' });
  assert.equal((await run('two', 'stop')).filmNote, undefined, 'another reason says it all');
});
