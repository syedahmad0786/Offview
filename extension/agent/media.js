// Agent media in the service worker: one queue for frame, contact-sheet and render work, the media page
// that does it (an offscreen document, or an inactive tab where chrome.offscreen is missing) and delivery of the
// results to the native host's media folder. One job runs at a time for the whole browser; everything has a
// deadline; the page is closed when idle. No recorded content is logged. Contract: docs/AGENT-MEDIA.md.
import { AgentError } from './protocol.js';
import { MEDIA_LIMITS, mediaNames } from './media-protocol.js';
import { putFile, textBase64 } from './media-channel.js';
import { outputCaptions } from '../core/edit-list.js';
import { PAGE_ONLY_NOTE } from '../core/export-privacy.js';
import { isFrameReason, publicOmissionCounts } from '../media/omissions.js';
import { walkthroughOmission } from './walkthrough-omissions.js';
import { loadingNotice, obscuredNotice } from './recording-alert.js';
import { videoMap } from '../core/walkthrough-report.js';

export const MEDIA_PORT = 'abx-media';
// The caller name agent/jobs.mjs uses for the render of a walkthrough job. It decides only where the files go.
export const EXPORT_JOB_AGENT = 'offview-export';
const PAGE = 'media.html';
// What a result says when the video went to the browser's downloads because no bridge is installed. Information, not an error.
const NO_BRIDGE = Object.freeze({ connected: false, code: 'no_bridge',
  message: 'The command-line bridge is not installed, so the browser downloaded the video. It is in the browser\'s download folder under video.name.',
  hint: 'With the bridge ("node agent/offview.mjs install", once) the result carries the file path, and the clip list and the guide are written beside the video.' });
const SOP_INLINE = 200000;

