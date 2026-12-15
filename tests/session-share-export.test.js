import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReplayOverview } from '../extension/core/session.js';
import { automaticScreen, screenLaneTab } from '../extension/core/screen-model.js';
import { screenDirector, buildScenePlan } from '../extension/core/export-scenes.js';
import { defaultVideoJob, walkthroughAnswer } from '../extension/viewer-export.js';

const lane = { laneId: -1, source: 'session-share', surface: 'window', startedAt: 1000, firstFrameAt: 1500, endedAt: 24000, frames: 3,
  foreground: [{ ts: 3000, tabId: 11 }, { ts: 5000, tabId: 22 }, { ts: 6000, tabId: 11 }, { ts: 8000, tabId: null }] };
const app = { ...lane, laneId: -2, source: 'agent-app', firstFrameAt: 11500, endedAt: 13000 };
const manual = { ...lane, laneId: -3, source: 'extension' };
function overview(screens = [lane, app, manual]) {
  const session = { id: 'local', startedAt: 1000, endedAt: 25000 };
  const pages = [{ tabId: 11, t0: 1000, t1: 25000, firstFull: 1001 }];
  const steps = [2000, 3500, 5200, 8100, 12500].map(ts => ({ tabId: 11, kind: 'click', ts }));
  steps.push({ tabId: 11, kind: 'note', ts: 16000, text: 'No duplicate card' });
  return buildReplayOverview({ session, start: 1000, end: 25000, pages }, [{ tabId: 11, url: 'https://fixture.example' }], steps, { screens });
}

test('automatic video uses only granted source/surface pairs with recorded frames', () => {
  for (const l of [manual, { ...lane, frames: 0 }, { ...lane, firstFrameAt: null }, { ...app, surface: 'monitor' }]) {
    assert.equal(automaticScreen(screenLaneTab(l)), false);
  }
  const model = overview([manual, { ...lane, surface: 'monitor' }]);
  assert.deepEqual(defaultVideoJob({ model }, {}).tabIds, [11, -1]);
  const only = defaultVideoJob({ model, removedLanes: new Set([11]) }, {});
  assert.deepEqual(only.tabIds, [-1]);
  assert.equal(only.includeScreens, true);
  assert.equal(defaultVideoJob({ model: overview([manual]) }, {}).includeScreens, false);
});

test('takeover beats either browser surface; clicks cut away only with known, different foreground', () => {
  const { at } = screenDirector(overview([lane, app, { ...lane, laneId: -4, surface: 'monitor', firstFrameAt: 1750 }]));
  assert.deepEqual([1499, 1500, 2000, 3500, 5200, 6000, 8100, 9600, 11499, 11500, 12999, 13000, 23999, 24000].map(at),
    [null, -1, -1, -1, 11, -1, 11, -1, -1, -2, -2, -1, -1, null]);
});

test('a minimized window shows a timeline gap and falls back until the next keyframe', () => {
  const model = overview([{ ...lane, foreground: [{ ts: 1000, tabId: 11 }], gaps: [{ from: 13500, to: 17000, reason: 'minimized' }, { from: 21000, to: null, reason: 'minimized' }] }]);
  const { at } = screenDirector(model);
  assert.deepEqual([13499, 13500, 16000, 17000, 21000, 23000].map(at), [-1, null, null, -1, null, null]);
  assert.deepEqual(model.tabs.find(t => t.kind === 'screen').life.map(s => [s.t0, s.t1]), [[13500, 17000], [21000, 24000]]);
  const plan = buildScenePlan(model, { range: { from: 1000, to: 25000 } });
  assert.ok(plan.scenes.find(s => s.tabId === 11 && s.spans.some(p => p.from <= 14000 && p.to >= 16900)));
});

test('walkthrough and full keep screen-only intervals, transitions and page fallback without duplicating cards', async () => {
  const model = overview();
  for (const cut of ['walkthrough', 'full']) {
    const job = defaultVideoJob({ model, prefs: { export: { cut } } }, {});
    assert.equal((await walkthroughAnswer({ model }, job)).story, null);
    assert.equal(job.range.from, model.start);
    const p = buildScenePlan(model, job);
    assert.equal(p.frames, 360);
    assert.equal(p.skippedMs, 0);
    assert.deepEqual(p.scenes.map(s => s.tabId), [11, -1, 11, -1, 11, -1, -2, -1, 11]);
    assert.ok(p.scenes.every(s => !s.cardFrames));
  }
});

test('walkthrough shortens only still gaps between recorded screen changes, including single-frame updates', () => {
  const act = new Uint8Array(23);
  act[0] = act[8] = 1;
  act.fill(5, 11, 15);
  const model = overview([{ ...lane, firstFrameAt: 1000, endedAt: 25000, act }]);
  const job = defaultVideoJob({ model, removedLanes: new Set([11]), prefs: { export: { cut: 'walkthrough' } } }, {});
  const plan = buildScenePlan(model, job);
  assert.ok(plan.skippedMs > 6000);
  assert.equal(plan.fastMs, 0);
  const spans = plan.scenes.flatMap(s => s.spans);
  assert.equal(spans[0].from, 1000);
  assert.equal(spans.at(-1).to, 25000);
  for (const [from, to] of [[9000, 10000], [12000, 16000]]) {
    assert.ok(spans.some(s => s.from <= from && s.to >= to && !s.rate));
  }
  assert.equal(buildScenePlan(model, { ...job, skip: false }).frames, 360);
});
