import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowReceipt, frozenSpans, modelWindowReceipt } from '../extension/core/window-coverage.js';
import { screenLaneTab } from '../extension/core/screen-model.js';
import { veilAt } from '../extension/core/session.js';

const task = { startedBy: { screen: 'window' } };
const browser = { source: 'session-share', native: true, surface: 'window', state: 'live', frames: 4, firstFrameAt: 120, lastFrameAt: 260 };
const app = { ...browser, source: 'agent-app', label: 'Private app name' };

test('only a requested window counts; neither a monitor, a personal share nor a chat is evidence', () => {
  assert.equal(windowReceipt({ startedBy: { screen: 'off' } }, [browser]), null);
  assert.equal(windowReceipt({ chat: ['Please record this window'] }, []), null);
  const r = windowReceipt(task, [{ ...browser, surface: 'monitor' }, { ...browser, native: false }]);
  assert.equal(r.coverage, 'missing');
  assert.equal(r.frames, 0);
  assert.equal(windowReceipt(task, null).coverage, 'unknown');
});

test('waiting for the first frame, a minimized gap, and a stopped empty stream are distinct', () => {
  const empty = { ...browser, frames: 0, firstFrameAt: null, lastFrameAt: null };
  assert.equal(windowReceipt(task, [], { browserPending: true }).coverage, 'pending');
  const gap = windowReceipt(task, [{ ...empty, gaps: [{ from: 130, to: null }] }], { browserPending: true });
  assert.equal(gap.state, 'gap');
  assert.match(gap.action, /minimized/);
  assert.equal(windowReceipt({ ...task, endedAt: 500 }, [{ ...empty, state: 'ended', partial: true }]).coverage, 'missing');
});

test('saved frames do not conceal a missed app, closed browser, interruption or recovered gap', () => {
  const ended = { ...task, endedAt: 500, appWindowRequests: 1 };
  const saved = { ...browser, state: 'ended', endedAt: 500 };
  const released = { ...app, state: 'ended', endedAt: 400 };
  const good = windowReceipt(ended, [saved, released]);
  assert.equal(good.coverage, 'recorded');
  assert.equal(good.lastFrameAt, 260);
  assert.doesNotMatch(JSON.stringify(good), /Private app name/);
  for (const lanes of [[saved], [saved, { ...released, partial: true }], [saved, { ...released, endReason: 'interrupted' }], [saved, { ...released, gaps: [{ from: 130, to: 150 }] }],
    [{ ...saved, endedAt: 380 }, released], [released]]) {
    assert.equal(windowReceipt(ended, lanes).coverage, 'partial');
  }
  assert.equal(windowReceipt({ ...ended, appWindowRequests: 2 }, [saved, released]).coverage, 'partial');
  assert.equal(windowReceipt({ ...task, appWindowRequests: 1 }, [browser], { appPending: true }).coverage, 'pending');
  assert.equal(windowReceipt({ ...task, appWindowRequests: 2 }, [browser, app], { appPending: true }).coverage, 'partial');
});

test('app-only sessions never claim a browser or invent an app lane', () => {
  const s = { startedBy: { screen: 'app' } };
  const empty = windowReceipt({ ...s, endedAt: 500 }, []);
  assert.equal(empty.state, 'off');
  assert.deepEqual(empty.apps, []);
  assert.equal(empty.coverage, 'missing');
  assert.match(empty.action, /takeover/);
  assert.equal(windowReceipt(s, [app]).coverage, 'recorded');
});

test('selection outside named tabs explains an interrupted browser and a stop before the helper opened a lane', () => {
  const lost = { ...browser, state: 'ended', endReason: 'scope lost', partial: true };
  for (const session of [task, { ...task, endedAt: 600 }]) {
    const r = windowReceipt(session, [lost]);
    assert.equal(r.coverage, 'partial');
    assert.match(r.message, /stopped.*outside the named set/);
    assert.match(r.action, /dedicated window/);
    const missing = windowReceipt({ ...session, windowScopeLost: true }, []);
    assert.equal(missing.coverage, 'missing');
    assert.match(missing.message, /No browser window frames.*outside the named set/);
  }
});

