import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCOPE_MODES, normalizeScope, inScope, registersForAllPages, withTab, withoutTab, scopeLabel } from '../extension/core/scope.js';
import { recentRecordings, isAccidental, recordingSummary } from '../extension/core/recordings.js';
import '../extension/shared/privacy.js';

const P = globalThis.ABX.privacy;
const W1 = 1, W2 = 2;
const tabs = [{ id: 10, windowId: W1 }, { id: 11, windowId: W1 }, { id: 20, windowId: W2 }, { id: 21, windowId: W2 }];
const covered = (scope) => tabs.filter((t) => inScope(scope, t)).map((t) => t.id);

test('scope: all, window, tab and chosen tabs cover exactly their tabs', () => {
  assert.deepEqual(covered({ mode: 'all' }), [10, 11, 20, 21]);
  assert.deepEqual(covered({ mode: 'window', windowId: W2 }), [20, 21]);
  assert.deepEqual(covered({ mode: 'tab', tabIds: [11] }), [11]);
  assert.deepEqual(covered({ mode: 'tabs', tabIds: [10, 21] }), [10, 21]);
});

test('scope: tabs opened later join only All tabs and This window (that window)', () => {
  const later1 = { id: 30, windowId: W1 }, later2 = { id: 31, windowId: W2 };
  assert.equal(inScope({ mode: 'all' }, later2), true);
  assert.equal(inScope({ mode: 'window', windowId: W1 }, later1), true);
  assert.equal(inScope({ mode: 'window', windowId: W1 }, later2), false);
  assert.equal(inScope({ mode: 'tab', tabIds: [10] }, later1), false);
  assert.equal(inScope({ mode: 'tabs', tabIds: [10, 20] }, later1), false);
});

test('scope: add and remove a tab in every mode', () => {
  for (const s of [{ mode: 'all' }, { mode: 'window', windowId: W1 }, { mode: 'tab', tabIds: [10] }, { mode: 'tabs', tabIds: [10, 20] }]) {
    const t = { id: 11, windowId: W1 };
    const removed = withoutTab(s, t);
    assert.equal(inScope(removed, t), false, s.mode + ' remove');
    const added = withTab(removed, t);
    assert.equal(inScope(added, t), true, s.mode + ' add back');
    const other = { id: 21, windowId: W2 };
    assert.equal(inScope(withTab(s, other), other), true, s.mode + ' add from another window');
  }
});

test('scope: a replaced tab keeps its logical id', () => {
  assert.equal(inScope({ mode: 'tab', tabIds: [10] }, { id: 99, windowId: W1 }, 10), true);
  assert.equal(inScope(withoutTab({ mode: 'all' }, { id: 99, windowId: W1 }, 10), { id: 99, windowId: W1 }, 10), false);
});

test('scope: content scripts register for every page only for All tabs without removals', () => {
  assert.equal(registersForAllPages({ mode: 'all' }), true);
  assert.equal(registersForAllPages(withoutTab({ mode: 'all' }, tabs[0])), false);
  assert.equal(registersForAllPages({ mode: 'window', windowId: 1 }), false);
  assert.equal(registersForAllPages({ mode: 'tabs', tabIds: [1] }), false);
});

test('scope: a legacy windowId (Only this window) becomes This window', () => {
  assert.deepEqual(normalizeScope(null, 7), { mode: 'window', windowId: 7, tabIds: [], removed: [] });
  assert.deepEqual(normalizeScope(null), { mode: 'all', windowId: null, tabIds: [], removed: [] });
});

test('settings: legacy direct-record preferences are ignored without changing other settings', () => {
  for (const toolbarClick of ['toggle', 'panel', undefined]) {
    const s = P.withDefaults({ toolbarClick, clickToRecord: true, openViewerOnStop: false, quality: 'lite' });
    assert.equal('toolbarClick' in s, false);
    assert.equal('clickToRecord' in s, false);
    assert.equal(s.openViewerOnStop, false);
    assert.equal(s.quality, 'lite');
  }
});

test('settings: Only this window becomes the This window scope', () => {
  assert.equal(P.withDefaults({ onlyThisWindow: true }).recordScope, 'window');
  assert.equal(P.withDefaults({ onlyThisWindow: false }).recordScope, 'all');
  assert.equal(P.withDefaults({ onlyThisWindow: true, recordScope: 'tabs' }).recordScope, 'tabs');
  assert.equal(P.withDefaults(null).recordScope, 'all');
});

