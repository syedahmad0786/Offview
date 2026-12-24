import { AgentError } from './protocol.js';
import { canRetryVisible, MANUAL_VIDEO_HINT, manualVideoMessage, videoOmissions } from '../core/video-omissions.js';
import { checkCutSummary, cutNote, videoChoices } from '../core/export-cut.js';
import { automaticScreen, screenLaneTab } from '../core/screen-model.js';
import { PAGE_ONLY_NOTE } from '../core/export-privacy.js';
import { getLanes, openScreenDB } from '../screen/store.js';

export async function hasAutomaticScreen(id) {
  const db = await openScreenDB();
  try { return (await getLanes(db, id)).some(lane => automaticScreen(screenLaneTab(lane))); }
  finally { db.close(); }
}

export const VIDEO_PORT = 'abx-agent-video';
export const DEFER_MS = 60 * 60 * 1000;
const RETAIN_MS = 10 * 60 * 1000;
const RENDER_MS = 110000;
const JOB_MS = 60 * 60 * 1000;
const KEEPALIVE_MS = 20000;
const SELECT_MS = 10000;
const MAX_JOBS = 16;
const RESTORE = 'Show the browser window containing Offview Studio; export will continue';

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function waiting(job) {
  const error = new AgentError('needs_person', RESTORE);
  error.jobId = job.jobId;
  if (job.omissions) error.omissions = job.omissions;
  return error;
}

const cancelled = () => new AgentError('cancelled', 'The video export was cancelled.');
const expired = () => new AgentError('timeout', 'The deferred video export expired before Studio became visible.');
const resumeTimedOut = () => new AgentError('timeout', 'Studio did not finish the resumed video.');
// How the video was painted, reported in results and diagnostics: Studio was already visible (native paint), the
// hidden background renderer, the protected text renderer, Studio selected by the worker as a fallback (native paint,
// earlier tab restored), or Studio brought forward by the person after a continuation.
export const SURFACES = ['visible', 'background', 'text', 'selected', 'person'];
const jobTimedOut = () => new AgentError('timeout', 'Studio did not finish the background video within 60 minutes. No download was requested.');

