// One reading of all recordings at a time: callers that come while one runs share the next, never an older answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { oneAtATime } from '../extension/core/one-at-a-time.js';

test('many callers at once: one reading runs, and all who came meanwhile share one more', async () => {
  let runs = 0, running = 0, most = 0;
  const list = oneAtATime(async () => { runs++; most = Math.max(most, ++running); await delay(30); running--; return runs; });
  // a helper's commands, twenty in a row, none waiting for the other: this was twenty readings of every recording
  const first = list();
  await delay(5);
  const later = Array.from({ length: 19 }, () => list());
  assert.equal(await first, 1);
  assert.deepEqual(await Promise.all(later), Array(19).fill(2), 'they share the next reading');
  assert.equal(runs, 2);
  assert.equal(most, 1, 'never two at a time');
  // afterwards a new caller starts a reading of its own again
  assert.equal(await list(), 3);
});

test('nobody gets an answer that is older than the question', async () => {
  let stored = 'before';
  const list = oneAtATime(async () => { const seen = stored; await delay(20); return seen; });
  const early = list();
  await delay(5);
  stored = 'after'; // a recording is stopped while the first reading is on its way
  const asked = list(); // and its own command asks right after that
  assert.equal(await early, 'before');
  assert.equal(await asked, 'after', 'the reading it gets began after it asked');
});

test('a reading that fails fails for those who shared it, and the next caller reads again', async () => {
  let n = 0;
  const list = oneAtATime(async () => { await delay(5); if (++n === 2) throw new Error('store closed'); return n; });
  const first = list(), second = list(), third = list();
  assert.equal(await first, 1);
  await assert.rejects(second, /store closed/);
  await assert.rejects(third, /store closed/);
  assert.equal(await list(), 3);
});