test('a window that never started says why, and losses on a saved lane are counted', () => {
  const whole = { startedBy: { screen: 'window', workspace: true } };
  for (const [windowMissed, text] of [['off', /Window video is off in Settings/], ['helper', /helper was not connected/], ['window', /could not be identified/]]) {
    const plain = windowReceipt({ ...task, windowMissed }, []);
    assert.deepEqual([plain.coverage, plain.reason], ['missing', windowMissed]);
    assert.match(plain.message, text);
    assert.doesNotMatch(plain.message, /workspace/);
    const r = windowReceipt({ ...whole, windowMissed, endedAt: 900 }, []);
    assert.match(r.message, /^Partial workspace coverage: no browser or app window video\./);
    assert.match(r.message, text);
    assert.match(r.action, /saved in Studio/);
    assert.equal(windowReceipt({ ...whole, windowMissed }, [browser]).reason, undefined, 'saved frames outrank a stale reason');
  }
  assert.equal(windowReceipt(whole, [browser]).coverage, 'recorded');
  assert.equal(windowReceipt(whole, [], { browserPending: true }).coverage, 'pending');
  const open = windowReceipt(whole, [{ ...browser, gaps: [{ from: 200, to: null }] }]);
  assert.match(open.message, /1 minimized gap, one still open\./);
  const ended = { ...whole, endedAt: 2000 };
  const lost = windowReceipt(ended, [{ ...browser, state: 'ended', endedAt: 2000, gaps: [{ from: 200, to: 450 }, { from: 900, to: null }] }]);
  assert.match(lost.message, /2 minimized gaps, 1\.4 s without video\.$/);
  const closed = windowReceipt(ended, [{ ...browser, state: 'ended', endedAt: 500, endReason: 'closed' }]);
  assert.deepEqual([closed.coverage, closed.reason], ['partial', undefined]);
  assert.match(closed.message, /Browser video ended 1\.5 s before the recording stopped when its window closed\.$/);
  assert.match(windowReceipt(ended, [{ ...browser, state: 'ended', endedAt: 500, endReason: 'disconnected', partial: true }]).message, /ended 1\.5 s before the recording stopped\.$/);
  const named = windowReceipt({ ...task, endedAt: 2000 }, [{ ...browser, state: 'ended', endedAt: 500, endReason: 'scope lost', partial: true }]).message;
  assert.match(named, /outside the named set/);
  assert.doesNotMatch(named, /before the recording stopped/, 'one explanation for the early end');
});

const S = 1_000_000;
const covered = { ...browser, laneId: -1, startedAt: S, firstFrameAt: S + 100, lastFrameAt: S + 59000, frames: 300, state: 'ended', endedAt: S + 60000,
  foreground: [{ ts: S, tabId: 7 }, { ts: S + 30000, tabId: 8 }],
  covers: [{ from: S + 10000, to: S + 24000 }, { from: S + 40000, to: S + 52000 }],
  still: [{ from: S + 10400, to: S + 24000 }, { from: S + 40000, to: S + 46000 }], pictureAt: S + 58000 };
const chat = ms => ({ ts: S + ms, kind: 'chat', tabId: 0 });
const step = (ms, tabId, kind = 'click') => ({ ts: S + ms, kind, tabId });

test('a covered, still window is frozen only where chat or the tab in front logged work the picture never showed', () => {
  assert.deepEqual(frozenSpans(covered, []), []);
  assert.deepEqual(frozenSpans({ ...covered, covers: [] }, [chat(12000)]), []);
  assert.deepEqual(frozenSpans(covered, [chat(5000), chat(30000), chat(47000), chat(58000)]), [], 'work outside the still stretches');
  assert.deepEqual(frozenSpans(covered, [chat(23500)]), [], 'a row in the last second may be the change that ended the stretch');
  assert.deepEqual(frozenSpans(covered, [step(12000, 8), step(13000, -1, 'marker'), step(14000, 7, 'focus'), step(15000, 7, 'gap'), step(41000, 7)]), [],
    'steps of tabs behind, of the lane itself and steps that paint nothing prove nothing');
  assert.deepEqual(frozenSpans(covered, [step(41000, 8), step(16000, 7), chat(13000), chat(20000)]),
    [{ from: S + 13000, to: S + 24000 }, { from: S + 41000, to: S + 46000 }]);
});