function renderInTab(browser, tabId, request, signal, hooks) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const port = browser.tabs.connect(tabId, { name: VIDEO_PORT, frameId: 0 });
    let phase = 'initial', job, timer, selectTimer, acknowledged = false, attempt = 0;
    const painted = message => {
      if (phase === 'rendering') return job.surface;
      const claimed = ['visible', 'background', 'text'].includes(message?.surface) ? message.surface : null;
      return claimed || (phase === 'background' ? 'background' : 'visible');
    };
    const finish = (err, result) => {
      if (phase === 'closed') return;
      phase = 'closed';
      clearTimeout(timer);
      clearTimeout(selectTimer);
      signal.removeEventListener('abort', abort);
      port.onDisconnect.removeListener(disconnected);
      port.onMessage.removeListener(received);
      try { port.disconnect(); } catch (e) { /* port closed */ }
      if (job) hooks.finish(job, err, result);
      if (!acknowledged) {
        if (err) reject(err); else resolve({ result });
      }
    };
    const abort = () => finish(signal.reason);
    const disconnected = () => {
      void browser.runtime.lastError;
      finish(new AgentError('cancelled', 'Studio closed or navigated before the video finished.'));
    };
    const waitAgain = () => {
      const remaining = job.expiresAt - Date.now();
      if (remaining <= 0) return finish(expired());
      phase = 'waiting';
      job.status = 'waiting';
      hooks.waiting(job);
      clearTimeout(timer);
      timer = setTimeout(() => finish(expired()), remaining);
      port.postMessage({ type: 'wait', attempt });
    };
    const received = async message => {
      try {
        if (job && (phase === 'waiting' || phase === 'authorizing') && Date.now() >= job.expiresAt) return finish(expired());
        if (job && (phase === 'rendering' || phase === 'background') && Date.now() >= job.renderUntil) return finish(job.late());
        if (phase === 'initial' && message?.type === 'background' && request.allowDefer) {
          phase = 'background';
          job = hooks.job(finish);
          clearTimeout(timer);
          timer = setTimeout(() => finish(job.late()), job.renderUntil - Date.now());
          acknowledged = true;
          signal.removeEventListener('abort', abort);
          resolve({ job });
        } else if ((phase === 'initial' || phase === 'background') && message?.type === 'defer' && request.allowDefer && message.status === 'failed' &&
            !message.bytes && !message.delivery && canRetryVisible(message.reason)) {
          phase = 'deferring';
          const mayWait = await hooks.authorize(false, message.reason);
          if (phase === 'closed') return;
          if (!mayWait) return finish(null, message);
          phase = 'waiting';
          job = hooks.defer(finish, message, job);
          clearTimeout(timer);
          timer = setTimeout(() => finish(expired()), hooks.deferMs);
          port.postMessage({ type: 'deferred', expiresAt: job.expiresAt });
          // A selected Studio that does not start painting soon (display off, window covered) gives the person's tab
          // back and waits for them instead.
          if (job.surface === 'selected') selectTimer = setTimeout(() => { if (phase === 'waiting') hooks.waiting(job); }, hooks.selectMs);
          if (!acknowledged) {
            acknowledged = true;
            signal.removeEventListener('abort', abort);
            resolve({ job });
          }
        } else if (phase === 'waiting' && message?.type === 'resume' && message.attempt === attempt + 1) {
          attempt = message.attempt;
          phase = 'authorizing';
          clearTimeout(selectTimer);
          const visibleOwner = await hooks.authorize(true);
          if (phase === 'closed') return;
          if (Date.now() >= job.expiresAt) return finish(expired());
          if (!visibleOwner) return waitAgain();
          phase = 'rendering';
          job.status = 'rendering';
          job.renderUntil = Date.now() + hooks.renderMs;
          job.late = resumeTimedOut;
          job.surface = hooks.surface();
          clearTimeout(timer);
          timer = setTimeout(() => finish(resumeTimedOut()), hooks.renderMs);
          port.postMessage({ type: 'resume', attempt, surface: job.surface });
        } else if (phase === 'rendering' && message?.type === 'wait' && message.attempt === attempt) {
          waitAgain();
        } else if (message?.type === 'cancel' || message?.status === 'cancelled') {
          finish(cancelled());
        } else if ((phase === 'initial' || phase === 'background') && message?.type === 'defer') {
          finish(null, { reason: message.reason });
        } else if ((phase === 'initial' || phase === 'rendering' || phase === 'background') && !message?.type) {
          finish(null, { ...message, surface: painted(message) });
        }
      } catch (e) { finish(e); }
    };
    signal.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(disconnected);
    port.onMessage.addListener(received);
    try { port.postMessage(request); } catch (e) { finish(e); }
  });
}

// Selects the tab the person had selected before Studio was shown, when it still exists and Studio is still the
// selected tab of that window (a person who moved elsewhere stays where they are). Never focuses a window.
async function restoreTab(browser, shown) {
  if (!shown || shown.previous == null || shown.studio == null) return;
  try {
    const [now] = await browser.tabs.query({ active: true, windowId: shown.windowId });
    if (!now || now.id !== shown.studio) return;
    const prev = await browser.tabs.get(shown.previous);
    if (!prev || prev.windowId !== shown.windowId) return;
    await browser.tabs.update(shown.previous, { active: true });
  } catch (e) { /* the tab or window closed meanwhile */ }
}

function offlineRequired() {
  return new AgentError('forbidden', 'Agent video export requires offline Studio replay.', 'Turn on Offline replay in Offview Settings and reopen any existing Studio tab for this recording.');
}

