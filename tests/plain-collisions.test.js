import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit, sourceTime } from '../extension/core/edit-list.js';
import { plainClips } from '../extension/core/plain-video.js';
import { protectedPlainPlan, unavailableSample } from '../extension/media/page-time.js';

const start = 1000165;
function collision(join) {
  const rows = join ? [[9543, 9980], [9756, 10073]] : [[10694, 11032], [10929, 11147]];
  const lanes = rows.map(([fromMs, readyMs], i) => {
    const lane = i + 1, url = `https://page-${lane}.test/`;
    return { lane, tabId: lane, kind: 'page', viewable: true, url, firstPageMs: 1468 + i * 1000,
      openToMs: 42000, pages: [{ fromMs, readyMs, url }], snapshots: [readyMs] };
  });
  const spa = join ? 9951 : 11011;
  const tabs = lanes.map(l => ({ navs: [l.firstPageMs, l.pages[0].fromMs].map(t => ({ ts: start + t, url: l.url })), life: [], failed: [] }));
  tabs[0].navs.push({ ts: start + spa, url: lanes[0].url + 'redirect' });
  const steps = [
    { lane: 1, kind: 'click', t: 3100 }, { lane: 2, kind: 'scroll', t: 4100 },
    ...(join ? [{ lane: 1, kind: 'click', t: 5115 }] : []),
    ...lanes.map(l => ({ lane: l.lane, kind: 'nav', t: l.pages[0].fromMs })),
    { lane: 1, kind: 'spa', t: spa },
    { lane: 1, kind: 'click', t: join ? 39720 : 12949 },
    { lane: 2, kind: 'scroll', t: join ? 10175 : 13154 },
  ].sort((a, b) => a.t - b.t);
  const plainActivity = steps.filter(s => s.kind === 'scroll').map(s => ({ tabId: s.lane, ts: start + s.t }));
  return { model: { start, tabs }, timeline: { lanes, steps, durationMs: 42000, gaps: [] }, plainActivity, settings: {}, session: {} };
}

for (const fps of [15, 30]) for (const join of [false, true]) {
  test(`Plain ${fps} fps finishes a reload across ${join ? 'a short redirect shot' : 'a redirect lead-in'} without losing work`, () => {
    const o = collision(join), tl = o.timeline;
    const before = plainClips(tl.lanes, tl.steps, tl.durationMs, fps);
    assert.ok(before.some(c => c.lane === 2 && unavailableSample(o, c, fps)?.reason === 'loading'));
    const { clips, issue } = protectedPlainPlan(o, fps);
    assert.equal(issue, undefined);
    tl.scenes = clips.map((c, i) => ({ scene: i + 1, lane: c.lane, fromMs: c.from, toMs: c.to }));
    const compiled = compileEdit({ offviewEdit: 1, fps, segments: [{ from: 1468, to: tl.durationMs }] }, tl);
    const samples = [];
    for (const [i, item] of compiled.items.entries()) {
      assert.equal(item.from, clips[i - 1]?.to ?? 1468);
      assert.equal(item.frames, clips[i].frames);
      assert.equal(item.outFrame, clips[i].outFrame);
      item.samples = clips[i].samples;
      assert.equal(unavailableSample(o, item, fps), null);
      for (let k = 0; k < item.frames; k++) {
        const t = sourceTime(item, k, fps);
        assert.ok(t > (samples.at(-1)?.t ?? 0) && item.from <= t && t < item.to);
        samples.push({ lane: item.lane, t });
      }
    }
    assert.equal(samples.length, Math.round((tl.durationMs - 1468) * fps / 1000));
    for (const s of tl.steps.filter(s => ['click', 'scroll'].includes(s.kind))) assert.ok(samples.some(a => a.lane === s.lane && a.t === s.t));
    assert.ok(samples.some(s => s.lane === 2 && s.t === tl.lanes[1].pages[0].readyMs));
    assert.ok(samples.some(s => s.lane === 1 && s.t >= tl.lanes[0].pages[0].readyMs && s.t < (join ? 39720 : 12949)));
  });
}

test('a redirected checkpoint cannot be deferred past another change or a break in capture', () => {
  for (const change of [
    o => o.model.tabs[0].navs.push({ ts: start + 11500, url: 'https://other.test/' }),
    o => o.timeline.gaps.push({ lane: 1, fromMs: 11900, toMs: 12000 }),
    o => o.model.tabs[0].failed.push({ t0: start + 12000, t1: start + 13000 }),
    o => o.model.tabs[0].life.push({ t0: start + 13000, t1: start + 14000 }),
    o => o.timeline.gaps.push({ lane: 2, fromMs: 9940, toMs: 9955 }),
    o => { o.model.tabs[1].navs[0].url += 'different'; },
    o => { o.timeline.lanes[1].pages[0].excluded = true; },
    o => { o.timeline.lanes[1].pages[0].readyMs = null; },
    o => { o.timeline.lanes[1].openToMs = 10000; },
  ]) {
    const o = collision(true);
    change(o);
    assert.ok(protectedPlainPlan(o, 15).issue, String(change));
  }
});