test('a live covered window counts once the stretch outlasts the lane record\'s save delay', () => {
  const live = { ...covered, state: 'live', endedAt: undefined, covers: [{ from: S + 10000, to: null }], still: [], pictureAt: S + 9000 };
  assert.deepEqual(frozenSpans(live, [chat(11000)], S + 18500), []);
  assert.deepEqual(frozenSpans(live, [chat(11000)], S + 19500), [{ from: S + 11000, to: S + 19500, open: true }]);
  assert.deepEqual(frozenSpans({ ...live, pictureAt: S + 15000 }, [chat(11000), chat(16000)], S + 25000), [{ from: S + 16000, to: S + 25000, open: true }]);
  assert.deepEqual(frozenSpans({ ...live, state: 'ended', endedAt: S + 15200 }, [chat(11000)]), [{ from: S + 11000, to: S + 15200 }],
    'a lane that ended with the cover still up keeps the stretch');
});

test('the receipt names the frozen picture at status and at Stop, and stays clean for an idle covered window', () => {
  const session = { ...task, endedAt: S + 60000 };
  const idle = windowReceipt(session, [covered], { rows: [chat(5000)] });
  assert.deepEqual([idle.coverage, idle.frozen, idle.message], ['recorded', undefined, 'Browser window frames saved. No app footage.']);
  const stop = windowReceipt(session, [covered], { rows: [chat(13000), step(41000, 8)] });
  assert.deepEqual([stop.coverage, stop.frozen, stop.state], ['partial', 2, 'ended']);
  assert.equal(stop.message, 'Window covered, picture frozen: 2 stretches, 16 s.');
  assert.match(stop.action, /^Pages and chat were still recorded\..*another monitor is fine.*launch switch named under Record real window video/);
  const live = { ...covered, state: 'live', endedAt: undefined, covers: [{ from: S + 10000, to: null }], still: [], pictureAt: S + 9000, gaps: [{ from: S + 2000, to: S + 3000, reason: 'minimized' }] };
  const status = windowReceipt({ ...task }, [live], { rows: [chat(11000)], browserPending: true });
  assert.equal(status.coverage, 'partial');
  assert.match(status.message, /^Window footage has gaps or ended early\. 1 minimized gap, 1 s without video\. Window covered, picture frozen: 1 stretch, [\d.]+ s so far\.$/);
  assert.match(status.action, /launch switch/);
});

test('Studio holds the picture under a covered mark for exactly the frozen spans, and its receipt agrees', () => {
  const steps = [step(16000, 7), step(41000, 7)];
  const tab = screenLaneTab(covered, steps, null, [{ ts: S + 13000, text: 'Working' }]);
  assert.deepEqual(tab.life, [{ t0: S + 13000, t1: S + 24000, kind: 'covered' }]);
  const model = { session: { ...task, endedAt: S + 60000 }, start: S, end: S + 60000, tabs: [tab] };
  assert.deepEqual(veilAt(model, tab, S + 20000), { kind: 'covered' });
  assert.equal(veilAt(model, tab, S + 12000), null);
  assert.equal(veilAt(model, tab, S + 24000), null);
  assert.equal(modelWindowReceipt(model).message, 'Window covered, picture frozen: 1 stretch, 11 s.');
  const plain = screenLaneTab({ ...covered, covers: undefined, still: undefined }, steps, null, [{ ts: S + 13000, text: 'Working' }]);
  assert.deepEqual(plain.life, []);
  assert.equal(modelWindowReceipt({ ...model, tabs: [plain] }).coverage, 'recorded');
});
