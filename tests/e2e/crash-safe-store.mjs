// Crash-safe recordings, the resting state: a sealed recording's bytes live once, in its file, and its IndexedDB
// rows point into it (they never held the bytes: those went to the recording's files as they came). Rename and Keep survive a lost store, a trim rewrites the file, and a file
// that can no longer be read marks the recording damaged instead of dropping it.
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
const estimate = () => rig.control.evaluate(async () => (await navigator.storage.estimate()).usage);
try {
  // 1. sealed: one file holds the bytes, every row points into it, the segments it was made from are gone
  const a = await rig.finished('/a', 'alpha marker', { then: ['/a2', '/a3'] });
  const first = await rig.data(a.id);
  assert.equal(first.error, null);
  assert.equal(first.inDb, 0, 'no recording bytes are in IndexedDB');
  assert.ok(first.rows.chunks2.length && first.rows.chunks2.every((c) => c.f?.[0] === a.entry.file), 'every row points into the sealed file');
  assert.equal(a.entry.moved, true);
  assert.ok(first.events > 0 && first.text.includes('alpha marker'));
  assert.deepEqual(Object.keys((await rig.files())[await rig.dirOf(a.id)]).filter((n) => n !== 'm.abx'), [a.entry.file], 'the sealed file is the only file left');

  // 2. a browser start changes nothing
  await rig.restart();
  await waitFor(async () => (await rig.catalog(a.id))?.moved, 'the bytes to move into the sealed file', 30000);
  const moved = await rig.data(a.id);
  assert.equal(moved.error, null);
  assert.equal(moved.inDb, 0, 'no recording bytes are left in IndexedDB');
  assert.ok(moved.rows.chunks2.length && moved.rows.chunks2.every((c) => c.f?.[0] === a.entry.file));
  assert.equal(moved.events, first.events);
  assert.ok(moved.text.includes('alpha marker'));
  assert.equal(moved.session.bytesStored, first.session.bytesStored, 'the size shown for the recording is unchanged');
  assert.deepEqual([moved.audit.orphans, moved.audit.missing, moved.audit.mismatched], [0, 0, 0]);
  const dirA = await rig.dirOf(a.id);
  const fileBytes = (await rig.files())[dirA][a.entry.file];
  console.log('sealed file ' + fileBytes + ' B for ' + first.session.bytesStored + ' B stored (' + moved.rows.chunks2.length + ' chunk rows, ' + moved.rows.blobs.length + ' blob rows)');
  assert.ok(fileBytes < first.session.bytesStored + 4096 + 400 * (moved.rows.chunks2.length + moved.rows.blobs.length + moved.rows.steps.length + moved.rows.tabs.length + 4), 'the file costs the stored bytes plus a small header per row');

  // 3. rename and Keep reach the copy, and survive the loss of the store
  await rig.send({ cmd: 'session.rename', id: a.id, name: 'Renamed by the person' });
  await rig.send({ cmd: 'session.keep', id: a.id, keep: true });
  await waitFor(async () => 'm.abx' in ((await rig.files())[dirA] || {}) && (await rig.catalog(a.id))?.keep === true && (await rig.catalog(a.id))?.name === 'Renamed by the person', 'the edited row to reach the copy', 15000);
  assert.equal((await rig.catalog(a.id)).file, a.entry.file, 'a rename does not rewrite the sealed file');
  await sleep(300);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  const report = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 20000);
  assert.deepEqual(report.recovered.map((r) => r.id), [a.id]);
  const back = await rig.data(a.id);
  assert.equal(back.error, null);
  assert.equal(back.session.name, 'Renamed by the person');
  assert.equal(back.session.keep, true);
  assert.equal(back.events, first.events);
  await rig.send({ cmd: 'safe.dismiss' });

  // 4. a range trim writes a new file without the trimmed part, and the old file goes
  // keep only the first page: the pages visited after it are trimmed away
  const firstPage = back.rows.replayPages.sort((x, y) => x.t0 - y.t0)[0];
  const range = { from: back.session.startedAt, to: firstPage.t1 };
  assert.ok(back.text.includes('/a3'));
  const trimmed = await rig.send({ cmd: 'session.trim', id: a.id, range });
  assert.ok(!trimmed?.error, JSON.stringify(trimmed));
  const entry2 = await waitFor(async () => { const e = await rig.catalog(a.id); return e?.file && e.file !== a.entry.file && !e.pending ? e : null; }, 'the trimmed recording to be sealed again', 30000);
  const afterTrim = await rig.data(a.id);
  assert.equal(afterTrim.error, null);
  assert.ok(afterTrim.events > 0 && afterTrim.events < back.events);
  assert.ok(trimmed.droppedChunks >= 1, JSON.stringify(trimmed));
  assert.equal(afterTrim.text.includes('/a3'), false, 'the trimmed part is gone');
  assert.ok(afterTrim.text.includes('alpha marker'));
  assert.ok((await rig.files())[dirA][entry2.file] < fileBytes, 'the new file is smaller');
  assert.deepEqual(Object.keys((await rig.files())[dirA]).filter((f) => f.startsWith('s-')), [entry2.file], 'only the new sealed file is left');
  assert.ok(afterTrim.rows.chunks2.every((c) => c.f?.[0] === entry2.file));
  console.log('trim: ' + back.events + ' -> ' + afterTrim.events + ' events, file ' + fileBytes + ' -> ' + (await rig.files())[dirA][entry2.file] + ' B, dropped ' + trimmed.droppedChunks + ' chunks');

  // 5. a second recording whose sealed file loses its tail: damaged, and what is left still plays
  const b = await rig.finished('/b', 'beta marker', { then: ['/b2', '/b3'] });
  await rig.restart();
  await waitFor(async () => (await rig.catalog(b.id))?.moved, 'the second recording to move', 30000);
  const whole = await rig.data(b.id);
  const dirB = await rig.dirOf(b.id);
  const cut = await rig.control.evaluate(async ({ dir, file, rows }) => {
    const root = await navigator.storage.getDirectory();
    const handle = await (await (await root.getDirectoryHandle('recordings-v1')).getDirectoryHandle(dir)).getFileHandle(file);
    // cut inside the last chunk's bytes
    const last = rows.map((r) => r.f).sort((x, y) => y[1] - x[1])[0];
    const w = await handle.createWritable({ keepExistingData: true });
    await w.truncate(last[1] + Math.floor(last[2] / 2));
    await w.close();
    return (await handle.getFile()).size;
  }, { dir: dirB, file: (await rig.catalog(b.id)).file, rows: whole.rows.chunks2 });
  // A page that has read a megabyte of the file keeps it and goes on showing it; the damage is met by a page that
  // reads the file from disk, so this one starts anew.
  await rig.control.reload();
  const broken = await rig.data(b.id);
  assert.ok(broken.error, 'reading past the cut fails');
  const checked = await rig.send({ cmd: 'safe.check', id: b.id });
  assert.equal(checked.damaged, true, JSON.stringify(checked));
  const damaged = await rig.data(b.id);
  assert.equal(damaged.error, null, 'what is left plays');
  assert.ok(damaged.session.damaged && damaged.session.damaged.chunks >= 1 && !damaged.session.damaged.all, JSON.stringify(damaged.session.damaged));
  assert.ok(damaged.rows.chunks2.length < whole.rows.chunks2.length);
  assert.equal(damaged.sessions, whole.sessions, 'the damaged recording is still listed');
  const report2 = await rig.local('abxSafeReport');
  assert.ok(report2.damaged.some((x) => x.id === b.id));
  console.log('damage: file cut to ' + cut + ' B, ' + checked.lost + ' chunk rows lost, ' + damaged.events + ' of ' + whole.events + ' events still play');

  // 6. the file gone altogether: still listed, marked damaged with nothing to play
  await waitFor(async () => { const e = await rig.catalog(b.id); return e?.file && e.rev && !/\/$/.test(e.rev) ? e : null; }, 'the damaged recording to be sealed again', 30000);
  await rig.control.evaluate(async (dir) => {
    const root = await navigator.storage.getDirectory();
    await (await root.getDirectoryHandle('recordings-v1')).removeEntry(dir, { recursive: true });
  }, dirB);
  const gone = await rig.send({ cmd: 'safe.check', id: b.id });
  assert.equal(gone.damaged, true);
  const empty = await rig.data(b.id);
  assert.equal(empty.session.damaged.all, true);
  assert.equal(empty.error, null);
  assert.equal(empty.sessions, whole.sessions, 'a recording with nothing left is shown as damaged, not dropped');
  // 7. one bit changes inside the file and its size stays the same: the read is refused before any decoder sees
  // the bytes, and the check costs that one row, not everything stored after it
  const c = await rig.finished('/c', 'gamma marker', { then: ['/c2', '/c3'] });
  await rig.restart();
  await waitFor(async () => (await rig.catalog(c.id))?.moved, 'the third recording to move', 30000);
  const wholeC = await rig.data(c.id);
  const dirC = await rig.dirOf(c.id);
  const byOffset = wholeC.rows.chunks2.map((r) => r.f).sort((x, y) => x[1] - y[1]);
  assert.ok(byOffset.length >= 3 && byOffset.every((f) => f.length === 5), 'rows carry the checksum of their bytes: ' + JSON.stringify(byOffset[0]));
  const target = byOffset[Math.floor(byOffset.length / 2)];
  const sizeC = (await rig.files())[dirC][target[0]];
  await rig.control.evaluate(async ({ dir, file, at }) => {
    const root = await navigator.storage.getDirectory();
    const handle = await (await (await root.getDirectoryHandle('recordings-v1')).getDirectoryHandle(dir)).getFileHandle(file);
    const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
    bytes[at] ^= 0x04;
    const w = await handle.createWritable();
    await w.write(bytes);
    await w.close();
  }, { dir: dirC, file: target[0], at: target[1] + Math.floor(target[2] / 2) });
  assert.equal((await rig.files())[dirC][target[0]], sizeC, 'the file is as long as before');
  // read from disk by a page that has not read this file before (see 5)
  await rig.control.reload();
  const flipped = await rig.data(c.id);
  assert.match(String(flipped.error), /could not be read from disk/, 'changed bytes are refused, not handed to the decoder');
  const checkedC = await rig.send({ cmd: 'safe.check', id: c.id });
  assert.equal(checkedC.damaged, true, JSON.stringify(checkedC));
  assert.equal(checkedC.lost, 1, 'only the row whose bytes changed is lost: ' + JSON.stringify(checkedC));
  const afterFlip = await rig.data(c.id);
  assert.equal(afterFlip.error, null);
  assert.equal(afterFlip.rows.chunks2.length, wholeC.rows.chunks2.length - 1);
  assert.equal(afterFlip.session.damaged.chunks, 1);
  assert.ok(afterFlip.events > 0 && afterFlip.events < wholeC.events);
  console.log('bit flip: 1 of ' + wholeC.rows.chunks2.length + ' chunk rows lost, ' + afterFlip.events + ' of ' + wholeC.events + ' events still play');
  await waitFor(async () => { const e = await rig.catalog(c.id); return e?.file && e.file !== target[0] && e.rev && !/\/$/.test(e.rev) ? e : null; }, 'the damaged recording to be sealed again', 30000);

  // 8. a v0.1 recording (events in the row itself, store 'chunks') is sealed like any other
  const old = await rig.control.evaluate(async () => {
    const { openDB, txDone } = await import('/db.js');
    const db = await openDB();
    const id = 'old-' + crypto.randomUUID();
    const t = Date.now() - 3600000;
    const tx = db.transaction(['sessions', 'chunks', 'tabs', 'steps'], 'readwrite');
    tx.objectStore('sessions').put({ id, name: 'From version 0.1', startedAt: t, endedAt: t + 6000, chunkCount: 2, stepCount: 1, tabCount: 1 });
    tx.objectStore('tabs').put({ sessionId: id, tabId: 7, title: 'Old page', url: 'https://old.example/', status: 'closed' });
    tx.objectStore('steps').add({ sessionId: id, tabId: 7, ts: t + 100, kind: 'click', label: 'Click "Go"' });
    tx.objectStore('chunks').add({ sessionId: id, tabId: 7, pageId: 'old-page', t0: t, t1: t + 3000, events: [{ type: 4, timestamp: t, data: { href: 'https://old.example/', width: 800, height: 600 } }, { type: 3, timestamp: t + 50, data: { source: 1, note: 'legacy marker one' } }] });
    tx.objectStore('chunks').add({ sessionId: id, tabId: 7, pageId: 'old-page', t0: t + 3000, t1: t + 6000, events: [{ type: 3, timestamp: t + 3100, data: { source: 1, note: 'legacy marker two' } }] });
    await txDone(tx);
    db.close();
    return id;
  });
  await rig.control.evaluate(() => chrome.alarms.create('abx-cleanup', { when: Date.now() + 10 }));
  await waitFor(async () => (await rig.catalog(old))?.file, 'the v0.1 recording to be sealed', 30000);
  const oldBefore = await rig.data(old);
  assert.equal(oldBefore.events, 3);

  // 9. a sealed file cut short and the store lost with it: what still reads back is restored, marked damaged
  const dd = await rig.finished('/d', 'delta marker', { then: ['/d2', '/d3'] });
  await rig.restart();
  await waitFor(async () => (await rig.catalog(dd.id))?.moved, 'the fourth recording to move', 30000);
  const wholeD = await rig.data(dd.id);
  const dirD = await rig.dirOf(dd.id);
  const fileD = (await rig.catalog(dd.id)).file;
  const cutD = await rig.control.evaluate(async ({ dir, file, rows }) => {
    const root = await navigator.storage.getDirectory();
    const handle = await (await (await root.getDirectoryHandle('recordings-v1')).getDirectoryHandle(dir)).getFileHandle(file);
    const last = rows.map((r) => r.f).sort((x, y) => y[1] - x[1])[0];
    const w = await handle.createWritable({ keepExistingData: true });
    await w.truncate(last[1] + Math.floor(last[2] / 2));
    await w.close();
    return (await handle.getFile()).size;
  }, { dir: dirD, file: fileD, rows: wholeD.rows.chunks2 });
  await sleep(300);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  const report3 = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 20000);
  const backD = report3.recovered.find((r) => r.id === dd.id);
  assert.ok(backD, 'the cut recording is restored, not reported lost: ' + JSON.stringify(report3));
  assert.equal(backD.damaged, true);
  assert.equal(report3.lost.some((l) => l.startedAt === wholeD.session.startedAt), false);
  const partD = await rig.data(dd.id);
  assert.equal(partD.error, null, 'what is left plays');
  assert.ok(partD.events > 0 && partD.events < wholeD.events, partD.events + ' of ' + wholeD.events);
  assert.equal(partD.rows.chunks2.length, wholeD.rows.chunks2.length - 1);
  assert.ok(partD.session.damaged && partD.session.damaged.chunks === 1 && !partD.session.damaged.all, JSON.stringify(partD.session.damaged));
  assert.equal(partD.session.name, wholeD.session.name);
  assert.equal(partD.rows.steps.length, wholeD.rows.steps.length, 'steps come before the page data in the file and are all back');
  const entryD = await waitFor(async () => { const e = await rig.catalog(dd.id); return e?.file && e.file !== fileD && e.rev ? e : null; }, 'a whole file to be written from what is left', 30000);
  assert.deepEqual(Object.keys((await rig.files())[dirD]).filter((f) => f.startsWith('s-')), [entryD.file]);
  const resealedD = await rig.data(dd.id);
  assert.equal(resealedD.error, null);
  assert.equal(resealedD.events, partD.events);
  console.log('cut file and lost store: file cut to ' + cutD + ' B, ' + partD.events + ' of ' + wholeD.events + ' events restored, sealed again as ' + entryD.file);
  // the v0.1 recording came back with its events
  assert.ok(report3.recovered.some((r) => r.id === old), 'the v0.1 recording is restored');
  const oldBack = await rig.data(old);
  assert.equal(oldBack.error, null);
  assert.equal(oldBack.events, 3, 'its events are back');
  assert.ok(oldBack.text.includes('legacy marker one') && oldBack.text.includes('legacy marker two'));
  assert.ok(!oldBack.session.indexedReplay, 'it stays a v0.1 recording');
  assert.equal(oldBack.session.name, 'From version 0.1');
  console.log('v0.1 recording: ' + oldBack.events + ' events restored from its file');
  // the recording damaged in step 7 is restored as it was left
  const cBack = await rig.data(c.id);
  assert.equal(cBack.error, null);
  assert.equal(cBack.events, afterFlip.events);

  // 10. a finished recording still in its journal, a range trim half made (its row already says so) and the store
  // lost: the journal's rows were never trimmed, so the restore makes the whole trim again
  const j = await rig.record('/j');
  await j.page.click('#go');
  await sleep(2000);
  for (const next of ['/j2', '/j3']) { await j.page.goto(rig.base + next); await j.page.click('#go'); await sleep(2000); }
  await rig.send({ cmd: 'stop' });
  await j.page.close();
  await waitFor(async () => (await rig.data(j.id)).session?.endedAt, 'the recording to end');
  const wholeJ = await rig.data(j.id);
  assert.ok(wholeJ.text.includes('/j3'));
  assert.equal((await rig.catalog(j.id))?.file || null, null, 'not sealed yet: its copy is the journal');
  const rangeJ = { from: wholeJ.session.startedAt, to: wholeJ.rows.replayPages.sort((x, y) => x.t0 - y.t0)[0].t1 };
  // what trimSession leaves in the row before the screen half and the summary are done
  await rig.control.evaluate(async ({ id, range }) => {
    const { openDB, get, txDone } = await import('/db.js');
    const db = await openDB();
    const tx = db.transaction('sessions', 'readwrite');
    const s = await new Promise((res, rej) => { const q = tx.objectStore('sessions').get(id); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    tx.objectStore('sessions').put({ ...s, trim: range, pendingScreenTrim: range });
    await txDone(tx);
    db.close();
    await chrome.runtime.sendMessage({ cmd: 'safe.touch', id });
  }, { id: j.id, range: rangeJ });
  await waitFor(async () => (await rig.rawText(j.id)).includes('"pendingScreenTrim":{'), 'the journal to take the half-trimmed row', 10000);
  await rig.control.evaluate(async ({ id, range }) => {
    const { abxSafeCatalog: cat } = await chrome.storage.local.get('abxSafeCatalog');
    cat[id] = { ...cat[id], pending: { trims: [{ dropIdleTabs: false, range }] } };
    await chrome.storage.local.set({ abxSafeCatalog: cat });
  }, { id: j.id, range: rangeJ });
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  await waitFor(async () => (await rig.local('abxSafeReport'))?.recovered?.some((r) => r.id === j.id), 'the recovery report', 20000);
  const backJ = await waitFor(async () => { const x = await rig.data(j.id); return x.session?.trim && !x.session.pendingScreenTrim ? x : null; }, 'the trim to be made again', 20000);
  assert.equal(backJ.error, null);
  assert.deepEqual(backJ.session.trim, rangeJ);
  assert.equal(backJ.text.includes('/j3'), false, 'the trimmed pages are not back');
  assert.ok(backJ.events > 0 && backJ.events < wholeJ.events, backJ.events + ' of ' + wholeJ.events);
  console.log('half-made trim in the journal: ' + backJ.events + ' of ' + wholeJ.events + ' events after the restore, trimmed pages not back');
  console.log('crash-safe-store: ok');
} finally {
  await rig.close();
}
