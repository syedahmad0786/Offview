// An agent in the person's own Chrome: the window stays where the person left it, and the recording lets go of the tabs
// when the agent's connection ends. The browser side is tests/e2e/own-browser.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuietWindow } from '../extension/agent/quiet-window.js';
import { agentAway, agentBack, withoutOldTabs, stopDeadline, normalizeAutopilot, AWAY_MS } from '../extension/core/active-sessions.js';
import { owns } from '../extension/core/session-membership.js';

function chromeWith(state, focused, selected = 1) {
  const windows = [{ id: 9, state, focused }];
  const tabs = [1, 2, 3, 4].map(id => ({ id, windowId: 9, index: id - 1, active: id === selected, lastAccessed: id === 2 ? 50 : id }));
  const calls = [];
  globalThis.chrome = {
    windows: { WINDOW_ID_NONE: -1, getAll: async () => windows.map(w => ({ ...w })), get: async id => ({ ...windows.find(w => w.id === id) }),
      update: async (id, o) => { calls.push(['window', id, o]); } },
    tabs: { get: async id => ({ ...tabs.find(t => t.id === id) }), query: async q => tabs.filter(t => (q.active == null || t.active === q.active) && (q.windowId == null || t.windowId === q.windowId)),
      update: async (id, o) => { calls.push(['tab', id, o]); for (const t of tabs) t.active = t.id === id; },
      create: async o => { calls.push(['create', o]); const tab = { ...o, id: 20 }; tabs.push(tab); return tab; } },
  };
  return { windows, tabs, calls };
}
// Tabs 1 and 2 are the person's, 3 and 4 the agent's. Chrome selects tab 4, which it opened, and comes to the front.
function agentAt(t, state, focused, selected) {
  const b = chromeWith(state, focused, selected);
  let at = 10000, there = true;
  const quiet = createQuietWindow({ agentTab: id => there && [3, 4].includes(id), working: () => there, now: () => at });
  t.after(async () => { there = false; await quiet.look(); delete globalThis.chrome; });
  const raised = () => { b.windows[0].state = 'normal'; b.windows[0].focused = true; quiet.focused(9); };
  return { ...b, quiet, raised, later: ms => { at += ms; }, opensTab: () => { for (const x of b.tabs) x.active = x.id === 4; return quiet.opened(4, 3); } };
}

test('a minimized window that a page’s window.open brought up is minimized again, with the person’s tab selected', async t => {
  const a = agentAt(t, 'minimized', false);
  await a.quiet.look();
  a.later(500);
  a.raised();
  a.later(9);
  await a.quiet.look(); // the clock can strike in between: what Chrome did by itself is not how the person left it
  await a.opensTab();
  assert.deepEqual(a.calls, [['window', 9, { state: 'minimized' }], ['tab', 1, { active: true }]]);
});

test('a covered window goes back behind, and is not minimized', async t => {
  const a = agentAt(t, 'normal', false);
  await a.quiet.look();
  a.later(500);
  a.raised();
  await a.opensTab();
  assert.deepEqual(a.calls, [['window', 9, { focused: false }], ['tab', 1, { active: true }]]);
});

test('a window the person is using, or has just brought up, is left alone, and so are the person’s own new tabs', async t => {
  const front = agentAt(t, 'normal', true);
  await front.quiet.look();
  await front.opensTab();
  assert.deepEqual(front.calls, []);
  const back = agentAt(t, 'minimized', false);
  await back.quiet.look();
  back.later(500);
  back.raised();
  back.later(200);
  await back.opensTab();
  assert.deepEqual(back.calls, [], 'the person brought it up 200 ms ago');
  const own = agentAt(t, 'minimized', false);
  await own.quiet.look();
  await own.quiet.opened(2, 1);
  assert.deepEqual(own.calls, []);
});

test('minimized on the agent’s tab: the person’s last own tab is selected, so the next click does not bring Chrome up', async t => {
  const a = agentAt(t, 'minimized', false, 3);
  await a.quiet.look();
  assert.deepEqual(a.calls, [['tab', 2, { active: true }]]);
});

test('Offview opens a link beside its page, and selects it only for a person who is looking at that page', async t => {
  const hidden = agentAt(t, 'minimized', false);
  await hidden.quiet.open(3, 'https://a.example/', true);
  assert.deepEqual(hidden.calls, [['create', { windowId: 9, index: 3, openerTabId: 3, url: 'https://a.example/', active: false }]]);
  const watched = agentAt(t, 'normal', true, 3);
  await watched.quiet.open(3, 'https://a.example/', true);
  await watched.quiet.open(3, 'https://b.example/', false);
  assert.deepEqual(watched.calls.map(c => c[1].active), [true, false]);
});

const scope = { mode: 'tabs', tabIds: [3], descendants: [4], removed: [], shared: [], baseline: [1, 2], follow: ['https://a.example/*'], followOpeners: true };
const live = { startedAt: 1000, lastActivityAt: 5000, hadTab: true, autopilot: normalizeAutopilot({ idleMinutes: 30 }), connected: true, scope };

test('an agent that is gone has no tab in the recording, and the recording ends unless it comes back', () => {
  const away = agentAway(live, 6000);
  assert.equal(owns(away.scope, 3) || owns(away.scope, 4), false);
  assert.deepEqual([away.scope.follow, away.scope.followOpeners], [[], false], 'no rule brings one in');
  assert.deepEqual(stopDeadline(away), { at: 6000 + AWAY_MS, reason: 'agent_gone' });
  assert.equal(agentAway(away, 9000), away, 'the first end counts');
  const back = agentBack(away);
  assert.equal(owns(away.held.scope, 3), true, 'its pages hand in what they had');
  assert.deepEqual([back.scope, back.away, back.held, stopDeadline(back).reason], [scope, undefined, undefined, 'idle']);
  assert.equal(agentAway({ ...live, connected: undefined }, 6000).away, undefined, 'only an agent in the person’s own Chrome');
});

test('the bridge alone going away keeps the tabs, until it is known that the agent went too', () => {
  const alone = agentAway(live, 6000, false);
  assert.equal(owns(alone.scope, 3), true);
  assert.equal(stopDeadline(alone).reason, 'agent_gone', 'the bridge may never come back');
  assert.equal(agentAway(alone, 7000, false), alone);
  const gone = agentAway(alone, 8000);
  assert.deepEqual([owns(gone.scope, 3), gone.away.at], [false, 8000]);
  assert.deepEqual(agentBack(gone).scope, scope);
});

test('after a browser restart an agent that returns gets none of the old tab numbers, which may be the person’s tabs now', () => {
  const back = agentBack(withoutOldTabs(agentAway(live, 6000), [3, 4, 5]));
  assert.deepEqual([3, 4, 5].filter(id => owns(back.scope, id)), []);
  assert.deepEqual([back.scope.baseline, back.scope.follow, back.held], [[3, 4, 5], [], undefined]);
  const away = withoutOldTabs(agentAway(live, 6000), [3]);
  assert.deepEqual([away.held, stopDeadline(away).reason], [undefined, 'agent_gone']);
});
