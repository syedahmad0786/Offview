import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceTime } from '../extension/core/edit-list.js';
import { landingFrame, protectedPlainPlan, redirectedLoad, unavailableSample } from '../extension/media/page-time.js';
import { recordingResult } from '../extension/agent/recording-alert.js';
import { videoMap } from '../extension/core/walkthrough-report.js';

const start = 1000357;
function fixture() {
  const durationMs = 322447;
  const lanes = [1, 2, 3, 4, 5, 6].map(lane => ({
    lane, tabId: lane, kind: 'page', viewable: true, openToMs: durationMs,
    url: `https://page-${lane}.test/`, firstPageMs: 1659, pages: [],
  }));
  const steps = [];
  const tabs = lanes.map(l => ({ navs: [{ ts: start + l.firstPageMs, url: l.url }], failed: [], life: [] }));
  for (const [lane, fromMs, readyMs] of [[2, 127973, 128320], [5, 288667, 289007], [4, 288798, 289156], [3, 288855, 289197]]) {
    const l = lanes[lane - 1];
    l.pages.push({ fromMs, readyMs, url: l.url });
    steps.push({ lane, t: fromMs, kind: 'nav' });
  }
  const redirect = 128300;
  tabs[1].navs.push({ ts: start + redirect, url: lanes[1].url + 'loading' });
  steps.push({ lane: 2, t: redirect, kind: 'spa' });
  for (const t of [107958, 134920]) steps.push({ lane: 2, t, kind: 'click' });
  for (const [lane, t] of [[1, 5000], [3, 162381], [4, 175000], [5, 190000], [6, 267798], [6, 288377],
    [5, 289197], [4, 289280], [3, 292158]]) steps.push({ lane, t, kind: 'scroll' });
  steps.sort((a, b) => a.t - b.t);
  const plainActivity = steps.filter(s => s.kind === 'scroll').map(s => ({ tabId: s.lane, ts: start + s.t }));
  return { model: { start, tabs }, timeline: { lanes, durationMs, steps, gaps: [] }, plainActivity, session: {}, settings: {} };
}

for (const fps of [15, 30]) test(`Plain ${fps} fps marks only a redirected loading interval, not the later simultaneous reloads`, () => {
  const o = fixture();
  const { clips, partial, issue } = protectedPlainPlan(o, fps);
  assert.equal(issue, undefined);
  assert.equal(partial, true);
  const item = clips.find(c => c.lane === 2);
  const at = k => sourceTime(item, k, fps);
  const k = Math.floor((127993 - 1659) * fps / 1000) - item.outFrame;
  const ctx = { item, fps, lane: o.timeline.lanes[1], tab: o.model.tabs[1], start, k };
  assert.equal(at(k), 127993);
  assert.equal(landingFrame(ctx), null);
  const end = redirectedLoad(o, ctx, 0);
  assert.equal(end - k, fps === 15 ? 4 : 9);
  assert.equal(at(end), 128320);
  assert.equal(redirectedLoad(o, ctx, Math.floor(fps * 1.5) - (end - k) + 1), null);
  assert.equal(redirectedLoad(o, { ...ctx, blur: [{ lane: 2, from: 128100, to: 128110 }] }, 0), null);
  const loading = { frames: 0 };
  for (const c of clips) assert.equal(unavailableSample(o, c, fps, loading), null);
  assert.equal(loading.frames, end - k);
  for (const s of o.timeline.steps.filter(s => s.kind === 'click' || s.kind === 'scroll')) {
    assert.ok(clips.some(c => c.lane === s.lane && Object.values(c.samples).includes(s.t)), `${s.lane} at ${s.t}`);
  }
  o.model.tabs[1].navs.pop();
  o.timeline.steps = o.timeline.steps.filter(s => s.kind !== 'spa');
  const complete = protectedPlainPlan(o, fps);
  assert.ok(complete.clips && !complete.partial);
});

test('a loading marker cannot replace real activity, an absent page, a privacy block or a broken capture', () => {
  for (const change of [
    o => o.plainActivity.push({ tabId: 2, ts: start + 128001 }),
    o => o.timeline.steps.push({ lane: 2, t: 128150, kind: 'click' }),
    o => { o.timeline.lanes[1].pages[0].readyMs = null; },
    o => { o.timeline.lanes[1].pages[0].readyMs = 129800; },
    o => { o.timeline.lanes[1].pages[0].excluded = true; },
    o => { o.settings.privateSites = ['page-2.test']; },
    o => { o.model.tabs[1].navs[1].urlPartial = true; },
    o => { o.model.tabs[1].navs[1].url = 'https://unrelated.test/'; },
    o => { o.timeline.lanes[1].openToMs = 128320; },
    o => o.timeline.gaps.push({ lane: 2, fromMs: 128005, toMs: 128014 }),
    o => o.model.tabs[1].life.push({ t0: start + 128000, t1: start + 128008 }),
    o => o.model.tabs[1].failed.push({ t0: start + 128000, t1: start + 128008 }),
  ]) {
    const o = fixture();
    change(o);
    assert.ok(protectedPlainPlan(o, 15).issue, String(change));
  }
});

test('loading is unmistakably partial in Stop, direct, recovered job and guide', () => {
  const omitted = [{ lane: 6, srcMs: 127993, outFromMs: 126333, outToMs: 126600, reason: 'loading' }];
  const w = { status: 'done', partial: true, omitted, video: { path: 'a' }, sidecar: { path: 'b' }, sop: { path: 'c' } };
  for (const cmd of ['stop', 'media.direct', 'media.job']) {
    const r = recordingResult(cmd, {}, cmd === 'stop' ? { walkthrough: w } : w);
    assert.match(r.recordingAlert, /Partial video: missing footage while loading \(lane 6 at 126333–126600 ms\)/);
  }
  const text = videoMap({ clips: [], cards: [], presentation: 'plain' }, { omitted, durationMs: 320800, frames: 4812 }, w);
  assert.match(text, /Partial walkthrough/);
  assert.match(text, /Missing while loading · lane 6 · V .*06\.333.*06\.600/);
  assert.doesNotMatch(text, /No capture gaps/);
});
