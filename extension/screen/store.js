// IndexedDB 'abxScreen': screen and app lanes. Kept apart from the 'afr' database so the large binary records
// never slow down the DOM stores, and so the capture window and its workers can write without the service worker.
//   lanes  key [sessionId, laneId]       lane record (label, source kind, size, codec, times, bytes, activity)
//   gops   key [sessionId, laneId, t0]   GOP records (core/screen-lane.js), index 'session'
// Used by the capture window, its encoder workers, the viewer and the service worker (delete, trim, sizes).
import { laneSpan, planScreenTrim } from '../core/screen-lane.js';
import { isTabVideo, tabVideo } from '../core/tab-video.js';
import { readSafeBytes } from '../safe/files.js';

export const SCREEN_DB = 'abxScreen';
export const SCREEN_DB_VERSION = 2;

export function openScreenDB(closed) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SCREEN_DB, SCREEN_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('lanes')) db.createObjectStore('lanes', { keyPath: ['sessionId', 'laneId'] }).createIndex('session', 'sessionId');
      if (!db.objectStoreNames.contains('gops')) db.createObjectStore('gops', { keyPath: ['sessionId', 'laneId', 't0'] }).createIndex('session', 'sessionId');
      if (!db.objectStoreNames.contains('gone')) db.createObjectStore('gone', { keyPath: 'sessionId' });
    };
    req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); closed?.(); }; db.onclose = () => closed?.(); resolve(db); };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Offview screen database upgrade is blocked by another open page'));
  });
}

const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
const txDone = (tx) => new Promise((resolve, reject) => {
  let error;
  tx.oncomplete = () => resolve();
  tx.onerror = (e) => { error ||= e.target.error; };
  tx.onabort = () => reject(tx.error || error || new DOMException('aborted', 'AbortError'));
});
const laneRange = (sessionId, laneId) => IDBKeyRange.bound([sessionId, laneId, -Infinity], [sessionId, laneId, Infinity]);

async function screenWrite(db, stores, fn) {
  const tx = db.transaction([...stores, 'gone'], 'readwrite');
  const committed = txDone(tx);
  try {
    const result = await fn(tx);
    await committed;
    return result;
  } catch (e) {
    try { tx.abort(); } catch (x) { /* already finished */ }
    await committed.catch(() => {});
    throw e;
  }
}

function writeUnlessGone(db, stores, sessionId, fn) {
  return screenWrite(db, stores, async (tx) => {
    if ((await done(tx.objectStore('gone').getKey(sessionId))) !== undefined) return { gone: true };
    return fn(tx);
  });
}

export async function isSessionGone(db, sessionId) { return (await done(db.transaction('gone').objectStore('gone').getKey(sessionId))) !== undefined; }
export function putLane(db, lane) {
  return writeUnlessGone(db, ['lanes'], lane.sessionId, (tx) => { tx.objectStore('lanes').put(lane); });
}
export function updateLane(db, sessionId, laneId, patch) {
  return writeUnlessGone(db, ['lanes'], sessionId, async (tx) => {
    const ls = tx.objectStore('lanes');
    const cur = await done(ls.get([sessionId, laneId]));
    const change = cur && patch(cur);
    if (!change) return { updated: false };
    ls.put(Object.assign(cur, change));
    return { updated: true };
  });
}
export function getLane(db, sessionId, laneId) { return done(db.transaction('lanes').objectStore('lanes').get([sessionId, laneId])); }
// A recording's file holds its lanes as JSON, so one that came back from it (every one in the library) has the pictures of
// each second as { 0: 9, 1: 11 }.
const bytesAgain = (act) => ArrayBuffer.isView(act) ? act : Uint8Array.from(Object.values(act));
export async function getLanes(db, sessionId) {
  const list = await done(db.transaction('lanes').objectStore('lanes').index('session').getAll(sessionId));
  for (const lane of list) if (lane.act) lane.act = bytesAgain(lane.act);
  return list.sort((a, b) => b.laneId - a.laneId);
}
export function allLanes(db) { return done(db.transaction('lanes').objectStore('lanes').getAll()); }

// One GOP and the lane's running totals in one transaction, so a crash never leaves the totals ahead of the data.
// A lanePatch that answers null for the stored lane keeps both out: { ended: true }.
export function putGop(db, gop, lanePatch) {
  return writeUnlessGone(db, ['gops', 'lanes'], gop.sessionId, async (tx) => {
    if (lanePatch) {
      const ls = tx.objectStore('lanes');
      const cur = await done(ls.get([gop.sessionId, gop.laneId]));
      const patch = typeof lanePatch === 'function' ? lanePatch(cur) : lanePatch;
      if (patch === null) return { ended: true };
      ls.put(Object.assign({}, cur || { sessionId: gop.sessionId, laneId: gop.laneId }, patch));
    }
    tx.objectStore('gops').put(gop);
  });
}

