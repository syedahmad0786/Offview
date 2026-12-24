// Autopilot export: when a recording started with autopilot { exportVideo, exportSop } stops, export it with nobody
// present, through the same protected flows agents use (video: agent/video.js and Studio; SOP: the router's
// recording.sop with its redaction). Progress lives on the session record as session.autoExport, written before
// each step, so a restarted service worker continues without repeating a download:
//   autoExport = { video?: { state, jobId?, reason?, at, attempt, stage?, until?, ... }, sop?: { state, reason?, at, ... } }
//   state: queued | running | needs_person | done | failed | skipped
// A recording that never held a tab skips the SOP, and skips video unless it has automatic screen footage.
// Video stage: 'prepare' until the worker is about to ask Studio to render, then 'render' (persisted before the
// request, and again before a deferred export resumes), 'waiting' while Studio holds a deferred export. A worker
// restarted in 'prepare' or 'waiting' retries (no download can have been requested); one restarted in 'render'
// stops at needs_person, because Studio may already have requested the download.
// No chrome.* calls here: the service worker passes them through configureAutoExport(deps).
import { AgentError } from './protocol.js';
import { leftUnfinished } from '../core/password-cleaning.js';
import { DEFER_MS, hasAutomaticScreen } from './video.js';
import { videoChoices } from '../core/export-cut.js';

export const AUTO_EXPORT_ALARM = 'abx-autoexport:';
export const AUTO_EXPORT_AGENT = 'offview-autopilot';
const STATES = ['queued', 'running', 'needs_person', 'done', 'failed', 'skipped'];
const MAX_ATTEMPTS = 3;                     // video starts per recording (worker restarts, lost deferred jobs)
const CONFLICT_MS = DEFER_MS + 30 * 60000;  // another video export may hold the renderer for its whole deferral
const RESUME_NEW_MS = 24 * 60 * 60000;      // boot: queue a stopped autopilot recording the worker never queued
const CONSENT_OFF = 'Agent control is off in Offview, so nothing was exported.';
const EXPORT_OFF = '"Agents can export" is off in Offview Settings > Agent control, so nothing was exported.';
const NO_TABS = 'The recording never held a tab, so there is nothing to export.';
// The person's switches, read at export time: Agent control, then "Agents can export" (consent.allowExport,
// on unless the person turned it off).
async function gate() {
  const c = (await S.deps.getConsent()) || {};
  if (!c.enabled) return { reason: CONSENT_OFF, code: 'disabled' };
  if (c.allowExport === false) return { reason: EXPORT_OFF, code: 'export_off' };
  return null;
}
const INTERRUPTED = 'Offview restarted while Studio was rendering the video, so it may already have requested the download. Check the browser\u2019s Downloads; to export again, open the recording in Studio, click Export, select Video, then click Export video.';

const blank = () => ({ gen: 0, deps: null, runs: new Map(), watchers: new Map(), keepTimer: null });
let S = blank();

// deps:
//   getSession(id) -> session record or null            editSession(id, edit) -> edit(cur) result (null: no write)
//   listSessions() -> session records                    getConsent() -> { enabled }
//   status() -> { recording, sessionId }                 exportVideo(id, signal, { beforeRender }) (agent/video.js start)
//   videoStatus(id, jobId) (agent/video.js poll)          cancelVideoJob(jobId)
//   sop(id) -> the router's response envelope for recording.sop
//   alarms: { create(name, info), clear(name) }          keepAlive() (any extension API call)
//   log(type, fields)   now()   pollMs?   keepAliveMs?   setTimeout?/clearTimeout?/setInterval?/clearInterval?
export function configureAutoExport(deps) {
  stopKeepAlive();
  const gen = S.gen + 1;
  S = blank();
  S.gen = gen;
  S.deps = Object.assign({ now: () => Date.now(), log: () => {}, pollMs: 5000, keepAliveMs: 20000,
    setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t),
    setInterval: (f, ms) => setInterval(f, ms), clearInterval: (t) => clearInterval(t) }, deps);
  return S.deps;
}

