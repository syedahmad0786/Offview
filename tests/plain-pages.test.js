import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainClips, plainUnavailable } from '../extension/core/plain-video.js';
import { compileEdit, sidecar, sourceTime } from '../extension/core/edit-list.js';
import { scenePlanOf } from '../extension/core/walkthrough-plan.js';

const end = 7500;
const lane = (id, firstPageMs, ready) => ({ lane: id, kind: 'page', viewable: true, firstPageMs, openToMs: end, snapshots: [ready] });
const step = (lane, t, kind = 'click') => ({ lane, t, kind });
const pages = [lane(1, 2, 3590), lane(2, 5, 1365)];
const action = [step(2, 1326), step(2, 1336, 'nav'), step(1, 3544), step(1, 3554, 'nav')];

for (const fps of [15, 30]) {
  test(`Plain ${fps} fps starts on a ready page and keeps both links and their landings on one clock`, () => {
    const steps = [...action, step(2, 4300, 'note'), step(2, 5500, 'focus')];
    const clips = plainClips(pages, steps, end, fps);
    assert.deepEqual(clips.map(c => c.lane), [2, 1]);
    assert.equal(clips[0].from, 5);
    assert.equal(clips[0].to, clips[1].from);
    assert.ok(clips[1].from > 2000 && clips[1].from < 3200);
    assert.equal(clips[1].to, end);
    const tl = { durationMs: end, lanes: pages, steps: action, scenes: clips.map((c, i) => ({
      scene: i + 1, lane: c.lane, fromMs: c.from, toMs: c.to,
    })) };
    const c = compileEdit({ offviewEdit: 1, segments: [{ from: clips[0].from, to: end }], fps }, tl);
    c.items.forEach((item, i) => { item.samples = clips[i].samples; });
    const map = sidecar(c, tl);
    assert.deepEqual(map.steps.map(s => [s.lane, s.t]), action.map(s => [s.lane, s.t]));
    assert.deepEqual(map.cards, []);
    assert.ok(Math.abs(map.durationMs - (end - 5)) <= 1000 / fps);
    for (const s of map.steps) {
      assert.ok(Math.abs(s.outMs - (s.t - 5)) <= 1);
      const frame = Math.floor(s.outMs * fps / 1000);
      const item = c.items.find(i => i.outFrame <= frame && frame < i.outFrame + i.frames);
      assert.equal(item.lane, s.lane);
      if (s.kind === 'click') assert.equal(sourceTime(item, frame - item.outFrame, fps), s.t);
    }
    const model = {
      tabs: pages.map(p => ({ tabId: p.lane, spans: [p.firstPageMs, ...p.snapshots].map(firstFull => ({ firstFull })) })),
      steps: steps.map(s => ({ kind: s.kind, tabId: s.lane, ts: s.t })),
    };
    const plan = scenePlanOf(model, { presentation: 'plain', fps, range: { from: 2, to: end } });
    assert.equal(plan.frames, map.frames);
    assert.deepEqual(plan.scenes.map(s => s.tabId), [2, 1]);
    assert.deepEqual(plan.scenes.map(s => s.spans[0].from), [5, clips[1].from]);
  });
}

test('Plain never reorders or adds time to put simultaneous work on screen', () => {
  const steps = [step(2, 1000), step(1, 1000), step(1, 3400), step(2, 7000)];
  const clips = plainClips(pages, steps, end, 15);
  assert.deepEqual(clips.map(s => s.lane), [2, 1, 2]);
  assert.deepEqual(clips.filter(c => c.from <= 1000 && 1000 < c.to).map(c => c.lane), [2]);
  assert.equal(clips.reduce((n, c) => n + c.frames, 0), Math.round((end - clips[0].from) * 15 / 1000));
  assert.equal(plainClips([pages[0]], steps, end, 15), null);
});

test('a fractional cut uses the video frame grid, not another rounded grid starting at the cut', () => {
  const clips = plainClips(pages, [step(1, 1400), step(2, 3650), step(2, 3735)], end, 15);
  const second = clips[1];
  assert.equal(second.outFrame, 44);
  const k = Math.floor(3733 * 15 / 1000) - second.outFrame;
  assert.equal(sourceTime(second, k, 15), 3735);
  assert.ok(sourceTime(second, k + 1, 15) > 3735);
});

test('Plain will not cut to a later tab before its first page or ignore a failed interval', () => {
  const later = [pages[0], lane(2, 3000, 3460)];
  const clips = plainClips(later, [step(1, 900), step(2, 3400)], end, 15);
  assert.equal(clips.length, 2);
  assert.ok(clips[1].from >= 3000 && clips[1].from < 3400);
  const model = { start: 0, session: { endedAt: end }, tabs: [{ start: 0 }, { start: 3000, failed: [{ t0: 4500, t1: 5100 }] }] };
  assert.match(plainUnavailable(model), /failed page/);
});
