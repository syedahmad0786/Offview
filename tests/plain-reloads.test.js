import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainClips } from '../extension/core/plain-video.js';
import { firstFrameAt, sourceTime } from '../extension/core/edit-list.js';
import { landingFrame } from '../extension/media/page-time.js';

const end = 628331;
const pages = [
  { lane: 1, firstPageMs: 319819, openToMs: end, snapshots: [401951, 513088, 599715] },
  { lane: 2, firstPageMs: 331000, openToMs: end, snapshots: [401932] },
];
const steps = [
  [1, 319000, 'nav'], [2, 330000, 'nav'], [2, 377000, 'scroll'],
  [1, 401541, 'nav'], [2, 401741, 'nav'], [2, 402127, 'scroll'], [2, 403727, 'scroll'],
  [1, 512820, 'nav'], [1, 599500, 'nav'],
].map(([lane, t, kind]) => ({ lane, t, kind }));
const url = 'https://board.test/read';
const lane = { pages: [{ fromMs: 401541, readyMs: 401951, url }] };
const tab = { navs: [{ ts: 401541, url }] };

for (const fps of [15, 30]) test(`Plain ${fps} fps finishes a reload when the next tab landed 19 ms earlier`, () => {
  const clips = plainClips(pages, steps, end, fps);
  const i = clips.findIndex(c => c.lane === 1 && c.from <= 401541 && c.to > 401541);
  const item = clips[i];
  const k = firstFrameAt(item, fps, 401541);
  if (fps === 15) {
    assert.deepEqual([item.from, item.outFrame, k], [400819, 1215, 11]);
    assert.equal(sourceTime(item, k - 1, fps), 401486);
    assert.equal(sourceTime(item, k, fps), 401553);
  }
  const args = { item, k, fps, lane, tab, start: 0 };
  const landing = landingFrame(args);
  assert.notEqual(landing, null);
  assert.equal(sourceTime(item, landing, fps), 401951);
  const next = clips[i + 1];
  assert.equal(next.lane, 2);
  assert.equal(next.from, item.to);
  assert.equal(next.outFrame, item.outFrame + item.frames);
  const first = sourceTime(next, 0, fps);
  assert.ok(first > 401951 && first <= 402127);
  if (fps === 15) assert.equal(first, 401953);
  assert.ok(next.to > 403727);
  assert.equal(clips.reduce((n, c) => n + c.frames, 0), Math.round((end - 319819) * fps / 1000));
  assert.equal(landingFrame({ ...args, tab: { ...tab, life: [{ t0: 401918, t1: 401920 }] } }), null);
  assert.equal(landingFrame({ ...args, blur: [{ lane: 1, from: 401600, to: 401800 }] }), null);
});

test('a competing reload cannot borrow a snapshot across a scroll or from another lane', () => {
  const unavailable = [{ ...pages[0], snapshots: [513088, 599715] }, pages[1]];
  const item = plainClips(unavailable, steps, end, 15).find(c => c.outFrame === 1215);
  assert.equal(item.to, 401619);
  assert.equal(firstFrameAt(item, 15, 513088), item.frames);
});

for (const fps of [15, 30]) test(`Plain ${fps} fps keeps the current page through a burst of four reloads`, () => {
  const tabs = [[1, 599715], [2, 599705], [3, 599254], [8, 599679]].map(([lane, ready]) =>
    ({ lane, firstPageMs: 319819, openToMs: end, snapshots: [ready] }));
  const reloads = [[3, 599152], [1, 599257], [8, 599320], [2, 599362]].map(([lane, t]) => ({ lane, t, kind: 'nav' }));
  const scrolls = [[2, 572929], [3, 599634], [1, 599850], [1, 601726], [3, 612071], [8, 612088], [2, 627842], [8, 627891]]
    .map(([lane, t]) => ({ lane, t, kind: 'scroll' }));
  const clips = plainClips(tabs, [...reloads, ...scrolls].sort((a, b) => a.t - b.t), end, fps);
  const outgoing = clips.find(c => c.from <= 599152 && c.to > 599152);
  assert.equal(outgoing.lane, 3);
  assert.ok(outgoing.to > 599634);
  const k = firstFrameAt(outgoing, fps, 599152);
  const ready = landingFrame({ item: outgoing, k, fps, lane: { pages: [{ fromMs: 599152, readyMs: 599254, url }] },
    tab: { navs: [{ ts: 599152, url }] }, start: 0 });
  assert.notEqual(ready, null);
  assert.equal(sourceTime(outgoing, ready, fps), 599254);
  for (const [i, clip] of clips.entries()) {
    assert.equal(clip.from, clips[i - 1]?.to ?? 319819);
    const first = sourceTime(clip, 0, fps);
    const nav = reloads.find(s => s.lane === clip.lane);
    const full = tabs.find(t => t.lane === clip.lane).snapshots[0];
    assert.ok(first < nav.t || first >= full);
  }
  for (const { lane, snapshots: [full] } of tabs) {
    assert.ok(clips.some(c => c.lane === lane && sourceTime(c, c.frames - 1, fps) >= full));
  }
});

test('the next scroll’s lead-in cannot start a deferred tab inside its pending reload', () => {
  const actions = [
    { lane: 1, t: 599152, kind: 'nav' }, { lane: 2, t: 599257, kind: 'nav' },
    { lane: 1, t: 599300, kind: 'scroll' }, { lane: 2, t: 599800, kind: 'scroll' },
  ];
  const tabs = [599254, 599715].map((ready, i) => ({ lane: i + 1, firstPageMs: 319819, openToMs: end, snapshots: [ready] }));
  const clips = plainClips(tabs, actions, end, 15);
  assert.equal(clips.length, 2);
  assert.equal(clips[1].lane, 2);
  assert.equal(sourceTime(clips[1], 0, 15), 599715);
  assert.ok(clips[1].from <= 599800);
  assert.equal(clips[0].to, clips[1].from);
  const slow = [{ ...tabs[0], snapshots: [601000] }, tabs[1]];
  const [item] = plainClips(slow, [...actions.slice(0, 3), { ...actions[3], t: 601500 }], end, 15);
  assert.ok(item.to < 599300);
  assert.equal(landingFrame({ item, k: firstFrameAt(item, 15, 599152), fps: 15,
    lane: { pages: [{ fromMs: 599152, readyMs: 601000, url }] }, tab: { navs: [] }, start: 0 }), null);
});
