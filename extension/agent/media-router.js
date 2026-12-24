// Router handlers for the agent media commands: timeline, frame, sheet, render, job and the edit list.
// Wired into agent/router.js with the router's own ownership and redaction helpers, so a caller reaches exactly the
// recordings the other commands let it reach, plus recordings the person shared. No chrome.* here.
import { AgentError } from './protocol.js';
import { MEDIA_LIMITS, mediaNames, validJobId } from './media-protocol.js';
import { publicTimeline, sheetTimes } from '../core/media-timeline.js';
import { neutralFileBase } from '../core/format.js';
import { mapChange } from '../core/code-changes.js';
import { EDIT_SCHEMA, EDIT_EXAMPLE, EDIT_LIMITS, normalizeEdit, compileEdit, sidecar, sourceTime, outputTime, summarizeEdit, defaultEdit } from '../core/edit-list.js';
import { CHAT_HIDDEN, chatHidden, chatOf, hasTaskChat, conversationMatcher, hideConversationIn, hideConversationInRow, hideConversationInDirection } from '../core/conversation.js';
import { storyboard, directStory, applyDirection, directionOf, storyTrack, storyEnding, DIRECTION_SCHEMA, DIRECTION_EXAMPLE, DIRECTION_LIMITS } from '../core/story.js';
import { atSpeed, storyForPlan } from '../core/walkthrough-plan.js';
import { cardAnchors } from '../core/walkthrough-report.js';
import { hasAutomaticScreen } from './video.js';
import { plainConflict, videoChoices } from '../core/export-cut.js';
import { pageOnlyVideo, PAGE_ONLY_NOTE } from '../core/export-privacy.js';
import { closingSample, plainClips } from '../core/plain-video.js';
import { tabNotice, withTabNotice } from './recording-alert.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// each clip rounds up to a whole frame, so a full-length recording may come out a few seconds over the stated limit
const SLACK_MS = 15000;

function plainWalkthrough(tl, raw, fps = 15) {
  const pages = raw.lanes.filter(l => l.kind === 'page').map(l => ({ ...l, snapshots: l.pages?.map(p => p.readyMs) }));
  if (!pages.length || pages.some(l => !l.viewable) || tl.lanes.some(l => l.kind === 'screen')) {
    throw new AgentError('unavailable', 'Plain needs a protected browser recording with a captured page in every tab.');
  }
  const clips = raw.plainPlan ? raw.plainPlan.clips : plainClips(pages, tl.steps, tl.durationMs, fps, raw.gestures);
  const from = clips?.[0].from ?? Math.min(...pages.map(l => l.firstPageMs));
  if (clips) tl.scenes = clips.map((c, i) => ({ scene: i + 1, lane: c.lane, fromMs: c.from, toMs: c.to }));
  return { ok: true, edit: { offviewEdit: 1, segments: [{ from, to: tl.durationMs }] },
    clips, shots: [], why: [], dropped: [], warnings: pages.length > 1 ? ['Plain follows one tab at a time. Check the report for concurrent activity.'] : [] };
}

