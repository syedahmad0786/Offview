import { checkVideoSpoolOwner, MAX_VIDEO_WRITE, removeSpoolEntry, SPOOL_FILE, SPOOL_SCHEMA_VERSION, spoolLock, videoSpoolDirectory, withVideoSpoolOwner } from './video-spool-files.js';
import { openPrivacyState, sealPrivacyState } from './video-spool-privacy.js';

const MAX_OUTPUT = 48 * 1024 ** 3;
const MAX_MANIFEST = 1536 * 1024;
const MAX_FRAGMENTS = 2_000_000;
const SIZE_BYTES = 4;
let owner, dir, key, name, file, ledger, next = 0, sequence = 0, bytes = 0, signature, durable, total, unlock, lockRequest;
let chain = new Uint8Array(32);
let checkedAt = -Infinity;

const gone = (e) => e.name === 'NotFoundError';
const remove = (name) => removeSpoolEntry(dir, name);
const checkpointName = () => key + '.json';
const ledgerName = () => name + '.lengths';
const quotaError = (message) => new DOMException(message, 'QuotaExceededError');
const corrupt = () => new DOMException('The saved video checkpoint is damaged. Start the export again to rebuild it.', 'DataError');
const isHex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const hex = (data) => Array.from(data, (n) => n.toString(16).padStart(2, '0')).join('');
const identityOf = ({ version, name, next, sequence, bytes, signature, digest }) => JSON.stringify([version, key, name, next, sequence, bytes, signature, digest]);

async function hashFragment(previous, data) {
  const input = new Uint8Array(32 + SIZE_BYTES + 32);
  input.set(previous);
  new DataView(input.buffer).setUint32(32, data.byteLength);
  input.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), 32 + SIZE_BYTES);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input));
}

async function using(handle, fn) {
  const access = await handle.createSyncAccessHandle();
  try { return await fn(access); } finally { access.close(); }
}

function write(access, data, at) {
  let offset = 0;
  while (offset < data.length) {
    const n = access.write(data.subarray(offset), { at: at + offset });
    if (!n) throw quotaError('The local video file could not be written.');
    offset += n;
  }
}

function read(access, data, at) {
  let offset = 0;
  while (offset < data.length) {
    const n = access.read(data.subarray(offset), { at: at + offset });
    if (!n) throw corrupt();
    offset += n;
  }
}

async function verify(saved) {
  const lengths = new Uint8Array(saved.sequence * SIZE_BYTES);
  await using(ledger, (index) => read(index, lengths, 0));
  const view = new DataView(lengths.buffer);
  return using(file, async (access) => {
    if (access.getSize() < saved.bytes) throw corrupt();
    let offset = 0, digest = new Uint8Array(32), lastProgress = 0;
    const buffer = new Uint8Array(Math.min(saved.bytes, MAX_VIDEO_WRITE));
    for (let at = 0; at < lengths.byteLength; at += SIZE_BYTES) {
      const size = view.getUint32(at);
      if (!size || size > MAX_VIDEO_WRITE || offset + size > saved.bytes) throw corrupt();
      const part = buffer.subarray(0, size);
      read(access, part, offset);
      digest = await hashFragment(digest, part);
      offset += size;
      if (Date.now() - lastProgress > 500) { self.postMessage({ progress: true }); lastProgress = Date.now(); }
    }
    if (offset !== saved.bytes || hex(digest) !== saved.digest) throw corrupt();
    access.truncate(saved.bytes);
    access.flush();
    return digest;
  });
}

async function releaseLock() {
  if (!unlock) return;
  unlock();
  unlock = null;
  await lockRequest;
}

function validCheckpoint(x) {
  return x?.version === SPOOL_SCHEMA_VERSION && typeof x.name === 'string' && SPOOL_FILE.exec(x.name)?.[1] === key && x.name.endsWith('.video') &&
    Number.isSafeInteger(x.next) && x.next > 0 && x.next <= total &&
    Number.isSafeInteger(x.sequence) && x.sequence > 0 && x.sequence <= Math.min(x.next, MAX_FRAGMENTS) &&
    Number.isSafeInteger(x.bytes) && x.bytes > 0 && x.bytes <= MAX_OUTPUT &&
    isHex(x.signature) && isHex(x.digest) &&
    typeof x.privacy?.iv === 'string' && typeof x.privacy?.data === 'string';
}

