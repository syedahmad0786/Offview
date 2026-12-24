// One finished recording, moved whole between Offview's own browsers, and the take-away file.
//
//   handover   An agent's browser gives its finished recording to the library browser of the same account.
//              pack(id) writes it as one file in the sealed-file framing (core/safe-format.js) and says what else
//              goes with it: the typed-word tags and their key, which a sealed file never holds. The keeper reads
//              the file out in pieces; the library controller sends the pieces into the library browser, where
//              accept(id, ...) checks them, makes them the recording's sealed file and restores its rows from it.
//              The library notes every id it takes in (ACCEPTED_KEY) and keeps the note when the recording is
//              deleted, so a handover that is repeated never brings back what was deleted or trimmed.
//   file       exportFile(id) writes the same framing with a first record that says what the file is and what was
//              left out, and the typed-word key with only the tags that match text inside the file
//              (core/typed-tags.js). A hidden conversation stays behind with its chat page, that page's video and
//              stills. importFile(token) reads such a file as untrusted data: nothing in it grants anything, it
//              never replaces a recording, and it is never a handover.
//
// A package comes in as a file the library browser reads from disk (safe/pieces.js); what goes out, and a package
// where that way is closed, travels as base64 through the debugging pipe Offview already holds. Nothing here opens
// a connection.
import { cleanRecording, get, getAllBySession, gunzip, gzip } from '../db.js';
import { MAGIC, encodeRecord, scan, readRecords, crc32 } from '../core/safe-format.js';
import { withoutAuthority } from '../core/authority.js';
import { inflate, isTerm } from '../core/terminal.js';
import { tagUse } from '../core/typed-tags.js';
import { AREA, PIECE, pieceName } from './pieces.js';
import { recordingDir, writeFile, openFile, removeFile, removeRecording, safeName, sealedName, newGen } from './files.js';
import '../shared/sanitize.js';
import { PERSON_ONLY, UNFINISHED } from '../core/password-cleaning.js';

export const ACCEPTED_KEY = 'offviewAccepted';
export const FILE_FORMAT = 1;
export const FILE_KIND = 'offview';
export { PIECE };
const OUT = /^[pf]-[a-f0-9]{24}\.abx$/;
const TOKEN = /^[a-f0-9]{24}$/;
const HANDOVER_ID = /^s\d{13}(\d{3})?$/;
const BLOB_REF = '\u0000abx:';
const dec = new TextDecoder();

const toB64 = (bytes) => {
  if (bytes.toBase64) return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (text) => {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text || '');
  const s = atob(text || '');
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};
const missing = (e) => e?.name === 'NotFoundError';
const fail = (code, message) => Object.assign(new Error(message), { code });

async function area(create = false) {
  const root = await navigator.storage.getDirectory();
  try { return await root.getDirectoryHandle(AREA, { create }); } catch (e) { if (missing(e)) return null; throw e; }
}
const short = async (id) => (await safeName(id)).slice(2, 26);
async function* measured(parts, sum) {
  for await (const part of parts) {
    sum.crc = crc32(part, sum.crc);
    sum.bytes += part.length;
    yield part;
  }
}
async function* stepped(parts, step) {
  for await (const part of parts) {
    step(part.length);
    yield part;
  }
}
async function* framed(records) {
  yield MAGIC;
  for await (const parts of records) yield* parts;
}

// The session row as a file for another computer may hold it: what a sealed file holds, without the proof of a
// key under this browser's secret and without what only this library knows about it.
export function fileSession(row) {
  const { typed, handover, safe, openedAt, restoredAt, ...rest } = withoutAuthority(row || {});
  if (rest.startedBy && typeof rest.startedBy === 'object') {
    const { keyTag, handle, ...by } = rest.startedBy;
    rest.startedBy = by;
  }
  // what the agents were called and told is part of a hidden conversation
  if (rest.chatHidden === true && Array.isArray(rest.agents)) rest.agents = rest.agents.map(({ title, maskedTitle, inputs, ...a }) => a);
  return rest;
}

const TAG = /^[A-Za-z0-9_-]{6,24}$/;
const KEY = /^[A-Za-z0-9_+/=-]{20,128}$/;
// Without a record of its own a recording counts as a new one (v 2): nothing taken out of its messages is put back.
export function cleanTyped(typed) {
  const h = Array.isArray(typed?.h) ? typed.h.filter((t) => typeof t === 'string' && TAG.test(t)).slice(0, 20000) : [];
  return { v: Number.isInteger(typed?.v) ? typed.v : 2, h, ...(typed?.overflow === true ? { overflow: true } : {}) };
}
const cleanKey = (key) => (typeof key === 'string' && KEY.test(key) ? key : null);

