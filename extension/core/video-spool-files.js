export const SPOOL_DIRECTORY = 'video-exports-v1';
export const SPOOL_SCHEMA_VERSION = 5;
export const SPOOL_FILE = /^([a-f0-9]{64})(?:-[a-f0-9-]{36}\.video(?:\.(?:lengths|delivered))?|\.json)$/;
export const MAX_VIDEO_WRITE = 32 * 1024 ** 2;
const TTL = 24 * 60 * 60 * 1000;
const OWNER = /^recording-[a-f0-9]{64}$/;
export const spoolLock = (id) => `${SPOOL_DIRECTORY}:${id}`;

export async function videoSpoolOwner(id, session) {
  if (typeof id !== 'string' || !id) return null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  const dir = 'recording-' + Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
  return { id, dir, startedAt: session?.startedAt, importedAt: session?.importedAt, revision: session?.sourceRevision };
}

export function withVideoSpoolOwner(owner, mode, callback) {
  if (!owner || !globalThis.navigator?.locks) return callback();
  return navigator.locks.request(spoolLock(owner.dir), { mode }, callback);
}

export async function videoSpoolDirectory(owner, create = false) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(SPOOL_DIRECTORY, { create });
  return owner ? dir.getDirectoryHandle(owner.dir, { create }) : dir;
}

export const sameRecording = (session, revision) => session.sourceRevision === revision || !!session.earlierRevisions?.includes(revision);

export async function checkVideoSpoolOwner(owner) {
  if (!owner) return;
  const { openDB, get } = await import('../db.js');
  const db = await openDB();
  try {
    const session = await get(db, 'sessions', owner.id);
    if (!session || (owner.startedAt != null && session.startedAt !== owner.startedAt) ||
        (owner.importedAt != null && session.importedAt !== owner.importedAt) ||
        (owner.revision != null && !sameRecording(session, owner.revision))) {
      throw new DOMException('The source recording changed or was deleted. No video was saved.', 'NotFoundError');
    }
  } finally { db.close(); }
}

export async function removeSpoolEntry(dir, name) {
  try { await dir.removeEntry(name); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
}

export async function purgeVideoStaging(owner) {
  if (!owner || !globalThis.navigator?.storage?.getDirectory) return;
  try { await (await videoSpoolDirectory(null)).removeEntry(owner.dir, { recursive: true }); }
  catch (e) { if (e.name === 'NotFoundError') return; throw e; }
}

export async function sweepVideoSpools(dir, now = Date.now()) {
  if (!dir) {
    try { dir = await videoSpoolDirectory(null); }
    catch (e) { if (e.name === 'NotFoundError') return; throw e; }
  }
  const expire = now - TTL;
  for await (const [name, handle] of dir) {
    if (handle.kind === 'directory' && OWNER.test(name)) {
      await navigator.locks.request(spoolLock(name), { ifAvailable: true }, (lock) => lock && sweepVideoSpools(handle, now));
      continue;
    }
    const match = SPOOL_FILE.exec(name);
    if (!match || handle.kind !== 'file') continue;
    await navigator.locks.request(spoolLock(match[1]), { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      try {
        if ((await handle.getFile()).lastModified < expire) await removeSpoolEntry(dir, name);
      } catch (e) { if (e.name !== 'NotFoundError') throw e; }
    });
  }
}