async function open(opts) {
  ({ key, durable, total } = opts);
  dir = await videoSpoolDirectory(owner, true);
  await new Promise((resolve, reject) => {
    lockRequest = navigator.locks.request(spoolLock(key), { ifAvailable: true }, (lock) => {
      if (!lock) throw new Error('This video export is already running.');
      return new Promise((release) => { unlock = release; resolve(); });
    });
    lockRequest.catch(reject);
  });
  if (durable) {
    let manifest;
    try {
      manifest = await (await dir.getFileHandle(checkpointName())).getFile();
    } catch (e) { if (!gone(e)) throw e; }
    if (manifest) {
      try {
        const saved = manifest.size <= MAX_MANIFEST && JSON.parse(await manifest.text());
        if (typeof saved?.name === 'string' && SPOOL_FILE.exec(saved.name)?.[1] === key && saved.name.endsWith('.video')) name = saved.name;
        if (!validCheckpoint(saved)) throw corrupt();
        const privacy = await openPrivacyState(saved.privacy, identityOf(saved));
        file = await dir.getFileHandle(name);
        ledger = await dir.getFileHandle(ledgerName());
        chain = await verify(saved);
        ({ next, sequence, bytes, signature } = saved);
        await using(ledger, (index) => { index.truncate(sequence * SIZE_BYTES); index.flush(); });
        return { next, sequence, privacy };
      } catch (e) {
        if (gone(e) || ['DataError', 'OperationError', 'SyntaxError', 'InvalidCharacterError'].includes(e.name)) throw corrupt();
        throw e;
      }
    }
  }
  name = `${key}-${crypto.randomUUID()}.video`;
  file = await dir.getFileHandle(name, { create: true });
  if (durable) ledger = await dir.getFileHandle(ledgerName(), { create: true });
  return { next, sequence };
}

async function append({ buffer, checkpoint }) {
  if (buffer instanceof Blob) {
    if (buffer.size > MAX_VIDEO_WRITE) throw quotaError('A video write exceeded its size limit.');
    buffer = await buffer.arrayBuffer();
  }
  const data = new Uint8Array(buffer);
  if (!data.length || data.length > MAX_VIDEO_WRITE || bytes + data.length > MAX_OUTPUT) {
    throw quotaError('The video exceeded its local export size limit. Try a shorter selection.');
  }
  if (checkpoint) {
    if (checkpoint.frame <= next || checkpoint.frame > total || checkpoint.sequence !== sequence + 1 || checkpoint.sequence > MAX_FRAGMENTS ||
        (signature && checkpoint.codec !== signature)) {
      throw new Error('The MP4 encoding changed. Restart the export to create a consistent video.');
    }
  }
  if (bytes - checkedAt >= 32 * 1024 ** 2) {
    const { usage, quota } = await navigator.storage.estimate();
    if (Number.isFinite(quota) && Number.isFinite(usage) && quota - usage < data.length + 4 * 1024 ** 2) {
      throw quotaError('Not enough local storage for the video. Free space or try a shorter selection.');
    }
    checkedAt = bytes;
  }
  const committing = durable && checkpoint?.privacy;
  await using(file, (access) => {
    write(access, data, bytes);
    if (committing) access.flush();
  });
  bytes += data.length;
  if (checkpoint) {
    ({ frame: next, sequence, codec: signature } = checkpoint);
    if (committing) {
      chain = await hashFragment(chain, data);
      const size = new Uint8Array(SIZE_BYTES);
      new DataView(size.buffer).setUint32(0, data.length);
      await using(ledger, (access) => {
        write(access, size, (sequence - 1) * SIZE_BYTES);
        access.flush();
      });
      const handle = await dir.getFileHandle(checkpointName(), { create: true });
      const writable = await handle.createWritable();
      try {
        const manifest = { version: SPOOL_SCHEMA_VERSION, name, next, sequence, bytes, signature, digest: hex(chain) };
        manifest.privacy = await sealPrivacyState(checkpoint.privacy, identityOf(manifest));
        await writable.write(JSON.stringify(manifest));
        await writable.close();
      } catch (e) { await writable.abort().catch(() => {}); throw e; }
    }
  }
  return { bytes, next };
}

async function finish() {
  if (!bytes) throw new Error('The video file is empty.');
  // Keep a just-finished download out of the expiry sweep, even if its last
  // fragment was checkpointed almost a day ago and recovery had nothing to append.
  const firstByte = new Uint8Array(1);
  await using(file, (access) => {
    if (access.getSize() !== bytes || access.read(firstByte, { at: 0 }) !== 1) throw corrupt();
    write(access, firstByte, 0);
    access.flush();
  });
  if (durable) { await remove(checkpointName()); await remove(ledgerName()); }
  const result = await file.getFile();
  await releaseLock();
  return result;
}

async function discard() {
  if (!unlock) return;
  try {
    if (durable) await remove(checkpointName());
    if (name) {
      await remove(ledgerName());
      await remove(name);
    }
  } finally { await releaseLock(); }
}

const requests = { open, append, finish, discard };
self.onmessage = async ({ data: { op, payload } }) => {
  if (op === 'open') owner = payload.owner;
  try {
    const value = await withVideoSpoolOwner(owner, 'shared', async () => {
      if (op !== 'discard') await checkVideoSpoolOwner(owner);
      return requests[op](payload);
    });
    self.postMessage({ value });
  }
  catch (e) { self.postMessage({ error: { name: e.name, message: e.message } }); }
};