function exportResult(id, r, presentation) {
  if (r?.reason === 'plain-unavailable') {
    const { stage, atMs } = r.plainFailure || {};
    const detail = ['replay', 'checkpoint', 'capture-gap', 'landing'].includes(stage) && Number.isSafeInteger(atMs) && atMs >= 0 ? ` (${stage} at ${atMs} ms)` : '';
    throw new AgentError('unavailable', `Plain could not show all recorded pages safely${detail}. Review this recording in Studio. No download was requested.`);
  }
  const manual = manualVideoMessage(r?.reason);
  if (manual) {
    const error = new AgentError('needs_person', `${manual} No download was requested.`, MANUAL_VIDEO_HINT);
    if (r.reason === 'omitted-majority') error.omissions = videoOmissions(r, true);
    throw error;
  }
  if (r?.status === 'done' && !r.partial && r.delivery === 'viewer-requested' &&
      Number.isSafeInteger(r.bytes) && r.bytes > 0 && Number.isSafeInteger(r.frames) && r.frames > 0 &&
      typeof r.mime === 'string' && /^video\/(?:mp4|webm)(?:;codecs=[\w.]+)?$/.test(r.mime)) {
    const omissions = videoOmissions(r);
    const length = checkCutSummary(r.length);
    const held = presentation === 'plain' && Array.isArray(r.held) && r.held.filter(h =>
      [h?.outFromMs, h?.outToMs, h?.srcMs].every(t => Number.isSafeInteger(t) && t >= 0) &&
      h.outFromMs < h.outToMs && h.outToMs <= length?.videoMs).map(({ outFromMs, outToMs, srcMs }) => ({ outFromMs, outToMs, srcMs }));
    if (omissions) return { id, status: 'done', bytes: r.bytes, frames: r.frames, mime: r.mime, delivery: r.delivery, ...omissions,
      ...(held?.length && { held }),
      ...(presentation && { presentation }),
      ...(r.pageOnly === true && { captureNote: PAGE_ONLY_NOTE }),
      ...(SURFACES.includes(r.surface) && { surface: r.surface }),
      ...(length && { cut: length.cut, recordingMs: length.sourceMs, videoMs: length.videoMs, leftOutMs: length.leftOutMs, shortenedMs: length.shortenedMs, cardsMs: length.cardsMs, lengthNote: cutNote(length) }) };
    throw new AgentError('export_failed', 'Studio returned invalid video omission details.', 'Check the browser’s Downloads and the recording in Studio.');
  }
  if (r?.status === 'cancelled') throw new AgentError('cancelled', 'The video export was cancelled.');
  if (r?.reason === 'busy' || r?.reason === 'conflict') throw new AgentError('conflict', 'Studio is already preparing or exporting this recording, or the session is not ready.');
  if (r?.reason === 'window-hidden') throw new AgentError('needs_person', 'Studio could not become visible.',
    'Restore the browser window if minimized, click the Studio tab for this recording (its title ends in “· Offview”), then rerun the same video command.');
  if (r?.reason === 'offline') throw offlineRequired();
  if (r?.reason === 'no-tabs') throw new AgentError('export_failed', 'This recording has no page to show in a video: no page was captured, or every captured tab is hidden, blank or failed to load. No download was requested.', 'Open the recording in Studio to see its lanes. A retry will not change this.');
  if (r?.reason === 'timeout') throw new AgentError('timeout', 'The protected video renderer did not respond in time. No download was requested.');
  throw new AgentError('export_failed', 'Studio could not finish a protected video for this recording. No completed download was requested.', 'Check the recording in Studio before retrying.');
}

