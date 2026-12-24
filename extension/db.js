// IndexedDB 'afr' v6: schema, the recorder's write helpers and the read API used by pages.
// v0.1 stores (chunks with plain events) stay readable. Imported by the service worker and pages.
import './shared/recorder.js';
import { planRangeTrim } from './core/storage.js';
import { idleTabIds } from './core/summary.js';
import { countSteps } from './core/session.js';
import { fromCheckpoint, replayPagesAt } from './core/replay-window.js';
import { purgeVideoStaging, videoSpoolOwner, withVideoSpoolOwner } from './core/video-spool-files.js';
import { openScreenDB, deleteSessionScreens, countSessionScreens } from './screen/store.js';
import { readSafeBytes, removeRecording } from './safe/files.js';
import { purgeOwed } from './core/purges.js';
import { withoutAuthority } from './core/authority.js';
import { cleanedNote, isCleaned, lateNote } from './core/password-cleaning.js';
import { withoutPlanRepeats, taskRow, protectedStep } from './core/conversation.js';
import { protectedAgents, rowParts, storedAgents } from './core/agent-parts.js';
import { fitRow } from './core/session-row.js';
import { hiddenChatTab, withoutHiddenChat } from './core/chat-lane.js';
import { cutTerminal, hideInOutput, isTerm } from './core/terminal.js';
import { iconWriter, referencesIcons, withIcons } from './core/session-icons.js';
import { bufferGap, replaySteps } from './core/buffer-gaps.js';
import { endOf, settleDump, settleEvents, settlePage } from './core/recording-end.js';

export const DB_NAME = 'afr';
export const DB_VERSION = 6;
export const CHUNK_GRACE_MS = 15000;
const rec = () => globalThis.ABX.rec;

// closed: called when the browser closes the database by itself, as it does after an error on a full disk. Every later
// use of this connection fails, so who keeps one asks for a new one.
export function openDB(closed) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      const tx = req.transaction;
      const has = (n) => db.objectStoreNames.contains(n);
      if (!has('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
      if (!has('chunks')) db.createObjectStore('chunks', { autoIncrement: true }).createIndex('session', 'sessionId');
      if (!has('steps')) db.createObjectStore('steps', { autoIncrement: true }).createIndex('session', 'sessionId');
      if (!has('tabs')) db.createObjectStore('tabs', { keyPath: ['sessionId', 'tabId'] }).createIndex('session', 'sessionId');
      if (!has('siteIcons')) db.createObjectStore('siteIcons', { keyPath: ['sessionId', 'iconId'] }).createIndex('session', 'sessionId');
      if (!has('chunks2')) {
        const c = db.createObjectStore('chunks2', { keyPath: ['sessionId', 'pageId', 'seq'] });
        c.createIndex('session', 'sessionId');
        c.createIndex('tab', ['sessionId', 'tabId']);
      }
      const chunks = tx.objectStore('chunks2');
      if (!chunks.indexNames.contains('pageTime')) {
        chunks.createIndex('pageTime', ['sessionId', 'pageId', 't0', 'seq']);
        chunks.createIndex('checkpoint', ['sessionId', 'pageId', 'checkpoint', 'seq', 't0']);
      }
      if (!has('replayPages')) db.createObjectStore('replayPages', { keyPath: ['sessionId', 'pageId'] }).createIndex('session', 'sessionId');
      if (!has('blobs')) db.createObjectStore('blobs', { keyPath: ['sessionId', 'hash'] }).createIndex('session', 'sessionId');
      // v5: one stored copy of a batch that several recordings hold at once (see writeSharedChunk)
      if (!has('payloads')) db.createObjectStore('payloads', { keyPath: 'id' });
      if (!has('abxEchoKeys')) {
        const keys = db.createObjectStore('abxEchoKeys');
        const cursor = tx.objectStore('sessions').openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          const session = row.value;
          if (session.typed && (session.imported || Object.hasOwn(session.typed, 'key'))) {
            const { key, v, h } = session.typed;
            if (!session.imported && typeof key === 'string' && key) {
              keys.put(key, row.primaryKey);
              session.typed = { v, h };
            } else delete session.typed;
            row.update(session);
          }
          row.continue();
        };
      }
      void e;
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); closed?.(); };
      db.onclose = () => closed?.();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Offview database upgrade is blocked by another open page; close other Offview tabs and retry.'));
  });
}

