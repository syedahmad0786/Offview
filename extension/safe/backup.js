// "Back up finished recordings to a folder" (Settings, off by default): a further copy of every sealed recording
// file (safe/files.js) in a folder the native bridge keeps (agent/backup.mjs), for people who want safety over
// space. It is the mirror of safe/store.js; the engine calls it and never waits for it.
//   copied    only the sealed file s-<gen>.abx and m.abx of a recording, byte for byte: what the recorder already
//             redacted and stored. Nothing from IndexedDB or chrome.storage is ever sent (no typed-text key, no
//             caller key). Each file goes in chunks, and the host's size and CRC-32 of the whole file must match.
//   owed      while the bridge is away, what is owed (puts and removes, by folder name) waits in chrome.storage.local
//             (abxBackupOwed) and is settled on the next connect and after every reconcile. Removes go first, and
//             a recording owed a removal is never restored: a deleted recording does not come back from a backup.
//   restore   on connect, a recording in the folder that is in neither the Origin Private File System nor IndexedDB
//             is pulled back into the former (kept only when its sealed file reads back whole) and restored.
//   trims     a trim is noted here before it is made and stays noted until a file sealed after it is in the
//             folder: a file in the folder that is older than a trim is restored with that trim applied again, so
//             what the person cut out does not come back from the backup either.
// The switch (abxBackup: { enabled }) is written only by the service worker, on a message from Settings.
import { recordingDirs, safeRoot, openFile, writeFile, removeFile, listRecording, safeName } from './files.js';
import { scan, crc32 } from '../core/safe-format.js';
import { CATALOG_KEY } from './store.js';

export const BACKUP_KEY = 'abxBackup';
export const OWED_KEY = 'abxBackupOwed';
export const STATE_KEY = 'abxBackupState';
export const PUT_CHUNK = 4 * 1024 * 1024;
export const GET_CHUNK = 512 * 1024;
const META = 'm.abx';
const SEALED = /^s-[a-z0-9]{6,24}\.abx$/;
const DIR = /^r-[a-f0-9]{64}$/;

const toB64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (text) => {
  const s = atob(text || '');
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};
const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