// The t0 of every GOP of a lane, ascending: the lane's seek index (keys only, no video data is read).
export async function gopTimes(db, sessionId, laneId) {
  const keys = await done(db.transaction('gops').objectStore('gops').getAllKeys(laneRange(sessionId, laneId)));
  return keys.map((k) => k[2]);
}
// A finished recording's GOP rows carry f: [file, offset, length, seed, crc] instead of data once the frames rest in the
// recording's sealed file (safe/store.js); the caller gets the same record either way.
export async function getGop(db, sessionId, laneId, t0) {
  const gop = await done(db.transaction('gops').objectStore('gops').get([sessionId, laneId, t0]));
  if (!gop?.f) return gop;
  const { f, ...rest } = gop;
  try { return { ...rest, data: await readSafeBytes(sessionId, f) }; } catch (e) {
    // sealed again meanwhile: the row now points into the new file
    const now = await done(db.transaction('gops').objectStore('gops').get([sessionId, laneId, t0]));
    if (!now || (now.f && now.f[0] === f[0])) throw e;
    if (!now.f) return now;
    const { f: next, ...again } = now;
    return { ...again, data: await readSafeBytes(sessionId, next) };
  }
}

// Deletes every lane and GOP of a session. Returns the bytes freed (sum of the lane totals).
export function deleteSessionScreens(db, sessionId) {
  return screenWrite(db, ['gops', 'lanes'], async (tx) => {
    const ls = tx.objectStore('lanes');
    const lanes = await done(ls.index('session').getAll(sessionId));
    tx.objectStore('gone').put({ sessionId, at: Date.now() });
    tx.objectStore('gops').delete(IDBKeyRange.bound([sessionId, -Infinity, -Infinity], [sessionId, Infinity, Infinity]));
    ls.delete(IDBKeyRange.bound([sessionId, -Infinity], [sessionId, Infinity]));
    return lanes.reduce((a, l) => a + (l.bytes || 0), 0);
  });
}

// Deletes the pictures of the tabs that are no longer in the recording. Safe to repeat. Returns the bytes freed.
export function dropTabPictures(db, sessionId, keptTabIds) {
  const kept = new Set(keptTabIds);
  return screenWrite(db, ['gops', 'lanes'], async (tx) => {
    const ls = tx.objectStore('lanes');
    let bytes = 0;
    for (const lane of await done(ls.index('session').getAll(sessionId))) {
      if (!isTabVideo(lane) || kept.has(lane.tabId)) continue;
      tx.objectStore('gops').delete(laneRange(sessionId, lane.laneId));
      ls.delete([sessionId, lane.laneId]);
      bytes += lane.bytes || 0;
    }
    return bytes;
  });
}

export async function countSessionScreens(db, sessionId) {
  const tx = db.transaction(['gops', 'lanes']);
  const counts = await Promise.all(['gops', 'lanes'].map((store) => done(tx.objectStore(store).index('session').count(sessionId))));
  return counts[0] + counts[1];
}

// Drops the GOPs outside a kept range (the GOP holding 'from' stays, since its frames are on screen at 'from').
export function trimSessionScreens(db, sessionId, { from, to }) {
  return writeUnlessGone(db, ['gops', 'lanes'], sessionId, async (tx) => {
    const gs = tx.objectStore('gops');
    const ls = tx.objectStore('lanes');
    const lanes = await done(ls.index('session').getAll(sessionId));
    if (lanes.some(lane => lane.state === 'live')) throw new Error('Screen capture is still saving. Wait for it to stop, then retry.');
    let freedBytes = 0, droppedGops = 0;
    for (const lane of lanes) {
      const key = [sessionId, lane.laneId];
      const t0s = (await done(gs.getAllKeys(laneRange(...key)))).map(k => k[2]);
      const span = laneSpan(lane, t0s);
      const start = Math.max(span.start, from), end = Math.min(span.end, to);
      const empty = isTabVideo(lane) && !tabVideo(lane, start, end)?.parts.some((p) => p.kind !== 'gap');
      if (end <= start || !t0s.length || t0s[0] > end || empty) {
        await done(gs.delete(laneRange(...key)));
        await done(ls.delete(key));
        freedBytes += lane.bytes || 0;
        droppedGops += t0s.length;
        continue;
      }
      const drop = planScreenTrim(t0s, start, end);
      let bytes = 0, frames = 0;
      for (const t0 of drop) {
        const gopKey = [...key, t0];
        const gop = await done(gs.get(gopKey));
        bytes += gop.bytes || 0;
        frames += gop.n || 0;
        await done(gs.delete(gopKey));
      }
      await done(ls.put({ ...lane, bytes: Math.max(0, (lane.bytes || 0) - bytes), frames: Math.max(0, (lane.frames || 0) - frames),
        gops: t0s.length - drop.length, trimmed: { from: start, to: end } }));
      freedBytes += bytes;
      droppedGops += drop.length;
    }
    return { freedBytes, droppedGops };
  });
}

// Bytes of screen video per session id, from the lane totals.
export async function screenBytesBySession(db) {
  const out = new Map();
  for (const l of await allLanes(db)) out.set(l.sessionId, (out.get(l.sessionId) || 0) + (l.bytes || 0));
  return out;
}
