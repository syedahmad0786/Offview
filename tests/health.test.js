import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTab, sessionHealth, taskPageGap, repairPlan, repairBackoffMs, formatHealth, summarizeProblems, vanishedTabs, mergeVanished, DEFAULT_THRESHOLDS as T, TAB_STATES, PROBLEMS } from '../extension/core/health.js';
import { healthView, validHealth } from '../extension/ui/health-block.js';

const NOW = 1_800_000_000_000;
const live = (o = {}) => ({ tabId: 7, open: true, eligible: true, attached: true, loading: false, lastHeartbeatAt: NOW - 1000, blank: 'ok', ...o });
const state = (o, now = NOW, th) => classifyTab(live(o), now, th).state;

test('health: classifies every tab state', () => {
  assert.equal(state({}), 'ok');
  assert.equal(state({ attached: false, detachedAt: NOW - T.attachGraceMs - 1 }), 'not_attached');
  assert.equal(state({ lastHeartbeatAt: NOW - T.heartbeatStaleMs - 1 }), 'stale');
  assert.equal(state({ discarded: true }), 'discarded');
  assert.equal(state({ blank: 'blank', blankSince: NOW - T.loadingGraceMs }), 'blank');
  assert.equal(state({ loading: true, loadingSince: NOW - 100 }), 'loading');
  assert.equal(state({ lastWriteError: 'QuotaExceededError', writeErrorAt: NOW - 10, lastWriteAt: NOW - 5000 }), 'write_failed');
  assert.equal(state({ eligible: false }), 'excluded');
  assert.equal(state({ excluded: true }), 'excluded');
  assert.equal(state({ loadFailed: true, loadFailedAt: NOW - 50 }), 'load_failed');
  assert.equal(state({ unsupported: true, attached: false }), 'unsupported');
  assert.equal(state({ loadFailed: true, attached: false }), 'not_attached', 'a tab that is not recorded at all is reported as that first');
  const seen = new Set();
  for (const o of [{}, { attached: false }, { lastHeartbeatAt: 0 }, { discarded: true }, { blank: 'blank', blankSince: 0 }, { loading: true }, { lastWriteError: 'x' }, { excluded: true }, { loadFailed: true }, { unsupported: true }]) seen.add(state(o));
  assert.deepEqual([...seen].sort(), [...TAB_STATES].sort());
});

test('health: tab record matches the contract exactly', () => {
  const tab = classifyTab(live({ lastEventAt: NOW - 50, lastWriteAt: NOW - 40, repair: { attempts: 1, lastAt: NOW - 9000, result: 'ok' } }), NOW);
  assert.deepEqual(Object.keys(tab).sort(), ['action', 'lastEventAt', 'lastHeartbeatAt', 'lastWriteAt', 'repair', 'since', 'state', 'tabId'].sort());
  assert.deepEqual(tab.repair, { attempts: 1, lastAt: NOW - 9000, result: 'ok' });
  assert.equal(tab.action, 'none');
  const h = sessionHealth({ sessionId: 's1', recording: true, tabs: [live()], gaps: [] }, NOW);
  assert.deepEqual(Object.keys(h).sort(), ['checkedAt', 'gaps', 'problems', 'sessionId', 'state', 'tabs'].sort());
  assert.equal(h.checkedAt, NOW);
  assert.equal(h.sessionId, 's1');
});

test('health: a stable page with fresh heartbeats and no mutations stays ok', () => {
  const quiet = { lastHeartbeatAt: NOW - 2000, lastEventAt: NOW - 30 * 60000, lastWriteAt: NOW - 30 * 60000 };
  assert.equal(state(quiet), 'ok');
  const h = sessionHealth({ recording: true, tabs: [live(quiet)] }, NOW);
  assert.equal(h.state, 'ok');
  assert.deepEqual(h.problems, []);
  assert.deepEqual(h.gaps, []);
});

test('health: recent events keep a tab alive even when a heartbeat was missed', () => {
  assert.equal(state({ lastHeartbeatAt: NOW - 60000, lastEventAt: NOW - 500 }), 'ok');
});

