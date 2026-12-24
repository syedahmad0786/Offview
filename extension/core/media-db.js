// Agent media storage, in its own IndexedDB database so the recording store is never touched:
//   edits  [sessionId, version] -> { sessionId, version, edit, label, by: { agent, via, owner }, at, summary }
//   scans  sessionId -> { sessionId, revision, empty: [tabId], activity: [{ ts, tabId, w }] }   (media page cache)
//   shares sessionId -> { sessionId, at }    the person's "Share with agents" for one recording
//   counters sessionId -> { sessionId, lastVersion }   the highest edit version ever given out for a recording
// Used by the service worker, the media page and Studio. No chrome.* calls.
import { currentEdit } from './edit-list.js';
import { currentDirection } from './story.js';

function currentRow(row) {
  if (row?.edit) row.edit = currentEdit(row.edit);
  if (row?.direction) row.direction = currentDirection(row.direction);
  return row;
}

const DB = 'abxMedia';
const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
const finished = (tx) => new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error || new Error('The media store could not be written.')); });

export function openMediaDB(closed) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      const store = (name, keyPath) => { if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath }); };
      store('edits', ['sessionId', 'version']);
      store('scans', 'sessionId');
      store('shares', 'sessionId');
      store('counters', 'sessionId');
    };
    r.onsuccess = () => { r.result.onclose = () => closed?.(); resolve(r.result); };
    r.onerror = () => reject(r.error);
  });
}

const editRange = (sessionId) => IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity]);

export async function listEdits(db, sessionId) {
  return (await done(db.transaction('edits').objectStore('edits').getAll(editRange(sessionId)))).map(currentRow).sort((a, b) => b.version - a.version);
}
export function getEdit(db, sessionId, version) {
  return done(db.transaction('edits').objectStore('edits').get([sessionId, version])).then(currentRow);
}
// Version numbers only grow: the highest number ever given out is kept beside the rows, so a removed version's
// number is never given to a later edit (Studio's Undo puts the removed row back under its own number).
export async function saveEdit(db, sessionId, record, { max = 50 } = {}) {
  const tx = db.transaction(['edits', 'counters'], 'readwrite');
  const store = tx.objectStore('edits'), counters = tx.objectStore('counters');
  const rows = await done(store.getAll(editRange(sessionId)));
  if (rows.length >= max) { tx.abort(); await finished(tx).catch(() => {}); return null; }
  const last = (await done(counters.get(sessionId)))?.lastVersion || 0;
  const version = rows.reduce((n, r) => Math.max(n, r.version), last) + 1;
  const row = { ...record, sessionId, version };
  store.put(row);
  counters.put({ sessionId, lastVersion: version });
  await finished(tx);
  return row;
}
// Puts a removed version back (Undo). Never replaces a version that exists: returns false then.
export async function putEdit(db, row) {
  const tx = db.transaction(['edits', 'counters'], 'readwrite');
  const store = tx.objectStore('edits'), counters = tx.objectStore('counters');
  if (await done(store.get([row.sessionId, row.version]))) { tx.abort(); await finished(tx).catch(() => {}); return false; }
  store.put(row);
  const last = (await done(counters.get(row.sessionId)))?.lastVersion || 0;
  if (row.version > last) counters.put({ sessionId: row.sessionId, lastVersion: row.version });
  await finished(tx);
  return true;
}
export async function removeEdit(db, sessionId, version) {
  const tx = db.transaction('edits', 'readwrite');
  tx.objectStore('edits').delete([sessionId, version]);
  await finished(tx);
}

export function getScan(db, sessionId) { return done(db.transaction('scans').objectStore('scans').get(sessionId)); }
export async function putScan(db, scan) {
  const tx = db.transaction('scans', 'readwrite');
  tx.objectStore('scans').put(scan);
  await finished(tx);
}

// A grant counts only for the recording it was given to: given no earlier than that recording came to exist under
// this id. An id is reused only by an import (db.js importDump keeps a file's id when it is free), which sets
// importedAt, so a grant a deleted recording left behind never reaches the recording that later takes its id.
export const grantApplies = (row, session) => !!row && !!session && Number(row.at) >= (Number(session.importedAt) || 0);
export async function isShared(db, sessionId, session) { return grantApplies(await done(db.transaction('shares').objectStore('shares').get(sessionId)), session); }
export async function setShared(db, sessionId, on, now = Date.now()) {
  const tx = db.transaction('shares', 'readwrite');
  if (on) tx.objectStore('shares').put({ sessionId, at: now }); else tx.objectStore('shares').delete(sessionId);
  await finished(tx);
}

// Everything kept for a recording, when the recording is deleted.
export async function purgeMedia(db, sessionId) {
  const tx = db.transaction(['edits', 'scans', 'shares', 'counters'], 'readwrite');
  tx.objectStore('edits').delete(editRange(sessionId));
  tx.objectStore('counters').delete(sessionId);
  tx.objectStore('scans').delete(sessionId);
  tx.objectStore('shares').delete(sessionId);
  await finished(tx);
}
