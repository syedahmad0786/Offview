// Crash-safe recordings: keeps a second, independent copy of every recording in the Origin Private File System
// (safe/files.js) so that losing the IndexedDB store, which Chromium deletes whole when it fails to open after an
// unclean shutdown, costs at most the last moments of a live recording.
//
//   live      the bytes of every batch are written to a journal segment by place() before its rows are committed,
//             and the rows point at them (f: [file, offset, length, seed, crc]): the bytes of a recording are
//             never in IndexedDB. The session row, the tab rows and the recent steps follow at most every FLUSH_MS
//   finished  once final and packed, the recording is sealed into one file and its journal removed; after the
//             file has been read back whole and has survived a browser start, the IndexedDB rows give up their
//             bytes and point into the file (f: [file, offset, length, seed, crc], checked on every read), so the bytes are stored once
//   start     a store id kept both in chrome.storage.local and in IndexedDB tells a recreated store apart; every
//             recording found here and missing there is restored, a live one as a finished recording that ends
//             at the last journalled moment, and a report says what came back and what did not
//
// Only the service worker runs this. Pages read sealed bytes through db.js (readSafeBytes).
import { openNote } from '../core/password-cleaning.js';
import { get, getAll, getAllBySession, txDone, recount, trimSession, storeIcons, CHUNK_GRACE_MS } from '../db.js';
import { MAGIC, encodeRecord, recordSize, placeOf, scan, crc32, portableRow, chunkHeader, blobHeader, dropChat, pagesOf, interruptedSession } from '../core/safe-format.js';
import { openScreenDB } from '../screen/store.js';
import { withoutAuthority } from '../core/authority.js';
import { countSteps } from '../core/session.js';
import {
  available, recordingDir, recordingDirs, listRecording, writeRecords, appendRecords, openFile, removeFile, removeRecording, readSafeBytes,
  segmentName, dataName, sealedName, newGen, safeName, safeUsage,
} from './files.js';

export const FLUSH_MS = 2000;
export const MERGE_AT = 64;
// A data segment is written again whole each time it grows (the file system here has no other safe way to add to
// a file), so it stays small; and it is closed for good after a short time, so what an unclean stop of the whole
// computer could take with the last file written is seconds of recording.
export const DATA_MAX = 256 * 1024;
export const DATA_AGE_MS = 20000;
// sw.js rewrites the url and title of rows up to 6 s old when typed text turns up in them (revisitMetadata): rows
// that young are journalled again on every flush, and coarsened if the journal ends before they settle.
export const SETTLE_MS = 6000 + FLUSH_MS + 2000;
export const STORE_KEY = 'abxSafeStore';
export const CATALOG_KEY = 'abxSafeCatalog';
export const REPORT_KEY = 'abxSafeReport';
const MARK_DB = 'abxSafe';