test('health: heartbeat threshold boundary and custom thresholds', () => {
  assert.equal(state({ lastHeartbeatAt: NOW - T.heartbeatStaleMs }), 'ok');
  assert.equal(state({ lastHeartbeatAt: NOW - T.heartbeatStaleMs - 1 }), 'stale');
  assert.equal(state({ lastHeartbeatAt: NOW - 6000 }, NOW, { heartbeatStaleMs: 5000 }), 'stale');
  assert.equal(state({ lastHeartbeatAt: NOW - 6000 }, NOW, { heartbeatStaleMs: 10000 }), 'ok');
  assert.equal(state({ lastHeartbeatAt: null, attachedAt: NOW - T.heartbeatStaleMs - 1 }), 'stale');
  assert.equal(state({ lastHeartbeatAt: null }), 'ok', 'no liveness facts yet is not stale');
});

test('health: blank is reported only after it outlasts the loading grace', () => {
  assert.equal(state({ blank: 'blank', blankSince: NOW - T.loadingGraceMs + 1 }), 'ok');
  assert.equal(state({ blank: 'blank', blankSince: NOW - T.loadingGraceMs }), 'blank');
  assert.equal(state({ blank: 'blank', loadedAt: NOW - T.loadingGraceMs - 5 }), 'blank');
  assert.equal(state({ blank: 'blank' }), 'ok', 'unknown start time never reports blank');
  assert.equal(state({ blank: 'unknown', blankSince: 0 }), 'ok');
  assert.equal(state({ blank: 'blank', blankSince: 0, loading: true }), 'loading', 'still loading wins over blank');
  assert.equal(state({ blank: 'blank', blankSince: NOW - 3000 }, NOW, { loadingGraceMs: 2000 }), 'blank');
});

test('health: not_attached waits out the attach grace before it is a problem', () => {
  const fresh = sessionHealth({ recording: true, tabs: [live({ attached: false, detachedAt: NOW - 1000 })] }, NOW);
  assert.equal(fresh.tabs[0].state, 'not_attached');
  assert.equal(fresh.tabs[0].action, 'wait');
  assert.deepEqual(fresh.problems, []);
  assert.equal(fresh.state, 'ok');
  const late = sessionHealth({ recording: true, tabs: [live({ attached: false, detachedAt: NOW - T.attachGraceMs })] }, NOW);
  assert.equal(late.tabs[0].action, 'reinject');
  assert.deepEqual(late.problems.map((p) => p.code), ['not_recording', 'tab_not_attached']);
  assert.equal(late.state, 'failing');
});

test('health: loading is normal until it is stuck', () => {
  const h = sessionHealth({ recording: true, tabs: [live({ loading: true, loadingSince: NOW - 1000 }), live({ tabId: 8 })] }, NOW);
  assert.equal(h.state, 'ok');
  assert.equal(h.tabs[0].action, 'wait');
  const stuck = sessionHealth({ recording: true, tabs: [live({ loading: true, loadingSince: NOW - T.loadingStuckMs })] }, NOW);
  assert.equal(stuck.state, 'degraded');
  assert.deepEqual(stuck.problems.map((p) => p.code), ['tab_loading_stuck']);
});

test('health: write failures need a newer error than the last good write and fail the session', () => {
  assert.equal(state({ lastWriteError: 'x', writeErrorAt: NOW - 5000, lastWriteAt: NOW - 100 }), 'ok', 'a later good write clears it');
  const h = sessionHealth({ recording: true, tabs: [live({ lastWriteError: 'QuotaExceededError', writeErrorAt: NOW }), live({ tabId: 8 })] }, NOW);
  assert.equal(h.state, 'failing');
  assert.equal(h.problems[0].code, 'write_failed');
  assert.equal(h.tabs[0].action, 'none', 'reinjecting cannot fix storage');
  assert.deepEqual(h.gaps, [{ tabId: 7, from: NOW, to: null, reason: 'write_failed' }]);
});