export function createBackup({ bridge, storage = chrome.storage.local, log = () => {}, db = null, safe = () => null }) {
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const warn = (what) => (e) => { log('backup.error', { what, message: String(e?.message || e).slice(0, 200) }); return null; };
  const read = async (key, fallback) => { try { return (await storage.get(key))[key] ?? fallback; } catch (e) { return fallback; } };
  // missing or unreadable means off
  const enabled = async () => { const v = await read(BACKUP_KEY, null); return !!v && typeof v === 'object' && v.enabled === true; };
  // trims: { [folder name]: [{ trim, file }] }, file being the first sealed file that holds the trim (null until then)
  const owedNow = async () => { const o = await read(OWED_KEY, null); return { puts: { ...(o?.puts || {}) }, removes: { ...(o?.removes || {}) }, trims: { ...(o?.trims || {}) }, active: !!o?.active }; };
  const stateNow = async () => { const s = await read(STATE_KEY, null); return { dirs: { ...(s?.dirs || {}) }, dir: s?.dir || null, error: s?.error || null, at: s?.at || 0, last: s?.last || null }; };
  const save = (key, value) => storage.set({ [key]: value }).catch(warn('storage'));
  // read-modify-write of the owed list and the state, one at a time, so a remove noted meanwhile is never lost
  let edits = Promise.resolve();
  // strict: a failed write rejects (a delete or a trim must not go ahead here unless it is noted)
  function edit(key, now, fn, strict = false) {
    const p = edits.then(async () => {
      const v = await now();
      const was = JSON.stringify(v);
      fn(v);
      if (JSON.stringify(v) !== was) await (strict ? storage.set({ [key]: v }) : save(key, v));
      return v;
    });
    edits = p.catch(() => {});
    return p;
  }
  const editOwed = (fn, strict) => edit(OWED_KEY, owedNow, fn, strict);
  const after = (file) => (t) => !t.file || t.file > file;
  const editState = (fn) => edit(STATE_KEY, stateNow, fn);
  const up = () => !!bridge?.connected();
  const call = (op, args) => bridge.call(op, args);

  const opfsDir = async (name, create = false) => {
    const root = await safeRoot(create);
    if (!root) return null;
    try { return await root.getDirectoryHandle(name, create ? { create: true } : undefined); } catch (e) { if (e?.name === 'NotFoundError') return null; throw e; }
  };
  const hostFiles = (listing, name) => listing.dirs.find((d) => d.name === name)?.files || [];

  // One file of a recording to the folder, in chunks. Resolves with { size, crc }, or null when it is gone here.
  async function putFile(dirName, name) {
    const dir = await opfsDir(dirName);
    const file = dir && await openFile(dir, name);
    if (!file) return null;
    let crc = 0, offset = 0;
    do {
      const bytes = await file.read(offset, Math.min(PUT_CHUNK, file.size - offset));
      crc = crc32(bytes, crc);
      await call('put', { dir: dirName, file: name, offset, data: toB64(bytes) });
      offset += bytes.length;
      if (!bytes.length) break;
    } while (offset < file.size);
    const got = await call('commit', { dir: dirName, file: name, size: offset, crc });
    if (!got.ok || got.size !== file.size || got.crc !== crc) throw new Error('The backup copy did not match (' + name + ')');
    return { size: offset, crc };
  }

  // A recording's folder brought to what is here: its sealed file and m.abx, and nothing older.
  async function upload(dirName, file, listing) {
    const there = hostFiles(listing, dirName);
    const st = await stateNow();
    const was = st.dirs[dirName] || {};
    let sealed = was.file === file && there.some((f) => f.name === file && f.size === was.size) ? { size: was.size, crc: was.crc } : null;
    let wrote = 0;
    const t0 = Date.now();
    if (!sealed) { sealed = await putFile(dirName, file); if (!sealed) return false; wrote += sealed.size; }
    const dir = await opfsDir(dirName);
    const metaHere = dir && await openFile(dir, META);
    let meta = null;
    if (metaHere) {
      const bytes = await metaHere.read(0, metaHere.size);
      const c = crc32(bytes);
      const hostMeta = there.find((f) => f.name === META);
      meta = was.meta && was.meta.crc === c && hostMeta?.size === bytes.length ? was.meta : await putFile(dirName, META);
      if (meta !== was.meta && meta) wrote += meta.size;
    } else if (there.some((f) => f.name === META)) await call('remove', { dir: dirName, file: META });
    for (const f of there) if (SEALED.test(f.name) && f.name !== file) await call('remove', { dir: dirName, file: f.name });
    await editState((s) => { s.dirs[dirName] = { file, size: sealed.size, crc: sealed.crc, meta, at: Date.now(), ms: wrote ? Date.now() - t0 : was.ms ?? null }; s.error = null; });
    // a trim this file holds is no longer owed to the folder
    await editOwed((o) => {
      delete o.puts[dirName];
      const left = (o.trims[dirName] || []).filter(after(file));
      if (left.length) o.trims[dirName] = left; else delete o.trims[dirName];
    });
    if (wrote) log('backup.put', { bytes: wrote, ms: Date.now() - t0 });
    return true;
  }

  async function removeNow(dirName) {
    await call('remove', { dir: dirName });
    await editOwed((o) => { delete o.removes[dirName]; delete o.puts[dirName]; delete o.trims[dirName]; });
    await editState((s) => { delete s.dirs[dirName]; });
    log('backup.removed', {});
  }

  // Every sealed recording, from the engine's catalog (ids never leave the browser; only their hashed names do).
  async function catalogEntries() {
    const cat = await read(CATALOG_KEY, {});
    const out = [];
    for (const [id, e] of Object.entries(cat || {})) if (e?.file) out.push({ id, dirName: await safeName(id), file: e.file });
    return out;
  }
  async function sessionsByDir() {
    const map = new Map();
    if (!db) return map;
    const d = await db();
    for (const s of await done(d.transaction('sessions').objectStore('sessions').getAll())) map.set(await safeName(s.id), s);
    return map;
  }

  // A recording in the folder and in neither store here, nor owed a removal: pulled back, checked, restored.
  async function pull(name, files) {
    const sealed = files.filter((f) => SEALED.test(f.name)).sort((a, b) => (a.name < b.name ? 1 : -1))[0];
    if (!sealed) return null;
    const dir = await opfsDir(name, true);
    const fetchFile = async (file) => {
      let crc = 0, size = -1;
      const bytes = await writeFile(dir, file, (async function* () {
        for (let offset = 0; size < 0 || offset < size;) {
          const got = await call('get', { dir: name, file, offset, length: GET_CHUNK });
          size = got.size;
          const part = fromB64(got.data);
          if (!part.length && offset < size) throw new Error('The backup file ended early');
          crc = crc32(part, crc);
          offset += part.length;
          yield part;
        }
      })());
      const host = await call('stat', { dir: name, file });
      if (bytes !== host.size || crc !== host.crc) throw new Error('The backup file changed while it was read');
      const opened = await openFile(dir, file);
      const summary = opened && await scan(opened.read, opened.size, () => {});
      return { whole: !!summary?.ended && !summary.damaged, size: bytes, crc };
    };
    try {
      const s = await fetchFile(sealed.name);
      if (!s.whole) throw new Error('The backup file does not read back whole');
      let meta = null;
      if (files.some((f) => f.name === META)) {
        meta = await fetchFile(META).catch(() => null);
        if (!meta?.whole) { await removeFile(dir, META); meta = null; }
      }
      await editState((st) => { st.dirs[name] = { file: sealed.name, size: s.size, crc: s.crc, meta: meta && { size: meta.size, crc: meta.crc }, at: Date.now() }; });
      return sealed.name;
    } catch (e) {
      warn('pull')(e);
      const root = await safeRoot();
      await root?.removeEntry(name, { recursive: true }).catch(() => {});
      return null;
    }
  }

  async function restore(listing, owed) {
    const here = new Set((await recordingDirs()).map((d) => d.name));
    const rows = await sessionsByDir();
    let pulled = 0;
    const trims = {};
    for (const { name, files } of listing.dirs) {
      if (!DIR.test(name) || here.has(name) || rows.has(name) || name in owed.removes) continue;
      const file = await pull(name, files);
      if (!file) continue;
      pulled++;
      // trims made here after that file was sealed: the folder's copy is older than them
      const later = (owed.trims[name] || []).filter(after(file)).map((t) => t.trim);
      if (later.length) trims[name] = later;
    }
    if (!pulled) return [];
    const got = (await safe()?.restoreMissing({ trims })) || [];
    log('backup.restored', { pulled, restored: got.length });
    return got;
  }

  // Everything owed, settled: removes first, then (switch on) restore on connect, then copies of every sealed recording.
  async function settle({ entries = null, restoring = false } = {}) {
    const on = await enabled();
    if (!up()) {
      if (on && entries) await editOwed((o) => { for (const e of entries) if (!o.puts[e.dirName]) o.puts[e.dirName] = e.file; });
      return;
    }
    let owed = await owedNow();
    for (const dirName of Object.keys(owed.removes)) await removeNow(dirName).catch(warn('remove'));
    if (!on) return;
    owed = await owedNow();
    const info = await call('info').catch(warn('info'));
    if (info) await editState((s) => { s.dir = info.dir; s.last = { recordings: info.recordings, bytes: info.bytes }; });
    let listing = await call('list');
    if (restoring) { await restore(listing, owed); listing = await call('list'); }
    const list = entries || await catalogEntries();
    const wanted = new Set(list.map((e) => e.dirName));
    for (const e of list) await upload(e.dirName, e.file, listing).catch((err) => { warn('put')(err); return editState((s) => { s.error = String(err?.message || err).slice(0, 200); }); });
    // a recording discarded here (Undo still possible) has no copy in the folder either
    const extra = listing.dirs.filter((d) => !wanted.has(d.name));
    if (extra.length) {
      const rows = await sessionsByDir().catch(() => new Map());
      for (const d of extra) if (rows.get(d.name)?.discardedAt) await removeNow(d.name).catch(warn('remove'));
    }
    const after = await call('info').catch(() => null);
    await editState((s) => { if (after) { s.dir = after.dir; s.last = { recordings: after.recordings, bytes: after.bytes }; } s.at = Date.now(); });
  }

  bridge?.onConnect?.(() => serial(() => settle({ restoring: true })).catch(warn('connect')));

  return {
    sealed: async (id, dirName, file) => {
      // Every trim noted before this seal is in this file (the engine seals and trims one at a time). Queued
      // before anything is awaited, so a trim noted right after cannot be taken for one of them.
      const stamped = editOwed((o) => { for (const t of o.trims[dirName] || []) t.file ||= file; }).catch(warn('trims'));
      if (!(await enabled())) return;
      await stamped;
      if (!up()) { await editOwed((o) => { o.puts[dirName] = file; }); return; }
      return serial(async () => upload(dirName, file, await call('list'))).catch(async (e) => { warn('sealed')(e); await editOwed((o) => { o.puts[dirName] = file; }); });
    },
    meta: async (id, dirName) => {
      if (!(await enabled())) return;
      const e = (await catalogEntries()).find((x) => x.dirName === dirName);
      if (!e) return;
      if (!up()) { await editOwed((o) => { o.puts[dirName] = e.file; }); return; }
      return serial(async () => upload(dirName, e.file, await call('list'))).catch(warn('meta'));
    },
    // Owed first, so a delete is honoured even when this attempt fails or the worker stops halfway. Resolves once
    // that is written down (rejects when it cannot be), which the engine waits for before it deletes its own
    // copies; the folder's copy is removed in the background.
    removed: async (dirName) => {
      const owed = await owedNow();
      if (!owed.active && !(await enabled())) return;
      await editOwed((o) => { o.removes[dirName] = Date.now(); delete o.puts[dirName]; delete o.trims[dirName]; }, true);
      if (up()) serial(() => removeNow(dirName)).catch(warn('removed'));
    },
    // Before a trim, awaited like removed.
    trimming: async (dirName, trim) => {
      const owed = await owedNow();
      if (!owed.active && !(await enabled())) return;
      await editOwed((o) => { o.trims[dirName] = [...(o.trims[dirName] || []), { trim, file: null }]; }, true);
    },
    sync: (entries) => serial(() => settle({ entries })).catch(warn('sync')),
    settle: (o) => serial(() => settle(o)),
    async status() {
      if (up()) {
        const info = await bridge.call('info', {}, 5000).catch(() => null);
        if (info) await editState((s) => { s.dir = info.dir; s.last = { recordings: info.recordings, bytes: info.bytes }; });
      }
      const [on, owed, st] = await Promise.all([enabled(), owedNow(), stateNow()]);
      return { enabled: on, connected: up(), dir: st.dir, recordings: st.last?.recordings ?? Object.keys(st.dirs).length, bytes: st.last?.bytes ?? 0,
        owedPuts: Object.keys(owed.puts).length, owedRemoves: Object.keys(owed.removes).length, error: st.error, at: st.at };
    },
    // Settings only (sender.url is set by the browser), like the Agent control consent.
    async set(msg, sender) {
      const page = chrome.runtime.getURL('settings.html');
      const from = String((sender && sender.url) || '');
      if (!sender || sender.id !== chrome.runtime.id || !(from === page || from.startsWith(page + '#') || from.startsWith(page + '?'))) {
        log('backup.refused', { from: from.startsWith('chrome-extension://') ? from.split('?')[0].split('#')[0] : 'web' });
        return { error: 'Only Offview Settings can change the backup folder setting' };
      }
      const on = msg?.enabled === true;
      await storage.set({ [BACKUP_KEY]: { enabled: on } });
      if (on) await editOwed((o) => { o.active = true; });
      log('backup.switch', { enabled: on });
      if (on && up()) serial(() => settle()).catch(warn('enable'));
      return this.status();
    },
  };
}
