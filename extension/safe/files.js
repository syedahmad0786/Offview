// Crash-safe recording files in the Origin Private File System: one directory per recording, named by the
// SHA-256 of its id (the id itself, like every other detail, is only inside the files).
//   recordings-v1/r-<hash>/j-<first>-<last>.seg   journal segments of a live recording (core/safe-format.js)
//   recordings-v1/r-<hash>/d-<n>.seg              its data segments: the bytes of its batches, which its rows point into
//   recordings-v1/r-<hash>/s-<gen>.abx            the sealed file of a finished recording
// Chromium keeps this store apart from IndexedDB and repairs its directory database before deleting anything,
// which is why a recording here survives the loss of the IndexedDB store. A service worker cannot fsync these
// files, so the reader trusts nothing past the first record that fails its checksum.
import { MAGIC, crc32 } from '../core/safe-format.js';

export const SAFE_DIRECTORY = 'recordings-v1';
const DIR = /^r-[a-f0-9]{64}$/;
const SEGMENT = /^j-(\d{8})-(\d{8})\.seg$/;
const DATA = /^d-(\d{8})\.seg$/;
const SEALED = /^s-([a-z0-9]{6,24})\.abx$/;
export const available = () => !!globalThis.navigator?.storage?.getDirectory;

const hex = (buf) => Array.from(new Uint8Array(buf), (n) => n.toString(16).padStart(2, '0')).join('');
const names = new Map();
export async function safeName(id) {
  let name = names.get(id);
  if (!name) {
    name = 'r-' + hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(id))));
    if (names.size > 2000) names.clear();
    names.set(id, name);
  }
  return name;
}
const missing = (e) => e?.name === 'NotFoundError';
const orNull = (p) => p.catch((e) => { if (missing(e)) return null; throw e; });

export async function safeRoot(create = false) {
  const root = await navigator.storage.getDirectory();
  return create ? root.getDirectoryHandle(SAFE_DIRECTORY, { create: true }) : orNull(root.getDirectoryHandle(SAFE_DIRECTORY));
}
export async function recordingDir(id, create = false) {
  const root = await safeRoot(create);
  if (!root) return null;
  const name = await safeName(id);
  return create ? root.getDirectoryHandle(name, { create: true }) : orNull(root.getDirectoryHandle(name));
}
export async function recordingDirs() {
  const root = await safeRoot();
  const out = [];
  if (root) for await (const [name, handle] of root.entries()) if (handle.kind === 'directory' && DIR.test(name)) out.push({ name, dir: handle });
  return out;
}

const pad = (n) => String(n).padStart(8, '0');
export const segmentName = (first, last = first) => 'j-' + pad(first) + '-' + pad(last) + '.seg';
export const dataName = (n) => 'd-' + pad(n) + '.seg';
export const sealedName = (gen) => 's-' + gen + '.abx';
export const newGen = () => Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36).padStart(4, '0');

// What a recording's directory holds: segments in order (one that a merged segment covers is left out), data
// segments in order, and sealed files, newest first.
// stray: the swap files of writes that never finished (the browser keeps a write in "<name>.crswap" until it is
// closed; one that is being written right now is listed too, and may be gone before its size is read).
export async function listRecording(dir) {
  const segments = [], sealed = [], data = [], stray = [];
  let bytes = 0;
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== 'file') continue;
    const size = (await handle.getFile().catch(() => null))?.size;
    if (size == null) continue;
    bytes += size;
    if (name.endsWith('.crswap')) { stray.push({ name, size }); continue; }
    const seg = SEGMENT.exec(name), s = SEALED.exec(name), dat = DATA.exec(name);
    if (dat) data.push({ name, n: Number(dat[1]), size });
    else if (seg) segments.push({ name, first: Number(seg[1]), last: Number(seg[2]), size });
    else if (s) sealed.push({ name, gen: s[1], size });
  }
  segments.sort((a, b) => a.first - b.first || b.last - a.last);
  const kept = [];
  for (const s of segments) if (!kept.length || s.first > kept[kept.length - 1].last) kept.push(s);
  sealed.sort((a, b) => (a.gen < b.gen ? 1 : -1));
  data.sort((a, b) => a.n - b.n);
  return { segments: kept, covered: segments.filter((s) => !kept.includes(s)), sealed, data, stray, bytes };
}