test('health: closed tabs are a normal end, not a failure', () => {
  assert.equal(classifyTab(live({ open: false }), NOW), null);
  const h = sessionHealth({ recording: true, tabs: [live({ open: false, lastHeartbeatAt: 0 }), live({ tabId: 8 })] }, NOW);
  assert.equal(h.state, 'ok');
  assert.deepEqual(h.tabs.map((t) => t.tabId), [8]);
  assert.deepEqual(h.problems, []);
});

test('a keyed page-only recording reports the unsourced tail, not a loss of earlier work', () => {
  const session = { startedAt: NOW, scope: { mode: 'tabs' }, startedBy: { keyed: true, screen: 'off' } };
  const from = NOW + 2868000;
  const to = NOW + 14585000;
  const rows = [{ closedAt: from }, { closedAt: from - 1000 }];
  const pageGap = taskPageGap(session, rows, to);
  assert.deepEqual([pageGap.from, pageGap.to, pageGap.reason], [from, null, 'no_task_tabs']);
  const h = sessionHealth({ recording: true, pageGap }, to);
  assert.equal(h.state, 'degraded');
  assert.match(healthView(h).items[0].action, /tabs.add.*open/);
  assert.deepEqual(h.gaps, [{ tabId: null, from, to: null, reason: 'no_task_tabs' }]);
  const ended = taskPageGap({ ...session, endedAt: to }, rows, to + 1);
  assert.equal(ended.to - ended.from, 11717000);
  assert.ok(!ended.action);
  assert.equal(taskPageGap(session, [], to), null);
  assert.equal(taskPageGap(session, rows, from).from, from);
  assert.equal(taskPageGap(session, [...rows, { leftAt: from + 100 }], to).from, from + 100);
  assert.equal(taskPageGap(session, [...rows, { status: 'live' }], to), null);
  assert.equal(taskPageGap({ ...session, endedAt: from - 100 }, rows, to), null);
  for (const startedBy of [null, { keyed: false, screen: 'off' }, { keyed: true, screen: 'window' }, { keyed: true, screen: 'app' }, { keyed: true, screen: 'app', workspace: true }]) {
    assert.equal(taskPageGap({ ...session, startedBy }, rows, to), null);
  }
  assert.equal(taskPageGap({ ...session, startedBy: { keyed: true, screen: 'window', workspace: true } }, rows, to).from, from, 'window video does not stand in for task pages');
});

test('health: excluded and discarded tabs are their own states, never problems', () => {
  const h = sessionHealth({ recording: true, tabs: [live({ tabId: 1, excluded: true }), live({ tabId: 2, discarded: true }), live({ tabId: 3 })] }, NOW);
  assert.equal(h.state, 'ok');
  assert.deepEqual(h.tabs.map((t) => t.state), ['excluded', 'discarded', 'ok']);
  assert.deepEqual(h.problems, []);
  const onlyExcluded = sessionHealth({ recording: true, tabs: [live({ excluded: true }), live({ tabId: 9, open: false })] }, NOW);
  assert.deepEqual(onlyExcluded.problems.map((p) => p.code), ['no_recordable_tabs']);
  assert.equal(onlyExcluded.state, 'degraded');
});

test('health: session states ok, degraded, failing, stopped', () => {
  const ok = live({ tabId: 1 });
  const stale = live({ tabId: 2, lastHeartbeatAt: NOW - 60000 });
  assert.equal(sessionHealth({ recording: true, tabs: [ok] }, NOW).state, 'ok');
  assert.equal(sessionHealth({ recording: true, tabs: [ok, stale] }, NOW).state, 'degraded');
  assert.equal(sessionHealth({ recording: true, tabs: [stale] }, NOW).state, 'failing');
  const stopped = sessionHealth({ sessionId: 's', recording: false, tabs: [stale], gaps: [{ tabId: 2, from: 1, to: 2, reason: 'stale' }] }, NOW);
  assert.equal(stopped.state, 'stopped');
  assert.deepEqual(stopped.tabs, []);
  assert.deepEqual(stopped.problems, []);
  assert.equal(stopped.gaps.length, 1);
  assert.equal(sessionHealth({ recording: true, tabs: [] }, NOW).state, 'ok', 'a screen-only recording has no tabs to judge');
});

