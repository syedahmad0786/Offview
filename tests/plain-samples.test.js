import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainClips, plainScenePlan } from '../extension/core/plain-video.js';
import { compileEdit, sidecar, sourceTime } from '../extension/core/edit-list.js';
import { landingFrame, pageBlock } from '../extension/media/page-time.js';
import { addVideoEventActivity } from '../extension/core/export-scenes.js';

const start = 1523, end = 194000;
const page = (lane, firstPageMs, snapshots = []) => ({ lane, firstPageMs, snapshots, kind: 'page', viewable: true, openToMs: end });
const step = (lane, t, kind) => ({ lane, t, kind });
const pages = [page(1, start), page(2, 12981, [185889])];
const actions = [step(2, 67659, 'click'), step(1, 183900, 'click'), step(2, 185413, 'nav'), step(2, 185865, 'spa'), step(2, 186883, 'click')];

for (const fps of [15, 30]) test(`Plain ${fps} fps enters a redirected reload on its saved page, not a prohibited hold`, () => {
  const clips = plainClips(pages, actions, end, fps);
  const tl = { lanes: pages, steps: actions, durationMs: end,
    scenes: clips.map((c, i) => ({ scene: i + 1, fromMs: c.from, toMs: c.to, lane: c.lane })) };
  const compiled = compileEdit({ offviewEdit: 1, fps, segments: [{ from: start, to: end }] }, tl);
  assert.equal(compiled.frames, Math.round((end - start) * fps / 1000));
  const lane = { lane: 2, pages: [{ fromMs: 185413, readyMs: 185889, url: 'https://example.test/' }] };
  const tab = { navs: [{ ts: 185865, url: 'https://example.test/redirect' }] };
  let prev = start - 1;
  const seen = [];
  for (const [i, item] of compiled.items.entries()) {
    assert.equal(item.outFrame, clips[i].outFrame);
    assert.equal(item.from, compiled.items[i - 1]?.to ?? start);
    item.samples = clips[i].samples;
    for (let k = 0; k < item.frames; k++) {
      const t = sourceTime(item, k, fps);
      assert.ok(prev < t && item.from <= t && t < item.to);
      if (item.lane === 2 && pageBlock({ timeline: { gaps: [] }, session: {} }, lane, t)) {
        assert.notEqual(landingFrame({ item, k, fps, lane, tab, start: 0 }), null, `unsafe loading sample at ${t}`);
      }
      seen.push([item.lane, t]);
      prev = t;
    }
  }
  for (const [lane, t] of [[1, 183900], [2, 185889], [2, 186883]]) assert.deepEqual(seen[Math.floor((t - start) * fps / 1000)], [lane, t]);
  assert.deepEqual(sidecar(compiled, tl).steps.filter(s => s.kind === 'click').map(s => s.t), [67659, 183900, 186883]);
});

test('recorded scrolls without steps select the same lanes in protected, indexed and in-memory Plain', () => {
  const lanes = [page(1, 0), page(2, 2000), page(3, 4000)];
  const steps = lanes.map(p => step(p.lane, p.firstPageMs - 50, 'nav'));
  const gestures = [{ lane: 1, t: 5400 }, { lane: 2, t: 8300 }, { lane: 3, t: 10800 }];
  const clips = plainClips(lanes, steps, 13000, 15, gestures);
  for (const { lane, t } of gestures) {
    assert.ok(clips.some(c => c.lane === lane && c.from < t && c.to > t + 200));
  }
  const model = { start: 0, end: 13000, steps: steps.map(s => ({ kind: s.kind, ts: s.t, tabId: s.lane })),
    tabs: lanes.map(({ lane, firstPageMs }) => ({ tabId: lane, start: firstPageMs,
      events: [{ type: 2, timestamp: firstPageMs }, { type: 3, timestamp: gestures[lane - 1].t, data: { source: 3, id: 52, y: 30 } }] })) };
  const job = { range: { from: 0, to: 13000 }, fps: 15 };
  const samples = clips => clips.flatMap(c => Array.from({ length: c.frames }, (_, k) => [c.lane, sourceTime(c, k, 15)]));
  assert.deepEqual(samples(plainScenePlan(model, job).scenes.flatMap(s => s.spans)), samples(clips));
  model.videoEventActivity = gestures.map(({ lane, t }) => ({ tabId: lane, ts: t }));
  for (const tab of model.tabs) delete tab.events;
  assert.deepEqual(plainScenePlan(model, job).scenes.flatMap(s => s.spans), clips);
  assert.deepEqual(steps.map(s => s.kind), ['nav', 'nav', 'nav']);
});

for (const fps of [15, 30]) test(`Plain ${fps} fps samples nested movement and adjacent document scrolls on their own pages`, () => {
  const stop = 406863;
  const moves = [
    [1, start, [46706, 51417, 52812]],
    [2, 54149, [190757, 191858, 193294, 194414]],
    [3, 86401, [92580, 93007]],
    [4, 95344, [101416, 102496]],
    [5, 127847, [138540, 138741]],
    [6, 142065, [161323, 162560, 162973, 164357, 166791, 167073, 167456, 167806]],
    [8, 224689, [308173, 308389, 308593, 308808, 309011, 309984, 387139, 389754]],
    [9, 229082, [308040, 309943, 387269]],
    [16, 334099, [336041]],
  ];
  const lanes = moves.map(([lane, firstPageMs]) => ({ ...page(lane, firstPageMs), openToMs: stop }));
  const steps = lanes.map(p => step(p.lane, p.firstPageMs - 100, 'nav'));
  const buckets = new Map();
  for (const [lane, , times] of moves) {
    const events = times.map((t, i) => ({ type: 3, timestamp: 356 + t,
      data: { source: 3, id: lane <= 6 ? 52 : 1, y: lane === 16 ? 17 : (i + 1) * 597 } }));
    addVideoEventActivity(buckets, lane, events, 356, stop + 356);
  }
  const gestures = [...buckets.values()].map(a => ({ lane: a.tabId, t: a.ts - 356 }));
  for (const [lane, t] of [[9, 308040], [8, 308173], [9, 309942], [8, 309984], [16, 336041], [8, 387139], [9, 387269], [8, 389754]]) {
    steps.push(step(lane, t, 'scroll'));
  }
  const clips = plainClips(lanes, steps, stop, fps, gestures);
  const samples = clips.flatMap(c => Array.from({ length: c.frames }, (_, k) => [c.lane, sourceTime(c, k, fps)]));
  assert.equal(samples.length, Math.round((stop - start) * fps / 1000));
  for (const [lane, , times] of moves) {
    for (const t of times) assert.ok(samples.some(([l, s]) => l === lane && s >= t && s - t <= Math.ceil(1000 / fps)), `missed lane ${lane} at ${t}`);
  }
  if (fps === 15) {
    assert.deepEqual(samples.slice(4626, 4628), [[9, 309943], [8, 309990]]);
    assert.ok(!clips.some(c => c.lane === 8 && c.from <= 309984 && c.to > 309984));
  }
});

test('a redirected load cannot move a real action, cover a gap or extend a closed page', () => {
  for (const [lanes, steps] of [
    [pages, [...actions.slice(0, 2), step(2, 185000, 'click'), ...actions.slice(2)]],
    [[pages[0], { ...pages[1], flags: ['gaps'] }], actions],
    [[{ ...pages[0], openToMs: 185490 }, pages[1]], actions],
  ]) {
    const clips = plainClips(lanes, steps, end, 15);
    assert.ok(clips.some(c => c.lane === 2 && c.from < 185413 && c.to > 185889));
  }
});