// h: { deps, resolveId, owns, agentSettings, redactorFor, coverOf, privateTest }
// deps.media: the runner (agent/media.js)      deps.mediaConsent() -> { allowFrames, allowEdit }
// deps.edits: { list(id), get(id, version), save(id, row), remove(id, version), shared(id) }
// person(api): called once with what Studio's Edits dialog may ask for the person (see PERSON below)
export function mediaHandlers({ deps, resolveId, owns, agentSettings, redactorFor, coverOf, privateTest, screenResult, taskTabCounts, readable, person = null }) {
  const L = () => deps.media?.limits || MEDIA_LIMITS;
  const runner = () => {
    if (!deps.media) throw new AgentError('unavailable', 'This Offview has no media support.');
    return deps.media;
  };
  const owner = (ctx) => ({ agent: ctx.agent || null, callerKey: ctx.callerKey || null });
  const localJobs = new Map();
  const localJob = (args, ctx) => {
    const job = localJobs.get(args.jobId);
    return job && owns(job.owner, ctx) ? job : null;
  };
  async function localResult(job, local, ctx) {
    if (job.status !== 'done') return job;
    const session = await resolveId(local.id, ctx);
    const markdown = await sopFor(session, { sop: local.sop })();
    const name = `${job.surface === 'text' ? 'offview-recording' : neutralFileBase(session.startedAt)}-16x9.${job.mime?.startsWith('video/webm') ? 'webm' : 'mp4'}`;
    return { ...job, delivery: 'download', video: { name, bytes: job.bytes, frames: job.frames, mime: job.mime, durationMs: job.videoMs },
      ...(markdown && markdown.length <= 200000 && { sop: { markdown } }) };
  }

  async function allowed(which) {
    const c = (await deps.mediaConsent?.()) || {};
    if (which === 'frames' && !c.allowFrames) throw new AgentError('forbidden', 'The person turned off "Agents can view frames".', 'Only the person can turn it back on, in Offview Settings > Agent control. timeline still works.');
    if (which === 'edit' && !c.allowEdit) throw new AgentError('forbidden', 'The person turned off "Agents can edit".', 'Only the person can turn it back on, in Offview Settings > Agent control.');
    if (which === 'export' && !(await agentSettings()).allowExport) throw new AgentError('forbidden', 'The person turned off "Agents can export".', 'Only the person can turn it back on, in Offview Settings > Agent control.');
  }

  // The caller's own recording (or one the person made by hand, by explicit id), else one the person shared.
  async function target(args, ctx) {
    try { return await resolveId(args.id, ctx); }
    catch (e) {
      if (!(e instanceof AgentError) || e.code !== 'not_found' || !args.id || args.id === 'latest') throw e;
      const s = await deps.getSession(args.id);
      if (s && await deps.edits.shared(s.id).catch(() => false)) return ctx.pageContent ? readable(s) : s;
      throw e;
    }
  }
  // Pictures, edits and renders: only a recording this caller made, or one the person shared. A recording the
  // person made by hand is readable by id like the other commands (timeline), but is not drawn or edited unshared.
  async function stopped(args, ctx) {
    const s = await target(args, ctx);
    if (!owns(s.startedBy, ctx) && !(await deps.edits.shared(s.id).catch(() => false))) {
      throw new AgentError('forbidden', 'This recording is not shared with agents.', 'The person can share it in Studio: Edits > Share with agents.');
    }
    if (!s.endedAt) throw new AgentError('conflict', 'This recording is still running.', 'Stop it first; timeline works while it runs.');
    return s;
  }

  // The person hid this recording's conversation text (core/conversation.js): what repeats a message's words in any
  // edit, whoever wrote it, is hidden when the edit is saved, compiled, described or rendered. The words come from
  // the stored messages (and their blurred form, as the caller was shown them); when they cannot be read, no edit
  // of the recording is shown or saved.
  async function hiderFor(s, R) {
    if (!chatHidden(s)) return null;
    const dump = await deps.loadSession(s.id).catch(() => null);
    if (!dump || !Array.isArray(dump.steps)) throw new AgentError('unavailable', 'Offview could not read this recording\'s conversation, which the person hid, so its edits are not shown.', 'Try again.');
    const said = chatOf(dump.steps).map((m) => m.text);
    return conversationMatcher([...said, ...(R ? said.map((t) => R.text(t)) : [])]);
  }
  const hiders = new WeakMap();
  const hidden = (edit, tl) => { const repeats = hiders.get(tl); return repeats ? hideConversationIn(edit, repeats) : edit; };
  // a version as it is saved: its edit, its name and the direction it keeps
  const saveRow = (tl, id, row) => { const repeats = hiders.get(tl); return deps.edits.save(id, repeats ? hideConversationInRow(row, repeats) : row); };
  // a version as it is read, whatever the store did: hidden words stay hidden here too
  const readRows = async (s, rows) => { if (!chatHidden(s)) return rows; const repeats = await hiderFor(s, null); return rows.map((r) => hideConversationInRow(r, repeats)); };

  // The timeline as the caller may read it, and the redactor used for it.
  async function timelineFor(s, ctx, pageOnly = false, plain = false, fps, covered = true) {
    const raw = await runner().timeline(s, ctx === PERSON && pageOnly ? PERSON : owner(ctx), ctx.signal, pageOnly, plain, fps, covered);
    const tabs = await deps.getTabs(s.id);
    const R = await redactorFor(s, tabs, false, raw.steps.map((x) => x.step), { names: true, covered });
    const settings = await deps.getSettings();
    const tl = publicTimeline(raw, { R, isPrivate: privateTest(settings, covered), text: deps.textOf });
    tl.gestures = raw.gestures;
    const last = raw.ending && tl.lanes.find(l => l.lane === raw.ending.lane && l.viewable);
    if (last) tl.ending = { ...raw.ending, t: last.toMs };
    if (settings?.chatInVideo === false) tl.chatInVideo = false;
    else if (!s.codeHidden && !chatHidden(s) && raw.conversation?.some(c => c.message.change)) {
      tl.changes = raw.conversation.map(c => c.message.change && mapChange(c.message.change, t => R.text(t)));
    }
    const repeats = await hiderFor(s, R);
    if (repeats) {
      // notes and marks that restate a message (a task note copying the request) become cards and captions inside
      // compileEdit (cards.notes, captions.notes) and the story's title: they read [hidden] at the source
      const h = (x) => (typeof x === 'string' && x && repeats(x) ? CHAT_HIDDEN : x);
      tl.notes = (tl.notes || []).map((n) => ({ ...n, ...(n.title != null ? { title: h(n.title) } : {}), ...(n.text != null ? { text: h(n.text) } : {}) }));
      tl.marks = (tl.marks || []).map((m) => ({ ...m, ...(m.label != null ? { label: h(m.label) } : {}), ...(m.text != null ? { text: h(m.text) } : {}) }));
      hiders.set(tl, repeats);
    }
    return { tl, R, raw, tabs };
  }

  async function editRow(s, version) {
    const row = await deps.edits.get(s.id, version);
    if (!row) throw new AgentError('not_found', 'No edit version ' + version + ' for this recording.', 'See edit.list.');
    return row;
  }
  const fits = (edit, tl, ending) => compileEdit(hidden(edit, tl), tl, { maxOutputMs: L().renderOutputMs + SLACK_MS, ending });
  const sameStory = (row, story, edit, tl) => !!storyEnding(row, tl) === !!storyEnding(story, tl) && JSON.stringify(row.edit) === JSON.stringify(edit);
  function compiled(row, tl, fps) {
    const c = fits(fps ? { ...row.edit, fps } : row.edit, tl, storyEnding(row, tl));
    if (!c.ok) throw new AgentError('bad_request', 'The edit does not fit this recording: ' + c.errors.slice(0, 5).join('; '), 'See edit.schema and timeline. Lane and scene numbers come from timeline.');
    return c;
  }
  const outputOf = ({ durationMs, frames, fps, clips, cards }) => ({ durationMs, frames, fps, clips, cards });
  const output = (c, tl, s, version) => outputOf(sidecar(c, tl, { recording: s.id, edit: version }));
  const rowView = (row) => ({ version: row.version, ...(row.label ? { label: row.label } : {}), by: row.by?.director ? 'director' : row.by?.agent || (row.by?.person ? 'person' : null), at: row.at, description: summarizeEdit(row.summary), ...(row.why ? { directed: true } : {}) });
  // The name a film opens on: the one the recording was given, redacted like every other text an agent's film shows.
  // A name Offview made itself (a site and a date) is no title.
  const filmName = (s, R) => (s?.autoName === false && typeof s.name === 'string' ? R.text(s.name) : '');
  const storyOptions = (args) => ({ waits: args.cut === 'full' ? 'keep' : 'auto', camera: args.zoom === false ? 'off' : 'auto' });
  const recordedTask = (tl, preferred) => hasTaskChat(tl.conversation) && (preferred || !tl.lanes.some(l => l.viewable));
  // The reasons of a cut as an agent reads them: one row per clip or card, in output order.
  const reasons = (story) => story.why.map((w, i) => ({ n: i + 1, ...(story.shots[i].beat ? { beat: story.shots[i].beat } : {}), ...(story.shots[i].message ? { message: story.shots[i].message } : {}), ...w }));
  // cut: { raw (the timeline with tab ids), tl, clips } makes the guide follow a walkthrough: it keeps the tabs the
  // video shows, their steps inside a clip (or in the page load that led into one) and the notes, in time order.
  const sopFor = (s, args, cut = null) => async () => {
    if (args.sop === false) return null;
    try {
      const dump = await deps.loadSession(s.id);
      const walkthrough = cut?.walkthrough;
      if (cut && !walkthrough) {
        const laneOf = new Map(cut.raw.lanes.map((l) => [l.tabId, l.lane]));
        const spans = cut.clips.map((c) => ({ lane: c.lane, from: c.from, to: c.to }));
        for (const load of cut.tl.loads || []) if (spans.some((c) => c.lane === load.lane && c.from >= load.fromMs && c.from <= load.toMs + 2000)) spans.push({ lane: load.lane, from: load.fromMs, to: load.toMs });
        const shown = (x) => {
          const lane = laneOf.get(x.tabId), t = x.ts - cut.raw.start;
          return ['note', 'marker', 'chat'].includes(x.kind) ? !lane || spans.some((c) => c.lane === lane) : spans.some((c) => c.lane === lane && t >= c.from && t < c.to);
        };
        dump.steps = (dump.steps || []).filter(shown);
        // a tab with no clip is not in the guide at all: not its steps, and not the page it opened
        const inCut = (x) => spans.some((c) => c.lane === laneOf.get(x.tabId));
        for (const k of ['tabs', 'chunks']) if (Array.isArray(dump[k])) dump[k] = dump[k].filter(inCut);
      }
      const R = await redactorFor(s, dump.tabs, false, dump.steps, { names: !!walkthrough, covered: args.covered !== false });
      const guide = await deps.buildSop(dump, { blur: true, covered: args.covered !== false, opts: R.opts || {}, isPrivate: privateTest(await deps.getSettings(), args.covered !== false), walkthrough });
      const text = withTabNotice(guide, cut?.tabCounts);
      return text && pageOnlyVideo(s) ? `${text.trimEnd()}\n\n> ${PAGE_ONLY_NOTE}\n` : text || null;
    } catch { return null; }
  };
  function redactDirection(direction, R) {
    const d = JSON.parse(JSON.stringify(direction));
    const t = (x) => (typeof x === 'string' && x.trim() ? R.text(x) : x);
    if (typeof d.title === 'string') d.title = t(d.title);
    else if (d.title && typeof d.title === 'object') { d.title.text = t(d.title.text); if (d.title.subtitle) d.title.subtitle = t(d.title.subtitle); }
    if (d.closing && typeof d.closing === 'object') { d.closing.title = t(d.closing.title); if (d.closing.text) d.closing.text = t(d.closing.text); }
    for (const x of Array.isArray(d.sequence) ? d.sequence : []) {
      if (x?.card && typeof x.card === 'object') { x.card.title = t(x.card.title); if (x.card.text) x.card.text = t(x.card.text); }
      if (x?.caption) x.caption = t(x.caption);
    }
    return d;
  }

  // Titles, card and caption text an agent writes pass the same redaction as notes.
  function redactEdit(edit, R) {
    const e = JSON.parse(JSON.stringify(edit));
    const t = (x) => (typeof x === 'string' && x ? R.text(x) : x);
    if (e.title) { e.title.text = t(e.title.text); if (e.title.subtitle) e.title.subtitle = t(e.title.subtitle); }
    for (const seg of e.segments || []) if (seg.card) { seg.card.title = t(seg.card.title); if (seg.card.text) seg.card.text = t(seg.card.text); }
    for (const c of e.captions?.items || []) c.text = t(c.text);
    return e;
  }

  // Every picture an agent is shown is noted in the local diagnostics log: who asked and how many, never what.
  const viewed = (kind, ctx, pictures, omitted) => { try { deps.log?.('agent.media.viewed', { kind, pictures, omitted, agent: ctx.agent || null, via: ctx.via }); } catch { /* logging never fails a call */ } };

  async function withFiles(s, ctx, images, name) {
    const out = [];
    for (const image of images) {
      const { data, ...meta } = image;
      const file = await runner().saveImage(s.id, name(image), image);
      out.push({ ...meta, ...(file || {}), ...(file && ctx.via === 'native' ? {} : { data }) });
    }
    return out;
  }

  // ---------- the person, in Studio's Edits dialog ----------
  // The person's own recording, read with the same redaction agents get: what is saved here is an ordinary edit
  // version, which agents the recording is shared with can read. No agent switch applies to the person.
  const PERSON = Object.freeze({ agent: null, callerKey: ':person', person: true });
  // The story a saved version came from: its direction applied again, when that still gives the same edit (then the
  // cut can be changed from there); else its saved reasons on today's beats, to read only.
  function storyOf(row, tl) {
    if (row.edit?.cards?.task) return null;
    if (row.direction) {
      const story = applyDirection(row.direction, tl, { by: row.by?.person ? 'person' : 'agent' });
      const { fps, ...edit } = row.edit;
      if (story.ok && JSON.stringify(story.edit) === JSON.stringify(edit)) return { story, changeable: true };
    }
    if (!Array.isArray(row.why)) return null;
    return { story: { why: row.why, shots: row.why.map((w) => (w.beat ? { beat: w.beat } : {})), beats: storyboard(tl).story.beats, dropped: row.dropped || [] }, changeable: false };
  }
  const personView = (c, tl, s, version, from) => {
    const side = sidecar(c, tl, { recording: s.id, edit: version });
    return { ok: true, description: summarizeEdit(c.summary, { recordingMs: tl.durationMs }), warnings: c.warnings, durationMs: c.durationMs, clips: side.clips, cards: side.cards, captions: side.captions || [],
      ...(from ? { track: storyTrack(from.story, tl, c), changeable: from.changeable } : {}) };
  };
  const cutEnding = (row, ending) => ending && row.by?.person && !row.direction && !row.why &&
    row.edit.segments?.at(-1)?.to === (row.timelineMs ?? ending.t) ? ending : null;
  const savingCuts = new Map();
  function saveTimelineCut(tl, id, cut, summary, ending) {
    const json = JSON.stringify(cut.edit), key = id + ':' + cut.timelineMs + ':' + json;
    if (savingCuts.has(key)) return savingCuts.get(key);
    const save = async () => {
      const rows = await deps.edits.list(id);
      return rows.find(r => r.by?.person && !r.direction && JSON.stringify(r.edit) === json && cutEnding(r, ending) === cutEnding(cut, ending))
        || saveRow(tl, id, { ...cut, label: 'Timeline cut', at: Date.now(), summary });
    };
    const pending = save().finally(() => savingCuts.delete(key));
    savingCuts.set(key, pending);
    return pending;
  }
  const only = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));
  const list = (v, max = Infinity) => Array.isArray(v) && v.length <= max && Object.keys(v).length === v.length;
  const cutError = (message) => ({ ok: false, errors: [message] });
  const personJob = (jobId) => {
    const job = validJobId(jobId) ? runner().job(jobId) : null;
    if (!job || job.owner !== PERSON) throw new AgentError('not_found', 'This export is no longer known.');
    return job;
  };
  person?.({
    async ownerRender(s, batch) {
      const owner = { agent: null, callerKey: ':local-export' };
      const { tl } = await timelineFor(s, owner, true);
      const size = L().renderOutputMs;
      const parts = Math.max(1, Math.ceil(tl.durationMs / size));
      for (let i = 0; i < parts; i++) {
        if (batch.cancelled) throw new AgentError('cancelled', 'Personal export ended.');
        const range = { from: i * size, to: Math.min(tl.durationMs, (i + 1) * size) };
        const c = compiled({ edit: { ...defaultEdit(), segments: [range] } }, tl);
        const job = await runner().render({
          session: s, compiled: c, owner, since: batch.since, ownerRender: true,
          sidecar: extra => ({ ...sidecar(c, tl, { recording: s.id }), ...extra }),
          sop: async () => null,
        });
        batch.job = job;
        if (batch.cancelled) runner().cancel(job);
        await job.finished;
        batch.results.push({ ...runner().view(job), ...(parts > 1 && { part: i + 1, parts, range }) });
        batch.job = null;
        if (job.status !== 'done') break;
      }
    },
    async timelineEdit(s, cut) {
      if (!s?.endedAt || s.discardedAt) return cutError('Choose a saved recording first.');
      if (!only(cut, ['segments', 'hidden', 'zoom'])) return cutError('Unexpected timeline edit fields.');
      const { segments, hidden: ids, zoom = [] } = cut;
      if (!list(segments, EDIT_LIMITS.maxSegments) || !segments.length || !segments.every((x) => only(x, ['from', 'to']))) {
        return cutError(`Keep between 1 and ${EDIT_LIMITS.maxSegments} time ranges, each with just from and to.`);
      }
      if (!list(zoom, EDIT_LIMITS.maxZooms) || !zoom.every((x) => only(x, ['from', 'to', 'rect']) && list(x.rect, 4))) {
        return cutError(`Use up to ${EDIT_LIMITS.maxZooms} zooms, each with just from, to and rect.`);
      }
      if (!list(ids) || !ids.every(Number.isSafeInteger)) return cutError('Hidden tabs must be a list of tab IDs.');
      try {
        const { tl, raw } = await timelineFor(s, PERSON);
        const excluded = new Set(ids);
        const drop = raw.lanes.filter((l) => excluded.has(l.tabId)).map((l) => l.lane);
        if (drop.length !== excluded.size) return cutError('A hidden tab is missing from this recording.');
        const { edit, errors } = normalizeEdit({ offviewEdit: 1, segments, zoom, ...(drop.length ? { lanes: { drop } } : {}) });
        if (!edit) return { ok: false, errors: errors.slice(0, 5) };
        if (edit.segments.some((x, i) => i && x.from < edit.segments[i - 1].to)) return cutError('Keep time ranges in order without overlap.');
        if (edit.segments.some((x) => x.to > tl.durationMs) || edit.zoom?.some((x) => x.to > tl.durationMs)) return cutError('Time ranges and zooms must fit inside this recording.');
        const record = { edit, by: { person: true }, ...(raw.ending && { timelineMs: tl.durationMs }) };
        const c = fits(edit, tl, cutEnding(record, raw.ending));
        if (!c.ok) return { ok: false, errors: c.errors.slice(0, 5) };
        const row = await saveTimelineCut(tl, s.id, record, c.summary, raw.ending);
        if (!row) return cutError('This recording already has ' + L().editVersions + ' edits. Remove one first.');
        return { ok: true, version: row.version, durationMs: c.durationMs };
      } catch {
        return cutError('Could not save this timeline cut. Try again.');
      }
    },
    // what a saved version outputs; sheet: with preview pictures
    async describe(s, version, { sheet = false } = {}) {
      const row = await deps.edits.get(s.id, version);
      if (!row) throw new AgentError('not_found', 'This edit is no longer saved.');
      const { tl, raw } = await timelineFor(s, PERSON);
      const c = fits(row.edit, tl, storyEnding(row, tl) || cutEnding(row, raw.ending));
      if (!c.ok) return { ok: false, errors: c.errors.slice(0, 10), durationMs: tl.durationMs };
      const out = personView(c, tl, s, row.version, storyOf(row, tl));
      if (!sheet) return out;
      const picked = sheetTimes(tl, { tiles: 12, clips: c.items.filter((i) => i.kind === 'clip') });
      const r = await runner().stills('sheet', s, { tiles: picked.tiles, zoom: c.zoom, blur: c.blur }, PERSON);
      return { ...out, sheet: r.sheet, tiles: r.tiles };
    },
    // Offview's cut for the person (no direction), or the person's change to a version (base, with its whole
    // direction as changed). save: false only says what the cut would be.
    async direct(s, { base = null, direction = null, save = false } = {}) {
      const { tl, R } = await timelineFor(s, PERSON);
      const from = base != null ? await deps.edits.get(s.id, base) : null;
      if (base != null && !from) throw new AgentError('not_found', 'This edit is no longer saved.');
      const d = direction != null ? redactDirection(direction, R) : null;
      const story = d ? applyDirection(d, tl, { by: 'person' }) : directStory(tl, { name: filmName(s, R) });
      if (!story.ok) return { ok: false, errors: story.errors.slice(0, 5) };
      const edit = hidden(from?.edit.fps ? { ...story.edit, fps: from.edit.fps } : story.edit, tl);
      const c = fits(edit, tl, storyEnding(story, tl));
      if (!c.ok) return { ok: false, errors: c.errors.slice(0, 5) };
      const kept = directionOf(story, d);
      const out = { ...personView(c, tl, s, null, { story, changeable: true }), warnings: [...new Set([...story.warnings, ...c.warnings])], direction: hiders.has(tl) ? hideConversationInDirection(kept, hiders.get(tl)) : kept };
      if (!save) return out;
      // the same cut saved again by the person is the version there already is
      const same = (await deps.edits.list(s.id)).find((r) => r.by?.person && r.direction && sameStory(r, story, edit, tl));
      const row = same || await saveRow(tl, s.id, { edit, label: d ? R.text('Your cut of ' + (from?.label || 'the recording')).slice(0, 120) : 'Walkthrough',
        by: { person: true, ...(d ? {} : { director: true }) }, at: Date.now(), summary: c.summary, why: reasons(story), dropped: story.dropped, direction: kept });
      if (!row) return { ok: false, errors: ['This recording already has ' + L().editVersions + ' edits. Remove one first.'] };
      return { ...out, version: row.version };
    },
    // The walkthrough as Studio's own export plays it: Offview's cut, the one an agent's stop --export
    // walkthrough gets, compiled at the export's frame rate and speed. hidden: tab ids the person left out. keep: tab
    // ids the person ticked by hand; one the director left out that can be shown (a second copy, a read tab past the
    // 15 s of read tabs) is put back with its one 3 s shot. A tab with no page to show (blank, failed) stays out.
    // -> { ok, story (core/walkthrough-plan.js storyForPlan), description } or { ok: false, errors, partial? }.
    // A recording too long for one cut (the director's `partial`) has no single walkthrough here: Studio keeps its own.
    // agentFilm: the cut media.direct makes for the agent that made this recording, without blur (agent/jobs.mjs): the
    // same timeline and the same choices, so that Studio's film has the same clips.
    async walkthrough(s, { fps = 15, speed = 1, hidden = [], keep = [], recorded = false, agentFilm = false } = {}) {
      const { tl: all, raw, R } = agentFilm ? await timelineFor(s, { callerKey: ':person' }, pageOnlyVideo(s), false, undefined, false) : await timelineFor(s, PERSON, true);
      const ticked = raw.lanes.filter((l) => keep.includes(l.tabId) && !hidden.includes(l.tabId)).map((l) => l.lane);
      const tl = ticked.length ? { ...all, keep: ticked } : all; // when not every tab fits, these come first
      if (hiders.has(all)) hiders.set(tl, hiders.get(all)); // the same words stay hidden
      const failed = ({ errors }) => {
        const pages = tl.lanes.some(l => l.viewable && !hidden.includes(raw.lanes[l.lane - 1]?.tabId));
        const simple = errors.some(e => /the limit is/.test(e)) ? 'long' : pages ? 'plan' : 'pages';
        return { ok: false, simple, errors: errors.slice(0, 5) };
      };
      if (recordedTask(tl, recorded || agentFilm || !!tl.changes)) {
        const lanes = raw.lanes.map(l => ({ lane: l.lane, tabId: l.tabId, site: tl.lanes[l.lane - 1]?.site }));
        const visible = tl.lanes.filter(l => !hidden.includes(lanes[l.lane - 1]?.tabId));
        const c = fits({ offviewEdit: 1, cards: { task: true }, fps }, { ...tl, lanes: visible });
        if (!c.ok) return failed(c);
        return { ok: true, description: 'As recorded', durationMs: c.durationMs, frames: c.frames,
          story: storyForPlan(c, { lanes, start: raw.start, fps: c.fps }) };
      }
      let story = directStory(tl, { speed, name: filmName(s, R) });
      if (story.ok && !story.partial && (hidden.length || keep.length)) {
        // also one that this cut has no room for: the next cut could have it
        const gone = new Set(story.dropped.map((x) => x.lane));
        const drop = raw.lanes.filter((l) => hidden.includes(l.tabId) && tl.lanes.some((x) => x.lane === l.lane) && !gone.has(l.lane)).map((l) => l.lane);
        const back = new Set(story.dropped.filter((x) => x.restorable).map((x) => x.lane));
        const restore = raw.lanes.filter((l) => keep.includes(l.tabId) && !hidden.includes(l.tabId) && back.has(l.lane)).map((l) => l.lane);
        if (drop.length || restore.length) story = applyDirection({ offviewDirection: 1, ...(drop.length ? { drop } : {}), ...(restore.length ? { restore } : {}) }, tl, { by: 'person', speed });
      }
      if (!story.ok) return failed(story);
      if (story.partial) return { ok: false, partial: true, errors: ['This recording is longer than one walkthrough cut holds.'] };
      const c = fits(atSpeed({ ...story.edit, fps: fps === 30 ? 30 : 15 }, speed), tl, storyEnding(story, tl));
      if (!c.ok) return failed(c);
      const at = new Map(story.messages.map((m) => [m.id, m.t]));
      const sources = c.items.map((it) => {
        if (it.kind !== 'card') return null;
        if (it.role === 'title') return story.titleNote != null ? { note: story.titleNote, as: 'title' } : story.titleMessage != null ? { message: at.get(story.titleMessage), as: 'subtitle' } : null;
        const shot = story.shots[it.seg];
        // as: which of the card's lines are the note's own words (a result card's title is Offview's word)
        return shot?.message ? { message: at.get(shot.message) } : shot?.note != null ? { note: shot.note, as: story.why[it.seg]?.code === 'closing' ? 'text' : 'both' } : null;
      });
      const site = new Map(tl.lanes.map((l) => [l.lane, l.site]));
      return { ok: true, description: summarizeEdit(c.summary), durationMs: c.durationMs, frames: c.frames,
        story: storyForPlan(c, { lanes: raw.lanes.map((l) => ({ lane: l.lane, tabId: l.tabId, site: site.get(l.lane) })), start: raw.start, fps: c.fps, speed, sources }) };
    },
    // the video of a saved version, downloaded by the browser
    async export(s, version) {
      const row = await deps.edits.get(s.id, version);
      if (!row) throw new AgentError('not_found', 'This edit is no longer saved.');
      const { tl, raw } = await timelineFor(s, PERSON);
      const c = fits(row.edit, tl, storyEnding(row, tl) || cutEnding(row, raw.ending));
      if (!c.ok) return { ok: false, errors: c.errors.slice(0, 10) };
      const job = await runner().render({
        session: s, edit: row.version, compiled: c, owner: PERSON, download: mediaNames.download(s.id, row.version), browser: true,
        sidecar: (extra) => ({ ...sidecar(c, tl, { recording: s.id, edit: row.version }), ...extra }), sop: async () => null,
      });
      return { ok: true, ...runner().view(job) };
    },
    job: (jobId) => ({ ok: true, ...runner().view(personJob(jobId)) }),
    async cancel(jobId) {
      const job = personJob(jobId);
      if (!job.endedAt) { runner().cancel(job); await Promise.race([job.finished, sleep(2000)]); }
      return { ok: true, ...runner().view(job) };
    },
  });

  return {
    async 'media.timeline'(args, ctx) {
      const s = await target(args, ctx);
      const { tl } = await timelineFor(s, ctx);
      const edits = (await deps.edits.list(s.id)).map(rowView);
      const offset = args.offset || 0, limit = args.limit || L().timelineSteps;
      const out = { id: s.id, recording: !s.endedAt, redacted: true, durationMs: tl.durationMs, scanned: tl.scanned,
        lanes: tl.lanes, scenes: tl.scenes, notes: tl.notes, marks: tl.marks, gaps: tl.gaps, ...(tl.changing ? { changing: tl.changing } : {}), ...(tl.conversation ? { conversation: tl.conversation } : {}), edits,
        ...(s.health ? { health: { state: String(s.health.state || '').slice(0, 20), problems: (s.health.problems || []).slice(0, 20).map((p) => String(typeof p === 'string' ? p : p?.code || 'problem').slice(0, 40)) } } : {}) };
      if (args.steps !== false) {
        out.steps = tl.steps.slice(offset, offset + limit);
        out.stepsTotal = tl.steps.length;
        out.stepsTruncated = offset + limit < tl.steps.length;
      }
      if (args.edit != null) {
        const row = await editRow(s, args.edit);
        out.output = { version: row.version, ...output(compiled(row, tl), tl, s, row.version) };
      }
      return out;
    },

    async 'media.frame'(args, ctx) {
      await allowed('frames');
      const s = await stopped(args, ctx);
      const { tl } = await timelineFor(s, ctx);
      const bad = args.t.find((t) => t > tl.durationMs);
      if (bad != null) throw new AgentError('bad_request', 'Time ' + bad + ' is after the end of the recording (' + tl.durationMs + ' ms).');
      if (args.lane != null && !tl.lanes[args.lane - 1]) throw new AgentError('bad_request', 'No lane ' + args.lane + ' in this recording.', 'Lane numbers are in timeline.');
      const c = args.edit != null ? compiled(await editRow(s, args.edit), tl) : null;
      const width = args.width ? Math.round(args.width / 2) * 2 : L().frameWidth;
      const r = await runner().stills('frames', s, { t: args.t, ...(args.lane != null ? { lane: args.lane } : {}), width, zoom: c?.zoom || [], blur: c?.blur || [] }, owner(ctx), ctx.signal);
      viewed('frame', ctx, r.frames.length, r.frames.filter((f) => f.coverage === 'omitted').length);
      return { id: s.id, redacted: true, ...(r.renderer ? { renderer: r.renderer } : {}), frames: await withFiles(s, ctx, r.frames, (f) => mediaNames.frame(f.t, f.lane, f.width, args.edit)) };
    },

    async 'media.sheet'(args, ctx) {
      await allowed('frames');
      const s = await stopped(args, ctx);
      const { tl } = await timelineFor(s, ctx);
      const c = args.edit != null ? compiled(await editRow(s, args.edit), tl) : null;
      let picked;
      try { picked = sheetTimes(tl, { from: args.from, to: args.to, lane: args.lane, scene: args.scene, tiles: args.tiles || L().sheetDefaultTiles, clips: c ? c.items.filter((i) => i.kind === 'clip') : null }); }
      catch (e) { throw new AgentError('bad_request', e.message, 'Scene and lane numbers are in timeline.'); }
      const r = await runner().stills('sheet', s, { tiles: picked.tiles, cols: args.cols, zoom: c?.zoom || [], blur: c?.blur || [] }, owner(ctx), ctx.signal);
      viewed('sheet', ctx, r.tiles.length, r.tiles.filter((t) => t.coverage === 'omitted').length);
      const [sheet] = await withFiles(s, ctx, [r.sheet], () => mediaNames.sheet(picked.from, picked.to, picked.tiles.length, args.lane, args.edit));
      return { id: s.id, redacted: true, ...(r.renderer ? { renderer: r.renderer } : {}), fromMs: picked.from, toMs: picked.to, sheet, tiles: r.tiles };
    },

    async 'media.render'(args, ctx) {
      const since = deps.media?.stops?.();
      await allowed('export');
      const s = await stopped(args, ctx);
      if (!runner().bridgeConnected()) throw new AgentError('unavailable', 'Rendering to a file needs the Offview command-line bridge.', 'Install it once with "node agent/offview.mjs install" and reload Offview. Without it, use video.export, which asks the browser to download the file.');
      const { tl } = await timelineFor(s, ctx);
      const row = args.edit != null ? await editRow(s, args.edit) : null;
      const c = compiled(row || { edit: defaultEdit() }, tl, args.fps);
      const job = await runner().render({
        session: s, edit: row?.version || null, compiled: c, owner: owner(ctx), since,
        sidecar: (extra) => ({ ...sidecar(c, tl, { recording: s.id, edit: row?.version || null }), ...extra }),
        sop: sopFor(s, args),
      });
      await Promise.race([job.finished, sleep(L().renderWaitMs)]);
      return runner().view(job);
    },

    async 'media.storyboard'(args, ctx) {
      if (args.sheets && !ctx.editJob) await allowed('frames');
      const s = ctx.editJob?.session ?? (args.sheets ? await stopped(args, ctx) : await target(args, ctx));
      const { tl } = await timelineFor(s, ctx);
      const { board, story } = storyboard(tl, { ...storyOptions(args), from: args.from, to: args.to });
      const out = { ...(ctx.editJob ? {} : { id: s.id }), recording: !s.endedAt, redacted: true, ...board };
      if (!args.sheets) return out;
      // one tile per beat of the proposed cut, at its most telling moment: just after its last step
      const shown = new Set(board.beats.map((b) => b.id));
      const tiles = story.shots.filter((x) => x.beat && shown.has(x.beat)).map((x) => story.beats.find((b) => b.id === x.beat))
        .map((b) => ({ t: Math.min(b.to - 1, b.steps.length ? b.steps.at(-1).t + 400 : b.from + 1000), lane: b.lane, beat: b.id }));
      const per = L().sheetTiles, pages = [];
      for (let i = 0; i < tiles.length && pages.length < args.sheets; i += per) pages.push(tiles.slice(i, i + per));
      out.sheets = [];
      for (const page of pages) {
        const r = await runner().stills('sheet', s, { tiles: page.map(({ t, lane }) => ({ t, lane })), of: pages.length, zoom: [], blur: [] }, owner(ctx), ctx.signal);
        viewed('sheet', ctx, r.tiles.length, r.tiles.filter((t) => t.coverage === 'omitted').length);
        const [sheet] = ctx.editJob ? [r.sheet] : await withFiles(s, ctx, [r.sheet], () => mediaNames.sheet(page[0].t, page.at(-1).t + 1, page.length, null, null).replace('sheets/s-', 'sheets/story-'));
        out.sheets.push({ ...sheet, tiles: r.tiles.map((t, k) => ({ ...t, beat: page[k].beat })) });
      }
      if (pages.length * per < tiles.length) out.sheetsTruncated = true;
      return out;
    },

    async 'media.direct'(args, ctx) {
      const plain = args.presentation === 'plain';
      if (plainConflict(args)) throw new AgentError('bad_request', 'Plain renders the original at full length without zoom or edits. Remove conflicting options or choose Guided.');
      const since = deps.media?.stops?.();
      const directed = args.direction != null, render = args.render !== false && !args.dryRun;
      if (directed && !args.dryRun && !ctx.editJob) await allowed('edit');
      if (render) await allowed('export');
      const s = ctx.editJob?.session ?? await stopped(args, ctx);
      const ownVideo = !directed && render && !ctx.editJob && owns(s.startedBy, ctx);
      if (plain && !owns(s.startedBy, ctx)) throw new AgentError('forbidden', 'Plain needs a recording you made.', 'The person can export this one in Studio. For you, --as guide, --as html and --as tabs work.');
      const { windowCapture } = ownVideo ? await screenResult(s) : {};
      const coverage = windowCapture ? { windowCapture } : {};
      const warnings = windowCapture && windowCapture.coverage !== 'recorded' ? [`${windowCapture.message} ${windowCapture.action}`] : [];
      const pageOnly = (plain || ownVideo) && pageOnlyVideo(s);
      if (!plain && ownVideo && ['native', 'page'].includes(ctx.via) && await (deps.hasAutomaticScreen || hasAutomaticScreen)(s.id).catch(() => false)) {
        const job = await deps.exportVideo(s.id, ctx.signal, { choices: videoChoices(args) });
        const local = { id: s.id, owner: { ...owner(ctx), keyed: !!ctx.callerKey }, sop: args.sop };
        if (job.jobId) {
          if (localJobs.size >= 16) localJobs.delete(localJobs.keys().next().value);
          localJobs.set(job.jobId, local);
        }
        return { ...await localResult(job, local, ctx), ...coverage, saved: false, warnings: [...warnings, ...(pageOnly ? [PAGE_ONLY_NOTE] : []), 'Find the shared recording in the browser’s Downloads. No edit or bridge files were created.'] };
      }
      const covered = await coverOf(s, args);
      const { tl, R, raw, tabs } = await timelineFor(s, ctx, pageOnly, plain, plain ? args.fps : undefined, covered);
      const tabCounts = ownVideo ? await taskTabCounts(s, tabs) : null;
      const notice = tabNotice(tabCounts);
      if (notice) {
        coverage.tabCounts = tabCounts;
        if (tabCounts.capturedTabs != null) coverage.partial = true;
        warnings.push(notice);
      }
      const recorded = !plain && !directed && recordedTask(tl, args.cut == null || args.cut === 'walkthrough' && !!tl.changes);
      const story = plain ? plainWalkthrough(tl, raw, args.fps) : recorded ? { ok: true, edit: { offviewEdit: 1, cards: { task: true }, ...(args.zoom === true ? { camera: 'auto' } : {}) },
        shots: [], why: [], warnings: [], dropped: [] }
        : directed ? applyDirection(redactDirection(args.direction, R), tl, { ...storyOptions(args), by: 'agent' }) : directStory(tl, { ...storyOptions(args), name: filmName(s, R) });
      if (!story.ok) {
        throw new AgentError('bad_request', (directed ? 'The direction does not fit this recording: ' : 'Offview could not cut this recording: ') + story.errors.slice(0, 5).join('; '),
          directed ? 'Beat ids, lanes and what can be restored are in storyboard; the format is in direction.schema.' : 'timeline shows which lanes can be drawn.');
      }
      const c = compiled(story, tl, args.fps);
      const why = reasons(story);
      const edit = hidden(args.fps === 30 ? { ...story.edit, fps: 30 } : story.edit, tl);
      const directedRow = () => ({ edit, label: args.label ? R.text(args.label.trim() || args.label) : recorded ? 'As recorded' : 'Walkthrough',
        by: { agent: ctx.agent || null, via: ctx.via, ...(ctx.editJob ? {} : { key: ctx.callerKey || null }), ...(directed ? {} : { director: true }) }, at: Date.now(), summary: c.summary, why, dropped: story.dropped,
        ...(recorded ? { chatRev: s.chatRev } : { direction: directionOf(story, directed ? redactDirection(args.direction, R) : null, storyOptions(args)) }) });
      if (ctx.editJob) {
        if (args.dryRun) return { saved: false, why, warnings: story.warnings };
        const row = await ctx.editJob.save(() => saveRow(tl, s.id, { ...directedRow(), draft: true }));
        if (!row) throw new AgentError('conflict', 'No room for another edit. Ask the person to remove a version in Studio and copy a new prompt.');
        return { saved: true, draft: true, version: row.version, why };
      }
      if (plain && story.clips) c.items.forEach((clip, i) => {
        const scheduled = story.clips[i], page = raw.lanes[clip.lane - 1];
        clip.samples = scheduled?.samples;
        if (scheduled?.lane !== clip.lane || scheduled.from !== clip.from || scheduled.to !== clip.to || clip.frames !== scheduled.frames || clip.outFrame !== scheduled.outFrame ||
            clip.from < page.firstPageMs || sourceTime(clip, clip.frames - 1, c.fps) >= page.openToMs + (page.openToMs === tl.durationMs)) {
          throw new AgentError('unavailable', 'Plain cannot show the work on a single uninterrupted page clock. Review the recording in Studio.');
        }
      });
      if (plain && !story.clips && c.items.length === 1) closingSample(c.items[0], raw.lanes[c.items[0].lane - 1], tl.durationMs, c.fps);
      const map = sidecar(c, tl, { recording: s.id });
      if (plain) {
        if (raw.plainPlan?.partial) {
          coverage.partial = true;
          warnings.push('Partial video: a loading interval has no verified picture. See the video map for the missing footage.');
        }
        if (raw.plainPlan?.unfinished.length) {
          map.unfinishedReloads = raw.plainPlan.unfinished;
          warnings.push('Some tabs reloaded without a new saved page before Stop. Those reloads are not shown. See the video map.');
        }
        const missing = tl.lanes.filter(l => l.kind === 'page' && !map.clips.some(x => x.lane === l.lane));
        if (missing.length) throw new AgentError('unavailable', 'Plain cannot show every recorded tab on one clock. Choose Guided or edit the tabs in Studio.');
        const point = t => ({ t, outMs: outputTime(c, t) });
        Object.assign(map, { presentation: 'plain', recordingMs: tl.durationMs,
          notes: tl.notes.map(({ t, lane }) => ({ ...point(t), lane })),
          messages: raw.conversation.map(({ message: m }) => ({ ...point(m.ts - raw.start), role: m.role, kind: m.intent })) });
      }
      const result = { id: s.id, blurred: covered, ...coverage, description: summarizeEdit(c.summary), summary: c.summary, warnings: [...new Set([...warnings, ...story.warnings, ...c.warnings])], why, dropped: story.dropped, ...(story.partial ? { partial: story.partial } : {}), output: outputOf(map) };
      if (args.dryRun) return { ...result, saved: false };
      // the same cut asked for again is the version already saved, not one more
      if (plain || pageOnly) {
        result.saved = false;
        if (pageOnly) result.warnings.push(PAGE_ONLY_NOTE);
      } else {
        const same = (await deps.edits.list(s.id)).find((r) => r.why && (!recorded || r.chatRev === s.chatRev) &&
          sameStory(r, story, edit, tl) && owns({ agent: r.by?.agent, callerKey: r.by?.key || undefined }, ctx));
        const row = same || await saveRow(tl, s.id, directedRow());
        if (!row) throw new AgentError('conflict', 'This recording already has ' + L().editVersions + ' edit versions.', 'Delete a version you saved (edit.delete), or ask the person to remove some in Studio.');
        Object.assign(result, { saved: true, version: row.version, ...(row.label ? { label: row.label } : {}) });
      }
      if (!render) return result;
      const version = result.version ?? null;
      const report = ownVideo && args.sop !== false;
      // No bridge is not a refusal: the browser downloads the video (media.js render, spec.download).
      const job = await runner().render({
        session: s, edit: version, compiled: c, covered, owner: owner(ctx), since, download: mediaNames.download(s.id, version), pageOnly, plain,
        finishWide: !directed && args.zoom == null && c.camera === 'auto',
        walkthrough: { clips: map.clips, warnings: result.warnings, report, partial: result.partial, tabCounts: coverage.tabCounts, anchors: report && cardAnchors(c, story) },
        sidecar: (extra) => ({ ...map, edit: version, director: { why, dropped: story.dropped }, ...extra }),
        sop: sopFor(s, { ...args, covered }, report ? { tabCounts: coverage.tabCounts, walkthrough: {
          start: raw.start, durationMs: tl.durationMs, laneOf: new Map(raw.lanes.map(l => [l.tabId, l.lane])),
          lanes: tl.lanes, map, repeats: hiders.get(tl), chatInVideo: tl.chatInVideo,
        } } : { raw, tl, clips: c.items.filter((i) => i.kind === 'clip') }),
      });
      if (ctx.fromStop && ctx.via === 'native' && ctx.callerKey && job.jobId) job.fromStop = true;
      else await Promise.race([job.finished, sleep(L().renderWaitMs)]);
      return { ...result, ...runner().view(job) };
    },

    async 'direction.schema'() {
      return { schema: DIRECTION_SCHEMA, example: DIRECTION_EXAMPLE, limits: DIRECTION_LIMITS,
        notes: ['Beat ids (b1, b2, …), message ids (m1, …) and lane numbers come from storyboard.',
          'Without "sequence" the director\'s cut is the start and drop, restore and range change it; with "sequence" you give the whole order.',
          'A lane\'s beats stay in their own order, a beat appears once, and a lane the director left out appears only after restore.',
          'direct saves the cut as an edit version and renders it; dryRun shows the clips and reasons first.'] };
    },

    async 'media.job'(args, ctx) {
      const local = localJob(args, ctx);
      if (local) return localResult(await deps.videoStatus(local.id, args.jobId), local, ctx);
      const job = validJobId(args.jobId) ? runner().job(args.jobId) : null;
      if (!job || !owns({ agent: job.owner.agent, callerKey: job.owner.callerKey || undefined }, ctx)) throw new AgentError('not_found', 'No such job for this caller.', 'Jobs are kept for 30 minutes after they end.');
      return runner().view(job);
    },

    async 'media.cancel'(args, ctx) {
      const local = localJob(args, ctx);
      if (local) {
        const status = await deps.videoStatus(local.id, args.jobId);
        if (status.status === 'done') return localResult(status, local, ctx);
        deps.cancelVideoJob(args.jobId);
        return { id: local.id, jobId: args.jobId, status: 'cancelled' };
      }
      const job = validJobId(args.jobId) ? runner().job(args.jobId) : null;
      if (!job || !owns({ agent: job.owner.agent, callerKey: job.owner.callerKey || undefined }, ctx)) throw new AgentError('not_found', 'No such job for this caller.');
      if (job.endedAt) return runner().view(job);
      runner().cancel(job);
      await Promise.race([job.finished, sleep(2000)]);
      return runner().view(job);
    },

    async 'edit.schema'() {
      return { schema: EDIT_SCHEMA, example: EDIT_EXAMPLE, limits: { ...EDIT_LIMITS, versionsPerRecording: L().editVersions },
        notes: ['Times are whole milliseconds on the recording clock; lane and scene numbers come from timeline.',
          'rect is [x, y, width, height] as fractions (0 to 1) of the frame as frame returns it without an edit.',
          'Send the whole edit each time; edit.save stores it as a new version and never changes the recording.'] };
    },

    async 'edit.save'(args, ctx) {
      await allowed('edit');
      const s = await stopped(args, ctx);
      const n = normalizeEdit(args.edit);
      if (n.errors.length) throw new AgentError('bad_request', 'The edit list is not valid: ' + n.errors.slice(0, 5).join('; '), 'See edit.schema for the format and an example.');
      const { tl, R } = await timelineFor(s, ctx);
      const edit = hidden(redactEdit(n.edit, R), tl);
      const c = compiled({ edit }, tl);
      const result = { id: s.id, description: summarizeEdit(c.summary), summary: c.summary, warnings: c.warnings, output: output(c, tl, s, null) };
      if (args.dryRun) return { ...result, saved: false };
      const row = await saveRow(tl, s.id, { edit, ...(args.label ? { label: R.text(args.label.trim() || args.label) } : {}), by: { agent: ctx.agent || null, via: ctx.via, key: ctx.callerKey || null }, at: Date.now(), summary: c.summary });
      if (!row) throw new AgentError('conflict', 'This recording already has ' + L().editVersions + ' edit versions.', 'Delete a version you saved (edit.delete), or ask the person to remove some in Studio.');
      return { ...result, saved: true, version: row.version, ...(row.label ? { label: row.label } : {}) };
    },

    async 'edit.list'(args, ctx) {
      const s = await target(args, ctx);
      return { id: s.id, edits: (await readRows(s, await deps.edits.list(s.id))).map(rowView) };
    },

    async 'edit.get'(args, ctx) {
      const s = await target(args, ctx);
      const [row] = await readRows(s, [await editRow(s, args.version)]);
      const out = { id: s.id, ...rowView(row), edit: row.edit, summary: row.summary };
      if (s.endedAt) {
        const { tl } = await timelineFor(s, ctx);
        out.edit = hidden(row.edit, tl);
        const c = fits(row.edit, tl, storyEnding(row, tl));
        if (c.ok) Object.assign(out, { warnings: c.warnings, output: output(c, tl, s, row.version) }); else out.errors = c.errors.slice(0, 10);
      }
      return out;
    },

    async 'edit.delete'(args, ctx) {
      await allowed('edit');
      const s = await target(args, ctx);
      const row = await editRow(s, args.version);
      if (!row.by || row.by.person || !owns({ agent: row.by.agent, callerKey: row.by.key || undefined }, ctx)) {
        throw new AgentError('forbidden', 'Only the task that saved this version can delete it.', 'The person can remove any version in Studio.');
      }
      await deps.edits.remove(s.id, row.version);
      return { id: s.id, version: row.version, deleted: true };
    },
  };
}
