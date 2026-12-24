// Background exports in the worker (personal video from Studio): a queue of jobs whose state lives in
// chrome.storage.local (STATE_KEY), rendered one at a time by the export frame in an offscreen document, so Studio can
// be hidden, minimized or closed while it runs. No window or tab is opened or focused. The finished file goes to the
// native bridge's export folder when the bridge is connected, otherwise to the browser's downloads; either way the job
// is done only when a file of the rendered size is confirmed on disk. The panel, Library and Studio read the state
// and send cancel, retry and dismiss here.
import { STATE_KEY, JOB_ID, deleteJobPackage, deleteReceipt, getJobPackage, jobPackageIds, jobActive, receiptIds } from './export-jobs.js';

// Jobs whose package or kept copy still has to be removed: written before the job record goes, cleared once both
// are gone, and retried at every worker start, so a failed or interrupted removal is never forgotten.
export const OWED_KEY = 'abxExportOwed';

const HOST = 'export-host.html';
const SHARE = 'screen/share.html';
const KEEP = 20;
// One lane of a clean export as the job keeps it: its file name, lane number, kind and length.
const SURFACES = ['monitor', 'app', 'aside', 'window'];
// What an agent's film showed (core/film-video.js filmLog): times only. More of them than a row should hold: none, and the job says so.
const cleanFilm = film => {
  const lists = ['filmed', 'held', 'omitted', 'gaveWay'].map(k => [k, film[k]]);
  if (!lists.every(([, list]) => Array.isArray(list) && list.length <= 2000 && list.every(x => Array.isArray(x) && x.length <= 3 && x.every(Number.isFinite)))) return null;
  return Object.fromEntries(lists);
};
const cleanLane = l => ({ file: String(l?.file || '').slice(0, 120), lane: Number(l?.lane) || 0, kind: ['window', 'chat', 'terminal', 'task'].includes(l?.kind) ? l.kind : 'page',
  ...(l?.kind === 'window' && SURFACES.includes(l?.surface) && { surface: l.surface }),
  frames: Number.isSafeInteger(l?.frames) ? l.frames : 0, ...(Number.isFinite(l?.heldMs) && l.heldMs > 0 && { heldMs: Math.round(l.heldMs) }) });
const BRIDGE_PIECE_CHARS = 1500000;