test('health: since carries forward while the state holds and resets when it changes', () => {
  const first = classifyTab(live({ attached: false, detachedAt: NOW - 3000 }), NOW);
  assert.equal(first.since, NOW - 3000);
  const again = classifyTab(live({ attached: false, prev: first }), NOW + 4000);
  assert.equal(again.since, NOW - 3000);
  const back = classifyTab(live({ lastHeartbeatAt: NOW + 4000, prev: again }), NOW + 5000);
  assert.equal(back.state, 'ok');
  assert.equal(back.since, NOW + 5000);
});

test('health: repair is bounded with exponential backoff', () => {
  const tab = (attempts, lastAt) => classifyTab(live({ lastHeartbeatAt: NOW - 60000, repair: { attempts, lastAt } }), NOW);
  assert.equal(tab(0, null).action, 'reinject');
  assert.equal(repairBackoffMs(0), 0);
  assert.equal(repairBackoffMs(1), T.repairBaseMs);
  assert.equal(repairBackoffMs(2), T.repairBaseMs * 2);
  assert.equal(repairBackoffMs(20), T.repairMaxBackoffMs);
  assert.equal(tab(1, NOW - T.repairBaseMs + 1).action, 'wait');
  assert.equal(tab(1, NOW - T.repairBaseMs).action, 'reinject');
  assert.equal(tab(2, NOW - T.repairBaseMs * 2 + 1).action, 'wait');
  assert.equal(tab(2, NOW - T.repairBaseMs * 2).action, 'reinject');
  assert.equal(tab(T.repairMaxAttempts, NOW - 3600000).action, 'reload_needed');
  assert.equal(tab(T.repairMaxAttempts + 5, NOW).action, 'reload_needed');
  // a simulated repair loop never exceeds the cap and spaces attempts out
  let repair = { attempts: 0, lastAt: null };
  const at = [];
  for (let now = NOW; now < NOW + 120000; now += 250) {
    const t = classifyTab(live({ lastHeartbeatAt: NOW - 60000, repair }), now);
    if (t.action === 'reinject') { at.push(now); repair = { attempts: repair.attempts + 1, lastAt: now, result: 'failed' }; }
    if (t.action === 'reload_needed') break;
  }
  assert.equal(at.length, T.repairMaxAttempts);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= repairBackoffMs(i));
  const h = sessionHealth({ recording: true, tabs: [live({ lastHeartbeatAt: NOW - 60000, repair })] }, NOW + 120000);
  assert.equal(h.problems.find((p) => p.code === 'tab_stale').action, PROBLEMS.tab_stale.reload);
  const two = sessionHealth({ recording: true, tabs: [live({ tabId: 1, lastHeartbeatAt: 0, repair }), live({ tabId: 2, lastHeartbeatAt: 0, repair })] }, NOW + 120000);
  assert.equal(summarizeProblems(two).find((p) => p.code === 'tab_stale').action, 'Reload those tabs to record them again.');
});

test('health: repairPlan for states that need no reinjection', () => {
  for (const s of ['ok', 'excluded', 'discarded', 'write_failed']) assert.equal(repairPlan({ state: s, repair: { attempts: 0 } }, NOW), 'none');
  assert.equal(repairPlan({ state: 'loading' }, NOW), 'wait');
  assert.equal(repairPlan(null, NOW), 'none');
  assert.equal(repairPlan({ state: 'blank', since: NOW - 9000, repair: { attempts: 0 } }, NOW), 'reinject');
});

