// A disk that ran full: what the agent's commands say, at once and in words that name it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { explain } from '../agent/commands.mjs';
import { roomToStart, START_ROOM_MB } from '../agent/keeper.mjs';
import { fullDisk, publicStatus } from '../agent/tasks.mjs';

const MB = 1024 * 1024;
const disk = (freeBytes) => () => ({ bavail: BigInt(Math.floor(freeBytes / 4096)), bsize: 4096n });

test('start on a full disk says so at once, with what is free and what is needed', () => {
  // the case that waited two minutes for a worker that could not come up: 300 KB free
  let error;
  try { roomToStart('/agent', disk(300 * 1024)); } catch (e) { error = e; }
  assert.equal(error.code, 'unavailable');
  assert.equal(error.message, `The disk is full: 0.3 MB are free where Offview keeps its recordings, and a recording needs ${START_ROOM_MB} MB to start.`);
  assert.equal(explain(error).hint, 'Make room on the disk, then start again.');
  assert.throws(() => roomToStart('/agent', disk(START_ROOM_MB * MB - 4096)), /The disk is full: 50\.0 MB/);
  // enough room, or a system that does not tell: start goes on
  assert.equal(roomToStart('/agent', disk(START_ROOM_MB * MB)), undefined);
  assert.equal(roomToStart('/agent', disk(900_000 * 1024)), undefined);
  assert.equal(roomToStart('/agent', () => { throw new Error('ENOSYS'); }), undefined);
  assert.equal(roomToStart('/agent', () => ({})), undefined);
});

test('a command that could not write because the disk is full names the disk, not an inner fault', () => {
  const raw = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const said = explain(raw);
  assert.deepEqual(said, { code: 'unavailable', message: 'The disk is full: Offview could not write its files.',
    hint: 'Make room on the disk, then run the command again. What was recorded so far is kept.' });
  // the same error carried over from another process, where only its words arrive
  assert.equal(explain(new Error('ENOSPC: no space left on device, write')).code, 'unavailable');
  assert.equal(explain(Object.assign(new Error('EDQUOT: disk quota exceeded, write'), { code: 'EDQUOT' })).code, 'unavailable');
  assert.equal(explain(new Error('Something else.')).code, 'internal');
});

test('status says how a recording that was not saved gets saved, and names the full disk', () => {
  const task = { id: 's1798076237325064', startedAt: 1, lastActivity: 2, state: 'failed', handover: { stage: 'packing' } };
  const full = [{ reason: 'ENOSPC', note: 'ENOSPC: no space left on device, write' },
    { reason: 'internal', note: 'The operation failed because it would cause the application to exceed its storage quota.' }];
  for (const failure of full) {
    assert.equal(fullDisk(failure), true);
    assert.equal(publicStatus({ ...task, failure }).next, 'The disk was full. Make room, then run "offview stop s1798076237325064" once more.');
  }
  assert.equal(publicStatus({ ...task, failure: { reason: 'timeout', note: 'The Offview library did not answer.' } }).next,
    'Not saved yet. Run "offview stop s1798076237325064" once more.');
  // another recording under the same ID in the library: stop cannot cure that, so nothing is promised
  assert.equal(publicStatus({ ...task, failure: { reason: 'conflict', note: 'x' } }).next, undefined);
  for (const state of ['recording', 'saving', 'interrupted', 'open']) assert.equal(publicStatus({ ...task, state }).next, undefined, state);
});
