import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { makeRun } from '../extension/viewer-export.js';

test('completed frame waits unregister cancellation without waiting for the whole job', async () => {
  const run = makeRun();
  for (let i = 0; i < 2000; i++) assert.equal(await run.wait(Promise.resolve(i), 100), i);
  assert.equal(getEventListeners(run.signal, 'abort').length, 0);
  const wait = run.wait(new Promise(() => {}), 60000);
  assert.equal(getEventListeners(run.signal, 'abort').length, 1);
  run.abort('cancel');
  await assert.rejects(wait, e => e.kind === 'cancel');
  assert.equal(getEventListeners(run.signal, 'abort').length, 0);
});