// The case from round 2: afrState kept the id of the 16:23 recording after Stop and the popup skipped it,
// showing 12:15 as the last recording (and 16:54 after the 17:01 one).
const at = (h, m) => new Date(2026, 11, 9, h, m).getTime();
const ses = (h, m, extra) => Object.assign({ id: 's' + at(h, m), startedAt: at(h, m), endedAt: at(h, m) + 60000 }, extra);

test('recent: newest first, and the just-stopped recording (still in afrState) is included', () => {
  const list = [ses(12, 15), ses(16, 23), ses(9, 2), ses(11, 40)];
  const r = recentRecordings(list, { limit: 3, activeId: null });
  assert.deepEqual(r.map((s) => s.startedAt), [at(16, 23), at(12, 15), at(11, 40)]);
  const r2 = recentRecordings([ses(16, 54), ses(17, 1), ses(16, 23)], { limit: 3 });
  assert.equal(r2[0].startedAt, at(17, 1));
});

test('recent: the recording in progress and a discarded one are left out; start time falls back to the id', () => {
  const live = ses(18, 0, { endedAt: null });
  const list = [ses(12, 15), live, ses(17, 30, { discardedAt: 1 }), { id: 's' + at(16, 0), name: 'no startedAt' }];
  const r = recentRecordings(list, { limit: 3, activeId: live.id });
  assert.deepEqual(r.map((s) => s.id), ['s' + at(16, 0), 's' + at(12, 15)]);
});

test('accidental: under 3 s with no actions is discarded; any click, typing or navigation keeps it', () => {
  const t0 = at(17, 1);
  assert.equal(isAccidental({ startedAt: t0, endedAt: t0 + 1700, steps: [] }), true);
  assert.equal(isAccidental({ startedAt: t0, endedAt: t0 + 1700, steps: [{ kind: 'focus' }, { kind: 'open' }, { kind: 'frozen' }] }), true);
  assert.equal(isAccidental({ startedAt: t0, endedAt: t0 + 1700, steps: [{ kind: 'click' }] }), false);
  assert.equal(isAccidental({ startedAt: t0, endedAt: t0 + 2500, steps: [{ kind: 'nav' }] }), false);
  assert.equal(isAccidental({ startedAt: t0, endedAt: t0 + 4000, steps: [] }), false);
});

test('recording summary is slim and marks the live one', () => {
  const s = recordingSummary(Object.assign(ses(9, 0), { activity: new Array(48).fill(1), settings: { x: 1 }, hosts: [{ host: 'a', name: 'A', favicon: '', tabs: 1 }] }), 's' + at(9, 0));
  assert.equal(s.recording, true);
  assert.equal('activity' in s, false);
  assert.equal('settings' in s, false);
});

test('group scope: the tabs of one tab group, whatever window they are in', () => {
  const s = normalizeScope({ mode: 'group', groupId: 42 });
  assert.deepEqual(s, { mode: 'group', windowId: null, tabIds: [], removed: [], groupId: 42 });
  assert.equal(inScope(s, { id: 1, windowId: 1, groupId: 42 }), true);
  assert.equal(inScope(s, { id: 2, windowId: 9, groupId: 42 }), true);
  assert.equal(inScope(s, { id: 3, windowId: 1, groupId: 7 }), false);
  assert.equal(inScope(s, { id: 4, windowId: 1, groupId: -1 }), false);
  assert.equal(inScope(s, { id: 5, windowId: 1 }), false);
  // no group id: nothing is covered, and an ungrouped tab (-1) never matches
  for (const groupId of [undefined, null, -1, 'x', 1.5, '']) {
    const none = normalizeScope({ mode: 'group', groupId });
    assert.equal(none.groupId, null);
    assert.equal(inScope(none, { id: 1, windowId: 1, groupId: -1 }), false);
  }
  // a tab added by hand stays in, one removed by hand stays out, as in every other mode
  assert.equal(inScope(withTab(s, { id: 8, windowId: 1, groupId: -1 }), { id: 8, windowId: 1, groupId: -1 }), true);
  assert.equal(inScope(withoutTab(s, { id: 1, windowId: 1, groupId: 42 }), { id: 1, windowId: 1, groupId: 42 }), false);
  assert.equal(registersForAllPages(s), false);
  assert.equal(scopeLabel(s), 'Tab group');
  // the other modes are unchanged and carry no group id
  assert.equal('groupId' in normalizeScope({ mode: 'window', windowId: 3 }), false);
  assert.equal(SCOPE_MODES.includes('group'), false);
});
