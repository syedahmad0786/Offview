// Deletes that cannot half-succeed: the delete is owed before the first row goes, every internal store
// crosses itself off, a store failure leaves it owed and named, and the retry finishes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPurges, runPurge, purgeOwed, PURGE_KEY, PURGE_STORES } from '../extension/core/purges.js';

const area = (data = {}) => ({ data, get: async (k) => ({ [k]: structuredClone(data[k]) }), set: async (o) => { Object.assign(data, structuredClone(o)); } });

// A recording held by three stores; each step removes its part, or throws while failing[store] is set.
function stores(failing = {}) {
  const held = { primary: true, safe: true, media: true };
  const order = [];
  const step = (name, out) => async () => {
    order.push(name);
    if (failing[name]) throw new Error(name + ' store failed');
    held[name] = false;
    return out;
  };
  return { held, order, fns: { primary: step('primary', { freedBytes: 42 }), safe: step('safe'), media: step('media') } };
}

test('the delete is owed before any store is touched, and cleared once every store has acknowledged', async () => {
  const storage = area();
  const purges = createPurges(storage, { now: () => 7 });
  const s = stores();
  const primary = s.fns.primary;
  s.fns.primary = async () => {
    assert.deepEqual(storage.data[PURGE_KEY], { r1: { at: 7, left: [...PURGE_STORES] } }, 'noted before the first row goes');
    return primary();
  };
  await purges.begin('r1');
  assert.deepEqual(await runPurge(purges, 'r1', s.fns), { freedBytes: 42 });
  assert.deepEqual(s.order, ['primary', 'safe', 'media']);
  assert.deepEqual(s.held, { primary: false, safe: false, media: false });
  assert.deepEqual(storage.data[PURGE_KEY], {});
  assert.equal(await purgeOwed('r1', storage), false);
});

test('a media store failure after the recording is gone: reported pending, kept owed, finished by the retry', async () => {
  const storage = area();
  const purges = createPurges(storage);
  const failing = { media: true };
  const s = stores(failing);
  const warned = [];
  await purges.begin('r1');
  const first = await runPurge(purges, 'r1', s.fns, (e) => warned.push(e.message));
  assert.deepEqual(first, { freedBytes: 42, pending: ['media'] });
  assert.deepEqual(warned, ['media store failed']);
  assert.deepEqual(s.held, { primary: false, safe: false, media: true }, 'the media rows are still there');
  assert.equal(await purgeOwed('r1', storage), true, 'the id cannot be taken meanwhile');
  assert.deepEqual((await purges.pending()).map((p) => [p.id, p.left]), [['r1', ['media']]]);

  // a worker restart retries (the ledger is all it has): still failing, still owed
  const restarted = createPurges(storage);
  assert.deepEqual((await runPurge(restarted, 'r1', s.fns)).pending, ['media']);
  failing.media = false;
  s.order.length = 0;
  assert.deepEqual(await runPurge(restarted, 'r1', s.fns), { freedBytes: 0 });
  assert.deepEqual(s.order, ['media'], 'only the store that still owed it is asked again');
  assert.equal(s.held.media, false);
  assert.deepEqual(await restarted.pending(), []);
});

test('the recording\'s own rows failing fails the delete, and leaves every store owed for the retry', async () => {
  const storage = area();
  const purges = createPurges(storage);
  const failing = { primary: true };
  const s = stores(failing);
  await purges.begin('r1');
  await assert.rejects(runPurge(purges, 'r1', s.fns), /primary store failed/);
  assert.deepEqual(s.order, ['primary'], 'nothing else goes before the recording itself');
  assert.deepEqual(await purges.left('r1'), [...PURGE_STORES]);
  failing.primary = false;
  assert.deepEqual(await runPurge(purges, 'r1', s.fns), { freedBytes: 42 });
  assert.deepEqual(await purges.pending(), []);
});

test('a safe-store failure is pending too, and the media store is still cleared', async () => {
  const purges = createPurges(area());
  const s = stores({ safe: true });
  await purges.begin('r1');
  assert.deepEqual((await runPurge(purges, 'r1', s.fns)).pending, ['safe']);
  assert.equal(s.held.media, false);
});

test('two deletes finishing together keep each other\'s entries', async () => {
  const storage = area();
  const purges = createPurges(storage);
  await Promise.all(['a', 'b', 'c'].map((id) => purges.begin(id)));
  await Promise.all([purges.ack('a', 'primary'), purges.ack('b', 'media'), purges.ack('c', 'safe')]);
  assert.deepEqual(Object.fromEntries((await purges.pending()).map((p) => [p.id, p.left])), {
    a: ['safe', 'media'], b: ['primary', 'safe'], c: ['primary', 'media'],
  });
});

test('nothing is deleted when the intent cannot be written', async () => {
  const purges = createPurges({ get: async () => ({}), set: async () => { throw new Error('quota'); } });
  await assert.rejects(purges.begin('r1'), /quota/);
});

test('an unreadable ledger counts as owed: an id is never reused on a guess', async () => {
  assert.equal(await purgeOwed('r1', { get: async () => { throw new Error('io'); } }), true);
  assert.equal(await purgeOwed('r1', area()), false);
});
