// Content <-> SW protocol: the content-side queue (seq, ack, resend, dedupe of blobs, 32 MB bound) and an
// in-memory model of the SW's idempotent write path keyed [sessionId, pageId, seq].
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/recorder.js';

const { createQueue, encodeEvents, resolveJson, BLOB_PREFIX } = globalThis.ABX.rec;
const meta = { sessionId: 's1', pageId: 'p1', url: 'https://a.test/', title: 'A' };
const ev = (t, extra = {}) => ({ type: 3, data: { source: 1, positions: [] }, timestamp: t, ...extra });

// Minimal SW model: idempotent on [sessionId, pageId, seq]; steps written only with a new chunk.
function fakeSW() {
  const chunks = new Map();
  const steps = [];
  const blobs = new Map();
  return {
    chunks, steps, blobs,
    receive(msg) {
      const key = [msg.sessionId, msg.pageId, msg.seq].join('|');
      if (!chunks.has(key)) {
        chunks.set(key, msg);
        steps.push(...msg.steps);
        for (const b of msg.blobs) if (!blobs.has(b.hash)) blobs.set(b.hash, b.text);
      }
      return { type: 'ack', pageId: msg.pageId, seq: msg.seq };
    },
  };
}

test('batches carry consecutive seq numbers and are kept until acked', () => {
  const q = createQueue();
  q.push(ev(1)); q.push(ev(2));
  const a = q.build(meta);
  q.push(ev(3));
  const b = q.build(meta);
  assert.equal(a.type, 'batch');
  assert.deepEqual([a.seq, b.seq], [0, 1]);
  assert.deepEqual([a.t0, a.t1, a.n], [1, 2, 2]);
  assert.deepEqual(JSON.parse(a.json).map((e) => e.timestamp), [1, 2]);
  assert.equal(q.unackedCount, 2);
  assert.equal(q.ack(0), true);
  assert.equal(q.ack(0), false);
  assert.deepEqual(q.pendingMessages().map((m) => m.seq), [1]);
  assert.equal(q.build(meta), null); // nothing buffered
});

test('push reports when 200 events are buffered', () => {
  const q = createQueue();
  let full = false;
  for (let i = 0; i < 200; i++) full = q.push(ev(i));
  assert.equal(full, true);
});

test('steps travel inside the batch, a steps-only batch is allowed', () => {
  const q = createQueue({ now: () => 50 });
  q.addStep({ kind: 'click', ts: 40, label: 'Clicked Send' });
  const m = q.build(meta);
  assert.equal(m.n, 0);
  assert.equal(m.json, '[]');
  assert.deepEqual(m.steps.map((s) => s.label), ['Clicked Send']);
  assert.deepEqual([m.t0, m.t1], [40, 40]);
});

