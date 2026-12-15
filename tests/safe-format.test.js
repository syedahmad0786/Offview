import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAGIC, crc32, encodeRecord, readRecords, scan, memoryReader, portableRow, chunkHeader, blobHeader, createFold, pagesOf, interruptedSession, recordSize } from '../extension/core/safe-format.js';

const join = (parts) => { const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const file = (records, end = true) => join([MAGIC, ...records.flatMap(([h, p]) => encodeRecord(h, p)), ...(end ? encodeRecord({ t: 'end', n: records.length }) : [])]);
const all = async (bytes, options) => { const got = []; const summary = await scan(memoryReader(bytes), bytes.length, (r) => { got.push(r); }, options); return { got, summary }; };
const Z = (n, fill) => new Uint8Array(n).fill(fill);

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new TextEncoder().encode('6789'), crc32(new TextEncoder().encode('12345'))), 0xcbf43926);
});

test('records read back with their payload offsets', async () => {
  const bytes = file([[{ t: 'session', v: { id: 's' } }, null], [{ t: 'chunk', v: { pageId: 'p', seq: 1 } }, Z(100, 7)], [{ t: 'blob', v: { hash: 'h' } }, Z(5, 9)]]);
  const { got, summary } = await all(bytes);
  assert.deepEqual(got.map((r) => r.header.t), ['session', 'chunk', 'blob']);
  assert.deepEqual(summary, { records: 3, bytes: bytes.length, ended: true, damaged: false, end: { t: 'end', n: 3 } });
  assert.deepEqual([...bytes.subarray(got[1].at, got[1].at + got[1].length)], [...Z(100, 7)]);
  assert.equal(got[2].length, 5);
});

test('a torn tail keeps every whole record before it', async () => {
  const bytes = file([[{ t: 'chunk', v: { pageId: 'p', seq: 1 } }, Z(50, 1)], [{ t: 'chunk', v: { pageId: 'p', seq: 2 } }, Z(50, 2)]], false);
  for (const cut of [1, 13, 40, 60]) {
    const { got, summary } = await all(bytes.subarray(0, bytes.length - cut));
    assert.equal(got.length, 1, 'cut ' + cut);
    assert.equal(summary.damaged, true);
    assert.equal(summary.ended, false);
  }
  const whole = await all(bytes);
  assert.equal(whole.got.length, 2);
  assert.equal(whole.summary.damaged, false);
  assert.equal(whole.summary.ended, false);
});

test('a zeroed tail and a flipped bit stop the read at the damaged record', async () => {
  const bytes = file([[{ t: 'chunk', v: { pageId: 'p', seq: 1 } }, Z(50, 1)], [{ t: 'chunk', v: { pageId: 'p', seq: 2 } }, Z(50, 2)], [{ t: 'chunk', v: { pageId: 'p', seq: 3 } }, Z(50, 3)]]);
  const first = MAGIC.length + recordSize(encodeRecord({ t: 'chunk', v: { pageId: 'p', seq: 1 } }, Z(50, 1)));
  const zeroed = bytes.slice(); zeroed.fill(0, first + 20);
  assert.equal((await all(zeroed)).got.length, 1);
  const flipped = bytes.slice(); flipped[first + 70] ^= 1;
  const r = await all(flipped);
  assert.equal(r.got.length, 1);
  assert.equal(r.summary.damaged, true);
  assert.equal(r.summary.bytes, first);
});

test('a file without the magic, an empty file and a wrong end count are told apart', async () => {
  assert.deepEqual((await all(new Uint8Array(0))).summary, { records: 0, bytes: 0, ended: false, damaged: false });
  assert.equal((await all(Z(64, 0))).summary.damaged, true);
  const bad = join([MAGIC, ...encodeRecord({ t: 'tab', v: { tabId: 1 } }), ...encodeRecord({ t: 'end', n: 5 })]);
  const r = await all(bad);
  assert.equal(r.summary.ended, false);
  assert.equal(r.summary.damaged, true);
  const trailing = join([file([[{ t: 'tab', v: { tabId: 1 } }, null]]), Z(3, 1)]);
  assert.equal((await all(trailing)).summary.damaged, true);
});

test('headers can be listed without reading payload bytes', async () => {
  const bytes = file([[{ t: 'chunk', v: { pageId: 'p', seq: 1 } }, Z(1000, 1)], [{ t: 'chunk', v: { pageId: 'p', seq: 2 } }, Z(1000, 2)]]);
  let read = 0;
  const reader = (o, n) => { read += n; return memoryReader(bytes)(o, n); };
  const got = [];
  const summary = await scan(reader, bytes.length, (r) => { got.push(r.header.v.seq); }, { payloads: false });
  assert.deepEqual(got, [1, 2]);
  assert.equal(summary.ended, true);
  assert.ok(read < 400, 'read ' + read);
});

test('the session row never carries typed tags, the caller key or view state', () => {
  const row = portableRow({ id: 's', name: 'n', typed: { v: 1, h: ['x'] }, openedAt: 5, safe: { gen: 1 }, startedBy: { kind: 'agent', agent: 'a', callerKey: 'secret' } });
  assert.deepEqual(row, { id: 's', name: 'n', startedBy: { kind: 'agent', agent: 'a', keyed: true } });
  assert.equal(JSON.stringify(row).includes('secret'), false);
  assert.deepEqual(chunkHeader({ sessionId: 's', pageId: 'p', seq: 1, z: Z(3, 1), p: 'x', zs: 3, f: [1, 2, 3] }), { sessionId: 's', pageId: 'p', seq: 1 });
  assert.deepEqual(blobHeader({ sessionId: 's', hash: 'h', raw: 4, z: Z(3, 1), text: 't' }), { sessionId: 's', hash: 'h', raw: 4 });
});

