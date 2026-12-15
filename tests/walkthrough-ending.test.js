import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit, sourceTime } from '../extension/core/edit-list.js';
import * as director from '../extension/core/story.js';
import { planFromStory, spanTime, storyForPlan } from '../extension/core/walkthrough-plan.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const task = (answer, t = 6236) => timeline({
  durationMs: answer ? t + 917 : t,
  lanes: [lane(1, 'batch.test'), lane(2, 'check.test', { toMs: t, openToMs: answer ? t + 917 : t })],
  steps: [step(254, 1, 'Inspect'), step(1106, 2, 'Run'), step(1918, 2, 'Select'), step(2635, 2, 'Retry')],
  changing: [{ lane: 2, fromMs: 1918, toMs: 2635 }, { lane: 2, fromMs: t, toMs: t }],
  ending: { lane: 2, t, holdMs: 1500 },
  notes: [{ t: 1243, lane: 2, title: 'Playwright', text: 'Cannot run without a batch' }],
  conversation: answer ? [{ t: t + 917, role: 'agent', kind: 'result', text: 'Total: 7 parcels.' }] : [],
});

for (const answer of [true, false]) {
  test(`a delayed last change survives Stop ${answer ? 'before the recorded answer' : 'right at the media endpoint'}`, () => {
    const tl = task(answer);
    const s = director.directStory(tl);
    assert.ok(s.ok);
    assert.equal(s.edit.segments.findLast(x => x.lane).to, tl.durationMs);
    assert.deepEqual(s.beats.flatMap(b => b.steps.map(x => x.text)), ['Inspect', 'Run', 'Select', 'Retry']);
    assert.deepEqual(director.applyDirection(director.directionOf(s), tl).edit, s.edit);
    for (const fps of [15, 30]) {
      const c = compileEdit({ ...s.edit, fps }, tl, { ending: director.storyEnding(s, tl) });
      const last = c.items.findLast(i => i.kind === 'clip');
      assert.equal(last.lane, 2);
      if (answer) assert.equal(c.items.at(-1).title, 'Result');
      assert.ok(c.items.some(i => i.lane === 2 && i.from < 2635 && i.to >= 4000));
      const story = storyForPlan(c, { lanes: tl.lanes, fps, start: 9000 });
      const span = planFromStory(story).scenes.flatMap(scene => scene.spans).at(-1);
      for (let i = last.frames - Math.ceil(fps * 1.5); i < last.frames; i++) {
        const sample = sourceTime(last, i, fps);
        assert.ok(sample >= tl.ending.t && sample <= tl.durationMs);
        assert.equal(Math.round(spanTime(span, i * 1000 / fps)) - 9000, sample);
      }
    }
  });
}

test('a long wait keeps a bounded final look without treating the change as an action', () => {
  const tl = task(true, 240000);
  const s = director.directStory(tl);
  const end = s.edit.segments.findLast(x => x.lane);
  assert.ok(end.from >= 239300 && end.to > 240000);
  assert.ok(s.durationMs < 20000);
  assert.equal(s.why.find(w => w.code === 'page-change').text.includes('success'), false);
});

test('full waits keep the whole last interval, and auto keeps a change inside it', () => {
  const tl = task(true);
  const between = { lane: 2, fromMs: 4635, toMs: 5335 };
  const moving = { ...tl, changing: [...tl.changing, between] };
  const ranges = (model, waits) => director.directStory(model, { waits, camera: 'off' }).edit.segments.filter(s => s.lane === 2);
  for (const clips of [ranges(tl, 'keep'), ranges(moving, 'keep'), ranges(moving, 'auto')]) {
    assert.equal(clips.at(-1).to, tl.durationMs);
    assert.ok(clips.some(s => s.from <= between.fromMs && s.to >= between.toMs));
    for (const [i, c] of clips.entries()) if (i) assert.equal(clips[i - 1].to, c.from);
  }
  assert.ok(!ranges(tl, 'auto').some(s => s.from <= between.fromMs && s.to >= between.toMs));
});

