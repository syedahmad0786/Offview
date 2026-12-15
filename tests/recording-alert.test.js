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

test('installed owner loop checks helper receipts, warns in the task and stops even on failure', () => {
  const skill = configureAgent('aside', null, null);
  assert.match(skill, /delegated helper.*Never Start or Stop/);
  assert.match(skill, /Start and verify it BEFORE delegating/);
  assert.match(skill, /Recording started late.*fresh handoff/);
  assert.match(skill, /cmd=delegate&agent=aside&key=KEY/);
  assert.match(skill, /window\.offviewResult\.result\.openPrefix/);
  assert.match(skill, /cmd=delegations&agent=aside&key=KEY/);
  assert.match(skill, /pending = pendingPages = 0/);
  assert.match(skill, /cmd=health&check=pages/);
  assert.match(skill, /pageReady === true and state === "ok".*Recheck after navigation/);
  assert.match(skill, /even if blocked.*explicitly Stop your own recording once/);
  assert.match(skill, /Repeat known gaps and unverified pages/);
  assert.match(skill, /explicitly say the video is partial/);
  assert.match(skill, /Never count tabs as unique pages, links or verified scrolls/);
});
