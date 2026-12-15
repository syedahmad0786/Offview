// Crash-safe recording files (pure, no browser APIs): the framing shared by a live recording's journal segments
// and a finished recording's sealed file in the Origin Private File System.
//
//   file    = MAGIC (8 bytes) record*
//   record  = u32 headerLength | u32 payloadLength | u32 crc | header (UTF-8 JSON) | payload
//
// All integers are little-endian. crc is CRC-32 over header then payload, so a torn or damaged record is
// recognised and reading stops there: everything before it is kept. A sealed file ends with an 'end' record;
// a journal segment has none (its last record is simply the last one that reads back whole).
//
// Header kinds (t):
//   session  v: the session row (see portableRow)                         latest wins
//   tab      v: a tabs row                                                latest per tabId wins
//   step     k: its key in the steps store, v: the row                    latest per k wins
//   dropChat k: keys of removed chat steps                               retire earlier copies
//   page     v: a replayPages row                                         sealed files only
//   chunk    v: a chunks2 row without its bytes; payload: its gzip bytes
//   blob     v: a blobs row without its bytes; payload: its gzip bytes
//            (a: when the recording was found to take them, on records written before their rows were committed)
//   void     k: [pageId, seq] of a chunk record before it, h: hashes of blob records before it: the recording
//            did not take them after all, and no reader may give them back   journal data segments only
//   legacy   v: a v0.1 chunks row without events; payload: its events as UTF-8 JSON
//   lane     v: a screen lane row
//   gop      v: a screen GOP row without its data; payload: the data
//   end      n: records before it, rev, layout: the session revisions sealed
//
// What is never written: the typed-text key (abxEchoKeys), the typed-text tags on the session row, and the
// caller key of an agent recording. Only bytes the recorder already redacted and stored are copied.
import { withoutAuthority } from './authority.js';

export const MAGIC = new Uint8Array([0x41, 0x42, 0x58, 0x53, 0x41, 0x46, 0x45, 0x31]); // "ABXSAFE1"
export const PREFIX = 12;
export const MAX_HEADER = 4 * 1024 * 1024;
export const MAX_PAYLOAD = 1024 * 1024 * 1024;

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, seed = 0) {
  let c = ~seed >>> 0;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const view = (b) => (b instanceof Uint8Array ? b : new Uint8Array(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength));

// One record as [prefix + header, payload]: two parts so a large payload is never copied.
export function encodeRecord(header, payload = null) {
  const h = enc.encode(JSON.stringify(header));
  const p = payload ? view(payload) : new Uint8Array(0);
  if (h.length > MAX_HEADER || p.length > MAX_PAYLOAD) throw new RangeError('Record too large for a recording file.');
  const head = new Uint8Array(PREFIX + h.length);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, h.length, true);
  dv.setUint32(4, p.length, true);
  dv.setUint32(8, crc32(p, crc32(h)), true);
  head.set(h, PREFIX);
  return p.length ? [head, p] : [head];
}
export const recordSize = (parts) => parts.reduce((a, b) => a + b.length, 0);
// Where the payload of a record made by encodeRecord lies once the record is written at offset at of file name:
// [file, offset, length, seed, crc], the pointer a row keeps instead of the bytes. Null without a payload.
export function placeOf(name, parts, at) {
  if (parts.length < 2) return null;
  const head = parts[0];
  return [name, at + head.length, parts[1].length, crc32(head.subarray(PREFIX)), new DataView(head.buffer, head.byteOffset, PREFIX).getUint32(8, true)];
}

export function readPrefix(bytes) {
  if (bytes.length < PREFIX) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, PREFIX);
  const header = dv.getUint32(0, true), payload = dv.getUint32(4, true);
  if (!header || header > MAX_HEADER || payload > MAX_PAYLOAD) return null;
  return { header, payload, crc: dv.getUint32(8, true) };
}

export const hasMagic = (bytes) => bytes.length >= MAGIC.length && MAGIC.every((b, i) => bytes[i] === b);