test('health: messages never carry URLs, titles, page text or error text', () => {
  const secret = 'https://bank.example.com/acct/12345?token=abc';
  const title = 'Jane Doe – Private inbox';
  const tabs = [
    live({ tabId: 1, url: secret, title, attached: false, detachedAt: 0 }),
    live({ tabId: 2, url: secret, title, lastHeartbeatAt: 0 }),
    live({ tabId: 3, url: secret, title, blank: 'blank', blankSince: 0, text: 'page body text' }),
    live({ tabId: 4, url: secret, title, lastWriteError: 'Failed to write ' + secret + ' ' + title, writeErrorAt: NOW }),
    live({ tabId: 5, url: secret, title, loading: true, loadingSince: 0 }),
    live({ tabId: 6, url: secret, title, repair: { attempts: 1, lastAt: 0, result: secret } }),
  ];
  const h = sessionHealth({ sessionId: 's', recording: true, tabs, gaps: [{ tabId: 1, from: 1, to: 2, reason: secret }] }, NOW);
  const all = JSON.stringify(h) + formatHealth(h) + JSON.stringify(summarizeProblems(h));
  for (const needle of ['bank.example', 'http', 'token', 'Jane', 'Private', 'page body', '12345']) assert.ok(!all.includes(needle), needle);
  assert.ok(h.problems.length >= 5);
  for (const p of h.problems) {
    assert.match(p.message, /^[A-Z][^\n]*\.$/);
    assert.match(p.action, /^[A-Z][^\n]*\.$/);
  }
  assert.equal(h.gaps.find((g) => g.from === 1).reason, 'unknown');
  assert.equal(h.tabs.find((t) => t.tabId === 6).repair.result, null);
});

test('health: gaps are normalized, sorted and include ongoing ones', () => {
  const h = sessionHealth({ recording: true, tabs: [live({ tabId: 2, lastHeartbeatAt: NOW - 30000, lastEventAt: NOW - 40000 }), live({ tabId: 3 })],
    gaps: [{ tabId: 3, from: 500, to: 900, reason: 'discarded' }, { tabId: 3, from: 100, to: 200, reason: 'reload' }, { from: 5, to: 1 }, null] }, NOW);
  assert.deepEqual(h.gaps, [
    { tabId: 3, from: 100, to: 200, reason: 'reload' },
    { tabId: 3, from: 500, to: 900, reason: 'discarded' },
    { tabId: 2, from: NOW - 30000, to: null, reason: 'stale' },
  ]);
  const known = sessionHealth({ recording: true, tabs: [live({ tabId: 2, lastHeartbeatAt: 0 })], gaps: [{ tabId: 2, from: 10, to: null, reason: 'stale' }] }, NOW);
  assert.equal(known.gaps.length, 1, 'an ongoing gap the worker already tracks is not duplicated');
});

test('health: a tab that closed before anything of it was stored is a problem for the rest of the recording, never failing', () => {
  const h = sessionHealth({ sessionId: 'k1', recording: true, tabs: [live({ tabId: 1 })], closedUncaptured: [7, 8, 7, 1, 'x', -1, null] }, NOW);
  assert.equal(h.state, 'degraded');
  assert.deepEqual(h.problems, [
    { code: 'tab_closed_uncaptured', tabId: 7, message: 'A tab closed before recording could start.', action: 'Open the page again through open if you still need it.' },
    { code: 'tab_closed_uncaptured', tabId: 8, message: 'A tab closed before recording could start.', action: 'Open the page again through open if you still need it.' },
  ], 'one per tab id; deduped, a tab that is open again under that id and non-ids dropped');
  assert.deepEqual(h.tabs.map((t) => t.tabId), [1], 'the closed tab is not a tab of the health answer');
  assert.deepEqual(h.gaps, [], 'and opens no gap');
  assert.equal(sessionHealth({ recording: true, tabs: [], closedUncaptured: [7] }, NOW).state, 'degraded', 'alone it never makes the recording failing');
  const failing = sessionHealth({ recording: true, tabs: [live({ tabId: 1, lastHeartbeatAt: 0 })], closedUncaptured: [7], unclaimedTabs: [12] }, NOW);
  assert.equal(failing.state, 'failing', 'a failing recording stays failing');
  assert.deepEqual(failing.problems.map((p) => p.code), ['not_recording', 'tab_stale', 'tab_closed_uncaptured', 'unclaimed_tab']);
  assert.equal(sessionHealth({ recording: false, closedUncaptured: [7] }, NOW).problems.length, 0);
  assert.equal(sessionHealth({ recording: true, tabs: [live()], closedUncaptured: 'nope' }, NOW).state, 'ok');
  const sum = summarizeProblems(h);
  assert.deepEqual(sum, [{ code: 'tab_closed_uncaptured', count: 2, message: '2 tabs closed before recording could start.', action: 'Open the pages again through open if you still need them.' }]);
  assert.match(formatHealth(h), /2 tabs closed before recording could start\./);
  assert.doesNotMatch(JSON.stringify(h), /https?:|localhost/);
});

