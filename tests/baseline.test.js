// The baseline of an agent recording (pure rules): the tabs open at its start are somebody's own tabs. No rule
// admits one; only a claim of that exact tab by id does. Plus the clocks that end an agent recording by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMembership, owns, admitsTab, followOpener, pinMember, forgetMember, replaceMember, preexisting, inBaseline, withBaseline } from '../extension/core/session-membership.js';
import { normalizeScope, inScope, withTab, withoutTab, registersForAllPages, preexistingTab } from '../extension/core/scope.js';
import { normalizeAutopilot, stopDeadline, withFirstTab, idleDeadline, MAX_MINUTES_DEFAULT, afterRestart, withOccupancy } from '../extension/core/active-sessions.js';
import { worksWithoutTab } from '../extension/core/task-end.js';
import { sessionHealth } from '../extension/core/health.js';

const normalize = (s) => normalizeMembership(s, (v) => (typeof v === 'string' && v ? v : null));
const matches = (rule, url) => url.startsWith(rule);
const old = { id: 5, windowId: 2, groupId: 7, url: 'https://mail.test/inbox' };
const fresh = { id: 50, windowId: 2, groupId: 7, url: 'https://mail.test/inbox' };

test('keyed: no rule admits a tab of the baseline; the same tab created after the start is admitted', () => {
  for (const rule of [{ mode: 'group', groupId: 7 }, { mode: 'window', windowId: 2 }, { mode: 'all' }, { mode: 'tabs', follow: ['https://mail.test/'] }, { mode: 'urls', urls: ['https://mail.test/'] }]) {
    const scope = normalize({ ...rule, baseline: [5, 6] });
    assert.equal(admitsTab(scope, old, matches), false, JSON.stringify(rule));
    assert.equal(admitsTab(scope, fresh, matches), true, JSON.stringify(rule));
  }
  const scope = normalize({ mode: 'group', groupId: 7, baseline: [5] });
  assert.equal(admitsTab(scope, { ...old, groupId: 7 }, matches), false, 'moved into the group after the start: still an old tab');
  assert.equal(admitsTab(scope, { ...old, url: 'https://elsewhere.test/' }, matches), false, 'navigating does not make it new');
});

test('keyed: a claim by id takes a baseline tab and it is marked; removing it does not let a rule take it back', () => {
  const scope = normalize({ mode: 'group', groupId: 7, baseline: [5] });
  const claimed = pinMember(scope, 5);
  assert.equal(owns(claimed, 5), true);
  assert.equal(preexisting(claimed, 5), true);
  assert.equal(preexisting(scope, 5), false, 'not a tab of the recording: nothing to mark');
  assert.equal(preexisting(pinMember(scope, 50), 50), false, 'a tab created after the start is not marked');
  const removed = forgetMember(claimed, 5);
  assert.equal(owns(removed, 5), false);
  assert.equal(admitsTab(removed, old, matches), false);
  assert.equal(inBaseline(removed, 5), true);
  assert.deepEqual(normalize({ mode: 'tabs', tabIds: [5], baseline: [5, 5, -1, 'x', 9] }).baseline, [5, 9]);
  assert.deepEqual(normalize({ mode: 'tabs' }).baseline, []);
});

test('keyed: a baseline tab never becomes a descendant; a new tab opened from an owned one does', () => {
  const scope = pinMember(normalize({ mode: 'tabs', baseline: [5, 6] }), 6);
  assert.equal(followOpener(scope, { id: 5 }, 6), scope, 'an old tab was not opened from anything of this recording');
  assert.equal(owns(followOpener(scope, { id: 50 }, 6), 50), true);
});

test('keyed: a replaced tab keeps its status under the new id (member stays member, baseline stays baseline)', () => {
  const scope = pinMember(normalize({ mode: 'group', groupId: 7, baseline: [5, 6] }), 6);
  const a = replaceMember(scope, 5, 90);
  assert.equal(inBaseline(a, 90), true);
  assert.equal(inBaseline(a, 5), false);
  assert.equal(owns(a, 90), false, 'it was not a member: it is not one now');
  assert.equal(admitsTab(a, { id: 90, groupId: 7, url: 'https://mail.test/' }, matches), false, 'and the group rule does not take it under its new id');
  const b = replaceMember(scope, 6, 91);
  assert.equal(owns(b, 91), true);
  assert.equal(preexisting(b, 91), true);
  assert.equal(replaceMember(scope, 400, 401), scope, 'a tab it never knew changes nothing');
  const c = withBaseline(scope, 70);
  assert.equal(admitsTab(c, { id: 70, groupId: 7, url: 'https://mail.test/' }, matches), false, 'a tab the browser brought back already discarded is an old tab');
  assert.equal(withBaseline(c, 70), c);
});

