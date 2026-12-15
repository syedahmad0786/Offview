import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReplayOverview, buildReplayStage, buildSession } from '../extension/core/session.js';
import { buildScenePlan, selectVideoModel } from '../extension/core/export-scenes.js';
import { createDirector, decideTab } from '../extension/core/director.js';
import { sopSteps } from '../extension/core/sop.js';
import { screenStep } from '../extension/core/screen-steps.js';
import { withoutScreens } from '../extension/core/screen-model.js';

// One page tab (tabId 7) acting at 10-14 s, one screen lane (-1) from 2 s to 60 s.
const T0 = 1_800_000_000_000;
const meta = (ts) => ({ type: 4, timestamp: ts, data: { href: 'https://app.example.com/', width: 1280, height: 800 } });
const full = (ts) => ({ type: 2, timestamp: ts, data: { node: { type: 0, childNodes: [], id: 1 } } });
const click = (ts) => ({ type: 3, timestamp: ts, data: { source: 2, type: 2, id: 5, x: 10, y: 10 } });
function dump({ steps = [], act = null } = {}) {
  const events = [meta(T0), full(T0 + 1), click(T0 + 10000), click(T0 + 12000), click(T0 + 14000), click(T0 + 60000)];
  return {
    format: 'afr-session', version: 2, session: { id: 's', name: 'x' },
    tabs: [{ tabId: 7, url: 'https://app.example.com/', title: 'App' }],
    chunks: [{ tabId: 7, pageId: 'p', seq: 0, t0: T0, t1: T0 + 60000, events }],
    steps: [
      { tabId: 7, ts: T0 + 10000, kind: 'click', label: 'Clicked "Save"', verb: 'Clicked', target: 'Save' },
      { tabId: 7, ts: T0 + 12000, kind: 'click', label: 'Clicked "Save"', verb: 'Clicked', target: 'Next' },
      { tabId: 7, ts: T0 + 59800, kind: 'click', label: 'Clicked "Done"', verb: 'Clicked', target: 'Done' },
      screenStep('screen', -1, 'PowerShell', T0 + 2000),
      ...steps,
      screenStep('screen-end', -1, 'PowerShell', T0 + 60000),
    ],
    screens: [{ laneId: -1, label: 'PowerShell', surface: 'window', w: 1600, h: 900, startedAt: T0 + 2000, endedAt: T0 + 60000, lastFrameAt: T0 + 50000, act: act || new Uint8Array(58), state: 'ended' }],
  };
}

test('a screen lane becomes a lane of the model with its size, span and name, never idle', () => {
  const m = buildSession(dump());
  const lane = m.tabs.find((t) => t.tabId === -1);
  assert.ok(lane);
  assert.equal(lane.kind, 'screen');
  assert.equal(lane.name, 'PowerShell');
  assert.equal(lane.start, T0 + 2000);
  assert.equal(lane.end, T0 + 60000);
  assert.deepEqual(lane.sizes[0], { ts: T0 + 2000, w: 1600, h: 900 });
  assert.equal(lane.idle, false);
  assert.equal(lane.events.length, 0);
  assert.equal(m.tabs.length, 2);
});

test('indexed replay keeps a screen lane and its markers when selected without page checkpoints', () => {
  const d = dump({ steps: [screenStep('marker', -1, 'deployed', T0 + 40000)] });
  const overview = buildReplayOverview({
    session: d.session, start: T0, end: T0 + 30000, pages: [{ tabId: 7, t0: T0, t1: T0 + 30000 }],
  }, d.tabs, d.steps, { screens: d.screens });
  assert.equal(overview.end, T0 + 60000);
  const selected = selectVideoModel(overview, [-1]);
  const range = { from: T0 + 40000, to: T0 + 42000 };
  const stage = buildReplayStage(selected, [], range);
  assert.deepEqual(stage.tabs.map(t => [t.tabId, t.kind, t.events.length]), [[-1, 'screen', 0]]);
  assert.deepEqual(sopSteps(stage).map(({ s }) => s.kind), ['marker']);
  assert.equal(buildScenePlan(selected, { range }).scenes[0].site, 'App window');
  assert.deepEqual(selectVideoModel(overview, [7]).screenSteps, []);
});

