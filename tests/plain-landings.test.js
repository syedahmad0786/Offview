import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainClips, plainScenePlan } from '../extension/core/plain-video.js';
import { compileEdit, sidecar, sourceTime } from '../extension/core/edit-list.js';
import { landingFrame } from '../extension/media/page-time.js';

const end = 137122;
const pages = [[774, 41738], [38535, 85249, 86002], [40796, 85088]].map(([firstPageMs, ...snapshots], i) =>
  ({ lane: i + 1, firstPageMs, openToMs: end, snapshots, kind: 'page', viewable: true }));
const steps = [[480, 40826, 41445], [37884, 84137, 85097, 85523], [40343, 84914, 84959]]
  .flatMap((row, i) => row.map((t, j) => ({ lane: i + 1, t, kind: j === 1 ? 'click' : 'nav' }))).sort((a, b) => a.t - b.t);

for (const fps of [15, 30]) test(`Plain ${fps} fps finishes competing navigations without moving the clicks`, () => {
  const clips = plainClips(pages, steps, end, fps);
  const tl = { lanes: pages, durationMs: end, steps, scenes: clips.map((c, i) => ({ scene: i + 1, lane: c.lane, fromMs: c.from, toMs: c.to })) };
  const compiled = compileEdit({ offviewEdit: 1, fps, segments: [{ from: 774, to: end }] }, tl);
  assert.ok(compiled.ok);
  assert.equal(compiled.frames, Math.round((end - 774) * fps / 1000));
  const shown = [];
  for (const [i, item] of compiled.items.entries()) {
    assert.equal(item.from, compiled.items[i - 1]?.to ?? 774);
    assert.equal(item.speed, 1);
    assert.equal(item.outFrame, clips[i].outFrame);
    assert.equal(item.frames, clips[i].frames);
    item.samples = clips[i].samples;
    const page = pages[item.lane - 1];
    const navs = steps.filter(s => s.lane === item.lane && s.kind === 'nav' && s.t > page.firstPageMs);
    const lane = { pages: navs.map(({ t }, j) => ({ fromMs: t, readyMs: page.snapshots[j], url: `https://example.test/${j}` })) };
    for (let k = 0; k < item.frames; k++) {
      const t = sourceTime(item, k, fps);
      assert.ok(t > (shown.at(-1)?.t ?? -1) && t < end);
      const load = lane.pages.find(p => p.fromMs <= t && t < p.readyMs);
      if (load && (!k || sourceTime(item, k - 1, fps) < load.fromMs)) {
        const tab = { navs: lane.pages.map(p => ({ ts: p.fromMs, url: p.url })) };
        const landing = landingFrame({ item, k, fps, lane, tab, start: 0 });
        assert.notEqual(landing, null, `loading without verified landing on lane ${item.lane} at ${t}`);
        assert.equal(sourceTime(item, landing, fps), load.readyMs);
      }
      shown.push({ lane: item.lane, t });
    }
  }
  const map = sidecar(compiled, tl);
  const clicks = steps.filter(s => s.kind === 'click');
  assert.deepEqual(map.steps.filter(s => s.kind === 'click').map(s => s.t), clicks.map(s => s.t));
  for (const { lane, t } of clicks) assert.deepEqual(shown[Math.floor((t - 774) * fps / 1000)], { lane, t });
  for (const page of pages) {
    for (const t of page.snapshots) assert.ok(shown.some(s => s.lane === page.lane && s.t === t), `missing landing ${t}`);
    assert.ok(clips.some(c => c.lane === page.lane && c.to - Math.max(c.from, page.snapshots.at(-1)) >= 2900));
  }
  const model = { tabs: pages.map(p => ({ tabId: p.lane, spans: [p.firstPageMs, ...p.snapshots].map(firstFull => ({ firstFull })) })),
    steps: steps.map(s => ({ tabId: s.lane, kind: s.kind, ts: s.t })) };
  const studio = plainScenePlan(model, { range: { from: 774, to: end }, fps });
  assert.deepEqual(studio.scenes.flatMap(s => Array.from({ length: s.frames }, (_, k) =>
    ({ lane: s.tabId, t: sourceTime(s.spans[0], k, fps) }))), shown);
});