test('unkeyed agent recording: its window, group or all-tabs rule covers only tabs created after the start', () => {
  for (const rule of [{ mode: 'group', groupId: 7 }, { mode: 'window', windowId: 2 }, { mode: 'all' }]) {
    const scope = normalizeScope({ ...rule, baseline: [5, 6] });
    assert.equal(inScope(scope, old), false, JSON.stringify(rule));
    assert.equal(inScope(scope, fresh), true, JSON.stringify(rule));
    assert.equal(inScope(scope, { ...fresh, id: 90 }, 5), false, 'a replaced baseline tab (new id, same logical tab) stays out');
  }
  const scope = normalizeScope({ mode: 'group', groupId: 7, baseline: [5] });
  const added = withTab(scope, old);
  assert.equal(inScope(added, old), true, 'added by its id: recorded');
  assert.equal(preexistingTab(added, old), true);
  assert.equal(preexistingTab(scope, old), false);
  assert.equal(preexistingTab(added, fresh), false);
  assert.deepEqual(added.baseline, [5], 'the baseline is kept through scope edits');
  const out = withoutTab(added, old);
  assert.equal(inScope(out, old), false);
  assert.deepEqual(out.removed, [], 'it is simply an old tab again');
  assert.equal(registersForAllPages(normalizeScope({ mode: 'all', baseline: [5] })), false, 'the recorder is never registered for every page: old tabs must not run it');
});

test('the person\'s own recording has no baseline and records its scope as before', () => {
  const win = normalizeScope({ mode: 'window', windowId: 2 });
  assert.equal('baseline' in win, false);
  assert.equal(inScope(win, old), true);
  assert.equal(inScope(normalizeScope({ mode: 'all' }), old), true);
  assert.equal(inScope(normalizeScope({ mode: 'tab', tabIds: [5] }), old), true);
  assert.equal(registersForAllPages(normalizeScope({ mode: 'all' })), true);
  assert.equal(preexistingTab(win, old), false);
});

test('every agent recording has a maximum duration; 480 minutes unless asked, 1 to 1440', () => {
  assert.deepEqual(normalizeAutopilot(undefined), { idleMinutes: null, exportVideo: false, exportSop: false, maxMinutes: 480 });
  assert.deepEqual(normalizeAutopilot(null), normalizeAutopilot({}));
  assert.equal(MAX_MINUTES_DEFAULT, 480);
  assert.equal(normalizeAutopilot({ maxMinutes: 30 }).maxMinutes, 30);
  assert.equal(normalizeAutopilot({ maxMinutes: 0.2 }).maxMinutes, 1);
  assert.equal(normalizeAutopilot({ maxMinutes: 99999 }).maxMinutes, 1440);
  for (const bad of [0, -5, 'x', null, NaN]) assert.equal(normalizeAutopilot({ maxMinutes: bad }).maxMinutes, 480, String(bad));
  assert.deepEqual(normalizeAutopilot({ idleMinutes: 20, exportVideo: true, exportSop: 1, maxMinutes: '60' }), { idleMinutes: 20, exportVideo: true, exportSop: false, maxMinutes: 60 });
  assert.equal(normalizeAutopilot({ idleMinutes: 0 }).idleMinutes, null);
});

test('an agent recording ends by itself at the earliest of: maximum duration, no tab ever claimed, idle', () => {
  const base = { startedAt: 1000, autopilot: normalizeAutopilot({}), hadTab: true };
  assert.deepEqual(stopDeadline(base), { at: 1000 + 480 * 60000, reason: 'max_duration' }, 'with the idle stop off the maximum still applies');
  assert.deepEqual(stopDeadline({ startedAt: 1000 }), { at: 1000 + 480 * 60000, reason: 'max_duration' }, 'a record with no autopilot at all has the default');
  assert.deepEqual(stopDeadline({ ...base, autopilot: normalizeAutopilot({ maxMinutes: 10 }) }), { at: 1000 + 600000, reason: 'max_duration' });
  assert.deepEqual(stopDeadline({ ...base, hadTab: false }), { at: 121000, reason: 'no_tabs' });
  assert.deepEqual(stopDeadline({ ...base, hadTab: false }, { noTabsMs: 5000 }), { at: 6000, reason: 'no_tabs' });
  const idle = { ...base, autopilot: normalizeAutopilot({ idleMinutes: 3 }), lastActivityAt: 1000 };
  assert.deepEqual(stopDeadline(idle), { at: idleDeadline(idle), reason: 'idle' });
  assert.equal(stopDeadline({ ...idle, hadTab: false }).reason, 'no_tabs', 'two minutes come before three');
  // a recording that never had a tab has nothing to be idle in: a shorter idle stop does not end it first
  const bare = { ...idle, hadTab: false, emptySince: 1000, autopilot: normalizeAutopilot({ idleMinutes: 1 }) };
  assert.deepEqual(stopDeadline(bare), { at: 121000, reason: 'no_tabs' });
  // its first tab starts the idle clock: the wait for that tab is not counted as idle time in it
  const held = withFirstTab(bare, 91000);
  assert.deepEqual({ hadTab: held.hadTab, emptySince: held.emptySince, lastActivityAt: held.lastActivityAt }, { hadTab: true, emptySince: null, lastActivityAt: 91000 });
  assert.deepEqual(stopDeadline(held), { at: 151000, reason: 'idle' });
  assert.equal(withFirstTab(held, 99000), held, 'only the first tab moves the clock');
  assert.equal(withFirstTab({ ...base, hadTab: undefined }, 5000).lastActivityAt, undefined, 'a record from before this rule is left as it is');
  assert.equal(stopDeadline({ ...idle, emptySince: 2000 }).reason, 'idle', 'a tab that was claimed and then closed is the idle rule, not no_tabs');
  assert.equal(stopDeadline({ ...base, emptySince: 2000 }).reason, 'max_duration', 'claimed, closed, idle stop off: only the maximum ends it');
  assert.deepEqual(stopDeadline({ ...base, autopilot: normalizeAutopilot({ idleMinutes: 600, maxMinutes: 5 }), lastActivityAt: 1000 }), { at: 1000 + 300000, reason: 'max_duration' });
  assert.deepEqual(stopDeadline({ ...base, autopilot: { maxMinutes: 8 } }, { minuteMs: 1000 }), { at: 9000, reason: 'max_duration' });
  assert.equal(stopDeadline(null), null);
  assert.equal(stopDeadline({ ...base, hadTab: undefined }).reason, 'max_duration', 'a record from before this rule is not ended for having no tab');
});