test('retained checkpoints and screen GOPs do not extend a trimmed replay', () => {
  const d = dump({ steps: [screenStep('marker', -1, 'Keep me', T0 + 19000)] });
  d.session.trim = { from: T0 + 15000, to: T0 + 25000 };
  d.screens.push({ ...d.screens[0], laneId: -2, lastFrameAt: T0 + 13000, endedAt: T0 + 14000 });
  d.screens[0].trimmed = { from: T0 + 16000, to: T0 + 24000 };
  const overview = buildReplayOverview({
    session: d.session, start: T0, end: T0 + 60000, pages: [{ tabId: 7, t0: T0, t1: T0 + 60000 }],
  }, d.tabs, d.steps, { screens: d.screens });
  for (const model of [buildSession(d), overview]) {
    assert.deepEqual({ from: model.start, to: model.end }, d.session.trim);
    assert.equal(model.playStart, d.session.trim.from);
    assert.deepEqual(model.tabs.filter(t => t.kind === 'screen').map(t => [t.tabId, t.start, t.end]), [[-1, T0 + 16000, T0 + 24000]]);
    assert.deepEqual(model.steps.map(s => s.target), ['Keep me']);
    assert.equal(model.tabs.find(t => t.tabId === 7).start, T0);
  }
});

test('lane start and end steps are minor; markers and leaving the browser are steps (SOP, Director)', () => {
  const m = buildSession(dump({ steps: [screenStep('away', -1, '', T0 + 20000), screenStep('back', -1, '', T0 + 30000), screenStep('marker', -1, 'deployed', T0 + 40000)] }));
  const kinds = sopSteps(m).map((x) => x.s.kind);
  assert.deepEqual(kinds, ['click', 'click', 'away', 'marker', 'click']);
  assert.deepEqual(m.screenSteps.map((s) => s.kind), ['away', 'back', 'marker', 'screen-end']);
});

test('Director: cuts to the screen lane when he leaves the browser and on a marker, back to the tab after', () => {
  const m = buildSession(dump({ steps: [screenStep('away', -1, '', T0 + 20000), screenStep('back', -1, '', T0 + 30000), screenStep('marker', -1, 'deployed', T0 + 40000)] }));
  const dir = createDirector();
  const at = (s) => decideTab(dir, m, T0 + s * 1000);
  assert.equal(at(11), 7);
  assert.equal(at(21), -1);       // left the browser
  assert.equal(at(29), -1);       // still away: holds
  assert.equal(at(40.2), -1);     // marker
  assert.equal(at(59.9), 7);      // the tab acts again at 60 s, after the marker's hold
});

test('Director never cuts to a screen lane because its pixels changed', () => {
  const act = new Uint8Array(58).fill(10); // the screen changed every second, as much as it can
  const m = buildSession(dump({ act }));
  const dir = createDirector();
  const seen = new Set();
  for (let s = 9; s <= 59; s += 0.5) seen.add(decideTab(dir, m, T0 + s * 1000));
  assert.deepEqual([...seen], [7]);
});

test('sustained screen change counts as activity for skip-idle, a blinking cursor does not', () => {
  const act = new Uint8Array(58);
  act[30] = 2; act[31] = 6;
  const m = buildSession(dump({ act }));
  const scr = m.act.filter((a) => a.tabId === -1 && a.w < 1);
  assert.equal(scr.length, 1);
  assert.equal(scr[0].ts, T0 + 2000 + 31 * 1000 + 500);
});

test('a marker with no screen source (lane 0) is shown on the lane or tab recording at that moment', () => {
  const m = buildSession(dump({ steps: [Object.assign(screenStep('marker', 0, 'checkpoint', T0 + 15000))] }));
  const mk = m.steps.find((s) => s.kind === 'marker');
  assert.equal(mk.tabId, -1);
});

test('withoutScreens: an export without screen video has no lane, no lane step, no lane activity, and Director never picks a lane', () => {
  const m = buildSession(dump({ steps: [screenStep('marker', -1, 'PowerShell', T0 + 20000, { label: 'look' }), screenStep('away', -1, 'PowerShell', T0 + 30000)] }));
  assert.ok(m.tabs.some((t) => t.kind === 'screen'));
  const x = withoutScreens(m);
  assert.deepEqual(x.tabs.map((t) => t.tabId), [7]);
  assert.ok(x.steps.every((s) => s.tabId >= 0) && x.steps.length > 0);
  assert.ok(x.act.every((a) => a.tabId >= 0));
  assert.deepEqual(x.screenSteps, []);
  assert.ok(sopSteps(x, null).every(({ s }) => s.tabId === 7));
  const dir = createDirector();
  for (let t = T0; t <= T0 + 60000; t += 500) assert.equal(decideTab(dir, x, t, { speed: 1 }), 7);
  assert.equal(withoutScreens(x), x);
  assert.ok(m.tabs.some((t) => t.kind === 'screen'), 'the viewer model is not changed');
});