test('SW restart: every unacked batch is resent and the write is idempotent (no loss, no duplicates)', () => {
  const q = createQueue();
  const sw = fakeSW();
  const delivered = [];
  for (let i = 0; i < 5; i++) {
    q.push(ev(i * 10));
    q.addStep({ kind: 'click', ts: i * 10, label: 'Clicked ' + i });
    delivered.push(q.build(meta));
  }
  // batches 0..2 reached the SW and were written, but only the ack for 0 arrived before the SW died
  for (const m of delivered.slice(0, 3)) sw.receive(m);
  q.ack(0);
  // reconnect: resend everything unacked
  const resend = q.pendingMessages();
  assert.deepEqual(resend.map((m) => m.seq), [1, 2, 3, 4]);
  for (const m of resend) q.ack(sw.receive(m).seq);
  assert.equal(q.unackedCount, 0);
  assert.deepEqual([...sw.chunks.keys()].map((k) => Number(k.split('|')[2])).sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual(sw.steps.map((s) => s.label), ['Clicked 0', 'Clicked 1', 'Clicked 2', 'Clicked 3', 'Clicked 4']);
});

test('large strings and inlined CSS become references, each blob is sent once per page', () => {
  const css = 'body{color:red}'.repeat(10);           // 150 chars, short but _cssText
  const big = 'x'.repeat(5000);
  const snap = { type: 2, timestamp: 1, data: { node: { type: 0, childNodes: [
    { type: 2, tagName: 'style', attributes: { _cssText: css }, childNodes: [] },
    { type: 2, tagName: 'div', attributes: { 'data-x': big }, childNodes: [] },
    { type: 2, tagName: 'p', attributes: { title: 'short' }, childNodes: [] },
  ] } } };
  const q = createQueue();
  q.push(snap);
  const m1 = q.build(meta);
  assert.equal(m1.full, 1);
  assert.equal(m1.blobs.length, 2);
  assert.ok(!m1.json.includes('body{color:red}'));
  assert.ok(!m1.json.includes(big));
  assert.ok(m1.json.includes('short'));
  assert.ok(m1.json.includes(JSON.stringify(BLOB_PREFIX).slice(1, -1)));
  // a later mutation adding the same stylesheet sends no blob again
  q.push({ type: 3, timestamp: 2, data: { source: 0, adds: [{ parentId: 1, node: { type: 2, tagName: 'link', attributes: { _cssText: css } } }], removes: [], texts: [], attributes: [] } });
  const m2 = q.build(meta);
  assert.equal(m2.blobs.length, 0);
  // the read path resolves every reference back to the original strings
  const texts = new Map([...m1.blobs].map((b) => [b.hash, b.text]));
  const back = JSON.parse(resolveJson(m1.json, (h) => texts.get(h)));
  assert.deepEqual(back, [snap]);
  const back2 = JSON.parse(resolveJson(m2.json, (h) => texts.get(h)));
  assert.equal(back2[0].data.adds[0].node.attributes._cssText, css);
});

test('non-snapshot events are never rewritten', () => {
  const long = 'y'.repeat(4000);
  const { json, blobs } = encodeEvents([{ type: 5, timestamp: 1, data: { tag: 'x', payload: { long } } }], new Set());
  assert.equal(blobs.length, 0);
  assert.ok(json.includes(long));
});

test('bounded buffer: oldest batches dropped beyond maxBytes, a gap step and a snapshot request follow', () => {
  const q = createQueue({ maxBytes: 20000 });
  const blobText = 'z'.repeat(3000);
  q.push({ type: 2, timestamp: 100, data: { node: { type: 0, attributes: { _cssText: blobText }, childNodes: [] } } });
  q.addStep({ kind: 'click', ts: 100, label: 'Clicked A' });
  const first = q.build(meta);
  assert.equal(first.blobs.length, 1);
  for (let i = 1; i <= 6; i++) { q.push(ev(100 + i * 1000, { pad: 'p'.repeat(4000) })); q.build(meta); }
  assert.ok(q.unackedBytes <= 20000, 'stays within the bound');
  assert.ok(q.dropped >= 2);
  const pending = q.pendingMessages();
  assert.notEqual(pending[0].seq, 0);
  // the dropped batch's blob and step moved to the oldest remaining batch, so references still resolve
  assert.ok(pending[0].blobs.some((b) => b.text === blobText));
  assert.ok(pending[0].steps.some((s) => s.label === 'Clicked A'));
  assert.equal(q.takeSnapshotRequest(), true);
  assert.equal(q.takeSnapshotRequest(), false);
  q.push(ev(9000));
  const next = q.build(meta);
  const gaps = q.pendingMessages().flatMap((m) => m.steps).filter((s) => s.kind === 'gap');
  assert.ok(gaps.length >= 1, 'gap step present');
  assert.equal(Math.min(...gaps.map((g) => g.fromSeq)), 0);
  const covered = new Set();
  for (const g of gaps) for (let i = g.fromSeq; i <= g.toSeq; i++) covered.add(i);
  const kept = new Set(q.pendingMessages().map((m) => m.seq));
  for (let i = 0; i < next.seq; i++) assert.ok(covered.has(i) !== kept.has(i), 'seq ' + i + ' is either kept or inside a gap');
  for (const g of gaps) {
    assert.match(g.label, /^Recording gap \(\d+ s\)$/);
    assert.equal(g.from, 100 + g.fromSeq * 1000);
    assert.equal(g.to, 100 + g.toSeq * 1000);
  }
});

test('bounded buffer never drops the newest batch', () => {
  const q = createQueue({ maxBytes: 1000 });
  q.push(ev(1, { pad: 'p'.repeat(5000) }));
  const m = q.build(meta);
  assert.equal(q.unackedCount, 1);
  assert.equal(q.pendingMessages()[0], m);
});