const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
// screen and app lanes live in their own database (screen/store.js): lanes rows and GOP rows with the frames
let screenP = null;
const screen = () => (screenP ||= openScreenDB().then((d) => { d.addEventListener('close', () => { screenP = null; }); return d; }, (e) => { screenP = null; throw e; }));
const lanesOf = async (id) => done((await screen()).transaction('lanes').objectStore('lanes').index('session').getAll(id));
const gopKeysOf = async (id) => done((await screen()).transaction('gops').objectStore('gops').index('session').getAllKeys(id));
const gopOf = async (key) => done((await screen()).transaction('gops').objectStore('gops').get(key));
const gopHeader = ({ data, f, ts, sizes, keys, ...rest }) => ({ ...rest, ts: Array.from(ts || []), sizes: Array.from(sizes || []), keys: Array.from(keys || []) });
const gopRow = (v) => ({ ...v, ts: Float64Array.from(v.ts || []), sizes: Uint32Array.from(v.sizes || []), keys: Uint8Array.from(v.keys || []) });
const gopBytes = (id, gop) => (gop.data ? gop.data : gop.f ? readSafeBytes(id, gop.f) : null);
// The encoder saves the GOP it is still writing every few seconds under the same key and once more when it is
// complete: a copy here is current while this still matches the row.
const gopSig = (g) => (g.open ? 'o' : 'f') + (g.n || 0) + ':' + (g.bytes || 0);
const gopKey = (g) => g.laneId + '\n' + g.t0;
const pointer = (name, { at, length, seed, crc }) => [name, at, length, seed, crc];
const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- the store id inside IndexedDB ----------
function markDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(MARK_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function markGet() {
  const d = await markDb();
  try { return (await done(d.transaction('kv').objectStore('kv').get('store'))) || null; } finally { d.close(); }
}
async function markSet(value) {
  const d = await markDb();
  try { const tx = d.transaction('kv', 'readwrite'); tx.objectStore('kv').put(value, 'store'); await txDone(tx); } finally { d.close(); }
}

// ---------- rows and their bytes ----------
async function rowBytes(d, id, row) {
  if (row.z) return row.z;
  if (row.p) return (await get(d, 'payloads', row.p))?.z || null;
  if (row.f) return readSafeBytes(id, row.f);
  return null;
}
function sessionKeys(d, store, id) {
  return done(d.transaction(store).objectStore(store).index('session').getAllKeys(IDBKeyRange.only(id)));
}
// The rows under keys (in the store's own order, as sessionKeys gives them), a hundred to one read: a long recording
// has tens of thousands of rows, and a read for each row was most of the time its packing took.
async function* rowsOf(d, store, keys, size = 100) {
  for (let i = 0; i < keys.length; i += size) {
    const last = keys[Math.min(i + size, keys.length) - 1];
    yield* await done(d.transaction(store).objectStore(store).getAll(IDBKeyRange.bound(keys[i], last)));
  }
}
// steps with their keys, newest first, down to writtenAt >= since
function stepsSince(d, id, since, tx = d.transaction('steps')) {
  return new Promise((resolve, reject) => {
    const out = [];
    const req = tx.objectStore('steps').index('session').openCursor(IDBKeyRange.only(id), 'prev');
    req.onsuccess = () => {
      const c = req.result;
      if (!c || (since > 0 && !((c.value.writtenAt ?? Infinity) >= since))) return resolve(out);
      out.push({ k: c.primaryKey, v: c.value });
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
}
const pointsAt = (row, name) => Array.isArray(row?.f) && row.f[0] === name;
const ready = (s) => !!s && !!s.endedAt && !s.discardedAt && !s.pendingScreenTrim && (!s.indexedReplay || !!s.sourceRevision) &&
  (!!s.compactedAt || !s.indexedReplay || Date.now() - s.endedAt > 10 * 60000);
// What a sealed file holds is the recording's rows and bytes: it is written again when those change (packing, a
// trim, damage), not when the recording is renamed or kept (the small file beside it takes those).
// (chatRev: the conversation changed after Stop or a live message was removed; absent on every other recording, so
// their revision is what it always was)
const revOf = (s) => [s.chunkLayoutRevision || '', s.trim ? s.trim.from + '-' + s.trim.to : '', s.chunkCount || 0, s.stepCount || 0, s.tabCount || 0, s.screenBytes || 0, s.damaged?.at || ''].join('/') + (s.chatRev ? '/c' + s.chatRev : '');
const line = (s, more = {}) => ({ name: s.name || '', startedAt: s.startedAt || 0, endedAt: s.endedAt || null, keep: !!s.keep, ...more });
const sigOf = (row) => crc32(enc.encode(JSON.stringify(row))) + ':' + JSON.stringify(row).length;
const META_FILE = 'm.abx';

// mirror (optional) keeps a further copy outside the browser, see safe/backup.js. Its calls are never awaited here:
//   sealed(id, dirName, fileName)   a recording was sealed into fileName (older sealed files of it are gone)
//   meta(id, dirName)               its m.abx changed
//   sync(entries)                   after a reconcile: [{ id, dirName, file }] for every sealed recording
// and two that are awaited, because what they write down must be on disk before the recording changes here:
//   removed(dirName)                the recording is about to be deleted (resolves once that is noted)
//   trimming(dirName, trim)         it is about to be trimmed
// exclusive(fn) runs fn in the worker's storage queue (trim, delete, packing): a seal or a damage check never runs
// in the middle of one. trim(id, { dropIdleTabs, range }) is the worker's whole trim (rows, screen video, summary).
// removing(id) is awaited before a recording's rows and files go (the library notes that it once took the id in).
export function createSafe({ db, storage = chrome.storage.local, bootId, liveIds, coarsen = (row) => row, log = () => {}, single = true, mirror = null, exclusive = (fn) => fn(), trim = null, removing = null }) {
  const on = available();
  const journals = new Map();
  // recordings being deleted or deleted in this worker's life: nothing is written for them any more
  const gone = new Set();
  let timer = null, chain = Promise.resolve(), catalog = null;
  const stats = { flushes: 0, flushMs: 0, flushBytes: 0, flushMaxMs: 0, places: 0, placeMs: 0, placeMaxMs: 0, placeBytes: 0, seals: 0, sealMs: 0, sealBytes: 0, moves: 0, moveMs: 0, movedBytes: 0 };
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const warn = (what) => (e) => log('safe.error', { what, error: e?.name || 'Error', message: String(e?.message || e).slice(0, 200) });
  const tell = (what, ...args) => { try { Promise.resolve(mirror?.[what]?.(...args)).catch(warn('mirror')); } catch (e) { warn('mirror')(e); } };

  // ---------- catalog: what should exist, kept where the recordings are not ----------
  async function loadCatalog() {
    if (!catalog) catalog = (await storage.get(CATALOG_KEY).catch(() => ({})))[CATALOG_KEY] || {};
    return catalog;
  }
  async function note(id, patch) {
    const cat = await loadCatalog();
    if (patch === null) { if (!(id in cat)) return; delete cat[id]; }
    else {
      const next = { ...(cat[id] || {}), ...patch };
      if (JSON.stringify(next) === JSON.stringify(cat[id])) return;
      cat[id] = next;
    }
    await storage.set({ [CATALOG_KEY]: cat }).catch(warn('catalog'));
  }

  // ---------- live journal ----------
  const entry = (id) => {
    let e = journals.get(id);
    if (!e) journals.set(id, e = { queue: [], seq: null, small: 0, session: '', tabs: new Map(), steps: new Map(), blobs: new Map(), lanes: new Map(), gops: new Map(), liveLanes: new Set(), since: 0, dirty: true,
      chatKeys: new Set(), resumed: null, pending: [], writing: null, paused: 0, placing: new Map(), data: { n: 1, name: '', size: 0, born: 0 } });
    return e;
  };
  const ensure = (d, id, e, dir) => (e.resumed ||= resume(d, id, e, dir).catch((err) => { e.resumed = null; throw err; }));
  // the recording's directory, made once per worker life, and what is already in it read once
  const home = (id, e) => (e.home ||= (async () => { const dir = await recordingDir(id, true); await ensure(await db(), id, e, dir); return dir; })().catch((err) => { e.home = null; throw err; }));
  function schedule(ms = FLUSH_MS) {
    if (!on || (timer && ms >= FLUSH_MS)) return;
    clearTimeout(timer);
    // while a copy is being written the timer starts no second one behind it: that copy looks again when it ends
    timer = setTimeout(() => { timer = null; if (!flushing) flush().catch(warn('flush')); }, ms);
  }
  // Data segments: where the bytes of a live recording's batches are. Everything waiting when a write starts goes
  // into that write, so batches that come while a file is being written share the next write and nothing waits on
  // a timer. A segment grows at its end until it holds DATA_MAX bytes or is DATA_AGE_MS old, then the next one
  // starts; the places of records already in it never change. Resolves with the place of each record's payload
  // (null for a record without one), and only once the file holding them is closed.
  function append(id, e, records) {
    return new Promise((resolve, reject) => { e.pending.push({ records, resolve, reject }); pump(id, e); });
  }
  function pump(id, e) {
    if (e.writing || e.paused || !e.pending.length) return;
    e.writing = (async () => {
      let batch = [];
      try {
        if (gone.has(id)) throw new DOMException('This recording was deleted.', 'NotFoundError');
        const dir = await home(id, e);
        batch = e.pending.splice(0);
        const records = batch.flatMap((b) => b.records);
        const size = records.reduce((a, parts) => a + recordSize(parts), 0);
        const seg = e.data, t0 = Date.now();
        if (!seg.name || (seg.size && seg.size + size > DATA_MAX) || t0 - seg.born > DATA_AGE_MS) Object.assign(seg, { name: dataName(seg.n++), size: 0, born: t0 });
        let at = seg.size || MAGIC.length;
        const places = batch.map((b) => b.records.map((parts) => { const f = placeOf(seg.name, parts, at); at += recordSize(parts); return f; }));
        await appendRecords(dir, seg.name, seg.size, records);
        seg.size = at;
        e.files = true;
        stats.places++; stats.placeMs += Date.now() - t0; stats.placeMaxMs = Math.max(stats.placeMaxMs, Date.now() - t0); stats.placeBytes += size;
        batch.forEach((b, i) => b.resolve(places[i]));
      } catch (err) {
        for (const b of batch.length ? batch : e.pending.splice(0)) b.reject(err);
      }
    })().finally(() => { e.writing = null; pump(id, e); });
  }

  // Before writeSharedChunk: the bytes of a batch are written to the data segment of every recording that will
  // take it, and each such member gets f (where its chunk's bytes are) and blobF (hash -> where, for the pictures
  // and stylesheets it may need), so its rows carry pointers and the bytes are never in IndexedDB. Rejects when
  // the bytes could not be written: a batch whose bytes are not on disk must not be committed or acknowledged.
  // A member that will not take the batch (blocked, ended past the grace time, sealed, deleted, or already holding
  // it) gets nothing written, and a batch sent again while its write is still under way waits for that write and
  // gets the same place instead of a second copy.
  async function place(c, members, blobs, graceMs = CHUNK_GRACE_MS) {
    if (!on || !c || !c.z) return;
    const d = await db();
    const key = c.pageId + '\n' + c.seq;
    const settled = await Promise.allSettled((members || []).map(async (m) => {
      if (!m || typeof m.sessionId !== 'string' || !m.sessionId || (m.blocked && m.blocked())) return;
      const e = entry(m.sessionId);
      let p = e.placing.get(key);
      if (!p) {
        p = { n: 0, ok: false, hashes: [], job: null };
        p.job = placeOne(d, m.sessionId, e, c, m, blobs, graceMs, p);
        e.placing.set(key, p);
      }
      const f = await p.job.catch((err) => { if (e.placing.get(key) === p) e.placing.delete(key); throw err; });
      if (!f) { if (e.placing.get(key) === p && !p.n) e.placing.delete(key); return; }
      // counted until chunk() hears what became of the batch
      p.n++;
      m.f = f;
      m.blobF = new Map();
      for (const b of blobs || []) { const at = b && await e.blobs.get(b.hash); if (Array.isArray(at)) m.blobF.set(b.hash, at); }
    }));
    const failed = settled.find((s) => s.status === 'rejected');
    if (failed) throw failed.reason;
  }
  async function placeOne(d, id, e, c, m, blobs, graceMs, p) {
    // the rules writeSharedChunk admits a member by, plus a discarded recording (Undo still possible)
    const tx = d.transaction(['sessions', 'chunks2']);
    const [s, has] = await Promise.all([done(tx.objectStore('sessions').get(id)), done(tx.objectStore('chunks2').getKey([id, c.pageId, c.seq]))]);
    if (!s || has !== undefined || s.discardedAt || s.sealedAt || s.sourceRevision || (s.endedAt && Date.now() - s.endedAt >= graceMs)) return null;
    await home(id, e);
    // a: when this recording was found to take the batch. A restore from the files alone trusts only such records.
    const a = Date.now();
    const row = { ...c, sessionId: id, ...(Number.isInteger(m.tabId) ? { tabId: m.tabId } : {}) };
    const records = [encodeRecord({ t: 'chunk', v: chunkHeader(row), a }, c.z)];
    const mine = [];
    for (const b of blobs || []) {
      if (!b || typeof b.hash !== 'string' || !b.z || e.blobs.has(b.hash)) continue;
      mine.push(b.hash);
      records.push(encodeRecord({ t: 'blob', v: { sessionId: id, hash: b.hash, raw: b.raw || 0 }, a }, b.z));
    }
    const written = append(id, e, records);
    // another batch that needs the same picture while this one is being written waits for it here
    mine.forEach((hash, i) => e.blobs.set(hash, written.then((places) => places[i + 1], () => null)));
    try {
      const places = await written;
      mine.forEach((hash, i) => e.blobs.set(hash, places[i + 1]));
      p.hashes = mine;
      return places[0];
    } catch (err) {
      for (const hash of mine) if (!Array.isArray(e.blobs.get(hash))) e.blobs.delete(hash);
      throw err;
    }
  }
  // After writeSharedChunk, whatever became of it: results is its Map of sessionId -> { accepted, inserted }, or
  // null when it failed. A member whose bytes were placed and whose batch was then not taken gets a cancel record
  // in its data segment at once, so those bytes can never be given back. Nothing is awaited.
  function chunk(c, members, blobs, results) {
    if (!on || !c) return;
    let soon = false, some = false;
    const key = c.pageId + '\n' + c.seq;
    for (const m of members || []) {
      if (!m || typeof m.sessionId !== 'string') continue;
      const res = results?.get(m.sessionId);
      if (!m.f && !res?.inserted) continue;
      const id = m.sessionId, e = entry(id);
      const p = m.f ? e.placing.get(key) : null;
      if (p) {
        p.ok ||= !!res?.accepted;
        if (--p.n <= 0) {
          e.placing.delete(key);
          if (!p.ok) {
            for (const hash of p.hashes) e.blobs.delete(hash);
            append(id, e, [encodeRecord({ t: 'void', k: [c.pageId, c.seq], h: p.hashes, w: Date.now() })]).catch(warn('cancel'));
          }
        }
      }
      if (!res?.inserted) continue;
      // the steps of the batch were committed with it: the next flush takes them, the first one at once
      some = true;
      e.dirty = true;
      if (!e.begun) { e.begun = true; soon = true; }
      // bytes that went into IndexedDB after all (a member place() did not write for): copied like before
      if (!m.f) {
        const row = { ...c, sessionId: id, ...(Number.isInteger(m.tabId) ? { tabId: m.tabId } : {}) };
        e.queue.push(encodeRecord({ t: 'chunk', v: chunkHeader(row) }, c.z));
      }
      for (const b of blobs || []) {
        if (!b || typeof b.hash !== 'string' || !b.z || e.blobs.has(b.hash)) continue;
        e.blobs.set(b.hash, true);
        e.queue.push(encodeRecord({ t: 'blob', v: { sessionId: id, hash: b.hash, raw: b.raw || 0 } }, b.z));
      }
    }
    if (some) schedule(soon ? 50 : FLUSH_MS);
  }
  // A pack made by compaction (db.js compactSession): its bytes go to a data segment and its row points at them.
  // Its record says no time at which the recording took it (a), so a restore from the files alone passes over it:
  // the batches it was made from are all still in the segments (they go only when the recording is sealed), and
  // those are what comes back.
  async function pack(row, z) {
    const id = row.sessionId;
    const [f] = await append(id, entry(id), [encodeRecord({ t: 'chunk', v: chunkHeader(row), pack: 1 }, z)]);
    return f;
  }
  // a session, tab or step row of a live recording changed
  function touch(id) {
    if (!on || !id) return;
    // a recording that has just started is written at once, so that it exists here from its first moment
    const fresh = !journals.has(id);
    const e = entry(id);
    e.dirty = true;
    // and its directory is made now, so its first batch does not wait for that
    if (fresh && !gone.has(id)) home(id, e).catch(() => {});
    schedule(fresh ? 50 : FLUSH_MS);
  }
  let flushing = false;
  const flush = (only = null) => serial(async () => {
    if (!on) return;
    flushing = true;
    try {
      for (const [id, e] of [...journals]) {
        if (only && id !== only) continue;
        if (!e.queue.length && !e.dirty) continue;
        e.dirty = false;
        await flushOne(id, e).catch(err => { e.dirty = true; warn('journal')(err); });
      }
    } finally { flushing = false; }
    if ([...journals.values()].some((e) => e.queue.length || e.dirty)) schedule();
  });

  // What the journal already holds and what number its next segment gets: read once per worker life, then the
  // rows IndexedDB holds and the journal does not (a worker killed with batches still queued) are queued again.
  // A data segment found here is never added to (what an unclean stop left at its end is not known): the next
  // write starts a new one.
  async function resume(d, id, e, dir) {
    const { segments, data, stray } = await listRecording(dir);
    // what a write left behind that the last worker never finished
    for (const s of stray) await removeFile(dir, s.name).catch(() => {});
    e.seq = segments.reduce((a, s) => Math.max(a, s.last), 0) + 1;
    e.small = segments.filter((s) => s.first === s.last).length;
    e.data = { n: data.reduce((a, s) => Math.max(a, s.n), 0) + 1, name: '', size: 0, born: 0 };
    e.files = data.length > 0;
    if (!segments.length && !data.length) return;
    const have = new Set();
    for (const s of [...segments, ...data]) {
      const file = await openFile(dir, s.name);
      if (!file) continue;
      await scan(file.read, file.size, ({ header: { t, v, k, h }, ...where }) => {
        if (t === 'chunk') have.add(v.pageId + '\n' + v.seq);
        else if (t === 'blob') { if (!e.blobs.has(v.hash)) e.blobs.set(v.hash, 'n' in s && where.length ? pointer(s.name, where) : true); }
        else if (t === 'void') { have.delete(k[0] + '\n' + k[1]); for (const hash of h || []) e.blobs.delete(hash); }
        else if (t === 'step' && v?.kind === 'chat') e.chatKeys.add(k);
        else if (t === 'dropChat' && Array.isArray(k)) for (const key of k) e.chatKeys.delete(key);
        else if (t === 'gop') e.gops.set(gopKey(v), gopSig(v));
      }, { payloads: false });
    }
    // rows that hold their bytes in IndexedDB and have no copy here yet (rows that point at a file need none)
    for (const key of await sessionKeys(d, 'chunks2', id)) {
      if (have.has(key[1] + '\n' + key[2])) continue;
      const row = await get(d, 'chunks2', key);
      if (!row || row.f) continue;
      e.queue.push(encodeRecord({ t: 'chunk', v: chunkHeader(row) }, await rowBytes(d, id, row)));
    }
    for (const key of await sessionKeys(d, 'blobs', id)) {
      if (e.blobs.has(key[1])) continue;
      const row = await get(d, 'blobs', key);
      if (!row) continue;
      e.blobs.set(key[1], true);
      if (!row.f) e.queue.push(encodeRecord({ t: 'blob', v: blobHeader(row) }, await rowBytes(d, id, row)));
    }
  }

  async function flushOne(id, e) {
    const d = await db();
    const started = Date.now();
    const session = await get(d, 'sessions', id);
    if (!session || session.discardedAt) {
      // deleted, or discarded with Undo: no second copy may outlive it (an Undo seals it again)
      if (session) { e.queue.length = 0; e.dirty = false; await drop(id); }
      else { journals.delete(id); await removeRecording(id); await note(id, null); }
      return;
    }
    const sealed = (await loadCatalog())[id];
    if (sealed?.file && !e.queue.length) {
      journals.delete(id);
      await writeMeta(id, session, sealed);
      return;
    }
    const dir = await recordingDir(id, true);
    await ensure(d, id, e, dir);
    const records = [];
    const row = portableRow(session);
    const sj = JSON.stringify(row);
    if (sj !== e.session) { records.push(encodeRecord({ t: 'session', v: row, w: started })); e.session = sj; }
    for (const tab of await getAllBySession(d, 'tabs', id)) {
      // lastSeen moves with every heartbeat: a tab row is written again only when something else in it changed
      const { lastSeen, ...rest } = tab;
      const tj = JSON.stringify(rest);
      if (e.tabs.get(tab.tabId) === tj) continue;
      e.tabs.set(tab.tabId, tj);
      records.push(encodeRecord({ t: 'tab', v: withoutAuthority(tab), w: started }));
    }
    const tx = d.transaction(['sessions', 'steps']);
    const chatRev = e.chatKeys.size ? (await done(tx.objectStore('sessions').get(id)))?.chatRev : session.chatRev;
    const removed = [], added = [], seen = new Map();
    if (e.chatKeys.size && (!e.since || chatRev !== e.chatRev)) {
      const keys = new Set(await done(tx.objectStore('steps').index('session').getAllKeys(IDBKeyRange.only(id))));
      for (const key of e.chatKeys) if (!keys.has(key)) removed.push(key);
      if (removed.length) records.push(encodeRecord({ t: 'dropChat', k: removed }));
    }
    for (const { k, v } of (await stepsSince(d, id, e.since, tx)).reverse()) {
      const j = JSON.stringify(v);
      seen.set(k, j);
      if (e.steps.get(k) === j) continue;
      if (v.kind === 'chat') added.push(k);
      records.push(encodeRecord({ t: 'step', k, v: withoutAuthority(v), w: started }));
    }
    // screen lanes: the capture window writes them itself, so what is new is found by key
    const lanes = await lanesOf(id).catch(() => []);
    for (const lane of lanes) {
      const lj = JSON.stringify(lane);
      if (e.lanes.get(lane.laneId) === lj) continue;
      e.lanes.set(lane.laneId, lj);
      records.push(encodeRecord({ t: 'lane', v: lane, w: started }));
    }
    // A complete GOP is copied once. The one a lane is still writing is copied again whenever it has grown, and
    // once more after the lane ended (its last save may have come between two flushes).
    const gopKeys = [];
    const liveLanes = new Set(lanes.filter((lane) => lane.state === 'live').map((lane) => lane.laneId));
    if (lanes.length) {
      for (const key of await gopKeysOf(id)) {
        const had = e.gops.get(key[1] + '\n' + key[2]);
        if (had && (had[0] === 'f' || !(liveLanes.has(key[1]) || e.liveLanes.has(key[1])))) continue;
        const gop = await gopOf(key);
        if (!gop || gopSig(gop) === had) continue;
        gopKeys.push([gopKey(gop), gopSig(gop)]);
        records.push(encodeRecord({ t: 'gop', v: gopHeader(gop) }, await gopBytes(id, gop)));
      }
    }
    const queued = e.queue.splice(0);
    records.push(...queued);
    try {
      if (records.length) await writeRecords(dir, segmentName(e.seq), records);
      for (const key of removed) e.chatKeys.delete(key);
      for (const key of added) e.chatKeys.add(key);
      e.chatRev = chatRev;
      e.steps = seen;
      e.since = started - SETTLE_MS;
      for (const [k, sig] of gopKeys) e.gops.set(k, sig);
      e.liveLanes = liveLanes;
    } catch (err) {
      e.tabs.clear();
      e.lanes.clear();
      e.queue.unshift(...queued);
      e.session = '';
      throw err;
    }
    if (!records.length) return;
    e.seq++;
    // inFiles: its bytes are in its data segments and not in IndexedDB (the storage figures count them once)
    await note(id, line(session, { live: !session.endedAt, ...(e.files ? { inFiles: true } : {}) }));
    stats.flushes++; stats.flushMs += Date.now() - started; stats.flushMaxMs = Math.max(stats.flushMaxMs, Date.now() - started); stats.flushBytes += records.reduce((a, parts) => a + parts.reduce((x, y) => x + y.length, 0), 0);
    // (never while rows point into these segments: a recording restored from its journal and not yet sealed)
    if (++e.small >= MERGE_AT && !sealed?.moved) await merge(dir, e).catch(warn('merge'));
  }

  // A sealed recording's session row changed (a new name, Keep): the small file beside the sealed one holds the
  // row as it is now, and a restore prefers it.
  async function writeMeta(id, session, entryOf) {
    const row = portableRow(session);
    const sig = sigOf(row);
    if (entryOf.sig === sig || entryOf.rev !== revOf(session)) return;
    const dir = await recordingDir(id);
    if (!dir) return;
    await writeRecords(dir, META_FILE, [encodeRecord({ t: 'session', v: row }), encodeRecord({ t: 'end', n: 1, rev: revOf(session) })]);
    await note(id, line(session, { sig }));
    tell('meta', id, await safeName(id));
  }
  // Before a trim: if the store is lost before the trimmed recording is sealed again, the restore repeats the trim
  // instead of bringing the trimmed part back. The copy outside the browser notes it too, and first.
  async function intend(id, trim) {
    if (mirror?.trimming) await mirror.trimming(await safeName(id), trim);
    const was = (await loadCatalog())[id]?.pending?.trims || [];
    await note(id, { pending: { trims: [...was, trim] } });
  }
  // A discarded recording (Undo still possible) keeps no copy: the one outside the browser is noted as owed a
  // removal before the one here goes.
  // Files that the recording's own rows point into are all there is of it, so they stay until it is deleted.
  async function drop(id) {
    if (mirror?.removed && (await loadCatalog())[id]?.file) await mirror.removed(await safeName(id));
    if (!(await pointsToFiles(await db(), id))) { await removeRecording(id); journals.delete(id); }
    await note(id, null);
  }
  function pointsToFiles(d, id) {
    return new Promise((resolve, reject) => {
      const tx = d.transaction(['chunks2', 'blobs']);
      let left = 2, found = false;
      for (const store of ['chunks2', 'blobs']) {
        const req = tx.objectStore(store).index('session').openCursor(IDBKeyRange.only(id));
        req.onsuccess = () => {
          const c = req.result;
          if (found) return;
          if (c?.value.f) { found = true; return resolve(true); }
          if (c) c.continue(); else if (!--left) resolve(false);
        };
        req.onerror = () => reject(req.error);
      }
    });
  }

  // Many small segments become one, so a long recording stays a few hundred files at most. A GOP that was copied
  // again as it grew is kept once, as it was last.
  async function merge(dir, e) {
    const small = (await listRecording(dir)).segments.filter((s) => s.first === s.last);
    if (small.length < 2) return;
    const name = segmentName(small[0].first, small[small.length - 1].last);
    const last = new Map();
    for (const [i, s] of small.entries()) {
      const file = await openFile(dir, s.name);
      let n = 0;
      if (file) await scan(file.read, file.size, ({ header: { t, v } }) => { n++; if (t === 'gop') last.set(gopKey(v), i + ':' + n); });
    }
    await writeRecords(dir, name, (async function* () {
      for (const [i, s] of small.entries()) {
        const file = await openFile(dir, s.name);
        const records = [];
        let n = 0;
        if (file) await scan(file.read, file.size, ({ header, payload }) => { n++; if (header.t !== 'gop' || last.get(gopKey(header.v)) === i + ':' + n) records.push(encodeRecord(header, payload)); });
        yield* records;
      }
    })());
    for (const s of small) await removeFile(dir, s.name);
    e.small = 0;
  }

  // ---------- sealing a finished recording ----------
  // each(header, payload) may return false to leave a record out, or [header, payload] to write another in its
  // place; first and last() are headers written before the session row and before the end record.
  async function* sealRecords(d, id, session, count, { each = null, first = [], last = null } = {}) {
    const rec = async (header, payload) => {
      const kept = each ? await each(header, payload) : true;
      if (kept === false) return null;
      count.n++;
      return Array.isArray(kept) ? encodeRecord(kept[0], kept[1]) : encodeRecord(header, payload);
    };
    const out = async function* (header, payload) { const r = await rec(header, payload); if (r) yield r; };
    for (const header of first) { count.n++; yield encodeRecord(header); }
    yield* out({ t: 'session', v: portableRow(session) });
    for (const tab of await getAllBySession(d, 'tabs', id)) yield* out({ t: 'tab', v: withoutAuthority(tab) });
    for (const { k, v } of (await stepsSince(d, id, 0)).reverse()) yield* out({ t: 'step', k, v: withoutAuthority(v) });
    for (const page of await getAllBySession(d, 'replayPages', id)) yield* out({ t: 'page', v: page });
    for await (const row of rowsOf(d, 'chunks2', await sessionKeys(d, 'chunks2', id))) {
      yield* out({ t: 'chunk', v: chunkHeader(row) }, await rowBytes(d, id, row));
    }
    for await (const row of rowsOf(d, 'blobs', await sessionKeys(d, 'blobs', id))) {
      yield* out({ t: 'blob', v: blobHeader(row) }, await rowBytes(d, id, row));
    }
    for (const key of await sessionKeys(d, 'chunks', id)) {
      const row = await get(d, 'chunks', key);
      if (!row) continue;
      const { events, ...rest } = row;
      yield* out({ t: 'legacy', v: rest }, enc.encode(JSON.stringify(events || [])));
    }
    for (const lane of await lanesOf(id)) yield* out({ t: 'lane', v: lane });
    for (const key of await gopKeysOf(id)) {
      const gop = await gopOf(key);
      if (gop) yield* out({ t: 'gop', v: gopHeader(gop) }, await gopBytes(id, gop));
    }
    for (const header of last ? await last() : []) { count.n++; yield encodeRecord(header); }
    yield encodeRecord({ t: 'end', n: count.n, rev: revOf(session) });
  }
  // A finished recording as the records of one whole file, wherever its bytes are now (safe/handover.js).
  async function* records(id, count = { n: 0 }, options) {
    const d = await db();
    const session = await get(d, 'sessions', id);
    if (!session?.endedAt) throw new Error('The recording has not ended.');
    for (let e = journals.get(id); e?.writing; e = journals.get(id)) await e.writing;
    yield* sealRecords(d, id, session, count, options);
  }

  // Reads a sealed file back whole. Resolves with its payload places when every record checks out.
  async function verify(dir, name) {
    const file = await openFile(dir, name);
    if (!file) return null;
    const places = [];
    const summary = await scan(file.read, file.size, ({ header: { t, v }, ...where }) => {
      if (t === 'chunk') places.push({ store: 'chunks2', key: [v.sessionId, v.pageId, v.seq], length: where.length, f: pointer(name, where) });
      else if (t === 'blob') places.push({ store: 'blobs', key: [v.sessionId, v.hash], length: where.length, f: pointer(name, where) });
      else if (t === 'gop') places.push({ store: 'gops', key: [v.sessionId, v.laneId, v.t0], length: where.length, f: pointer(name, where) });
    });
    return summary.ended && !summary.damaged ? { places, size: file.size } : null;
  }

  // The rows give up their bytes and point into the sealed file. One transaction; nothing changes unless the
  // recording is still the one that was sealed.
  async function move(d, id, name, rev, places) {
    const tx = d.transaction(['sessions', 'chunks2', 'blobs', 'payloads'], 'readwrite');
    const committed = txDone(tx);
    const out = { moved: 0, bytes: 0 };
    try {
      const session = await done(tx.objectStore('sessions').get(id));
      if (!session || revOf(session) !== rev) { tx.abort(); await committed.catch(() => {}); return null; }
      const shared = new Map();
      for (const { store, key, length, f: to } of places) {
        if (!length || store === 'gops') continue;
        const st = tx.objectStore(store);
        const row = await done(st.get(key));
        if (!row || pointsAt(row, name) || !(row.z || row.p || row.f)) continue;
        if (row.p) shared.set(row.p, (shared.get(row.p) || 0) + 1);
        const { z, p, zs, f, ...rest } = row;
        st.put({ ...rest, f: to });
        out.moved++;
        if (z) out.bytes += z.byteLength;
      }
      const payloads = tx.objectStore('payloads');
      for (const [pid, n] of shared) {
        const payload = await done(payloads.get(pid));
        if (!payload) continue;
        if (payload.refs - n > 0) payloads.put({ ...payload, refs: payload.refs - n });
        else payloads.delete(pid);
      }
      await committed;
    } catch (e) {
      try { tx.abort(); } catch (x) { /* already finished */ }
      await committed.catch(() => {});
      throw e;
    }
    // the screen frames, in their own database
    const gops = places.filter((x) => x.store === 'gops' && x.length);
    if (gops.length) {
      const stx = (await screen()).transaction('gops', 'readwrite');
      const sdone = txDone(stx);
      const st = stx.objectStore('gops');
      for (const { key, f: to } of gops) {
        const row = await done(st.get(key));
        if (!row || pointsAt(row, name) || !(row.data || row.f)) continue;
        const { data, f, ...rest } = row;
        st.put({ ...rest, f: to });
        out.moved++;
        if (data) out.bytes += data.byteLength;
      }
      await sdone;
    }
    return out;
  }

  const seal = (id) => exclusive(() => sealNow(id));
  async function sealNow(id) {
    const d = await db();
    const session = await get(d, 'sessions', id);
    if (!ready(session)) return null;
    // a screen lane the capture window is still saving: not yet
    if ((await lanesOf(id)).some((lane) => lane.state === 'live')) return null;
    // a data segment still being written (a pack) is waited for
    for (let e = journals.get(id); e?.writing; e = journals.get(id)) await e.writing;
    const dir = await recordingDir(id, true);
    const name = sealedName(newGen());
    const count = { n: 0 };
    const t0 = Date.now();
    const bytes = await writeRecords(dir, name, sealRecords(d, id, session, count));
    const checked = await verify(dir, name);
    const after = await get(d, 'sessions', id);
    if (!checked || !after || after.discardedAt || revOf(after) !== revOf(session)) {
      await removeFile(dir, name);
      if (!after) await removeRecording(id);
      return null;
    }
    // rows that already point into a file (the data segments of a recording made here, or the older file of a
    // trimmed or restored one) switch to this one now, and rows that still hold bytes give them up with them
    const { segments, covered, sealed, data, stray } = await listRecording(dir);
    const old = sealed.filter((s) => s.name !== name);
    const known = (await loadCatalog())[id];
    const pointed = data.length ? true : old.length || segments.length ? (known?.moved ?? await hasPointers(d, id)) : false;
    if (pointed && !(await move(d, id, name, revOf(session), checked.places))) { await removeFile(dir, name); return null; }
    for (const s of [...old, ...segments, ...covered, ...data, ...stray]) await removeFile(dir, s.name);
    await removeFile(dir, META_FILE);
    journals.delete(id);
    await note(id, line(after, { file: name, rev: revOf(session), bytes, boot: await bootId(), moved: !!pointed, live: false, sig: sigOf(portableRow(session)), pending: null }));
    if (sigOf(portableRow(after)) !== sigOf(portableRow(session))) await writeMeta(id, after, (await loadCatalog())[id]);
    log('safe.sealed', { records: count.n, bytes, ms: Date.now() - t0, moved: !!pointed });
    stats.seals++; stats.sealMs += Date.now() - t0; stats.sealBytes += bytes;
    tell('sealed', id, await safeName(id), name);
    return { name, bytes, records: count.n };
  }
  // a recording's rows are moved together, so the first row of each kind tells
  async function hasPointers(d, id) {
    for (const store of ['chunks2', 'blobs']) {
      const [key] = await sessionKeys(d, store, id);
      if (key && (await get(d, store, key))?.f) return true;
    }
    return false;
  }
  // A sealed file found without its catalog line (the settings store was lost): taken as it is when it reads
  // back whole and is the recording's current revision.
  async function adopt(d, s) {
    const dir = await recordingDir(s.id);
    if (!dir) return false;
    for (const f of (await listRecording(dir)).sealed) {
      const file = await openFile(dir, f.name);
      const summary = file && await scan(file.read, file.size, () => {}, { payloads: false });
      if (!summary?.ended || summary.damaged || (summary.end.rev || '') !== revOf(s)) continue;
      await note(s.id, line(s, { file: f.name, rev: revOf(s), bytes: file.size, boot: null, moved: await hasPointers(d, s.id), live: false }));
      return true;
    }
    return false;
  }

  // A recording whose rows point into files here: every file is read back whole, record by record. Rows whose
  // bytes can no longer be read (page data, stylesheets and pictures, screen video) are removed and the recording
  // is marked damaged, so what is left still plays and nothing vanishes silently. Resolves with
  // { damaged, lost, gops } (chunk rows and screen GOPs removed), or null when there was nothing to check.
  // While its files are read back nothing is added to them: a data segment being replaced by a longer one would
  // read as missing for a moment.
  const check = (id) => exclusive(async () => {
    const e = journals.get(id);
    if (e) { e.paused++; while (e.writing) await e.writing; }
    try { return await checkNow(id); } finally { if (e) { e.paused--; pump(id, e); } }
  });
  async function checkNow(id) {
    const d = await db();
    const session = await get(d, 'sessions', id);
    const entryOf = (await loadCatalog())[id];
    if (!session || !entryOf) return null;
    const dir = await recordingDir(id);
    if (!entryOf.moved && !(await pointsToFiles(d, id))) {
      // the bytes are still in IndexedDB: a bad file is simply written again
      if (entryOf.file && !(dir && await verify(dir, entryOf.file))) await note(id, { file: null });
      return { damaged: false, lost: 0 };
    }
    const rows = [];
    for (const store of ['chunks2', 'blobs']) {
      for (const key of await sessionKeys(d, store, id)) {
        const row = await get(d, store, key);
        if (row?.f) rows.push({ store, key, row });
      }
    }
    // screen video: the rows without their frames (a row that holds its frames here needs no file)
    const sdb = await screen().catch(() => null);
    const gopRows = sdb ? await done(sdb.transaction('gops').objectStore('gops').index('session').getAll(id)) : [];
    let gopsHere = 0;
    for (const { data, ...row } of gopRows) {
      if (row.f) rows.push({ store: 'gops', key: [row.sessionId, row.laneId, row.t0], row });
      else gopsHere++;
    }
    // per file: where it stops reading back, and the records before that which fail their checksum
    const good = new Map();
    for (const name of new Set(rows.map((r) => r.row.f[0]))) {
      const file = dir && await openFile(dir, name);
      if (!file) { good.set(name, { end: 0, bad: [] }); continue; }
      const summary = await scan(file.read, file.size, () => {}, { skip: true });
      good.set(name, summary.damaged ? { end: summary.bytes, bad: summary.bad } : { end: Infinity, bad: [] });
    }
    const unreadable = ({ f: [name, at, length] }) => {
      const g = good.get(name);
      return at + length > g.end || g.bad.some(([from, to]) => at < to && at + length > from);
    };
    const lost = rows.filter(({ row }) => unreadable(row));
    if (!lost.length) return { damaged: false, lost: 0, gops: 0 };
    const gone = new Set(lost.filter((r) => r.store === 'chunks2').map((r) => r.key[1] + '\n' + r.key[2]));
    const kept = rows.filter((r) => r.store === 'chunks2' && !gone.has(r.key[1] + '\n' + r.key[2])).map((r) => r.row);
    const times = lost.filter((r) => r.store !== 'blobs').map((r) => r.row);
    const lostGops = lost.filter((r) => r.store === 'gops');
    const keptGops = gopsHere + rows.filter((r) => r.store === 'gops').length - lostGops.length;
    if (lostGops.length) {
      // the lanes' totals follow what is left, in the same transaction as the rows that go
      const stx = sdb.transaction(['gops', 'lanes'], 'readwrite');
      const sdone = txDone(stx);
      for (const { key } of lostGops) stx.objectStore('gops').delete(key);
      for (const lane of await done(stx.objectStore('lanes').index('session').getAll(id))) {
        const mine = lostGops.filter((g) => g.row.laneId === lane.laneId).map((g) => g.row);
        if (!mine.length) continue;
        stx.objectStore('lanes').put({
          ...lane, bytes: Math.max(0, (lane.bytes || 0) - mine.reduce((a, g) => a + (g.bytes || 0), 0)),
          frames: Math.max(0, (lane.frames || 0) - mine.reduce((a, g) => a + (g.n || 0), 0)), gops: Math.max(0, (lane.gops || 0) - mine.length),
        });
      }
      await sdone;
    }
    const legacyKept = (await sessionKeys(d, 'chunks', id)).length;
    const tx = d.transaction(['sessions', 'chunks2', 'blobs', 'replayPages'], 'readwrite');
    const committed = txDone(tx);
    for (const { store, key } of lost) if (store !== 'gops') tx.objectStore(store).delete(key);
    const pages = tx.objectStore('replayPages');
    for (const key of await done(pages.index('session').getAllKeys(IDBKeyRange.only(id)))) pages.delete(key);
    for (const page of pagesOf(kept)) pages.put(page);
    const now = Date.now();
    // an earlier check's count is kept: damaged says what this recording has lost in all
    const before = session.damaged || {};
    const damaged = {
      at: now, chunks: (before.chunks || 0) + gone.size, all: !kept.length && !keptGops && !legacyKept,
      ...(lostGops.length || before.gops ? { gops: (before.gops || 0) + lostGops.length } : {}),
      ...(times.length ? { from: Math.min(before.from ?? Infinity, ...times.map((c) => c.t0 || Infinity)), to: Math.max(before.to ?? 0, ...times.map((c) => c.t1 || 0)) } : {}),
    };
    const current = await done(tx.objectStore('sessions').get(id));
    if (current) tx.objectStore('sessions').put({ ...current, damaged, earlierRevisions: undefined, ...(current.sourceRevision ? { sourceRevision: crypto.randomUUID() } : {}) });
    await committed;
    const counted = await recount(d, id);
    const screenBytes = lostGops.length ? (await lanesOf(id)).reduce((a, lane) => a + (lane.bytes || 0), 0) : null;
    const tx2 = d.transaction('sessions', 'readwrite');
    const after = await done(tx2.objectStore('sessions').get(id));
    if (after) tx2.objectStore('sessions').put({ ...after, bytesRaw: counted.bytesRaw, bytesStored: counted.bytesStored, chunkCount: counted.chunkCount, blobCount: counted.blobCount, ...(screenBytes != null && 'screenBytes' in after ? { screenBytes } : {}) });
    await txDone(tx2);
    log('safe.damaged', { chunks: gone.size, gops: lostGops.length, all: damaged.all });
    const report = (await storage.get(REPORT_KEY).catch(() => ({})))[REPORT_KEY] || { at: now, reason: 'damaged', recovered: [], lost: [], damaged: [] };
    report.damaged = [...(report.damaged || []).filter((x) => x.id !== id), { id, name: session.name || '', startedAt: session.startedAt || 0, chunks: damaged.chunks, all: damaged.all }];
    await storage.set({ [REPORT_KEY]: report }).catch(warn('report'));
    return { damaged: true, lost: gone.size, gops: lostGops.length };
  }

  // Brings every finished recording to its resting state, one at a time: sealed, then (single copy) moved once
  // the file has outlived the browser session that wrote it. Also drops copies of recordings that are gone.
  const reconcile = () => serial(async () => {
    if (!on) return;
    const d = await db();
    const sessions = await getAll(d, 'sessions');
    const cat = await loadCatalog();
    const boot = await bootId();
    const ids = new Set(sessions.map((s) => s.id));
    for (const s of sessions) {
      const entryOf = cat[s.id];
      try {
        if (s.discardedAt) { journals.delete(s.id); await drop(s.id); continue; }
        // a live recording is looked at again on every pass: its screen video is written by the capture window,
        // which tells this worker nothing when the worker was asleep
        if (!s.endedAt) { touch(s.id); continue; }
        // a trim replayed after a restore that did not finish (its screen video was still being saved)
        if (s.pendingScreenTrim && s.restoredAt && entryOf?.pending?.trims?.length && trim) {
          await replay(s.id, entryOf.pending.trims);
          continue;
        }
        if (!ready(s)) { if (!entryOf) touch(s.id); continue; }
        if (!entryOf?.file && await adopt(d, s)) continue;
        if (!entryOf?.file || entryOf.rev !== revOf(s)) { await seal(s.id); continue; }
        await writeMeta(s.id, s, entryOf);
        if (entryOf.moved) {
          // a moved recording has its bytes only here: a file that is gone or changed size is read back in full
          const dir = await recordingDir(s.id);
          const file = dir && await openFile(dir, entryOf.file);
          if (!file || (entryOf.bytes && file.size !== entryOf.bytes)) { await check(s.id); continue; }
        }
        if (single && !entryOf.moved && entryOf.boot !== boot) {
          const dir = await recordingDir(s.id);
          const checked = dir && await verify(dir, entryOf.file);
          if (!checked) { await note(s.id, { file: null }); await seal(s.id); continue; }
          const m0 = Date.now();
          const r = await move(d, s.id, entryOf.file, entryOf.rev, checked.places);
          if (r) { await note(s.id, { moved: true }); log('safe.moved', { rows: r.moved, bytes: r.bytes }); stats.moves++; stats.moveMs += Date.now() - m0; stats.movedBytes += r.bytes; }
        }
      } catch (e) { warn('reconcile')(e); }
    }
    for (const id of Object.keys(cat)) {
      if (ids.has(id)) continue;
      if (mirror?.removed && !(await Promise.resolve(mirror.removed(await safeName(id))).then(() => true, warn('mirror')))) continue;
      await removeRecording(id).catch(warn('remove'));
      await note(id, null);
    }
    if (mirror?.sync) {
      const entries = [];
      for (const [id, e] of Object.entries(await loadCatalog())) if (e.file) entries.push({ id, dirName: await safeName(id), file: e.file });
      tell('sync', entries);
    }
  });

  // Recordings whose files are here and whose rows are not (files brought back from a backup folder): restored like
  // after a lost store, and added to the report. Resolves with what was restored.
  // trims: { [directory name]: [trim, ...] } are trims made here after that recording's file was last copied out.
  const restoreMissing = ({ trims = {} } = {}) => serial(async () => {
    if (!on) return [];
    const d = await db();
    const live = await liveIds().catch(() => new Set());
    const got = [];
    for (const { name, dir } of await recordingDirs()) {
      const r = await restoreOne(d, dir, live, trims[name] || []).catch(warn('restore'));
      if (r && !r.present) got.push(r);
    }
    if (got.length) {
      const report = (await storage.get(REPORT_KEY).catch(() => ({})))[REPORT_KEY] || { at: Date.now(), reason: 'backup', recovered: [], lost: [], damaged: [] };
      report.recovered.push(...got.map((r) => ({ ...r, fromBackup: true })));
      const names = new Set(got.map((r) => r.name + '\n' + r.startedAt));
      report.lost = report.lost.filter((l) => !names.has(l.name + '\n' + l.startedAt));
      await storage.set({ [REPORT_KEY]: report }).catch(warn('report'));
      // what came back is brought to its resting state now (a trim made again leaves a recording to seal)
      reconcile().catch(warn('reconcile'));
    }
    return got;
  });

  // ---------- restore ----------
  // The worker's whole trim for each saved intent, in order. Resolves true when all of them went through.
  async function replay(id, trims) {
    try {
      for (const t of trims) await (trim ? trim(id, t) : trimSession(await db(), id, t));
      return true;
    } catch (e) { warn('trim')(e); return false; }
  }

  const newFold = () => ({ session: null, tabs: new Map(), steps: new Map(), pages: [], chunks: new Map(), blobs: new Map(), legacy: [], lanes: new Map(), gops: new Map(), last: 0, wrote: 0, damaged: false, sealed: null, cut: false, placed: new Map() });
  // placed: the file is a data segment, whose records were written before their rows were committed. One counts
  // only when it says when its recording was found to take it (a), and not once a cancel record follows it.
  const take = (fold, name, placed = false) => ({ header: { t, k, v, w, a, h }, ...where }) => {
    if (t === 'void') {
      if (Array.isArray(k)) { fold.chunks.delete(k[0] + '\n' + k[1]); fold.placed.delete('c' + k[0] + '\n' + k[1]); }
      for (const hash of h || []) { fold.blobs.delete(hash); fold.placed.delete('b' + hash); }
      return;
    }
    if (t === 'dropChat' && !placed) return dropChat(fold.steps, k);
    if (!v) return;
    if (placed) {
      if ((t !== 'chunk' && t !== 'blob') || !(a > 0)) return;
      fold.placed.set(t === 'chunk' ? 'c' + v.pageId + '\n' + v.seq : 'b' + v.hash, a);
    }
    const f = where.length ? pointer(name, where) : null;
    if (w) { fold.wrote = Math.max(fold.wrote, w); v.w = w; }
    if (t === 'session') fold.session = withoutAuthority(v);
    else if (t === 'tab') fold.tabs.set(v.tabId, withoutAuthority(v));
    else if (t === 'step') fold.steps.set(k, withoutAuthority(v));
    else if (t === 'page') fold.pages.push(v);
    else if (t === 'chunk') { fold.chunks.set(v.pageId + '\n' + v.seq, f ? { ...v, f } : v); fold.last = Math.max(fold.last, v.t1 || 0); }
    else if (t === 'blob') fold.blobs.set(v.hash, f ? { ...v, f } : v);
    else if (t === 'legacy') fold.legacy.push({ v, f });
    else if (t === 'lane') fold.lanes.set(v.laneId, v);
    else if (t === 'gop' && f) fold.gops.set(gopKey(v), { ...gopRow(v), f });
  };
  // Rows for one recording found here and missing from IndexedDB. Nothing is copied: the rows point at the bytes
  // where they are (the sealed file, or the journal segments until the recording is sealed again). trims are
  // applied after the ones the catalog still holds for it.
  // adopt: { row(row) -> the session row to keep, echoKey } for a recording another Offview browser handed over
  // or a file brought in: its typed-word tags and their key arrive with it, in the same transaction as its rows.
  async function restoreOne(d, dir, live, trims = [], adopt = null) {
    const { segments, sealed, data } = await listRecording(dir);
    let fold = null, part = null;
    for (const s of sealed) {
      const file = await openFile(dir, s.name);
      if (!file) continue;
      const whole = newFold();
      const summary = await scan(file.read, file.size, take(whole, s.name), { payloads: false });
      if (summary.ended && !summary.damaged) { fold = Object.assign(whole, { sealed: s.name, size: s.size, rev: summary.end.rev || '' }); break; }
      // Not whole (cut short, or bytes changed): every record that still passes its checksum is kept in case
      // nothing better is here. A sealed recording has no journal left, so this is usually all there is of it.
      const some = newFold();
      await scan(file.read, file.size, take(some, s.name), { skip: true });
      const weight = (x) => x.chunks.size + x.gops.size + x.legacy.length;
      if (some.session?.id && (!part || weight(some) > weight(part))) part = Object.assign(some, { sealed: s.name, size: s.size, cut: true });
    }
    if (!fold) {
      // the journal: the last segments were written moments before the stop, so their bytes are read and checked
      const journal = newFold();
      for (const [list, placed] of [[data, true], [segments, false]]) {
        for (const [i, s] of list.entries()) {
          const file = await openFile(dir, s.name);
          if (!file) continue;
          const summary = await scan(file.read, file.size, take(journal, s.name, placed), { payloads: i >= list.length - 3 });
          if (summary.damaged) journal.damaged = true;
        }
      }
      // nothing that was written after the recording's end and its grace time comes back
      const end = journal.session?.endedAt;
      if (end) {
        for (const [key, a] of journal.placed) {
          if (a <= end + CHUNK_GRACE_MS) continue;
          if (key[0] === 'c') journal.chunks.delete(key.slice(1)); else journal.blobs.delete(key.slice(1));
        }
      }
      journal.last = 0;
      for (const c of journal.chunks.values()) journal.last = Math.max(journal.last, c.t1 || 0);
      fold = journal.session?.id ? journal : part;
    }
    if (fold?.sealed) {
      // the session row as it was last edited (name, Keep), when the small file beside the sealed one is whole
      const meta = await openFile(dir, META_FILE);
      let row = null;
      const summary = meta && await scan(meta.read, meta.size, ({ header: { t, v } }) => { if (t === 'session') row = withoutAuthority(v); });
      if (row && summary.ended && !summary.damaged && row.id === fold.session?.id && (fold.cut || revOf(row) === fold.rev)) fold.session = row;
    }
    const session = fold?.session;
    if (!session?.id) return null;
    const id = session.id;
    if (await get(d, 'sessions', id)) return { id, present: true };
    const interrupted = !session.endedAt;
    const now = Date.now();
    const chunks = [...fold.chunks.values()];
    // v0.1 recordings keep their events in the row itself: read back from the file, a row that cannot be read is left out
    const legacy = [];
    for (const { v, f } of fold.legacy) {
      try { legacy.push({ ...v, events: f ? JSON.parse(dec.decode(await readSafeBytes(id, f))) : [] }); } catch (e) { fold.damaged = true; }
    }
    let steps = [...fold.steps.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    let tabs = [...fold.tabs.values()];
    let row = fold.legacy.length ? { ...session } : { ...session, indexedReplay: true };
    // journal rows written too close to its end to have had typed text removed from their address and title keep
    // only what needs no such pass
    const settle = ({ w, ...v }) => (w && w >= fold.wrote - SETTLE_MS ? coarsen(v) : v);
    steps = steps.map(settle);
    tabs = tabs.map(settle);
    delete row.w;
    // A trim that was half made when the journal last took this row: the rows here are the journal's, which no
    // trim ever touched, so nothing of it is done yet. The saved intent makes the whole trim again below.
    delete row.pendingScreenTrim;
    if (interrupted) {
      // the last page event, step or screen frame that came back
      const keptUntil = Math.max(fold.last, ...steps.map((s) => s.ts || 0), ...[...fold.gops.values()].map((g) => g.t1 || 0), session.startedAt || 0);
      row = interruptedSession(row, { keptUntil, at: now });
      steps.push({ sessionId: id, tabId: null, ts: keptUntil, kind: 'gap', verb: 'Recording interrupted', target: '', context: '', label: 'Recording interrupted', url: '', title: '', from: keptUntil, to: null, reason: 'interrupted', writtenAt: now });
      tabs = tabs.map((t) => (t.status === 'live' ? { ...t, status: 'closed' } : t));
    }
    if (fold.cut) {
      // what the file's row counted and what came back
      const lostChunks = Math.max(0, (session.chunkCount || 0) - chunks.length - legacy.length);
      const lostGops = Math.max(0, [...fold.lanes.values()].reduce((a, lane) => a + (lane.gops || 0), 0) - fold.gops.size);
      row.damaged = {
        at: now, chunks: lostChunks, all: !chunks.length && !fold.gops.size && !legacy.length,
        ...(lostGops ? { gops: lostGops } : {}),
        ...(fold.last && row.endedAt > fold.last ? { from: fold.last, to: row.endedAt } : {}),
      };
    }
    if (row.cleaning && !fold.sealed) row.cleaning = openNote(row.cleaning); // the journal still holds what was cleaned in the database
    if (!row.sourceRevision && row.indexedReplay) row.sourceRevision = crypto.randomUUID();
    row.sealedAt ||= now;
    row.restoredAt = now;
    // the number of steps Studio shows (core/session.js countSteps), also for a file made before it was kept
    row.stepsShown = countSteps(steps, row);
    // rows restored from a journal hold no bytes in IndexedDB, so there is nothing for the packer to pack
    if (!fold.sealed || adopt) row.compactedAt ||= now;
    if (adopt) row = adopt.row(row);
    const counted_ = !fold.sealed || fold.cut;
    const saveLanes = async () => {
      if (!fold.lanes.size) return;
      // screen lanes: a lane that was still live ends at its last kept frame, and its totals are what came back
      const stx = (await screen()).transaction(['lanes', 'gops'], 'readwrite');
      const sdone = txDone(stx);
      for (const { w, ...lane } of fold.lanes.values()) {
        const gops = [...fold.gops.values()].filter((g) => g.laneId === lane.laneId);
        const lastFrameAt = gops.reduce((a, g) => Math.max(a, g.t1 || 0), 0) || lane.lastFrameAt || lane.startedAt;
        stx.objectStore('lanes').put(counted_ ? {
          ...lane, bytes: gops.reduce((a, g) => a + (g.bytes || 0), 0), frames: gops.reduce((a, g) => a + (g.n || 0), 0), gops: gops.length, lastFrameAt,
          ...(lane.state === 'live' ? { state: 'ended', endReason: 'interrupted', endedAt: lastFrameAt, endLogged: true } : {}),
        } : lane);
      }
      // a GOP the journal caught while it was still being written is complete as far as it goes
      for (const { open, ...gop } of fold.gops.values()) stx.objectStore('gops').put({ ...gop, open: false });
      await sdone;
    };
    // A recording taken in from elsewhere is confirmed by its session row, so that row is written last: its video
    // rows live in another database and go first. Stopped in between, the next try writes the same rows again.
    if (adopt) await saveLanes();
    const tx = d.transaction(['sessions', 'tabs', 'steps', 'replayPages', 'chunks2', 'chunks', 'blobs', 'siteIcons', ...(adopt?.echoKey ? ['abxEchoKeys'] : [])], 'readwrite');
    const committed = txDone(tx);
    if (adopt?.echoKey) tx.objectStore('abxEchoKeys').put(adopt.echoKey, id);
    const pack = storeIcons(tx, id);
    row = pack('sessions', row);
    for (const t of tabs) tx.objectStore('tabs').put(pack('tabs', t));
    for (const s of steps) tx.objectStore('steps').add(s);
    for (const p of counted_ ? pagesOf(chunks) : fold.pages) tx.objectStore('replayPages').put(p);
    for (const c of chunks) tx.objectStore('chunks2').put(c);
    for (const c of legacy) tx.objectStore('chunks').add(c);
    for (const b of fold.blobs.values()) tx.objectStore('blobs').put(b);
    tx.objectStore('sessions').put(row);
    await committed;
    if (!adopt) await saveLanes();
    let final = row;
    if (counted_) {
      // a journal carries the session row as it was at its last flush, and a file cut short holds less than its
      // row says: the totals are counted from what came back
      const counted = await recount(d, id);
      const screenBytes = [...fold.gops.values()].reduce((a, g) => a + (g.bytes || 0), 0);
      final = { ...row, bytesRaw: counted.bytesRaw, bytesStored: counted.bytesStored, chunkCount: counted.chunkCount, blobCount: counted.blobCount, stepCount: steps.filter(s => s.kind !== 'term').length, stepsShown: countSteps(steps, row), tabCount: tabs.length, ...('screenBytes' in row ? { screenBytes } : {}) };
      const tx2 = d.transaction('sessions', 'readwrite');
      tx2.objectStore('sessions').put(final);
      await txDone(tx2);
    }
    const was = (await loadCatalog())[id];
    // a file cut short is replaced by a whole one made from what still reads (rev: null), at the next reconcile
    if (fold.sealed) await note(id, line(final, { file: fold.sealed, rev: fold.cut ? null : revOf(final), bytes: fold.size, boot: null, moved: true, live: false, sig: null }));
    else await note(id, line(final, { file: null, moved: true, live: false }));
    // Trims the lost store had already applied, and trims made after this file was copied out: applied again,
    // whole (rows, screen video, summary). The trimmed bytes go with the next seal.
    const again = [...(was?.pending?.trims || []), ...trims];
    if (again.length) {
      await note(id, { pending: { trims: again } });
      await replay(id, again);
    }
    return { id, name: final.name || '', startedAt: final.startedAt, endedAt: final.endedAt, interrupted, keptUntil: interrupted ? final.endedAt : null, damaged: fold.damaged || fold.cut, wasLive: live.has(id) };
  }

  // Called once per worker start, before anything else reads recordings. Resolves with the report when the store
  // was found recreated (or recordings were missing from it), otherwise null.
  async function start() {
    if (!on) return null;
    const [stored, inside] = await Promise.all([storage.get([STORE_KEY, CATALOG_KEY]).catch(() => ({})), markGet().catch(() => null)]);
    const outside = stored[STORE_KEY] || null;
    catalog = stored[CATALOG_KEY] || {};
    if (inside && outside && inside.id === outside.id) return null;
    const d = await db();
    const fresh = { id: crypto.randomUUID(), at: Date.now() };
    const live = await liveIds().catch(() => new Set());
    const report = { at: fresh.at, reason: inside ? 'settings_lost' : outside ? 'store_recreated' : 'first_run', recovered: [], lost: [], damaged: [] };
    const before = { ...catalog };
    if (!inside) {
      for (const { name, dir } of await recordingDirs()) {
        try {
          const r = await restoreOne(d, dir, live);
          if (r && !r.present) report.recovered.push(r);
        } catch (e) { warn('restore')(e); report.damaged.push({ dir: name.slice(0, 10) }); }
      }
      const present = new Set((await done(d.transaction('sessions').objectStore('sessions').getAllKeys())));
      for (const [id, was] of Object.entries(before)) {
        if (present.has(id)) continue;
        report.lost.push({ name: was.name || '', startedAt: was.startedAt || 0, endedAt: was.endedAt || null, live: !!was.live });
        await note(id, null);
      }
      for (const id of live) if (!present.has(id) && !(id in before)) report.lost.push({ name: '', startedAt: 0, endedAt: null, live: true });
    }
    await markSet(fresh);
    await storage.set({ [STORE_KEY]: fresh }).catch(warn('marker'));
    log('safe.start', { reason: report.reason, recovered: report.recovered.length, lost: report.lost.length });
    if (report.reason === 'first_run' && !report.recovered.length && !report.lost.length) return null;
    await storage.set({ [REPORT_KEY]: report }).catch(warn('report'));
    return report;
  }

  // A whole sealed file another browser or an import wrote into this recording's directory: read back record by
  // record, then its rows are made to point into it. Null when the file is not whole or is not this recording's.
  const takeIn = (id, name, adopt) => serial(() => exclusive(async () => {
    if (!on) return null;
    const d = await db();
    const dir = await recordingDir(id);
    const file = dir && await openFile(dir, name);
    if (!file) return null;
    let owner = null;
    const summary = await scan(file.read, file.size, ({ header: { t, v } }) => { if (t === 'session') owner = v?.id; });
    if (!summary.ended || summary.damaged || owner !== id) return null;
    for (const s of (await listRecording(dir)).sealed) if (s.name !== name) await removeFile(dir, s.name);
    return restoreOne(d, dir, new Set(), [], adopt);
  }));

  return {
    on, place, pack, chunk, touch, flush, seal: (id) => serial(() => seal(id)), check: (id) => serial(() => check(id)), reconcile, start, intend, stats, records, takeIn,
    // fn runs with no trim, delete, packing or seal in the middle of it (reading a whole recording out)
    whole: (fn) => exclusive(fn),
    // Deleting: removing(id) first, which resolves once the copy outside the browser is noted as owed a removal
    // (so a stop between the two can never bring the recording back from there), then the rows and files, then
    // removed(id).
    removing: async (id) => {
      if (removing) await removing(id);
      // from here on nothing is written for it, and a write already under way is over before its files go
      gone.add(id);
      for (let e = journals.get(id); e?.writing; e = journals.get(id)) await e.writing;
      if (mirror?.removed) await mirror.removed(await safeName(id));
    },
    removed: async (id) => { journals.delete(id); await note(id, null); },
    restoreMissing,
    report: async () => (await storage.get(REPORT_KEY).catch(() => ({})))[REPORT_KEY] || null,
    dismiss: () => storage.remove(REPORT_KEY).catch(() => {}),
    usage: safeUsage,
    nameOf: safeName,
  };
}
