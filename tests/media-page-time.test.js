import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReplayOverview } from '../extension/core/session.js';
import { buildMediaTimeline, publicTimeline } from '../extension/core/media-timeline.js';
import { firstFrameAt, sidecar, sourceTime } from '../extension/core/edit-list.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { createProtectedSceneWindow } from '../extension/core/protected-agent-scene.js';
import { landingFrame, pageBlock, reloadWindow, validLanding } from '../extension/media/page-time.js';
import { pageWindows } from '../extension/handoff/pages.js';

const start = 100000, a = 'https://search.test/results', b = 'https://ranking.test/read?hidden=1';
const nav = (t, url) => ({ tabId: 7, kind: 'nav', ts: start + t, url, verb: 'Opened' });
const item = { kind: 'clip', lane: 1, from: 0, to: 4000, frames: 60, outFrame: 0, speed: 1 };
const R = { text: s => s.replace('ranking.test', 'covered.test') };

test('Plain reload needs adjacent verified page windows, the same URL and an uninterrupted landing', () => {
  const steps = [nav(1000, a)], session = {};
  const snapshots = (at, url) => [{ type: 4, timestamp: at, data: { href: url } }, { type: 2, timestamp: at + 2 }];
  const tab = { tabId: 7, events: [...snapshots(start, a), ...snapshots(start + 1800, a)], navs: steps };
  const before = { tabId: 7, t: start + 963, url: a };
  const windows = (events, split = true) => pageWindows({ ...tab, events }, steps, start + 3000, () => false, split);
  assert.equal(windows(tab.events, false), null);
  const tile = { tab, pages: windows(tab.events) };
  const next = reloadWindow(tile, before, start + 1030, { steps, session }, {});
  assert.equal(next.ts, start + 1802);
  assert.equal(validLanding(tab, before, next, start + 1830), true);
  for (const data of [{ pages: [] }, { pages: windows(tab.events.slice(0, -1)) }, { pages: windows([...snapshots(start, a), ...snapshots(start + 1800, b)]) }]) {
    assert.equal(reloadWindow({ ...tile, ...data }, before, start + 1030, { steps, session }, {}), null);
  }
  for (const prior of [null, { ...before, tabId: 8 }, { ...before, url: b }, { ...before, t: start + 1000 }]) {
    assert.equal(reloadWindow(tile, prior, start + 1030, { steps, session }, {}), null);
  }
  for (const settings of [{ privateSites: ['search.test'] }, { exclusions: ['search.test/results'] }]) {
    assert.equal(reloadWindow(tile, before, start + 1030, { steps, session }, settings), null);
    assert.equal(reloadWindow(tile, before, start + 1030, { steps, session: { settings } }, {}), null);
  }
  const gap = [{ t0: start + 1590, t1: start + 1620 }];
  for (const extra of [{ failed: gap }, { life: gap }, { navs: [...steps, nav(1690, b)] }, { closedAt: start + 1700 }]) {
    assert.equal(validLanding({ ...tab, ...extra }, before, next, start + 1830), false);
  }
  assert.equal(validLanding(tab, before, next, start + 1801), false);
  assert.equal(validLanding(tab, before, next, start + 2464), false);
});
function fixture({ steps = [], snapshots = [20, 1471, 2925] } = {}) {
  const pages = [20, 1471].map((t, i) => ({ tabId: 7, pageId: String(i), t0: start + t - 10, firstFull: start + t, t1: start + 4000 }));
  const model = buildReplayOverview({ start, end: start + 4000, pages, session: {} }, [{ tabId: 7, url: a }],
    [nav(0, a), nav(1001, b), nav(2607, a), ...steps]);
  const timeline = buildMediaTimeline(model, { snapshots: snapshots.map(t => ({ tabId: 7, ts: start + t })) });
  const lane = timeline.lanes[0];
  const o = { model, timeline, settings: {}, session: {} };
  return { model, lane, o, tl: publicTimeline(timeline, { R }), args: { item, fps: 15, k: 16, lane, tab: model.tabs[0], start } };
}

test('the manifest switches sites on the first output sample with a complete document, including a restored document', () => {
  const { tl } = fixture();
  assert.deepEqual(tl.lanes[0].sites, [{ t: 1471, site: 'covered.test' }, { t: 2925, site: 'search.test' }]);
  const clips = [{ ...item, speed: 2, leadMs: 500, frames: 36 }, { ...item, from: 1800, to: 2400, frames: 9, outFrame: 36 }];
  const manifest = sidecar({ items: clips, fps: 15, frames: 45, durationMs: 3000 }, tl);
  assert.doesNotMatch(JSON.stringify(manifest), /hidden|ranking|https:/);
  assert.deepEqual(manifest.clips.map(c => c.site), ['search.test', 'covered.test', 'search.test', 'covered.test']);
  for (const clip of clips) for (let k = 0; k < clip.frames; k++) {
    const t = sourceTime(clip, k, 15), out = Math.round((clip.outFrame + k) * 1000 / 15);
    const shown = manifest.clips.filter(c => out >= c.outFromMs && out < c.outToMs);
    assert.deepEqual(shown.map(c => c.site), [t >= 1471 && t < 2925 ? 'covered.test' : 'search.test']);
  }
});