test('after a browser restart a recording with no tab again ends as interrupted after the no-tab period, unless its agent claims one', () => {
  const live = { startedAt: 1000, autopilot: normalizeAutopilot({}), hadTab: true, lastActivityAt: 5000, emptySince: null };
  const restarted = afterRestart(live, 600000);
  assert.equal(restarted.restartedAt, 600000);
  assert.equal(stopDeadline(restarted).reason, 'max_duration', 'the clock waits until the recording is known to hold no tab');
  // the worker finds no open tab in its scope (tab ids died with the browser session)
  const empty = withOccupancy(restarted, false, 600400);
  assert.equal(empty.emptySince, 600400);
  assert.deepEqual(stopDeadline(empty), { at: 720000, reason: 'interrupted' });
  assert.deepEqual(stopDeadline(empty, { noTabsMs: 15000 }), { at: 615000, reason: 'interrupted' });
  assert.equal(withOccupancy(empty, false, 650000), empty, 'still empty: the clock does not move');
  // its agent claims a tab with its key in time: the clock is off and it records on
  const claimed = withOccupancy(empty, true, 660000);
  assert.deepEqual([claimed.restartedAt, claimed.emptySince, claimed.hadTab], [null, null, true]);
  assert.equal(stopDeadline(claimed).reason, 'max_duration');
  // and a tab that closes after that is normal use: it runs to its cap, no restart clock
  const closed = withOccupancy(claimed, false, 700000);
  assert.deepEqual(stopDeadline(closed), { at: 1000 + 480 * 60000, reason: 'max_duration' });
  // with an idle stop, whichever comes first
  const idleEmpty = withOccupancy(afterRestart({ ...live, autopilot: normalizeAutopilot({ idleMinutes: 1 }) }, 600000), false, 600000);
  assert.equal(stopDeadline(idleEmpty).reason, 'idle', 'its idle minute is up before the two minutes');
  // a tab closing in normal use, with no restart, starts no such clock
  assert.equal(stopDeadline(withOccupancy(live, false, 9000)).reason, 'max_duration');
  assert.equal(afterRestart(null, 1), null);
  assert.equal(withOccupancy(null, true, 1), null);
});

test('health says which of a recording\'s tabs were open before it started, by tab id only', () => {
  const h = sessionHealth({ sessionId: 's1', recording: true, tabs: [
    { tabId: 5, open: true, attached: true, lastHeartbeatAt: 1000, preexisting: true },
    { tabId: 50, open: true, attached: true, lastHeartbeatAt: 1000 },
  ] }, 1500);
  assert.equal(h.tabs.find((t) => t.tabId === 5).preexisting, true);
  assert.equal('preexisting' in h.tabs.find((t) => t.tabId === 50), false);
  assert.equal(h.state, 'ok');
  assert.doesNotMatch(JSON.stringify(h), /https?:|title/);
});

test('an Aside task that works without a tab is recorded on; one that cannot be asked about ends after a second try', () => {
  const state = { startedAt: 1000, hadTab: false };
  assert.deepEqual(stopDeadline({ ...state, workingAt: 121000 }), { at: 241000, reason: 'no_tabs' }, 'asked again two minutes later');
  assert.equal(worksWithoutTab({ state: 'running', at: 500 }, state), 'working');
  assert.equal(worksWithoutTab({ state: 'running', at: 500, unsure: true }, { ...state, workUnsure: true }), 'working', 'its own turn runs; only its helpers are not known');
  assert.equal(worksWithoutTab({ state: 'ended', at: 90000 }, state), 'working', 'ended just now: taskEnded ends it and says why');
  assert.equal(worksWithoutTab({ state: 'ended', at: 900 }, state), null, 'a turn that ended before the recording');
  assert.equal(worksWithoutTab({ state: 'none', at: null }, state), null);
  assert.equal(worksWithoutTab(null, state), null, 'the task log cannot be read');
  const silent = { state: 'unknown', at: null, unsure: true };
  assert.equal(worksWithoutTab(silent, state), 'unsure');
  assert.equal(worksWithoutTab(silent, { ...state, workUnsure: true }), null);
});
