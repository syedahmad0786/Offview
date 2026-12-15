// Crash-safe recordings, screen video: the frames the capture window writes while the pages are still reach the
// second store, a GOP is copied again as it grows, damaged frames are found and removed by the check, and a trim
// that the lost store had made is made again whole (page data and screen video). Needs a display (Xvfb).
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig({ screen: true });
// lanes and GOP rows of a recording; bytes read back through the store's own reader
const screenRows = (id) => rig.control.evaluate(async (sid) => {
  const { openScreenDB, getGop } = await import('/screen/store.js');
  const db = await openScreenDB();
  try {
    const all = (store) => new Promise((resolve, reject) => { const r = db.transaction(store).objectStore(store).index('session').getAll(sid); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const lanes = (await all('lanes')).map(({ act, decoderConfig, ...l }) => l);
    const gops = [];
    for (const g of (await all('gops')).sort((a, b) => a.t0 - b.t0)) {
      let read = null, error = null;
      try { read = (await getGop(db, sid, g.laneId, g.t0)).data.byteLength; } catch (e) { error = e.name; }
      gops.push({ laneId: g.laneId, t0: g.t0, t1: g.t1, n: g.n, bytes: g.bytes, open: !!g.open, inDb: g.data ? g.data.byteLength : 0, f: g.f || null, read, error });
    }
    return { lanes, gops, frames: gops.reduce((a, g) => a + g.n, 0) };
  } finally { db.close(); }
}, id);
const session = async (id) => (await rig.data(id)).session;

try {
  // 1. a live recording whose pages are still while the screen is captured
  const rec = await rig.record('/still');
  const opening = rig.browser.waitForEvent('page', { predicate: (page) => page.url().includes('capture.html') });
  await rig.send({ cmd: 'screen.open', add: false });
  const cap = await opening;
  await cap.locator('#add-screen:enabled').waitFor();
  const laneId = await cap.evaluate(async () => { await window.__abxCapture.addSource('monitor'); return [...window.__abxCapture.sources.keys()].at(-1); });
  await cap.waitForFunction((id) => window.__abxCapture.sources.get(id)?.state === 'live', laneId, { timeout: 15000 });
  // Something on the screen keeps changing, so frames keep coming: a tab that is not part of the recording, in
  // front of the others (the recorded page behind it stays still).
  const moving = await rig.browser.newPage();
  await moving.goto(rig.base + '/moving');
  await moving.bringToFront();
  await moving.evaluate(() => {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:0;bottom:0;width:240px;height:160px;z-index:99999';
    document.body.append(box);
    let n = 0;
    setInterval(() => { box.style.background = 'hsl(' + ((n += 37) % 360) + ' 80% 50%)'; }, 120);
  });
  const pageRows = (await rig.data(rec.id)).rows.chunks2.length;
  // long enough for one GOP to be finished and the next to be saved several times while it grows
  await waitFor(async () => { const s = await screenRows(rec.id); return s.gops.length >= 3 && s; }, 'three GOPs of screen video', 60000);
  const before = await screenRows(rec.id);
  const beforeAt = Date.now();
  assert.equal((await rig.data(rec.id)).rows.chunks2.length, pageRows, 'the page stayed still: no page data arrived meanwhile');
  await sleep(6500);
  await rig.hardKill();
  const killedAt = Date.now();
  await rig.dropIndexedDB();
  await rig.boot();
  const report = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 30000);
  assert.deepEqual(report.recovered.map((r) => [r.id, r.interrupted]), [[rec.id, true]]);
  const back = await screenRows(rec.id);
  const lane = back.lanes.find((l) => l.laneId === laneId);
  assert.ok(lane, 'the lane is back');
  assert.equal(lane.state, 'ended');
  assert.equal(lane.endReason, 'interrupted');
  assert.ok(back.frames >= before.frames, 'every frame saved ' + ((killedAt - beforeAt) / 1000).toFixed(1) + ' s before the kill is back: ' + back.frames + ' of ' + before.frames);
  for (const g of before.gops.slice(0, -1)) {
    const now = back.gops.find((x) => x.t0 === g.t0);
    assert.ok(now && now.n >= g.n && now.bytes >= g.bytes, 'a GOP is restored as it was last saved, not as it was first copied: ' + JSON.stringify([g, now]));
  }
  assert.ok(back.gops.every((g) => g.f?.length === 5 && !g.inDb && g.read === g.bytes && !g.open), JSON.stringify(back.gops));
  assert.equal(lane.frames, back.frames);
  assert.equal(lane.gops, back.gops.length);
  assert.equal(lane.bytes, back.gops.reduce((a, g) => a + g.bytes, 0));
  const lastFrame = Math.max(...back.gops.map((g) => g.t1));
  const restored = await session(rec.id);
  assert.equal(restored.stopReason, 'interrupted');
  assert.ok(restored.endedAt >= lastFrame, 'the recording ends at its last kept frame, not at its last page event');
  assert.ok(killedAt - lastFrame < 9000, 'screen video kept until ' + (killedAt - lastFrame) + ' ms before the kill');
  console.log('live screen capture: ' + back.frames + ' frames in ' + back.gops.length + ' GOPs restored (' + before.frames + ' were saved ' + ((killedAt - beforeAt) / 1000).toFixed(1) + ' s before the kill); kept until ' + (killedAt - lastFrame) + ' ms before the kill');
  await rig.send({ cmd: 'safe.dismiss' });

  // 2. sealed again from its journal: page data and frames in one file, the rows pointing into it
  const entry = await waitFor(async () => { const e = await rig.catalog(rec.id); return e?.file && e.moved ? e : null; }, 'the restored recording to be sealed', 60000);
  const sealed = await screenRows(rec.id);
  assert.ok(sealed.gops.every((g) => g.f?.[0] === entry.file && g.read === g.bytes), JSON.stringify(sealed.gops));
  const dir = await rig.dirOf(rec.id);
  assert.deepEqual(Object.keys((await rig.files())[dir]).filter((f) => f !== 'm.abx'), [entry.file], 'the journal is gone');

  // 3. one bit changes inside a GOP: the frames are refused, the check removes that GOP and says so
  const target = sealed.gops[1];
  await rig.control.evaluate(async ({ dir, file, at }) => {
    const root = await navigator.storage.getDirectory();
    const handle = await (await (await root.getDirectoryHandle('recordings-v1')).getDirectoryHandle(dir)).getFileHandle(file);
    const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
    bytes[at] ^= 0x20;
    const w = await handle.createWritable();
    await w.write(bytes);
    await w.close();
  }, { dir, file: entry.file, at: target.f[1] + Math.floor(target.f[2] / 2) });
  await rig.control.reload();
  const flipped = await screenRows(rec.id);
  assert.equal(flipped.gops.find((g) => g.t0 === target.t0).error, 'NotReadableError', 'changed frames are refused');
  const pagesBefore = await rig.data(rec.id);
  const checked = await rig.send({ cmd: 'safe.check', id: rec.id });
  assert.deepEqual([checked.damaged, checked.lost, checked.gops], [true, 0, 1], JSON.stringify(checked));
  const after = await screenRows(rec.id);
  assert.equal(after.gops.length, sealed.gops.length - 1);
  assert.equal(after.gops.some((g) => g.t0 === target.t0), false, 'the unreadable GOP is gone');
  assert.ok(after.gops.every((g) => g.read === g.bytes));
  const laneAfter = after.lanes.find((l) => l.laneId === laneId);
  assert.deepEqual([laneAfter.gops, laneAfter.frames, laneAfter.bytes], [after.gops.length, after.frames, after.gops.reduce((a, g) => a + g.bytes, 0)], 'the lane totals follow what is left');
  const marked = await rig.data(rec.id);
  assert.deepEqual([marked.session.damaged.gops, marked.session.damaged.chunks, marked.session.damaged.all], [1, 0, false], JSON.stringify(marked.session.damaged));
  assert.equal(marked.session.screenBytes, laneAfter.bytes);
  assert.equal(marked.events, pagesBefore.events, 'the page data is untouched');
  assert.ok((await rig.local('abxSafeReport')).damaged.some((x) => x.id === rec.id));
  console.log('damaged GOP: 1 of ' + sealed.gops.length + ' removed (' + target.n + ' frames), ' + after.frames + ' frames still play');
  const entry2 = await waitFor(async () => { const e = await rig.catalog(rec.id); return e?.file && e.file !== entry.file && e.rev && !/\/$/.test(e.rev) ? e : null; }, 'the damaged recording to be sealed again', 60000);

  // 4. a range trim was made and the store was lost before the trimmed recording was sealed again: the restore
  // makes the trim again, screen video included, and leaves nothing pending
  const full = await screenRows(rec.id);
  const s0 = await session(rec.id);
  const range = { from: s0.startedAt, to: full.gops[1].t0 - 1 };
  assert.ok(full.gops.some((g) => g.t0 > range.to), 'there is screen video after the kept range');
  await rig.control.evaluate(async ({ id, range }) => {
    const { abxSafeCatalog: cat } = await chrome.storage.local.get('abxSafeCatalog');
    cat[id] = { ...cat[id], pending: { trims: [{ dropIdleTabs: false, range }] } };
    await chrome.storage.local.set({ abxSafeCatalog: cat });
  }, { id: rec.id, range });
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  const report2 = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 30000);
  assert.ok(report2.recovered.some((r) => r.id === rec.id));
  const trimmed = await waitFor(async () => { const s = await session(rec.id); return s?.trim && !s.pendingScreenTrim ? s : null; }, 'the trim to be made again', 30000);
  assert.deepEqual(trimmed.trim, range);
  const cut = await screenRows(rec.id);
  assert.ok(cut.gops.length >= 1 && cut.gops.length < full.gops.length, cut.gops.length + ' of ' + full.gops.length + ' GOPs');
  assert.ok(cut.gops.every((g) => g.t0 <= range.to), 'no screen video after the kept range came back: ' + JSON.stringify(cut.gops.map((g) => g.t0 - range.to)));
  const laneCut = cut.lanes.find((l) => l.laneId === laneId);
  assert.deepEqual([laneCut.gops, laneCut.frames], [cut.gops.length, cut.frames]);
  assert.equal(trimmed.screenBytes, laneCut.bytes);
  const entry3 = await waitFor(async () => { const e = await rig.catalog(rec.id); return e?.file && e.file !== entry2.file && !e.pending && e.rev ? e : null; }, 'the trimmed recording to be sealed again', 60000);
  const final = await screenRows(rec.id);
  assert.ok(final.gops.every((g) => g.f?.[0] === entry3.file && g.read === g.bytes));
  assert.equal(final.gops.length, cut.gops.length);
  assert.equal((await rig.data(rec.id)).error, null);
  console.log('trim made again after the loss: ' + cut.gops.length + ' of ' + full.gops.length + ' GOPs kept, nothing pending, sealed as ' + entry3.file);
  console.log('crash-safe-screen: ok');
} finally {
  await rig.close();
}