test('health: unclaimed tabs in the group degrade the session, never fail it, and carry ids only', () => {
  const h = sessionHealth({ sessionId: 'k1', recording: true, tabs: [live({ tabId: 1 })], unclaimedTabs: [12, 13, 12, 1, 'x', -1, 1.5, null] }, NOW);
  assert.equal(h.state, 'degraded');
  assert.deepEqual(h.problems, [
    { code: 'unclaimed_tab', tabId: 12, message: PROBLEMS.unclaimed_tab.one, action: PROBLEMS.unclaimed_tab.action },
    { code: 'unclaimed_tab', tabId: 13, message: PROBLEMS.unclaimed_tab.one, action: PROBLEMS.unclaimed_tab.action },
  ], 'deduped, own tabs and non-ids dropped');
  assert.deepEqual(h.tabs.map((t) => t.tabId), [1], 'unclaimed tabs are not session tabs');
  assert.deepEqual(h.gaps, []);
  assert.match(PROBLEMS.unclaimed_tab.one, /^[A-Z][^0-9\n]*\.$/);
  assert.match(PROBLEMS.unclaimed_tab.action, /\badd\b.*\bopen\b/);
  const failing = sessionHealth({ recording: true, tabs: [live({ tabId: 1, lastHeartbeatAt: 0 })], unclaimedTabs: [12] }, NOW);
  assert.equal(failing.state, 'failing', 'a failing session stays failing');
  assert.deepEqual(failing.problems.map((p) => p.code), ['not_recording', 'tab_stale', 'unclaimed_tab']);
  const alone = sessionHealth({ recording: true, tabs: [], unclaimedTabs: [12] }, NOW);
  assert.equal(alone.state, 'degraded', 'unclaimed tabs alone never make a session failing');
  assert.equal(sessionHealth({ recording: false, unclaimedTabs: [12] }, NOW).problems.length, 0);
  assert.equal(sessionHealth({ recording: true, tabs: [live()], unclaimedTabs: 'nope' }, NOW).state, 'ok');
  const sum = summarizeProblems(h);
  assert.deepEqual(sum, [{ code: 'unclaimed_tab', count: 2, message: '2 tabs in your group are not part of any agent recording.', action: PROBLEMS.unclaimed_tab.actionMany }]);
  assert.deepEqual(formatHealth(h).split('\n'), [
    'Recording: needs attention.',
    'Tabs: 1 ok.',
    '- 2 tabs in your group are not part of any agent recording. Claim them with add, or open pages through open.',
  ]);
  const view = healthView(h);
  assert.equal(view.title, 'Needs attention');
  assert.deepEqual(view.items.map((i) => [i.code, i.count]), [['unclaimed_tab', 2]]);
});

test('health: formatHealth gives short plain lines', () => {
  assert.equal(formatHealth(null), 'Recording health is unavailable.');
  assert.equal(formatHealth({ state: 'stopped', problems: [], tabs: [], gaps: [] }), 'Not recording.');
  assert.equal(formatHealth(sessionHealth({ recording: true, tabs: [live()] }, NOW)), 'Recording: all tabs OK.\nTabs: 1 ok.');
  const h = sessionHealth({ recording: true, tabs: [live({ tabId: 1 }), live({ tabId: 2, lastHeartbeatAt: 0 }), live({ tabId: 3, lastHeartbeatAt: 0 }), live({ tabId: 4, excluded: true })] }, NOW);
  const lines = formatHealth(h).split('\n');
  assert.deepEqual(lines, [
    'Recording: needs attention.',
    'Tabs: 1 ok, 2 stale, 1 excluded.',
    '- 2 tabs stopped sending updates. Wait a few seconds while Offview reconnects.',
    'Gaps: 2 (2 ongoing).',
  ]);
  for (const l of lines) assert.ok(l.length <= 100);
});

