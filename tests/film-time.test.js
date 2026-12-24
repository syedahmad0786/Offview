// When an agent's walkthrough waits for the film with real video, and when the drawn one is handed over (agent/film-time.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { BROKE, SLOW, filmPace, filmRoom } from '../agent/film-time.mjs';

// a film that makes `speed` of itself in a second, after `quiet` seconds: when it is given up, and why
const watch = (room, speed, quiet = 3, at = s => Math.max(0, s - quiet) * speed) => {
  const check = filmPace(1000, room);
  for (let s = 0; s < 3600; s += .5) {
    const frac = Math.min(1, at(s));
    const why = check(1000 + s * 1000, frac);
    if (why) return [Math.round(s), why];
    if (frac === 1) return [Math.round(s), 'made'];
  }
};

test('the whole export has four minutes, or three times the drawn film; a short one always has two', () => {
  assert.deepEqual([16, 60, 90, 200].map(s => filmRoom(s * 1000) / 1000), [104, 120, 150, 40]);
  assert.deepEqual([225, 240, 570].map(s => filmRoom(s * 1000)), [0, 0, 0], 'after a long drawn film none is begun');
});

test('a film that is in time is made, and one that is not is given up from its first pictures', () => {
  assert.deepEqual(watch(120000, 1 / 60), [63, 'made']);
  const [at, why] = watch(120000, 1 / 480);
  assert.ok(at <= 40 && why === SLOW, 'it would take eight minutes: ' + at);
  assert.ok(watch(120000, 1 / 5000)[0] <= 61, 'after a minute it is decided in any case');
  assert.deepEqual(watch(120000, 0), [60, SLOW], 'nothing was made in a minute');
  assert.deepEqual(watch(40000, 0), [40, SLOW]);
});

test('a slow first page alone does not end it, a stop in the middle and a new beginning do', () => {
  assert.equal(watch(120000, 0, 0, s => Math.max(.01, (s - 12) / 60))[1], 'made');
  const [at, why] = watch(120000, 0, 0, s => Math.min(.5, s / 60));
  assert.ok(at < 90 && why === SLOW, 'it stands still from half a minute on: ' + at);
  assert.deepEqual(watch(120000, 0, 0, s => s < 20 ? s / 60 : 0), [20, BROKE]);
});