export function agentVideoRunner({ prepare, validateRevision, getConsent, offline, browser = chrome, deferMs = DEFER_MS, renderMs = RENDER_MS, jobMs = JOB_MS, selectMs = SELECT_MS, openedTabs = null }) {
  let active, keepAlive;
  const jobs = new Map();
  // An MV3 worker is stopped after 30 s without events or extension API calls; an open port alone does not keep it.
  // While an agent video is in progress (initial request, background job or deferred wait), and until a finished
  // job's outcome has been read or its retention ends, the worker calls a cheap extension API every 20 s. That resets
  // the idle timer, so the in-memory job and its outcome outlive a long render and a slow caller.
  const unread = () => [...jobs.values()].some(job => !job.cancel && !job.read && Date.now() < job.retainUntil);
  function holdWorker() {
    keepAlive ??= setInterval(() => {
      if (!active && !unread()) { clearInterval(keepAlive); keepAlive = null; return; }
      browser.runtime.getPlatformInfo?.().catch?.(() => {});
    }, KEEPALIVE_MS);
    keepAlive.unref?.();
  }
  function releaseWorker(run) {
    if (active !== run) return;
    active = null;
    if (!unread()) { clearInterval(keepAlive); keepAlive = null; }
  }
  const sourceChanged = () => new AgentError('conflict', 'The recording changed. No deferred video was started.');
  function prune(adding = false) {
    for (const [jobId, job] of jobs) if (!job.cancel && Date.now() >= job.retainUntil) jobs.delete(jobId);
    if (!adding) return;
    for (const [jobId, job] of jobs) {
      if (jobs.size < MAX_JOBS) break;
      if (!job.cancel) jobs.delete(jobId);
    }
  }
  // Checked when a job starts, on every status call and again before a waiting job resumes or downloads: a job the
  // person allowed earlier does not outlive "Agents can export" being turned off.
  async function requireConsent() {
    const c = await getConsent();
    if (!c.enabled) throw new AgentError('disabled', 'Agent control is off in Offview.');
    if (c.allowExport === false) throw new AgentError('forbidden', 'The person turned off "Agents can export".', 'Only the person can turn it back on, in Offview Settings > Agent control.');
  }
  async function authorized() {
    await requireConsent();
    if (!await offline()) throw offlineRequired();
  }
  async function start(id, callerSignal, { beforeRender, choices } = {}) {
    if (active) throw new AgentError('conflict', 'An agent video export is already in progress.');
    const timeout = AbortSignal.timeout(renderMs);
    const controller = new AbortController();
    const signal = AbortSignal.any([timeout, controller.signal, ...(callerSignal ? [callerSignal] : [])]);
    const run = active = { id, controller, key: crypto.randomUUID() };
    const asked = videoChoices(choices);
    const wire = Object.keys(asked).length ? { choices: asked } : {};
    holdWorker();
    let deferred = false;
    let shown = null;
    const restore = () => {
      const s = shown;
      shown = null;
      return restoreTab(browser, s).finally(() => s && openedTabs?.selecting(s.studio, false));
    };
    // The single end of a run, whatever its outcome: the tab the worker opened for it closes after the restore.
    const end = () => {
      releaseWorker(run);
      const restored = restore();
      openedTabs?.release(run.key, restored);
      return restored;
    };
    try {
      signal.throwIfAborted();
      await authorized();
      const revision = await prepare(id, ms => sleep(ms, signal));
      const allowed = async () => {
        signal.throwIfAborted();
        await authorized();
        signal.throwIfAborted();
      };
      await allowed();
      const url = browser.runtime.getURL(`viewer.html?session=${encodeURIComponent(id)}`);
      // Stay hidden: the worker never selects Studio or focuses a window to start an export. A missing Studio tab
      // opens unselected, and a hidden Studio renders in the background. Only after the background renderer could
      // not deliver (a continuation offer) does selectStudio select Studio in its shown window for native paint;
      // restore selects the person's earlier tab again when the job ends, unless they moved elsewhere meanwhile.
      const selectStudio = async (current) => {
        const [before] = await browser.tabs.query({ active: true, windowId: current.windowId });
        if (before?.id !== current.id) openedTabs?.selecting(current.id, true);
        const updated = await browser.tabs.update(current.id, { active: true }).catch(() => null);
        if (!updated?.active) {
          openedTabs?.selecting(current.id, false);
          return false;
        }
        shown = { windowId: current.windowId, previous: before && before.id !== current.id ? before.id : null, studio: current.id };
        return true;
      };
      await openedTabs?.settled();
      const existing = (await browser.tabs.query({}))
        .filter(t => !t.discarded && !t.frozen && (t.pendingUrl || t.url) === url)
        .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
      const render = async (tab) => {
        await allowed();
        if (tab) openedTabs?.use(tab.id, run.key);
        else {
          tab = await browser.tabs.create({ url, active: false });
          openedTabs?.opened(tab.id, url, run.key);
        }
        const until = Date.now() + 15000;
        while (tab.status !== 'complete' && Date.now() < until) {
          await sleep(100, signal);
          tab = await browser.tabs.get(tab.id);
        }
        if (tab.status !== 'complete') throw new AgentError('timeout', 'Studio did not load. Open the recording in Studio, then retry.');
        await allowed();
        // Only the browser knows whether Studio is on screen: a document in a minimized window or in a tab that is
        // not selected can still report itself visible (seen on Windows). Studio is on screen only when its tab is
        // the selected tab of a window that is not minimized; anything else renders as a background job.
        const shownWindow = await browser.windows.get(tab.windowId);
        const onScreen = tab.active === true && shownWindow?.state !== 'minimized';
        await beforeRender?.('initial');
        await allowed();
        return renderInTab(browser, tab.id, { id, revision, allowDefer: true, onScreen, ...wire }, signal, {
          deferMs, renderMs, selectMs,
          async authorize(resume, reason) {
            await authorized();
            if (!await validateRevision(id, revision)) throw sourceChanged();
            const current = await browser.tabs.get(tab.id);
            if (current.windowId !== tab.windowId || current.url !== url || current.discarded) throw cancelled();
            const win = await browser.windows.get(tab.windowId);
            const minimized = win.state === 'minimized';
            await authorized();
            if (!resume) {
              // The fallback, in order: select Studio in the focused window the person is looking at (native paint,
              // earlier tab restored), else wait for the person as before (minimized window, or a majority omission
              // in a covered one). An unfocused window may be covered, so selecting there would not paint.
              if (!minimized && win.focused && !current.active && await selectStudio(current)) return true;
              return minimized || reason === 'omitted-majority';
            }
            const allow = current.active && !minimized;
            if (allow && beforeRender) {
              await beforeRender('resume');
              await authorized();
            }
            return allow;
          },
          surface: () => (shown ? 'selected' : 'person'),
          waiting(job) {
            if (job.surface === 'selected') delete job.surface;
            void restore();
          },
          job(finish) {
            prune(true);
            const jobId = crypto.randomUUID();
            const record = { id, jobId, revision, status: 'rendering', surface: 'background', renderUntil: Date.now() + jobMs, late: jobTimedOut, cancel: finish };
            jobs.set(jobId, record);
            run.job = record;
            return record;
          },
          defer(finish, offer, current) {
            const omissions = offer.reason === 'omitted-majority' ? videoOmissions(offer, true) : null;
            const surface = shown ? 'selected' : undefined;
            if (current) return Object.assign(current, { status: 'waiting', expiresAt: Date.now() + deferMs, omissions, surface });
            prune(true);
            const jobId = crypto.randomUUID();
            const record = { id, jobId, revision, status: 'waiting', expiresAt: Date.now() + deferMs, cancel: finish, omissions, surface };
            jobs.set(jobId, record);
            run.job = record;
            return record;
          },
          finish(job, err, result) {
            job.cancel = null;
            job.omissions = null;
            job.retainUntil = Date.now() + RETAIN_MS;
            try {
              if (err) throw err;
              job.result = exportResult(id, result, asked.presentation);
              job.status = 'done';
            } catch (e) {
              job.status = 'failed';
              job.error = e instanceof AgentError ? e : new AgentError('export_failed', 'Studio could not finish the deferred video.');
            }
            void end();
          },
        });
      };
      let outcome = await render(existing);
      if (existing && outcome.result?.reason === 'stale') outcome = await render();
      if (outcome.job) {
        deferred = true;
        if (outcome.job.status === 'rendering' || outcome.job.surface === 'selected') return { id, status: 'rendering', jobId: outcome.job.jobId, surface: outcome.job.surface };
        throw waiting(outcome.job);
      }
      return exportResult(id, outcome.result, asked.presentation);
    } catch (e) {
      if (deferred) throw e;
      if (callerSignal?.aborted) throw new AgentError('cancelled', 'The video export was cancelled.');
      if (timeout.aborted) throw new AgentError('timeout', 'Studio did not finish the video within 110 seconds. Retry in Studio.');
      if (e instanceof AgentError) throw e;
      throw new AgentError('export_failed', 'Studio could not open or render the protected video.');
    } finally {
      if (!deferred) await end();
    }
  }

  async function poll(id, jobId) {
    try {
      await requireConsent();
      prune();
      const job = jobs.get(jobId);
      if (!job || job.id !== id) throw new AgentError('not_found', 'No deferred video job for this recording.');
      const checkDeadline = () => {
        if (job.status === 'waiting' && Date.now() >= job.expiresAt) job.cancel?.(expired());
        if (job.status === 'rendering' && Date.now() >= job.renderUntil) job.cancel?.(job.late());
      };
      checkDeadline();
      if (job.cancel && !await offline()) job.cancel?.(offlineRequired());
      if (job.cancel && !await validateRevision(id, job.revision)) {
        job.cancel?.(sourceChanged());
      }
      await requireConsent();
      if (jobs.get(jobId) !== job) throw cancelled();
      checkDeadline();
      if (!job.cancel) job.read = true;
      if (job.error) throw job.error;
      if (job.status === 'waiting' && job.surface !== 'selected') return { id, jobId, status: 'waiting_for_visibility', message: RESTORE, ...job.omissions };
      if (job.status === 'done') return { id, jobId, ...job.result };
      return { id, jobId, status: 'rendering', surface: job.surface };
    } catch (e) {
      if (e instanceof AgentError) throw e;
      throw new AgentError('export_failed', 'Studio could not check the deferred video status.');
    }
  }

  function invalidate(id) {
    const run = active;
    if (!run || (id && run.id !== id)) return;
    const error = id ? sourceChanged() : cancelled();
    run.job?.cancel?.(error);
    run.controller.abort(error);
  }

  return { start, poll, invalidate,
    rendering: id => active?.id === id && (active.job?.status !== 'waiting' || active.job.surface === 'selected'),
    cancel(jobId) { jobs.get(jobId)?.cancel?.(cancelled()); },
    revoke() { invalidate(); jobs.clear(); },
  };
}
