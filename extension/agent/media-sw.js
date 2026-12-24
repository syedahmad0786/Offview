// Agent media, service-worker side: builds the media runner and the small stores the router's media
// handlers use, from the worker's own database handle. sw.js passes the result's deps to installAgent and calls
// forget(id) when a recording is deleted.
import { get, getAllBySession, finalizeReplaySource, loadReplayIndex, CHUNK_GRACE_MS } from '../db.js';
import { buildReplayOverview } from '../core/session.js';
import { buildMediaTimeline } from '../core/media-timeline.js';
import { openMediaDB, listEdits, getEdit, saveEdit, removeEdit, isShared, purgeMedia } from '../core/media-db.js';
import { purgeOwed } from '../core/purges.js';
import { hiddenEditReads, chatOf } from '../core/conversation.js';
import { AgentError, stillSaving } from './protocol.js';
import { MEDIA_LIMITS } from './media-protocol.js';
import { getMediaConsent } from './consent.js';
import { createMediaRunner } from './media.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// o: db() -> the recording database, storage (chrome.storage.local unless given), getSettings(), learnedNames(id) ->
//   { knownNames, self }, files() -> the native file channel (or null), person() -> the router's person side,
//   log(type, fields), limits (tests)
export function installAgentMedia(o) {
  let mdbp = null;
  const mdb = () => (mdbp ||= openMediaDB(() => { mdbp = null; }).catch((e) => { mdbp = null; throw e; }));

  // The revision of a stopped recording whose replay source is sealed (the same rule the agent video uses).
  async function prepare(id) {
    const d = await o.db();
    const row = async () => {
      const s = await get(d, 'sessions', id);
      if (!s || s.discardedAt) throw new AgentError('not_found', 'The recording is no longer available.');
      if (!s.endedAt || s.pendingScreenTrim) throw stillSaving('The recording has not finished saving or trimming.', 'Try again in a few seconds.');
      return s;
    };
    let s = await row();
    if (!s.sourceRevision) {
      const grace = s.endedAt + CHUNK_GRACE_MS - Date.now();
      if (!s.sealedAt && grace > 0) await sleep(Math.min(grace, 15000));
      await finalizeReplaySource(d, id);
      s = await row();
    }
    if (!s.sourceRevision) throw stillSaving('The recording is still saving.', 'Try again in a few seconds.');
    return s.sourceRevision;
  }

  // Lanes, steps, notes and marks of a recording that is still running; scenes and activity need a stopped one.
  async function liveTimeline(id) {
    const d = await o.db();
    const session = await get(d, 'sessions', id);
    if (!session || session.discardedAt) throw new AgentError('not_found', 'The recording is no longer available.');
    const [tabs, steps] = await Promise.all(['tabs', 'steps'].map((store) => getAllBySession(d, store, id)));
    const now = Date.now();
    const index = (await loadReplayIndex(d, session)) || { session, pages: [], start: session.startedAt, end: now };
    const model = buildReplayOverview({ ...index, end: Math.max(index.end, now) }, tabs, steps);
    return buildMediaTimeline(model, {});
  }

  const media = createMediaRunner({
    prepare, liveTimeline, files: o.files, log: o.log, limits: o.limits,
    async checkPlain(id) {
      const { abxViewer } = await (o.storage || chrome.storage.local).get('abxViewer');
      if (abxViewer?.['exportHidden:' + id]?.length) throw new AgentError('forbidden', 'A tab is hidden from export. Review the recording in Studio.');
    },
    privacy: async (id) => {
      const [settings, names] = await Promise.all([o.getSettings(), o.learnedNames(id).catch(() => ({}))]);
      return { settings, knownNames: names.knownNames || [], self: names.self || [] };
    },
  });
  const sessionOf = async (id) => {
    const s = await (async () => get(await o.db(), 'sessions', id))().catch(() => { throw new AgentError('unavailable', 'Offview could not read this recording. Try again.'); });
    if (!s) throw new AgentError('not_found', 'The recording is no longer available.');
    return s;
  };
  const saidOf = async (id) => {
    const steps = await (async () => getAllBySession(await o.db(), 'steps', id))().catch(() => { throw new AgentError('unavailable', 'Offview could not read this recording\'s conversation, which the person hid, so its edits are not shown.'); });
    return chatOf(steps).map((m) => m.text);
  };
  const reads = hiddenEditReads({ list: async (id) => listEdits(await mdb(), id), get: async (id, version) => getEdit(await mdb(), id, version) }, sessionOf, saidOf);
  const edits = {
    list: reads.list,
    get: reads.get,
    save: async (id, row) => saveEdit(await mdb(), id, row, { max: media.limits.editVersions || MEDIA_LIMITS.editVersions }),
    remove: async (id, version) => removeEdit(await mdb(), id, version),
    // never for an id whose delete is still owed, and only a grant given to the recording now under this id
    shared: async (id) => !(await purgeOwed(id, o.storage)) && isShared(await mdb(), id, await get(await o.db(), 'sessions', id)),
  };
  // Studio's Edits dialog asks for the person: { cmd: 'agent.media', op, id, version?, direction?, save?, jobId? }.
  //   describe | sheet: what a saved edit shows (the person's own view, drawn by the same protected renderer)
  //   direct: Offview's cut, or the person's change to a cut; export: its video as a browser download; job, cancel
  // Only Offview's Studio page may ask. The work is the router's person side (agent/media-router.js).
  async function onPerson(msg, sender) {
    const studio = chrome.runtime.getURL('viewer.html');
    const timelineEdit = msg?.op === 'timeline-edit';
    const fail = (error) => timelineEdit ? { ok: false, errors: [error] } : { error };
    if (!sender || sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(studio + '?')) return fail('Only Offview Studio can ask this.');
    if (timelineEdit && (msg.cmd !== 'agent.media' || typeof msg.id !== 'string' || !msg.id)) return fail('Invalid timeline edit request.');
    try {
      const person = o.person?.();
      if (!person) throw new AgentError('unavailable', 'Offview is still starting. Try again.');
      if (msg.op === 'job') return person.job(msg.jobId);
      if (msg.op === 'cancel') return await person.cancel(msg.jobId);
      const session = await get(await o.db(), 'sessions', String(msg.id || ''));
      if (!session || session.discardedAt) throw new AgentError('not_found', 'The recording is no longer available.');
      if (!session.endedAt) throw new AgentError('conflict', 'This recording is still running.');
      if (timelineEdit) {
        const { cmd, op, id, ...cut } = msg;
        return await person.timelineEdit(session, cut);
      }
      const version = msg.version == null ? null : Number(msg.version);
      if (msg.op === 'describe' || msg.op === 'sheet') return await person.describe(session, version, { sheet: msg.op === 'sheet' });
      if (msg.op === 'direct') return await person.direct(session, { base: version, direction: msg.direction ?? null, save: msg.save === true });
      if (msg.op === 'export') return await person.export(session, version);
      if (msg.op === 'walkthrough') {
        return await person.walkthrough(session, { fps: msg.fps === 30 ? 30 : 15, speed: [1, 2, 4].includes(msg.speed) ? msg.speed : 1, keep: (Array.isArray(msg.keep) ? msg.keep : []).filter(Number.isSafeInteger).slice(0, 200),
          recorded: msg.recorded === true, agentFilm: msg.agentFilm === true, hidden: Array.isArray(msg.hidden) ? msg.hidden.filter(Number.isInteger).slice(0, 200) : [] });
      }
      return { error: 'Offview does not know this request.' };
    } catch (e) {
      if (msg.op === 'walkthrough') {
        const simple = e?.saving ? 'saving' : e?.extra?.noIndex ? 'index' : ({
          conflict: 'busy', timeout: 'timeout', not_found: 'missing', forbidden: 'privacy',
        })[e?.code] || 'worker';
        return { ok: false, simple };
      }
      return fail(e instanceof AgentError ? e.message : 'Offview could not show this edit.');
    }
  }

  return {
    deps: { media, edits, mediaConsent: getMediaConsent },
    prepare,
    onPerson,
    media,
    // the recording was deleted: its edits, scan cache, share grant and version counter go with it. Rejects when the
    // store could not remove them; the worker keeps the delete owed (core/purges.js) and tries again.
    async forget(id) { media.forget(id); await purgeMedia(await mdb(), id); },
  };
}
