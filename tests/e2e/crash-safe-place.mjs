// Crash-safe recordings, the write path: the bytes of a batch go to the recording's own data segment before its
// rows are committed, and the rows only point at them. Nothing of a recording's bytes is in IndexedDB.
//   part 1 (the store called directly, as the worker calls it): one write per member and none for a blocked one,
//     a batch sent again is not written twice, a batch that is then not taken gets a cancel record at once, a
//     restore from the files alone brings back neither a cancelled record nor one written after the recording's
//     end and grace time, and packing leaves the recording reading exactly as before
//   part 2 (the real recorder): a live recording's rows point into its files, the size it reports is the bytes
//     in them, a file that cannot be written stops the recording as a full disk does, and Delete leaves no file
// Usage: node tests/e2e/crash-safe-place.mjs
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
try {
  // ---------- part 1 ----------
  const r = await rig.control.evaluate(async () => {
    const m = await import('/db.js');
    const { createSafe } = await import('/safe/store.js');
    const { scan } = await import('/core/safe-format.js');
    const files = await import('/safe/files.js');
    const db = await m.openDB();
    const mem = {};
    const storage = {
      get: async (k) => Object.fromEntries((k == null ? Object.keys(mem) : [].concat(k)).filter((x) => x in mem).map((x) => [x, structuredClone(mem[x])])),
      set: async (o) => { Object.assign(mem, structuredClone(o)); },
      remove: async (k) => { for (const x of [].concat(k)) delete mem[x]; },
    };
    const errors = [];
    // the worker's storage queue: a seal and a delete never run at the same time
    let queue = Promise.resolve();
    const exclusive = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
    const safe = createSafe({ db: async () => db, storage, bootId: async () => 'boot-test', liveIds: async () => new Set(), exclusive, log: (what, detail) => { if (what === 'safe.error') errors.push(detail); } });
    const remove = (id) => exclusive(async () => { await safe.removing(id); await m.deleteSession(db, id); await safe.removed(id); });
    const GRACE = m.CHUNK_GRACE_MS;
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const mk = (id) => m.createSession(db, { id, version: 2, startedAt: Date.now() - 5000, name: id }, 'key-' + id);
    const mut = (seq, text) => [{ type: 3, timestamp: 1000 + seq * 10, data: { source: 0, texts: [{ id: 3, value: text }], attributes: [], removes: [], adds: [] } }];
    const snap = (text) => [{ type: 4, timestamp: 990, data: { href: 'http://x.test/', width: 800, height: 600 } },
      { type: 2, timestamp: 991, data: { node: { type: 0, id: 1, childNodes: [{ type: 3, id: 3, textContent: text }] }, initialOffset: { left: 0, top: 0 } } }];
    const batch = async (pageId, seq, events) => {
      const { z, raw } = await m.gzip(JSON.stringify(events));
      const full = events.filter((e) => e.type === 2).length;
      return { tabId: 7, pageId, seq, t0: events[0].timestamp, t1: events.at(-1).timestamp, n: events.length, full, raw, z, ...(full ? { checkpoint: 991 } : {}) };
    };
    const blob = async (hash, text) => { const g = await m.gzip(text); return { hash, z: g.z, raw: g.raw }; };
    const members = (...ids) => ids.map((x) => (typeof x === 'string' ? { sessionId: x, steps: [] } : x));
    // what the worker does with a batch
    const write = async (c, ms, blobs = []) => {
      let res = null;
      try { await safe.place(c, ms, blobs, GRACE); res = await m.writeSharedChunk(db, c, ms, blobs, GRACE); } finally { safe.chunk(c, ms, blobs, res); }
      return res;
    };
    let step = 'start';
    // every record of a recording's files (read again when a file was replaced by a longer one meanwhile)
    const recordsOf = async (id) => {
      for (let attempt = 0; ; attempt++) {
        try {
          const dir = await files.recordingDir(id);
          const out = [];
          if (!dir) return null;
          const { data, segments, sealed } = await files.listRecording(dir);
          for (const s of [...data, ...segments, ...sealed]) {
            const file = await files.openFile(dir, s.name);
            if (!file) throw new DOMException('gone', 'NotFoundError');
            await scan(file.read, file.size, ({ header, length }) => { out.push({ file: s.name, t: header.t, k: header.k, h: header.h, a: header.a, key: header.v?.pageId != null ? header.v.pageId + '/' + header.v.seq : header.v?.hash, length }); });
          }
          return out;
        } catch (e) { if (attempt >= 20) throw e; await wait(20); }
      }
    };
    const rowsOf = async (id) => ({ chunks: await m.getAllBySession(db, 'chunks2', id), blobs: await m.getAllBySession(db, 'blobs', id) });
    const textOf = async (id, row) => m.gunzip(await files.readSafeBytes(id, row.f));
    const payloads = async () => (await m.getAll(db, 'payloads')).length;
    const dropRows = async (id) => {
      const tx = db.transaction(['sessions', 'chunks2', 'blobs', 'steps', 'tabs', 'replayPages', 'abxEchoKeys'], 'readwrite');
      for (const store of ['chunks2', 'blobs', 'steps', 'tabs', 'replayPages']) {
        const st = tx.objectStore(store);
        const req = st.index('session').openKeyCursor(IDBKeyRange.only(id));
        req.onsuccess = () => { const c = req.result; if (c) { st.delete(c.primaryKey); c.continue(); } };
      }
      tx.objectStore('sessions').delete(id);
      tx.objectStore('abxEchoKeys').delete(id);
      await m.txDone(tx);
    };
    const out = { on: safe.on };
    try {

    step = 'two';
    // 1. two recordings hold the tab, a third is blocked
    for (const id of ['place-P', 'place-Q', 'place-R']) await mk(id);
    const c0 = await batch('pg', 0, snap('SHARED-SNAPSHOT'));
    const b0 = [await blob('h-css', 'body { color: red } '.repeat(50))];
    const ms0 = members('place-P', 'place-Q', { sessionId: 'place-R', steps: [], blocked: () => true });
    const res0 = await write(c0, ms0, b0);
    const [P, Q, R] = [await rowsOf('place-P'), await rowsOf('place-Q'), await rowsOf('place-R')];
    out.two = {
      res: Object.fromEntries([...res0].map(([k, v]) => [k, v.inserted])),
      pointers: [P, Q].every((x) => x.chunks.length === 1 && x.blobs.length === 1 && x.chunks.concat(x.blobs).every((row) => !row.z && !row.p && Array.isArray(row.f) && /^d-\d{8}\.seg$/.test(row.f[0]))),
      payloads: await payloads(),
      same: (await textOf('place-P', P.chunks[0])) === (await textOf('place-Q', Q.chunks[0])) && (await textOf('place-P', P.chunks[0])).includes('SHARED-SNAPSHOT'),
      pRecords: (await recordsOf('place-P')).filter((x) => x.t === 'chunk' || x.t === 'blob').map((x) => x.t + ':' + x.key),
      qRecords: (await recordsOf('place-Q')).filter((x) => x.t === 'chunk' || x.t === 'blob').map((x) => x.t + ':' + x.key),
      admitted: (await recordsOf('place-P')).filter((x) => x.t === 'chunk' || x.t === 'blob').every((x) => x.a > 0),
      blockedRows: R.chunks.length + R.blobs.length, blockedFiles: await recordsOf('place-R'), blockedF: 'f' in ms0[2],
      stored: [res0.get('place-P').stored, c0.z.byteLength, res0.get('place-P').blobBytes, b0[0].z.byteLength],
      counted: (await m.recount(db, 'place-P')).bytesStored,
    };

    step = 'resend';
    // 2. the same batch comes again while its bytes are being written, and once more after it was committed
    const c1 = await batch('pg', 1, mut(1, 'SENT-TWICE'));
    const [m1, m2] = [members('place-P'), members('place-P')];
    await Promise.all([safe.place(c1, m1, [], GRACE), safe.place(c1, m2, [], GRACE)]);
    const res1 = await m.writeSharedChunk(db, c1, m1, [], GRACE); safe.chunk(c1, m1, [], res1);
    const res2 = await m.writeSharedChunk(db, c1, m2, [], GRACE); safe.chunk(c1, m2, [], res2);
    const m3 = members('place-P');
    const res3 = await write(c1, m3, []);
    await wait(200);
    out.resend = {
      samePlace: JSON.stringify(m1[0].f) === JSON.stringify(m2[0].f) && Array.isArray(m1[0].f),
      results: [res1.get('place-P').inserted, res2.get('place-P').inserted, res2.get('place-P').accepted, res3.get('place-P').inserted, res3.get('place-P').accepted],
      later: 'f' in m3[0],
      records: (await recordsOf('place-P')).filter((x) => x.key === 'pg/1' || (x.t === 'void' && x.k?.[1] === 1)).map((x) => x.t),
    };

    step = 'refused';
    // 3. a batch that is then not taken: by the rules (the recording ended past its grace time between the two)
    //    and by a failed transaction. Each gets a cancel record at once.
    await mk('place-S');
    const s0 = await batch('ps', 0, snap('S-KEPT'));
    await write(s0, members('place-S'), []);
    const s1 = await batch('ps', 1, mut(1, 'S-REFUSED-BY-RULES'));
    const sb = [await blob('h-refused', 'REFUSED-BLOB '.repeat(40))];
    const ms1 = members('place-S');
    await safe.place(s1, ms1, sb, GRACE);
    const s2 = await batch('ps', 2, mut(2, 'S-FAILED-TRANSACTION'));
    const ms2 = members('place-S');
    await safe.place(s2, ms2, [], GRACE);
    safe.chunk(s2, ms2, [], null);
    const sRow = await m.get(db, 'sessions', 'place-S');
    await m.put(db, 'sessions', { ...sRow, endedAt: Date.now() - 60000 });
    const resS = await m.writeSharedChunk(db, s1, ms1, sb, GRACE);
    safe.chunk(s1, ms1, sb, resS);
    const t0 = Date.now();
    let sRecords = [];
    while (Date.now() - t0 < 5000) { sRecords = await recordsOf('place-S'); if (sRecords.filter((x) => x.t === 'void').length >= 2) break; await wait(25); }
    out.refused = {
      placed: Array.isArray(ms1[0].f) && Array.isArray(ms2[0].f), accepted: resS.get('place-S').accepted,
      voids: sRecords.filter((x) => x.t === 'void').map((x) => x.k.join('/') + ':' + (x.h || []).join(',')).sort(), ms: Date.now() - t0,
      rows: (await rowsOf('place-S')).chunks.map((c) => c.seq), blobRows: (await rowsOf('place-S')).blobs.length,
    };
    // the same recording, its rows gone and its files all there is: the cancelled records do not come back
    await m.put(db, 'sessions', sRow);
    safe.touch('place-S');
    await safe.flush('place-S');
    await dropRows('place-S');
    const gotS = await safe.restoreMissing();
    const backS = await rowsOf('place-S');
    const sText = [];
    for (const c of backS.chunks) sText.push(await m.gunzip(await files.readSafeBytes('place-S', (await m.get(db, 'chunks2', ['place-S', c.pageId, c.seq])).f)).catch(() => 'unreadable'));
    out.restored = { ids: gotS.map((x) => x.id), interrupted: gotS[0]?.interrupted, seqs: backS.chunks.map((c) => c.seq), blobs: backS.blobs.length, text: sText.join(' ') };

    step = 'late';
    // 4. nothing written after the recording's end and its grace time comes back from the files alone
    await mk('place-U');
    const u0 = await batch('pu', 0, snap('U-IN-TIME'));
    const mu0 = members('place-U');
    await write(u0, mu0, []);
    const placedAt = (await recordsOf('place-U')).find((x) => x.key === 'pu/0').a;
    await wait(1300);
    const u1 = await batch('pu', 1, mut(1, 'U-TOO-LATE'));
    await write(u1, members('place-U'), []);
    const uRow = await m.get(db, 'sessions', 'place-U');
    // as if it had ended 14 s before the first batch was written: the second one is past end + grace
    await m.put(db, 'sessions', { ...uRow, endedAt: placedAt - (GRACE - 1000) });
    safe.touch('place-U');
    await safe.flush('place-U');
    await dropRows('place-U');
    const both = (await recordsOf('place-U')).filter((x) => x.t === 'chunk').length;
    const gotU = await safe.restoreMissing();
    out.late = { ids: gotU.map((x) => x.id), seqs: (await rowsOf('place-U')).chunks.map((c) => c.seq), both };

    step = 'pack';
    // 5. packing: the packs go to the files too, and the recording reads exactly as before
    await mk('place-V');
    await m.put(db, 'tabs', { sessionId: 'place-V', tabId: 7, url: 'http://x.test/', title: 'x', firstSeen: 990, lastSeen: 1100, status: 'closed' });
    await write(await batch('pv', 0, snap('V-SNAPSHOT')), members('place-V'), []);
    for (let i = 1; i <= 5; i++) await write(await batch('pv', i, mut(i, 'V-EDIT-' + i)), members('place-V'), []);
    const vRow = await m.get(db, 'sessions', 'place-V');
    await m.put(db, 'sessions', { ...vRow, endedAt: Date.now() });
    const before = JSON.stringify((await m.loadSession(db, 'place-V')).chunks.flatMap((c) => c.events));
    // packing waits for the grace time after the end, as in the worker
    await wait(GRACE + 300);
    const packed = await m.compactSession(db, 'place-V', { place: safe.pack });
    const after = JSON.stringify((await m.loadSession(db, 'place-V')).chunks.flatMap((c) => c.events));
    const vRows = (await rowsOf('place-V')).chunks;
    out.pack = { same: before === after && before.includes('V-EDIT-5'), before: packed.recordsBefore, after: packed.recordsAfter, pointers: vRows.every((c) => !c.z && !c.p && Array.isArray(c.f)), packs: vRows.filter((c) => c.packed).length,
      stored: packed.storedAfter === vRows.reduce((a, c) => a + c.f[2], 0) };
    // packed and not yet sealed, its rows lost: the files alone give back every batch once, the first of a pack included
    safe.touch('place-V');
    await safe.flush('place-V');
    await dropRows('place-V');
    const gotV = await safe.restoreMissing();
    const backV = JSON.stringify((await m.loadSession(db, 'place-V')).chunks.flatMap((c) => c.events));
    out.packRestored = { ids: gotV.map((x) => x.id), same: backV === before, seqs: (await rowsOf('place-V')).chunks.map((c) => c.seq) };

    step = 'delete';
    // 6. Delete: the files go with the rows, and a batch that comes afterwards writes nothing
    await remove('place-P');
    const late = members('place-P');
    const lateRes = await write(await batch('pg', 9, mut(9, 'AFTER-DELETE')), late, []).then((x) => x.get('place-P').accepted, (e) => 'rejected: ' + e.name);
    out.deleted = { files: await recordsOf('place-P'), late: lateRes, lateF: 'f' in late[0], other: (await textOf('place-Q', (await rowsOf('place-Q')).chunks[0])).includes('SHARED-SNAPSHOT') };

    out.inDb = 0;
    for (const store of ['chunks2', 'blobs']) for (const row of await m.getAll(db, store)) if (row.sessionId.startsWith('place-')) out.inDb += row.z ? row.z.byteLength : 0;
    for (const id of ['place-Q', 'place-R', 'place-S', 'place-U', 'place-V']) await remove(id);
    out.left = [];
    for (const id of ['place-P', 'place-Q', 'place-R', 'place-S', 'place-U', 'place-V']) if (await files.recordingDir(id)) out.left.push(id);
    } catch (e) { throw new Error('at ' + step + ': ' + (e.stack || e)); }
    out.errors = errors;
    db.close();
    return out;
  });
  assert.equal(r.on, true);
  // 1
  assert.deepEqual(r.two.res, { 'place-P': true, 'place-Q': true, 'place-R': false });
  assert.ok(r.two.pointers, 'the rows of both recordings point into their own data segments and hold no bytes');
  assert.equal(r.two.payloads, 0, 'no shared payload row is written');
  assert.ok(r.two.same, 'both recordings read back the one compressed batch');
  assert.deepEqual(r.two.pRecords, ['chunk:pg/0', 'blob:h-css']);
  assert.deepEqual(r.two.qRecords, ['chunk:pg/0', 'blob:h-css']);
  assert.ok(r.two.admitted, 'each record says when its recording was found to take it');
  assert.deepEqual([r.two.blockedRows, r.two.blockedFiles, r.two.blockedF], [0, null, false], 'a blocked recording gets no row, no file and no place');
  assert.deepEqual(r.two.stored.slice(0, 2), [r.two.stored[1], r.two.stored[1]]);
  assert.equal(r.two.counted, r.two.stored[1] + r.two.stored[3], 'the stored size counted from the rows is the bytes in the file');
  // 2
  assert.ok(r.resend.samePlace, 'a batch sent again while it is being written gets the same place');
  assert.deepEqual(r.resend.results, [true, false, true, false, true]);
  assert.equal(r.resend.later, false, 'a batch the recording already holds is not written again');
  assert.deepEqual(r.resend.records, ['chunk'], 'its bytes are in the file once, and not cancelled');
  // 3
  assert.ok(r.refused.placed && r.refused.accepted === false);
  assert.deepEqual(r.refused.voids, ['ps/1:h-refused', 'ps/2:'], 'both batches that were not taken have a cancel record');
  assert.deepEqual([r.refused.rows, r.refused.blobRows], [[0], 0]);
  assert.deepEqual(r.restored.ids, ['place-S']);
  assert.deepEqual([r.restored.seqs, r.restored.blobs], [[0], 0], 'a restore from the files alone leaves the cancelled records out');
  assert.ok(r.restored.text.includes('S-KEPT') && !/REFUSED|FAILED/.test(r.restored.text));
  // 4
  assert.equal(r.late.both, 2);
  assert.deepEqual([r.late.ids, r.late.seqs], [['place-U'], [0]], 'a record written after the end and grace time does not come back');
  // 5
  assert.ok(r.pack.same, 'the recording reads the same after packing');
  assert.ok(r.pack.after < r.pack.before && r.pack.packs >= 1 && r.pack.pointers && r.pack.stored, JSON.stringify(r.pack));
  assert.deepEqual(r.packRestored, { ids: ['place-V'], same: true, seqs: [0, 1, 2, 3, 4, 5] }, 'a packed recording restored from its files alone holds every batch once');
  // 6
  assert.deepEqual([r.deleted.files, r.deleted.late, r.deleted.lateF, r.deleted.other], [null, false, false, true], 'a deleted recording has no file, and a late batch writes none');
  assert.equal(r.inDb, 0);
  assert.deepEqual(r.left, []);
  assert.deepEqual(r.errors, []);
  console.log('direct: cancel record written ' + r.refused.ms + ' ms after the batch was refused; packing ' + r.pack.before + ' rows into ' + r.pack.after);

  // ---------- part 2 ----------
  const a = await rig.record('/a');
  await a.page.click('#go');
  await sleep(3500);
  const live = await rig.data(a.id);
  assert.equal(live.error, null);
  assert.ok(live.events > 0);
  assert.equal(live.inDb + live.audit.bytes, 0, 'a live recording has no bytes in IndexedDB');
  const pointed = live.rows.chunks2.concat(live.rows.blobs);
  assert.ok(pointed.length >= 2 && pointed.every((row) => /^d-\d{8}\.seg$/.test(row.f?.[0])), 'its rows point into its data segments');
  const dirA = await rig.dirOf(a.id);
  const onDisk = Object.entries((await rig.files())[dirA]).filter(([name]) => name.startsWith('d-')).reduce((n, [, size]) => n + size, 0);
  const counted = await rig.control.evaluate(async (id) => { const m = await import('/db.js'); const db = await m.openDB(); try { return (await m.recount(db, id)).bytesStored; } finally { db.close(); } }, a.id);
  const inRows = pointed.reduce((n, row) => n + row.f[2], 0);
  assert.ok(counted > 0 && counted <= inRows && onDisk >= counted, JSON.stringify({ counted, inRows, onDisk }));
  // the storage figures count a live recording's bytes once: its files, not the files and the same bytes again
  const shown = await rig.control.evaluate(async (id) => {
    const { recordingFiles } = await import('/ui/storage-files.js');
    const { recordingBytes, diskBytes } = await import('/core/storage.js');
    const m = await import('/db.js');
    const db = await m.openDB();
    try {
      const s = await m.get(db, 'sessions', id);
      const file = (await recordingFiles([id])).get(id);
      return { file, model: diskBytes(s), stored: s.bytesStored || 0, total: recordingBytes(s, file) };
    } finally { db.close(); }
  }, a.id);
  assert.equal(shown.file?.moved, true, JSON.stringify(shown));
  assert.equal(shown.total, shown.model - shown.stored + shown.file.bytes, JSON.stringify(shown));
  const stats = await rig.send({ cmd: 'safe.stats' });
  assert.ok(stats.places > 0);
  console.log('live: ' + counted + ' B counted, ' + onDisk + ' B in data segments, ' + stats.places + ' writes, mean ' + Math.round(stats.placeMs / stats.places) + ' ms, slowest ' + stats.placeMaxMs + ' ms');

  // a file that cannot be written: nothing is committed for that batch, and the recording stops as on a full disk
  await rig.worker.evaluate(() => {
    self.__createWritable = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = function () { return Promise.reject(new DOMException('Synthetic quota fault', 'QuotaExceededError')); };
  });
  await a.page.click('#go');
  await waitFor(async () => /storage is full/i.test((await rig.local('afrState'))?.error || ''), 'the recording to stop because the file could not be written', 30000);
  await rig.worker.evaluate(() => { FileSystemFileHandle.prototype.createWritable = self.__createWritable; });
  const full = await rig.data(a.id);
  const sizes = (await rig.files())[dirA];
  assert.equal(full.error, null, 'what was stored before still plays');
  assert.ok(full.rows.chunks2.concat(full.rows.blobs).every((row) => row.f && row.f[1] + row.f[2] <= sizes[row.f[0]]), 'no row points at bytes that were not written');
  assert.ok(full.session.endedAt);
  await a.page.close();

  // Delete right after Stop, while late batches may still be on their way: no file is left, and none comes back
  const b = await rig.record('/b');
  await b.page.click('#go');
  await sleep(1500);
  const dirB = await rig.dirOf(b.id);
  assert.ok((await rig.files())[dirB], 'the live recording has its files');
  await rig.send({ cmd: 'stop' });
  const gone = await rig.send({ cmd: 'session.delete', id: b.id });
  assert.ok(!gone?.error, JSON.stringify(gone));
  assert.equal((await rig.files())[dirB], undefined, 'its files are gone when Delete answers');
  await sleep(4000);
  assert.equal((await rig.files())[dirB], undefined, 'and nothing brings them back');
  await b.page.close();
  console.log('crash-safe-place: ok');
} finally {
  await rig.close();
}