test('fold keeps the latest of each row and the last recorded moment', async () => {
  const bytes = file([
    [{ t: 'session', v: { id: 's', name: 'a' } }, null],
    [{ t: 'step', k: 4, v: { ts: 1, url: 'https://a.test/?q=typed' } }, null],
    [{ t: 'tab', v: { tabId: 7, title: 'old' } }, null],
    [{ t: 'chunk', v: { sessionId: 's', pageId: 'p', seq: 1, tabId: 7, t0: 10, t1: 20, n: 3, checkpoint: 10 } }, Z(4, 1)],
    [{ t: 'chunk', v: { sessionId: 's', pageId: 'p', seq: 2, tabId: 7, t0: 20, t1: 35, n: 2 } }, Z(4, 2)],
    [{ t: 'chunk', v: { sessionId: 's', pageId: 'p', seq: 2, tabId: 7, t0: 20, t1: 35, n: 2 } }, Z(4, 2)],
    [{ t: 'step', k: 4, v: { ts: 1, url: 'https://a.test/' } }, null],
    [{ t: 'tab', v: { tabId: 7, title: 'new' } }, null],
    [{ t: 'session', v: { id: 's', name: 'b' } }, null],
    [{ t: 'blob', v: { sessionId: 's', hash: 'h', raw: 9 } }, Z(2, 5)],
  ], false);
  const fold = createFold();
  await scan(memoryReader(bytes), bytes.length, fold.add);
  const s = fold.state;
  assert.equal(s.session.name, 'b');
  assert.equal(s.tabs.get(7).title, 'new');
  assert.deepEqual([...s.steps.values()], [{ ts: 1, url: 'https://a.test/' }]);
  assert.equal(s.chunks.size, 2);
  assert.equal(s.last, 35);
  assert.equal(s.blobs.get('h').z.length, 2);
  assert.deepEqual(pagesOf([...s.chunks.values()]), [{ sessionId: 's', pageId: 'p', tabId: 7, firstFull: 10, t0: 10, t1: 35 }]);
});

test('chat removals retire only the earlier chat rows with the specified keys', async () => {
  const bytes = file([
    [{ t: 'step', k: 1, v: { kind: 'click' } }],
    [{ t: 'step', k: 2, v: { kind: 'chat', text: 'old' } }],
    [{ t: 'step', k: 3, v: { kind: 'chat', text: 'kept' } }],
    [{ t: 'dropChat', k: [1, 2, 4] }],
    [{ t: 'step', k: 4, v: { kind: 'chat', text: 'masked' } }],
  ], false);
  const fold = createFold();
  await scan(memoryReader(bytes), bytes.length, fold.add);
  assert.deepEqual([...fold.state.steps.values()], [{ kind: 'click' }, { kind: 'chat', text: 'kept' }, { kind: 'chat', text: 'masked' }]);
});

test('an interrupted recording ends at the last kept moment', () => {
  const s = interruptedSession({ id: 's', startedAt: 100 }, { keptUntil: 900, at: 5000 });
  assert.equal(s.endedAt, 900);
  assert.equal(s.stopReason, 'interrupted');
  assert.deepEqual(s.interrupted, { at: 5000, keptUntil: 900 });
  assert.equal(interruptedSession({ id: 's', startedAt: 100 }, { keptUntil: 0, at: 5000 }).endedAt, 100);
});

test('with skip, a record that fails its checksum costs only itself', async () => {
  const rows = [1, 2, 3].map((seq) => [{ t: 'chunk', v: { pageId: 'p', seq } }, Z(50, seq)]);
  const bytes = file(rows);
  const size = recordSize(encodeRecord(...rows[0]));
  const flipped = bytes.slice(); flipped[MAGIC.length + size + 70] ^= 1;
  const stop = await all(flipped);
  assert.deepEqual(stop.got.map((r) => r.header.v.seq), [1]);
  const { got, summary } = await all(flipped, { skip: true });
  assert.deepEqual(got.map((r) => r.header.v.seq), [1, 3], 'the records around the bad one are read');
  assert.deepEqual(summary.bad, [[MAGIC.length + size, MAGIC.length + 2 * size]]);
  assert.equal(summary.damaged, true);
  assert.equal(summary.ended, false, 'a file with a bad record is never taken as whole');
  assert.equal(summary.bytes, bytes.length);
  // a prefix whose lengths no longer fit the file cannot be stepped over
  const torn = bytes.slice(); torn[MAGIC.length + size + 5] = 0xff;
  const t = await all(torn, { skip: true });
  assert.deepEqual(t.got.map((r) => r.header.v.seq), [1]);
  assert.equal(t.summary.bytes, MAGIC.length + size);
  assert.deepEqual((await all(bytes, { skip: true })).summary.bad, []);
});

test('a payload can be checked on its own with the seed and checksum of its record', async () => {
  const bytes = file([[{ t: 'chunk', v: { pageId: 'p', seq: 1 } }, Z(100, 7)], [{ t: 'gop', v: { laneId: -1, t0: 5 } }, Z(64, 9)]]);
  for (const options of [undefined, { payloads: false }]) {
    const { got } = await all(bytes, options);
    for (const r of got) {
      const payload = bytes.slice(r.at, r.at + r.length);
      assert.equal(crc32(payload, r.seed), r.crc);
      payload[3] ^= 0x10;
      assert.notEqual(crc32(payload, r.seed), r.crc);
    }
  }
});