const live = (gen) => gen === S.gen;
const terminal = (p) => !p || ['done', 'failed', 'skipped'].includes(p.state) || (p.state === 'needs_person' && !p.jobId);
const pending = (ae) => !!ae && (!terminal(ae.video) || !terminal(ae.sop));
const alarmName = (id) => AUTO_EXPORT_ALARM + id;

function wanted(s) {
  const a = s && s.autopilot;
  return !leftUnfinished(s) && !!a && typeof a === 'object' && (a.exportVideo === true || a.exportSop === true);
}

// Writes one part of session.autoExport if check(current part) passes; returns the written part or null.
async function writePart(gen, id, kind, check, next) {
  if (!live(gen)) return null;
  const d = S.deps;
  let out = null;
  await d.editSession(id, (cur) => {
    if (!live(gen) || !cur || !cur.autoExport) return null;
    const part = cur.autoExport[kind];
    if (!part || !check(part)) return null;
    out = Object.assign({}, next(part), { at: d.now() });
    if (!STATES.includes(out.state)) throw new Error('bad auto-export state ' + out.state);
    return Object.assign({}, cur, { autoExport: Object.assign({}, cur.autoExport, { [kind]: out }) });
  });
  if (out) { try { d.log('autoexport', { kind, state: out.state, stage: out.stage || null, code: out.code || null, job: !!out.jobId }); } catch (e) { /* logging never fails an export */ } }
  return out;
}

function keepAlive() {
  const d = S.deps;
  if (S.keepTimer || !d) return;
  S.keepTimer = d.setInterval(() => {
    if (!S.runs.size && !S.watchers.size) return stopKeepAlive();
    Promise.resolve().then(() => d.keepAlive && d.keepAlive()).catch(() => {});
  }, d.keepAliveMs);
}
function stopKeepAlive() {
  if (S.keepTimer && S.deps) S.deps.clearInterval(S.keepTimer);
  S.keepTimer = null;
}

// Queues the recording's autopilot exports (once) and starts them. Fire-and-forget: never throws.
export function autoExportOnStop(sessionId) {
  const gen = S.gen;
  return queue(gen, sessionId).then((queued) => queued ? drive(gen, sessionId) : null).catch((e) => fault(e));
}

// Worker start: continues every unfinished auto-export (and queues a stopped autopilot recording from the last day
// that was never queued). Resolves when those runs settle; callers need not wait. Never throws.
export async function resumeAutoExports() {
  const gen = S.gen, d = S.deps;
  if (!d) return [];
  try {
    const list = (await d.listSessions()) || [];
    const ids = [];
    for (const s of list) {
      if (!s || !wanted(s) || s.discardedAt || s.error) continue;
      if (s.autoExport ? pending(s.autoExport) : s.endedAt && s.sourceRevision && d.now() - s.endedAt < RESUME_NEW_MS) ids.push(s.id);
    }
    const runs = [];
    for (const id of ids) {
      if (!live(gen)) break;
      if (await queue(gen, id)) runs.push(drive(gen, id).catch((e) => fault(e)));
    }
    await Promise.all(runs);
    return ids;
  } catch (e) { fault(e); return []; }
}

// chrome.alarms listener: true when the alarm was an auto-export alarm.
export function autoExportAlarm(name) {
  if (typeof name !== 'string' || !name.startsWith(AUTO_EXPORT_ALARM)) return false;
  const id = name.slice(AUTO_EXPORT_ALARM.length);
  const gen = S.gen;
  if (S.deps) drive(gen, id).catch((e) => fault(e));
  return true;
}

function fault(e) {
  try { S.deps && S.deps.log('autoexport.error', { message: String((e && e.message) || e).slice(0, 200) }); } catch (x) { /* ignore */ }
  return null;
}

async function queue(gen, id) {
  const d = S.deps;
  if (!d || !live(gen)) return false;
  let has = false;
  await d.editSession(id, (cur) => {
    if (!live(gen) || !wanted(cur)) return null;
    has = true;
    if (cur.autoExport) return null;
    const at = d.now();
    const ae = {};
    if (cur.autopilot.exportVideo === true) ae.video = { state: 'queued', at, attempt: 0, queuedAt: at };
    if (cur.autopilot.exportSop === true) ae.sop = { state: 'queued', at };
    return Object.assign({}, cur, { autoExport: ae });
  });
  if (has && live(gen)) await Promise.resolve(d.alarms && d.alarms.create(alarmName(id), { delayInMinutes: 1, periodInMinutes: 1 })).catch(() => {});
  return has;
}

