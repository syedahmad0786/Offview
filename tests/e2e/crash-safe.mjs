// Crash-safe recordings: the IndexedDB store is lost (hard kill, then its folder deleted outright) while one
// recording is finished and another is live. Both must come back from the copies in the Origin Private File System.
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
try {
  // 1. a finished recording, sealed into its own file
  const a = await rig.finished('/a', 'finished recording marker');
  const before = await rig.data(a.id);
  assert.ok(before.events > 0 && before.text.includes('finished recording marker'));
  assert.equal(before.text.includes('typed-secret-value'), false, 'typed text is never stored');
  let onDisk = await rig.files();
  const dirA = await rig.dirOf(a.id);
  assert.deepEqual(Object.keys(onDisk[dirA]), [a.entry.file], 'the journal is gone once the recording is sealed');
  assert.equal(JSON.stringify(onDisk).includes(a.id), false, 'no recording id in any file name');
  assert.equal((await rig.rawText(a.id)).includes('typed-secret-value'), false);

  // 2. a live recording with steady writes
  const b = await rig.record('/b');
  await b.page.click('#go');
  await b.page.fill('#field', 'second-typed-secret');
  await sleep(7000);
  const live = await rig.data(b.id);
  const killedAt = Date.now();
  assert.ok(live.rows.chunks2.length >= 3, 'the live recording has batches');
  onDisk = await rig.files();
  const dirB = await rig.dirOf(b.id);
  assert.ok(Object.keys(onDisk[dirB] || {}).some((f) => f.endsWith('.seg')), 'the live recording has journal segments');
  assert.equal((await rig.rawText(b.id)).includes('second-typed-secret'), false, 'the journal holds no typed text');

  // 3. hard kill, then the whole IndexedDB folder goes
  await rig.hardKill();
  await rig.dropIndexedDB();

  // 4. restart: everything recoverable is back, and the person is told
  await rig.boot();
  const report = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 20000);
  assert.equal(report.reason, 'store_recreated');
  assert.deepEqual(report.recovered.map((r) => r.id).sort(), [a.id, b.id].sort());
  assert.deepEqual(report.lost, []);
  assert.equal((await rig.local('afrState')).recording, false, 'nothing is live after the restore');
  assert.deepEqual((await rig.send({ cmd: 'safe.report' })).report, report);

  const backA = await rig.data(a.id);
  assert.equal(backA.error, null);
  assert.equal(backA.events, before.events, 'the finished recording has every event');
  assert.ok(backA.text.includes('finished recording marker'));
  assert.equal(backA.session.endedAt, before.session.endedAt);
  assert.equal(backA.session.stopReason, before.session.stopReason);
  assert.ok(backA.rows.chunks2.every((c) => Array.isArray(c.f) && !c.z), 'restored rows point into the sealed file');
  assert.equal(backA.rows.steps.length, before.rows.steps.length);

  const backB = await rig.data(b.id);
  assert.equal(backB.error, null);
  assert.equal(backB.session.stopReason, 'interrupted');
  assert.ok(backB.session.endedAt && backB.session.endedAt <= killedAt, 'the interrupted recording is finished');
  assert.ok(backB.events > 0);
  assert.ok(killedAt - backB.last < 6000, 'at most the last moments are missing: ' + (killedAt - backB.last) + ' ms');
  assert.ok(backB.rows.steps.some((s) => s.kind === 'gap' && s.reason === 'interrupted'), 'a gap note marks the interruption');
  assert.equal(backB.text.includes('second-typed-secret'), false);
  const item = report.recovered.find((r) => r.id === b.id);
  assert.equal(item.interrupted, true);
  assert.equal(item.keptUntil, backB.session.endedAt);
  console.log('interrupted recording kept until ' + (killedAt - backB.last) + ' ms before the kill; ' + backB.events + ' events');

  // 5. the interrupted recording is sealed like any other, and its journal goes
  const sealedB = await waitFor(async () => { const e = await rig.catalog(b.id); return e?.file ? e : null; }, 'the interrupted recording to be sealed', 90000);
  onDisk = await rig.files();
  assert.deepEqual(Object.keys(onDisk[dirB]), [sealedB.file]);
  const again = await rig.data(b.id);
  assert.equal(again.error, null);
  assert.equal(again.events, backB.events);
  assert.ok(again.rows.chunks2.every((c) => c.f?.[0] === sealedB.file));

  // 6. delete removes every copy
  const r = await rig.send({ cmd: 'session.delete', id: a.id });
  assert.ok(!r?.error, JSON.stringify(r));
  onDisk = await rig.files();
  assert.equal(dirA in onDisk, false, 'the sealed file went with the recording');
  assert.equal(await rig.catalog(a.id), null);
  await rig.send({ cmd: 'safe.dismiss' });
  assert.equal((await rig.send({ cmd: 'safe.report' })).report, null);
  console.log('crash-safe: ok');
} finally {
  await rig.close();
}