// Writes a whole file from byte parts (an iterable or async iterable of Uint8Array). The data lands in a swap
// file that replaces the target on close, so a reader never sees half of this write. Returns the bytes written.
// Parts are handed over about WRITE_AT bytes at a time: each write is a round trip to the browser process.
const WRITE_AT = 1024 * 1024;
export async function writeFile(dir, name, parts) {
  const handle = await dir.getFileHandle(name, { create: true });
  const out = await handle.createWritable();
  let bytes = 0, held = [], size = 0;
  const hand = async () => { if (held.length) await out.write(new Blob(held)); held = []; size = 0; };
  try {
    for await (const part of parts) {
      held.push(part);
      size += part.length;
      bytes += part.length;
      if (size >= WRITE_AT) await hand();
    }
    await hand();
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
  return bytes;
}
export function writeRecords(dir, name, records) {
  return writeFile(dir, name, (async function* () { yield MAGIC; for await (const parts of records) yield* parts; })());
}

// Adds records to the end of a file that holds size bytes (0: the file is new). Like writeFile, the old file is
// replaced only when the new one is closed whole, so the records already in it are never at risk and their
// places do not change. Returns the bytes added.
export async function appendRecords(dir, name, size, records) {
  // one write for all of it: each write is a round trip to the browser process
  const parts = size ? records.flat() : [MAGIC, ...records.flat()];
  const data = new Blob(parts);
  const handle = await dir.getFileHandle(name, { create: !size });
  const out = await handle.createWritable({ keepExistingData: !!size });
  try {
    await out.write({ type: 'write', position: size, data });
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
  return data.size;
}

// read(offset, length) over a file, for core/safe-format.js readRecords. Null when the file is not there.
// A recording is thousands of small records and each read of a file is a round trip to the browser process, so a
// small read takes a whole block and the reads after it are served from that block.
const READ_BLOCK = 1024 * 1024;
export async function openFile(dir, name) {
  const handle = await orNull(dir.getFileHandle(name));
  if (!handle) return null;
  const file = await handle.getFile();
  const bytes = async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  let start = 0, block = new Uint8Array(0);
  return { size: file.size, read: async (offset, length) => {
    if (length >= READ_BLOCK) return bytes(offset, length);
    if (offset < start || offset + length > start + block.length) {
      const next = await bytes(offset, READ_BLOCK);
      start = offset;
      block = next;
      return next.slice(0, length);
    }
    return block.slice(offset - start, offset - start + length);
  } };
}
export async function removeFile(dir, name) {
  try { await dir.removeEntry(name); } catch (e) { if (!missing(e)) throw e; }
}

// Removes every copy of a recording that lives here. Resolves with the bytes freed.
export async function removeRecording(id) {
  if (!available()) return 0;
  const root = await safeRoot();
  if (!root) return 0;
  const name = await safeName(id);
  const dir = await orNull(root.getDirectoryHandle(name));
  if (!dir) return 0;
  const { bytes } = await listRecording(dir);
  await root.removeEntry(name, { recursive: true });
  files.forEach((_, key) => { if (key.startsWith(name + '/')) { files.delete(key); blocks.delete(key); } });
  return bytes;
}

// The bytes a row points at: f = [file, offset, length, seed, crc] inside one of the recording's files. One File
// object per file is kept. A sealed file never changes (a new seal gets a new name). A data segment is replaced by
// a longer one each time its live recording adds to it: a File object taken before that no longer reads, and a
// read made in the moment of the replacement fails, so a failed read of one is made again a few times.
// The bytes are checked against the record's checksum on every read (seed is the checksum of the record's header),
// so bytes that changed on disk are refused here and never reach a decoder.
const NAMED = /^(?:s-[a-z0-9]{6,24}\.abx|j-\d{8}-\d{8}\.seg|d-\d{8}\.seg)$/;
const files = new Map();
// A long recording is tens of thousands of small records, and each read of a file is a round trip to the browser
// process: a small record is served from the megabyte around it, and a few such blocks are kept for each file. What
// was read stays right, because a file only ever grows at its end; a block that ends before the record does (the
// file was shorter when it was read) is read again.
const BLOCK = 1024 * 1024, BLOCKS = 4;
const blocks = new Map(); // key of the file -> Map(block number -> bytes), the oldest first
async function blockOf(key, got, n) {
  let kept = blocks.get(key);
  if (!kept) {
    if (blocks.size > 8) blocks.clear();
    blocks.set(key, kept = new Map());
  }
  let block = kept.get(n);
  if (block) { kept.delete(n); kept.set(n, block); return block; }
  block = new Uint8Array(await got.slice(n * BLOCK, (n + 1) * BLOCK).arrayBuffer().catch(() => new ArrayBuffer(0)));
  kept.set(n, block);
  if (kept.size > BLOCKS) kept.delete(kept.keys().next().value);
  return block;
}
async function bytesOf(key, got, offset, length) {
  if (length >= BLOCK) return new Uint8Array(await got.slice(offset, offset + length).arrayBuffer().catch(() => new ArrayBuffer(0)));
  const first = Math.floor(offset / BLOCK), last = Math.floor((offset + length - 1) / BLOCK);
  const out = new Uint8Array(length);
  for (let n = first, done = 0; n <= last; n++) {
    let block = await blockOf(key, got, n);
    const from = Math.max(offset, n * BLOCK) - n * BLOCK, want = Math.min(offset + length, (n + 1) * BLOCK) - n * BLOCK - from;
    if (block.length < from + want) { blocks.get(key)?.delete(n); block = await blockOf(key, got, n); }
    if (block.length < from + want) return null;
    out.set(block.subarray(from, from + want), done);
    done += want;
  }
  return out;
}
export async function readSafeBytes(id, f) {
  const [file_, offset, length] = f;
  if (!NAMED.test(file_)) throw new DOMException('This part of the recording could not be read from disk.', 'NotReadableError');
  const key = (await safeName(id)) + '/' + file_;
  for (let again = 0; ; again++) {
    let file = files.get(key);
    const kept = !!file;
    if (!file) {
      file = (async () => {
        const dir = await recordingDir(id);
        const handle = dir && await orNull(dir.getFileHandle(file_));
        return handle ? handle.getFile() : null;
      })();
      if (files.size > 64) files.clear();
      files.set(key, file);
    }
    const got = await file.catch(() => null);
    const bytes = got && offset + length <= got.size ? await bytesOf(key, got, offset, length) : null;
    if (bytes && bytes.length === length && (f.length < 5 || crc32(bytes, f[3]) === f[4])) return bytes;
    files.delete(key);
    blocks.delete(key);
    if (file_[0] === 'd' ? again >= 4 : !kept || again) throw new DOMException('This part of the recording could not be read from disk.', 'NotReadableError');
    if (file_[0] === 'd') await new Promise((resolve) => setTimeout(resolve, 15 * (again + 1) ** 2));
  }
}

// Bytes on disk per recording directory name, and the total.
export async function safeUsage() {
  const out = { bytes: 0, recordings: new Map() };
  if (!available()) return out;
  for (const { name, dir } of await recordingDirs()) {
    const { bytes } = await listRecording(dir);
    out.recordings.set(name, bytes);
    out.bytes += bytes;
  }
  return out;
}
