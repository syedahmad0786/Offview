import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCleanup, planRangeTrim, MB, DAY } from '../extension/core/storage.js';

const now = 1_800_000_000_000;
const S = (id, ageDays, mb, extra = {}) => ({ id, startedAt: now - ageDays * DAY, endedAt: now - ageDays * DAY + 60000, bytesStored: mb * MB, ...extra });

test('off by default', () => {
  const r = planCleanup([S('a', 100, 500)], { maxAgeDays: 0, maxTotalMB: 0 }, { now });
  assert.deepEqual(r.ids, []);
});

test('deletes sessions older than maxAgeDays, never kept or active ones', () => {
  const list = [S('old', 40, 10), S('kept', 50, 10, { keep: true }), S('new', 2, 10), S('active', 45, 10)];
  const r = planCleanup(list, { maxAgeDays: 30 }, { now, activeId: 'active' });
  assert.deepEqual(r.ids, ['old']);
  assert.equal(r.freedBytes, 10 * MB);
});

test('then oldest first until the total fits the cap', () => {
  const list = [S('a', 10, 300), S('b', 8, 300), S('c', 6, 300), S('d', 1, 300)];
  const r = planCleanup(list, { maxTotalMB: 700 }, { now });
  assert.deepEqual(r.ids, ['a', 'b']);
  assert.equal(r.totalAfter, 600 * MB);
});

test('age first, then size; protected sessions count toward the total but are never deleted', () => {
  const list = [S('ancient', 90, 100), S('kept', 20, 800, { keep: true }), S('mid', 10, 200), S('recent', 1, 200), S('opened', 15, 100, { openedAt: now - 10000 })];
  const r = planCleanup(list, { maxAgeDays: 60, maxTotalMB: 1000 }, { now });
  assert.deepEqual(r.ids, ['ancient', 'mid', 'recent']);
  assert.equal(r.totalAfter, 900 * MB);
});

test('cannot get under the cap when only protected sessions remain', () => {
  const r = planCleanup([S('k', 1, 900, { keep: true }), S('x', 2, 50)], { maxTotalMB: 100 }, { now });
  assert.deepEqual(r.ids, ['x']);
});

test('open viewers protect old sessions from age and size cleanup even without a recent opening stamp', () => {
  const list = [S('open', 90, 100, { openedAt: now - 2 * DAY }), S('closed', 70, 100)];
  const r = planCleanup(list, { maxAgeDays: 30, maxTotalMB: 50 }, { now, openIds: new Set(['open']) });
  assert.deepEqual(r.ids, ['closed']);
  assert.equal(r.totalAfter, 100 * MB);
});

test('range trim keeps the last full snapshot at or before from through to, per page', () => {
  const C = (pageId, seq, t0, full = 0) => ({ key: [pageId, seq], pageId, seq, t0, t1: t0 + 900, full });
  const chunks = [
    C('p1', 0, 0, 1), C('p1', 1, 1000), C('p1', 2, 2000, 1), C('p1', 3, 3000), C('p1', 4, 4000), C('p1', 5, 5000),
    C('p2', 0, 3500, 1), C('p2', 1, 4500), C('p2', 2, 9000),
    C('p3', 0, 100, 1), C('p3', 1, 900),
  ];
  const drop = planRangeTrim(chunks, 2500, 4200).map((k) => k.join(':')).sort();
  assert.deepEqual(drop, ['p1:0', 'p1:1', 'p1:5', 'p2:1', 'p2:2']);
  assert.ok(!drop.includes('p3:0'));      // last snapshot before from; its page keeps state
});

test('range trim uses the snapshot time instead of the earlier chunk start', () => {
  const chunks = [
    { key: 1, pageId: 'p', seq: 1, t0: 100, t1: 1900, full: 1, checkpoint: 101 },
    { key: 2, pageId: 'p', seq: 2, t0: 2000, t1: 2900, full: 1, checkpoint: 2500 },
    { key: 3, pageId: 'p', seq: 3, t0: 3000, t1: 3900, full: 1, checkpoint: 3100 },
  ];
  assert.deepEqual(planRangeTrim(chunks, 2200, 2800), [3]);
});