function done(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export function txDone(tx) {
  return new Promise((resolve, reject) => {
    let requestError;
    tx.oncomplete = () => resolve();
    tx.onerror = (ev) => { requestError ||= ev.target.error; };
    tx.onabort = () => reject(tx.error || requestError || new DOMException('Transaction aborted', 'AbortError'));
  });
}

const hasIcons = store => store === 'sessions' || store === 'tabs';
const ownerId = (store, row) => store === 'sessions' ? row.id : row.sessionId;
const iconRows = (tx, id) => tx.objectStore('siteIcons').index('session').getAll(id);
const iconMap = rows => new Map(rows.map(r => [r.iconId, r.favicon]));

export function storeIcons(tx, sessionId, rows = []) {
  return iconWriter(sessionId, rows, row => tx.objectStore('siteIcons').put(row));
}

function pruneIcons(tx, session, icons) {
  const unused = new Set(icons.map(r => r.iconId));
  if (Array.isArray(session.hosts)) for (const h of session.hosts) unused.delete(h?.iconId);
  if (!unused.size) return;
  tx.objectStore('tabs').index('session').getAll(session.id).onsuccess = ({ target }) => {
    for (const tab of target.result) unused.delete(tab.iconId);
    for (const id of unused) tx.objectStore('siteIcons').delete([session.id, id]);
  };
}

async function read(db, store, query, sessionId, { icons: withSiteIcons = true } = {}) {
  const hydrate = withSiteIcons && hasIcons(store);
  const tx = db.transaction(hydrate ? [store, 'siteIcons'] : store);
  const result = await done(query(tx.objectStore(store)));
  if (!hydrate || !result) return result;
  const rows = Array.isArray(result) ? result : [result];
  if (!rows.some(row => referencesIcons(store, row))) return result;
  const bySession = new Map();
  const icons = await done(sessionId == null ? tx.objectStore('siteIcons').getAll() : iconRows(tx, sessionId));
  for (const { sessionId: id, iconId, favicon } of icons) {
    if (!bySession.has(id)) bySession.set(id, new Map());
    bySession.get(id).set(iconId, favicon);
  }
  const full = rows.map(row => withIcons(store, row, bySession.get(ownerId(store, row))));
  return Array.isArray(result) ? full : full[0];
}

async function write(db, store, method, value) {
  const tx = db.transaction(hasIcons(store) ? [store, 'siteIcons'] : store, 'readwrite');
  if (hasIcons(store)) {
    const id = ownerId(store, value);
    value = storeIcons(tx, id, await done(iconRows(tx, id)))(store, value);
  }
  const req = tx.objectStore(store)[method](value);
  await txDone(tx);
  return req.result;
}
export function put(db, store, value) {
  return write(db, store, 'put', value);
}
export function add(db, store, value) {
  return write(db, store, 'add', value);
}

export async function editSessionRecord(db, sessionId, store, key, edit, { recordingWrite = false } = {}) {
  const stores = hasIcons(store) ? ['sessions', 'tabs', 'siteIcons'] : ['sessions', store];
  const tx = db.transaction(stores, 'readwrite');
  const target = tx.objectStore(store);
  let result;
  const save = (cur, session) => {
    const method = key == null ? 'add' : 'put';
    if (!hasIcons(store)) {
      result = edit(cur);
      if (result != null) target[method](result);
      return;
    }
    iconRows(tx, sessionId).onsuccess = ({ target: { result: icons } }) => {
      result = edit(cur && withIcons(store, cur, iconMap(icons)));
      if (result == null) return;
      // the row stays small enough to be stored inline; a final recording gives up nothing of itself for that
      if (store === 'sessions') result = fitRow(result, { final: !!cur?.summarizedAt });
      const packed = storeIcons(tx, sessionId, icons)(store, result);
      target[method](packed);
      if (store === 'sessions') pruneIcons(tx, packed, icons);
      else if (cur?.iconId != null && cur.iconId !== packed.iconId) pruneIcons(tx, session, icons);
    };
  };
  tx.objectStore('sessions').get(sessionId).onsuccess = (ev) => {
    const session = ev.target.result;
    if (!session || (recordingWrite && session.sourceRevision)) return;
    if (store === 'sessions') save(session);
    else if (key == null) save();
    else target.get(key).onsuccess = (e) => save(e.target.result, session);
  };
  await txDone(tx);
  return result;
}
export function get(db, store, key) {
  return read(db, store, s => s.get(key), store === 'tabs' ? key[0] : key);
}
export async function createSession(db, session, key) {
  const tx = db.transaction(['sessions', 'abxEchoKeys', 'siteIcons'], 'readwrite');
  const initial = { ...session, indexedReplay: true, originalFields: true };
  delete initial.sourceRevision;
  delete initial.chunkLayoutRevision;
  tx.objectStore('sessions').add(storeIcons(tx, session.id)('sessions', initial));
  tx.objectStore('abxEchoKeys').add(key, session.id);
  await txDone(tx);
}

// Every way a recording becomes final goes through here, so what was stored before a password was typed is cleaned first.
// complete: every page's last batch is known to be here, so nothing is waited for.
export async function finalizeReplaySource(db, id, { complete = false } = {}) {
  const waits = (s) => !s?.endedAt || s.sourceRevision || (!complete && !s.sealedAt && Date.now() - s.endedAt < CHUNK_GRACE_MS);
  for (;;) {
    const session = await get(db, 'sessions', id);
    if (waits(session)) return null; // and never on to the write below: the wait may end in between
    const cleaned = await cleanPasswords(db, id, session);
    let newer = false;
    const row = await editSessionRecord(db, id, 'sessions', id, (s) => {
      if (waits(s)) return null;
      newer = s.cleaning !== session.cleaning; // one more password was noted meanwhile: clean again
      if (newer) return null;
      cleaned.row?.(s);
      const { cleaning, ...rest } = s;
      return { ...rest, ...(cleaning && !cleaned.whole && { cleaning }), sealedAt: s.sealedAt || Date.now(), sourceRevision: crypto.randomUUID() };
    });
    if (!newer) return row;
  }
}
// Before a finished recording is opened or shared: cleans it now if it is not final yet. False when a password it may
// hold can no longer be found; whoever asked must then say so (core/password-cleaning.js).
export async function cleanRecording(db, id) {
  const session = await get(db, 'sessions', id);
  if (!session?.cleaning) return true;
  return !session.sourceRevision && !!session.endedAt && (await cleanPasswords(db, id, session)).whole;
}

// Right after Stop, long before the recording is final: a browser closed in that time loses what finds the password.
export async function cleanStopped(db, id) {
  const session = await get(db, 'sessions', id);
  if (!session?.cleaning || !session.endedAt || session.sourceRevision || isCleaned(session)) return false;
  const cleaned = await cleanPasswords(db, id, session);
  if (!cleaned.whole) return false;
  return !!await editSessionRecord(db, id, 'sessions', id, (s) => {
    if (s.sourceRevision || s.cleaning !== session.cleaning) return null;
    cleaned.row?.(s);
    return { ...s, cleaning: cleanedNote(s.cleaning) };
  });
}

// The marks of typed passwords the worker keeps in the browser's memory (sw.js notePasswords): { key, run, count, pages,
// noted, lost }. A session's note is run:number. Its marks are all here when run is this run of the browser, noted[id] has
// come to that number, and none were dropped (lost).
export const PASSWORDS = 'offviewPasswords';
export const passwordsOf = (state, sessionId) => Object.values(state?.pages || {}).filter((p) => p.ids.includes(sessionId)).flatMap((p) => p.marks);
// Resolves with { row, whole }: what cleans one more row, and whether every password of the recording was known.
async function cleanPasswords(db, id, session) {
  const [run, number] = String(session.cleaning || '').split(':');
  let state;
  // the note is written a moment before its marks
  for (let i = 0; i < 20; i++) {
    state = (await globalThis.chrome?.storage?.session?.get(PASSWORDS))?.[PASSWORDS];
    if (!session.cleaning || (state && state.run !== run) || state?.noted[id] >= number) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const marks = passwordsOf(state, id);
  const whole = !session.cleaning || isCleaned(session) || (state?.run === run && state.noted[id] >= number && !state.lost[id]);
  if (!marks.length) return { whole };
  // the worker has both loaded, and may not import later
  if (!globalThis.ABX?.detect) await import('./shared/detect.js');
  if (!globalThis.ABX.sanitize) await import('./shared/sanitize.js');
  const { hideMarks, hideMarksIn, markSpans, mayHoldMarks } = globalThis.ABX.sanitize;
  const row = (r) => hideMarksIn(r, marks, state.key);
  await rewriteRows(db, id, {
    chunk(json) {
      if (!mayHoldMarks(json, marks, state.key)) return null;
      const events = JSON.parse(json);
      return row(events) ? JSON.stringify(events) : null;
    },
    blob(text) { const t = hideMarks(text, marks, state.key); return t === text ? null : t; },
    row,
    output: (rows) => hideInOutput(rows, (t) => markSpans(t, marks, state.key), (t) => hideMarks(t, marks, state.key)),
  });
  return { row, whole };
}

// earlierRevisions: the revisions this one only names anew or adds messages to. An export begun from one of them may still
// be saved (sameRecording in core/video-spool-files.js). Any other edit ends them. priorRevision: the one before this edit.
function editedSource(session, patch, harmless = false) {
  const { earlierRevisions = [], ...rest } = session, { sourceRevision } = session;
  return { ...rest, ...patch, ...(sourceRevision && { sourceRevision: crypto.randomUUID(), priorRevision: sourceRevision, ...(harmless && { earlierRevisions: [...earlierRevisions, sourceRevision].slice(-50) }) }) };
}

// allow(before, after): when given, false leaves the row as it is.
export function editReplaySource(db, id, patch, harmless, allow) {
  return editSessionRecord(db, id, 'sessions', id, (session) => {
    const edited = editedSource(session, patch, harmless);
    return !allow || allow(session, edited) ? edited : null;
  });
}

function markSourceEdited(tx, id, patch = {}) {
  const sessions = tx.objectStore('sessions');
  return done(sessions.get(id)).then((session) => {
    if (session) sessions.put(editedSource(session, { sealedAt: session.sealedAt || Date.now(), ...patch }));
    return session;
  });
}
// The conversation lane (core/conversation.js) of a recording: adds chat step rows in one transaction, leaving out
// a message already there (same mid) and, with replace, first removing earlier imported ones. live: rows of a live
// recording are journalled from writtenAt (safe/store.js). Only automatic Aside reads roll over at the limit;
// other over-limit batches add nothing (full). Removals and stopped edits get a new chatRev (part of
// its sealed file's revision, safe/store.js), so its sealed file is written again even when the number of rows did
// not change, and a sealed one a new sourceRevision, so Studio's checks see the change.
// sameText: also skip a row whose role and words (whitespace aside) equal a chat row posted another way (say, an
// import), one for one, so a transcript read from the chat app (Aside) does not repeat what the agent already posted.
// Rows read from Aside before are matched by their mid only, so a person who says "Continue" twice keeps both.
// guard(session): when given, must hold for the stored row inside this transaction, else nothing is written and the
// answer is { changed: true }.
// oncePlan (a message an agent posts with say): an agent row that is a plan already there (the same mark of the
// words as sent, pw: a keyed hash, core/conversation.js planMark) is left out; the result then has planAt, the time
// of that plan. pw is stored only on a plan.
// -> { added, duplicates, removed, full, planAt?, changed? } or null.
export const chatSameKey = (role, text) => role + '|' + String(text ?? '').replace(/\s+/g, ' ').trim();
const autoAside = r => r.src === 'aside' && r.task;
export async function writeChatRows(db, sessionId, rows, { replace = false, live = false, limit = Infinity, sameText = false, guard = null, oncePlan = false, reconcileAside = false, truncated = false } = {}) {
  const tx = db.transaction(['sessions', 'steps'], 'readwrite');
  const steps = tx.objectStore('steps');
  const out = { added: 0, duplicates: 0, removed: 0, full: false };
  let found = false;
  tx.objectStore('sessions').get(sessionId).onsuccess = (ev) => {
    const session = ev.target.result;
    if (!session || session.discardedAt) return;
    found = true;
    if (guard && !guard(session)) { out.changed = true; return; }
    const seen = new Set(), plans = new Map(), checkpoints = new Map();
    const automatic = rows.length > 0 && rows.every(taskRow);
    const posted = new Map(), echoes = new Map(), rolling = [];
    const drop = [];
    let count = 0;
    const req = steps.index('session').openCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const c = req.result;
      if (c) {
        const v = c.value;
        if (v.kind === 'chat') {
          if (replace && !live && v.src === 'import') drop.push(c.primaryKey);
          else if (reconcileAside && !live && autoAside(v) && (reconcileAside === true || reconcileAside(v))) checkpoints.set(v.mid, { key: c.primaryKey, value: v });
          else {
            count++;
            if (automatic && taskRow(v)) rolling.push({ key: c.primaryKey, value: v });
            if (v.mid) seen.add(v.mid);
            if (sameText && v.src !== 'aside' && !taskRow(v)) {
              const k = chatSameKey(v.role, v.text);
              if (!posted.has(k)) posted.set(k, []);
              posted.get(k).push({ key: c.primaryKey, value: v });
            }
            if (oncePlan && v.role === 'agent' && v.intent === 'plan' && typeof v.pw === 'string' && v.pw && !plans.has(v.pw)) plans.set(v.pw, v.ts);
          }
        }
        c.continue();
        return;
      }
      let fresh = [];
      const said = oncePlan ? withoutPlanRepeats(rows, plans) : { keep: rows, repeats: [] };
      if (said.repeats.length) out.planAt = said.repeats[0].ts;
      for (const r of said.keep) {
        if (r.mid && seen.has(r.mid)) { out.duplicates++; continue; }
        if (sameText) {
          const match = posted.get(chatSameKey(r.role, r.text))?.shift();
          if (match) {
            if (r.task && !live) {
              echoes.set(r, match.key);
              if (!r.intent && match.value.intent) r.intent = match.value.intent;
            } else { out.duplicates++; continue; }
          }
        }
        if (r.mid) seen.add(r.mid);
        fresh.push(r);
      }
      let excess = count + fresh.length - echoes.size - limit;
      if (excess > 0) {
        if (!automatic || (count >= limit && !rolling.some(r => !r.value.opening) && !echoes.size)) {
          out.full = true; out.duplicates = 0; return;
        }
        const skip = new Set();
        const candidates = rolling.concat(fresh.map(value => ({ value })));
        candidates.sort(({ value: a }, { value: b }) => Number(!!a.opening) - Number(!!b.opening) || a.ts - b.ts);
        for (const { key, value } of candidates) {
          if (key !== undefined) drop.push(key);
          else skip.add(value);
          if (!echoes.has(value) && --excess === 0) break;
        }
        fresh = fresh.filter(r => !skip.has(r));
        out.truncated = true;
      }
      const now = Date.now();
      let rewrittenAt;
      for (const row of fresh) {
        if (echoes.has(row)) drop.push(echoes.get(row));
        const { pw, ...r } = row;
        const prior = checkpoints.get(r.mid)?.value;
        if (prior && rewrittenAt !== r.ts && prior.text === r.text && prior.maskedText === r.maskedText && prior.intent === r.intent && prior.task === r.task && prior.opening === r.opening &&
            JSON.stringify(prior.trace) === JSON.stringify(r.trace) && JSON.stringify(rowParts(prior)) === JSON.stringify(rowParts(r))) {
          checkpoints.delete(r.mid);
          out.duplicates++;
          continue;
        }
        rewrittenAt = r.ts;
        if (r.change && session.codeHidden == null && session.settings?.hideCode) session.codeHidden = true;
        steps.add({ ...r, ...(pw && r.intent === 'plan' ? { pw } : {}), sessionId, writtenAt: now });
        out.added++;
      }
      for (const { key } of checkpoints.values()) drop.push(key);
      for (const k of drop) steps.delete(k);
      out.removed = drop.length;
      const cut = (truncated || out.truncated) && !session.chatTruncated;
      if (cut) session.chatTruncated = true;
      if (out.removed || (out.added && !live) || cut) tx.objectStore('sessions').put(editedSource(session, { chatRev: crypto.randomUUID() }, !out.removed && !cut));
    };
  };
  await txDone(tx);
  return found ? out : null;
}
// What an agent's commands printed (core/terminal.js): rows of a recording still running, added as they are. status is
// what Stop and status say about the terminal, kept on the session row.
export async function writeTermRows(db, sessionId, rows, status) {
  const tx = db.transaction(['sessions', 'steps'], 'readwrite'), steps = tx.objectStore('steps');
  let added = null;
  tx.objectStore('sessions').get(sessionId).onsuccess = ev => {
    const session = ev.target.result;
    if (!session || session.discardedAt || session.endedAt) return;
    const now = Date.now();
    for (const r of rows) steps.add({ ...r, sessionId, writtenAt: now });
    added = rows.length;
    if (status && JSON.stringify(status) !== JSON.stringify(session.terminal)) tx.objectStore('sessions').put({ ...session, terminal: status });
  };
  await txDone(tx);
  return added;
}
export function getAll(db, store) {
  return read(db, store, s => s.getAll());
}
export function getAllBySession(db, store, sessionId, options) {
  return read(db, store, s => s.index('session').getAll(sessionId), sessionId, options);
}
export function countBySession(db, store, sessionId) {
  return done(db.transaction(store).objectStore(store).index('session').count(sessionId));
}

// ---------- gzip ----------
const enc = new TextEncoder();
export async function gzip(str) {
  const bytes = typeof str === 'string' ? enc.encode(str) : str;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  const z = new Uint8Array(await new Response(stream).arrayBuffer());
  return { z, raw: bytes.length };
}
export async function gunzip(z) {
  const stream = new Blob([z]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}
const storedSize = (r) => (r.z ? r.z.byteLength : r.f ? r.f[2] : r.p ? r.zs || 0 : r.json ? r.json.length : r.text ? r.text.length : 0);

// ---------- shared payloads ----------
// A chunk or blob row normally carries its own gzip bytes in z. When two or more recordings hold the same tab at
// the same time the bytes are stored once in 'payloads' { id, z, raw, refs } and each recording's row carries
// p (the payload id) and zs (its stored size) instead. refs counts the rows that point at it; the payload goes
// when the last one does. Rows stay keyed by their own sessionId, so every lookup is still per recording.
// A finished recording's rows carry f: [file, offset, length, seed, crc] instead, once its bytes rest in its sealed file in the
// Origin Private File System (safe/store.js): the bytes are then stored once, outside IndexedDB.
async function zOf(db, row, store = null) {
  if (row.f) {
    try { return await readSafeBytes(row.sessionId, row.f); } catch (e) {
      // The recording may have been sealed again since this row was read (after a trim, or a restore): its file is
      // gone and the row now points into the new one. Read the row once more before calling the bytes unreadable.
      const now = store && await get(db, store, store === 'blobs' ? [row.sessionId, row.hash] : [row.sessionId, row.pageId, row.seq]);
      if (!now || (now.f && now.f[0] === row.f[0])) throw e;
      return zOf(db, now);
    }
  }
  if (row.z || !row.p) return row.z;
  const payload = await get(db, 'payloads', row.p);
  if (!payload?.z) throw new Error('Missing recording data.');
  return payload.z;
}
async function chunkText(db, c) {
  const z = await zOf(db, c, 'chunks2');
  return z ? gunzip(z) : (c.json || '[]');
}
async function blobText(db, b, missing) {
  const z = await zOf(db, b, 'blobs');
  return z ? gunzip(z) : (b.text ?? missing);
}
// Drops n references per payload id inside tx (which must include 'payloads'). Resolves with the bytes freed.
function releasePayloads(tx, counts) {
  const store = tx.objectStore('payloads');
  return Promise.all([...counts].map(([id, n]) => done(store.get(id)).then((payload) => {
    if (!payload) return 0;
    if (payload.refs - n > 0) { store.put({ ...payload, refs: payload.refs - n }); return 0; }
    store.delete(id);
    return payload.z ? payload.z.byteLength : 0;
  }))).then((freed) => freed.reduce((a, b) => a + b, 0));
}
function sameBytes(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
// Changes what a finished recording holds, before it is sealed. chunk(json) and blob(text) -> the new text or null;
// row(copy) -> whether it changed the copy. Bytes that cannot be read are left alone.
// output(rows): changes what commands printed, in place, and gives the changed rows.
async function rewriteRows(db, sessionId, { chunk, blob, row, output }) {
  const printed = (await getAllBySession(db, 'steps', sessionId)).filter((r) => isTerm(r) && r.op === 'out');
  const changed = new Map((printed.length ? await output(printed) : []).map((r) => [r.run + ' ' + r.n, r.z]));
  for (const [name, textOf, change] of [['chunks2', chunkText, chunk], ['blobs', blobText, blob]]) {
    const keys = await done(db.transaction(name).objectStore(name).index('session').getAllKeys(IDBKeyRange.only(sessionId)));
    for (const key of keys) {
      const old = await get(db, name, key);
      const text = old && await textOf(db, old, '').catch(() => null);
      const next = text ? change(text) : null;
      if (next == null) continue;
      const { z, raw } = await gzip(next);
      const tx = db.transaction(['sessions', name, 'payloads'], 'readwrite'), store = tx.objectStore(name);
      const [session, now] = await Promise.all([done(tx.objectStore('sessions').get(sessionId)), done(store.get(key))]);
      if (session && now) {
        const { p, zs, f, json, text: plain, ...rest } = now;
        store.put({ ...rest, z, raw });
        if (p) await releasePayloads(tx, new Map([[p, 1]]));
        tx.objectStore('sessions').put({ ...session, chunkLayoutRevision: crypto.randomUUID() });
      }
      await txDone(tx);
    }
  }
  const tx = db.transaction(['steps', 'tabs'], 'readwrite');
  for (const name of ['steps', 'tabs']) {
    tx.objectStore(name).index('session').openCursor(IDBKeyRange.only(sessionId)).onsuccess = ({ target: { result: c } }) => {
      if (!c) return;
      const next = structuredClone(c.value), z = name === 'steps' && isTerm(next) && next.op === 'out' ? changed.get(next.run + ' ' + next.n) : null;
      if (z) next.z = z;
      if (row(next) || z) c.update(next);
      c.continue();
    };
  }
  await txDone(tx);
}
const countRef = (counts, row) => { if (row?.p) counts.set(row.p, (counts.get(row.p) || 0) + 1); };

// Reference check for tests and diagnostics: every payload's refs equals the rows that point at it.
export async function auditPayloads(db) {
  const tx = db.transaction(['chunks2', 'blobs', 'payloads']);
  const [chunks, blobs, payloads] = await Promise.all(['chunks2', 'blobs', 'payloads'].map((n) => done(tx.objectStore(n).getAll())));
  const seen = new Map();
  for (const row of chunks.concat(blobs)) countRef(seen, row);
  const out = { payloads: payloads.length, bytes: 0, rows: 0, orphans: 0, missing: 0, mismatched: 0 };
  for (const p of payloads) {
    const n = seen.get(p.id) || 0;
    out.bytes += p.z ? p.z.byteLength : 0;
    out.rows += n;
    if (!n) out.orphans++; else if (n !== p.refs) out.mismatched++;
    seen.delete(p.id);
  }
  out.missing = seen.size;
  return out;
}

// ---------- recorder writes ----------
// One transaction per batch: when [sessionId, pageId, seq] is absent, put the chunk, add its steps and
// any blob not yet stored. Resolves after commit with { inserted, stored, raw, blobBytes, blobRaw }.
export async function writeChunk(db, chunk, steps, blobs, graceMs, blocked) {
  const tx = db.transaction(['sessions', 'chunks2', 'steps', 'blobs', 'replayPages'], 'readwrite');
  const result = { inserted: false, stored: 0, raw: 0, blobBytes: 0, blobRaw: 0 };
  const chunks = tx.objectStore('chunks2');
  const key = [chunk.sessionId, chunk.pageId, chunk.seq];
  tx.objectStore('sessions').get(chunk.sessionId).onsuccess = (event) => {
    const s = event.target.result;
    if (!s || blocked() || s.sealedAt || s.sourceRevision || (s.endedAt && Date.now() - s.endedAt >= graceMs)) return;
    result.accepted = true;
    chunks.getKey(key).onsuccess = (ev) => {
      if (ev.target.result === undefined) insert(s.indexedReplay);
    };
  };
  function insert(indexedReplay) {
    result.inserted = true;
    chunks.put(chunk);
    if (indexedReplay && chunk.n > 0) {
      const pages = tx.objectStore('replayPages');
      pages.get([chunk.sessionId, chunk.pageId]).onsuccess = (e) => {
        pages.put(extendReplayPage(e.target.result, chunk));
      };
    }
    result.stored = storedSize(chunk);
    result.raw = chunk.raw || 0;
    const st = tx.objectStore('steps');
    for (const s of steps || []) st.add(s);
    const bs = tx.objectStore('blobs');
    for (const b of blobs || []) {
      bs.getKey([b.sessionId, b.hash]).onsuccess = (e2) => {
        if (e2.target.result !== undefined) return;
        bs.put(b);
        result.blobBytes += storedSize(b);
        result.blobRaw += b.raw || 0;
      };
    }
  }
  await txDone(tx);
  return result;
}

// One batch from a tab that several recordings hold at once: compressed once, committed for every member in one
// transaction. members = [{ sessionId, steps, blocked, tabId? }]; chunk = { tabId, pageId, seq, t0, t1, n, full,
// checkpoint, raw, z } without a sessionId; blobs = [{ hash, z, raw }]. Each member is admitted on its own (the
// same rules as writeChunk) and deduplicated on its own [sessionId, pageId, seq] key. One member inserting gets
// the same inline row writeChunk writes; two or more share one payload. Resolves with a Map of sessionId ->
// { accepted, inserted, stored, raw, blobBytes, blobRaw }.
// A member may carry f ([file, offset, length, seed, crc]: where its chunk's bytes already are, see
// safe/store.js place) and blobF (a Map of hash -> such a place): its rows are then written with f and without
// bytes, and it takes no part in a shared payload. Members without them are written as before.
export async function writeSharedChunk(db, chunk, members, blobs, graceMs) {
  const tx = db.transaction(['sessions', 'chunks2', 'steps', 'blobs', 'replayPages', 'payloads'], 'readwrite');
  const committed = txDone(tx);
  const results = new Map();
  try {
    const store = (n) => tx.objectStore(n);
    const unique = [];
    for (const m of members || []) {
      if (!m || typeof m.sessionId !== 'string' || !m.sessionId || results.has(m.sessionId)) continue;
      results.set(m.sessionId, { accepted: false, inserted: false, stored: 0, raw: 0, blobBytes: 0, blobRaw: 0 });
      unique.push(m);
    }
    const admitted = (await Promise.all(unique.map(async (m) => {
      const [s, key] = await Promise.all([
        done(store('sessions').get(m.sessionId)),
        done(store('chunks2').getKey([m.sessionId, chunk.pageId, chunk.seq])),
      ]);
      if (!s || (m.blocked && m.blocked()) || s.sealedAt || s.sourceRevision || (s.endedAt && Date.now() - s.endedAt >= graceMs)) return null;
      const r = results.get(m.sessionId);
      r.accepted = true;
      if (key !== undefined) return null;
      r.inserted = true;
      return { m, s, r };
    }))).filter(Boolean);
    if (admitted.length) {
      const size = chunk.z ? chunk.z.byteLength : 0;
      // a member may know the tab under its own id (a replaced tab keeps the id each recording first saw)
      const own = (m) => ({ sessionId: m.sessionId, ...(Number.isInteger(m.tabId) ? { tabId: m.tabId } : {}) });
      let row = (m) => ({ ...chunk, ...own(m) });
      const { z, ...meta } = chunk;
      const inline = admitted.filter(({ m }) => !m.f).length;
      if (inline > 1) {
        const id = crypto.randomUUID();
        store('payloads').put({ id, z, raw: chunk.raw || 0, refs: inline });
        row = (m) => ({ ...meta, ...own(m), p: id, zs: size });
      }
      for (const { m, s, r } of admitted) {
        if (s.endedAt && s.cleaning) store('sessions').put({ ...s, cleaning: lateNote(s.cleaning) });
        const c = m.f ? { ...meta, ...own(m), f: m.f } : row(m);
        store('chunks2').put(c);
        if (s.indexedReplay && chunk.n > 0) {
          const pages = store('replayPages');
          pages.get([m.sessionId, chunk.pageId]).onsuccess = (e) => { pages.put(extendReplayPage(e.target.result, c)); };
        }
        r.stored = size;
        r.raw = chunk.raw || 0;
        for (const step of m.steps || []) store('steps').add({ ...step, sessionId: m.sessionId });
      }
      for (const b of blobs || []) {
        if (!b || typeof b.hash !== 'string' || !b.z) continue;
        const held = await Promise.all(admitted.map(({ m }) => done(store('blobs').get([m.sessionId, b.hash]))));
        const missing = admitted.filter((_, i) => !held[i]);
        const need = missing.filter(({ m }) => !m.blobF?.get(b.hash));
        for (const { m, r } of missing) {
          const f = m.blobF?.get(b.hash);
          if (!f) continue;
          store('blobs').put({ sessionId: m.sessionId, hash: b.hash, raw: b.raw || 0, f });
          r.blobBytes += b.z.byteLength;
          r.blobRaw += b.raw || 0;
        }
        if (!need.length) continue;
        // A member that already holds these exact bytes lends its stored copy, so nothing is written twice. The
        // hash is not cryptographic: the stored bytes must equal the incoming ones, or the copy is not lent.
        let id = null, size = b.z.byteLength;
        for (const h of held) {
          if (!h || (!h.z && !h.p)) continue;
          const payload = h.p ? await done(store('payloads').get(h.p)) : null;
          if (!sameBytes(payload ? payload.z : h.z, b.z)) continue;
          if (payload) {
            id = payload.id;
            store('payloads').put({ ...payload, refs: payload.refs + need.length });
          } else {
            id = crypto.randomUUID();
            const { z, ...rest } = h;
            store('payloads').put({ id, z, raw: h.raw || 0, refs: need.length + 1 });
            store('blobs').put({ ...rest, p: id, zs: z.byteLength });
          }
          break;
        }
        if (!id && need.length > 1) {
          id = crypto.randomUUID();
          store('payloads').put({ id, z: b.z, raw: b.raw || 0, refs: need.length });
        }
        for (const { m, r } of need) {
          store('blobs').put(id ? { sessionId: m.sessionId, hash: b.hash, raw: b.raw || 0, p: id, zs: size } : { sessionId: m.sessionId, hash: b.hash, z: b.z, raw: b.raw || 0 });
          r.blobBytes += size;
          r.blobRaw += b.raw || 0;
        }
      }
    }
    await committed;
  } catch (error) {
    try { tx.abort(); } catch (e) { /* already finished */ }
    // the transaction's own failure (a full disk) is the cause; a request made after it only reports "inactive"
    const cause = await committed.then(() => null, (e) => e);
    throw cause && cause.name !== 'AbortError' ? cause : error;
  }
  return results;
}

function extendReplayPage(page, c) {
  const firstFull = Math.min(page?.firstFull ?? Infinity, c.checkpoint ?? Infinity);
  const confirmed = (Number.isFinite(page?.firstFull) && !page.preliminary) || (Number.isFinite(c.checkpoint) && !c.preliminary);
  return {
    sessionId: c.sessionId, pageId: c.pageId, tabId: c.tabId, firstFull,
    ...(Number.isFinite(firstFull) && !confirmed && { preliminary: true }),
    t0: Math.min(page?.t0 ?? Infinity, c.t0), t1: Math.max(page?.t1 ?? -Infinity, c.t1),
  };
}

export async function hasBlob(db, sessionId, hash) {
  return (await done(db.transaction('blobs').objectStore('blobs').getKey([sessionId, hash]))) !== undefined;
}

// Exact byte and chunk accounting from the stores (used at Stop and after a SW restart).
export async function recount(db, sessionId) {
  const out = { bytesRaw: 0, bytesStored: 0, chunkCount: 0, blobCount: 0, tabChunks: new Map(), lastAt: 0 };
  const tx = db.transaction(['chunks2', 'chunks', 'blobs']);
  const each = (store, fn) => new Promise((resolve, reject) => {
    const req = tx.objectStore(store).index('session').openCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => { const c = req.result; if (!c) return resolve(); fn(c.value); c.continue(); };
    req.onerror = () => reject(req.error);
  });
  const tabInc = (id) => out.tabChunks.set(id, (out.tabChunks.get(id) || 0) + 1);
  await Promise.all([
    each('chunks2', (v) => { out.chunkCount++; out.bytesRaw += v.raw || 0; out.bytesStored += storedSize(v); tabInc(v.tabId); out.lastAt = Math.max(out.lastAt, v.t1 || 0); }),
    each('chunks', (v) => {
      out.chunkCount++;
      out.lastAt = Math.max(out.lastAt, v.t1 || 0);
      const n = JSON.stringify(v.events || []).length;
      out.bytesRaw += n; out.bytesStored += n; tabInc(v.tabId);
    }),
    each('blobs', (v) => { out.blobCount++; out.bytesRaw += v.raw || 0; out.bytesStored += storedSize(v); }),
  ]);
  return out;
}

export async function tabChunkCounts(db, sessionId, tabIds) {
  const tx = db.transaction(['chunks2']);
  const idx = tx.objectStore('chunks2').index('tab');
  const out = new Map();
  await Promise.all(tabIds.map(async (id) => out.set(id, await done(idx.count([sessionId, id])))));
  return out;
}

// ---------- read API (pages) ----------
export async function listSessions(db, options) {
  const all = await read(db, 'sessions', s => s.getAll(), null, options);
  return all.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

// Decompression streams run off the main thread: several in flight at once instead of one await per chunk
// (a 40-tab recording has thousands of chunks; one at a time took most of the viewer's open time).
const GUNZIP_PARALLEL = 16;
async function eachLimited(items, fn, n = GUNZIP_PARALLEL) {
  let i = 0;
  const worker = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

function parseEvents(text, blobs) {
  const events = JSON.parse(text);
  if (!blobs.size || !text.includes('\\u0000abx:')) return events;
  const prefix = rec().BLOB_PREFIX;
  const stack = [events];
  while (stack.length) {
    const item = stack.pop();
    for (const key of Object.keys(item)) {
      const value = item[key];
      if (value && typeof value === 'object') stack.push(value);
      else if (typeof value === 'string' && value.startsWith(prefix)) item[key] = blobs.get(value.slice(prefix.length)) ?? value;
    }
  }
  return events;
}

// Portable dump with gzip decoded and blob references resolved. Accepts v0.1 sessions.
// Progressive open (viewer): tabIds loads only those tabs' chunks (and only the blobs they reference), skipTabIds
// leaves tabs out; blobCache (a Map) keeps decoded blob text between the calls so nothing is read twice.
// whole keeps the page of a hidden conversation, for the recorder's own checks and never for a reader.
// asSaved keeps the times of what was saved after Stop (core/recording-end.js), for a file that holds the original.
export async function loadSession(db, id, { onProgress, tabIds = null, skipTabIds = null, blobCache = null, asSaved = false, whole = false } = {}) {
  const session = await get(db, 'sessions', id);
  if (!session) throw new Error('Session not found: ' + id);
  const want = tabIds ? new Set(tabIds) : null, skip = skipTabIds ? new Set(skipTabIds) : null;
  const keep = (c) => (!want || want.has(c.tabId)) && (!skip || !skip.has(c.tabId));
  const tabChunks = want || skip?.size ? (async () => {
    const idx = db.transaction('chunks2').objectStore('chunks2').index('tab');
    if (want) return (await Promise.all([...want].filter((t) => !skip?.has(t)).map((t) => done(idx.getAll([id, t]))))).flat();
    // Query the gaps between skipped tab keys, including chunks without a corresponding tab record.
    const keys = [[id], ...[...skip].map((t) => [id, t]).sort((a, b) => indexedDB.cmp(a, b)), [id + '\0']];
    return (await Promise.all(keys.slice(1).map((key, i) => done(idx.getAll(IDBKeyRange.bound(keys[i], key, true, true)))))).flat();
  })() : getAllBySession(db, 'chunks2', id);
  const [tabs, steps, legacy0, chunks0] = await Promise.all([
    getAllBySession(db, 'tabs', id),
    getAllBySession(db, 'steps', id),
    getAllBySession(db, 'chunks', id),
    tabChunks,
  ]);
  const legacy = legacy0.filter(keep), chunks2 = chunks0.filter(keep);
  const blobTexts = blobCache || new Map();
  // Whole session: every blob in one read. Some tabs: their chunks first, then just the blobs they reference.
  const blobRecs = want ? [] : (await getAllBySession(db, 'blobs', id)).filter((b) => !blobTexts.has(b.hash));
  const total = chunks2.length + blobRecs.length;
  let doneN = 0;
  const tick = () => { doneN++; if (onProgress && (doneN % 20 === 0 || doneN === total)) onProgress(total ? doneN / total : 1); };
  await eachLimited(blobRecs, async (b) => { blobTexts.set(b.hash, await blobText(db, b, '')); tick(); });
  const out = [];
  let pageSeq = new Map();
  for (const c of legacy) {
    const s = pageSeq.get(c.pageId) || 0;
    pageSeq.set(c.pageId, s + 1);
    out.push({ tabId: c.tabId, pageId: c.pageId, seq: s, t0: c.t0, t1: c.t1, events: c.events || [] });
  }
  const parse = (c, text) => out.push({ tabId: c.tabId, pageId: c.pageId, seq: c.seq, t0: c.t0, t1: c.t1, events: parseEvents(text, blobTexts) });
  const texts = want ? new Array(chunks2.length) : null;
  await eachLimited(chunks2, async (c, k) => {
    const text = await chunkText(db, c);
    if (texts) texts[k] = text; else parse(c, text);
    tick();
  });
  if (want) {
    const need = new Set();
    for (const t of texts) for (const h of rec().refsIn(t)) if (!blobTexts.has(h)) need.add(h);
    const store = db.transaction('blobs').objectStore('blobs');
    const recs = await Promise.all([...need].map((h) => done(store.get([id, h]))));
    await eachLimited(recs.filter(Boolean), async (b) => { blobTexts.set(b.hash, await blobText(db, b, '')); });
    chunks2.forEach((c, k) => { parse(c, texts[k]); texts[k] = null; });
  }
  out.sort((a, b) => a.t0 - b.t0 || (a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : a.seq - b.seq));
  steps.sort((a, b) => a.ts - b.ts);
  pageSeq = null;
  if (onProgress && !total) onProgress(1);
  const rows = { format: 'afr-session', version: 2, session, tabs, chunks: out, steps };
  const dump = whole ? rows : withoutHiddenChat(rows);
  return asSaved ? dump : settleDump(dump);
}
export async function loadReplaySteps(db, id) {
  const rows = replaySteps(await getAllBySession(db, 'steps', id));
  const candidates = rows.filter(s => bufferGap(s) && s.fromSeq === s.toSeq);
  if (!candidates.length) return rows;
  const confirmed = new Set();
  await eachLimited(candidates, async s => {
    const c = await get(db, 'chunks2', [id, s.pageId, s.fromSeq]);
    if (c?.n > 0 && c.tabId === s.tabId && c.t0 === s.from && c.t1 === s.to && !c.packed) confirmed.add(s);
  });
  return rows.filter(s => !confirmed.has(s));
}

export async function loadReplayIndex(db, session) {
  if (!session?.indexedReplay) return null;
  const stop = endOf(session), hidden = hiddenChatTab(session);
  const saved = (await getAllBySession(db, 'replayPages', session.id)).filter((p) => Number.isFinite(p.firstFull) && p.tabId !== hidden);
  const pages = saved.map((p) => settlePage(p, stop)), late = saved.some((p) => p.t1 > stop);
  if (!pages.length) return null;
  let start = Infinity, end = -Infinity;
  for (const p of pages) { start = Math.min(start, p.t0); end = Math.max(end, p.t1); }
  return { session, pages, start, end, ...(late && { late }) };
}

// Read together: a long recording has tens of thousands of small chunks, and one wait for each of them adds up to minutes.
const EVENT_ROWS = 32, EVENT_BYTES = 4 * 1024 * 1024;
export async function* replayEventChunks(db, sessionId, tabIds, from, to) {
  const end = endOf(await get(db, 'sessions', sessionId));
  let after = [sessionId];
  while (true) {
    const range = IDBKeyRange.bound(after, [sessionId, []], true, true);
    const rows = await done(db.transaction('chunks2').objectStore('chunks2').getAll(range, EVENT_ROWS));
    if (!rows.length) return;
    const wanted = rows.filter(c => tabIds.has(c.tabId) && Math.min(c.t1, end) >= from && Math.min(c.t0, end) <= to);
    for (let i = 0; i < wanted.length;) {
      let n = 1;
      for (let bytes = wanted[i].raw || EVENT_BYTES; i + n < wanted.length && (bytes += wanted[i + n].raw || EVENT_BYTES) <= EVENT_BYTES;) n++;
      const part = wanted.slice(i, i += n), texts = await Promise.all(part.map(c => chunkText(db, c)));
      for (const [k, c] of part.entries()) {
        yield { tabId: c.tabId, events: settleEvents(JSON.parse(texts[k]), end) };
        texts[k] = null;
      }
    }
    const last = rows.at(-1);
    after = [sessionId, last.pageId, last.seq];
  }
}

export async function* sopChunks(db, session, { search = false } = {}) {
  const id = session.id;
  const layout = async () => {
    const current = await get(db, 'sessions', id);
    if (!session.sourceRevision || current?.sourceRevision !== session.sourceRevision) {
      throw new Error('The recording is not finalized or has changed. Reopen it before copying or exporting the SOP.');
    }
    return current.chunkLayoutRevision;
  };
  const startLayout = await layout();
  let after = [id];
  const cache = new Map();
  let chars = 0;
  while (true) {
    const range = IDBKeyRange.bound(after, [id, []], true, true);
    const rows = await done(db.transaction('chunks2').objectStore('chunks2').getAll(range, 8));
    if (!rows.length) break;
    const batch = search && rows.reduce((n, c) => n + (c.raw || Infinity), 0) <= 2 * 1024 * 1024
      ? await Promise.all(rows.map(c => chunkText(db, c))) : null;
    for (const [i, c] of rows.entries()) {
      const text = batch ? batch[i] : await chunkText(db, c);
      const blobs = new Map();
      await eachLimited(rec().refsIn(text), async (hash) => {
        if (cache.has(hash)) return blobs.set(hash, cache.get(hash));
        const b = await get(db, 'blobs', [id, hash]);
        if (!b) throw new Error('Missing recording data. Cannot verify SOP name masking.');
        const value = await blobText(db, b, undefined);
        if (search && typeof value !== 'string') throw new Error('Missing recording data. Cannot verify SOP name masking.');
        blobs.set(hash, value);
        if (search && cache.size < 1024 && chars + value.length <= 4 * 1024 * 1024) {
          cache.set(hash, value);
          chars += value.length;
        }
      });
      yield { pageId: c.pageId, events: search ? parseEvents(text, blobs) : JSON.parse(rec().resolveJson(text, h => blobs.get(h))) };
      after = [id, c.pageId, c.seq];
    }
  }
  if (startLayout !== await layout()) {
    throw Object.assign(new Error('The recording was compacted while checking SOP privacy. Try again after compaction.'), { code: 'sop_layout_changed' });
  }
}

async function readPageWindow(db, p, from, to, end) {
  const at = Math.max(p.firstFull, Math.min(from, p.t1)), anchor = at >= end ? Infinity : at;
  const lower = [p.sessionId, p.pageId, -Infinity, -Infinity];
  const store = db.transaction('chunks2').objectStore('chunks2');
  const index = store.index('checkpoint');
  const range = IDBKeyRange.bound(lower, [p.sessionId, p.pageId, anchor, Infinity]);
  const cursor = index.keyPath.length >= 5 ? index.openKeyCursor(range, 'prev') : index.openCursor(range, 'prev');
  return new Promise((resolve, reject) => {
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) { resolve([]); return; }
      const [, , , seq, keyTime] = row.key;
      const t0 = keyTime ?? row.value?.t0;
      try {
        const between = IDBKeyRange.bound([p.sessionId, p.pageId, t0, seq], [p.sessionId, p.pageId, to, Infinity]);
        resolve(done(store.index('pageTime').getAll(between)));
      } catch (error) { reject(error); }
    };
  });
}

// A stylesheet, a picture or a font is written down when its bytes have come, seconds after the page that uses it. For a
// page that opened just before the end of a window they come after it, and without them an icon font shows the names of
// its icons.
const LATE_BYTES_MS = 15000;
const carriesBytes = ({ type, data }) => type === 5 && (data?.tag === 'abx-asset' && typeof data.payload?._data === 'string' || data?.tag === 'abx-style' && typeof data.payload?._cssText === 'string');

export async function loadReplayWindow(db, index, { from, to, tabIds }) {
  // the last window also holds what was saved after Stop
  const end = endOf(index.session), last = to >= end ? Infinity : to;
  const records = [];
  const ids = tabIds ? new Set(tabIds) : null;
  const pages = ids ? index.pages.filter((p) => ids.has(p.tabId)) : index.pages;
  await eachLimited(replayPagesAt(pages, from, to), async (p) => {
    const chunks = await readPageWindow(db, p, from, last, end);
    chunks.forEach((c, i) => { if (c.n > 0) records.push({ c, anchor: i === 0 }); });
    if (!chunks.length || !(p.t1 > last && p.firstFull > last - LATE_BYTES_MS)) return;
    const after = IDBKeyRange.bound([p.sessionId, p.pageId, last, Infinity], [p.sessionId, p.pageId, last + LATE_BYTES_MS, Infinity], true);
    for (const c of await done(db.transaction('chunks2').objectStore('chunks2').index('pageTime').getAll(after))) if (c.n > 0) records.push({ c, late: true });
  });
  const lateBytes = (e) => e.timestamp > last && e.timestamp <= last + LATE_BYTES_MS && carriesBytes(e);
  const need = new Set();
  let bytes = 0;
  await eachLimited(records, async (row) => {
    const c = row.c;
    bytes += storedSize(c);
    row.text = await chunkText(db, c);
    if (row.late) row.text = row.text.includes('"abx-') ? JSON.stringify(JSON.parse(row.text).filter(lateBytes)) : '[]';
    for (const h of rec().refsIn(row.text)) need.add(h);
  });
  const blobs = new Map();
  await eachLimited([...need], async (hash) => {
    const b = await get(db, 'blobs', [index.session.id, hash]);
    if (!b) return;
    bytes += storedSize(b);
    blobs.set(hash, await blobText(db, b, ''));
  });
  let extraReads = 0;
  const chunks = [];
  await eachLimited(records, async ({ c, text, anchor, late }) => {
    let events = parseEvents(text, blobs);
    if (anchor) {
      events = fromCheckpoint(events, c.checkpoint);
      if (events[0]?.type === 2) {
        const store = db.transaction('chunks2').objectStore('chunks2');
        const range = IDBKeyRange.bound([c.sessionId, c.pageId, -Infinity, -Infinity], [c.sessionId, c.pageId, c.t0, c.seq], false, true);
        const prev = (await done(store.index('pageTime').openCursor(range, 'prev')))?.value;
        if (prev) {
          extraReads++;
          bytes += storedSize(prev);
          const prior = JSON.parse(await chunkText(db, prev));
          const meta = prior.findLast((e) => e.type === 4 || e.type === 2);
          if (meta?.type === 4) events.unshift(meta);
        }
      }
    }
    events = settleEvents(events.filter((e) => e.timestamp <= last || lateBytes(e)).map((e) => (e.timestamp > last ? { ...e, timestamp: last } : e)), end);
    if (late && !events.length) return;
    chunks.push({ tabId: c.tabId, pageId: c.pageId, seq: c.seq, t0: events[0]?.timestamp ?? Math.min(c.t0, end), t1: Math.min(c.t1, to), events });
  });
  chunks.sort((a, b) => a.t0 - b.t0 || a.seq - b.seq);
  return { chunks, reads: records.length + extraReads, blobReads: need.size, bytes };
}

// The settings a recording may carry in a file, and so take from one: an allow-list of values that change only what
// is drawn, never how a replay frame is sandboxed (that is fixed: allow-same-origin, no scripts). Everything else
// in a file's settings is dropped.
const PORTABLE_SETTINGS = { recordCanvas: (v) => v === true };
function portableSettings(settings) {
  const out = {};
  for (const [k, ok] of Object.entries(PORTABLE_SETTINGS)) if (settings && ok(settings[k])) out[k] = settings[k];
  return Object.keys(out).length ? out : null;
}
// A record made with a key stays marked keyed (an agent caller then needs the key, and the file holds none), and its
// keyTag (proof of the key under this browser's secret) stays behind: a tag in a file proves nothing.
function portableSession(session) {
  const { typed, settings, pageBlur, pageDetections, openedAt, indexedReplay, sourceRevision, earlierRevisions, priorRevision, chunkLayoutRevision, pendingScreenTrim, ...copy } = withoutAuthority(session);
  const kept = portableSettings(settings);
  if (kept) copy.settings = kept;
  if (copy.agents) copy.agents = storedAgents(protectedAgents(copy.agents));
  const by = session?.startedBy;
  if (by && typeof by === 'object' && copy.startedBy && typeof copy.startedBy === 'object') {
    const { keyTag, ...rest } = copy.startedBy;
    copy.startedBy = (by.callerKey || by.keyed === true) ? { ...rest, keyed: true } : rest;
  }
  return copy;
}

// A recording as a file holds it: no authority field in any row (core/authority.js), no device-only state.
export function portableDump(dump) {
  const steps = withoutAuthority((dump.steps || []).map(s => protectedStep(s)));
  if (dump.session?.codeHidden || dump.session?.chatHidden) for (const s of steps) delete s.change;
  return { ...dump, session: portableSession(dump.session), tabs: withoutAuthority(dump.tabs || []), steps };
}

export async function dumpSession(db, id) {
  return portableDump(await loadSession(db, id, { asSaved: true }));
}

// Imports a version 1 or 2 dump; returns the new session id (a fresh id when it already exists).
export async function importDump(db, dump) {
  if (!dump || dump.format !== 'afr-session' || ![1, 2].includes(dump.version)) throw new Error('Not an Offview session file');
  if (!dump.session || typeof dump.session !== 'object' || !Array.isArray(dump.chunks)) throw new Error('Session file is incomplete');
  let id = String(dump.session.id || 'import');
  // never the id of a recording whose delete is still owed (core/purges.js): finishing it would take this one too
  if (await get(db, 'sessions', id) || await purgeOwed(id)) id = id + '-' + Date.now().toString(36);
  const seqs = new Map();
  let bytesRaw = 0;
  let bytesStored = 0;
  const records = [];
  for (const c of dump.chunks) {
    if (!c || !Array.isArray(c.events)) continue;
    const tabId = Number(c.tabId) || 0;
    const pageId = String(c.pageId || 'p' + tabId);
    const seq = Number.isInteger(c.seq) ? c.seq : (seqs.get(pageId) || 0);
    seqs.set(pageId, Math.max(seqs.get(pageId) || 0, seq + 1));
    const json = JSON.stringify(c.events);
    const { z, raw } = await gzip(json);
    bytesRaw += raw;
    bytesStored += z.byteLength;
    const snapshots = c.events.filter((e) => e && e.type === 2);
    const full = snapshots.length, checkpoint = snapshots[0]?.timestamp;
    const t0 = c.t0 ?? (c.events[0] && c.events[0].timestamp) ?? 0;
    const t1 = c.t1 ?? (c.events.length && c.events[c.events.length - 1].timestamp) ?? t0;
    records.push({ sessionId: id, tabId, pageId, seq, t0, t1, n: c.events.length, full, checkpoint, raw, z });
  }
  // a file grants nothing: authority fields in it are ignored
  const tabs = withoutAuthority((Array.isArray(dump.tabs) ? dump.tabs : []).filter((t) => t && t.tabId != null));
  const steps = withoutAuthority((Array.isArray(dump.steps) ? dump.steps : []).filter((s) => s && typeof s.ts === 'number'));
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 8.64e15 ? v : null);
  let first = Infinity, last = -Infinity;
  const pages = new Map();
  for (const r of records) {
    if (num(r.t0)) first = Math.min(first, r.t0);
    if (num(r.t1)) last = Math.max(last, r.t1);
    if (r.n) pages.set(r.pageId, extendReplayPage(pages.get(r.pageId), r));
  }
  const startedAt = num(dump.session.startedAt) ?? (Number.isFinite(first) ? first : Date.now());
  const endedAt = Math.max(startedAt, num(dump.session.endedAt) ?? (Number.isFinite(last) ? last : startedAt));
  const session = Object.assign(portableSession(dump.session), {
    id, version: 2, indexedReplay: true, sourceRevision: crypto.randomUUID(), sealedAt: Date.now(),
    imported: true, importedAt: Date.now(), startedAt, endedAt, startsClear: true, // blur is off at first (core/studio-page.js blurOn)
    name: typeof dump.session.name === 'string' ? dump.session.name.slice(0, 200) : 'Imported session',
    keep: !!dump.session.keep, autoName: false,
    bytesRaw, bytesStored, chunkCount: records.length, stepCount: steps.filter(s => !isTerm(s)).length, stepsShown: countSteps(steps, dump.session), tabCount: tabs.length,
  });
  const tx = db.transaction(['sessions', 'chunks2', 'tabs', 'steps', 'replayPages', 'siteIcons'], 'readwrite');
  const pack = storeIcons(tx, id);
  tx.objectStore('sessions').add(pack('sessions', session));
  for (const r of records) tx.objectStore('chunks2').put(r);
  for (const p of pages.values()) tx.objectStore('replayPages').put(p);
  for (const t of tabs) tx.objectStore('tabs').put(pack('tabs', { ...t, sessionId: id }));
  for (const s of steps) { const v = Object.assign({}, s, { sessionId: id }); delete v.id; tx.objectStore('steps').add(v); }
  await txDone(tx);
  return id;
}

function deleteWhere(tx, store, sessionId, pred) {
  return new Promise((resolve, reject) => {
    let freed = 0;
    const shared = new Map();
    const req = tx.objectStore(store).index('session').openCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve(shared.size ? releasePayloads(tx, shared).then((n) => freed + n) : freed);
      if (!pred || pred(c.value)) {
        // a shared row frees bytes only when it was the last one pointing at its payload
        if (c.value.p) countRef(shared, c.value);
        else freed += storedSize(c.value) || (c.value.events ? JSON.stringify(c.value.events).length : 0);
        c.delete();
      }
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

// ---------- compaction (after Stop) ----------
// Each page's small batches merge into a few large gzip records: a new pack starts at a batch that
// holds a full snapshot (so range trims keep their granularity) or once a pack passes PACK_RAW bytes.
// Fewer records means less per-record and index overhead on disk, and one gzip stream per pack
// compresses far better than many tiny ones. Runs only on stopped sessions: during a recording a
// resent batch is deduplicated by its [sessionId, pageId, seq] key, which packing would hide.
export const PACK_RAW = 8 * 1024 * 1024;

export function planPacks(chunks, maxRaw = PACK_RAW) {
  const sorted = chunks.slice().sort((a, b) => a.seq - b.seq);
  const packs = [];
  let cur = null;
  for (const c of sorted) {
    if (!cur || (c.full > 0 && cur.length) || cur.raw + (c.raw || 0) > maxRaw) { cur = []; cur.raw = 0; packs.push(cur); }
    cur.push(c);
    cur.raw += c.raw || 0;
  }
  return packs.filter((p) => p.length > 1);
}

function pageKeyRange(sessionId, pageId) {
  return IDBKeyRange.bound([sessionId, pageId, -Infinity], [sessionId, pageId, Infinity]);
}

// place (optional): async (row without bytes, z) -> [file, offset, length, seed, crc]. With it a pack's bytes are
// written where it says and the pack's row points at them, and rows that point at a file are packed too.
export async function compactSession(db, sessionId, { place = null } = {}) {
  const sealed = await editSessionRecord(db, sessionId, 'sessions', sessionId, (s) => {
    if (!s.endedAt || Date.now() - s.endedAt < CHUNK_GRACE_MS) return null;
    return { ...s, sealedAt: s.sealedAt || Date.now() };
  });
  if (!sealed) return null;
  const keys = await done(db.transaction('chunks2').objectStore('chunks2').index('session').getAllKeys(IDBKeyRange.only(sessionId)));
  const pages = [...new Set(keys.map((k) => k[1]))];
  const out = { recordsBefore: keys.length, recordsAfter: keys.length, storedBefore: 0, storedAfter: 0 };
  for (const pageId of pages) {
    const chunks = await done(db.transaction('chunks2').objectStore('chunks2').getAll(pageKeyRange(sessionId, pageId)));
    for (const c of chunks) out.storedBefore += storedSize(c);
    out.storedAfter += chunks.reduce((a, c) => a + storedSize(c), 0);
    // a shared row stays as it is (its bytes belong to every recording that points at them), and a pack never
    // spans one, so a page's records keep their order
    const runs = [[]];
    for (const c of chunks.slice().sort((a, b) => a.seq - b.seq)) { if (c.p) runs.push([]); else runs[runs.length - 1].push(c); }
    for (const pack of runs.flatMap((run) => planPacks(run.filter((c) => c.z || (place && c.f))))) {
      const parts = [];
      let unread = false;
      for (const c of pack) {
        // a row whose file cannot be read stays as it is, for the damage check to deal with
        const zc = c.z || await zOf(db, c, 'chunks2').catch(() => null);
        if (!zc) { unread = true; break; }
        const json = (await gunzip(zc)).trim();
        const inner = json.slice(1, -1).trim();
        if (inner) parts.push(inner);
      }
      if (unread) continue;
      const { z, raw } = await gzip('[' + parts.join(',') + ']');
      const first = pack[0], last = pack[pack.length - 1];
      const merged = {
        sessionId, tabId: first.tabId, pageId, seq: first.seq,
        t0: Math.min(...pack.map((c) => c.t0 || Infinity)), t1: Math.max(...pack.map((c) => c.t1 || 0)),
        n: pack.reduce((a, c) => a + (c.n || 0), 0), full: pack.reduce((a, c) => a + (c.full || 0), 0),
        checkpoint: first.checkpoint, raw, packed: [first.seq, last.seq], parts: pack.length,
      };
      if (place) {
        try { merged.f = await place(merged, z); } catch (e) {
          if (!(await get(db, 'sessions', sessionId))) { out.gone = true; return out; }
          throw e;
        }
      } else merged.z = z;
      // the pack lands only if the session still exists, so a delete that won the race is never undone
      const tx = db.transaction(['sessions', 'chunks2'], 'readwrite');
      const st = tx.objectStore('chunks2');
      const sessions = tx.objectStore('sessions');
      const alive = sessions.get(sessionId);
      alive.onsuccess = () => {
        if (alive.result === undefined) { tx.abort(); return; }
        for (const c of pack) if (c.seq !== first.seq) st.delete([sessionId, pageId, c.seq]);
        st.put(merged);
        sessions.put({ ...alive.result, chunkLayoutRevision: crypto.randomUUID() });
      };
      try { await txDone(tx); } catch (e) { if (alive.result === undefined) { out.gone = true; return out; } throw e; }
      out.recordsAfter -= pack.length - 1;
      out.storedAfter += storedSize(merged) - pack.reduce((a, c) => a + storedSize(c), 0);
    }
  }
  return out;
}

// Real delete of a session and everything it owns. Returns { freedBytes }.
export async function deleteSession(db, sessionId) {
  const owner = await videoSpoolOwner(sessionId);
  return withVideoSpoolOwner(owner, 'exclusive', async () => {
    await purgeVideoStaging(owner);
    // the copy outside IndexedDB goes first, so a recording deleted here can never be restored from it
    await removeRecording(sessionId);
    return deleteSessionRows(db, sessionId);
  });
}

async function deleteSessionRows(db, sessionId) {
  const s = await get(db, 'sessions', sessionId);
  const screen = await openScreenDB();
  const stores = ['sessions', 'chunks', 'chunks2', 'blobs', 'steps', 'tabs', 'abxEchoKeys', 'replayPages', 'payloads', 'siteIcons'];
  try {
    const screenBytes = await deleteSessionScreens(screen, sessionId);
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore('sessions').delete(sessionId);
    tx.objectStore('abxEchoKeys').delete(sessionId);
    const [counted] = await Promise.all([
      Promise.all(['chunks', 'chunks2', 'blobs', 'steps', 'tabs', 'replayPages'].map((n) => deleteWhere(tx, n, sessionId, n === 'steps' || n === 'tabs' || n === 'replayPages' ? null : () => true))),
      deleteWhere(tx, 'siteIcons', sessionId),
      txDone(tx),
    ]);
    if (await countSessionScreens(screen, sessionId)) throw new Error('Screen video was not fully deleted');
    const measured = counted[0] + counted[1] + counted[2];
    return { freedBytes: (measured || (s && s.bytesStored) || 0) + screenBytes };
  } finally { screen.close(); }
}

const trimCheckpoint = async (db, c) => {
  if (Number.isFinite(c.checkpoint)) return c.checkpoint;
  if (c.full === 0) return Infinity;
  return JSON.parse(await chunkText(db, c)).find(e => e?.type === 2)?.timestamp ?? Infinity;
};

// Trim. dropIdleTabs removes tabs without interaction steps; range keeps, per page, the
// last full snapshot at or before 'from' through 'to'. Returns { freedBytes, droppedTabs, droppedChunks }.
export async function trimSession(db, sessionId, { dropIdleTabs = false, range = null } = {}) {
  if (!range && !dropIdleTabs) return { freedBytes: 0, droppedTabs: [], droppedChunks: 0 };
  const [tabs, steps] = range && dropIdleTabs ? await Promise.all(['tabs', 'steps'].map(store => getAllBySession(db, store, sessionId))) : [[], []];
  let droppedTabs = idleTabIds(tabs, steps);
  const drop = new Set(droppedTabs);
  let droppedChunks = 0;
  const chunks = range ? await getAllBySession(db, 'chunks2', sessionId) : [];
  const chunkKey = c => [c.sessionId, c.pageId, c.seq];
  let keys = new Set();
  // a range that reaches the end keeps what was saved after Stop
  const until = !range || range.to >= endOf(await get(db, 'sessions', sessionId)) ? Infinity : range.to;
  if (range) {
    const meta = [];
    for (const c of chunks) if (!drop.has(c.tabId)) {
      meta.push({ key: chunkKey(c), pageId: c.pageId, seq: c.seq, t0: c.t0, checkpoint: await trimCheckpoint(db, c) });
    }
    keys = new Set(planRangeTrim(meta, range.from, until).map(k => JSON.stringify(k)));
  }
  const remove = c => drop.has(c.tabId) || keys.has(JSON.stringify(chunkKey(c)));
  const terminal = range && await cutTerminal(await getAllBySession(db, 'steps', sessionId), { from: range.from, to: until });
  const tx = db.transaction(['sessions', 'chunks', 'chunks2', 'steps', 'tabs', 'replayPages', 'payloads'], 'readwrite');
  const committed = txDone(tx);
  try {
    if (!range) {
      const records = await Promise.all(['tabs', 'steps'].map(store => done(tx.objectStore(store).index('session').getAll(sessionId))));
      droppedTabs = idleTabIds(...records);
      if (!droppedTabs.length) { await committed; return { freedBytes: 0, droppedTabs, droppedChunks }; }
      for (const id of droppedTabs) drop.add(id);
    }
    const edited = markSourceEdited(tx, sessionId, range ? { trim: range, pendingScreenTrim: range } : {});
    let rangeBytes = 0;
    const shared = new Map();
    for (const c of chunks) if (remove(c)) {
      tx.objectStore('chunks2').delete(chunkKey(c));
      droppedChunks++;
      if (c.p) countRef(shared, c); else rangeBytes += storedSize(c);
    }
    if (shared.size) rangeBytes += await releasePayloads(tx, shared);
    const rebuild = Promise.all([edited, deleteWhere(tx, 'replayPages', sessionId, range ? null : v => drop.has(v.tabId))]).then(([session]) => {
      if (!range || !session?.indexedReplay) return;
      const pages = new Map();
      for (const c of chunks) if (c.n > 0 && !remove(c)) {
        pages.set(c.pageId, extendReplayPage(pages.get(c.pageId), c));
      }
      const store = tx.objectStore('replayPages');
      for (const p of pages.values()) store.put(p);
    });
    const [legacy, modern] = await Promise.all([
      drop.size ? deleteWhere(tx, 'chunks', sessionId, v => drop.has(v.tabId)) : 0,
      range ? rangeBytes : deleteWhere(tx, 'chunks2', sessionId, v => {
        if (!drop.has(v.tabId)) return false;
        droppedChunks++;
        return true;
      }),
      deleteWhere(tx, 'steps', sessionId, v => isTerm(v) ? !!terminal && !terminal.keep(v) : drop.has(v.tabId) || !!range && (v.ts < range.from || v.ts > (v.kind === 'chat' ? range.to : until)))
        .then(n => { for (const row of terminal?.add || []) tx.objectStore('steps').add(row); return n; }),
      drop.size ? deleteWhere(tx, 'tabs', sessionId, v => drop.has(v.tabId)) : 0,
      rebuild, committed,
    ]);
    return { freedBytes: legacy + modern, droppedTabs, droppedChunks };
  } catch (error) {
    try { tx.abort(); } catch (e) { /* already finished */ }
    await committed.catch(() => {});
    throw error;
  }
}