export function installExportQueue({ files = () => null, releaseMedia = async () => false, diag = () => {}, browser = chrome, limits = {} } = {}) {
  const L = { hostWaitMs: 120000, downloadMs: 10 * 60 * 1000, stallMs: 5 * 60 * 1000, ...limits };
  let jobs = null, running = null, pumping = null, write = Promise.resolve();
  const transfers = new Map();
  const downloaded = new Map(); // job id -> the browser's download id of its file, until the job is marked done
  const discarding = new Set();
  const url = path => browser.runtime.getURL(path);

  async function load() {
    if (jobs) return jobs;
    const got = (await browser.storage.local.get(STATE_KEY))[STATE_KEY];
    jobs = Array.isArray(got) ? got.filter(j => JOB_ID.test(j?.id || '')) : [];
    return jobs;
  }
  // Every queued or running job stays; the history keeps the last KEEP that ended, and an older one goes with its
  // package and Cloud copy.
  function save() {
    const ended = jobs.filter(j => !jobActive(j));
    const drop = new Set(ended.slice(0, Math.max(0, ended.length - KEEP)));
    const evicted = [...drop].map(j => j.id);
    jobs = jobs.filter(j => !drop.has(j));
    const snapshot = jobs;
    if (evicted.length) write = write.then(() => owe(evicted));
    write = write.then(() => browser.storage.local.set({ [STATE_KEY]: snapshot })).catch(() => {});
    if (evicted.length) void write.then(() => settle(evicted));
    return write;
  }
  const find = id => jobs?.find(j => j.id === id);
  let owing = Promise.resolve();
  const owedNow = async () => { const got = (await browser.storage.local.get(OWED_KEY))[OWED_KEY]; return Array.isArray(got) ? got.filter(id => JOB_ID.test(id)) : []; };
  // add (or with done, remove) ids from the persisted list; serialized so two changes never lose each other
  function owe(ids, done = false) {
    owing = owing.then(async () => {
      const cur = await owedNow();
      const next = done ? cur.filter(id => !ids.includes(id)) : [...new Set([...cur, ...ids])];
      if (next.length !== cur.length) await browser.storage.local.set({ [OWED_KEY]: next });
    }).catch(() => {});
    return owing;
  }
  // removes the package and kept copy of each owed job; the ones that fail stay owed for the next start
  async function settle(ids) {
    const gone = [];
    for (const id of ids) {
      try { await deleteJobPackage(id); await deleteReceipt(id, true); gone.push(id); }
      catch (e) { diag('export.cleanup_owed', { error: (e && e.name) || 'Error' }); }
    }
    if (gone.length) await owe(gone, true);
    return gone.length === ids.length;
  }
  async function update(id, patch) {
    await load();
    const j = find(id);
    if (!j) return null;
    Object.assign(j, patch, { updatedAt: Date.now() });
    await save();
    return j;
  }

  async function contexts() {
    try { return await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }); } catch { return []; }
  }
  // An offscreen document that can hold export frames: Offview's export host, or the screen-sharing page while it
  // shares. The agent media page closes itself when idle; a job waits for it rather than interrupting it.
  // run: the attempt this host is for; once it is no longer the running one (cancelled, recording deleted) nothing
  // more is created or opened for it.
  async function ensureHost(id, run) {
    const until = Date.now() + L.hostWaitMs;
    const current = () => { if (running !== run) throw Object.assign(new Error('Cancelled'), { cancelled: true }); };
    for (;;) {
      current();
      const docs = await contexts();
      const doc = docs[0]?.documentUrl?.split(/[?#]/)[0];
      if (!doc) {
        current();
        try {
          await browser.offscreen.createDocument({ url: HOST, reasons: ['IFRAME_SCRIPTING', 'BLOBS', 'WORKERS'],
            justification: 'Render the video export you started in Studio while Studio is hidden or closed.' });
        } catch (e) {
          // another background page can be on its way before the browser lists it: look again until it is there
          if (!(await contexts()).length && (!/single offscreen/i.test(e?.message) || Date.now() > until)) throw e;
          await new Promise(r => setTimeout(r, 100));
        }
        continue;
      }
      if (doc === url(HOST) || doc === url(SHARE)) {
        for (let i = 0; i < 50; i++) {
          current();
          const r = await browser.runtime.sendMessage({ exportFrames: 'open', id }).catch(() => null);
          if (r?.ok) return doc === url(HOST) ? 'host' : 'share';
          await new Promise(r => setTimeout(r, 100));
        }
        throw new Error('The background export page did not answer.');
      }
      if (doc === url('media.html') && await releaseMedia().catch(() => false)) continue;
      if (Date.now() > until) throw new Error('Another Offview background job is still running. Retry when it finishes.');
      await update(id, { text: 'Waiting for another Offview background job to finish…' });
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  async function closeHost() {
    const docs = await contexts();
    if (docs[0]?.documentUrl?.split(/[?#]/)[0] !== url(HOST)) {
      await browser.runtime.sendMessage({ exportFrames: 'close' }).catch(() => null);
      return;
    }
    await browser.offscreen.closeDocument().catch(() => {});
  }

  function pump() {
    pumping ||= (async () => {
      try {
        await load();
        while (!running) {
          const next = jobs.find(j => j.status === 'queued');
          if (!next) break;
          const run = running = { id: next.id, at: Date.now() };
          await update(next.id, { status: 'running', frac: 0, text: 'Preparing the background renderer…', startedAt: Date.now() });
          diag('export.offscreen_start', { attempt: next.attempts || 1 });
          try { run.via = await ensureHost(next.id, run); }
          catch (e) {
            if (e.cancelled) continue;
            await finish(next.id, { status: 'failed', reason: 'host', message: String(e.message || e).slice(0, 200) });
          }
        }
      } finally { pumping = null; }
    })();
    return pumping;
  }

  async function finish(id, result) {
    await load();
    const j = find(id);
    if (!j || !jobActive(j)) return;
    const status = ['done', 'cancelled'].includes(result.status) ? result.status : 'failed';
    const downloadId = downloaded.get(id);
    downloaded.delete(id);
    const patch = { status, frac: status === 'done' ? 1 : j.frac, text: '', endedAt: Date.now(),
      message: result.message ? String(result.message).slice(0, 240) : undefined,
      ...(status === 'done' && { bytes: result.bytes, frames: result.frames, durationMs: result.durationMs, where: result.where, delivery: result.delivery, partial: !!result.partial,
        ...(j.agentJob && result.film && { film: cleanFilm(result.film) }),
        ...(Array.isArray(result.lanes) && { lanes: result.lanes.slice(0, 64).map(cleanLane) }),
        ...(result.receipt && { receipt: result.receipt }),
        // the browser's own number for the file, so that a page can show it in its folder (ui/export-saved.js)
        ...(Number.isInteger(downloadId) && { downloadId }) }) };
    await update(id, patch);
    diag(status === 'done' ? 'export.offscreen_done' : 'export.offscreen_end', { status, reason: result.reason || null, bytes: result.bytes || 0, frames: result.frames || 0, delivery: result.delivery || null, ms: Date.now() - (j.startedAt || Date.now()) });
    transfers.get(id)?.abort().catch(() => {});
    transfers.delete(id);
    if (status === 'done') await deleteJobPackage(id).catch(() => {});
    if (running?.id === id) {
      running = null;
      await browser.runtime.sendMessage({ exportFrames: 'close', id }).catch(() => null);
      if (!jobs.some(x => x.status === 'queued')) await closeHost();
      void pump();
    }
  }

  // Browser delivery: the export frame's blob URL becomes a download; done only when the browser reports the file
  // complete, still existing, and exactly the rendered size.
  async function download(id, { url: blobUrl, name, bytes }) {
    if (!browser.downloads?.download) return { ok: false, error: 'Browser downloads are unavailable.' };
    if (typeof blobUrl !== 'string' || !blobUrl.startsWith('blob:' + url('').replace(/\/$/, ''))) return { ok: false, error: 'Invalid file.' };
    const filename = safeName(name);
    let downloadId;
    try { downloadId = await browser.downloads.download({ url: blobUrl, filename, conflictAction: 'uniquify', saveAs: false }); }
    catch (e) { return { ok: false, error: 'The browser refused the download.' }; }
    const item = await new Promise(resolve => {
      let timer;
      const check = async () => {
        const [d] = await browser.downloads.search({ id: downloadId }).catch(() => []);
        if (d && d.state !== 'in_progress') { done(d); return true; }
        return false;
      };
      const changed = delta => { if (delta.id === downloadId && delta.state) void check(); };
      const done = d => { clearTimeout(timer); browser.downloads.onChanged.removeListener(changed); resolve(d); };
      browser.downloads.onChanged.addListener(changed);
      timer = setTimeout(() => done(null), L.downloadMs);
      void check();
    });
    if (!item || item.state !== 'complete') return { ok: false, error: item?.error ? `The download was interrupted (${item.error}).` : 'The download did not complete.' };
    if (!item.exists || item.bytesReceived !== bytes || (item.fileSize !== -1 && item.fileSize !== bytes) || !(bytes > 0)) {
      return { ok: false, error: 'The downloaded file does not match the rendered video.' };
    }
    downloaded.set(id, downloadId);
    return { ok: true, via: 'download', where: item.filename || filename, bytes };
  }

  async function onFrame(m, sender) {
    const from = sender.url?.split(/[?#]/)[0];
    if (from !== url('export.html') || new URL(sender.url).searchParams.get('job') !== m.id || running?.id !== m.id) return { ok: false };
    if (m.exportJob === 'progress') {
      const j = find(m.id);
      if (!j || !jobActive(j)) return { ok: false };
      await update(m.id, { ...(m.status === 'delivering' && { status: 'delivering' }), ...(m.frac != null && { frac: Number(m.frac) || 0 }),
        ...(typeof m.text === 'string' && { text: m.text.slice(0, 160) }), ...(Number.isSafeInteger(m.frames) && { frames: m.frames }),
        ...(Number.isFinite(m.rate) && { rate: m.rate }), ...(m.leftS === null || Number.isFinite(m.leftS) ? { leftS: m.leftS } : {}) });
      return { ok: true };
    }
    if (m.exportJob === 'diag') { diag(m.type, m.fields || {}); return { ok: true }; }
    if (m.exportJob === 'done') { await finish(m.id, m.result || { status: 'failed' }); return { ok: true }; }
    // a file made for an agent's job never lands in the browser's downloads
    if (m.exportJob === 'download') return find(m.id)?.agentJob ? { ok: false, error: 'The file could not be handed to its job.' } : download(m.id, m);
    if (m.exportJob === 'bridge-open') {
      const ch = files();
      if (!ch?.connected?.()) return { ok: false };
      const j = find(m.id);
      try {
        transfers.set(m.id, await ch.open(j.sessionId || 'recording', bridgeName(m.name, m.id), m.bytes, j.agentJob ? 'job' : 'exports'));
        return { ok: true };
      } catch (e) { return { ok: false, error: e.message }; }
    }
    const t = transfers.get(m.id);
    if (m.exportJob === 'bridge-chunk') {
      if (!t || typeof m.data !== 'string' || m.data.length > BRIDGE_PIECE_CHARS * 2) return { ok: false, error: 'No transfer.' };
      try {
        for (let i = 0; i < m.data.length; i += BRIDGE_PIECE_CHARS) {
          const piece = m.data.slice(i, i + BRIDGE_PIECE_CHARS);
          await t.chunk(piece, Math.floor(piece.length * 3 / 4) - (piece.endsWith('==') ? 2 : piece.endsWith('=') ? 1 : 0));
        }
        return { ok: true };
      } catch (e) { transfers.delete(m.id); return { ok: false, error: e.message }; }
    }
    if (m.exportJob === 'bridge-close') {
      if (!t) return { ok: false };
      transfers.delete(m.id);
      try {
        const r = await t.close();
        if (!(r.bytes > 0) || r.bytes !== m.bytes) return { ok: false, error: 'The saved file does not match the rendered video.' };
        return { ok: true, via: 'bridge', where: r.path, bytes: r.bytes };
      } catch (e) { return { ok: false, error: e.message }; }
    }
    if (m.exportJob === 'bridge-abort') { transfers.delete(m.id); await t?.abort().catch(() => {}); return { ok: true }; }
    return { ok: false };
  }

  // A running job is told to stop; one still starting (no frame yet) ends at once. A frame that does not answer is
  // ended after five seconds, unless it has started saving.
  async function cancel(id) {
    const run = running;
    if (run?.id === id && run.via) {
      await browser.runtime.sendMessage({ exportFrame: 'cancel', id }).catch(() => null);
      setTimeout(() => { if (running === run && find(id)?.status !== 'delivering') void finish(id, { status: 'cancelled' }); }, 5000);
    } else await finish(id, { status: 'cancelled' });
  }

  // The recording was deleted: its jobs stop and go, with their packages (a copy of its replay model and names) and
  // Cloud copies. Throws when a package could not be removed, so the delete stays owed (core/purges.js).
  async function forget(sessionId) {
    await load();
    const mine = jobs.filter(j => j.sessionId === sessionId);
    for (const j of mine) {
      if (jobActive(j)) {
        if (running?.id === j.id && running.via) await browser.runtime.sendMessage({ exportFrame: 'cancel', id: j.id }).catch(() => null);
        await finish(j.id, { status: 'cancelled', message: 'The recording was deleted.' });
      }
    }
    // files first: if one cannot be removed the records stay, and the owed delete finds them again
    for (const j of mine) { await deleteJobPackage(j.id); await deleteReceipt(j.id, true); }
    jobs = jobs.filter(j => j.sessionId !== sessionId);
    await save();
  }

  // The job and everything kept for it (the package Retry renders from, the copy kept for Cloud upload).
  async function discard(id) {
    const j = find(id);
    if (!j || jobActive(j) || discarding.has(id)) return { ok: false };
    // reserved before the first await, so a Retry from another view cannot restart the job being discarded
    discarding.add(id);
    try {
      await owe([id]);
      jobs = jobs.filter(x => x.id !== id);
      await save();
      const removed = await settle([id]);
      return { ok: true, ...(!removed && { pending: true }) };
    } finally { discarding.delete(id); }
  }
  // An export job of an agent (agent/owner-render.js) has its own record outside the browser: once it has ended here,
  // nothing is kept for a Retry.
  // Its file goes to that job, not to the export folder.
  const claim = id => update(id, { agentJob: true });
  async function dismiss(id) {
    await load();
    for (let i = 0; i < 100 && jobActive(find(id) || {}); i++) await new Promise(r => setTimeout(r, 100));
    return discard(id);
  }

  const fromPage = (sender, pages) => !sender.tab ? false : pages.some(p => sender.url?.split(/[?#]/)[0] === url(p));
  async function onMessage(m, sender) {
    if (sender.id !== browser.runtime.id) return { ok: false };
    await load();
    if (m.exportJob === 'host-ready') return { ok: true };
    if (!['start', 'cancel', 'retry', 'dismiss', 'list'].includes(m.exportJob)) return onFrame(m, sender);
    const people = ['popup.html', 'library.html', 'viewer.html'];
    if (!sender.tab && !(sender.url?.split(/[?#]/)[0] === url('popup.html'))) return { ok: false };
    if (sender.tab && !fromPage(sender, people)) return { ok: false };
    if (m.exportJob === 'list') return { ok: true, jobs };
    if (!JOB_ID.test(m.id || '')) return { ok: false };
    const j = find(m.id);
    if (m.exportJob === 'start') {
      if (!fromPage(sender, ['viewer.html']) || j) return { ok: false };
      if (!(await jobPackageIds().catch(() => [])).includes(m.id)) return { ok: false, error: 'The export data was not saved.' };
      jobs.push({ id: m.id, sessionId: typeof m.sessionId === 'string' ? m.sessionId.slice(0, 40) : null, title: String(m.title || 'Video').slice(0, 120),
        status: 'queued', frac: 0, text: '', attempts: 1, ...(m.agentJob === true && { agentJob: true }), createdAt: Date.now(), updatedAt: Date.now() });
      await save();
      void pump();
      return { ok: true };
    }
    if (!j) return { ok: false };
    if (m.exportJob === 'cancel') {
      if (!jobActive(j)) return { ok: false };
      // Saving cannot be undone halfway: once the file is being written the job finishes.
      if (j.status === 'delivering') return { ok: false, error: 'The file is already being saved.' };
      await cancel(m.id);
      return { ok: true };
    }
    if (m.exportJob === 'retry') {
      if (jobActive(j) || j.status === 'done' || discarding.has(m.id)) return { ok: false };
      if (!(await jobPackageIds().catch(() => [])).includes(m.id)) return { ok: false, error: 'This export can no longer be retried. Start it again from Studio.' };
      if (discarding.has(m.id) || !find(m.id)) return { ok: false, error: 'This export is being discarded.' };
      await update(m.id, { status: 'queued', frac: 0, text: '', message: undefined, attempts: (j.attempts || 1) + 1 });
      void pump();
      return { ok: true };
    }
    if (m.exportJob === 'dismiss') return discard(m.id);
    return { ok: false };
  }

  // Worker start: a job that was rendering when the worker or browser stopped is resumed if its frame still runs,
  // and otherwise marked interrupted with Retry. Packages without a job are removed once they are an hour old (a
  // younger one may be Studio's, written just before it asks to start).
  async function init() {
    await load();
    const live = (await contexts()).length ? (await browser.runtime.sendMessage({ exportFrames: 'list' }).catch(() => null))?.ids || [] : [];
    for (const j of jobs) {
      if (!jobActive(j)) continue;
      if (live.includes(j.id) && !running) running = { id: j.id, at: Date.now() };
      else if (j.status !== 'queued') Object.assign(j, { status: 'failed', reason: 'interrupted', message: 'The export was interrupted when the browser closed. Retry to render it again.', text: '' });
    }
    await save();
    const ids = new Set(jobs.map(j => j.id));
    await settle((await owedNow().catch(() => [])).filter(id => !ids.has(id)));
    for (const id of await jobPackageIds().catch(() => [])) {
      if (ids.has(id)) continue;
      const pkg = await getJobPackage(id).catch(() => null);
      if (!(pkg?.createdAt > Date.now() - 60 * 60 * 1000)) await deleteJobPackage(id).catch(() => {});
    }
    // a kept copy is written only while its job runs, so one without a job is left over from a failed removal
    for (const id of await receiptIds().catch(() => [])) if (!ids.has(id)) await deleteReceipt(id).catch(() => {});
    void pump();
  }

  return { onMessage, init, pump, forget, claim, dismiss, cancel: async id => { await load(); if (jobActive(find(id) || {})) await cancel(id); }, get running() { return running?.id || null; } };
}

export function safeName(name) {
  const clean = String(name || 'offview-video.mp4').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/^[.\s-]+/, '').slice(0, 120);
  return clean || 'offview-video.mp4';
}
// The bridge's export folder takes a name from a closed grammar; the job id keeps two exports from replacing each other.
export function bridgeName(name, id) {
  const ext = /\.(mp4|webm|zip)$/i.exec(name || '')?.[1]?.toLowerCase() || 'mp4';
  const base = String(name || 'offview-video').replace(/\.[a-z0-9]+$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 80) || 'offview-video';
  return `${base}-${String(id).slice(0, 8)}.${ext}`;
}