// One record of an imported file as this browser will keep it under id, or null to leave it out.
const finite = (n) => typeof n === 'number' && Number.isFinite(n);
export function importedRecord({ t, k, v }, id) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const row = { ...withoutAuthority(v), sessionId: id };
  if (t === 'tab') return Number.isInteger(v.tabId) ? { t, v: row } : null;
  if (t === 'step') { delete row.id; return finite(v.ts) && finite(k) ? { t, k, v: row } : null; }
  if (t === 'page') return typeof v.pageId === 'string' ? { t, v: row } : null;
  if (t === 'chunk') return typeof v.pageId === 'string' && Number.isInteger(v.seq) && finite(v.t0) && finite(v.t1) ? { t, v: row } : null;
  if (t === 'blob') return typeof v.hash === 'string' ? { t, v: row } : null;
  if (t === 'legacy') return { t, v: row };
  if (t === 'lane') return Number.isInteger(v.laneId) ? { t, v: row } : null;
  if (t === 'gop') return Number.isInteger(v.laneId) && finite(v.t0) ? { t, v: row } : null;
  return null;
}

// A recording made before pages were cleaned of them may hold the browser's private address or a task token. They do not
// leave in a file: this gives a record without them, as [header, payload].
async function withoutAccess(header, payload) {
  const { hideAccess, hideAccessIn } = globalThis.ABX.sanitize, { t } = header;
  if (!['session', 'tab', 'step', 'chunk', 'blob', 'legacy'].includes(t)) return [header, payload];
  const v = structuredClone(header.v);
  if (hideAccessIn(v)) header = { ...header, v };
  if (!payload?.length || t === 'step') return [header, payload];
  const text = t === 'legacy' ? dec.decode(payload) : await gunzip(payload);
  let next = text;
  if (t === 'blob') next = hideAccess(text);
  else { const events = JSON.parse(text); if (hideAccessIn(events)) next = JSON.stringify(events); }
  if (next === text) return [header, payload];
  if (t === 'legacy') return [header, new TextEncoder().encode(next)];
  const { z, raw } = await gzip(next);
  return [{ ...header, v: { ...header.v, raw } }, z];
}

// ---------- work that takes as long as the recording is long ----------
// Packing, taking in and writing a take-away file are never waited for in one call: a call has a time limit, and a
// long recording has none. The first asking starts the work, each asking says how far it has come, and the asking
// after it has ended gives its result. The result is kept until it is dropped, so an answer that was lost on the
// way costs nothing: the work is not done a second time. Work that failed says so once and may then start anew.
export function createJobs(now = () => Date.now()) {
  const jobs = new Map();
  function job(name, work) {
    let j = jobs.get(name);
    if (!j) {
      j = { n: 0, bytes: 0, started: now(), at: now(), done: false, error: null, value: undefined };
      jobs.set(name, j);
      const step = (bytes = 0) => { j.n++; j.bytes += bytes; j.at = now(); };
      Promise.resolve().then(() => work(step)).then(
        (value) => { j.value = value; j.done = true; j.at = now(); },
        (e) => { j.error = { code: typeof e?.code === 'string' ? e.code : 'internal', message: String(e?.message || e) }; j.at = now(); });
    }
    if (j.error) { jobs.delete(name); throw fail(j.error.code, j.error.message); }
    if (j.done) return { done: true, value: j.value };
    return { done: false, steps: j.n, bytes: j.bytes, quietMs: now() - j.at, ms: now() - j.started };
  }
  // what has ended under a name that begins so is forgotten (but not the one named in except); work under way is
  // left alone
  const forget = (start, except) => { for (const [name, j] of jobs) if (name.startsWith(start) && name !== except && (j.done || j.error)) jobs.delete(name); };
  return { job, forget, jobs };
}

