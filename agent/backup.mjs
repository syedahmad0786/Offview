// The backup folder: a second copy of finished recordings outside the browser (Settings > "Back up finished
// recordings to a folder"). The extension sends commands over the native messaging port ({ type: 'backup', id, op });
// this module answers them. It only ever touches names that match a recording folder (r-<sha256>) and a recording
// file (s-<gen>.abx, m.abx) under one folder, so a message cannot reach any other path.
//   <agent dir>/recording-backups/r-<hash>/s-<gen>.abx    the sealed file, byte for byte as in the browser
//   <agent dir>/recording-backups/r-<hash>/m.abx          the session row as last edited
// Files are written to <name>.part chunk by chunk, fsynced, checked (size, CRC-32) and renamed into place; the
// folder is fsynced where the platform allows. Folders are 0700 and files 0600 (owner-only access lists on Windows).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { agentDir, IS_WIN } from './paths.mjs';
import { restrictToUser } from './winacl.mjs';

export const DIR_NAME = /^r-[a-f0-9]{64}$/;
export const FILE_NAME = /^(s-[a-z0-9]{6,24}\.abx|m\.abx)$/;
export const MAX_GET = 512 * 1024;
export const MAX_PUT = 8 * 1024 * 1024;
export const backupDir = (dir = agentDir()) => path.join(dir, 'recording-backups');

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes, seed = 0) {
  if (zlib.crc32) return zlib.crc32(bytes, seed) >>> 0;
  let c = ~seed >>> 0;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const bad = (message) => Object.assign(new Error(message), { code: 'bad_request' });
export function checkDir(name) { if (typeof name !== 'string' || !DIR_NAME.test(name)) throw bad('Not a recording folder name'); return name; }
export function checkFile(name) { if (typeof name !== 'string' || !FILE_NAME.test(name)) throw bad('Not a recording file name'); return name; }

export function createBackupFolder({ root = backupDir(), win = IS_WIN, restrict = restrictToUser } = {}) {
  const partSize = new Map();   // dir/file -> bytes written to its .part so far

  function privateDir(p) {
    const fresh = !fs.existsSync(p);
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) throw new Error('Not a folder: ' + p);
    if (win) { if (fresh) restrict(p, { folder: true }); }
    else {
      if (st.uid !== process.getuid()) throw new Error('The backup folder must be owned by the current user: ' + p);
      if ((st.mode & 0o777) !== 0o700) fs.chmodSync(p, 0o700);
    }
    return p;
  }
  const ensureRoot = () => privateDir(root);
  const recDir = (dir, create) => { const p = path.join(root, checkDir(dir)); if (create) { ensureRoot(); privateDir(p); } return p; };
  function syncDir(p) {
    if (win) return;
    let fd;
    try { fd = fs.openSync(p, 'r'); fs.fsyncSync(fd); } catch (e) { /* not every file system allows it */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function fileCrc(p) {
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let c = 0, size = 0;
    try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, size)) > 0; size += n) c = crc32(buf.subarray(0, n), c); } finally { fs.closeSync(fd); }
    return { size, crc: c };
  }

  function list() {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const name of names) {
      if (!DIR_NAME.test(name)) continue;
      const p = path.join(root, name);
      if (!fs.lstatSync(p).isDirectory()) continue;
      const files = [];
      for (const f of fs.readdirSync(p)) {
        if (!FILE_NAME.test(f)) continue;
        const st = fs.lstatSync(path.join(p, f));
        if (st.isFile()) files.push({ name: f, size: st.size });
      }
      out.push({ name, files });
    }
    return out;
  }

  // One chunk of a file: offset 0 starts it over; every later chunk must continue where the last one ended.
  function put({ dir, file, offset, data }) {
    checkFile(file);
    const p = recDir(dir, true);
    const part = path.join(p, file + '.part');
    const key = dir + '/' + file;
    const bytes = Buffer.from(typeof data === 'string' ? data : '', 'base64');
    if (bytes.length > MAX_PUT) throw bad('Chunk too large');
    if (offset === 0) {
      fs.rmSync(part, { force: true });
      const fd = fs.openSync(part, 'wx', 0o600);
      try {
        if (win) { restrict(part); if (fs.fstatSync(fd).ino !== fs.statSync(part).ino) throw new Error('The file changed while it was being secured'); }
        fs.writeSync(fd, bytes, 0, bytes.length, 0);
      } catch (e) { fs.closeSync(fd); fs.rmSync(part, { force: true }); throw e; }
      fs.closeSync(fd);
      partSize.set(key, bytes.length);
      return { size: bytes.length };
    }
    if (partSize.get(key) !== offset) throw bad('Chunk out of order; start the file again');
    const st = fs.lstatSync(part);
    if (!st.isFile() || st.size !== offset) throw bad('Partial file changed; start the file again');
    const fd = fs.openSync(part, 'r+');
    try { fs.writeSync(fd, bytes, 0, bytes.length, offset); } finally { fs.closeSync(fd); }
    partSize.set(key, offset + bytes.length);
    return { size: offset + bytes.length };
  }

  // The whole file has been sent: flushed to disk, its size and CRC-32 read back from disk, and renamed into place
  // only when both match what the browser sent.
  function commit({ dir, file, size, crc }) {
    checkFile(file);
    const p = recDir(dir, false);
    const part = path.join(p, file + '.part');
    const key = dir + '/' + file;
    if (!partSize.has(key)) throw bad('Nothing was sent for this file');
    partSize.delete(key);
    const fd = fs.openSync(part, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const got = fileCrc(part);
    if (got.size !== size || got.crc !== (crc >>> 0)) { fs.rmSync(part, { force: true }); return { ok: false, error: 'The copy on disk does not match what was sent', ...got }; }
    fs.renameSync(part, path.join(p, file));
    syncDir(p);
    return { ok: true, ...got };
  }

  function get({ dir, file, offset = 0, length = MAX_GET }) {
    checkFile(file);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) throw bad('Bad range');
    const p = path.join(recDir(dir, false), file);
    const fd = fs.openSync(p, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.max(0, Math.min(length, MAX_GET, size - offset)));
      const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, offset) : 0;
      return { size, offset, data: buf.subarray(0, n).toString('base64') };
    } finally { fs.closeSync(fd); }
  }

  function stat({ dir, file }) {
    checkFile(file);
    try { return fileCrc(path.join(recDir(dir, false), file)); } catch (e) { if (e.code === 'ENOENT') return { size: -1, crc: null }; throw e; }
  }

  // A file, or (no file) the whole recording folder.
  function remove({ dir, file }) {
    const p = recDir(dir, false);
    if (file === undefined || file === null) { fs.rmSync(p, { recursive: true, force: true }); syncDir(root); }
    else { fs.rmSync(path.join(p, checkFile(file)), { force: true }); fs.rmSync(path.join(p, file + '.part'), { force: true }); syncDir(p); }
    for (const k of partSize.keys()) if (k.startsWith(dir + '/') && (!file || k === dir + '/' + file)) partSize.delete(k);
    return { removed: true };
  }

  function info() {
    let count = 0, bytes = 0;
    for (const d of list()) {
      if (d.files.some((f) => f.name !== 'm.abx')) count++;
      for (const f of d.files) bytes += f.size;
    }
    return { dir: root, recordings: count, bytes };
  }

  const ops = { info, list: () => ({ dirs: list() }), put, commit, get, stat, remove };
  return {
    root, ops,
    handle(msg) {
      const fn = Object.hasOwn(ops, msg?.op) ? ops[msg.op] : null;
      if (!fn) return { ok: false, error: 'Unknown backup operation' };
      try { return { ok: true, ...fn(msg.args || {}) }; }
      catch (e) { return { ok: false, error: e.code === 'bad_request' ? e.message : (e.code || 'error') + ': ' + String(e.message).slice(0, 200) }; }
    },
  };
}
