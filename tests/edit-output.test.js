// Edit output on the output clock: captions keep their length at any speed, and steps and captions are
// reported for every place their time appears, on the lane each clip shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit, outputCaptions, outputTime, sidecar } from '../extension/core/edit-list.js';

const lane = (n, site) => ({ lane: n, kind: 'page', site, viewable: true, fromMs: 0, toMs: 30000 });
const tl = {
  durationMs: 30000, lanes: [lane(1, 'a.test'), lane(2, 'b.test')],
  scenes: [{ scene: 1, lane: 1, fromMs: 0, toMs: 30000 }],
  steps: [{ t: 1000, lane: 1, kind: 'click', text: 'Clicked on lane 1' }, { t: 2000, lane: 2, kind: 'click', text: 'Clicked on lane 2' }],
  notes: [],
};
const compile = (o) => { const c = compileEdit({ offviewEdit: 1, ...o }, tl); assert.deepEqual(c.errors, []); return c; };

test('a caption lasts its own ms of output at 4x and at half speed', () => {
  for (const speed of [4, 1, 0.5]) {
    const c = compile({ segments: [{ from: 0, to: 20000, lane: 1, speed }], captions: { items: [{ at: 0, ms: 2000, text: 'Hello' }] } });
    assert.deepEqual(outputCaptions(c), [{ outFromMs: 0, outToMs: 2000, text: 'Hello' }], 'speed ' + speed);
    assert.deepEqual(sidecar(c, tl).captions, outputCaptions(c));
  }
});

test('a caption starts where its recording time lands in the output and ends with its clip', () => {
  const c = compile({ segments: [{ from: 0, to: 8000, lane: 1, speed: 4 }, { from: 8000, to: 12000, lane: 1 }], captions: { items: [{ at: 4000, ms: 2000, text: 'Mid' }, { at: 7600, ms: 5000, text: 'Late' }] } });
  assert.deepEqual(outputCaptions(c), [{ outFromMs: 1000, outToMs: 2000, text: 'Mid' }, { outFromMs: 1900, outToMs: 2000, text: 'Late' }]);
});

test('a range shown twice reports its steps and captions twice', () => {
  const c = compile({ segments: [{ from: 0, to: 4000, lane: 1 }, { from: 0, to: 4000, lane: 1 }], captions: { items: [{ at: 500, ms: 1000, text: 'Again' }] } });
  const side = sidecar(c, tl);
  assert.deepEqual(side.steps.map((s) => [s.outMs, s.t, s.lane]), [[1000, 1000, 1], [5000, 1000, 1]]);
  assert.deepEqual(side.captions, [{ outFromMs: 500, outToMs: 1500, text: 'Again' }, { outFromMs: 4500, outToMs: 5500, text: 'Again' }]);
  assert.equal(outputTime(c, 1000), 1000, 'outputTime is the first place');
});

test('overlapping clips on two lanes keep each lane\'s own steps', () => {
  const c = compile({ segments: [{ from: 0, to: 4000, lane: 1 }, { from: 0, to: 4000, lane: 2 }] });
  assert.deepEqual(sidecar(c, tl).steps.map((s) => [s.outMs, s.lane, s.text]), [[1000, 1, 'Clicked on lane 1'], [6000, 2, 'Clicked on lane 2']]);
});

test('a caption outside every clip is not shown', () => {
  const c = compile({ segments: [{ from: 5000, to: 9000, lane: 1 }], captions: { items: [{ at: 1000, ms: 8000, text: 'Before' }] } });
  assert.deepEqual(outputCaptions(c), []);
});
