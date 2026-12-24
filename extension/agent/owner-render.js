import { AgentError, fail, ok } from './protocol.js';
import { PERSON_ONLY, UNFINISHED } from '../core/password-cleaning.js';

const EXPORT_JOBS = 'abxExportJobs';
const ended = j => j && !['queued', 'running', 'delivering'].includes(j.status);
// A recording a clean export may use: finished saving, not discarded, and made here (docs/AGENT-CONTROL.md).
const cleanable = s => !!s?.endedAt && !s.discardedAt && !s.imported;

export function ownerExports({ settings, agentBrowser = async () => false, owns = async () => false, media, getSession, render, cancelExport = async () => {}, claimExport = async () => {}, dismissExport = async () => {}, browser = chrome, limits = {} }) {
  const L = { claimMs: 120000, describeMs: 600000, renderMs: 12 * 3600 * 1000, pollMs: 1000, keepMs: 120000, ...limits };
  const batches = new Map();
  const cleanTokens = new Map();
  let pending, active;
  let generation = 0;

  async function connect(port) {
    if (port.name !== 'owner-export') return;
    const sender = port.sender, prompt = pending;
    if (!prompt || sender?.id !== browser.runtime.id || sender.url !== prompt.url || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
        sender.tab?.id !== (await prompt.tab.catch(() => null))?.id || pending !== prompt || prompt.port) {
      port.disconnect();
      return;
    }
    prompt.port = port;
    port.onDisconnect.addListener(() => prompt.finish(false));
    port.onMessage.addListener(msg => prompt.finish(msg?.approve === true));
    try { port.postMessage({ ids: prompt.ids, ...prompt.detail }); } catch { prompt.finish(false); }
  }

  function approve(ids, signal, detail = {}) {
    const url = browser.runtime.getURL('owner-export.html');
    const tab = browser.tabs.create({ url, active: false });
    return new Promise(resolve => {
      const abort = () => finish(false);
      const timer = setTimeout(abort, 90000);
      function finish(answer) {
        if (pending?.finish !== finish) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        pending.port?.disconnect();
        pending = null;
        resolve(answer);
      }
      pending = { url, tab, ids, finish, detail };
      signal?.addEventListener('abort', abort, { once: true });
      tab.catch(abort);
    });
  }

  async function run(batch, sessions) {
    for (const { id, revision, endedAt, review } of sessions) {
      try {
        if (batch.cancelled || batch.since !== media.stops()) throw new AgentError('cancelled', 'Export permission ended.');
        if (batch.clean) {
          const session = await getSession(id);
          if (!cleanable(session) || session.endedAt !== endedAt || (session.sourceRevision || null) !== review.revision) {
            throw new AgentError('conflict', 'This recording changed after you approved the export. Run the command again to review it.');
          }
          await cleanExport(session, batch, review);
          continue;
        }
        const approved = revision || (endedAt && await media.prepare(id));
        const session = await getSession(id);
        if (!approved || session?.sourceRevision !== approved || !endedAt || session.endedAt !== endedAt || !session.startedBy || session.imported) {
          throw new AgentError('conflict', 'Choose a saved local agent recording that has finished saving and has not changed.');
        }
        await render(session, batch);
      } catch (e) {
        batch.results.push({ id, status: 'failed', error: e instanceof AgentError ? { code: e.code, message: e.message } :
          { code: 'internal', message: 'Offview could not render this recording.' } });
      }
    }
    batch.finished = true;
    active = null;
  }

  // Clean per-lane export for the owner (offview video ID --clean --per-lane): Studio opens in a background tab, hands
  // the clean batch to the background export queue (the same renderer and delivery as Studio's Export → Clean) and is
  // closed; the result is the ZIP on disk. Window lanes are raw except for X-box masks: the owner approved that above.
  // Studio, opened in a background tab with a one-time token, either describes the clean export for approval
  // (phase 'plan') or starts the approved one after checking it is still exactly what was approved (phase 'run').
  // Phase 'lanes' does both and stays open: it describes the export once and then starts one lane after the other.
  async function studio(session, batch, phase, review = null) {
    const token = crypto.randomUUID();
    const url = browser.runtime.getURL(`viewer.html?session=${encodeURIComponent(session.id)}&export=clean&owner=${token}`);
    let tabId = null;
    const answered = new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: phase !== 'run' ? 'Studio did not describe the clean export.' : 'Studio did not start the clean export.' }),
        phase === 'lanes' ? L.describeMs : L.claimMs); // a job waits longer: a long recording on a busy computer takes minutes to open
      cleanTokens.set(token, { id: session.id, batch, phase, review, tabId: null, done: r => { clearTimeout(timer); resolve(r); } });
    });
    const close = async () => { cleanTokens.delete(token); if (tabId != null) await browser.tabs.remove(tabId).catch(() => {}); };
    try {
      const tab = await browser.tabs.create({ url, active: false });
      tabId = tab?.id ?? null;
      const entry = cleanTokens.get(token);
      if (entry) entry.tabId = tabId;
      return { result: await answered, close, entry };
    } catch (e) { await close(); throw e; }
  }

  async function planClean(session, batch) {
    const { result, close } = await studio(session, batch, 'plan');
    await close();
    return checkReview(result, session);
  }
  function checkReview(result, session) {
    const { review } = result;
    if (!result.ok || !review || review.id !== session.id) throw new AgentError('unavailable', result.message || 'Studio could not describe the clean export.');
    if (!review.lanes.length) throw new AgentError('conflict', `${session.id} has no lane with recorded pictures to export.`);
    return review;
  }

  // Opening a long recording can take longer than drawing one of its tabs. So for a job that makes one file at a time
  // Studio stays open between them. key: what the recording and the choices were; anything else opens Studio anew.
  let kept = null;
  async function dropKept() {
    const old = kept;
    kept = null;
    if (!old) return;
    clearTimeout(old.timer);
    old.entry.next?.({ ok: false });
    await old.close();
  }
  async function keptStudio(session, batch, key) {
    if (kept?.key === key) clearTimeout(kept.timer);
    else {
      await dropKept();
      const { result, close, entry } = await studio(session, batch, 'lanes');
      kept = { key, close, entry, review: result.review };
      checkReview(result, session);
    }
    kept.entry.batch = batch;
    return kept;
  }
  async function startLane({ entry }, lane) {
    for (const until = Date.now() + L.claimMs; !entry.next; await new Promise(r => setTimeout(r, 20))) {
      if (entry.batch.cancelled) return { ok: false };
      if (Date.now() > until) return { ok: false, message: 'Studio did not start the clean export.' };
    }
    const next = entry.next;
    entry.next = null;
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'Studio did not start the clean export.' }), L.claimMs);
      entry.done = r => { clearTimeout(timer); resolve(r); };
      next({ ok: true, lane });
    });
  }

  async function cleanExport(session, batch, review, open = null) {
    let close = async () => {};
    try {
      const opened = open ? { result: await startLane(open, batch.lane) } : await studio(session, batch, 'run', review);
      if (opened.close) close = opened.close;
      const r = opened.result;
      if (r.changed) throw new AgentError('conflict', r.message || 'This recording changed after you approved the export. Run the command again to review it.');
      if (!r.ok || !r.job) throw new AgentError('unavailable', r.message || 'Studio could not start the clean export.');
      batch.cleanJob = r.job;
      if (batch.unattended) await claimExport(r.job);
      const until = Date.now() + L.renderMs;
      let job;
      for (;;) {
        if (batch.cancelled) {
          await cancelExport(r.job).catch(() => {});
          throw new AgentError('cancelled', 'Personal export ended.');
        }
        job = ((await browser.storage.local.get(EXPORT_JOBS))[EXPORT_JOBS] || []).find(j => j.id === r.job);
        if (!job) throw new AgentError('unavailable', 'The clean export is no longer known.');
        if (ended(job)) break;
        if (Date.now() > until) throw new AgentError('timeout', 'The clean export did not finish in time.');
        await new Promise(res => setTimeout(res, L.pollMs));
      }
      if (job.status !== 'done') throw new AgentError(job.status === 'cancelled' ? 'cancelled' : 'unavailable', job.message || 'The clean export did not finish.');
      if (batch.unattended && job.partial) throw new AgentError('unavailable', 'The video stopped before its end.');
      batch.results.push({ id: session.id, status: 'done', clean: true, job: r.job, delivery: job.delivery,
        zip: { path: job.where, bytes: job.bytes }, lanes: job.lanes || null, frames: job.frames, durationMs: job.durationMs, ...(r.real != null && { real: r.real, clips: r.clips, film: job.film || null }) });
    } finally {
      if (batch.unattended && batch.cleanJob) await dismissExport(batch.cleanJob).catch(() => {});
      batch.cleanJob = null;
      await close();
    }
  }
  // The same per-tab export for a job in a browser Offview opened for agents (agent/export-jobs.js): the answer given
  // at install stands in for the approval page. Agent control and "Agents can export" still apply.
  // lane: only this one of the lanes it would make files of, counted from 0. keep: the state of the recording as the
  // caller knows it; Studio then stays open for the next lane of the same state, until endUnattended().
  // film: the walkthrough as one video with the tabs' real video, as Studio makes it, instead of the lanes.
  function unattended(id, { fps = null, lane, blurred = false, unblurred = false, keep = null, film = false } = {}) {
    if (pending || active) throw new AgentError('conflict', 'Another personal export is already in progress.');
    const batch = active = { since: media.stops(), results: [], finished: false, clean: true, unattended: true, fps, lane, blurred: blurred === true, unblurred: unblurred === true, film: film === true };
    const finished = (async () => {
      try {
        const consent = await settings();
        if (!await agentBrowser() || !consent.enabled || !consent.allowExport) throw new AgentError('forbidden', 'Exports are turned off in this browser.');
        const session = await getSession(id);
        if (!cleanable(session)) throw new AgentError('conflict', 'This recording has not finished saving.');
        if (session.cleaning) throw new AgentError('forbidden', UNFINISHED, PERSON_ONLY);
        if (film) {
          await dropKept();
          await cleanExport(session, batch, null);
          return batch.results[0];
        }
        const open = keep ? await keptStudio(session, batch, JSON.stringify([id, fps, batch.blurred, batch.unblurred, keep])) : null;
        const review = open ? open.review : await planClean(session, batch);
        if (batch.cancelled || batch.since !== media.stops()) throw new AgentError('cancelled', 'The export was cancelled.');
        batch.plan = { ms: review.lanes.reduce((ms, l) => ms + (l.to - l.from || 0), 0), lanes: review.lanes.map(({ tabId, kind, video, agent, file }) => ({ tabId, kind, ...(agent != null && { agent }), ...(video && { video }), ...(typeof file === 'string' && { file }) })), skipped: review.skipped.map(({ tabId, kind, reason, name }) => ({ tabId, kind, reason, ...(kind === 'terminal' && { label: name }) })) };
        if (lane !== undefined && !review.lanes[lane]) throw new AgentError('not_found', 'This recording has no such file to make.');
        await cleanExport(session, batch, review, open);
        if (kept) kept.timer = setTimeout(dropKept, L.keepMs);
        return batch.results[0];
      } catch (e) {
        await dropKept();
        throw e;
      } finally {
        batch.finished = true;
        if (active === batch) active = null;
      }
    })();
    return { finished, job: () => batch.cleanJob || null, plan: () => batch.plan || null, cancel() {
      batch.cancelled = true;
      for (const entry of cleanTokens.values()) if (entry.batch === batch && (entry.phase === 'plan' || entry.phase === 'lanes' && !batch.plan)) entry.done({ ok: false });
    } };
  }

  // Studio's half of a clean export: claim the owner's token (only the Studio tab this batch opened, for its recording),
  // then say which background job it started.
  function message(msg, sender, reply) {
    if (typeof msg?.ownerClean !== 'string') return false;
    const entry = cleanTokens.get(msg.token);
    const from = sender?.url?.split(/[?#]/)[0] === browser.runtime.getURL('viewer.html') && sender.frameId === 0 &&
      entry && sender.tab?.id === entry.tabId && new URL(sender.url).searchParams.get('session') === entry.id;
    if (!from) { reply({ ok: false }); return false; }
    // cancelled: Studio starts nothing more, but a job it already started is still reported, so it can be cancelled
    if (entry.batch.cancelled && msg.ownerClean !== 'started') {
      entry.done({ ok: false, message: 'Personal export ended.' });
      reply({ ok: false });
      return false;
    }
    if (msg.ownerClean === 'claim') reply({ ok: true, fps: entry.batch.fps || null, phase: entry.phase, ...(entry.batch.unattended && { unattended: true }), ...(entry.batch.film && { film: true }), ...(entry.batch.blurred && { blurred: true }), ...(entry.batch.unblurred && { unblurred: true }), ...(Number.isInteger(entry.batch.lane) && { lane: entry.batch.lane }), ...(entry.review && { review: entry.review }) });
    else if (msg.ownerClean === 'next' && entry.phase === 'lanes') {
      entry.next = reply;
      return true;
    } else if (msg.ownerClean === 'plan' && entry.phase !== 'run') {
      entry.done({ ok: !!msg.review, review: msg.review && typeof msg.review === 'object' ? msg.review : null, message: typeof msg.message === 'string' ? msg.message.slice(0, 240) : undefined });
      reply({ ok: true });
    } else if (msg.ownerClean === 'started' && entry.phase !== 'plan') {
      entry.done({ ok: !!msg.job, job: typeof msg.job === 'string' ? msg.job : null, ...(Number.isInteger(msg.real) && Number.isInteger(msg.clips) && { real: msg.real, clips: msg.clips }), changed: msg.changed === true, message: typeof msg.message === 'string' ? msg.message.slice(0, 240) : undefined });
      reply({ ok: true });
    } else reply({ ok: false });
    return false;
  }

  async function handle(req, signal) {
    try {
      const current = generation;
      const since = media.stops();
      const consent = await settings();
      const permitted = await agentBrowser();
      const args = { ...req.args }, { sessionKey } = args;
      if (permitted) delete args.sessionKey;
      if (!(permitted || req.client === 'cli' || req.client === 'mcp' && ['owner.clean', 'owner.status'].includes(req.cmd)) || !consent.enabled || !consent.allowExport) throw new AgentError('forbidden', 'Local export needs the CLI, Agent control and export permission.');
      if (req.cmd === 'owner.status') {
        const batch = batches.get(args.batch);
        if (!batch) throw new AgentError('not_found', 'This export batch is no longer available.');
        return ok(req.id, batch.finished ? { finished: true, results: batch.results } : { finished: false });
      }
      const clean = req.cmd === 'owner.clean';
      const fps = clean && args.fps != null ? args.fps : null;
      if (fps != null && fps !== 15 && fps !== 30) throw new AgentError('bad_request', 'Use --fps 15 or --fps 30.');
      const ids = args.ids;
      if (Object.keys(args).some(k => k !== 'ids' && !(clean && k === 'fps')) || !Array.isArray(ids) || !ids.length || ids.length > 50 ||
          ids.some(id => typeof id !== 'string' || !/^s\d{1,16}$/.test(id)) || new Set(ids).size !== ids.length) {
        throw new AgentError('bad_request', 'Choose 1–50 distinct recording IDs, such as s1734567890123. Do not use latest.');
      }
      if (pending || active) throw new AgentError('conflict', 'Another personal export is already in progress.');
      const sessions = await Promise.all(ids.map(async id => {
        const s = await getSession(id);
        return { id, session: s, revision: s?.sourceRevision, endedAt: (clean ? cleanable(s) : s?.startedBy && !s.imported) && s?.endedAt };
      }));
      // A browser Offview opened: the task's key stands for the owner, and an id alone gives no right to a recording
      for (const x of permitted ? sessions : []) if (!await owns(x.session, sessionKey)) throw new AgentError('not_found', 'No recording with that id for this caller.');
      if (sessions.some(x => x.session?.cleaning && (x.session.sourceRevision || !clean))) throw new AgentError('forbidden', UNFINISHED, PERSON_ONLY);
      // Clean: only finished, non-imported local recordings, each described by Studio before the owner approves it
      if (clean) {
        const refused = sessions.filter(x => !cleanable(x.session)).map(x => x.id);
        if (refused.length) throw new AgentError('conflict', `Clean export needs finished local recordings, not imported ones: ${refused.join(', ')}.`);
        active = { since, results: [], finished: false, planning: true, clean: true, fps };
        try {
          for (const x of sessions) {
            if (signal?.aborted || current !== generation || active.cancelled) throw new AgentError('forbidden', 'Personal export was not approved. No files were requested.');
            // just stopped: what is reviewed is the saved recording, or it would be refused as changed once it is saved
            if (!x.session.sourceRevision) { await media.prepare(x.id); x.session = await getSession(x.id); }
            if (x.session?.cleaning) throw new AgentError('forbidden', UNFINISHED, PERSON_ONLY);
            x.review = await planClean(x.session, active);
          }
        } finally { active = null; }
      }
      for (const x of sessions) delete x.session;
      if (pending || active || signal?.aborted || current !== generation ||
          !permitted && !await approve(ids, signal, clean ? { clean: true, reviews: sessions.map(x => x.review) } : {}) ||
          signal?.aborted || current !== generation || since !== media.stops()) {
        throw new AgentError('forbidden', 'Personal export was not approved. No files were requested.');
      }
      const token = crypto.randomUUID();
      active = { since, results: [], finished: false, ...(clean && { clean: true, fps }) };
      if (batches.size >= 8) batches.delete(batches.keys().next().value);
      batches.set(token, active);
      void run(active, sessions);
      return ok(req.id, { batch: token });
    } catch (e) {
      return e instanceof AgentError ? fail(req.id, e.code, e.message) : fail(req.id, 'unavailable', 'Personal export is unavailable.');
    }
  }

  // An agent's cloud render of an original (cloud.js): the owner sees exactly the reviewed upload (recording,
  // destination, size, options, inventory and its digest) in Offview and decides; the caller's confirmation is not
  // consent. One prompt at a time, shared with personal exports.
  async function approveCloud(review, signal) {
    const consent = await settings();
    if (!consent.enabled || !consent.allowExport) return false;
    if (pending || active || signal?.aborted) throw new AgentError('conflict', 'Another approval or personal export is in progress in Offview.');
    const current = generation;
    const cloud = { origin: String(review.origin), bytes: review.bytes, mode: review.mode, fps: review.fps, format: review.format, speed: review.speed,
      durationMs: review.durationMs, review: String(review.review).slice(0, 2000), digest: String(review.confirm).slice(0, 12) };
    return await approve([review.id], signal, { cloud }) === true && current === generation && !signal?.aborted;
  }

  function cancel() {
    generation++;
    pending?.finish(false);
    if (active) {
      active.cancelled = true;
      if (active.job) media.cancel(active.job);
      if (active.cleanJob) void cancelExport(active.cleanJob).catch(() => {});
    }
    batches.clear();
  }
  return { connect, handle, cancel, message, approveCloud, unattended, endUnattended: dropKept };
}