// One drive per recording at a time; a second caller (boot, alarm, stop) waits for the first and returns.
function drive(gen, id) {
  if (!S.deps || !live(gen)) return Promise.resolve(null);
  const cur = S.runs.get(id);
  if (cur) return cur;
  const run = step(gen, id).finally(() => { if (S.runs.get(id) === run) S.runs.delete(id); });
  S.runs.set(id, run);
  keepAlive();
  return run;
}

async function step(gen, id) {
  const d = S.deps;
  const s = await d.getSession(id);
  if (!live(gen)) return null;
  if (!s || !s.autoExport) { await clearAlarm(id); return null; }
  const ae = s.autoExport;
  const skip = async (reason, code, kinds = ['sop', 'video']) => {
    for (const kind of kinds) {
      if (terminal(ae[kind])) continue;
      if (kind === 'video' && ae.video.jobId) { try { d.cancelVideoJob && d.cancelVideoJob(ae.video.jobId); } catch (e) { /* job already gone */ } }
      await writePart(gen, id, kind, (p) => !terminal(p), (p) => keepOf(p, { state: 'skipped', reason, code }));
    }
  };
  if (s.discardedAt) { await skip('The recording was discarded.', 'discarded'); return finish(gen, id); }
  if (s.error) { await skip('The recording stopped with an error.', 'error'); return finish(gen, id); }
  const off = await gate();
  if (off) { await skip(off.reason, off.code); return finish(gen, id); }
  if (!s.endedAt) return null;
  const st = (await d.status()) || {};
  if (st.recording && st.sessionId === id) return null;
  // nothing was recorded: no SOP with only a heading in it, and no video job that can only fail
  if ((s.stopReason === 'no_tabs' || s.tabCount === 0) && !s.codingMessages) {
    const video = ae.video && await (d.hasAutomaticScreen || hasAutomaticScreen)(id).catch(() => false);
    await skip(NO_TABS, 'no_tabs', video ? ['sop'] : undefined);
    if (!video) return finish(gen, id);
  } else if (ae.sop && !terminal(ae.sop)) await runSop(gen, id);
  if (ae.video && !terminal(ae.video)) await runVideo(gen, id, ae.video);
  return finish(gen, id);
}

async function finish(gen, id) {
  if (!live(gen)) return null;
  const s = await S.deps.getSession(id);
  if (!s || !pending(s.autoExport)) await clearAlarm(id);
  return s ? s.autoExport || null : null;
}
const clearAlarm = (id) => Promise.resolve(S.deps.alarms && S.deps.alarms.clear(alarmName(id))).catch(() => {});

function keepOf(p, next) {
  const out = { state: next.state };
  for (const k of ['attempt', 'queuedAt']) if (p[k] != null) out[k] = p[k];
  for (const [k, v] of Object.entries(next)) if (v != null && k !== 'state') out[k] = v;
  return out;
}

