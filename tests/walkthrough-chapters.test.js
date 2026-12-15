import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit, sidecar, sourceTime } from '../extension/core/edit-list.js';
import { directStory, applyDirection, directionOf } from '../extension/core/story.js';
import { atSpeed } from '../extension/core/walkthrough-plan.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const notes = [1094, 2214, 3333].map((t, i) => ({ t, lane: 1, title: 'Playwright', text: ['Not ready', 'Selected', 'Running'][i] }));
const steps = [1000, 2100, 3200].map((t, i) => step(t, 1, ['Run', 'Select', 'Retry'][i]));
const run = (extra = {}) => timeline({ durationMs: 5100, lanes: [lane(1, 'check.test')], steps, notes, ...extra });
const compile = (tl, fps) => compileEdit({ ...directStory(tl).edit, fps }, tl);
const pageSamples = c => c.items.filter(i => i.kind === 'clip').flatMap(i => Array.from({ length: i.frames }, (_, k) => sourceTime(i, k, c.fps)));

for (const fps of [15, 30]) {
  test(`the original page samples and note durations survive interleaving at ${fps} fps`, () => {
    const tl = run();
    const c = compile(tl, fps);
    assert.deepEqual(pageSamples(c), pageSamples(compile(run({ notes: [] }), fps)));
    const { cards, steps } = sidecar(c, tl);
    assert.deepEqual(cards.map(x => x.text), notes.map(n => n.text));
    assert.deepEqual(steps.map(x => x.text), ['Run', 'Select', 'Retry']);
    for (const [i, card] of cards.entries()) {
      assert.ok(card.outFromMs > steps[i].outMs);
      if (steps[i + 1]) assert.ok(card.outToMs < steps[i + 1].outMs);
      const alone = sidecar(compile(run({ notes: [notes[i]] }), fps), tl).cards[0];
      assert.equal(Math.round((card.outToMs - card.outFromMs) * fps / 1000), Math.round((alone.outToMs - alone.outFromMs) * fps / 1000));
    }
    const s = directStory(tl);
    assert.deepEqual(applyDirection(directionOf(s), tl).edit, s.edit);
  });
}

test('neither concurrent actions nor a note on a different tab break up a shot', () => {
  const lanes = [lane(1, 'check.test'), lane(2, 'batch.test')];
  for (const extra of [{ notes: [{ ...notes[0], lane: 2 }] }, { notes: [{ ...notes[0], t: 1000 }] },
    { notes: [notes[0]], steps: [...steps, step(1500, 2, 'Read')] }]) {
    const tl = run({ lanes, ...extra });
    const c = compile(tl, 15);
    assert.equal(c.items.filter(i => i.lane === 1).length, 1);
  }
});

test('chapter breaks cannot crowd the actions or notes out of a dense single shot', () => {
  const actions = Array.from({ length: 120 }, (_, i) => step(1000 + i * 600, 1, 'Click'));
  const chapters = actions.map(s => ({ t: s.t + 100, lane: 1, title: 'Playwright', text: 'Checked' }));
  const tl = run({ durationMs: 76000, lanes: [lane(1, 'check.test', { toMs: 76000 })], steps: actions, notes: chapters });
  const s = directStory(tl);
  assert.ok(s.ok, s.errors.join('; '));
  const side = sidecar(compile(tl, 15), tl);
  assert.equal(side.steps.length, actions.length);
  assert.equal(side.cards.length, chapters.length);
});

test('faster Studio exports sample both sides of the note on the original frame grid', () => {
  const tl = run({ notes: [{ ...notes[0], t: 1200 }] });
  for (const fps of [15, 30]) for (const speed of [2, 4]) {
    const compile = (model, directed) => {
      const story = directed ? applyDirection({ offviewDirection: 1 }, model, { speed }) : directStory(model, { speed });
      return compileEdit(atSpeed({ ...story.edit, fps }, speed), model);
    };
    const original = pageSamples(compile({ ...tl, notes: [] }));
    assert.ok(original.includes(1367));
    for (const directed of [true, false]) {
      const c = compile(tl, directed);
      assert.deepEqual(c.items.map(i => i.kind), ['clip', 'card', 'clip']);
      assert.deepEqual(pageSamples(c), original);
    }
  }
});

test('generated waits and the final changed page take precedence over extra chapter breaks', () => {
  const steps = Array.from({ length: 120 }, (_, i) => step(1000 + i * 600, 1, 'Click'));
  const tl = run({ durationMs: 76000, lanes: [lane(1, 'check.test', { toMs: 76000 })], steps,
    notes: steps.map(s => ({ t: s.t + 100, lane: 1, title: 'Playwright', text: 'Checked' })),
    ending: { lane: 1, t: 76000, holdMs: 1500 }, changing: [74500, 76000].map(t => ({ lane: 1, fromMs: t, toMs: t })) });
  const s = directStory(tl);
  assert.ok(s.ok, s.errors.join('; '));
  assert.equal(s.edit.segments.length, 200);
  assert.deepEqual(s.why.slice(-2).map(w => w.code), ['wait', 'page-change']);
  const side = sidecar(compile(tl, 15), tl);
  assert.equal(side.steps.length, 120);
  assert.equal(side.cards.length, 120);
});