// Reads records through read(offset, length) -> Uint8Array (shorter at the end of the file). Yields
// { header, payload, at: offset of the payload, length } and stops at the first record that does not read back
// whole. Returns { records, bytes: offset after the last good record, ended, damaged, end: the end header }. With payloads false the
// payload bytes are neither read nor checked (the header's own bytes still must parse). With skip true a record that
// fails its checksum is stepped over when its lengths still fit the file (bad: [[from, to], ...] lists those), so
// one flipped bit costs one record and not everything after it. Each record also carries seed (the checksum of
// its header) and crc, with which its payload alone can be checked later: crc32(payload, seed) === crc.
export async function* readRecords(read, size, { payloads = true, skip = false } = {}) {
  const out = { records: 0, bytes: 0, ended: false, damaged: false };
  if (skip) out.bad = [];
  const head = await read(0, MAGIC.length);
  if (!hasMagic(head)) { out.damaged = size > 0; return out; }
  let at = MAGIC.length;
  out.bytes = at;
  while (at < size) {
    const pre = readPrefix(await read(at, PREFIX));
    if (!pre || at + PREFIX + pre.header + pre.payload > size) { out.damaged = true; return out; }
    const h = await read(at + PREFIX, pre.header);
    const start = at + PREFIX + pre.header;
    const seed = crc32(h);
    let payload = null, header = null, ok = h.length === pre.header;
    if (ok && (payloads || !pre.payload)) {
      payload = pre.payload ? await read(start, pre.payload) : new Uint8Array(0);
      ok = payload.length === pre.payload && crc32(payload, seed) === pre.crc;
    }
    if (ok) {
      try { header = JSON.parse(dec.decode(h)); } catch (e) { header = null; }
      ok = !!header && typeof header.t === 'string';
    }
    if (!ok) {
      out.damaged = true;
      if (!skip) return out;
      out.bad.push([at, start + pre.payload]);
      at = start + pre.payload;
      continue;
    }
    at = start + pre.payload;
    out.bytes = at;
    if (header.t === 'end') { out.ended = header.n === out.records; out.damaged = out.damaged || !out.ended || at !== size; out.end = header; return out; }
    out.records++;
    yield { header, payload, at: start, length: pre.payload, seed, crc: pre.crc };
  }
  return out;
}

// Runs the generator to its end and hands back its summary with the records collected by fn.
export async function scan(read, size, fn, options) {
  const it = readRecords(read, size, options);
  for (;;) {
    const { value, done } = await it.next();
    if (done) return value;
    await fn(value);
  }
}

export const memoryReader = (bytes) => (offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length));

// The session row as a file may hold it: no typed-text tags, no authority field (core/authority.js), no per-device
// view state. A row made with a key stays marked keyed, with its keyTag: after a restore only that key gets back in.
export function portableRow(session) {
  if (!session) return session;
  const { typed, openedAt, safe, ...row } = withoutAuthority(session);
  if (session.startedBy?.callerKey && row.startedBy && typeof row.startedBy === 'object') row.startedBy = { ...row.startedBy, keyed: true };
  return row;
}

// Rows without the bytes that travel as the payload.
export const chunkHeader = ({ z, p, zs, f, ...row }) => row;
export const blobHeader = ({ z, p, zs, f, text, ...row }) => row;

export function dropChat(steps, keys) {
  if (Array.isArray(keys)) for (const key of keys) if (steps.get(key)?.kind === 'chat') steps.delete(key);
}

// Folds the records of one recording (journal segments in order, or a sealed file) into the rows to restore.
// Later records replace earlier ones with the same key. Returns the state plus add(record).
export function createFold() {
  const state = { session: null, tabs: new Map(), steps: new Map(), pages: new Map(), chunks: new Map(), blobs: new Map(), legacy: [], lanes: new Map(), gops: new Map(), last: 0 };
  const add = ({ header: { t, k, v, h }, payload }) => {
    if (t === 'dropChat') return dropChat(state.steps, k);
    if (!v && t !== 'end' && t !== 'void') return;
    if (t === 'session') state.session = withoutAuthority(v);
    else if (t === 'tab') state.tabs.set(v.tabId, withoutAuthority(v));
    else if (t === 'step') state.steps.set(k, withoutAuthority(v));
    else if (t === 'page') state.pages.set(v.pageId, v);
    else if (t === 'chunk') { state.chunks.set(v.pageId + '\n' + v.seq, { ...v, z: payload }); state.last = Math.max(state.last, v.t1 || 0); }
    else if (t === 'void') { state.chunks.delete(k[0] + '\n' + k[1]); for (const hash of h || []) state.blobs.delete(hash); }
    else if (t === 'blob') state.blobs.set(v.hash, { ...v, z: payload });
    else if (t === 'legacy') state.legacy.push({ ...v, events: JSON.parse(dec.decode(payload)) });
    else if (t === 'lane') state.lanes.set(v.laneId, v);
    else if (t === 'gop') state.gops.set(v.laneId + '\n' + v.t0, { v, payload });
  };
  return { state, add };
}

// replayPages rows from chunk rows (what db.js keeps while writing), for a recording restored from its journal.
export function pagesOf(chunks) {
  const pages = new Map();
  for (const c of chunks) {
    if (!(c.n > 0)) continue;
    const p = pages.get(c.pageId);
    pages.set(c.pageId, {
      sessionId: c.sessionId, pageId: c.pageId, tabId: c.tabId,
      firstFull: Math.min(p?.firstFull ?? Infinity, c.checkpoint ?? Infinity),
      t0: Math.min(p?.t0 ?? Infinity, c.t0), t1: Math.max(p?.t1 ?? -Infinity, c.t1),
    });
  }
  return [...pages.values()];
}

// An interrupted live recording comes back as a finished one that ends at the last moment its journal holds.
// keptUntil is that moment; lostMs is unknown to the journal and filled in by the caller when it knows more.
export function interruptedSession(session, { keptUntil, at = Date.now() }) {
  const endedAt = Math.max(session.startedAt || 0, keptUntil || 0) || at;
  return { ...session, endedAt, stopReason: 'interrupted', interrupted: { at, keptUntil: endedAt }, sealedAt: at };
}