test('two nearby landings can occupy successive real samples without creating extra time', () => {
  const lanes = [[21, 743], [27, 698], [12]].map(([firstPageMs, ...snapshots], i) =>
    ({ lane: i + 1, firstPageMs, snapshots, openToMs: 999 }));
  const actions = [[3, 255], [1, 391], [2, 556], [2, 593], [1, 649]].map(([lane, t], i) => ({ lane, t, kind: i < 3 ? 'click' : 'nav' }));
  const clips = plainClips(lanes, actions, 999, 15);
  const shown = clips.flatMap(c => Array.from({ length: c.frames }, (_, k) => [c.lane, sourceTime(c, k, 15)]));
  assert.equal(shown.length, 15);
  assert.deepEqual(shown.slice(10, 12), [[2, 698], [1, 746]]);
  for (const { lane, t } of actions.slice(0, 3)) assert.ok(shown.some(([n, at]) => n === lane && at === t));
});

test('missing, closed or competing evidence cannot be used to extend a landing', () => {
  const missing = pages.map(p => p.lane === 3 ? { ...p, snapshots: [] } : p);
  const closed = pages.map(p => p.lane === 3 ? { ...p, openToMs: 85060 } : p);
  for (const lanes of [missing, closed]) {
    const clips = plainClips(lanes, steps, end, 15);
    assert.deepEqual(clips.filter(c => c.lane === 3).map(c => c.to), [85041]);
  }
  const click = { lane: 1, kind: 'click', t: 85200 };
  const clips = plainClips(pages, [...steps, click].sort((a, b) => a.t - b.t), end, 15);
  assert.ok(clips.some(c => c.lane === 1 && Object.values(c.samples).includes(click.t)));
  assert.equal(clips.find(c => c.lane === 3).to, 85041);
  const laterClose = pages.map(p => p.lane === 3 ? { ...p, openToMs: 90000 } : p);
  assert.equal(plainClips(laterClose, steps, end, 15).filter(c => c.lane === 3).length, 1);
});

test('the next click lead-in cannot move a cut before a deferred landing', () => {
  const lanes = [1200, 2000].map((t, i) => ({ lane: i + 1, kind: 'page', viewable: true, firstPageMs: 0, openToMs: 6000, snapshots: [t] }));
  const actions = [{ lane: 1, t: 1000, kind: 'nav' }, { lane: 2, t: 1100, kind: 'nav' }, { lane: 1, t: 2200, kind: 'click' }];
  const clips = plainClips(lanes, actions, 6000, 15);
  assert.deepEqual(clips.map(c => c.lane), [1, 2, 1]);
  const scenes = clips.map((c, i) => ({ scene: i + 1, lane: c.lane, fromMs: c.from, toMs: c.to }));
  const compiled = compileEdit({ offviewEdit: 1, fps: 15, segments: [{ from: 0, to: 6000 }] },
    { durationMs: 6000, lanes, steps: actions, scenes });
  assert.equal(compiled.frames, 90);
  assert.deepEqual(compiled.items.map(i => i.lane), [1, 2, 1]);
  const frames = clips.flatMap(c => Array.from({ length: c.frames }, (_, k) => [c.lane, sourceTime(c, k, 15)]));
  assert.equal(frames.length, 90);
  assert.deepEqual(frames[30], [2, 2000]);
  assert.deepEqual(frames[33], [1, 2200]);
});

test('a landing sharing the outgoing click frame gets the next sample before the handoff', () => {
  const lanes = [[16, 543], [20, 483], [17]].map(([firstPageMs, ...snapshots], i) =>
    ({ lane: i + 1, firstPageMs, snapshots, openToMs: 727 }));
  const actions = [[3, 192], [1, 284], [2, 422], [2, 448], [1, 505]].map(([lane, t], i) => ({ lane, t, kind: i < 3 ? 'click' : 'nav' }));
  const clips = plainClips(lanes, actions, 727, 15);
  const frames = clips.flatMap(c => Array.from({ length: c.frames }, (_, k) => [c.lane, sourceTime(c, k, 15)]));
  assert.equal(frames.length, 11);
  assert.deepEqual(frames.slice(6, 9), [[2, 422], [2, 484], [1, 551]]);
});
