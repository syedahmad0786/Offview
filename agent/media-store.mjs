// The bridge's media folder: the extension streams files (frames, sheets, video, JSON, Markdown) over the
// native-messaging port as { type: 'file', xfer, op: open | chunk | close | abort } and the host writes them into
// one folder it owns, answering each message with { type: 'file-ack', xfer, op, ok, ... }. A path is never taken
// from a request: only a recording id and a relative name from a closed grammar. Data goes to <final>.<xfer>.part
// (mode 0600) while a streaming SHA-256 is kept, and is renamed over the final file on close; the folder is then
// trimmed to its size cap, oldest files first. Failures remove the temp file and never throw out of onBrowser.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { IS_WIN } from './paths.mjs';
import { restrictToUser } from './winacl.mjs';

export const MEDIA_NAME = /^(?!.*\.\.)(?:(?:frames|sheets)\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(?:mp4|json|md|jpg|png|otio)$/;
// Personal video exports from the extension's background renderer: a video or a ZIP of scene clips, never trimmed.
export const EXPORT_NAME = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(?:mp4|webm|zip)$/;
export const RECORDING_ID = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const XFER = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_CHUNK_CHARS = 1500000;

export function mediaRoot(env = process.env) {
  if (env.OFFVIEW_MEDIA_DIR) return path.resolve(env.OFFVIEW_MEDIA_DIR);
  return path.join(path.resolve(env.OFFVIEW_EXPORT_DIR || path.join(os.homedir(), 'Offview exports')), 'media');
}

export function exportsRoot(env = process.env) {
  return path.join(path.resolve(env.OFFVIEW_EXPORT_DIR || path.join(os.homedir(), 'Offview exports')), 'videos');
}

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function realLocation(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (e) {
    if (e.code !== 'ENOENT' || path.dirname(file) === file) throw e;
    return path.join(realLocation(path.dirname(file)), path.basename(file));
  }
}

export function insideMediaRoot(file, root = mediaRoot()) {
  try {
    const real = realLocation(path.resolve(file));
    const base = realLocation(path.resolve(root));
    return real !== base && inside(base, real);
  } catch (e) { return false; }
}

const refuse = (message) => Object.assign(new Error(message), { public: true });
const CODES = { ENOSPC: 'The disk is full', EDQUOT: 'The disk quota is exceeded', EACCES: 'Permission denied in the media folder', EPERM: 'Permission denied in the media folder', EBUSY: 'The file is in use', EEXIST: 'The file is in use', EMFILE: 'Too many open files', ENOTDIR: 'The media folder is not usable' };
const publicMessage = (e) => (e && e.public ? e.message : CODES[e && e.code] || 'Could not write the file');

function decodeBase64(data) {
  if (typeof data !== 'string' || data.length > MAX_CHUNK_CHARS || data.length % 4 || !BASE64.test(data)) return null;
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const buf = Buffer.from(data, 'base64');
  return buf.length === data.length / 4 * 3 - pad ? buf : null;
}

const isDir = (p) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); if (st && (st.isSymbolicLink() || !st.isDirectory())) throw refuse('The media folder is not usable'); return !!st; };

