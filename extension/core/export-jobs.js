// Background exports (personal video): Studio writes everything a render needs into this database and asks the worker
// to start it; the export frame in the worker's offscreen document reads it back, so the render no longer needs
// Studio. A job's package stays until it is delivered or dismissed, so a failed or interrupted export can be retried
// with Studio closed. Its state (progress, result) lives in chrome.storage.local under STATE_KEY, written only by the
// worker (core/export-queue.js) and read by the toolbar panel, Library and Studio.
export const STATE_KEY = 'abxExportJobs';
export const JOB_ID = /^[a-f0-9]{32}$/;
const DB = 'offview-export-jobs';
const STORE = 'jobs';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = t.onabort = () => reject(t.error || new Error('Export job store failed'));
    });
  } finally { db.close(); }
}

export const putJobPackage = (id, pkg) => tx('readwrite', s => s.put(pkg, id));
export const getJobPackage = id => tx('readonly', s => s.get(id));
export const deleteJobPackage = id => tx('readwrite', s => s.delete(id));
export const jobPackageIds = () => tx('readonly', s => s.getAllKeys());

// A finished video kept for the Offview Cloud review (Upload to Offview Cloud) when Cloud was paired at the start: the
// background export no longer has Studio's save card, so Studio or Library offers the upload from this copy until
// the job is dismissed or its recording deleted.
async function receipts(create) {
  const root = await globalThis.navigator?.storage?.getDirectory?.();
  return root ? root.getDirectoryHandle('export-receipts', { create }) : null;
}
export async function putReceipt(id, blob) {
  const dir = await receipts(true);
  const out = await (await dir.getFileHandle(id + '.mp4', { create: true })).createWritable();
  try { await out.write(blob); await out.close(); } catch (e) { await out.abort().catch(() => {}); throw e; }
}
export async function getReceipt(id) {
  return (await (await receipts(false)).getFileHandle(id + '.mp4')).getFile();
}
// strict: a failure other than "there is no copy" is thrown (recording deletion keeps its purge owed).
export async function deleteReceipt(id, strict = false) {
  try { await (await receipts(false))?.removeEntry(id + '.mp4'); } catch (e) { if (strict && e?.name !== 'NotFoundError') throw e; }
}
// The job ids of every kept copy, for the worker's sweep of copies whose job is gone.
export async function receiptIds() {
  let dir;
  try { dir = await receipts(false); } catch (e) { if (e?.name === 'NotFoundError') return []; throw e; }
  const ids = [];
  if (dir) for await (const name of dir.keys()) { const id = /^([a-f0-9]{32})\.mp4$/.exec(name)?.[1]; if (id) ids.push(id); }
  return ids;
}

export const newJobId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');

// What the panel and Library show for one job.
export function jobLine(j) {
  const pct = Math.round(Math.min(1, Math.max(0, j.frac || 0)) * 100);
  if (j.status === 'queued') return 'Waiting to start…';
  if (j.status === 'running') return j.text || (pct ? `Rendering · ${pct}%` : 'Preparing…');
  if (j.status === 'delivering') return j.text || 'Saving the file…';
  if (j.status === 'done' && j.partial) return `Partly saved: stopped before the end${j.where ? ` · ${j.where}` : ''}`;
  if (j.status === 'done') return j.where ? `Saved · ${j.where}` : 'Saved';
  if (j.status === 'cancelled') return 'Cancelled. Nothing was saved. Retry renders it again; discard removes its data.';
  return j.message || 'The export failed. Nothing was saved.';
}
export const jobActive = j => j.status === 'queued' || j.status === 'running' || j.status === 'delivering';