// deps: browser (chrome), prepare(id) -> sourceRevision of a stopped, saved recording (throws AgentError),
//   privacy(id) -> { settings, knownNames, self }, liveTimeline(id) -> raw timeline of a recording that is still
//   running, files() -> file channel or null, log(type, fields), limits (tests), now()
export function createMediaRunner(deps) {
  const browser = deps.browser || chrome;
  const L = { ...MEDIA_LIMITS, ...(deps.limits || {}) };
  const now = deps.now || (() => Date.now());
  let port = null, mode = null, tabId = null, opening = null, idleTimer = null, closing = null;
  let active = null;            // { id, task }
  const queue = [];             // tasks waiting: { id, kind, owner, start(), fail(error) }
  const jobs = new Map();       // render jobs by id
  const timelines = new Map();  // sessionId -> { revision, timeline }
  let stops = 0, stopped = null; // how many times exports or Agent control went off, and the error of the last time
  const halt = (error) => { stops++; stopped = error; };

  // ---------- the media page ----------
  browser.runtime.onConnect.addListener((p) => {
    if (p.name !== MEDIA_PORT || p.sender?.id !== browser.runtime.id || !String(p.sender?.url || '').startsWith(browser.runtime.getURL(PAGE))) return;
    if (port) { try { port.disconnect(); } catch { /* closed */ } }
    port = p;
    p.onMessage.addListener((m) => { if (port === p) onPage(m); });
    p.onDisconnect.addListener(() => {
      void browser.runtime.lastError;
      if (port !== p) return;
      port = null;
      const run = active;
      if (run) run.task.settle(new AgentError('internal', 'The media page closed before the work finished.'));
    });
  });

  let ready = null;
  function onPage(m) {
    if (m?.type === 'ready') { ready?.(); return; }
    const run = active;
    if (!run || m?.id !== run.id) return;
    if (m.type === 'progress') run.task.progress?.(m);
    else if (m.type === 'file') run.task.file ? run.task.file(m).then((ack) => post({ type: 'ack', id: m.id, op: m.op, seq: m.seq, ...ack })) : post({ type: 'ack', id: m.id, op: m.op, seq: m.seq, ok: false, error: 'No file is expected for this job.' });
    else if (m.type === 'done') run.task.settle(m.error ? pageError(m.error) : null, m.result);
  }
  function pageError(e) {
    const err = new AgentError(e.code, e.message, e.extra?.hint);
    if (e.extra) err.extra = e.extra;
    if (e.extra?.saving) err.saving = true;
    return err;
  }
  function post(message) { try { port?.postMessage(message); return !!port; } catch { return false; } }

  function closePage() {
    clearTimeout(idleTimer);
    idleTimer = null;
    const p = port, how = mode, tab = tabId;
    port = null;
    mode = null;
    tabId = null;
    try { p?.disconnect(); } catch { /* closed */ }
    const previous = closing;
    const mine = closing = (async () => {
      await previous;
      try {
        if (how === 'offscreen') await browser.offscreen.closeDocument();
        else if (how === 'tab' && tab != null) await browser.tabs.remove(tab);
      } catch { /* already gone */ }
    })().finally(() => { if (closing === mine) closing = null; });
    return mine;
  }

  async function ensurePage() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (port) return;
    opening ||= (async () => {
      await closing;
      const connected = new Promise((resolve) => { ready = resolve; });
      try {
        if (browser.offscreen?.createDocument) {
          try {
            if (await browser.offscreen.hasDocument?.()) {
              const existing = await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
              // a person's background export (core/export-queue.js) keeps its page: this job uses an inactive tab
              if (existing.some(c => c.documentUrl?.split(/[?#]/)[0] === browser.runtime.getURL('export-host.html'))) throw new Error('The offscreen page is exporting.');
              if (existing.some(c => c.documentUrl === browser.runtime.getURL('screen/share.html'))) {
                const idle = await browser.runtime.sendMessage({ share: 'yield' });
                if (!idle?.released) throw new Error('The offscreen page is sharing a window.');
              }
              await browser.offscreen.closeDocument();
            }
            await browser.offscreen.createDocument({ url: PAGE, reasons: ['IFRAME_SCRIPTING', 'BLOBS'], justification: 'Lay out recorded pages in a sandboxed frame and draw protected pictures and video of a recording for an agent the person allowed.' });
            mode = 'offscreen';
          } catch (e) { mode = null; deps.log?.('media.page', { via: 'offscreen', ok: false }); }
        }
        if (!mode) {
          const tab = await browser.tabs.create({ url: PAGE + '?tab=1', active: false });
          mode = 'tab';
          tabId = tab.id;
        }
        let timer;
        const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new AgentError('unavailable', 'The media page did not start.', 'Reload Offview and try again.')), L.pageStartMs || 15000); });
        try { await Promise.race([connected, late]); } finally { clearTimeout(timer); }
        deps.log?.('media.page', { via: mode, ok: true });
      } catch (e) {
        await closePage();
        throw e instanceof AgentError ? e : new AgentError('unavailable', 'The media page could not be opened.');
      } finally { ready = null; opening = null; pump(); }
    })();
    let timer;
    const stalled = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AgentError('unavailable', 'The media page did not start.', 'Keep the browser driver responsive while waiting. Run the Offview command asynchronously.')), L.pageStartMs || 15000);
    });
    try { await Promise.race([opening, stalled]); } finally { clearTimeout(timer); }
  }

  // ---------- the queue ----------
  function pump() {
    if (active || !queue.length) {
      if (!active && !queue.length && port && !idleTimer) idleTimer = setTimeout(() => { idleTimer = null; if (!active && !queue.length) closePage(); }, L.idleCloseMs);
      return;
    }
    const task = queue.shift();
    active = { id: task.id, task };
    task.start().catch((e) => task.settle(e));
  }

  // Runs one piece of work on the page. opts: { deadlineMs, queueMs, signal, progress, file, onStart }
  function work(kind, owner, job, opts = {}) {
    const mine = queue.filter((t) => sameOwner(t.owner, owner)).length;
    if (queue.length >= L.queue || mine >= L.queuePerCaller) {
      return Promise.reject(new AgentError('conflict', 'Offview is busy with other media work.', 'One frame, sheet or render job runs at a time. Try again shortly.'));
    }
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const t0 = now();
      let timer = null, queueTimer = null, settled = false, started = false;
      const task = {
        id, kind, owner, progress: opts.progress, file: opts.file,
        async start() {
          started = true;
          clearTimeout(queueTimer);
          opts.onStart?.();
          timer = setTimeout(() => {
            post({ type: 'cancel', id });
            task.settle(new AgentError('timeout', kind === 'render' ? 'The render did not finish within its time limit. No file was written.' : 'Offview could not draw this in time.', 'Ask for fewer or smaller pictures, or a shorter edit.'));
          }, opts.deadlineMs);
          await ensurePage();
          if (settled) return;
          if (!post({ type: 'job', job: { id, kind, ...job } })) throw new AgentError('internal', 'The media page is not reachable.');
        },
        settle(error, result) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(queueTimer);
          opts.signal?.removeEventListener('abort', abort);
          const at = queue.indexOf(task);
          if (at >= 0) queue.splice(at, 1);
          const wasActive = active?.task === task;
          if (wasActive) active = null;
          try { deps.log?.('media.job', { kind, ok: !error, code: error ? error.code || 'internal' : null, ms: now() - t0, frames: result?.frames?.length ?? result?.frames ?? null, bytes: result?.file?.bytes ?? null, ...(result?.renderer ? { renderer: result.renderer } : {}), ...(result?.fallback ? { fallback: result.fallback } : {}), ...(result?.decoder ? { decoder: result.decoder } : {}) }); } catch { /* logging never fails work */ }
          if (error) {
            // a page that failed or timed out mid-job may hold a half-finished job: start clean next time
            if (wasActive && started && (error.code === 'timeout' || error.code === 'internal')) closePage();
            reject(error);
          } else resolve(result);
          pump();
        },
        cancel(error) {
          if (started && !settled) post({ type: 'cancel', id });
          task.settle(error || new AgentError('cancelled', 'The job was cancelled.'));
        },
      };
      const abort = () => task.cancel(new AgentError('cancelled', 'The request was cancelled.'));
      if (opts.signal?.aborted) { reject(new AgentError('cancelled', 'The request was cancelled.')); return; }
      opts.signal?.addEventListener('abort', abort, { once: true });
      queueTimer = setTimeout(() => task.settle(new AgentError('conflict', 'Offview is busy with other media work.', kind === 'render' ? 'The render waited too long in the queue. Start it again later.' : 'A render is running. Pictures are available when it ends; check media.job.')), opts.queueMs);
      opts.handle?.(task);
      queue.push(task);
      pump();
    });
  }
  const sameOwner = (a, b) => (a?.callerKey || null) === (b?.callerKey || null) && (a?.callerKey ? true : (a?.agent || null) === (b?.agent || null));

  async function jobBase(sessionId) {
    const revision = await deps.prepare(sessionId);
    return { sessionId, revision, privacy: await deps.privacy(sessionId) };
  }

  // ---------- timeline ----------
  async function timeline(session, owner, signal, pageOnly = false, plain = false, fps = 15, covered = true) {
    if (!session.endedAt) return deps.liveTimeline(session.id);
    const base = await jobBase(session.id);
    if (!covered) base.privacy = { ...base.privacy, covered: false };
    if (plain) await deps.checkPlain?.(session.id);
    const kind = owner?.person === true && pageOnly && !plain ? 'studioTimeline' : 'timeline';
    const hit = timelines.get(session.id);
    if (hit?.revision === base.revision && hit.kind === kind && hit.pageOnly === pageOnly && hit.plain === plain && hit.fps === fps && hit.covered === covered) return hit.timeline;
    const { timeline: tl } = await work(kind, owner, { ...base, pageOnly, plain, fps }, { deadlineMs: L.scanMs, queueMs: L.stillQueueMs, signal });
    timelines.set(session.id, { revision: base.revision, kind, timeline: tl, pageOnly, plain, fps, covered });
    while (timelines.size > 4) timelines.delete(timelines.keys().next().value);
    return tl;
  }

  // ---------- pictures ----------
  // params.of: how many sheets share one result, so each takes its part of the size limit.
  async function stills(kind, session, params, owner, signal) {
    const base = await jobBase(session.id);
    return work(kind, owner, { ...base, params: { ...params, quality: L.frameQuality, maxBytes: Math.floor(L.imageBytes * 0.72 / (kind === 'frames' ? Math.max(1, params.t.length) : Math.max(1, params.of || 1))) } },
      { deadlineMs: L.stillMs, queueMs: L.stillQueueMs || 25000, signal });
  }

  // Writes one picture (base64) into the bridge's media folder when the bridge is connected. -> { path, sha256 } | null
  async function saveImage(recording, name, image) {
    const channel = deps.files?.();
    if (!channel?.connected()) return null;
    const file = await putFile(channel, recording, name, image.data, image.bytes);
    return { path: file.path, sha256: file.sha256 };
  }

  // ---------- render jobs ----------
  function prune() {
    for (const [id, job] of jobs) if (job.endedAt && now() - job.endedAt > L.jobRetainMs) jobs.delete(id);
    for (const [id, job] of jobs) { if (jobs.size <= 32) break; if (job.endedAt) jobs.delete(id); }
  }
  const bridge = () => {
    const channel = deps.files?.();
    if (!channel?.connected()) throw new AgentError('unavailable', 'Rendering to a file needs the Offview command-line bridge.', 'Install it once with "node agent/offview.mjs install" and reload Offview. Without it, use the video command, which asks the browser to download the file.');
    return channel;
  };

  // spec: { session, edit (version or null), compiled, sidecar(extra) -> object, sop() -> markdown | null, owner }
  // spec.download (a file name): with no bridge the video is handed to the browser as a download instead of being
  // refused. The sidecar and the guide have no file then; the result says so (bridge: 'no_bridge').
  async function render(spec) {
    // spec.browser: the person asked in Studio, so the browser downloads the video even when a bridge is connected
    const download = spec.download && (spec.browser || !deps.files?.()?.connected()) ? spec.download : null;
    if (!download) bridge();
    prune();
    const base = await jobBase(spec.session.id);
    if (spec.ownerRender) {
      await deps.checkPlain?.(spec.session.id);
      if (base.revision !== spec.session.sourceRevision) throw new AgentError('conflict', 'The approved recording changed. Review it again.');
      base.ownerRender = true;
    }
    if (spec.plain) await deps.checkPlain?.(spec.session.id);
    if (spec.covered === false) base.privacy = { ...base.privacy, covered: false };
    // Exports or Agent control went off while this render was still being prepared (its timeline, its edit): it never starts.
    if (spec.since != null && spec.since !== stops) throw stopped;
    const recording = spec.session.id;
    const record = { jobId: null, id: recording, edit: spec.edit || null, owner: spec.owner, pageOnly: spec.pageOnly === true, status: 'queued', progress: 0, queuedAt: now(), task: null, result: null, error: null, endedAt: null };
    const report = spec.walkthrough?.report;
    const target = spec.owner?.agent === EXPORT_JOB_AGENT ? 'job' : undefined;
    if (spec.plain) record.presentation = 'plain';
    if (spec.walkthrough?.tabCounts) {
      record.tabCounts = spec.walkthrough.tabCounts;
      record.partial = spec.walkthrough.partial;
    }
    if (spec.walkthrough && (spec.plain || record.tabCounts)) record.warnings = spec.walkthrough.warnings;
    const fileName = name => report || spec.plain ? `walkthrough-${record.jobId}${name.slice(name.lastIndexOf('.'))}` :
      record.pageOnly || spec.ownerRender ? name.replace('.', `-${record.jobId}.`) : name;
    // The video is streamed to the bridge while it is packaged, but its file is only put in place as the last step,
    // after the sidecar and the SOP: a job that is cancelled or runs out of time at any point leaves no video.
    let transfer = null, stop = null, sop = null, committing = false;
    const halted = () => { if (stop) throw stop; };
    // Once the bridge has been asked to put the video in place the job can only finish: a cancel then is too late.
    record.cancel = (error) => {
      if (record.endedAt || committing) return;
      stop ||= error || new AgentError('cancelled', 'The job was cancelled.');
      record.task?.cancel(stop);
    };
    const camera = spec.compiled.camera === 'auto' ? { camera: 'auto', finishWide: !!spec.finishWide } : {};
    const finished = work('render', spec.owner, { ...base, pageOnly: record.pageOnly, plain: !!spec.plain, walkthrough: !!spec.walkthrough, params: { items: spec.compiled.items, captions: outputCaptions(spec.compiled), zoom: spec.compiled.zoom, blur: spec.compiled.blur, fps: spec.compiled.fps, ...camera, ...(spec.compiled.chat?.length ? { chat: spec.compiled.chat } : {}), ...(download ? { download } : {}) } }, {
      deadlineMs: L.renderMs, queueMs: L.queueMs,
      handle(task) { record.jobId = task.id; record.task = task; jobs.set(task.id, record); },
      onStart() { record.status = 'rendering'; record.startedAt = now(); sop = Promise.resolve().then(() => spec.sop()).catch(() => null); },
      progress(m) { record.progress = Math.max(0, Math.min(1, Number(m.frac) || 0)); record.status = m.delivering ? 'delivering' : m.paused ? 'paused' : 'rendering'; },
      async file(m) {
        try {
          if (m.op === 'open') {
            transfer?.abort();
            if (m.size > L.fileBytes) throw new Error('The video is larger than the file limit.');
            await sop;   // the guide is ready before the transfer opens, so the open transfer never waits on it
            halted();
            transfer = await bridge().open(recording, fileName(mediaNames.video(spec.edit)), m.size, target);
            return { ok: true };
          }
          if (!transfer) throw new Error('No file is open.');
          if (m.op === 'chunk') { await transfer.chunk(m.data, m.bytes); return { ok: true }; }
          if (m.op === 'close') return { ok: true };   // closed below, last
          throw new Error('Unknown file step.');
        } catch (e) {
          await transfer?.abort();
          transfer = null;
          return { ok: false, code: 'unavailable', error: String(e?.message || e).slice(0, 200) };
        }
      },
    }).then(async (r) => {
      record.status = 'delivering';
      const loading = spec.plain && loadingNotice(r.omitted);
      if (loading) record.partial = true;
      const notice = loading || (spec.walkthrough && walkthroughOmission(spec.walkthrough.clips, r));
      const notices = [notice, obscuredNotice(r.obscured)].filter(Boolean);
      if (notices.length) {
        record.notice = notice;
        record.warnings = [...(spec.walkthrough?.warnings || []), ...notices];
        sop = sop.then(guide => guide && guide.replace(/^(?:# [^\n]+\n+)?/, heading => `${heading}> ${notices.join('\n> ')}\n\n`));
      }
      const sidecarName = fileName(mediaNames.sidecar(spec.edit));
      const footage = { omitted: r.omitted, ...(loading && { partial: true }), ...(r.held?.length ? { held: r.held } : {}), ...(r.obscured?.length ? { obscured: r.obscured } : {}) };
      const map = (!download || report) && spec.sidecar(footage);
      if (report) {
        const guide = await sop;
        const markdown = guide && `${guide.trimEnd()}\n\n${videoMap(map, r, {
          video: download ? r.file?.name : fileName(mediaNames.video(spec.edit)),
          sidecar: download ? null : sidecarName, partial: record.partial || spec.walkthrough.partial, anchors: spec.walkthrough.anchors,
        })}`;
        if (!markdown || download && markdown.length > SOP_INLINE) {
          const reason = !markdown ? 'The written report could not be generated.' : 'The written report exceeds the inline limit. No report file was saved.';
          record.warnings = [...(record.warnings || spec.walkthrough.warnings), reason];
        }
        sop = Promise.resolve(markdown);
      }
      if (download) {
        halted();
        if (!r.file?.download) throw new AgentError('internal', 'The video was not delivered.');
        committing = true;
        const markdown = await sop;
        const video = { name: r.file.name, bytes: r.file.bytes, ...(r.file.sha256 ? { sha256: r.file.sha256 } : {}), mime: r.mime, durationMs: r.durationMs, frames: r.frames, fps: r.fps, width: r.width, height: r.height };
        record.result = { delivery: 'download', video, ...(spec.browser ? {} : { bridge: NO_BRIDGE }), ...(markdown && markdown.length <= SOP_INLINE ? { sop: { markdown } } : {}),
          omittedMs: r.omittedMs, ...footage, ...(r.camera ? { camera: r.camera } : {}), ...(r.conversation ? { conversation: r.conversation } : {}), renderMs: r.renderMs, ...(r.pausedMs ? { pausedMs: r.pausedMs } : {}), ...(r.renderer ? { renderer: r.renderer } : {}) };
        record.status = 'done';
        record.progress = 1;
        record.stats = { reads: r.reads, heap: r.heap, maskedFrames: r.maskedFrames, ...(r.camera ? { camera: r.camera } : {}), ...(r.fallback ? { fallback: r.fallback } : {}), ...(r.source ? { source: r.source } : {}) };
        try { deps.log?.('media.delivered', { ok: true, bytes: r.file.bytes, frames: r.frames, download: true }); } catch { /* logging never fails work */ }
        return;
      }
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => { stop ||= new AgentError('timeout', 'The files could not be delivered in time. No video was written.'); reject(stop); }, L.deliverMs || 120000); });
      const deliver = (async () => {
        halted();
        if (!transfer) throw new AgentError('internal', 'The video was not delivered.');
        const channel = bridge();
        const markdown = await sop;
        halted();
        const guide = markdown ? textBase64(markdown) : null;
        let guideName = fileName(mediaNames.sop());
        if (guide && spec.edit && !record.pageOnly && !report) {
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(markdown));
          const tag = Array.from(new Uint8Array(digest, 0, 12), b => b.toString(16).padStart(2, '0')).join('');
          guideName = `sop-edit-${spec.edit}-${tag}.md`;
          halted();
        }
        const sopFile = guide ? await putFile(channel, recording, guideName, guide.data, guide.bytes, target) : null;
        halted();
        const side = textBase64(JSON.stringify(map, null, 1));
        const sidecar = await putFile(channel, recording, sidecarName, side.data, side.bytes, target);
        halted();
        const open = transfer;
        transfer = null;
        committing = true;
        clearTimeout(timer);
        const file = await open.close().catch(async (e) => { await open.abort(); throw new AgentError('unavailable', 'The bridge could not finish the video file: ' + String(e?.message || e).slice(0, 160)); });
        const video = { path: file.path, bytes: file.bytes, sha256: file.sha256, mime: r.mime, durationMs: r.durationMs, frames: r.frames, fps: r.fps, width: r.width, height: r.height };
        record.result = { video, sidecar, ...(sopFile ? { sop: sopFile } : {}), omittedMs: r.omittedMs, ...footage, ...(r.camera ? { camera: r.camera } : {}), ...(r.conversation ? { conversation: r.conversation } : {}), renderMs: r.renderMs, ...(r.pausedMs ? { pausedMs: r.pausedMs } : {}), ...(r.renderer ? { renderer: r.renderer } : {}) };
        record.status = 'done';
        record.progress = 1;
        record.stats = { reads: r.reads, heap: r.heap, maskedFrames: r.maskedFrames, ...(r.camera ? { camera: r.camera } : {}), ...(r.fallback ? { fallback: r.fallback } : {}), ...(r.source ? { source: r.source } : {}) };
        try { deps.log?.('media.delivered', { ok: true, bytes: file.bytes, frames: r.frames }); } catch { /* logging never fails work */ }
      })();
      deliver.catch(() => {});
      try { await Promise.race([deliver, late]); } finally { clearTimeout(timer); }
    }).catch(async (e) => {
      await transfer?.abort();
      transfer = null;
      const error = stop || e;
      record.status = error?.code === 'cancelled' ? 'cancelled' : 'failed';
      record.error = error instanceof AgentError ? error : new AgentError('internal', 'The render failed.');
    }).finally(() => { record.endedAt = now(); record.task = null; });
    record.finished = finished;
    return record;
  }

  function view(job) {
    const out = { jobId: job.jobId, status: job.status, id: job.id, edit: job.edit };
    if (job.presentation) out.presentation = job.presentation;
    if (job.tabCounts) out.tabCounts = job.tabCounts;
    if (job.partial) out.partial = job.partial;
    if (job.status === 'queued') out.position = Math.max(1, queue.findIndex((t) => t.id === job.jobId) + 1);
    if (job.status === 'rendering' || job.status === 'paused' || job.status === 'delivering') out.progress = Math.round(job.progress * 100) / 100;
    if (job.status === 'done') {
      Object.assign(out, job.result);
      if (job.warnings) out.warnings = job.warnings;
      if (job.notice || job.pageOnly) out.captureNote = [job.notice, job.pageOnly && PAGE_ONLY_NOTE].filter(Boolean).join('\n');
    }
    if (job.error) {
      const { code, message, hint, extra } = job.error;
      out.error = { code, message, ...(hint ? { hint } : {}) };
      if (job.presentation === 'plain' && code === 'export_failed' && isFrameReason(extra?.frameReason)) out.error.frameReason = extra.frameReason;
      if (extra?.omittedFrames) {
        out.error.omittedFrames = extra.omittedFrames;
        out.error.clipFrames = extra.clipFrames;
        if (job.pageOnly && extra.omissionCounts) out.error.omissionCounts = publicOmissionCounts(extra.omissionCounts);
      }
    }
    return out;
  }

  return {
    limits: L, prepare: deps.prepare, timeline, stills, saveImage, render, view,
    rendering: id => [...jobs.values()].some(job => job.id === id && !job.endedAt),
    bridgeConnected: () => !!deps.files?.()?.connected(),
    job(jobId) { prune(); return jobs.get(jobId) || null; },
    stopJob(id) { prune(); return [...jobs.values()].find(job => job.fromStop && job.id === id); },
    cancel(job) { job.cancel?.(); },
    forget(sessionId) { timelines.delete(sessionId); for (const job of jobs.values()) if (job.id === sessionId) job.cancel?.(new AgentError('cancelled', 'The recording was deleted.')); },
    // "Agents can export" was turned off: render jobs running or waiting end; pictures and timelines are not exports.
    revokeRenders() { halt(new AgentError('cancelled', 'The person turned "Agents can export" off.')); for (const job of jobs.values()) if (!job.owner?.person) job.cancel?.(stopped); },
    // Agent control was turned off, or the bridge went away: stop everything.
    revoke() { halt(new AgentError('cancelled', 'The job was cancelled.')); for (const job of jobs.values()) job.cancel?.(); for (const task of [...queue]) task.cancel(); active?.task.cancel(); timelines.clear(); return closePage(); },
    // A render command reads this before its first check and passes it as spec.since.
    stops: () => stops,
    state: () => ({ page: mode, active: active?.task.kind || null, queued: queue.length, jobs: jobs.size }),
    // A person's background export needs the offscreen page: an idle media page closes now instead of after its timer.
    async releaseIdle() {
      if (active || queue.length || opening) return false;
      if (mode) await closePage();
      else await closing;
      return true;
    },
  };
}
