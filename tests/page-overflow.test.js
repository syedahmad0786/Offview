import assert from 'node:assert/strict';
import test from 'node:test';
import '../extension/shared/recorder.js';
import { buildReplayOverview, buildSession } from '../extension/core/session.js';
import { START, makeLongFixture } from '../perf/long-fixture.mjs';

const { createQueue } = globalThis.ABX.rec;
const meta = { pageId: 'board-1', epoch: 1 };
function batch(q, i, full = false, extra = {}) {
  const timestamp = START + i * 40;
  q.push({ type: 4, timestamp });
  q.push({ type: full ? 2 : 3, timestamp: timestamp + 22, data: 'x'.repeat(1200) });
  return q.build({ ...meta, ...extra });
}

test('609 backlogged batches do not amplify gaps, actions, or forced snapshots', () => {
  const q = createQueue({ maxBytes: 1024 });
  q.addStep({ kind: 'click', ts: START });
  const sent = [];
  let requests = 0;
  for (let i = 0; i < 609; i++) {
    sent.push(batch(q, i));
    if (q.takeSnapshotRequest()) {
      requests++;
      sent.push(batch(q, i, true));
      assert.equal(q.takeSnapshotRequest(), false, 'the recovery snapshot cannot ask for another snapshot');
    }
  }
  assert.equal(requests, 1);
  assert.deepEqual(sent.flatMap(m => m.steps).map(s => s.kind), ['click']);
  const retries = q.pendingMessages().flatMap(m => m.steps);
  assert.equal(retries.filter(s => s.kind === 'click').length, 1);
  assert.equal(retries.filter(s => s.kind === 'gap').length, q.dropped);
  assert.equal(new Set(retries.map(s => s.fromSeq)).size, retries.length);
  for (const m of sent.reverse()) assert.ok(q.ack(m.seq));
  assert.equal(q.unackedBytes, 0);
  assert.equal(q.unackedCount, 0);
  assert.equal(q.takeSnapshotRequest(), true, 'later evictions need one checkpoint after the backlog clears');
  assert.equal(q.takeSnapshotRequest(), false);
});

test('retry evidence stays with its own page, epoch and sequence, including an asset-only tail', () => {
  const q = createQueue({ maxBytes: 1024 });
  q.addTyped(['a:tag']);
  q.addStep({ kind: 'type', ts: START });
  q.push({ type: 2, timestamp: START, data: 'b'.repeat(3000) });
  const first = batch(q, 0, true);
  const tail = q.build({ ...meta, unconfirmed: ['asset'] });
  const next = batch(q, 1, true, { epoch: 2 });
  const [retry, assets, latest] = q.pendingMessages();
  assert.deepEqual([retry.type, retry.fromSeq, retry.epoch, retry.full, retry.checkpoint, retry.json], ['gap', 0, 1, 0, undefined, '[]']);
  assert.deepEqual(retry.steps.map(s => s.kind), ['gap', 'type']);
  assert.deepEqual(retry.blobs, first.blobs);
  assert.deepEqual(retry.typed, ['a:tag']);
  assert.equal(assets, tail);
  assert.deepEqual(assets.unconfirmed, ['asset']);
  assert.equal(latest, next);
  assert.deepEqual([latest.steps, latest.blobs, latest.typed], [[], [], undefined]);
  assert.equal(q.takeSnapshotRequest(), false);
  assert.equal(q.ack(first.seq), true);
  assert.deepEqual(q.pendingMessages(), [tail, next]);
});

test('replay keeps distinct buffer intervals, same-millisecond actions and other kinds of gap', () => {
  const dump = makeLongFixture({ tabs: 2, hours: 0 });
  const gap = { kind: 'gap', tabId: 1, ...meta, fromSeq: 0, toSeq: 0, ts: START, from: START, to: START + 50 };
  const action = { kind: 'click', ts: START, tabId: 1, label: 'Clicked' };
  dump.steps.push(gap, { ...gap, writtenAt: START + 900 }, { ...gap, tabId: 2 }, { ...gap, pageId: 'other' },
    { ...gap, toSeq: 1 }, { ...gap, to: START + 51 }, { ...gap, reason: 'blank' }, action, { ...action });
  const index = { session: dump.session, start: START, end: START + 1000, pages: dump.chunks };
  for (const model of [buildSession(dump), buildReplayOverview(index, dump.tabs, dump.steps)]) {
    assert.equal(model.steps.filter(s => s.kind === 'gap').length, 6);
    assert.equal(model.steps.filter(s => s.kind === 'click').length, 2);
    assert.equal(model.tabs[0].life.length, 5);
    assert.equal(model.tabs[1].life.length, 1);
  }
  assert.equal(dump.steps.length, 9);
});

test('full replay can reopen the triangular backlog without spreading 184528 gaps onto the stack', () => {
  const dump = makeLongFixture({ tabs: 1, hours: 0 });
  for (let i = 0; i < 607; i++) {
    const ts = START + i * 40;
    for (let batch = i; batch < 607; batch++) {
      dump.steps.push({ kind: 'gap', tabId: 1, pageId: 'board-1', fromSeq: i, toSeq: i, ts,
        from: ts, to: ts + (i < 562 ? 22 : 21), writtenAt: START + 40000 + batch });
    }
  }
  const model = buildSession(dump);
  assert.equal(dump.steps.length, 184528);
  assert.equal(model.steps.length, 607);
  assert.equal(model.tabs[0].life.reduce((ms, g) => ms + (g.t1 - g.t0), 0), 13309);
});

test('only an exact nonempty stored batch refutes a single-sequence buffer gap', () => {
  const dump = makeLongFixture({ tabs: 1, hours: 0 });
  const c = dump.chunks[0];
  const gap = { kind: 'gap', tabId: c.tabId, pageId: c.pageId, ts: c.t0, from: c.t0, to: c.t1, fromSeq: 0, toSeq: 0 };
  dump.steps.push(gap, { ...gap, fromSeq: 1, toSeq: 1 }, { ...gap, pageId: 'another' },
    { ...gap, to: c.t1 + 1 }, { ...gap, toSeq: 2 }, { ...gap, reason: 'stale' });
  dump.chunks.push({ ...c, seq: 1, events: [] });
  assert.deepEqual(buildSession(dump).steps, dump.steps.slice(1));
});
