import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainClips, plainScenePlan } from '../extension/core/plain-video.js';
import { compileEdit, sidecar, sourceTime } from '../extension/core/edit-list.js';
import { reportSteps } from '../extension/core/walkthrough-report.js';

const pages = [[3, 3566], [1065, 3584], [1410, 3601]].map(([firstPageMs, openToMs], i) =>
  ({ lane: i + 1, firstPageMs, openToMs, kind: 'page', viewable: true }));
const steps = [0, 968, 1324].map((t, i) => ({ lane: i + 1, kind: 'nav', t }));
const end = 3601;

for (const fps of [15, 30]) {
  test(`Plain ${fps} fps schedules a quiet parent and two joined pages from their first snapshots`, () => {
    const clips = plainClips(pages, steps, end, fps);
    assert.deepEqual(clips?.map(c => c.lane), [1, 2, 3]);
    const tl = { lanes: pages, steps, durationMs: end, scenes: clips.map((c, i) => ({
      scene: i + 1, lane: c.lane, fromMs: c.from, toMs: c.to,
    })) };
    const c = compileEdit({ offviewEdit: 1, fps, segments: [{ from: 3, to: end }] }, tl);
    assert.ok(c.ok);
    assert.equal(c.frames, Math.round((end - 3) * fps / 1000));
    for (const [i, item] of c.items.entries()) {
      const p = pages[i];
      assert.equal(item.from, c.items[i - 1]?.to ?? 3);
      assert.equal(item.outFrame, clips[i].outFrame);
      assert.equal(item.frames, clips[i].frames);
      item.samples = clips[i].samples;
      for (let k = 0; k < item.frames; k++) {
        const t = sourceTime(item, k, fps);
        assert.ok(t >= p.firstPageMs && t < p.openToMs);
        assert.equal(t, 3 + Math.ceil((item.outFrame + k) * 1000 / fps));
      }
    }
    assert.deepEqual(sidecar(c, tl).clips.map(x => x.lane), [1, 2, 3]);
    const model = { tabs: pages.map(p => ({ tabId: p.lane, start: p.firstPageMs, closedAt: p.openToMs })),
      steps: steps.map(s => ({ tabId: s.lane, kind: s.kind, ts: s.t })) };
    assert.deepEqual(plainScenePlan(model, { range: { from: 3, to: end }, fps }).scenes.map(s => s.spans[0]), clips);
  });
}

test('a pre-snapshot navigation cannot create a frame after a page closes', () => {
  const short = pages.map(p => p.lane === 2 ? { ...p, firstPageMs: 1072, openToMs: 1080 } : p);
  const clips = plainClips(short, steps, end, 15);
  assert.ok(!clips?.some(c => c.lane === 2));
});

test('an early click remains in the report without inventing a video step before the first drawable tick', () => {
  const click = { kind: 'click', lane: 2, t: 1050 };
  const lanes = pages.map(p => p.lane === 2 ? { ...p, firstPageMs: 1036 } : p);
  const rows = [...steps.slice(0, 2), click, steps[2]];
  const clips = plainClips(lanes, rows, end, 15);
  assert.deepEqual(clips.map(c => c.lane), [1, 2, 3]);
  assert.equal(clips[1].from, 1070);
  const tl = { lanes, steps: rows, durationMs: end, scenes: clips.map((c, i) => ({
    scene: i + 1, lane: c.lane, fromMs: c.from, toMs: c.to,
  })) };
  const compiled = compileEdit({ offviewEdit: 1, fps: 15, segments: [{ from: 3, to: end }] }, tl);
  const map = sidecar(compiled, tl);
  const describe = reportSteps({ map, start: 0, laneOf: new Map([[2, 2]]) });
  assert.equal(describe({ ...click, ts: click.t, tabId: 2 }), 'R 1050 ms · Browser · lane 2 · no mapped video step');
});