// ---------- SOP: built and checked through the router's recording.sop (redacted), retrieved on demand ----------
async function digest(text) {
  const bytes = new TextEncoder().encode(text);
  const h = await crypto.subtle.digest('SHA-256', bytes);
  return { bytes: bytes.length, sha256: [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('') };
}

async function runSop(gen, id) {
  const d = S.deps;
  if (!await writePart(gen, id, 'sop', (p) => p.state === 'queued' || p.state === 'running', (p) => keepOf(p, { state: 'running' }))) return;
  let res;
  try { res = await d.sop(id); } catch (e) { res = { ok: false, error: { code: 'internal', message: (e && e.message) || String(e) } }; }
  const any = (p) => p.state === 'running';
  if (res && res.ok && res.result && typeof res.result.markdown === 'string' && res.result.redacted === true && res.result.markdown.trim()) {
    const md = res.result.markdown;
    const sum = await digest(md);
    await writePart(gen, id, 'sop', any, (p) => keepOf(p, { state: 'done', delivery: 'recording.sop', redacted: true, bytes: sum.bytes, sha256: sum.sha256,
      notes: (md.match(/^### /gm) || []).length,
      reason: 'The redacted SOP is ready. Read it with recording.sop (offview sop <id>, or agent.html?cmd=recording.sop&id=<id>).' }));
    return;
  }
  const e = (res && res.error) || { code: 'internal', message: 'The SOP could not be built.' };
  if (res && res.ok) return void await writePart(gen, id, 'sop', any, (p) => keepOf(p, { state: 'failed', code: 'unredacted', reason: 'The SOP was not redacted, so it was not kept.' }));
  const state = e.code === 'disabled' ? 'skipped' : e.code === 'forbidden' ? 'needs_person' : 'failed';
  await writePart(gen, id, 'sop', any, (p) => keepOf(p, { state, code: e.code, reason: e.code === 'disabled' ? CONSENT_OFF : String(e.message || '').slice(0, 300) }));
}

// ---------- Video: agent/video.js and Studio, at most one download ----------
async function runVideo(gen, id, part) {
  const d = S.deps;
  if (part.state === 'queued') return startVideo(gen, id, part);
  if (part.state === 'running' || (part.state === 'needs_person' && part.jobId)) {
    if (part.jobId) {
      if (S.watchers.has(part.jobId)) return S.watchers.get(part.jobId);
      const off = await gate();
      if (off) {
        try { d.cancelVideoJob && d.cancelVideoJob(part.jobId); } catch (e) { /* gone */ }
        return void await writePart(gen, id, 'video', (p) => p.attempt === part.attempt && !terminal(p), (p) => keepOf(p, { state: 'skipped', code: off.code, reason: off.reason }));
      }
      let alive = false;
      try { await d.videoStatus(id, part.jobId); alive = true; } catch (e) {
        if (e instanceof AgentError && e.code === 'disabled') {
          return void await writePart(gen, id, 'video', (p) => p.attempt === part.attempt && !terminal(p), (p) => keepOf(p, { state: 'skipped', code: 'disabled', reason: CONSENT_OFF }));
        }
      }
      if (alive) return watch(gen, id, part.attempt, part.jobId, part.until);
    }
    // The run that owned this state is gone (the worker restarted).
    if (part.stage === 'render') {
      return void await writePart(gen, id, 'video', (p) => p.attempt === part.attempt && !terminal(p),
        (p) => keepOf(p, { state: 'needs_person', code: 'interrupted', reason: INTERRUPTED }));
    }
    if (part.until && d.now() >= part.until) {
      return void await writePart(gen, id, 'video', (p) => p.attempt === part.attempt && !terminal(p),
        (p) => keepOf(p, { state: 'failed', code: 'timeout', reason: 'The deferred video export expired before Studio became visible.' }));
    }
    return startVideo(gen, id, part);
  }
}

async function startVideo(gen, id, part) {
  const d = S.deps;
  if ((part.attempt || 0) >= MAX_ATTEMPTS) {
    return void await writePart(gen, id, 'video', (p) => p.attempt === part.attempt && !terminal(p),
      (p) => keepOf(p, { state: 'failed', code: 'attempts', reason: 'The video export was interrupted too many times. Export it from Studio.' }));
  }
  const off = await gate();
  if (off) return void await writePart(gen, id, 'video', (p) => p.attempt === part.attempt && !terminal(p), (p) => keepOf(p, { state: 'skipped', code: off.code, reason: off.reason }));
  const attempt = (part.attempt || 0) + 1;
  const mine = (p) => p.attempt === attempt && !terminal(p);
  const claimed = await writePart(gen, id, 'video', (p) => p.attempt === part.attempt && p.state === part.state && !terminal(p),
    (p) => keepOf(p, { state: 'running', stage: 'prepare', until: p.until, attempt }));
  if (!claimed) return;
  const beforeRender = async (phase) => {
    const ok = await writePart(gen, id, 'video', mine, (p) => keepOf(p, { state: 'running', stage: 'render', phase, until: p.until, jobId: p.jobId }));
    if (!ok) throw new AgentError('cancelled', 'The auto-export record changed. Nothing was rendered.');
  };
  // the cut and zoom the stop (or start) asked for; the default video without them
  const ap = (await d.getSession(id))?.autopilot || {};
  const choices = videoChoices({ cut: ap.videoCut, zoom: ap.videoZoom, presentation: ap.videoPresentation });
  let result;
  try {
    result = await d.exportVideo(id, undefined, { beforeRender, ...(Object.keys(choices).length && { choices }) });
  } catch (e) {
    return videoError(gen, id, attempt, e, part);
  }
  if (result && result.status === 'rendering' && result.jobId) {
    // Hidden Studio: the background renderer runs as a job; follow it like a deferred one.
    const until = Math.min(part.until || Infinity, d.now() + DEFER_MS);
    const w = await writePart(gen, id, 'video', mine, (p) => keepOf(p, { state: 'running', stage: 'render', phase: p.phase || 'initial', jobId: result.jobId, until }));
    if (w) return watch(gen, id, attempt, result.jobId, until);
    return;
  }
  await writePart(gen, id, 'video', mine, (p) => keepOf(p, doneFields(result)));
}

export function doneFields(r) {
  return { state: 'done', delivery: r.delivery, bytes: r.bytes, frames: r.frames, mime: r.mime,
    cut: r.cut, recordingMs: r.recordingMs, videoMs: r.videoMs, leftOutMs: r.leftOutMs, shortenedMs: r.shortenedMs, cardsMs: r.cardsMs, lengthNote: r.lengthNote,
    omittedDurationMs: r.omittedDurationMs || 0, timelineDurationMs: r.timelineDurationMs || null,
    omittedScenes: Array.isArray(r.omittedScenes) ? r.omittedScenes.length : 0,
    reason: 'The browser was asked to download the video. Check Downloads.' + (r.captureNote ? ' ' + r.captureNote : '') };
}

async function videoError(gen, id, attempt, e, part) {
  const d = S.deps;
  const mine = (p) => p.attempt === attempt && !terminal(p);
  const code = e instanceof AgentError ? e.code : 'export_failed';
  const message = e instanceof AgentError ? e.message : 'Studio could not open or render the protected video.';
  // a switch the person turned off while the export was starting: skipped, in the same words as a start refused up front
  const off = code === 'forbidden' || code === 'disabled' || code === 'cancelled' ? await gate() : null;
  if (off) return void await writePart(gen, id, 'video', mine, (p) => keepOf(p, { state: 'skipped', code: off.code, reason: off.reason }));
  if (code === 'needs_person' && e.jobId) {
    const until = Math.min(part.until || Infinity, d.now() + DEFER_MS);
    // A resume that already passed beforeRender keeps stage 'render' (never downgraded to 'waiting').
    const w = await writePart(gen, id, 'video', mine, (p) => keepOf(p, { state: 'needs_person', code, jobId: e.jobId, until,
      stage: p.stage === 'render' && p.phase === 'resume' ? 'render' : 'waiting', phase: p.phase === 'resume' ? 'resume' : null,
      reason: message, omissions: e.omissions ? omissionSummary(e.omissions) : null }));
    if (w) return watch(gen, id, attempt, e.jobId, until);
    return;
  }
  if (code === 'conflict' && d.now() - (part.queuedAt || d.now()) < CONFLICT_MS) {
    // Nothing rendered (the renderer was busy or the recording was still saving): try again on the next alarm.
    // The start did not happen, so it does not count toward MAX_ATTEMPTS; the wait ends at the conflict deadline.
    return void await writePart(gen, id, 'video', mine, (p) => keepOf(p, { state: 'queued', code, reason: message, until: p.until, attempt: part.attempt || 0 }));
  }
  const state = code === 'disabled' ? 'skipped' : code === 'needs_person' || code === 'forbidden' ? 'needs_person' : 'failed';
  const hint = e instanceof AgentError && e.hint ? ' ' + e.hint : '';
  await writePart(gen, id, 'video', mine, (p) => keepOf(p, { state, code, reason: code === 'disabled' ? CONSENT_OFF : (message + hint).slice(0, 600),
    omissions: e && e.omissions ? omissionSummary(e.omissions) : null }));
}

function omissionSummary(o) {
  return { omittedDurationMs: o.omittedDurationMs || 0, timelineDurationMs: o.timelineDurationMs || 0, scenes: Array.isArray(o.omittedScenes) ? o.omittedScenes.length : 0 };
}

// Follows a deferred job (Studio holds it for up to 60 minutes) until it finishes, expires or is cancelled.
function watch(gen, id, attempt, jobId, until) {
  if (S.watchers.has(jobId)) return S.watchers.get(jobId);
  const d = S.deps;
  const mine = (p) => p.attempt === attempt && p.jobId === jobId && !terminal(p);
  const sleep = (ms) => new Promise((r) => d.setTimeout(r, ms));
  const loop = (async () => {
    while (live(gen)) {
      if (until && d.now() >= until) { try { d.cancelVideoJob && d.cancelVideoJob(jobId); } catch (e) { /* gone */ } }
      const off = await gate();
      if (off) {
        try { d.cancelVideoJob && d.cancelVideoJob(jobId); } catch (e) { /* gone */ }
        await writePart(gen, id, 'video', mine, (q) => keepOf(q, { state: 'skipped', code: off.code, reason: off.reason }));
        return;
      }
      let r;
      try { r = await d.videoStatus(id, jobId); } catch (e) {
        const code = e instanceof AgentError ? e.code : 'export_failed';
        if (code === 'not_found') {
          const s = await d.getSession(id);
          const p = s && s.autoExport && s.autoExport.video;
          if (p && mine(p) && p.stage === 'render') {
            await writePart(gen, id, 'video', mine, (q) => keepOf(q, { state: 'needs_person', code: 'interrupted', reason: INTERRUPTED }));
          } else {
            await writePart(gen, id, 'video', mine, (q) => keepOf(q, { state: 'failed', code, reason: 'The deferred video job is gone.' }));
          }
          return;
        }
        const gone = code === 'forbidden' || code === 'disabled' || code === 'cancelled' ? await gate() : null;
        if (gone) { await writePart(gen, id, 'video', mine, (q) => keepOf(q, { state: 'skipped', code: gone.code, reason: gone.reason })); return; }
        const state = code === 'disabled' ? 'skipped' : code === 'needs_person' || code === 'forbidden' ? 'needs_person' : 'failed';
        const reason = code === 'disabled' ? CONSENT_OFF : code === 'cancelled' && until && d.now() >= until
          ? 'The deferred video export expired before Studio became visible.' : String(e && e.message || e).slice(0, 600);
        await writePart(gen, id, 'video', mine, (q) => keepOf(q, { state, code: code === 'cancelled' && until && d.now() >= until ? 'timeout' : code, reason,
          omissions: e && e.omissions ? omissionSummary(e.omissions) : null }));
        return;
      }
      if (r && r.status === 'done') { await writePart(gen, id, 'video', mine, (q) => keepOf(q, doneFields(r))); return; }
      if (r && r.status === 'waiting_for_visibility') {
        // a background job that now waits for the person, as a deferred export reports it
        await writePart(gen, id, 'video', (q) => mine(q) && q.state !== 'needs_person', (q) => keepOf(q, { state: 'needs_person', code: 'needs_person',
          jobId, until, stage: 'waiting', phase: null, reason: r.message, omissions: r.omittedScenes ? omissionSummary(r) : null }));
      }
      await sleep(d.pollMs);
    }
  })().catch((e) => fault(e)).finally(() => { if (S.watchers.get(jobId) === loop) S.watchers.delete(jobId); });
  S.watchers.set(jobId, loop);
  keepAlive();
  return loop;
}

// The agent-facing projection of session.autoExport (no job ids, no paths).
export function autoExportSummary(ae) {
  if (!ae || typeof ae !== 'object') return null;
  const one = (p) => p ? { state: p.state, reason: p.reason || null, at: p.at || null,
    ...(p.until && p.state === 'needs_person' ? { until: p.until } : {}),
    ...(p.delivery ? { delivery: p.delivery } : {}), ...(p.sha256 ? { sha256: p.sha256, bytes: p.bytes } : {}),
    ...(p.omittedDurationMs ? { omittedDurationMs: p.omittedDurationMs } : {}) } : null;
  return { video: one(ae.video), sop: one(ae.sop) };
}
