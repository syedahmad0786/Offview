// Offview agent command router. Every agent surface (native messaging bridge, in-browser command page,
// runtime messages from extension pages) calls handle(); the service worker supplies the recorder functions
// as deps, so this file has no chrome.* calls and runs under node:test with fakes. Contract: protocol.js.
import { PROTOCOL, AGENT_DEFAULTS, OPEN_TAB_MESSAGE, OPEN_TAB_HINT, ASIDE_TAB_HINT, validateRequest, ok, fail, AgentError, describeCommands, validVideoJobId, checkValue, sessionKey as keySchema } from './protocol.js';
import { textRedactor, sessionContext, sessionSummary, tabSummary, stepSummary, publicSettings, interruption } from './redact.js';
import { projectDump } from './export.js';
import { exportPrivacyIssue, overflowNote, typedOverflow } from '../core/export-privacy.js';
import { exportBlurred, handHidden } from '../core/studio-page.js';
import { settingsAmounts } from '../core/studio-page.js';
import { mediaHandlers } from './media-router.js';
import { MEDIA_LIMITS } from './media-protocol.js';
import { isFrameReason } from '../media/omissions.js';
import { plainConflict, videoChoices } from '../core/export-cut.js';
import { agentsOf } from '../core/agent-parts.js';
import { chatTime, chatText, parseTranscript, placeMessages, CHAT_IMPORT_MAX, chatHidden, maskChat, studioOnly } from '../core/conversation.js';
import { expectedChat, withoutHiddenChat } from '../core/chat-lane.js';
import { isTerm } from '../core/terminal.js';
import { HANDLE_RE } from '../core/authority.js';
import { taskPageGap } from '../core/health.js';
import { PERSON_ONLY, UNFINISHED, leftUnfinished } from '../core/password-cleaning.js';
import { withTabNotice, workspaceWithoutVideo } from './recording-alert.js';

const SETTABLE = ['quality', 'strictPrivacy', 'strictSites', 'exclusions', 'presets', 'privateSites', 'recordCanvas', 'recordIframes', 'recordScope', 'openViewerOnStop', 'cleanup', 'blur'];
const LOOSEN_HINT = 'Agents can only tighten privacy settings. The person can allow loosening in Offview Settings > Agent control > "Let agents loosen privacy settings", or change it themselves in Settings.';

// Which changes would weaken the person's privacy or retention policy: removing an exclusion, preset, strict or
// private site, a blur term; turning Strict, blur, name or amount detection off; recording canvas or iframes;
// keeping recordings longer. Returns the names of the loosened fields.
export function loosened(cur, next, norm = (x) => x) {
  const out = [];
  const lost = (a, b, f = norm) => { const have = new Set((b || []).map(f)); return (a || []).some((x) => !have.has(f(x))); };
  for (const k of ['exclusions', 'presets', 'strictSites', 'privateSites']) if (lost(cur[k], next[k])) out.push(k);
  if (cur.strictPrivacy && !next.strictPrivacy) out.push('strictPrivacy');
  if (!cur.recordCanvas && next.recordCanvas) out.push('recordCanvas');
  if (cur.recordIframes === false && next.recordIframes !== false) out.push('recordIframes');
  const cb = cur.blur || {}, nb = next.blur || {};
  // an "off" nobody chose yet leaves older recordings covered: choosing it uncovers them (core/studio-page.js blurOn)
  if (nb.enabled === false && (cb.enabled !== false || (nb.chosen === true && cb.chosen !== true))) out.push('blur.enabled');
  if (cb.names !== false && nb.names === false) out.push('blur.names');
  if (settingsAmounts(cur) && !settingsAmounts(next)) out.push('blur.amounts');
  if (lost(cb.terms, nb.terms, (x) => String(x).trim().toLowerCase())) out.push('blur.terms');
  const cc = cur.cleanup || {}, nc = next.cleanup || {};
  for (const k of ['maxAgeDays', 'maxTotalMB']) { const a = Number(cc[k]) || 0, b = Number(nc[k]) || 0; if (a > 0 && (b === 0 || b > a)) out.push('cleanup.' + k); }
  return out;
}