for (const fps of [15, 30]) test(`Plain ${fps} fps does not count a scroll step and its raw event twice when lanes tie`, () => {
  const pages = [1, 2, 3].map(lane => ({ lane, firstPageMs: 1468, openToMs: 10000 }));
  const steps = [{ lane: 2, kind: 'scroll', t: 7125 }, { lane: 1, kind: 'scroll', t: 7592 }, { lane: 3, kind: 'scroll', t: 7890 }];
  const gestures = [7125, 7592].flatMap(t => [{ lane: 2, t }, { lane: 1, t }]);
  const clips = plainClips(pages, steps, 10000, fps, gestures);
  for (const g of gestures) assert.ok(clips.some(c => c.lane === g.lane && Array.from({ length: c.frames }, (_, k) =>
    sourceTime(c, k, fps)).some(t => t >= g.t && t - g.t <= Math.ceil(1000 / fps))));
});

for (const fps of [15, 30]) test(`Plain ${fps} fps keeps both tabs when their only scrolls have identical step and event clocks`, () => {
  const pages = [1, 2].map(lane => ({ lane, firstPageMs: 1468, openToMs: 10000 }));
  const gestures = pages.map(({ lane }) => ({ lane, t: 7125 }));
  const steps = gestures.map(g => ({ ...g, kind: 'scroll' }));
  const clips = plainClips(pages, steps, 10000, fps, gestures);
  assert.deepEqual(clips.map(c => c.lane), [1, 2]);
  assert.equal(sourceTime(clips[0], clips[0].frames - 1, fps), 7125);
  const second = sourceTime(clips[1], 0, fps);
  assert.ok(second > 7125 && second - 7125 <= Math.ceil(1000 / fps));
});

function scrollClock(fps, steps, gestures, end = 560000) {
  const lanes = [...new Set(steps.map(s => s.lane))];
  const pages = lanes.map(lane => ({ lane, firstPageMs: 1418, openToMs: end }));
  const clips = plainClips(pages, steps, end, fps, gestures);
  assert.equal(clips.reduce((n, c) => n + c.frames, 0), Math.round((end - 1418) * fps / 1000));
  return frame => {
    const clip = clips.find(c => c.outFrame <= frame && frame < c.outFrame + c.frames);
    return [clip.lane, sourceTime(clip, frame - clip.outFrame, fps)];
  };
}

for (const fps of [15, 30]) {
  const tick = fps === 15 ? 8240 : 16480;
  const at = frame => 1418 + Math.ceil(frame * 1000 / fps);
  const scroll = (lane, t) => ({ lane, t, kind: 'scroll' });
  test(`Plain ${fps} fps shows both raw positions when one scroll step leads by 1 ms`, () => {
    const steps = [scroll(9, 550638), scroll(14, 550766), scroll(7, 550767), scroll(8, 551066), scroll(7, 552946)];
    const raw = [{ lane: 9, t: 550639 }, { lane: 14, t: 550767 }, { lane: 7, t: 550767 }, { lane: 8, t: 551067 }, { lane: 7, t: 552946 }];
    for (const events of [raw, raw.toReversed()]) {
      const sample = scrollClock(fps, steps, events);
      assert.deepEqual(sample(tick), [14, 550767]);
      assert.deepEqual(sample(tick + 1), [7, at(tick + 1)]);
      assert.deepEqual(sample(Math.floor((552946 - 1418) * fps / 1000)), [7, 552946]);
    }
  });

  test(`Plain ${fps} fps keeps a second nearby raw change distinct from an exact step match`, () => {
    const steps = [scroll(14, 550766), scroll(7, 550767)];
    const events = [{ lane: 14, t: 550766 }, { lane: 7, t: 550767 }, { lane: 14, t: 550767 }];
    const sample = scrollClock(fps, steps, events);
    assert.deepEqual(sample(tick), [14, 550766]);
    assert.deepEqual(sample(tick + 1), [7, at(tick + 1)]);
    assert.deepEqual(sample(tick + 2), [14, at(tick + 2)]);
  });

  test(`Plain ${fps} fps uses free ticks for three tied scrolls but never displaces a click`, () => {
    const steps = [scroll(9, 550766), scroll(14, 550767), scroll(7, 550767)];
    const raw = steps.map(({ lane }) => ({ lane, t: 550767 }));
    const sample = scrollClock(fps, steps, raw);
    assert.deepEqual(sample(tick), [9, 550767]);
    assert.deepEqual(sample(tick + 1), [14, at(tick + 1)]);
    assert.deepEqual(sample(tick + 2), [7, at(tick + 2)]);
    const click = { lane: 8, kind: 'click', t: at(tick + 2) + 1 };
    const busy = scrollClock(fps, [...steps, click], raw);
    assert.deepEqual(busy(tick + 1), [14, at(tick + 1)]);
    assert.deepEqual(busy(tick + 2), [8, click.t]);
  });
}
