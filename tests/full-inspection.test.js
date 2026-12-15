import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit, sidecar, sourceTime } from '../extension/core/edit-list.js';
import { directStory, applyDirection } from '../extension/core/story.js';
import { atSpeed } from '../extension/core/walkthrough-plan.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const full = { waits: 'keep', camera: 'off' };
const note = t => ({ lane: 1, t, title: 'Playwright', text: `Verified at ${t}` });
const inspect = (times, notes, extra = {}) => timeline({
  durationMs: 166474, lanes: [lane(1, 'batch.test', { toMs: 166474 })],
  steps: times.map(t => step(t, 1, 'Inspect')), notes: notes.map(note), ...extra,
});
const clips = s => s.edit.segments.filter(x => !x.card);
const samples = c => c.items.filter(i => i.kind === 'clip').flatMap(i => Array.from({ length: i.frames }, (_, j) => sourceTime(i, j, c.fps)));
const cases = [
  ['order', [127293, 134484, 140501, 140606, 147927, 149498, 149602, 156915, 158473], [134080, 147529, 156521]],
  ['inventory', [107666, 107668, 114204, 119686, 124438], [113577, 119085]],
  ['mid-inspection', [1000, 11000, 21000], [5500, 15500]],
];

for (const [label, times, notes] of cases) {
  test(`Full keeps ${label} waits and places each supplied note before the next action`, () => {
    const tl = inspect(times, notes);
    const s = directStory(tl, full);
    assert.ok(s.ok);
    for (const [i, c] of clips(s).entries()) if (i) assert.equal(c.from, clips(s)[i - 1].to);
    assert.deepEqual(s.shots.filter(x => x.note != null).map(x => x.note), notes);
    assert.deepEqual(s.edit, applyDirection({ offviewDirection: 1, waits: 'keep', camera: 'off' }, tl).edit);
    for (const fps of [15, 30]) {
      const map = sidecar(compileEdit({ ...s.edit, fps }, tl), tl);
      assert.deepEqual(map.steps.map(x => x.t), times);
      for (const [i, t] of notes.entries()) {
        const card = map.cards[i];
        assert.ok(card.outFromMs > map.steps.findLast(x => x.t < t).outMs);
        assert.ok(card.outToMs < map.steps.find(x => x.t > t).outMs);
        const last = map.clips.findLast(c => c.outToMs <= card.outFromMs);
        assert.ok(last.srcToMs >= t && last.srcToMs - t < 200);
      }
    }
  });
}

test('Full chapter placement does not change the page samples at any export speed', () => {
  const tl = inspect([1000, 11000, 21000], [5350, 10500, 14500, 20570]);
  for (const fps of [15, 30]) for (const speed of [1, 2, 4]) {
    const page = model => samples(compileEdit(atSpeed({ ...directStory(model, { ...full, speed }).edit, fps }, speed), model));
    assert.deepEqual(page(tl), page({ ...tl, notes: [] }));
  }
});

test('no new selection across a gap, an omitted beat, another lane or an explicit sequence', () => {
  const tl = inspect([1000, 11000, 21000], [5300]);
  const inside = s => clips(s).some(c => c.from < 5000 && c.to > 4500);
  assert.equal(inside(directStory(tl, full)), true);
  assert.equal(inside(directStory({ ...tl, gaps: [{ lane: 1, fromMs: 3800, toMs: 5700 }] }, full)), false);
  assert.equal(inside(applyDirection({ offviewDirection: 1, drop: ['b2'], waits: 'keep' }, tl)), false);
  const other = inspect([1000, 11000, 21000], [5300], { lanes: [lane(1, 'batch.test'), lane(2, 'review.test')] });
  assert.equal(inside(directStory(other, full)), false);
  const manual = applyDirection({ offviewDirection: 1, sequence: ['b1', { card: { title: 'Pause' } }, 'b2'], waits: 'keep' }, tl);
  assert.deepEqual(manual.edit.segments.map(x => x.card?.title || [x.from, x.to]), [[300, 2500], 'Pause', [10300, 12500]]);
  for (const waits of ['auto', 'cut', 'fast']) assert.equal(inside(directStory(tl, { waits })), false);
});

test('Full does not select a prefix, suffix or a page that was not viewable', () => {
  const tl = inspect([5000, 15000], [14600], { durationMs: 15555, lanes: [lane(1, 'batch.test', { firstPageMs: 4700, openToMs: 15400 })] });
  const pages = clips(directStory(tl, full));
  assert.equal(pages[0].from, 4700);
  assert.equal(pages.at(-1).to, 15400);
  assert.equal(directStory({ ...tl, lanes: [lane(1, 'batch.test', { viewable: false, flags: ['load_error'] })] }, full).ok, false);
});

test('a dense inspection keeps every card, both actions and the wait at the edit limit', () => {
  const tl = inspect([1000, 35000], Array.from({ length: 120 }, (_, i) => 3000 + i * 250));
  const s = directStory(tl, full);
  assert.ok(s.ok, s.errors.join('; '));
  assert.equal(s.edit.segments.length, 200);
  assert.equal(s.shots.filter(x => x.note != null).length, 120);
  assert.equal(s.summary.sourceMs, 36500 - 300);
  assert.equal(s.summary.cards, 120);
});