export function createHandover({ db, safe, storage = chrome.storage.local, getSession, removeSession, finalize, keyProof, purgeOwed, detect, version = () => '', changed = () => {}, log = () => {} }) {
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  // ---------- what the library has ever taken in ----------
  let edits = Promise.resolve();
  const ledger = async () => (await storage.get(ACCEPTED_KEY))[ACCEPTED_KEY] || {};
  function mark(id, change) {
    const p = edits.then(async () => {
      const all = await ledger();
      const next = change(all[id]);
      if (next === undefined) return;
      if (next === null) delete all[id]; else all[id] = next;
      await storage.set({ [ACCEPTED_KEY]: all });
    });
    edits = p.catch(() => {});
    return p;
  }
  // Called before a recording's rows go: one the library took in stays noted as taken, for good.
  const deleted = (id) => {
    forget('file:' + String(id) + ':');
    forget('pack:' + String(id));
    return mark(id, (was) => (was ? { ...was, state: 'deleted', deletedAt: Date.now() } : undefined));
  };

  const { job, forget, jobs } = createJobs();
  const packing = (id) => job('pack:' + String(id), (step) => pack(String(id), step));
  const accepting = (id, info) => job('accept:' + String(id) + ':' + String(info?.token), (step) => accept(id, info, step));
  // token: the asker's own name for this file. A file made under another name, by an asking that broke off, is not
  // given out: what the recording shows may have changed since.
  const exporting = (id, token) => {
    if (!TOKEN.test(String(token))) throw fail('bad_request', 'Bad transfer name.');
    forget('file:' + String(id) + ':', 'file:' + String(id) + ':' + token);
    // one file at a time: they are written under the same name
    return job('file:' + String(id) + ':' + token, (step) => { const made = writing.then(() => exportFile(id, step), () => exportFile(id, step)); writing = made.catch(() => {}); return made; });
  };
  let writing = Promise.resolve();

  // ---------- an agent browser gives ----------
  async function pack(id, step = () => {}) {
    if (!HANDOVER_ID.test(String(id))) throw fail('bad_request', 'Not a recording ID.');
    await finalize(id);
    const session = await getSession(id);
    if (!session?.endedAt) throw fail('conflict', 'The recording has not ended.');
    const name = 'p-' + await short(id) + '.abx';
    const counts = { tabs: 0, steps: 0, pages: 0, chunks: 0, blobs: 0, lanes: 0, gops: 0, chat: 0, terminal: 0 };
    const kinds = { tab: 'tabs', step: 'steps', page: 'pages', chunk: 'chunks', legacy: 'chunks', blob: 'blobs', lane: 'lanes', gop: 'gops' };
    let chatTab = null;
    const each = ({ t, v }) => {
      if (kinds[t]) counts[kinds[t]]++;
      if (t === 'step' && v.kind === 'chat') counts.chat++;
      if (t === 'step' && v.kind === 'term' && v.op === 'open') counts.terminal++;
      if (t === 'tab' && v.chat && chatTab === null) chatTab = v.tabId;
      step();
      return true;
    };
    const count = { n: 0 }, sum = { crc: 0, bytes: 0 };
    const dir = await area(true);
    await safe.whole(() => writeFile(dir, name, measured(framed(safe.records(id, count, { each })), sum)));
    const source = session.chatSource?.source;
    return {
      name, bytes: sum.bytes, crc: sum.crc, records: count.n, counts, version: version(),
      chat: { source: typeof source === 'string' ? source : 'none', tabId: chatTab, pending: session.chatSource?.pending === true },
      state: session.interrupted ? 'interrupted' : 'complete',
      private: {
        typed: cleanTyped(session.typed), typedKey: (await get(await db(), 'abxEchoKeys', id)) || null,
        startedBy: { agent: session.startedBy?.agent ?? null, via: session.startedBy?.via ?? null },
      },
    };
  }
  // One piece of a file pack or exportFile wrote, as base64.
  async function read(name, offset, length = PIECE) {
    if (!OUT.test(String(name)) || !Number.isSafeInteger(offset) || offset < 0 || !(length > 0) || length > 8 * 1024 * 1024) throw fail('bad_request', 'Bad range.');
    const dir = await area();
    const file = dir && await openFile(dir, name);
    if (!file) throw fail('not_found', 'Nothing was packed under that name.');
    return toB64(await file.read(offset, Math.min(length, Math.max(0, file.size - offset))));
  }
  async function drop(name) {
    if (!OUT.test(String(name))) return false;
    for (const [key, j] of jobs) if (j.done && j.value?.name === name) jobs.delete(key);
    const dir = await area();
    if (dir) await removeFile(dir, name);
    return true;
  }
  // The library confirmed its copy: this browser's goes. Asked moments after Stop, a file of the recording can
  // still be finishing a write, and removing its folder is then refused; it is asked again, a few times.
  async function clear(id) {
    forget('pack:' + String(id));
    await drop('p-' + await short(id) + '.abx');
    for (let attempt = 1; ; attempt++) {
      try {
        if (await getSession(id)) await removeSession(id);
        return { cleared: true, attempts: attempt };
      } catch (e) {
        if (attempt === 6) throw e;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  }

  // ---------- pieces coming in ----------
  const inbox = async (token, create = false) => {
    if (!TOKEN.test(String(token))) throw fail('bad_request', 'Bad transfer name.');
    const dir = await area(create);
    if (!dir) return null;
    try { return await dir.getDirectoryHandle('in-' + token, { create }); } catch (e) { if (missing(e)) return null; throw e; }
  };
  async function write(token, n, data) {
    if (!Number.isInteger(n) || n < 0 || n > 99999999) throw fail('bad_request', 'Bad piece number.');
    const bytes = fromB64(data);
    await writeFile(await inbox(token, true), pieceName(n), [bytes]);
    return bytes.length;
  }
  async function* pieces(token) {
    const dir = await inbox(token);
    const names = [];
    if (dir) for await (const [name, handle] of dir.entries()) if (handle.kind === 'file' && /^\d{8}$/.test(name)) names.push(name);
    names.sort();
    for (const [i, name] of names.entries()) {
      if (name !== pieceName(i)) throw fail('bad_request', 'A piece is missing.');
      const file = await (await dir.getFileHandle(name)).getFile();
      yield new Uint8Array(await file.arrayBuffer());
    }
  }
  async function discard(token) {
    const dir = await area();
    if (dir && TOKEN.test(String(token))) await dir.removeEntry('in-' + token, { recursive: true }).catch((e) => { if (!missing(e)) throw e; });
    return true;
  }

  // ---------- the library takes in ----------
  // One keeper launch makes one recording, so its instance tells a repeated handover from another recording that
  // happens to carry the same id. The library never overwrites: that one is refused.
  async function known(id, instance) {
    const [note, row] = await Promise.all([ledger().then((all) => all[id] || null), getSession(id)]);
    const mine = note ? note.instance === instance : row ? row.handover?.instance === instance : !(await purgeOwed(id));
    if (!mine) throw fail('conflict', 'The library already holds another recording with this ID.');
    if (note?.state === 'saved' || note?.state === 'deleted') return note.state;
    // The session row is the last thing an import writes (safe/store.js restoreOne), after the video rows and in one
    // transaction with the pages, steps and typed-word key. A note without it: nothing was taken in yet.
    return row ? 'saved' : 'new';
  }
  // Has the library taken this one in already? -> 'new', 'saved' or 'deleted'. Asked before any piece is sent.
  const state = (id, instance) => serial(() => known(String(id), String(instance)));

  // info: { token, bytes, crc, instance, key, typed, typedKey, startedBy }. Resolves with { state: 'saved' } once the
  // recording's rows and its sealed file are both in this browser, or when they already were.
  const accept = (id, info, step = () => {}) => serial(async () => {
    id = String(id);
    if (!HANDOVER_ID.test(id) || !info || !Number.isSafeInteger(info.bytes)) throw fail('bad_request', 'Not a handover.');
    const crc = info.crc >>> 0, instance = String(info.instance || '');
    if (!/^[a-f0-9]{64}$/.test(instance)) throw fail('bad_request', 'Not a handover.');
    const was = await known(id, instance);
    if (was !== 'new') {
      if (was === 'saved') await mark(id, (note) => ({ ...note, state: 'saved' }));
      await discard(info.token);
      return { state: 'saved', already: was };
    }
    await mark(id, () => ({ at: Date.now(), instance, bytes: info.bytes, state: 'importing' }));
    // what an attempt that never finished left behind
    await removeRecording(id);
    const name = sealedName(newGen());
    const sum = { crc: 0, bytes: 0 };
    let got = null;
    try {
      await writeFile(await recordingDir(id, true), name, measured(stepped(pieces(info.token), step), sum));
      step();
      if (sum.bytes !== info.bytes || sum.crc !== crc) throw fail('damaged', 'The copy does not match what was sent.');
      const proof = typeof info.key === 'string' && info.key ? await keyProof(info.key) : null;
      const at = Date.now();
      const row = ({ restoredAt, ...r }) => ({
        ...r, typed: cleanTyped(info.typed),
        startedBy: { ...(r.startedBy && typeof r.startedBy === 'object' ? r.startedBy : { agent: info.startedBy?.agent ?? null, via: info.startedBy?.via ?? null }), ...proof },
        handover: { at, instance },
      });
      got = await safe.takeIn(id, name, { row, echoKey: cleanKey(info.typedKey) });
      if (!got) throw fail('damaged', 'The recording did not read back whole.');
    } catch (e) {
      if (!(await getSession(id))) { await removeRecording(id).catch(() => {}); await mark(id, () => null); }
      throw e;
    }
    await mark(id, (note) => ({ ...note, state: 'saved', savedAt: Date.now() }));
    await discard(info.token);
    log('handover.saved', { bytes: sum.bytes });
    changed(id);
    return { state: 'saved', bytes: sum.bytes, crc: sum.crc };
  });

  // ---------- the take-away file ----------
  async function exportFile(id, step = () => {}) {
    id = String(id);
    const d = await db();
    const session = await getSession(id);
    if (!session?.endedAt || session.discardedAt) throw fail('not_found', 'No finished recording with that ID.');
    if (!(await cleanRecording(d, id))) throw fail('forbidden', UNFINISHED + ' ' + PERSON_ONLY);
    const hidden = session.chatHidden === true;
    const tabs = await getAllBySession(d, 'tabs', id);
    const chatTabs = new Set(hidden ? tabs.filter((t) => t.chat).map((t) => t.tabId) : []);
    const key = (await get(d, 'abxEchoKeys', id)) || null;
    const use = tagUse(detect, key, session.typed?.h);
    const refs = new Set(), lanesOut = new Set();
    const left = { messages: 0, commands: 0, tabs: chatTabs.size, video: 0 };
    let pixels = false;
    const events = (text) => {
      const stack = [JSON.parse(text)];
      while (stack.length) {
        const item = stack.pop();
        if (typeof item === 'string') { if (item.startsWith(BLOB_REF)) refs.add(item.slice(BLOB_REF.length)); else use.add(item); }
        else if (item && typeof item === 'object') for (const k of Object.keys(item)) stack.push(item[k]);
      }
    };
    const each = async (header, payload) => {
      const { t, v } = header;
      if (t === 'session') { const row = fileSession(v); use.addAll(row); return [{ t, v: row }]; }
      if (t === 'tab') { if (chatTabs.has(v.tabId)) return false; use.addAll(v); return true; }
      if (t === 'step') {
        if (hidden && isTerm(v)) { if (v.op === 'open') left.commands++; return false; }
        if (v.kind === 'term' && v.op === 'out') for (const [, text] of await inflate(v.z).catch(() => [])) use.add(text);
        if (hidden && (v.kind === 'chat' || chatTabs.has(v.tabId))) { if (v.kind === 'chat') left.messages++; return false; }
        if ((hidden || session.codeHidden) && 'change' in v) { const { change, ...row } = v; use.addAll(row); return [{ ...header, v: row }]; }
        use.addAll(v);
        return true;
      }
      if (t === 'page') return !chatTabs.has(v.tabId);
      if (t === 'chunk') {
        if (chatTabs.has(v.tabId)) return false;
        if (payload?.length) events(await gunzip(payload));
        return true;
      }
      if (t === 'blob') {
        // only what a page in the file still points at: a stylesheet or long text of a page that was trimmed
        // away or left out stays behind with it
        if (!refs.has(v.hash)) return false;
        if (payload?.length) use.add(await gunzip(payload));
        return true;
      }
      if (t === 'legacy') { if (chatTabs.has(v.tabId)) return false; use.addAll(JSON.parse(dec.decode(payload))); return true; }
      if (t === 'lane') { if (chatTabs.has(v.tabId)) { lanesOut.add(v.laneId); left.video++; return false; } return true; }
      if (t === 'gop') { if (lanesOut.has(v.laneId)) return false; pixels = true; return true; }
      return false;
    };
    const omitted = () => [
      ...(hidden ? ['The conversation is hidden for this recording, so it was left out' + (left.messages ? ' (' + left.messages + ' messages).' : '.')] : []),
      ...(left.commands ? ['What the agent’s ' + left.commands + (left.commands === 1 ? ' command' : ' commands') + ' printed was left out with it.'] : []),
      ...(left.tabs ? ['The chat page was left out with it' + (left.video ? ', and its video and stills.' : '.')] : []),
    ];
    const first = [{ t: FILE_KIND, v: { format: FILE_FORMAT, offview: version(), exportedAt: Date.now(), original: true, hidden: hidden ? ['chat'] : [] } }];
    const last = () => {
      const h = use.tags();
      return [
        { t: 'typed', v: { ...cleanTyped({ ...session.typed, h }), key: h.length || session.typed?.overflow ? key : null } },
        { t: 'about', v: { omitted: omitted(), rawPixels: pixels } },
      ];
    };
    const cleaned = async (header, payload) => {
      step();
      const record = await withoutAccess(header, payload), kept = await each(...record);
      return kept === true ? record : kept;
    };
    const name = 'f-' + await short(id) + '.abx';
    const count = { n: 0 }, sum = { crc: 0, bytes: 0 };
    const dir = await area(true);
    await safe.whole(() => writeFile(dir, name, measured(framed(safe.records(id, count, { each: cleaned, first, last })), sum)));
    return { name, bytes: sum.bytes, crc: sum.crc, records: count.n, omitted: omitted(), rawPixels: pixels, tags: { kept: use.tags().length, of: session.typed?.h?.length || 0 } };
  }

  // token: pieces written with write() (the library controller) or by a page of this extension (the Library's
  // Import). Resolves with { id, name } of the recording it became.
  const importFile = (token) => serial(async () => {
    if (!TOKEN.test(String(token))) throw fail('bad_request', 'Bad transfer name.');
    const dir = await area(true);
    const temp = 'i-' + token + '.tmp';
    try {
      await writeFile(dir, temp, pieces(token));
      const file = await openFile(dir, temp);
      let kind = null, session = null, typed = null, about = null, n = 0;
      const summary = file && await scan(file.read, file.size, ({ header: { t, v } }) => {
        if (!n++) kind = t === FILE_KIND ? v : null;
        if (t === 'session') session = v; else if (t === 'typed') typed = v; else if (t === 'about') about = v;
      }, { payloads: false });
      if (!kind || !summary?.ended || summary.damaged) throw fail('bad_request', 'That file is not a whole Offview recording file.');
      if (kind.format !== FILE_FORMAT) throw fail('bad_request', 'That file was made by a newer Offview. Update Offview to open it.');
      if (!session || typeof session !== 'object' || !finite(session.startedAt) || !finite(session.endedAt)) throw fail('bad_request', 'That file holds no finished recording.');
      let id = typeof session.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(session.id) ? session.id : 'import';
      // never the id of a recording that is here, was handed over once, or is still being deleted
      if (await getSession(id) || (await ledger())[id] || await purgeOwed(id)) id = id + '-' + Date.now().toString(36);
      const name = sealedName(newGen());
      const count = { n: 0 };
      const records = (async function* () {
        const row = { ...fileSession(session), id, name: typeof session.name === 'string' ? session.name.slice(0, 200) : 'Imported recording' };
        count.n++;
        yield encodeRecord({ t: 'session', v: row });
        // every payload is read and checked again as it is copied
        const it = readRecords(file.read, file.size);
        for (;;) {
          const { value, done } = await it.next();
          if (done) { if (!value.ended || value.damaged) throw fail('damaged', 'That file is damaged.'); break; }
          const kept = importedRecord(value.header, id);
          if (kept) { count.n++; yield encodeRecord(kept, value.payload?.length ? value.payload : null); }
        }
        yield encodeRecord({ t: 'end', n: count.n, rev: '' });
      })();
      await writeFile(await recordingDir(id, true), name, framed(records));
      const at = Date.now();
      const rowOf = ({ restoredAt, ...r }) => ({ ...r, id, typed: cleanTyped(typed), imported: true, importedAt: at, autoName: false, keep: false });
      const got = await safe.takeIn(id, name, { row: rowOf, echoKey: cleanKey(typed?.key) });
      if (!got || got.present) { if (!got) await removeRecording(id).catch(() => {}); throw fail('damaged', 'That file could not be read into the library.'); }
      log('file.imported', { bytes: file.size });
      changed(id);
      return { id, name: got.name, omitted: Array.isArray(about?.omitted) ? about.omitted.filter((x) => typeof x === 'string').slice(0, 10).map((x) => x.slice(0, 300)) : [] };
    } finally {
      await removeFile(dir, temp).catch(() => {});
      await discard(token).catch(() => {});
    }
  });

  return { pack, packing, read, drop, clear, write, discard, state, accept, accepting, deleted, exportFile, exporting, importFile };
}
