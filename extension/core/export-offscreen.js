// The export frame's host when it runs in the worker's offscreen document (export.html?surface=offscreen&job=…):
// the same interface Studio's host gives export.js (viewer-export.js startExportWindow), built from the job package
// Studio left in core/export-jobs.js, so the background renderer runs with Studio hidden, minimized or closed.
// Progress, the file and the result go to the worker (core/export-queue.js), the only part with chrome.downloads and
// the native bridge. The file counts as saved only when the worker has read back a file of the rendered size.
import { getJobPackage, putReceipt, JOB_ID } from './export-jobs.js';

const send = message => chrome.runtime.sendMessage(message).catch(() => null);
const PIECE = 768 * 1024;

function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Throughput as the person sees it: frames finished per wall-clock second over the last minute (stalls, page loads
// and a busy machine included), and the time left at that rate. Null until five seconds of samples exist. A video often
// starts with quick frames (a title, a still page), so the first estimates grow: steady says that the expected end has
// hardly moved for 20 seconds, and only then is a time shown.
export function measuredRate(samples, frames, frac, now = Date.now(), windowMs = 60000) {
  samples.push({ t: now, frames });
  while (samples.length > 2 && now - samples[1].t >= windowMs) samples.shift();
  const first = samples[0], span = now - first.t;
  if (span < 5000 || !(frac > 0)) return null;
  const rate = (frames - first.frames) * 1000 / span;
  const total = Math.round(frames / Math.min(1, frac));
  const leftS = rate > 0 ? (total - frames) / rate : Infinity;
  const ends = samples.ends ||= [];
  ends.push({ t: now, at: now + leftS * 1000 });
  while (ends.length > 2 && now - ends[1].t >= 20000) ends.shift();
  const at = ends.map(e => e.at), moved = Math.max(...at) - Math.min(...at);
  const steady = now - ends[0].t >= 20000 && moved <= Math.max(15000, leftS * 200);
  return { rate, total, leftS, steady };
}
export function rateText(frames, m) {
  const left = !Number.isFinite(m.leftS) ? 'stalled' : m.leftS < 90 ? 'under 2 min left' : m.leftS < 5400 ? `about ${Math.round(m.leftS / 60)} min left` : `about ${(m.leftS / 3600).toFixed(1)} h left`;
  const rate = m.rate >= 1 ? `${m.rate.toFixed(1)} frames/s` : `${Math.round(m.rate * 60)} frames/min`;
  return `Frame ${frames} of ${m.total} · ${rate}${m.steady || left === 'stalled' ? ' · ' + left : ''}`;
}

// Result fields the panel and Library may show; diagnostics stay out of storage.
function summary(x) {
  const keep = ['status', 'reason', 'message', 'bytes', 'frames', 'durationMs', 'width', 'height', 'partial', 'delivery', 'mime', 'clips', 'omittedDurationMs', 'lanes', 'film'];
  return Object.fromEntries(keep.filter(k => x?.[k] !== undefined && x[k] !== null).map(k => [k, x[k]]));
}

export async function offscreenHost(id) {
  if (!JOB_ID.test(id || '')) return null;
  const pkg = await getJobPackage(id).catch(() => null);
  if (!pkg?.job || !pkg.model) return null;
  const ask = (op, extra = {}) => send({ exportJob: op, id, ...extra });
  let last = 0, timer = 0, pending = null, saved = null;
  const samples = [];
  const flush = () => {
    clearTimeout(timer);
    timer = 0;
    if (!pending || host.ended) return;
    last = Date.now();
    const p = pending;
    pending = null;
    void ask('progress', p);
  };
  const host = {
    id, attempt: 1, inline: true, background: true, offscreen: true, noRefocus: true, recoversHidden: false,
    personVideo: true, nativeAvailable: false, destination: null, abort: null, windowClosed: false, ended: false,
    job: pkg.job, model: pkg.model, indexed: !!pkg.indexed, limits: pkg.limits || {}, settings: pkg.settings,
    knownNames: new Set(pkg.knownNames || []), selfTerms: new Set(pkg.selfTerms || []),
    recordingRevision: pkg.recordingRevision, recordingId: pkg.recordingId ?? null,
    blurOpts: () => pkg.blurOptions,
    diag: (type, fields) => { void ask('diag', { type: String(type).slice(0, 60), fields: fields && JSON.parse(JSON.stringify(fields)) }); },
    toast() {},
    startup(phase, text) {
      if (host.ended) return false;
      host.progress({ text });
      return true;
    },
    ready: () => !host.ended,
    launchFailed(reason, message) {
      host.done({ status: 'failed', reason, message: message || 'The background export could not start. Retry from the Offview panel or Library.' });
    },
    progress(p) {
      if (host.ended || saved) return;
      const m = Number.isSafeInteger(p.frames) && p.frac != null ? measuredRate(samples, p.frames, p.frac) : null;
      const line = m ? rateText(p.frames, m) : p.text;
      const text = line && p.frac != null ? `${Math.floor(Math.min(1, p.frac) * 100)}% · ${line}` : line;
      pending = { ...pending, ...(p.frac != null && { frac: Math.min(1, p.frac) }), ...(text && { text: String(text).slice(0, 160) }),
        ...(Number.isSafeInteger(p.frames) && { frames: p.frames }), ...(m && { rate: +m.rate.toFixed(2), leftS: m.steady && Number.isFinite(m.leftS) ? Math.round(m.leftS) : null }) };
      if (Date.now() - last >= 1000) flush();
      else if (!timer) timer = setTimeout(flush, 1000 - (Date.now() - last));
    },
    // Called by export.js save() once the file is final. Resolves with the delivery when a file of blob.size bytes is
    // confirmed on disk; throws otherwise, and the export ends failed (nothing reported as saved).
    async deliver(blob, name, video) {
      if (host.ended || saved) throw new Error('This export already ended.');
      if (host.cancelled) throw new Error('The export was cancelled before saving.');
      if (!blob?.size) throw new Error('The rendered video is empty.');
      flush();
      saved = 'pending';
      await ask('progress', { status: 'delivering', text: 'Saving the file…' });
      let answer = null;
      const bridge = await ask('bridge-open', { name, bytes: blob.size });
      if (bridge?.ok) {
        try {
          for (let at = 0, seq = 0; at < blob.size; at += PIECE, seq++) {
            const bytes = new Uint8Array(await blob.slice(at, at + PIECE).arrayBuffer());
            const ack = await ask('bridge-chunk', { seq, data: base64(bytes), n: bytes.length });
            if (!ack?.ok) throw new Error(ack?.error || 'The bridge stopped accepting the file.');
            void ask('progress', { status: 'delivering', text: `Saving to the export folder · ${Math.round((at + bytes.length) / blob.size * 100)}%` });
          }
          answer = await ask('bridge-close', { bytes: blob.size });
        } catch (e) { answer = { ok: false, error: e.message }; }
        if (!answer?.ok) {
          await ask('bridge-abort');
          host.diag('export.offscreen_bridge_failed', { error: String(answer?.error || '').slice(0, 120) });
          answer = null;
        }
      }
      if (!answer) {
        const url = URL.createObjectURL(blob);
        try { answer = await ask('download', { url, name, bytes: blob.size }); }
        finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
      }
      if (!answer?.ok) {
        saved = null;
        throw Object.assign(new Error(answer?.error || 'The file could not be saved.'), { delivery: true });
      }
      saved = { delivery: answer.via === 'bridge' ? 'bridge-verified' : 'download-verified', where: answer.where, bytes: answer.bytes };
      if (pkg.cloudReceipt && video?.timing && /\.mp4$/i.test(name)) {
        try {
          await putReceipt(id, blob);
          saved.receipt = { timing: video.timing, owner: video.owner || null, unblurred: !!video.unblurred, includeScreens: !!video.includeScreens, showPrivate: !!video.showPrivate };
        } catch { /* the file is saved; only the Cloud upload offer is missing */ }
      }
      return saved.delivery;
    },
    done(result) {
      if (host.ended) return;
      host.ended = true;
      clearTimeout(timer);
      let x = summary(result);
      if (x.status === 'done') {
        if (!saved?.delivery || saved.bytes !== result.bytes) x = { status: 'failed', reason: 'delivery', message: 'The file could not be confirmed on disk. Nothing was reported as saved.' };
        else x = { ...x, delivery: saved.delivery, where: saved.where, ...(saved.receipt && { receipt: saved.receipt }) };
      }
      void ask('done', { result: x });
    },
  };
  chrome.runtime.onMessage.addListener(m => {
    if (m?.exportFrame !== 'cancel' || m.id !== id || host.ended || saved) return;
    host.cancelled = true;
    if (host.abort) host.abort('cancel');
    else host.done({ status: 'cancelled', reason: 'user' });
  });
  return host;
}