// deps (all async unless noted):
//   agentSettings() -> { enabled, allowRaw, allowLoosen }          status({callerKey, agent}) -> owned state
//   start({ scope, windowId, tabIds, quality, strict, startedBy, autopilot }) -> state
//   stop({ ...target, export: { video, sop } }) -> state (never opens Studio; export is the resolved plan)        mark({ ...target, label, tabId }) -> step
//   addTabs({ ...target, tabIds }) -> outcomes       health(target) -> sanitized capture health
//   target = {sessionId, callerKey, agent}            queryTabs() -> chrome.tabs-like list    matchUrl(url, pattern) (sync)
//   listSessions() -> sessions newest first       getSession(id)    getTabs(id)    getSteps(id)    getReplayPages(id)
//   loadSession(id) -> dump      buildSop(dump, { blur, opts, isPrivate }) -> markdown    deleteSession(id)    keepSession(id, keep)
//   openStudio({ id, t }) -> { url }      getSettings()    saveSettings(next)    diagExport()
//   log(type, fields) (sync)      detect (ABX.detect)      privacy (ABX.privacy, optional: validates site patterns)
//   textOf(step) (sync)      version (string)    now() (sync)
export function createRouter(deps, editJobs = null) {
  const now = deps.now || (() => Date.now());
  const starting = new Map();

  async function agentSettings() { return Object.assign({}, AGENT_DEFAULTS, (await deps.agentSettings()) || {}); }

  async function rawAllowed(args, ctx = {}) {
    if (args.raw !== true) return false;
    if (ctx.via === 'page') throw new AgentError('forbidden', 'Unredacted output is never available from the agent page.', 'Leave raw off; output is redacted.');
    const a = await agentSettings();
    if (!a.allowRaw) throw new AgentError('forbidden', 'Unredacted output is off', 'The person can allow it in Offview Settings > Agent control > "Let agents read unredacted recordings". Without raw, output is redacted.');
    return true;
  }


  // "Agents can export" (Settings > Agent control): session files, handoffs, SOPs and protected video.
  async function exportAllowed() {
    if (!(await agentSettings()).allowExport) throw new AgentError('forbidden', 'The person turned off "Agents can export".', 'Only the person can turn it back on, in Offview Settings > Agent control.');
  }

  // Video runs the existing protected job flow from the authenticated bridge or from Offview's own agent page.
  function videoTransport(ctx) {
    if (ctx.via !== 'native' && ctx.via !== 'page') throw new AgentError('forbidden', 'Protected video is available through the native bridge or the agent page.');
  }

  function httpUrl(u) {
    let x;
    try { x = new URL(u); } catch (e) { x = null; }
    if (!x || (x.protocol !== 'http:' && x.protocol !== 'https:')) throw new AgentError('bad_request', 'url must be an http or https address.');
    return x.href;
  }

  // A keyed record is its key's alone. A record restored from a file has lost its key (files never carry one) but
  // keeps keyed and keyTag: the original key still proves itself against the tag, and nobody else gets in. Ownership
  // by agent name is only for records marked as never having had a key (keyed: false). A record with neither a key
  // nor the marker (written before the marker existed, and restored from a file) may have been keyed: it is closed to
  // every agent caller, and the person still has it in Studio.
  const keyed = (startedBy) => !!startedBy && (!!startedBy.callerKey || startedBy.keyed !== false);
  function owns(startedBy, ctx) {
    if (!startedBy) return false;
    if (ctx.callerKey) return startedBy.callerKey ? startedBy.callerKey === ctx.callerKey : !!startedBy.keyTag && startedBy.keyTag === ctx.keyTag;
    return !keyed(startedBy) && (startedBy.agent || null) === ctx.agent;
  }

  // handle: the keyed task's public grant handle (another owner names it in tabs.grant); it authorizes nothing
  function publicOwner(startedBy) {
    return startedBy ? { agent: startedBy.agent || null, via: startedBy.via || null, ...(startedBy.handle ? { handle: startedBy.handle } : {}) } : null;
  }

  // Without a key and without a recording of its own, a caller whose agent name a keyed task is using must pass its
  // key: nothing is chosen, or started beside it, by guess.
  function requireUnambiguous(sessions, ctx) {
    if (!ctx.callerKey && sessions.some((s) => keyed(s.startedBy) && (s.startedBy.agent || null) === ctx.agent)) {
      throw new AgentError('bad_request', 'This agent name is shared by keyed tasks.', 'Pass the sessionKey for your task.');
    }
  }

  async function ownerState(ctx) {
    const st = (await deps.status({ callerKey: ctx.callerKey, agent: ctx.agent })) || {};
    const startedBy = st.startedBy || (st.sessionId ? (await deps.getSession(st.sessionId))?.startedBy : null);
    return owns(startedBy, ctx) ? { ...st, startedBy } : {};
  }

  // What gives an agent the words or pictures of a recording's pages. A recording whose password clean-up could not
  // finish is refused here; the person can still export it after reading why.
  const PAGE_CONTENT = new Set(['recording.sop', 'recording.skill', 'recording.export', 'recording.handoff', 'video.export', 'media.timeline', 'media.frame', 'media.sheet', 'media.render',
    'media.storyboard', 'media.direct', 'edit.save', 'edit.get']);
  async function readable(s) {
    if (s?.cleaning && s.endedAt && (!deps.cleanRecording || !(await deps.cleanRecording(s.id)))) throw new AgentError('forbidden', UNFINISHED, PERSON_ONLY);
    return s;
  }
  async function resolveId(id, ctx, options) {
    const s = await findId(id, ctx, options);
    return ctx.pageContent ? readable(s) : s;
  }
  async function findId(id, ctx, { live = false, legacyExplicit = true } = {}) {
    const explicit = id && id !== 'latest';
    if (explicit) {
      const s = await deps.getSession(id);
      if (!s || !(owns(s.startedBy, ctx) || (legacyExplicit && !live && !s.startedBy))) {
        throw new AgentError('not_found', 'No recording with that id for this caller.');
      }
      return s;
    }
    const list = await deps.listSessions();
    const owned = list.filter((s) => owns(s.startedBy, ctx) && (!live || !s.endedAt));
    const latest = owned.sort((a, b) => Number(!b.endedAt) - Number(!a.endedAt) || (b.startedAt || 0) - (a.startedAt || 0))[0];
    if (!latest) requireUnambiguous(list.filter((s) => !s.endedAt), ctx);
    if (!latest) throw new AgentError(live ? 'conflict' : 'not_found', live ? 'This caller is not recording.' : 'This caller has no recording.', 'Start a recording with your sessionKey, or pass its id.');
    if (live && owned.length > 1) throw new AgentError('conflict', 'More than one live recording matches this caller.', 'Pass the recording id.');
    return latest;
  }

  function recorderTarget(sessionId, ctx) {
    return { sessionId, callerKey: ctx.callerKey, agent: ctx.agent };
  }

  async function liveTarget(args, ctx) {
    const s = await resolveId(args.id, ctx, { live: true });
    if (s.endedAt) throw new AgentError('conflict', 'This recording has stopped.');
    return s;
  }

  // Without a key, a start that lands on a live recording joined it: another task with the same agent name (or the
  // same tab group, which Aside shares between tasks) may own it. Keyed retries are plain reuse.
  // Why a recording ended, in fixed words (the row holds only the reason code)
  const STOP_NOTES = {
    agent: 'The agent stopped the recording.',
    person: 'The person stopped the recording from the Offview panel.',
    idle: 'The recording ended by itself after its idle time with no activity in its tabs.',
    no_tabs: 'No tab was claimed within 2 minutes, so the recording ended. Open pages through open, or claim open tabs by id with tabs.add.',
    max_duration: 'The recording reached its maximum duration and ended.',
    agent_gone: 'The agent’s connection to Chrome ended and did not come back within 10 minutes, so the recording ended. Nothing that happened in its tabs after the connection ended is in it.',
    task_ended: 'The Aside task finished its turn without stopping the recording, so Offview stopped it.',
    error: 'The recording ended because of an error.',
    interrupted: 'The browser or the computer stopped without warning. The recording was kept up to its last saved moment; the final seconds may be missing.',
  };
  const stopped = (s) => (s && s.endedAt && typeof s.stopReason === 'string' && STOP_NOTES[s.stopReason] ? { stopped: { sessionId: s.id, reason: s.stopReason, note: STOP_NOTES[s.stopReason], ...interruption(s) } } : {});
  const NO_SCOPE_HINT = 'This recording has no tab yet. It records only tabs you open through open (agent.html?cmd=open&key=…&url=…), tabs opened from those, and new tabs you open yourself and add with tabs.add. With no tab after 2 minutes it ends itself.';
  const ASIDE_SCOPE_HINT = 'No tab is recorded yet, only this task’s chat. Offview finds the tabs this task opens by itself. A tab that was open before the start is never recorded, also when you work in it: open its page again in a new background tab of your own and work there.';
  const OPEN_MATCH_HINT = 'Tabs that were already open were not taken: URL patterns apply to tabs opened after the start. Open the page again in a new tab of your own.';
  // workspaceCoverage for “Record this”: "window" once the task's browser window is on video, "pending" before its
  // first frame, "partial" when the video asked for is missing or has gaps (windowCapture says which), and "pages"
  // when no window video was asked for: that is what "Record this" records, not something missing from it.
  async function screenResult(s) {
    const screen = s.startedBy?.screen || 'off';
    const workspace = !!s.startedBy?.workspace;
    if (screen === 'off') return { screen, ...workspaceWithoutVideo(s.startedBy || {}) };
    const windowCapture = await deps.windowCapture(s.sessionId || s.id, screen);
    const coverage = { recorded: 'window', pending: 'pending' }[windowCapture?.coverage] || 'partial';
    return { screen, windowCapture, ...(workspace && { workspaceCoverage: coverage }) };
  }

  // A Stop that comes after the recording ended by itself is told so, with what was saved, not that nothing was recorded.
  async function endedByItself(args, ctx) {
    if (!ctx.callerKey) return null;
    const s = await resolveId(args.id, ctx).catch(() => null);
    return s?.endedAt && s.startedBy && !['agent', 'person'].includes(s.stopReason) && stopped(s).stopped ? s : null;
  }

  function checkScreen(s, args) {
    if ((s.startedBy?.screen || 'off') !== (args.screen || 'off') || !!s.startedBy?.workspace !== !!args.workspace) {
      throw new AgentError('conflict', 'This task is already recording with a different screen choice. Check status; Start cannot change it.');
    }
  }

  // Why real video of the task's tabs ended before the recording did (screen/tab-pictures.js).
  // 'ask': the person has not said yet whether Offview may film. Nothing is lost by that, so only Start says it.
  const lostVideo = (s) => (s?.tabVideoLost && s.tabVideoLost !== 'ask' ? { tabVideoLost: s.tabVideoLost } : {});
  const videoLost = async (id) => lostVideo(await deps.getSession(id));
  // The browser's window was minimized and drew nothing (Aside on Windows): said once while it is so, and at Stop with how
  // long it was. The person can change it.
  async function awayNote(s, stop = false) {
    const { since, ms = 0, told } = s?.tabVideoAway || {}, all = ms + (since && !stop ? now() - since : 0);
    if (!all || s.tabVideoLost || (!stop && (!since || told))) return {};
    if (!stop) await deps.awayTold?.(s.id);
    const long = all < 90000 ? Math.round(all / 1000) + ' seconds' : Math.round(all / 60000) + ' minutes';
    return { filmNote: `${s.startedBy?.agent === 'aside' ? 'Aside' : 'The browser'} ${stop ? 'was' : 'has been'} minimized for ${long}. For that time there is no real video; the pages, clicks and chat are complete. Tell the person in one sentence that leaving the window open behind others films it.` };
  }
  const FILM_NOTE = 'The Offview panel asks the person once whether Offview may film the tabs its agents work in. Until they say yes there is no real video of this task’s tabs; their pages are recorded. Tell the person this in one sentence and go on.';

  async function startResult(st, reused, ctx) {
    const joined = reused && !ctx.callerKey;
    const session = await deps.getSession(st.sessionId), chat = expectedChat(session?.chatSource);
    return { recording: true, sessionId: st.sessionId, startedAt: st.startedAt, scope: st.scope || null, startedBy: publicOwner(st.startedBy), reused,
      ...(st.settings?.recordCanvas && { captureNote: 'Canvas capture is on. Agent videos omit drawings. To include them, the person can export in Studio or approve offview render ID --owner.' }),
      ...await screenResult(st), ...lostVideo(session), ...(chat && { chat }), ...(!reused && session?.tabVideoLost === 'ask' && { filmNote: FILM_NOTE }),
      ...(joined ? { joined: true, hint: 'You joined a recording that was already running, which another task may have started. Pass your own sessionKey to get your own recording.' } : {}),
      // a keyed start that asked for "the tab" by name: what became of the active tab (ids and outcomes only)
      ...(Array.isArray(st.tabs) ? { tabs: st.tabs.map((t) => ({ tabId: t.tabId, outcome: t.outcome, ...(t.preexisting === true ? { preexisting: true } : {}) })), ...(typeof st.hint === 'string' ? { hint: st.hint } : {}) } : {}) };
  }

  // A start without a key cannot be told apart from other tasks: with other agent recordings running, tabs of a
  // shared group (Aside puts every task in one) are recorded together. Say so in the result.
  async function withWarning(res, ctx) {
    if (ctx.callerKey) return res;
    const others = (await deps.listSessions({ icons: false })).filter((x) => !x.endedAt && x.startedBy && x.id !== res.sessionId);
    if (!others.length) return res;
    return { ...res, warning: 'Other agent recordings are running (' + others.length + '). Without a sessionKey, tabs this recording shares with them, such as a shared tab group, are recorded together. Pass your own sessionKey and open your pages with open.' };
  }

  // Exports and auto-stop are off unless asked: each of video and SOP comes from the stop option, else the start
  // option, else the person's Settings default (Settings > Agent control); idle minutes from the start option, else
  // Settings. "Agents can export" off wins over all of them.
  // connected: an agent in the person's own Chrome (agent/own-chrome.mjs), which gets the idle end of a browser Offview
  // opens, or an earlier one.
  async function resolveAutopilot(ap, connected) {
    const a = await agentSettings();
    const asked = ap.idleMinutes ?? (a.autoStopMinutes > 0 ? a.autoStopMinutes : undefined);
    const idle = connected ? Math.min(asked || 30, 30) : asked;
    const exportVideo = !!a.allowExport && (ap.exportVideo ?? !!a.autoExportVideo);
    const exportSop = !!a.allowExport && (ap.exportSop ?? !!a.autoExportSop);
    // maxMinutes: the caller's own hard limit; without one the recorder applies its default (8 hours)
    const max = Number.isInteger(ap.maxMinutes) ? { maxMinutes: ap.maxMinutes } : {};
    if (!idle && !exportVideo && !exportSop && !max.maxMinutes) return null;
    return { ...(idle ? { idleMinutes: idle } : {}), exportVideo, exportSop, ...max };
  }

  // Never blocks the stop: a refused export is skipped and said so in the result.
  async function resolveStopExport(want, started, ctx) {
    const a = await agentSettings();
    let video = want.video ?? started.exportVideo ?? !!a.autoExportVideo;
    let sop = want.sop ?? started.exportSop ?? !!a.autoExportSop;
    let skipped = null;
    if ((video || sop) && !a.allowExport) { video = false; sop = false; skipped = 'The person turned off "Agents can export".'; }
    if (video && want.video === true && ctx.via !== 'native' && ctx.via !== 'page') { video = false; skipped = 'Protected video is available through the native bridge or the agent page.'; }
    return { exports: { video: !!video, sop: !!sop }, skipped };
  }

  // stop with export.walkthrough: the director's cut, saved and rendered (media.direct), once the recording has been
  // sealed. It never blocks or fails the stop: what stood in the way is said under walkthrough.skipped.
  // Only "still being saved" is asked again, and only for walkthroughWaitMs in total: any other refusal (media work
  // of another task in the way, exports off, no room for a version) is reported as skipped at once, so the stop
  // answers well inside the caller's deadline.
  async function walkthroughAfterStop(id, ctx, choices = {}) {
    const until = Date.now() + (deps.walkthroughWaitMs ?? MEDIA_LIMITS.walkthroughWaitMs);
    for (;;) {
      try { return await H['media.direct']({ id, ...choices }, { ...ctx, fromStop: true }); }
      catch (e) {
        const known = e instanceof AgentError;
        if (known && e.code === 'conflict' && e.saving && Date.now() < until) { await new Promise((r) => setTimeout(r, deps.walkthroughRetryMs ?? 500)); continue; }
        const reason = known && choices.presentation === 'plain' && e.code === 'export_failed' && e.extra?.frameReason;
        return { skipped: known ? e.message : 'The walkthrough could not be made.', code: known ? e.code : 'internal',
          ...(known && e.hint ? { hint: e.hint } : {}), ...(isFrameReason(reason) ? { frameReason: reason } : {}) };
      }
    }
  }

  function startSerial(ctx, run) {
    const key = JSON.stringify([ctx.callerKey, ctx.callerKey ? null : ctx.agent]);
    const previous = starting.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    starting.set(key, next);
    return next.finally(() => { if (starting.get(key) === next) starting.delete(key); });
  }

  function isActive(s) { return !s.endedAt; }

  async function summaryActiveId(s, ctx) {
    if (s.endedAt != null) return null;
    const state = await deps.status({ callerKey: s.startedBy ? ctx.callerKey : null, agent: ctx.agent });
    return state?.recording ? state.sessionId : null;
  }

  // Worker-written autopilot and auto-export records, reduced to plain short values.
  function plain(x, depth = 0) {
    if (x == null || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))) return x ?? null;
    if (typeof x === 'string') return x.slice(0, 200);
    if (depth > 2 || typeof x !== 'object') return null;
    if (Array.isArray(x)) return x.slice(0, 20).map((v) => plain(v, depth + 1));
    return Object.fromEntries(Object.entries(x).slice(0, 20).map(([k, v]) => [k.slice(0, 40), plain(v, depth + 1)]));
  }

  // The typed-echo key lives in its own store (never on the session record, never in any output); it is joined
  // with the session's tags here, in memory, only so text the person typed is hidden as in Studio.
  async function typedFor(session) {
    const t = session && session.typed;
    if (!t || !Array.isArray(t.h) || !t.h.length) return null;
    const key = deps.echoKey ? await deps.echoKey(session.id).catch(() => null) : null;
    return key ? { key, h: t.h } : null;
  }

  // Whether what a call makes of a recording is covered. An export job of the agents' own library asks for blurred: false
  // and gets the recording as its stored blur says, or for unblurred: true. Every other caller gets the covered version.
  const coverOf = async (s, args) => !deps.managed?.() || (args.unblurred !== true && (args.blurred !== false || exportBlurred(await deps.getSettings(), s)));

  // Covered output that cannot be made. For a recording that says overflow the next step is not the person's
  // settings: nothing there changes it.
  // whole: ended, and neither cut off by a crash, nor damaged, nor left with a typed password that was not cleaned
  const whole = (s) => !!s.endedAt && !s.interrupted && s.stopReason !== 'interrupted' && !s.damaged && !leftUnfinished(s);
  const refused = (issue, session) => new AgentError('forbidden', issue.message, issue.kind === 'privacy-capacity' ? overflowNote(session.id, { left: 'so this is not given out', whole: whole(session) }) : undefined);

  // What show says of a recording that says overflow: nothing that can hold a typed word. Times and counts, the
  // sites by their host names, and the sentence that says why and what still works. No name, title, address, step,
  // chat text or picture.
  async function overflowSummary(s, tabs, ctx) {
    const steps = withoutHiddenChat({ session: s, tabs, steps: (await deps.getSteps(s.id)).filter(x => !isTerm(x)) }).steps;
    const settings = await deps.getSettings();
    const hidden = textRedactor(null, settings), sites = textRedactor(deps.detect, settings, {});
    const count = (kind) => steps.filter(x => x.kind === kind && !studioOnly(x)).length;
    // autoExport: its reasons are sentences, and one of them can be an error's own words
    const { name, aside, autoExport, ...recording } = sessionSummary(s, hidden, { activeId: await summaryActiveId(s, ctx), now: now(), steps });
    // a typed password that was not cleaned out is said first, as in every other answer about such a recording
    const unfinished = leftUnfinished(s) ? UNFINISHED + ' ' + PERSON_ONLY + ' ' : '';
    return { notice: unfinished + overflowNote(s.id, { whole: whole(s) }), typedOverflow: true,
      recording: { ...recording, name: '', clicks: count('click'), messages: count('chat'), gaps: count('gap'),
        sites: (s.hosts || []).slice(0, 12).map((h) => ({ host: sites.text(String(h.host || '').replace(/[/?#].*$/, '')), interactions: Number(h.interactions) || 0, tabs: Number(h.tabs) || 0 })) },
      ...stopped(s) };
  }

  async function redactorFor(session, tabs, raw, steps = [], { names = false, summary = false, covered = true } = {}) {
    const settings = await deps.getSettings();
    if (raw) return textRedactor(deps.detect, settings, {}, true);
    const ctx = sessionContext(session, tabs, steps);
    ctx.typed = await typedFor(session);
    const issue = covered && exportPrivacyIssue(session, ctx);
    if (issue) {
      if (summary) return textRedactor(null, settings);
      throw refused(issue, session);
    }
    // names the recorded pages mark as people (Studio learns them while replaying): only where page text is output
    if (names && deps.learnedNames) { const L = await deps.learnedNames(session.id); ctx.knownNames = L.knownNames; ctx.self = L.self; }
    return textRedactor(deps.detect, settings, { ...ctx, ...(!covered && { bare: handHidden(settings, session).overrides }) }, false);
  }

  // "Blur all text on this site" (privacy.js privateFor), as Studio's exports apply it.
  function privateTest(settings, covered = true) {
    if (!covered) settings = { ...settings, privateSuggested: false };
    const P = deps.privacy;
    if (!P || !P.privateFor) return () => false;
    const memo = new Map();
    return (u) => { if (!u) return false; let v = memo.get(u); if (v === undefined) { v = !!P.privateFor(u, settings); memo.set(u, v); } return v; };
  }

  // Each tab the recording saw and has no page of: which site, and why. Sites come redacted like every other output.
  async function siteReader(s, tabs) {
    const R = await redactorFor(s, tabs, false, [], { summary: true });
    return (t) => { const seen = t.url || t.site; return seen ? R.url(seen).replace(/^https?:\/\//, '').replace(/\/.*$/, '') : ''; };
  }
  // The tabs an agent added by their number: Offview cannot see who opened them, so the person is told which.
  async function tabSites(s, tabs) {
    const siteOf = await siteReader(s, tabs);
    return tabs.map(t => { const site = siteOf(t); return { tabId: t.tabId, ...(site && { site }) }; });
  }
  async function missedTabs(s, tabs) {
    const siteOf = await siteReader(s, tabs);
    return tabs.map(t => {
      const site = siteOf(t);
      const reason = t.isolated ? 'isolated_context' : t.uncapturedReason || (t.status === 'excluded' || t.closedFrom === 'excluded' ? 'excluded'
        : !t.site && (t.status === 'unsupported' || t.closedFrom === 'unsupported') ? 'unsupported' : 'no_snapshot');
      return { tabId: t.tabId, ...(site && { site }), reason };
    });
  }

  async function taskTabCounts(s, all, health) {
    const tabs = all.filter(t => !t.blank || t.url); // blank: it never held a page
    if (!s?.startedBy || !tabs.length) return null;
    let capturedTabs = null, missed = [];
    const byNumber = tabs.filter(t => t.byNumber === true);
    if (s.indexedReplay) {
      const pages = await deps.getReplayPages?.(s.id).catch(() => null);
      if (pages) {
        const saved = new Set(pages.filter(p => Number.isFinite(p.firstFull)).map(p => p.tabId));
        capturedTabs = tabs.filter(t => saved.has(t.tabId)).length;
        // an Aside task's missed tabs have no tab id and are named with their own reason (aside-tabs.js asideNotice)
        missed = await missedTabs(s, tabs.filter(t => !saved.has(t.tabId) && !t.uncapturedReason?.startsWith('task_')));
      }
    }
    const readyTabs = health?.tabs?.filter(t => t.state === 'ok' && t.pageReady === true).length;
    return {
      tabs: tabs.length,
      capturedTabs,
      closedTabs: tabs.filter(t => t.closedAt || t.status === 'closed').length,
      ...(missed.length ? { missedTabs: missed } : {}),
      ...(byNumber.length ? { addedByNumber: await tabSites(s, byNumber) } : {}),
      ...(readyTabs != null ? { readyTabs, unreadyTabs: health.tabs.length - readyTabs } : {}),
    };
  }

  const H = {
    async status(_args, ctx) {
      const st = await ownerState(ctx);
      if (!ctx.callerKey && !st.recording) requireUnambiguous((await deps.listSessions({ icons: false })).filter((s) => !s.endedAt), ctx);
      const a = await agentSettings();
      let current = null;
      let pageGap = null;
      const s0 = st.sessionId ? await deps.getSession(st.sessionId) : null;
      if (s0) {
        const s = s0;
        {
          const tabs = await deps.getTabs(s.id);
          pageGap = taskPageGap(s, tabs, now());
          current = sessionSummary(s, await redactorFor(s, tabs, false, [], { summary: true }), { activeId: st.recording ? s.id : null, now: now() });
          Object.assign(current, await taskTabCounts(s, tabs));
        }
      }
      // not recording: say why this caller's last recording ended (it may have ended itself)
      let ended = s0 && s0.endedAt ? s0 : null;
      // which one it is needs no icon of any recording; the one that is answered with is then read by its id
      if (!st.recording && !ended) {
        const last = (await deps.listSessions({ icons: false })).filter((x) => x.endedAt && x.startedBy && owns(x.startedBy, ctx)).sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0))[0];
        ended = last ? await deps.getSession(last.id) || null : null;
      }
      if (ended && ended !== s0 && ctx.callerKey) {
        const tabs = await deps.getTabs(ended.id);
        pageGap = taskPageGap(ended, tabs, now());
        current = sessionSummary(ended, await redactorFor(ended, tabs, false, [], { summary: true }), { now: now() });
        Object.assign(current, await taskTabCounts(ended, tabs));
      }
      const lastStop = st.recording ? {} : stopped(ended);
      if (lastStop.stopped && ctx.callerKey) {
        const job = deps.media?.stopJob?.(ended.id);
        if (job && owns(job.owner, ctx)) lastStop.stopped.walkthrough = { jobId: job.jobId, status: job.status, ...(job.partial && { partial: true }) };
      }
      return {
        protocol: PROTOCOL, version: deps.version || null, recording: !!st.recording,
        sessionId: st.recording ? st.sessionId : null,
        startedAt: st.recording ? st.startedAt || null : null,
        startedBy: st.recording ? publicOwner(st.startedBy) : null,
        ...(st.recording && await videoLost(st.sessionId)),
        ...(st.recording && await awayNote(s0)),
        ...(st.recording ? await screenResult(st) : ended?.startedBy?.screen && owns(ended.startedBy, ctx) ? await screenResult(ended) : {}),
        scope: st.recording ? st.scope || null : null,
        error: st.error || null,
        autopilot: plain(st.autopilot ?? s0?.autopilot ?? null),
        autoExport: plain(s0?.autoExport ?? null),
        ...lastStop,
        ...(st.recording && st.waitingForHelpers && { waitingForHelpers: st.waitingForHelpers }),
        ...(pageGap && { pageGap }),
        last: current,
        agentControl: { enabled: !!a.enabled, rawAllowed: !!a.allowRaw, loosenAllowed: !!a.allowLoosen, exportAllowed: !!a.allowExport },
      };
    },

    async 'tabs.list'(args, ctx) {
      const raw = await rawAllowed(args, ctx);
      const settings = await deps.getSettings();
      const tabs = (await deps.queryTabs()) || [];
      const live = ctx.callerKey && await ownerState(ctx);
      const scope = live?.recording && live.scope;
      const mine = new Set([...(scope?.tabIds || []), ...(scope?.descendants || [])]);
      for (const id of scope?.removed || []) mine.delete(id);
      const visible = t => mine.has(t.id) && /^https?:/.test(t.url) && !t.pendingUrl && !deps.privacy?.excludedBy?.(t.url, settings);
      const owned = tabs.filter(visible);
      const R = textRedactor(deps.detect, settings, { texts: owned.map(t => t.title || ''), urls: owned.map(t => t.url) }, raw);
      const discovery = textRedactor(deps.detect, settings);
      const priv = privateTest(settings);
      return { tabs: tabs.map(t => {
        const url = t.url || t.pendingUrl || '', show = visible(t), p = (!show || !raw) && priv(url);
        return { tabId: t.id, windowId: t.windowId, groupId: Number.isInteger(t.groupId) && t.groupId >= 0 ? t.groupId : -1,
          active: !!t.active, title: show && !p ? R.text(t.title || '') : '', url: (show ? R : discovery).url(url),
          recordable: /^https?:/.test(url), ...(p ? { private: true } : {}) };
      }), redacted: R.on };
    },

    start(args, ctx) { return startSerial(ctx, () => startRecording(args, ctx)); },

    async stop(args, ctx) {
      if (plainConflict(args)) throw new AgentError('bad_request', 'Plain uses full length without zoom. Remove conflicting options or choose Guided.');
      if (args.presentation && !(args.export?.walkthrough || args.export?.video)) throw new AgentError('bad_request', 'Use presentation with export walkthrough or video.');
      const s = await liveTarget(args, ctx).catch(async (e) => await endedByItself(args, ctx) || Promise.reject(e));
      const want = args.presentation && args.export.walkthrough ? { video: false, sop: false, ...args.export } : args.export || {};
      const { exports: plan, skipped } = await resolveStopExport(want, s.autopilot || {}, ctx);
      const choices = videoChoices(args);
      const exported = plan.video || args.presentation ? { ...plan, ...choices } : plan;
      const next = s.endedAt ? null : await deps.stop({ ...recorderTarget(s.id, ctx), export: exported });
      if (next?.recording && next.sessionId === s.id && next.waitingForHelpers) {
        return { recording: true, sessionId: s.id, saved: false, waitingForHelpers: next.waitingForHelpers, export: exported,
          hint: 'Your Stop is noted; do not repeat it. The recording saves itself when the helpers are done: say so, and that it is not saved yet.' +
            (args.export?.walkthrough === true ? ' Ask for the walkthrough with media.direct once status says it has ended.' : '') };
      }
      if (next?.recording && (next.sessionId == null || next.sessionId === s.id)) throw new AgentError('conflict', next.error || 'Recording did not stop.');
      if (args.open === true) await deps.openStudio({ id: s.id });
      const walkthrough = args.export?.walkthrough === true ? await walkthroughAfterStop(s.id, ctx, choices) : null;
      const ended = await deps.getSession(s.id);
      const tabs = ended ? await deps.getTabs(s.id) : [];
      const pageGap = taskPageGap(ended, tabs, now());
      const recordingSummary = ended ? sessionSummary(ended, await redactorFor(ended, tabs, false, [], { summary: true }), { now: now() }) : null;
      if (recordingSummary) Object.assign(recordingSummary, await taskTabCounts(ended, tabs));
      const saved = !!(ended?.endedAt && !ended.error && !next?.error && (ended.chunkCount > 0 || ended.stepCount > 0));
      return { recording: false, sessionId: s.id, saved, ...(s.endedAt && stopped(s)), ...await screenResult(s), ...lostVideo(ended), ...await awayNote(ended, true), ...(pageGap && { pageGap }), recordingSummary, studioOpened: args.open === true, export: exported, ...(walkthrough ? { walkthrough } : {}), ...(skipped ? { exportSkipped: skipped } : {}), ...(next?.exports ? { exports: next.exports } : {}) };
    },

    async takeover(args, ctx) {
      const s = await liveTarget(args, ctx);
      const name = args.app.trim();
      if (!name || /[\x00-\x1f]/.test(name)) throw new AgentError('bad_request', 'Give the name of the desktop app.');
      const result = await deps.takeover({ ...recorderTarget(s.id, ctx), name, release: args.release === true, ...(args.share ? { share: true } : {}) });
      if (!result) throw new AgentError('conflict', 'This recording or app is no longer active.');
      return { sessionId: s.id, sharing: result, ...await screenResult(s) };
    },

    async mark(args, ctx) {
      const s = await liveTarget(args, ctx);
      // a page caller is not one of the recorded tabs: without tabId its marker belongs to the recording (tabId 0)
      const tabId = args.tabId ?? (ctx.via === 'page' ? 0 : undefined);
      const step = await deps.mark({ ...recorderTarget(s.id, ctx), label: args.label.trim() || args.label, ...(tabId !== undefined ? { tabId } : {}) });
      if (!step) throw new AgentError('not_found', 'No recorded tab to attach the marker to', 'Pass tabId of a recorded tab');
      return { sessionId: s.id, ts: step.ts, t: Math.max(0, step.ts - (s.startedAt || step.ts)), tabId: step.tabId, label: step.label };
    },

    async note(args, ctx) {
      const s = await liveTarget(args, ctx);
      if (!deps.note) throw new AgentError('unavailable', 'This Offview cannot store notes yet.');
      const text = chatText(args.text);
      if (!text) throw new AgentError('bad_request', 'text is empty');
      const r = await deps.note({ ...recorderTarget(s.id, ctx), text, ...(args.title ? { title: args.title.trim() || args.title } : {}), ...(args.tabId != null ? { tabId: args.tabId } : {}) });
      if (!r || r.ok === false || !Number.isFinite(r.ts)) throw new AgentError('not_found', 'No recorded tab to attach the note to', 'Pass tabId of a recorded tab');
      return { sessionId: s.id, ts: r.ts, t: Math.max(0, r.ts - (s.startedAt || r.ts)) };
    },

    // One turn of the conversation (core/conversation.js): to the caller's live recording, else its latest one,
    // where it is placed no later than the end. An agent's message with the words of a plan the recording already
    // has is not kept twice: the answer is ok, with already: true and the time of that plan.
    async say(args, ctx) {
      const s = await resolveId(args.id, ctx);
      if (!deps.chat) throw new AgentError('unavailable', 'This Offview cannot store the conversation yet.');
      const text = chatText(args.text);
      if (!text) throw new AgentError('bad_request', 'text is empty');
      const at = args.at != null ? chatTime(args.at) : null;
      if (args.at != null && at == null) throw new AgentError('bad_request', 'at must be an ISO 8601 time or epoch milliseconds');
      const end = s.endedAt || now();
      const placed = placeMessages([{ role: args.role || 'agent', text, at: at ?? end, ...(args.kind ? { kind: args.kind } : {}) }], { start: s.startedAt || end, end });
      const r = await deps.chat({ ...recorderTarget(s.id, ctx), live: !s.endedAt, rows: placed.rows, src: 'post' });
      if (!r || r.ok === false) throw new AgentError(r?.code || 'conflict', r?.message || 'The recording did not take the message.', r?.hint);
      const row = placed.rows[0];
      if (Number.isFinite(r.planAt) && !r.added) {
        return { sessionId: s.id, ts: r.planAt, t: Math.max(0, r.planAt - (s.startedAt || r.planAt)), role: 'agent', kind: 'plan', already: true,
          note: 'The recording already has this plan, so it was not added again. Post the plan once; do not also send it as a reply.' };
      }
      return { sessionId: s.id, ts: row.ts, t: row.offset, role: row.role, ...(row.intent ? { kind: row.intent } : {}), ...(placed.before ? { placedAtStart: true } : placed.after ? { placedAtEnd: true } : {}) };
    },

    async 'chat.import'(args, ctx) {
      if (!args.messages === !args.transcript) throw new AgentError('bad_request', 'Pass messages or transcript (one of them).');
      const s = await resolveId(args.id, ctx);
      if (!deps.chat) throw new AgentError('unavailable', 'This Offview cannot store the conversation yet.');
      let messages, skipped = 0;
      if (args.messages) {
        messages = [];
        for (const [i, m] of args.messages.entries()) {
          const text = chatText(m.text);
          const at = m.at != null ? chatTime(m.at) : null;
          if (m.at != null && at == null) throw new AgentError('bad_request', 'messages[' + i + '].at must be an ISO 8601 time or epoch milliseconds');
          if (!text) { skipped++; continue; }
          messages.push({ role: m.role, text, ...(at != null ? { at } : m.t != null ? { t: m.t } : {}), ...(m.kind ? { kind: m.kind } : {}) });
        }
      } else {
        const p = parseTranscript(args.transcript);
        messages = p.messages; skipped = p.skipped;
      }
      if (!messages.length) throw new AgentError('bad_request', 'No messages from the person or the agent were found.', 'Each message needs a role (person/user or agent/assistant) and text. System prompts and tool output are left out.');
      if (messages.length > CHAT_IMPORT_MAX) throw new AgentError('bad_request', 'More than ' + CHAT_IMPORT_MAX + ' messages in one call.', 'Split the transcript; importing the same messages again adds nothing.');
      const end = s.endedAt || now();
      const placed = placeMessages(messages, { start: s.startedAt || end, end });
      const r = await deps.chat({ ...recorderTarget(s.id, ctx), live: !s.endedAt, rows: placed.rows, src: 'import', replace: args.replace === true });
      if (!r || r.ok === false) throw new AgentError(r?.code || 'conflict', r?.message || 'The recording did not take the messages.', r?.hint);
      return { sessionId: s.id, added: r.added ?? placed.rows.length, duplicates: r.duplicates || 0, removed: r.removed || 0, skipped,
        placedAtStart: placed.before, placedAtEnd: placed.after, untimed: placed.untimed };
    },

    // Claims open tabs for the caller's live recording. A tab belongs to one live agent recording: the recorder
    // answers 'owned' for a tab another task holds unless share is true.
    async 'tabs.add'(args, ctx) {
      if (!args.tabIds && !args.urls) throw new AgentError('bad_request', 'Pass tabIds or urls.', 'Get ids from tabs.list, or pass URL patterns such as "mail.google.com".');
      const s = await liveTarget(args, ctx);
      if (!deps.addTabs) throw new AgentError('unavailable', 'Adding tabs is not supported by this recorder.');
      // Only tabs opened after the recording started: the recorder answers "not_yours" for another one named by its
      // id, and "preexisting" for one a URL pattern found (byRule).
      const ids = [...new Set(args.tabIds || [])];
      let hits = [];
      if (args.urls) {
        const open = (await deps.queryTabs()) || [];
        hits = open.filter((t) => args.urls.some((p) => deps.matchUrl(t.url || t.pendingUrl || '', p))).map((t) => t.id).filter((id) => !ids.includes(id));
        if (!hits.length && !ids.length) throw new AgentError('not_found', 'No open tab matches the URL patterns.', 'Check the open tabs and patterns.');
      }
      const target = recorderTarget(s.id, ctx);
      const share = args.share === true;
      const byId = ids.length ? await deps.addTabs({ ...target, tabIds: ids, share }) : null;
      const byRule = hits.length ? await deps.addTabs({ ...target, tabIds: hits, share, byRule: true }) : null;
      const tabs = [...(byId?.tabs || []), ...(byRule?.tabs || [])];
      const refused = tabs.some((t) => t.outcome === 'preexisting' || t.outcome === 'not_yours');
      return { ...(byId || byRule || {}), tabs, ...(refused ? { hint: ctx.agent === 'aside' ? ASIDE_TAB_HINT : `${OPEN_TAB_MESSAGE} ${OPEN_TAB_HINT}` } : {}) };
    },

    // An open tab the recording holds becomes its chat page: the chat lane shows that page, and it is recorded on
    // until the closing reply where Offview owns the browser.
    async 'chat.page'(args, ctx) {
      const s = await liveTarget(args, ctx);
      if (!deps.markChat) throw new AgentError('unavailable', 'This Offview cannot mark a chat page yet.');
      const chat = await deps.markChat(s.id, args.tabId);
      if (!chat) throw new AgentError('not_found', 'This recording holds no captured tab with that id.', 'Get ids from tabs.list and claim the tab with tabs.add first.');
      return { sessionId: s.id, tabId: args.tabId, chat };
    },

    // The owner of a keyed recording lets one other task (by its public handle, never its key) record its tabs too,
    // or takes that back.
    async 'tabs.grant'(args, ctx) {
      if (!ctx.callerKey) throw new AgentError('bad_request', 'Only a task with its own sessionKey can grant its tabs.', 'Pass sessionKey.');
      if (!HANDLE_RE.test(String(args.to || ''))) throw new AgentError('bad_request', 'to must be the other task’s handle (task-…), not a key.', 'The other task finds its handle in startedBy.handle of its own status.');
      const s = await liveTarget(args, ctx);
      if (!deps.grantTabs) throw new AgentError('unavailable', 'Granting tabs is not supported by this recorder.');
      const r = await deps.grantTabs({ ...recorderTarget(s.id, ctx), to: args.to, tabIds: args.tabIds || null, revoke: args.revoke === true });
      if (r?.error === 'bad_to') throw new AgentError('bad_request', 'to names the caller itself.', 'Pass the other task’s handle.');
      if (r?.error === 'not_owned') throw new AgentError('not_found', 'Your recording does not own every tab named.', 'Grant only tabs your recording owns, or leave tabIds out for all of them.');
      if (!r || r.error) throw new AgentError('conflict', 'The recording is not live for this caller.');
      return r;
    },

    // Agent page only: the calling tab (from the browser's sender, never from arguments) joins the caller's live
    // recording, then the recorder navigates that same tab to url. start: true starts the recording first.
    async open(args, ctx) {
      if (args.workspace && !args.start) throw new AgentError('bad_request', 'Specify workspace only at Start.');
      if (ctx.via !== 'page' || !ctx.callerTab) throw new AgentError('forbidden', 'open works only from the agent page, in the tab that should be recorded.', 'Over the bridge, open the page yourself and claim it with add-tabs.');
      const url = httpUrl(args.url);
      if (!deps.openTab) throw new AgentError('unavailable', 'Opening tabs is not supported by this recorder.');
      let s = null;
      let started = false;
      try { s = await liveTarget({ id: args.id }, ctx); } catch (e) {
        if (!(e instanceof AgentError && e.code === 'conflict' && !args.id)) throw e;
        if (args.start !== true) throw new AgentError('conflict', 'This caller is not recording.', 'Start first (cmd=start with your sessionKey), or pass start=true to start and open in one step.');
      }
      if (s && (args.start || args.screen)) checkScreen(s, args);
      if (!s) {
        // the same options as start, so a task never needs a second command to get autopilot, quality or a label
        const also = {};
        for (const k of ['follow', 'sessionKey', 'autopilot', 'quality', 'strict', 'label', 'screen', 'workspace']) if (args[k] !== undefined) also[k] = args[k];
        const r = await H.start({ scope: 'tabs', tabIds: [ctx.callerTab.id], ...also }, { ...ctx, opening: true });
        s = await deps.getSession(r.sessionId);
        if (!s) throw new AgentError('internal', 'The recording did not start.');
        started = !r.reused;
      }
      const r = await deps.openTab({ ...recorderTarget(s.id, ctx), callerTab: ctx.callerTab, url });
      if (r?.code === 'not_yours') throw new AgentError('not_yours', OPEN_TAB_MESSAGE, OPEN_TAB_HINT);
      if (!r || r.ok === false) throw new AgentError(r?.code === 'owned' ? 'conflict' : 'not_found', r?.error || 'This tab could not join the recording.', r?.code === 'owned' ? 'Another task\'s recording holds this tab; open a new agent page tab.' : undefined);
      return { sessionId: s.id, tabId: Number.isInteger(r.tabId) ? r.tabId : ctx.callerTab.id, started, opened: true, ...await screenResult(s) };
    },

    async health(args, ctx) {
      let s;
      try { s = await liveTarget(args, ctx); } catch (e) {
        // nothing live: a recording of this caller that a crash ended is said so, not "not recording"
        const h = deps.health ? await deps.health(recorderTarget(args.id && args.id !== 'latest' ? args.id : null, ctx)) : null;
        const row = h && h.interrupted && h.sessionId ? await deps.getSession(h.sessionId) : null;
        if (!row || !row.endedAt || !owns(row.startedBy, ctx)) throw e;
        return { sessionId: row.id, state: 'stopped', tabs: [], problems: [], gaps: Array.isArray(h.gaps) ? h.gaps : [], ...interruption({ interrupted: h.interrupted }), ...stopped(row) };
      }
      if (!deps.health) throw new AgentError('unavailable', 'Capture health is not supported by this recorder.');
      const target = recorderTarget(s.id, ctx);
      let h = await deps.health(target);
      if (args.check && h?.tabs?.some(t => (!args.tabIds || args.tabIds.includes(t.tabId)) &&
          (t.state === 'loading' || t.state === 'not_attached' || (t.state === 'ok' && (t.pageReady === false || !t.lastWriteAt))))) {
        await new Promise(resolve => setTimeout(resolve, 5100));
        h = await deps.health(target);
      }
      const loose = await unclaimedInGroup(ctx);
      if (!h) return h;
      h = { ...h, ...await videoLost(s.id) };
      if (args.check === 'pages' && !args.tabIds && ctx.callerKey && h.state !== 'stopped') {
        h = { ...h, tabCounts: await taskTabCounts(s, await deps.getTabs(s.id), h) };
      }
      const { windowCapture, workspaceCoverage, windowRequest } = await screenResult(s);
      if (s.asideReport) h = { ...h, aside: sessionSummary(await deps.getSession(s.id), await redactorFor(s, [], false, [], { summary: true })).aside };
      if (workspaceCoverage) h = { ...h, workspaceCoverage, ...(windowRequest && { windowRequest }) };
      const problems = loose.map((tabId) => ({ code: 'unclaimed_tab', tabId, message: 'Unclaimed tab in your group.', action: 'If it is yours, claim it with add-tabs (tabIds) or open pages through open.' }));
      // a window lane that never started (setting off, no helper) is a known limit of this recording, not a fault in it
      if (windowCapture && windowCapture.coverage !== 'recorded' && !(workspaceCoverage && windowCapture.reason)) {
        problems.push({ code: 'window_' + windowCapture.coverage, message: windowCapture.message, action: windowCapture.action });
      }
      if (!problems.length && !windowCapture) return h;
      return { ...h, ...(windowCapture && { windowCapture }), state: problems.length && h.state === 'ok' ? 'degraded' : h.state, problems: [...(h.problems || []), ...problems] };
    },

    async 'recordings.list'(args, ctx) {
      const raw = await rawAllowed(args, ctx);
      const all = await deps.listSessions();
      const shown = all.filter((s) => !s.startedBy || owns(s.startedBy, ctx));
      const list = shown.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, args.limit || 20);
      const recordings = await Promise.all(list.map(async (s) => sessionSummary(s,
        await redactorFor(s, (s.hosts || []).map(h => ({ url: h.host })), raw, [], { summary: true }), { activeId: await summaryActiveId(s, ctx), now: now() })));
      return { recordings, hidden: all.length - shown.length, redacted: !raw };
    },

    async 'recording.get'(args, ctx) {
      const raw = await rawAllowed(args, ctx);
      const s = await resolveId(args.id, ctx);
      if (!raw && typedOverflow(s)) return overflowSummary(s, await deps.getTabs(s.id), ctx);
      const [allTabs, allSteps] = await Promise.all([deps.getTabs(s.id), args.steps === false || leftUnfinished(s) ? [] : deps.getSteps(s.id)]);
      const { tabs, steps } = withoutHiddenChat({ session: s, tabs: allTabs, steps: allSteps.filter(x => !isTerm(x)) });
      const R = await redactorFor(s, tabs, raw, steps, { names: args.steps !== false });
      const priv = raw ? () => false : privateTest(await deps.getSettings());
      const tabUrl = new Map(tabs.map((t) => [t.tabId, t.url || '']));
      steps.sort((a, b) => a.ts - b.ts);
      const limit = args.limit || 2000;
      const pageGap = taskPageGap(s, tabs, now());
      const activeId = await summaryActiveId(s, ctx);
      const out = { ...(leftUnfinished(s) && { notice: UNFINISHED + ' Its steps, titles and addresses are left out. ' + PERSON_ONLY }), recording: sessionSummary(s, R, { activeId, now: now(), steps: args.steps === false ? null : steps }), tabs: tabs.map((t) => tabSummary(leftUnfinished(s) ? { ...t, title: '', url: '' } : t, R, priv)), redacted: R.on,
        ...(pageGap && { pageGap }),
        ...(s.autopilot ? { autopilot: plain(s.autopilot) } : {}), ...(s.autoExport ? { autoExport: plain(s.autoExport) } : {}), ...stopped(s) };
      if (args.steps !== false) {
        out.steps = steps.filter(x => !studioOnly(x)).slice(0, limit).map((x) => stepSummary(x, R, s.startedAt, deps.textOf, { isPrivate: priv, tabUrl: tabUrl.get(x.tabId) || '', chatHidden: chatHidden(s) }));
        out.stepsTotal = steps.length;
        out.stepsTruncated = steps.length > limit;
      }
      Object.assign(out.recording, await taskTabCounts(s, tabs));
      return s.startedBy?.screen ? { ...out, ...await screenResult(s) } : out;
    },
    async 'recording.sop'(args, ctx) {
      await exportAllowed();
      const raw = await rawAllowed(args, ctx);
      const s = await resolveId(args.id, ctx);
      const dump = await deps.loadSession(s.id), covered = await coverOf(s, args);
      const R = await redactorFor(s, dump.tabs, raw, dump.steps, { covered });
      const markdown = await deps.buildSop(dump, { blur: !raw, covered, opts: R.opts || {}, isPrivate: raw ? null : privateTest(await deps.getSettings(), covered) });
      return { id: s.id, markdown: withTabNotice(markdown, await taskTabCounts(s, dump.tabs), !s.endedAt), redacted: !raw && covered };
    },

    async 'recording.skill'(args, ctx) {
      await exportAllowed();
      const s = await resolveId(args.id, ctx);
      if (isActive(s)) throw new AgentError('conflict', 'Stop the recording before exporting a skill.');
      const covered = await coverOf(s, args), skill = await deps.buildSkill(s.id, { covered });
      await exportAllowed();
      return { id: s.id, ...skill, redacted: covered };
    },

    async 'recording.export'(args, ctx) {
      await exportAllowed();
      const raw = await rawAllowed(args, ctx);
      const s = await resolveId(args.id, ctx);
      if (await isActive(s, ctx)) throw new AgentError('conflict', 'This recording is still running', 'Stop it first');
      // raw: the same file Studio's Library exports (no typed-echo tags or key, no settings), loaded once
      if (raw && s.settings?.recordCanvas) throw new AgentError('forbidden', 'Raw canvas export requires capture settings. Use the Studio Library export.');
      const dump = raw && deps.exportDump ? await deps.exportDump(s.id) : await deps.loadSession(s.id);
      if (raw) {
        const { typed, settings, chunkLayoutRevision, startedBy, ...session } = dump.session || {};
        if (startedBy) session.startedBy = publicOwner(startedBy);
        if (session.agents) session.agents = agentsOf(session);
        return { id: s.id, redacted: false, dump: Object.assign({}, dump, { session, steps: maskChat((dump.steps || []).filter(x => !studioOnly(x)), s) }) };
      }
      const R = await redactorFor(s, dump.tabs, false, dump.steps, { names: true });
      return { id: s.id, redacted: true, dump: projectDump(dump, { R }) };
    },

    async 'recording.handoff'(args, ctx) {
      if (ctx.via !== 'native') throw new AgentError('forbidden', 'HTML handoffs require the native bridge.');
      await exportAllowed();
      const s = await resolveId(args.id, ctx);
      if (isActive(s)) throw new AgentError('conflict', 'Stop the recording before exporting a handoff.');
      const covered = await coverOf(s, args), issue = covered && exportPrivacyIssue(s, { typed: await typedFor(s) });
      if (issue) throw refused(issue, s);
      return { id: s.id, html: await deps.buildHandoff(s.id, { covered }), redacted: covered };
    },

    async 'recording.delete'(args, ctx) {
      const s = await resolveId(args.id, ctx);
      if (await isActive(s, ctx)) throw new AgentError('conflict', 'Stop the recording before deleting it');
      if (s.keep && args.force !== true) throw new AgentError('conflict', 'This recording is marked Keep', 'Pass force: true to delete it anyway, or ask the person');
      const r = await deps.deleteSession(s.id);
      // deleted: the recording is gone; pending: stores that have not yet removed what they held for it (retried)
      return { id: s.id, deleted: true, freedBytes: (r && r.freedBytes) || 0, ...(r && r.pending?.length ? { pending: r.pending } : {}) };
    },

    async 'recording.keep'(args, ctx) {
      const s = await resolveId(args.id, ctx);
      const keep = args.keep !== false;
      await deps.keepSession(s.id, keep);
      return { id: s.id, keep };
    },

    async 'studio.open'(args, ctx) {
      let id = null;
      if (args.id || ctx.callerKey) id = (await resolveId(args.id, ctx)).id;
      const r = await deps.openStudio({ id, t: args.t });
      return { opened: true, id, view: id ? 'viewer' : 'library', url: (r && r.url) || null };
    },

    async 'video.export'(args, ctx) {
      if (plainConflict(args)) throw new AgentError('bad_request', 'Plain uses full length without zoom. Remove conflicting options or choose Guided.');
      videoTransport(ctx);
      await exportAllowed();
      if (args.id === 'latest') throw new AgentError('bad_request', 'For video, pass a recording id or omit it to select your own recording.');
      const s = await resolveId(args.id, ctx);
      if (await isActive(s, ctx)) throw new AgentError('conflict', 'Stop the recording before exporting a video.');
      const choices = videoChoices(args);
      try { return await (Object.keys(choices).length ? deps.exportVideo(s.id, ctx.signal, { choices }) : deps.exportVideo(s.id, ctx.signal)); }
      catch (e) {
        if (e instanceof AgentError && e.jobId) e.recordingId = s.id;
        throw e;
      }
    },

    async 'video.status'({ id, jobId }, ctx) {
      videoTransport(ctx);
      if (id === 'latest') throw new AgentError('bad_request', 'Video export status requires the original explicit recording id.');
      if (!validVideoJobId(jobId)) throw new AgentError('not_found', 'No deferred video job for this recording.');
      const s = await resolveId(id, ctx).catch((e) => {
        throw e instanceof AgentError && e.code === 'not_found' ? new AgentError('not_found', 'No deferred video job for this recording.') : e;
      });
      return deps.videoStatus(s.id, jobId);
    },

    async 'settings.get'() { return { settings: publicSettings(await deps.getSettings()) }; },

    async 'settings.set'(args) {
      const cur = await deps.getSettings();
      const next = JSON.parse(JSON.stringify(cur));
      const changed = [];
      for (const k of SETTABLE) {
        if (args[k] === undefined) continue;
        if (k === 'cleanup' || k === 'blur') next[k] = Object.assign({}, cur[k], args[k]);
        else next[k] = Array.isArray(args[k]) ? args[k].slice() : args[k];
        changed.push(k);
      }
      if (typeof args.blur?.enabled === 'boolean') next.blur.chosen = true;
      if (typeof args.blur?.amounts === 'boolean') next.studioAmounts = args.blur.amounts;
      if (!changed.length) throw new AgentError('bad_request', 'Nothing to change', 'Pass one or more of: ' + SETTABLE.join(', '));
      const P = deps.privacy;
      if (P) {
        for (const k of ['exclusions', 'strictSites', 'privateSites']) {
          if (args[k] === undefined) continue;
          const bad = args[k].filter((x) => !P.normalizePattern(x));
          if (bad.length) throw new AgentError('bad_request', k + ': not a site pattern: ' + bad.slice(0, 3).join(', '), 'Use patterns like "bank.com", "*.bank.com" or "bank.com/billing"');
          next[k] = [...new Set(args[k].map((x) => P.normalizePattern(x)))];
        }
        if (args.presets !== undefined) {
          const ids = new Set((P.PRESETS || []).map((x) => x.id));
          const bad = args.presets.filter((x) => !ids.has(x));
          if (bad.length) throw new AgentError('bad_request', 'presets: unknown list ' + bad.join(', '), 'Known lists: ' + [...ids].join(', '));
        }
      }
      const weaker = loosened(cur, next, P && P.normalizePattern ? (x) => P.normalizePattern(x) || x : undefined);
      if (weaker.length && !(await agentSettings()).allowLoosen) throw new AgentError('forbidden', 'This would weaken the person\'s privacy settings: ' + weaker.join(', '), LOOSEN_HINT);
      const saved = await deps.saveSettings(next);
      return { changed, settings: publicSettings(saved || next) };
    },

    async 'diagnostics.export'() { return deps.diagExport(); },

    async help() { return { protocol: PROTOCOL, commands: describeCommands() }; },
  };
  let person = null;
  Object.assign(H, mediaHandlers({ deps, resolveId, owns, agentSettings, redactorFor, coverOf, privateTest, screenResult, taskTabCounts, readable, person: (api) => { person = api; } }));

  async function startRecording(args, ctx) {
    // “Record this”: the task's claimed pages and, from the agent page only, video of the window that page is in.
    const ownWindow = args.screen === 'window' && ctx.via === 'page' && !!ctx.callerTab;
    if (args.workspace && (!ctx.callerKey || (args.screen && args.screen !== 'off' && !ownWindow) || args.follow || args.urls ||
        args.groupId != null || args.windowId != null || (args.scope && !['tab', 'tabs'].includes(args.scope)))) {
      throw new AgentError('bad_request', 'Workspace coverage requires a sessionKey and claimed task tabs only, with screen off or, from the agent page, video of its own window.');
    }
    if (args.name !== undefined && (!ctx.callerKey || !args.name.trim() || /[\x00-\x1f]/.test(args.name))) {
      throw new AgentError('bad_request', 'A named task needs a sessionKey and a nonempty single-line name.');
    }
    if (args.autopilot?.exportVideo || args.autopilot?.exportSop) {
      if (args.autopilot.exportVideo) videoTransport(ctx);
      await exportAllowed();
    }
    const autopilot = await resolveAutopilot(args.autopilot || {}, !!args.browserContext);
    let follow = null;
    if (args.follow) {
      const P = deps.privacy;
      const bad = P?.normalizePattern ? args.follow.filter((x) => !P.normalizePattern(x)) : [];
      if (bad.length) throw new AgentError('bad_request', 'follow: not a site pattern: ' + bad.slice(0, 3).join(', '), 'Use patterns like "mail.google.com" or "*.example.com/path".');
      follow = [...new Set(args.follow.map((x) => (P?.normalizePattern ? P.normalizePattern(x) : x)))];
    }
    // URL patterns admit tabs by rule, which only a keyed recording can do: the recording without a key holds tabs by id
    if (!ctx.callerKey && (args.urls || args.follow || args.scope === 'urls')) throw new AgentError('bad_request', 'URL patterns (urls, follow) need your own sessionKey.', 'Pass sessionKey, or open your pages through open and claim open tabs by id with tabs.add.');
    const st = await ownerState(ctx);
    if (st.recording) {
      checkScreen(st, args);
      return withWarning(await startResult(st, true, ctx), ctx);
    }
    if (!ctx.callerKey) requireUnambiguous((await deps.listSessions({ icons: false })).filter((s) => !s.endedAt), ctx);
    const tab = ctx.callerTab;
    const callerGroup = tab && Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null;
    const explicit = args.scope || (args.tabIds ? 'tabs' : args.urls ? 'urls' : args.groupId != null ? 'group' : args.windowId != null ? 'window' : null);
    // No scope, from any agent surface, with or without a key: the recording holds only what the caller claims
    // (open, tabs.add by id, tabs opened from a claimed tab). Never the calling tab's group, never all tabs: a
    // shared group or window also holds the person's own tabs. A tab's openerTabId is whichever tab was active
    // when it was made, not the tab that opened it, so it is never used either.
    const scope = explicit || 'claim';
    let groupId = args.groupId ?? null;
    let hint = null;
    if (scope === 'claim' && !ctx.opening) hint = ctx.coding
      ? 'Allow this client in Settings → Agent control to include its matching local task at Stop, even without a browser tab. Otherwise claim a tab within 2 minutes.'
      : ctx.asideTask && await deps.asideConsent?.() === true ? ASIDE_SCOPE_HINT : NO_SCOPE_HINT;
    // Every tab a start can name is open already, so it is somebody else's: only the calling agent page is the task's.
    const refuseOpen = (ids) => {
      if (!ctx.opening && ids.some((id) => id !== tab?.id)) throw new AgentError('not_yours', OPEN_TAB_MESSAGE, ctx.agent === 'aside' ? ASIDE_TAB_HINT : OPEN_TAB_HINT);
    };
    // "The active tab" is whatever the person is looking at.
    if (scope === 'tab' && !args.tabIds) throw new AgentError('bad_request', 'scope "tab" needs the tab id (tabIds) for an agent recording, and only the agent page can name its own.', OPEN_TAB_HINT);
    if (scope === 'group' && groupId == null) {
      if (callerGroup == null) throw new AgentError('bad_request', 'scope "group" needs groupId', 'Get group ids from tabs.list.');
      groupId = callerGroup;
    }
    const opts = {
      ...(args.name ? { name: args.name.trim() } : {}),
      ...(ctx.asideTask ? { asideTask: ctx.asideTask } : {}),
      ...(ctx.choiceValid ? { choiceValid: ctx.choiceValid } : {}),
      ...(ctx.coding ? { coding: ctx.coding } : {}),
      quality: args.quality, strict: args.strict,
      startedBy: { agent: ctx.agent, via: ctx.via, ...(ctx.callerKey ? { callerKey: ctx.callerKey } : { keyed: false }), ...(args.screen ? { screen: args.screen } : {}), ...(args.workspace && { workspace: true }) },
      ...(autopilot ? { autopilot } : {}),
      ...(tab ? { callerTab: tab } : {}),
      ...(follow ? { follow } : {}),
      ...(ctx.opening ? { opening: true } : {}),
    };
    if (scope === 'window') {
      if (args.tabIds || args.urls || args.groupId != null) throw new AgentError('bad_request', 'Window scope cannot be combined with tabIds, urls or groupId.', 'Choose one scope. Add other tabs you open after the start with tabs.add.');
      opts.scope = 'window';
      opts.windowId = args.windowId != null ? args.windowId : null;
    } else if (scope === 'tab') {
      opts.scope = 'tab';
      if (args.tabIds) {
        const open = (await deps.queryTabs()) || [];
        if (!open.some((t) => t.id === args.tabIds[0])) throw new AgentError('not_found', 'No open tab with id ' + args.tabIds[0], 'Get ids from tabs.list');
        refuseOpen([args.tabIds[0]]);
        opts.tabIds = [args.tabIds[0]];
      }
    } else if (scope === 'tabs' || scope === 'urls' || scope === 'group') {
      const open = (await deps.queryTabs()) || [];
      let ids;
      if (scope === 'tabs') {
        const want = args.tabIds;
        if (!want) throw new AgentError('bad_request', 'scope "tabs" needs tabIds', 'Get ids from tabs.list');
        const have = new Set(open.map((t) => t.id));
        const missing = want.filter((id) => !have.has(id));
        if (missing.length) throw new AgentError('not_found', 'No open tab with id ' + missing.join(', '), 'Get ids from tabs.list');
        ids = [...new Set(want)];
        refuseOpen(ids);
      } else if (scope === 'urls') {
        // URL patterns are a rule: they take tabs that open after the start, never tabs that are already open
        if (!args.urls) throw new AgentError('bad_request', 'scope "urls" needs urls');
        const P = deps.privacy;
        const bad = P?.normalizePattern ? args.urls.filter((x) => !P.normalizePattern(x)) : [];
        if (bad.length) throw new AgentError('bad_request', 'urls: not a site pattern: ' + bad.slice(0, 3).join(', '), 'Use patterns like "mail.google.com" or "*.example.com/path".');
        opts.follow = [...new Set([...(follow || []), ...args.urls.map((x) => (P?.normalizePattern ? P.normalizePattern(x) : x))])];
        opts.claimOnly = true;
        ids = [];
        if (open.some((t) => args.urls.some((p) => deps.matchUrl(t.url || t.pendingUrl || '', p)))) hint = OPEN_MATCH_HINT;
      } else {
        ids = open.filter((t) => t.groupId === groupId).map((t) => t.id);
        if (!ids.length) throw new AgentError('not_found', 'No open tab belongs to that group.', 'Get group ids from tabs.list.');
      }
      if (scope === 'group') { opts.scope = 'group'; opts.groupId = groupId; }
      else { opts.scope = 'tabs'; opts.tabIds = ids; }
    } else if (scope === 'claim') {
      opts.scope = 'tabs';
      opts.tabIds = [];
      opts.claimOnly = true;
    } else {
      opts.scope = 'all';
    }
    if (args.screen === 'window' && opts.tabIds?.length && args.windowId != null) opts.windowId = args.windowId;
    const state = await deps.start(opts);
    if (state?.code === 'upgrade-notice') throw new AgentError('forbidden', state.error);
    if (state?.code === 'needs-tab-id') throw new AgentError('bad_request', state.error || OPEN_TAB_MESSAGE, OPEN_TAB_HINT);
    if (state && state.code === 'no-eligible-tabs') throw new AgentError('not_found', state.error, 'Choose open web pages that are not excluded; see tabs.list');
    if (state?.code === 'conflict') throw new AgentError('conflict', state.error || 'Recording could not start.');
    if (!state || !state.recording) throw new AgentError('internal', (state && state.error) || 'Recording did not start');
    if (!owns(state.startedBy, ctx)) throw new AgentError('conflict', 'The recorder returned a different caller’s recording.');
    if (args.label && !state.reused) await deps.mark({ ...recorderTarget(state.sessionId, ctx), label: args.label }).catch(() => null);
    checkScreen(state, args);
    return withWarning({ ...await startResult(state, !!state.reused, ctx), ...(hint ? { hint } : {}) }, ctx);
  }

  // The browser's own record of the calling agent.html tab (sender.tab), never page-supplied arguments.
  function tabIdentity(t) {
    if (!t || !Number.isInteger(t.id)) return null;
    const int = (x) => (Number.isInteger(x) ? x : null);
    return { id: t.id, groupId: int(t.groupId) ?? -1, windowId: int(t.windowId), openerTabId: int(t.openerTabId) };
  }

  // Aside puts every task's tabs in one shared group: with two or more keyed recordings live, a web tab of the
  // calling page's group that no live agent recording holds is probably some task's unclaimed work. Tab ids only.
  async function unclaimedInGroup(ctx) {
    const g = ctx.callerTab?.groupId;
    if (ctx.via !== 'page' || !Number.isInteger(g) || g < 0) return [];
    const live = (await deps.listSessions({ icons: false })).filter((x) => !x.endedAt && x.startedBy);
    if (live.filter((x) => keyed(x.startedBy)).length < 2) return [];
    const held = new Set();
    // a tab the browser replaced (discard gives it a new id) keeps its row under the first id, later ids in aliases
    for (const x of live) for (const t of (await deps.getTabs(x.id)) || []) if (t.status !== 'closed') { held.add(t.tabId); for (const a of Array.isArray(t.aliases) ? t.aliases : []) held.add(a); }
    return ((await deps.queryTabs()) || []).filter((t) => t.groupId === g && /^https?:/.test(t.url || t.pendingUrl || '') && !held.has(t.id)).map((t) => t.id);
  }

  // A keyed call that names no agent (a later agent-page address, say) takes the name the key's recording was
  // started with, live first, else the latest. Ownership is by key, so the name is only a label.
  async function keyAgent(key, tag) {
    const mine = (await deps.listSessions({ icons: false })).filter((x) => x.startedBy && x.startedBy.agent && owns(x.startedBy, { callerKey: key, keyTag: tag }));
    mine.sort((a, b) => Number(!b.endedAt) - Number(!a.endedAt) || (b.startedAt || 0) - (a.startedAt || 0));
    return mine.length ? String(mine[0].startedBy.agent).slice(0, 60) : null;
  }

  // ctx.agent is set to the caller name used, for the bridge's "last command" record.
  async function handle(req, ctx = {}) {
    const t0 = now();
    const via = ['native', 'page', 'message', 'test'].includes(ctx.via) ? ctx.via : 'message';
    const reqId = req && typeof req === 'object' && (typeof req.id === 'string' || typeof req.id === 'number') ? req.id : null;
    const v = validateRequest(req);
    let agent = v.ok && typeof req.agent === 'string' ? req.agent.trim().slice(0, 60) || null : null;
    let res;
    if (!v.ok) res = fail(reqId, v.error.code, v.error.message, v.error.hint);
    else {
      try {
        if (Object.hasOwn(v.args, 'editHandle')) {
          if (!editJobs || !['native', 'page'].includes(via)) throw new AgentError('forbidden', 'Use the Offview bridge or agent page for this prompt.');
          const job = await editJobs.authorize(v.cmd, v.args);
          ctx.editFor = job.session.id;
          if (PAGE_CONTENT.has(v.cmd)) await readable(job.session);
          const { editHandle, ...args } = v.args;
          const result = await H[v.cmd](args, { via, agent, editJob: job, signal: ctx.signal });
          if (!result.saved) await job.verify();
          res = ok(reqId, result);
        } else {
          const a = await agentSettings();
          if (!a.enabled && v.cmd !== 'help') throw new AgentError('disabled', 'Agent control is off in Offview', 'The person can turn it on in Offview Settings > Agent control.');
          const callerTab = via === 'page' ? tabIdentity(ctx.callerTab) : null;
          const callerKey = v.args.sessionKey ?? null;
          const keyTag = callerKey && deps.keyTag ? await deps.keyTag(callerKey) : null;
          if (!agent && callerKey) agent = await keyAgent(callerKey, keyTag);
          if (!agent && via === 'page') agent = 'browser';
          res = ok(reqId, await H[v.cmd](v.args, { via, agent, callerKey, keyTag, callerTab, asideTask: ctx.asideTask, choiceValid: ctx.choiceValid, coding: ctx.coding, signal: ctx.signal, pageContent: PAGE_CONTENT.has(v.cmd) }));
        }
      } catch (e) {
        if (e instanceof AgentError) res = fail(reqId, e.code, e.message, e.hint,
          v.cmd === 'video.export' || v.cmd === 'video.status' ? e.omissions : null, v.cmd === 'video.export' ? e.jobId : null, v.cmd === 'video.export' ? e.recordingId : null);
        else res = fail(reqId, 'internal', (e && e.message) || String(e));
      }
    }
    if (!agent && via === 'page') agent = 'browser';
    ctx.agent = agent;
    try {
      const client = req && (req.client === 'cli' || req.client === 'mcp') ? req.client : null;
      deps.log('agent.cmd', { cmd: v.cmd || 'invalid', via, agent, ...(client ? { client } : {}), ok: res.ok, code: res.ok ? null : res.error.code, ms: now() - t0 });
    } catch (e) { /* logging never fails a command */ }
    return res;
  }

  // "offview cloud render": the same gates as any export of a recording ("Agents can export", and only a recording
  // this caller may name, by its sessionKey for a keyed task), checked before the original is reviewed or uploaded.
  // The upload itself still waits for the owner's approval in Offview (owner-render.js approveCloud).
  async function cloudAuthorize(req) {
    const agent = typeof req?.agent === 'string' ? req.agent.trim().slice(0, 60) || null : null;
    await exportAllowed();
    const callerKey = req?.args?.sessionKey ?? null;
    if (callerKey !== null && checkValue(keySchema, callerKey, 'sessionKey')) throw new AgentError('bad_request', 'Pass a valid sessionKey.');
    const keyTag = callerKey && deps.keyTag ? await deps.keyTag(callerKey) : null;
    const s = await resolveId(req?.args?.id, { agent, callerKey, keyTag, pageContent: true });
    if (isActive(s)) throw new AgentError('conflict', 'Stop the recording before rendering it in the cloud.');
    return s.id;
  }

  return { handle, handlers: H, person, cloudAuthorize };
}