test('only an uninterrupted short load between samples in this clip can hold a verified outgoing picture', () => {
  const { lane, o, args } = fixture();
  assert.equal(pageBlock(o, lane, 1000), null);
  assert.equal(pageBlock(o, lane, 1001).loading, true);
  assert.equal(pageBlock(o, lane, 1470).coverage, 'omitted');
  assert.equal(pageBlock(o, lane, 1471), null);
  assert.equal(landingFrame(args), firstFrameAt(item, 15, 1471));
  assert.equal(landingFrame({ ...args, k: 0 }), null);
  assert.equal(landingFrame({ ...args, item: { ...item, to: 1250, frames: 19 } }), null);
  assert.equal(landingFrame({ ...args, item: { ...item, speed: 0.25, frames: 240 }, k: 61 }), null);
  assert.equal(landingFrame({ ...args, blur: [{ lane: 1, from: 1080, to: 1110 }] }), null);
  assert.equal(landingFrame(fixture({ snapshots: [20, 2550] }).args), null);
  assert.equal(landingFrame(fixture({ steps: [nav(1380, 'https://redirect.test/')] }).args), null);
  assert.equal(landingFrame(fixture({ steps: [{ ...nav(1150, 'https://ranking.test/private'), kind: 'spa' }] }).args), null);
});

test('capture and export masks, exclusions, missing snapshots and recording gaps stay distinct from ordinary loads', () => {
  const { lane, o } = fixture();
  for (const settings of [{ privateSites: ['ranking.test'] }, { exclusions: ['ranking.test/read'] }]) {
    for (const config of [{ ...o, settings }, { ...o, session: { settings } }]) {
      assert.deepEqual(pageBlock(config, lane, 1200), { coverage: 'masked', site: '' });
    }
  }
  const excluded = fixture({ steps: [{ tabId: 7, ts: start + 1120, kind: 'excluded' }] });
  assert.equal(landingFrame(excluded.args), null);
  assert.equal(pageBlock(excluded.o, excluded.lane, 2000).coverage, 'masked');
  const missing = fixture({ snapshots: [20] });
  assert.equal(landingFrame(missing.args), null);
  assert.deepEqual(pageBlock(missing.o, missing.lane, 2100), { coverage: 'omitted', site: '', loading: false });
  assert.equal(missing.tl.lanes[0].sites[0].site, null);
  const gap = fixture({ steps: [{ tabId: 7, kind: 'gap', ts: start + 1120, to: start + 1170, reason: 'damaged' }] });
  assert.equal(landingFrame(gap.args), null);
  assert.equal(pageBlock(gap.o, gap.lane, 1140).coverage, 'omitted');
  assert.deepEqual(sidecar({ items: [item], fps: 15 }, gap.tl).gaps, [{ lane: 1, fromMs: 1120, toMs: 1170, reason: 'This part could not be read from disk' }]);
});

test('an excluded route stays masked until an allowed history return has a fresh snapshot', () => {
  const steps = [
    { tabId: 7, ts: start + 1560, kind: 'excluded' },
    { ...nav(1800, 'https://ranking.test/back'), kind: 'spa' },
    { ...nav(2100, 'https://ranking.test/next'), kind: 'spa' },
  ];
  const { lane, o, tl } = fixture({ steps, snapshots: [20, 1471, 1870, 2925] });
  assert.equal(pageBlock(o, lane, 1600).coverage, 'masked');
  assert.equal(pageBlock(o, lane, 1869).coverage, 'masked');
  assert.equal(pageBlock(o, lane, 1870), null);
  assert.equal(pageBlock(o, lane, 2110), null);
  assert.deepEqual(tl.lanes[0].sites.slice(1, 3), [{ t: 1560, site: null }, { t: 1870, site: 'covered.test' }]);
  const missing = fixture({ steps, snapshots: [20, 1471] });
  assert.equal(pageBlock(missing.o, missing.lane, 2300).coverage, 'masked');
});

test('guide follows step URLs and uses the URL at the step time when the step carries none', () => {
  const { model } = fixture({ steps: [{ tabId: 7, kind: 'click', ts: start + 2080, verb: 'Clicked', target: 'Show details' }] });
  const guide = buildSopMarkdown(model);
  assert.deepEqual([...guide.matchAll(/^## (.+\.test)$/gm)].map(m => m[1]), ['search.test', 'ranking.test', 'search.test']);
  assert.match(guide, /4 steps · search\.test, ranking\.test/);
  const part = buildSopMarkdown(model, { range: { from: start + 2000, to: start + 2200 } });
  assert.match(part, /1 step · ranking\.test/);
  assert.doesNotMatch(part, /search\.test|hidden/);
});

test('a new address cannot relabel the earlier DOM in the text renderer', () => {
  const meta = (timestamp, href) => ({ type: 4, timestamp, data: { href } });
  const full = timestamp => ({ type: 2, timestamp, data: { node: { type: 0, id: 1, childNodes: [] } } });
  const frame = createProtectedSceneWindow([{ tabId: 7, pageId: 'one', events: [meta(1, a), full(2), meta(21, b), full(25)] }],
    { tabId: 7, firstUrl: a, navs: [{ ts: 20, url: b }] }, {}, {}, {}, [], () => ({ rows: ['verified'] }));
  assert.equal(frame(10).site, 'search.test');
  assert.equal(frame(20).coverage, 'unsupported');
  assert.equal(frame(21).coverage, 'unsupported');
  assert.equal(frame(25).site, 'ranking.test');
});
