import test from 'node:test';
import assert from 'node:assert/strict';
import { addVideoEventActivity } from '../extension/core/export-scenes.js';
import { compileEdit, sourceTime } from '../extension/core/edit-list.js';
import { landingFrame, pageBlock, protectedPlainPlan, unavailableSample } from '../extension/media/page-time.js';
import { videoMap } from '../extension/core/walkthrough-report.js';

const start = 1000193, stop = 330648;
const scrolls = [
  [3, 252888], [2, 253055], [3, 253097], [3, 253371], [2, 253371], [3, 253574], [2, 253574],
  [3, 253778], [2, 253778], [3, 254455], [1, 254754], [2, 254800], [1, 255522], [2, 255522],
];
function fixture() {
  const lanes = [[1555, 252308, 252684, 330619], [177581, 252380, 252685], [189141, 252132, 252519, 330516], [233724], [311584]]
    .map(([firstPageMs, fromMs, readyMs, last], i) => {
      const lane = i + 1, url = `https://page-${lane}.test/`;
      const pages = fromMs ? [{ fromMs, readyMs, url }] : [];
      if (last) pages.push({ fromMs: last, readyMs: null, url });
      return { lane, tabId: lane, kind: 'page', viewable: true, url, firstPageMs, openToMs: stop, pages };
    });
  const tabs = lanes.map(l => ({ navs: [{ ts: start + l.firstPageMs, url: l.url }], life: [], failed: [] }));
  const steps = lanes.flatMap(l => l.pages.map(p => ({ lane: l.lane, t: p.fromMs, kind: 'nav' })));
  for (const [lane, t] of [[1, 170000], [2, 182922], [3, 191994], [4, 251806], [3, 252888], [2, 253055],
    [3, 254455], [1, 254755], [2, 254800], [5, 317742]]) steps.push({ lane, t, kind: 'scroll' });
  steps.sort((a, b) => a.t - b.t);
  const coarse = new Map(), detail = new Map();
  for (const [lane, t] of scrolls) {
    addVideoEventActivity(coarse, lane, [{ timestamp: start + t, type: 3, data: { source: 3, id: 1 } }], start, start + stop, detail);
  }
  assert.ok(coarse.size < detail.size);
  const timeline = { lanes, steps, durationMs: stop, gaps: [] };
  return { model: { start, tabs }, timeline, settings: {}, session: {}, plainActivity: [...detail.values()] };
}

test('the host rejects the last loading frame of a shot even with a later same-page checkpoint', () => {
  const o = fixture();
  const item = { lane: 3, from: 251955, to: 252222, outFrame: 3756, frames: 4, samples: {} };
  assert.equal(sourceTime(item, 2, 15), 252089);
  assert.deepEqual(unavailableSample(o, item, 15), { t: 252155, reason: 'loading' });
  assert.equal(landingFrame({ item, k: 3, fps: 15, lane: o.timeline.lanes[2], tab: o.model.tabs[2], start }), null);
});

for (const fps of [15, 30]) test(`Plain ${fps} fps verifies every emitted reload and simultaneous scroll on the compiled clock`, () => {
  const o = fixture(), tl = o.timeline;
  const { clips, issue, unfinished } = protectedPlainPlan(o, fps);
  assert.equal(issue, undefined);
  assert.deepEqual(unfinished, [{ lane: 1, t: 330619 }, { lane: 3, t: 330516 }]);
  tl.scenes = clips.map((c, i) => ({ scene: i + 1, fromMs: c.from, toMs: c.to, lane: c.lane }));
  const compiled = compileEdit({ offviewEdit: 1, fps, segments: [{ from: 1555, to: stop }] }, tl);
  assert.equal(compiled.frames, Math.round((stop - 1555) * fps / 1000));
  const samples = [];
  let previous = -1;
  for (const [i, item] of compiled.items.entries()) {
    const lane = tl.lanes[item.lane - 1];
    assert.equal(item.from, compiled.items[i - 1]?.to ?? 1555);
    assert.equal(item.outFrame, clips[i].outFrame);
    assert.equal(item.frames, clips[i].frames);
    item.samples = clips[i].samples;
    assert.equal(unavailableSample(o, item, fps), null);
    for (let k = 0; k < item.frames; k++) {
      const t = sourceTime(item, k, fps);
      assert.ok(previous < t && t >= lane.firstPageMs && t >= item.from && t < item.to && t < stop);
      previous = t;
      if (pageBlock(o, lane, t)) {
        const end = landingFrame({ item, k, fps, lane, tab: o.model.tabs[item.lane - 1], start });
        assert.ok(end > k && end < item.frames);
        k = end - 1;
      } else samples.push([item.lane, t]);
    }
  }
  for (const [lane, t] of scrolls) assert.ok(samples.some(([l, at]) => l === lane && at >= t && at - t <= Math.ceil(1000 / fps)), `lane ${lane} at ${t}`);
  for (const lane of tl.lanes) for (const p of lane.pages) if (p.readyMs) assert.ok(samples.some(([l, t]) => l === lane.lane && t >= p.readyMs));
  const guide = videoMap({ clips: [], cards: [], presentation: 'plain', unfinishedReloads: unfinished }, compiled, { video: 'test.mp4' });
  assert.equal(guide.match(/without a saved page before Stop/g)?.length, 2);
  assert.doesNotMatch(guide, /page-1|No capture gaps/);
});

test('privacy, lifecycle, gaps and activity after a commit cannot be mistaken for idle reload time', () => {
  const item = { lane: 3, from: 251955, to: 252955, outFrame: 3756, frames: 15, samples: {} };
  const o = fixture();
  assert.equal(unavailableSample(o, item, 15), null);
  o.model.tabs[2].life.push({ t0: start + 252175, t1: start + 252300, kind: 'frozen' });
  assert.equal(unavailableSample(o, item, 15).reason, 'loading');
  o.timeline.gaps.push({ lane: 3, fromMs: 252100, toMs: 252170 });
  assert.equal(unavailableSample(o, item, 15).reason, 'gap');
  o.timeline.gaps.length = 0;
  o.settings.privateSites = ['page-3.test'];
  assert.equal(unavailableSample(o, item, 15).reason, 'masked');
  const busy = fixture();
  busy.plainActivity.push({ tabId: 3, ts: start + 330525 });
  assert.equal(protectedPlainPlan(busy, 30).issue.reason, 'no_snapshot');
});