test('compaction plan: packs start at full snapshots or past the size cap; single batches stay', async () => {
  const { planPacks } = await import('../extension/db.js');
  const c = (seq, full, raw = 10) => ({ seq, full, raw });
  const packs = planPacks([c(3, 0), c(1, 1), c(2, 0), c(4, 1), c(5, 0), c(6, 0), c(7, 1)]);
  assert.deepEqual(packs.map((p) => p.map((x) => x.seq)), [[1, 2, 3], [4, 5, 6]]);
  const capped = planPacks([c(1, 1, 60), c(2, 0, 60), c(3, 0, 60)], 100);
  assert.deepEqual(capped.map((p) => p.map((x) => x.seq)), []);
  const capped2 = planPacks([c(1, 1, 40), c(2, 0, 40), c(3, 0, 40), c(4, 0, 40)], 100);
  assert.deepEqual(capped2.map((p) => p.map((x) => x.seq)), [[1, 2], [3, 4]]);
});

test('on-disk estimate: compressed payload plus per-record overhead; cleanup counts the same figure', async () => {
  const { diskBytes, liveDiskBytes, sessionBytes, DISK } = await import('../extension/core/storage.js');
  const s = { bytesStored: 2 * MB, chunkCount: 100, stepCount: 50, tabCount: 10 };
  assert.equal(diskBytes(s), 2 * MB + 100 * DISK.perChunk + 50 * DISK.perStep + 10 * DISK.perTab);
  assert.equal(sessionBytes(s), diskBytes(s));
  assert.equal(diskBytes({ bytes: 1000 }), Math.round(1000 * DISK.v01Ratio));
  assert.equal(liveDiskBytes({ bytesStored: 2 * MB, chunkCount: 100, steps: 50, tabs: { total: 10 } }), diskBytes(s));
  assert.equal(diskBytes(null), 0);
});

test('F9: sizes follow the real backend: estimate() usage apportioned across recordings', async () => {
  const { diskScale, diskBytes } = await import('../extension/core/storage.js');
  // Aside round 1: cards summed to 30 MB on the SQLite model, the LevelDB+blob folder held 39.7 MB
  const k = diskScale(39.7 * MB, 30 * MB);
  assert.ok(Math.abs(k - 39.7 / 30) < 1e-9);
  const a = { bytesStored: 14 * MB }, b = { bytesStored: 16 * MB };
  assert.ok(Math.abs((diskBytes(a) + diskBytes(b)) * diskScale(39.7 * MB, diskBytes(a) + diskBytes(b)) - 39.7 * MB) < 1);
  assert.equal(diskScale(0, 10), 1, 'no usage: model only');
  assert.equal(diskScale(100 * MB, 1 * MB), 3, 'clamped');
  assert.deepEqual(planCleanup([S('old', 1, 400), S('new', 0, 400)], { maxTotalMB: 1000 }, { now }).ids, [], 'unscaled: under the cap');
  const scaled = planCleanup([S('old', 1, 400), S('new', 0, 400)], { maxTotalMB: 1000 }, { now, scale: 1.4 });
  assert.deepEqual(scaled.ids, ['old'], 'the cap counts real bytes: 2 x 400 MB x 1.4 > 1000 MB');
});

test('screen video counts toward a session size and the cleanup cap', async () => {
  const { diskBytes } = await import('../extension/core/storage.js');
  const base = { bytesStored: 1000, chunkCount: 0, stepCount: 0, tabCount: 0 };
  assert.equal(diskBytes({ ...base, screenBytes: 50 * MB }), 1000 + 50 * MB);
  const r = planCleanup([S('video', 10, 1, { screenBytes: 900 * MB }), S('dom', 5, 100)], { maxTotalMB: 500 }, { now });
  assert.deepEqual(r.ids, ['video']);
});
