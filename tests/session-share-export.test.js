import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReplayOverview } from '../extension/core/session.js';
import { automaticScreen, screenLaneTab } from '../extension/core/screen-model.js';
import { screenDirector, buildScenePlan } from '../extension/core/export-scenes.js';
import { defaultVideoJob, walkthroughAnswer } from '../extension/viewer-export.js';
import { videoJob } from '../extension/core/export-length.js';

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
  assert.deepEqual(defaultVideoJob({ model }, {}).tabIds, [11]);
  const only = defaultVideoJob({ model, removedLanes: new Set([11]) }, {});
  assert.equal(only, null);
  const stale = defaultVideoJob({ model: overview(), prefs: { export: { includeScreens: true, unblurred: true } } }, {});
  assert.deepEqual([stale.tabIds, stale.includeScreens, stale.unblurred], [[11], false, false]);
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
    const job = videoJob(model, { cut, fps: 15, speed: 1, includeScreens: true }, { selected: new Set([11, -1, -2]), activity: [] });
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
  const job = videoJob(model, { cut: 'walkthrough', fps: 15, speed: 1, includeScreens: true }, { selected: new Set([-1]), activity: [] });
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

test('a marked 90-second freeze is cut only from walkthroughs, with usable page actions retained', () => {
  const session = { id: 'covered', startedAt: 1000, endedAt: 101000 };
  const pages = [{ tabId: 11, t0: 1000, t1: 101000, firstFull: 1001 }];
  const steps = [6000, 48000, 94000].map(ts => ({ ts, tabId: 11, kind: 'click' }));
  const still = [{ from: 5000, to: 96000 }];
  const screen = { ...lane, firstFrameAt: 1000, endedAt: 101000, foreground: [{ ts: 1000, tabId: 11 }], covers: still, still };
  const model = buildReplayOverview({ session, start: 1000, end: 101000, pages }, [{ tabId: 11, url: 'https://fixture.example' }], steps, { screens: [screen] });
  const window = model.tabs.find(t => t.tabId === -1);
  assert.deepEqual(window.life, [{ kind: 'covered', t0: 6000, t1: 96000 }]);
  const scenes = (plan, id) => plan.scenes.filter(s => s.tabId === id).flatMap(s => s.spans);
  const range = { from: 1000, to: 101000 };
  const opts = { range, fps: 15, skip: true };
  const plan = buildScenePlan(model, opts);
  assert.ok(scenes(plan, -1).every(s => s.to <= 6000 || s.from >= 96000));
  for (const { ts } of steps) assert.ok(scenes(plan, 11).some(s => s.from <= ts && s.to > ts));
  for (const layout of ['director', 'grid']) {
    const only = buildScenePlan(model, { ...opts, layout, tabIds: [-1] });
    assert.equal(only.frames, 150);
    assert.equal(only.skippedMs, 90000);
    assert.deepEqual(only.scenes.flatMap(s => s.spans.map(p => [p.from, p.to])), [[1000, 6000], [96000, 101000]]);
  }
  assert.equal(buildScenePlan(model, { ...opts, skip: false }).frames, 1500);
  assert.equal(buildScenePlan(model, { ...opts, skip: false, range: { from: 20000, to: 30000 } }).frames, 150);
  assert.equal(screenDirector(model).at(48000), -1);
  assert.equal(window.screen.gaps, undefined);
});