test('health: popup view hides on missing, failed or healthy replies and groups problems', () => {
  for (const r of [undefined, null, { error: 'unknown cmd health' }, { state: 'weird', problems: [] }, { state: 'degraded' }]) {
    assert.equal(validHealth(r) && healthView(r) !== null, false);
    assert.equal(healthView(r), null);
  }
  assert.equal(healthView(sessionHealth({ recording: true, tabs: [live()] }, NOW)), null);
  assert.equal(healthView(sessionHealth({ recording: false, tabs: [] }, NOW)), null);
  const failing = healthView(sessionHealth({ recording: true, tabs: [live({ tabId: 1, lastHeartbeatAt: 0 }), live({ tabId: 2, lastHeartbeatAt: 0 })] }, NOW));
  assert.equal(failing.title, 'Not recording');
  assert.deepEqual(failing.items.map((i) => [i.code, i.count]), [['tab_stale', 2]], 'the title carries not_recording');
  const degraded = healthView(sessionHealth({ recording: true, tabs: [live({ tabId: 1 }), live({ tabId: 2, attached: false, detachedAt: 0 })] }, NOW));
  assert.equal(degraded.title, 'Needs attention');
  const forged = healthView({ state: 'degraded', problems: [{ code: 'tab_stale', message: 'https://evil.example/', action: 'Visit https://evil.example/' }] });
  assert.ok(!JSON.stringify(forged).includes('evil'), 'reply text is never shown');
  const many = healthView({ state: 'failing', problems: [{ code: 'write_failed' }, { code: 'not_recording' }, { code: 'tab_not_attached' }, { code: 'tab_stale' }, { code: 'tab_blank' }, { code: 'tab_blank' }] });
  assert.deepEqual(many.items.map((i) => i.code), ['write_failed', 'tab_not_attached', 'tab_stale']);
  assert.equal(many.more, 2);
  assert.deepEqual(healthView({ state: 'failing', problems: [{ code: 'not_recording' }] }).items.map((i) => i.code), ['not_recording']);
});