test('a change exactly at the existing last clip boundary is sampled without another clip', () => {
  const tl = task(false, 3816);
  const s = director.directStory(tl);
  const c = compileEdit(s.edit, tl, { ending: director.storyEnding(s, tl) });
  const clips = c.items.filter(i => i.kind === 'clip');
  assert.deepEqual(clips.map(i => [i.lane, i.from, i.to]), [[1, 0, 2000], [2, 406, 1406], [2, 1406, 3816]]);
  const last = clips.at(-1);
  assert.equal(sourceTime(last, last.frames - 23, c.fps), 3816);
  assert.equal(sourceTime(last, last.frames - 1, c.fps), 3816);
  const manual = compileEdit(s.edit, tl).items.findLast(i => i.kind === 'clip');
  assert.ok(sourceTime(manual, manual.frames - 1, c.fps) < 3816);
});

test('no added ending for a dropped or substituted beat, manual sequence, gap, unrelated motion or unverified endpoint', () => {
  const tl = task(true);
  const ends = s => s.edit.segments.some(x => x.lane === 2 && x.to > 4135);
  for (const extra of [{ ending: undefined }, { changing: [] }, { changing: [{ lane: 1, fromMs: 6236, toMs: 6236 }] },
    { ending: { ...tl.ending, lane: 1 } }, { gaps: [{ lane: 2, fromMs: 5400, toMs: 5600 }] }]) {
    assert.equal(ends(director.directStory({ ...tl, ...extra })), false);
  }
  for (const d of [{ drop: [2] }, { drop: ['b2'] }, { show: [{ beat: 'b2', lane: 1 }] },
    { sequence: ['b1', 'b2'] }, { range: { from: 'b1', to: 'b1' } }]) {
    const s = director.applyDirection({ offviewDirection: 1, ...d }, tl);
    assert.ok(s.ok, s.errors.join('; '));
    assert.equal(ends(s), false);
  }
});

test('a quiet close between the last frame and pointer is sampled only when its page change was missed', () => {
  const tl = timeline({ durationMs: 5464, lanes: [lane(1, 'dispatch.test')],
    steps: [step(1534, 1, 'Open'), step(1538, 1, 'Output', 'spa'), step(5448, 1, 'Close'), step(5451, 1, 'Edit', 'spa')],
    ending: { lane: 1, t: 5464, holdMs: 1500 }, changing: [{ lane: 1, fromMs: 5449, toMs: 5449 }] });
  for (const waits of ['auto', 'keep']) for (const fps of [15, 30]) {
    const render = extra => {
      const model = { ...tl, ...extra }, s = director.directStory(model, { waits });
      return compileEdit({ ...s.edit, fps }, model, { ending: director.storyEnding(s, model) }).items.at(-1);
    };
    const last = render({});
    const original = render({ ending: undefined });
    const sample = sourceTime(original, original.frames - 1, fps);
    assert.ok(sample < 5449);
    if (fps === 15) assert.equal(sample, 5367);
    assert.equal(sourceTime(last, last.frames - 1, fps), 5464);
    assert.equal(last.frames, Math.ceil((5464 - 834) * fps / 1000) + Math.ceil(1.5 * fps));
    for (const extra of [{ changing: [] }, { changing: [{ lane: 1, fromMs: sample, toMs: sample }] },
      { gaps: [{ lane: 1, fromMs: 5450, toMs: 5455 }] }]) assert.deepEqual(render(extra), original);
  }
});

test('a closing SPA can set the end of the beat after the last page packet', () => {
  const tl = timeline({ durationMs: 5450, lanes: [lane(1, 'dispatch.test', { toMs: 5448, openToMs: 5450 })],
    steps: [step(1529, 1, 'Open'), step(1534, 1, 'Output', 'spa'), step(5446, 1, 'Close'), step(5450, 1, 'Edit', 'spa')],
    ending: { lane: 1, t: 5448, holdMs: 1500 }, changing: [{ lane: 1, fromMs: 5447, toMs: 5447 }] });
  for (const waits of ['auto', 'keep']) {
    const s = director.directStory(tl, { waits });
    const c = compileEdit(s.edit, tl, { ending: director.storyEnding(s, tl) });
    const last = c.items.at(-1);
    assert.ok(sourceTime(last, last.frames - 23, c.fps) >= 5447);
    assert.ok(sourceTime(last, last.frames - 1, c.fps) < tl.durationMs);
  }
});