export function createMediaStore({ root = mediaRoot(), names = MEDIA_NAME, agentDir, maxFileBytes = 2 * 1024 ** 3, maxTotalBytes = (Number(process.env.OFFVIEW_MEDIA_MAX_MB) || 2048) * 1024 ** 2, maxOpen = 4, idleMs = 60000, log = () => {}, now = Date.now, win = IS_WIN, restrict = restrictToUser } = {}) {
  root = path.resolve(root);
  const xfers = new Map();
  let timer = null;

  function drop(id) {
    const t = xfers.get(id);
    if (!t) return;
    xfers.delete(id);
    try { fs.closeSync(t.fd); } catch (e) { /* closed */ }
    try { fs.rmSync(t.tmp, { force: true }); } catch (e) { log('media: could not remove ' + t.tmp + ': ' + e.message); }
    if (!xfers.size && timer) { clearInterval(timer); timer = null; }
  }

  function sweep() {
    const t0 = now();
    for (const [id, t] of xfers) if (t0 - t.last > idleMs) { log('media: transfer ' + id + ' idle, aborted'); drop(id); }
  }

  function prepareRoot() {
    if (agentDir) {
      const agent = path.resolve(agentDir);
      if (inside(agent, root) || inside(realLocation(agent), realLocation(root))) throw refuse('The media folder cannot be inside the Offview agent folder');
    }
    const fresh = !fs.existsSync(root);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fresh && win) {
      try { restrict(root, { folder: true }); } catch (e) { try { fs.rmdirSync(root); } catch (e2) { /* not empty */ } throw e; }
    }
    const st = fs.statSync(root);
    if (!st.isDirectory() || (!win && st.uid !== process.getuid())) throw refuse('The media folder must be a directory owned by you');
    if (fresh && !win) fs.chmodSync(root, 0o700);
    try { fs.writeFileSync(path.join(root, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }

  function open(id, m) {
    if (xfers.has(id)) throw refuse('Transfer is already open');
    if (typeof m.recording !== 'string' || !RECORDING_ID.test(m.recording)) throw refuse('Invalid recording id');
    if (typeof m.name !== 'string' || !names.test(m.name)) throw refuse('Invalid file name');
    if (m.size !== undefined && (!Number.isSafeInteger(m.size) || m.size < 0)) throw refuse('Invalid file size');
    if (m.size > maxFileBytes) throw refuse('The file is too large');
    if (xfers.size >= maxOpen) throw refuse('Too many open transfers');
    prepareRoot();
    const parts = m.name.split('/');
    const folders = [m.recording, ...parts.slice(0, -1)];
    let dir = root;
    for (const f of folders) {
      dir = path.join(dir, f);
      if (!isDir(dir)) {
        try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        isDir(dir);
      }
    }
    const real = realLocation(dir), want = path.join(realLocation(root), ...folders);
    if (win ? real.toLowerCase() !== want.toLowerCase() : real !== want) throw refuse('The media folder is not usable');
    const final = path.join(dir, parts[parts.length - 1]);
    const st = fs.lstatSync(final, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw refuse('The target exists and is not a regular file');
    const tmp = final + '.' + id + '.part';
    const fd = fs.openSync(tmp, 'wx', 0o600);
    xfers.set(id, { fd, tmp, final, hash: crypto.createHash('sha256'), bytes: 0, seq: 0, last: now() });
    if (!timer) { timer = setInterval(() => { try { sweep(); } catch (e) { /* best effort */ } }, Math.max(1000, Math.min(idleMs, 30000))); timer.unref?.(); }
    return {};
  }

  function chunk(id, m) {
    const t = xfers.get(id);
    if (!t) throw refuse('No such transfer');
    if (m.seq !== t.seq) throw refuse('Out of order chunk');
    const buf = decodeBase64(m.data);
    if (!buf) throw refuse('Invalid chunk data');
    if (t.bytes + buf.length > maxFileBytes) throw refuse('The file is too large');
    for (let off = 0; off < buf.length;) off += fs.writeSync(t.fd, buf, off, buf.length - off);
    t.hash.update(buf);
    t.bytes += buf.length;
    t.seq++;
    t.last = now();
    return { seq: m.seq };
  }

  function close(id, m) {
    const t = xfers.get(id);
    if (!t) throw refuse('No such transfer');
    if (m.bytes !== t.bytes) throw refuse('Byte count does not match');
    fs.fsyncSync(t.fd);
    fs.closeSync(t.fd);
    t.fd = -1;
    const st = fs.lstatSync(t.final, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw refuse('The target exists and is not a regular file');
    fs.renameSync(t.tmp, t.final);
    xfers.delete(id);
    if (!xfers.size && timer) { clearInterval(timer); timer = null; }
    try { evict(t.final); } catch (e) { log('media: eviction failed: ' + e.message); }
    return { path: t.final, bytes: t.bytes, sha256: t.hash.digest('hex') };
  }

  function evict(keep) {
    if (!Number.isFinite(maxTotalBytes)) return;
    const files = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile() && !ent.name.endsWith('.part') && !(dir === root && ent.name === '.gitignore')) {
          const st = fs.lstatSync(p, { throwIfNoEntry: false });
          if (st && st.isFile()) files.push({ p, size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    walk(root);
    let total = files.reduce((n, f) => n + f.size, 0);
    if (total <= maxTotalBytes) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const f of files) {
      if (total <= maxTotalBytes) break;
      if (f.p === keep) continue;
      try { fs.unlinkSync(f.p); } catch (e) { continue; }
      total -= f.size;
      log('media: evicted ' + f.p);
      for (let d = path.dirname(f.p); d !== root && inside(root, d); d = path.dirname(d)) {
        try { fs.rmdirSync(d); } catch (e) { break; }
      }
    }
  }

  const OPS = { open, chunk, close, abort: (id) => { drop(id); return {}; } };

  function onBrowser(m, send) {
    const id = m && typeof m.xfer === 'string' && m.xfer.length <= 64 ? m.xfer : null;
    const op = m && typeof m.op === 'string' && m.op.length <= 16 ? m.op : null;
    let reply;
    try {
      sweep();
      if (!id || !XFER.test(id)) throw refuse('Invalid transfer id');
      if (!Object.hasOwn(OPS, op)) throw refuse('Unknown file operation');
      reply = { type: 'file-ack', xfer: id, op, ok: true, ...OPS[op](id, m) };
    } catch (e) {
      if (!e || !e.public) log('media: ' + op + ' failed: ' + (e && e.message));
      if (id && XFER.test(id)) drop(id);
      reply = { type: 'file-ack', xfer: id, op, ok: false, error: publicMessage(e) };
      if (op === 'chunk' && Number.isSafeInteger(m.seq)) reply.seq = m.seq;
    }
    try { send(reply); } catch (e) { log('media: reply failed: ' + e.message); }
  }

  function abortAll() {
    for (const id of [...xfers.keys()]) drop(id);
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { root, onBrowser, abortAll, open: () => xfers.size };
}