test('a page that failed to load is its own problem: degraded, never failing, no repair', () => {
  const NOW = 1_000_000;
  const ok = { tabId: 1, attached: true, lastHeartbeatAt: NOW - 1000, attachedAt: NOW - 5000 };
  const bad = { tabId: 2, attached: true, lastHeartbeatAt: NOW - 1000, attachedAt: NOW - 5000, loadFailed: true, loadFailedAt: NOW - 4000 };
  const h = sessionHealth({ sessionId: 's1', recording: true, tabs: [ok, bad] }, NOW);
  assert.equal(h.state, 'degraded');
  assert.deepEqual(h.problems.map((p) => [p.code, p.tabId, p.action]), [['load_failed', 2, 'Check the address.']]);
  assert.equal(h.tabs.find((t) => t.tabId === 2).state, 'load_failed');
  assert.equal(h.tabs.find((t) => t.tabId === 2).since, NOW - 4000);
  assert.equal(h.tabs.find((t) => t.tabId === 2).action, 'none');
  assert.deepEqual(h.gaps, [], 'the page is recorded: no gap');
  const only = sessionHealth({ sessionId: 's1', recording: true, tabs: [bad] }, NOW);
  assert.equal(only.state, 'degraded', 'an error page alone does not mean nothing is recorded');
  assert.ok(!only.problems.some((p) => p.code === 'not_recording'));
  assert.match(formatHealth(only), /failed to load\. Check the address\./);
  assert.ok(!/http|\/\//.test(JSON.stringify(only)), 'ids and fixed wording only');
});

test('a page no extension can record: its own state, no repair, degraded and never failing', () => {
  const NOW = 1_000_000;
  const ok = { tabId: 1, attached: true, lastHeartbeatAt: NOW - 1000, attachedAt: NOW - 5000 };
  const store = { tabId: 2, attached: false, unsupported: true, unsupportedSince: NOW - 60000, repair: { attempts: 0 } };
  const h = sessionHealth({ sessionId: 's1', recording: true, tabs: [ok, store] }, NOW);
  assert.equal(h.state, 'degraded');
  const t = h.tabs.find((x) => x.tabId === 2);
  assert.deepEqual([t.state, t.action, t.since], ['unsupported', 'none', NOW - 60000]);
  assert.deepEqual(h.problems.map((p) => [p.code, p.tabId, p.message, p.action]), [['tab_unsupported', 2, 'This page cannot be recorded by a browser extension.', 'Nothing to do; the rest of the recording continues.']]);
  assert.equal(repairPlan(t, NOW), 'none');
  const only = sessionHealth({ sessionId: 's1', recording: true, tabs: [store] }, NOW);
  assert.equal(only.state, 'degraded');
  assert.ok(!only.problems.some((p) => p.code === 'not_recording'));
  // beside a tab that really is not recording, the recording is failing as before
  const lost = { tabId: 3, attached: false, detachedAt: NOW - 60000 };
  assert.equal(sessionHealth({ sessionId: 's1', recording: true, tabs: [store, lost] }, NOW).state, 'failing');
  assert.match(formatHealth(only), /cannot be recorded by a browser extension\. Nothing to do/);
});

// browser regression: The test operator closed Aside's window with its X while the process stayed up. The tab and
// its window were gone, but no tabs.onRemoved reached the worker, so the tab stayed "live" with no close step.
test('health: a recorded tab with no open tab behind it is found, under its own id or the id that replaced it', () => {
  const rows = [
    { tabId: 10, status: 'live' }, { tabId: 11, status: 'live' }, { tabId: 12, status: 'discarded' },
    { tabId: 13, status: 'closed', closedAt: 5 }, { tabId: 14, status: 'uncaptured', closedAt: 6 },
    { tabId: 15, status: 'live', leftAt: 7 }, { tabId: 16, status: 'live' }, { tabId: 17, status: 'excluded' },
  ];
  // 16 was replaced by 26 (prerender or discard), and 26 by 36
  const aliases = { 26: 16, 36: 26 };
  const open = [11, 12, 17, 99];
  assert.deepEqual(vanishedTabs(rows, aliases, open), [{ tabId: 10, ids: [10] }, { tabId: 15, ids: [15] }, { tabId: 16, ids: [16, 26, 36] }]);
  assert.deepEqual(vanishedTabs(rows, aliases, open, { keyed: true }).map((v) => v.tabId), [10, 16], 'a tab an agent took out of its recording is no longer its to close');
  assert.deepEqual(vanishedTabs(rows, aliases, [...open, 36, 10, 15]), [], 'the newest id of a replaced tab is open: it is not gone');
  assert.deepEqual(vanishedTabs([], {}, []), []);
  assert.deepEqual(vanishedTabs([{ tabId: 3, status: 'live' }], undefined, new Set([3])), []);
});

// Review of 02275a0: the person's recording knows a replaced tab as 10 (alias 20 -> 10), an agent's recording started
// after the replacement knows it as 20. One tab: closed once, by 20, so neither timeline gets two close steps.
test('health: one gone tab known by two recordings under different ids is closed once, by its newest id', () => {
  const person = vanishedTabs([{ tabId: 10, status: 'live' }], { 20: 10 }, []);
  const agent = vanishedTabs([{ tabId: 20, status: 'live' }], {}, [], { keyed: true });
  assert.deepEqual(mergeVanished([...person, ...agent]), [[10, 20]]);
  assert.deepEqual(mergeVanished([...agent, ...person]), [[10, 20]]);
  // a chain met from both ends, and two unrelated tabs
  assert.deepEqual(mergeVanished([{ tabId: 1, ids: [1, 2] }, { tabId: 7, ids: [7] }, { tabId: 3, ids: [3] }, { tabId: 2, ids: [2, 3] }]), [[7], [1, 2, 3]]);
  assert.deepEqual(mergeVanished([]), []);
});
