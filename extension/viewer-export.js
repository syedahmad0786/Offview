// Stepped export: verified DOM paint or restricted tab capture, then local video or SOP output.
import { TaskPicture } from './stage/task-picture.js';
import { HeldPages } from './stage/task-hold.js';
import { indexAgents, largeSpans, taskEnd, taskStop } from './core/task-lanes.js';
import { esc, fmtTime, fmtBytes, hostOf, neutralFileBase } from './core/format.js';
import { icon } from './ui/icons.js';
import { modelOpts, redactHtml, redactPlain } from './ui/mask.js';
import { capturedPictures, exportPrivacyIssue, pageOnlyVideo, typedOverflow } from './core/export-privacy.js';
import { agentAmounts, blurLabels, editableBlur, fieldsAsTyped, exportBlurred, handHidden, mediaKey, recordingBlur, studioBlur, studioPageOptions, studioVideoSettings, uncovered } from './core/studio-page.js';
import { projectVideoEvents } from './handoff/model.js';
import { pageOnlyModel } from './core/media-timeline.js';
import { plainRange, plainUnavailable } from './core/plain-video.js';
import { CHAT_TAB, chatLane } from './core/chat-lane.js';
import { isTerminalTab } from './core/terminal.js';
import { indexEvents, safePath } from './core/export-index.js';
import { SURFACE_LABEL, cleanChat, cleanFileName, chatMessages, chatSubtitles, subtitleName, laneNumber, cleanFrameTime, laneTime, cleanIndex, cleanLanes, cleanReview, cleanScenePlan, laneSurface, sameReview } from './core/clean-export.js';
import { sourceTime } from './core/edit-list.js';
import { reloadWindow, validLanding } from './media/page-time.js';
import { sopSteps, buildSopMarkdown } from './core/sop.js';
import { studioSopOptions } from './core/names.js';
import { EV, MI, SRC, stepText, upperBound, urlAt, privateModel } from './core/session.js';
import { REPLAY_WINDOW_MS } from './core/replay-window.js';
import { picturesIn } from './stage/replay-scroll.js';
import { makeZipBlob, blobEntry } from './core/zip.js';
import { exportSkill } from './viewer-skill.js';
import { voicePicker, prepareNarration } from './viewer-narration.js';
import { pictureFrame } from './core/narration.js';
import { actedTabIds, chapterList, excludeVideoLanes, heldFrames, pageChanges, selectVideoModel, withoutFailedPages, videoActivity } from './core/export-scenes.js';
import { blankMs, failedMs } from './core/lane-health.js';
import { EncoderError, canvasFrame, detachVideoOutput, encoderLike, exportJobKey, openAvcSpool, openVideoSpool, MAX_VIDEO_WRITE } from './core/video-spool.js';
import { checkVideoSpoolOwner, videoSpoolOwner, withVideoSpoolOwner } from './core/video-spool-files.js';
import { offerVideoSave } from './core/video-delivery.js';
import { isReplayOffline } from './stage/replay-policy.js';
import { recordedCanvasPng } from './stage/replay-canvas.js';
import { unbuiltCanvas } from './stage/replay-unbuilt.js';
import { railTailFromPlan } from './stage/chat-rail.js';
import { saidModel, hasTaskChat, taskActions, codingOnly, codingRow } from './core/conversation.js';
import { recordedEnd } from './core/recording-end.js';
import { asideFrame, hideHome } from './core/aside-display.js';
import { sameVerifiedFrame, watchReplayPaint } from './core/verified-frame.js';
import { HOLD_MS } from './core/tab-video.js';
import { realCopy } from './screen/copy.js';
import { screenDB } from './screen/replayer.js';
import { automaticScreen, frozenAt, hasScreenFrame, walkthroughScreens, withTabVideoLanes, withoutScreens } from './core/screen-model.js';
import { modelWindowReceipt } from './core/window-coverage.js';
import { activeBoxes, containFit, drawBoxes, sanitizeBoxes } from './core/screen-blur.js';
import { canRetryVisible, reportAgentVideoResult, videoOmissions } from './core/video-omissions.js';
import { observeStudioPaint } from './core/studio-paint-signal.js';
import { faviconHtml } from './stage/stage.js';
import { cutFromPrefs, cutOf, cutSummary } from './core/export-cut.js';
import { ownCard, scenePlanOf, spanTime, storyAsk, storyTabs, wantsStory, withStory } from './core/walkthrough-plan.js';
import { FRAME_CHARS, filmLog, videoForClips } from './core/film-video.js';
import { hideTurned } from './stage/replay-backs.js';
import { chooseLength, lengthChoice, lengthEstimator, lengthLine, videoJob } from './core/export-length.js';
import { buildHandoff } from './handoff/export.js';

// Upper bounds for every wait (ms). Tests may lower them through this object.
export const LIMITS = {
  launchMs: 15000,
  launchFirstMs: 7000,
  studioFocusMs: 2000,
  studioSettleMs: 750,
  studioRecoveryMs: 5500,
  promptMs: 4000, // share prompt: after this the tab is brought to the front
  permissionMs: 60000, // ... and after this the export gives up
  setupMs: 5000, // capture restriction, constraints, video start, window state
  readyMs: 3000, // replayers of the visible tiles mounted (and blur attached)
  tabPictureMs: 15000, // the tabs' real pictures of this moment, read and decoded
  buildMs: 1000, // the first page of a new replayer; after that the picture is taken as it is
  decoderMs: 30000, // the hidden page that decodes pictures: its start, and one picture; it is replaced every few pictures
  decoderTries: 3, // ... and after so many late ones in a row the export ends
  screenTries: 3, // a screen lane that has not drawn exactly T is asked again this many times, then the export fails
  scanMs: 10000, // the blur scan of one frame standing still for this long; a page that cannot be checked is never shown
  settleMs: 120000, // a scan that goes on, on a busy computer or a page that keeps changing, is waited for this long
  frameMs: 1000, // the capture delivering the frame just drawn
  encodeMs: 8000, // encoder queue draining, screenshot PNG encoding
  finishMs: 30000, // encoder flush and MP4 finalisation
  watchdogMs: 20000, // no finished frame or step for this long aborts the export
};
const MARK = 32;
const MARK_CELL = MARK / 4;
const TIMEOUT = Symbol('timeout');

// Cancel discards. An explicit Stop and save may deliver verified frames; capture or privacy failures cannot.
class Stop extends Error {
  constructor(kind, message) { super(message || kind); this.kind = kind; }
}
const asStop = (e) => (e instanceof Stop ? e : new Stop('error', (e && e.message) || String(e)));

const FORMATS = {
  '16x9': { W: 1920, H: 1080, label: 'Landscape', sub: '1920 × 1080', ic: 'monitor', unit: 1.5 },
  '9x16': { W: 1080, H: 1920, label: 'Vertical', sub: '1080 × 1920', ic: 'smartphone', unit: 1.9 },
};
const SOP_FMT = { W: 1600, H: 900, unit: 1.2 };
const DEFAULTS = { kind: 'video', format: '16x9', range: 'all', speed: 1, fps: 15, captions: true, camera: true, trail: true, cut: 'walkthrough', skip: true, layout: 'director', shots: true, notes: true, includeFailed: false };
const MAX_GRID_TABS = 9;

export function pickMime() {
  const c = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.4d0028', 'video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return c.find((m) => globalThis.MediaRecorder && MediaRecorder.isTypeSupported(m)) || 'video/webm';
}

// Every tab's own video as a lane, without the pages the person excluded, also where that was after the recording.
function filmLanes(state, model) {
  const by = globalThis.ABX?.privacy?.excludedBy;
  return withTabVideoLanes(model, url => !!url && !!(by?.(url, state.settings) || by?.(url, model.session?.settings)));
}

// "Blur all text on this site": exports hide every text node and image of private-site pages and say
// only what kind of step happened there, unless the export dialog's "Show text on private sites" is ticked.
const privCache = new WeakMap();
function isPrivateUrl(state, url, settings = state.settings) {
  const P = globalThis.ABX && ABX.privacy;
  if (!P || !P.privateFor || !url || !settings) return false;
  let c = privCache.get(settings);
  if (!c) { c = new Map(); privCache.set(settings, c); }
  let v = c.get(url);
  if (v === undefined) { v = !!P.privateFor(url, settings); if (c.size < 5000) c.set(url, v); }
  return v;
}
function privateTabCount(state) {
  return state.model.tabs.filter((t) => [t.url, t.firstUrl, ...t.navs.map((n) => n.url)].some((u) => isPrivateUrl(state, u))).length;
}
export function exportModel(state, showPrivate, includeScreens = true) {
  const m = includeScreens ? state.model : withoutScreens(state.model);
  return showPrivate ? m : privateModel(m, (u) => isPrivateUrl(state, u));
}

// Export file names say when the recording was made, never what it showed: a recording's name comes from its pages
// (a store, a preview address, a person) and a file name travels further than the file.
export function fileBase(state) {
  return neutralFileBase(state.model.session?.startedAt);
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function plainSelected(state, model) {
  return (state.prefs?.['presentation:' + model.session.id] ?? model.session.autopilot?.videoPresentation) === 'plain';
}

function plainVideo(model, fps = 15) {
  return { kind: 'video', presentation: 'plain', format: '16x9', fps, layout: 'director', cut: 'full', range: plainRange(model),
    tabIds: model.tabs.map(t => t.tabId), speed: 1, skip: false, camera: false, trail: false, captions: false, notes: false,
    titleCard: false, separate: false, includeFailed: false, includeScreens: false, unblurred: false, showPrivate: false };
}

// Clean: one MP4 per lane, each on its own clock from its first picture to its end, packed in one ZIP with index.json.
// Hidden and removed lanes are left out (and listed); they never stop the other lanes.
export function cleanVideo(model, fps = 15, hidden = [], screens = true, chat = true, tabVideo = true, marked = [], tasks = true) {
  const { lanes, skipped } = cleanLanes(model, { hidden, screens, chat, tabVideo, marked, tasks });
  if (!lanes.length) return null;
  return { kind: 'video', presentation: 'plain', clean: true, format: '16x9', fps: fps === 30 ? 30 : 15, layout: 'director', cut: 'full',
    range: { from: Math.min(...lanes.map(l => l.from)), to: Math.max(...lanes.map(l => l.to)) }, lanes, skippedLanes: skipped,
    tabIds: lanes.flatMap(laneTabs), speed: 1, skip: false, camera: false, trail: false, captions: false, notes: false,
    titleCard: false, separate: true, includeFailed: true, includeScreens: lanes.some(l => l.kind === 'window' || l.real != null), unblurred: false, showPrivate: false };
}
// A tab and the lane that holds its own video, if that is part of the file.
const laneTabs = lane => [lane.tabId, lane.real].filter(id => id != null);
// Keeps one lane of a clean batch, for an export job that makes one file at a time (agent/jobs.mjs). batch: all the
// lanes, which the index names each other by.
function oneLane(job, index) {
  const lane = job.lanes[index];
  Object.assign(job, { batch: job.lanes, lanes: [lane], skippedLanes: [], tabIds: lane.kind === 'task' ? job.tabIds : laneTabs(lane), range: { from: lane.from, to: lane.to }, includeScreens: lane.kind === 'window' || lane.real != null });
}
// Task: the Task view (stage/task-view.js) as one video, from the start of the recording to its end:
// without its waits (core/task-waits.js), or whole.
// Raw window video is left out; hidden tabs are too.
function taskVideo(model, fps = 15, hidden = [], whole = false) {
  const out = new Set(hidden), tabs = model.tabs.filter(t => t.kind !== 'screen' && !t.emptyReplay && !t.errorOnly && !out.has(t.tabId));
  if (!tabs.length || !(model.end > model.start)) return null;
  return { kind: 'video', presentation: 'task', whole, format: '16x9', fps: fps === 30 ? 30 : 15, layout: 'task', cut: 'full', range: { from: model.start, to: Math.min(taskEnd(taskStop(model), model.said || model.chat), model.session?.trim?.to ?? Infinity) },
    tabIds: tabs.map(t => t.tabId), speed: 1, skip: false, camera: false, trail: false, captions: false, notes: false,
    titleCard: false, separate: false, includeFailed: true, includeScreens: false, unblurred: false, showPrivate: false };
}
// The frame rate that matches the recorded window video where there is one: 30 when a lane was captured at 24 fps or more.
export function cleanFps(model, fallback = 15) {
  const rates = model.tabs.filter(t => t.kind === 'screen' && t.screen?.frames > 1 && t.end > t.start)
    .map(t => (t.screen.frames - 1) * 1000 / ((t.screen.lastFrameAt ?? t.end) - (t.screen.firstFrameAt ?? t.start)));
  if (!rates.length) return fallback === 30 ? 30 : 15;
  return Math.max(...rates) >= 24 ? 30 : 15;
}

function plainError(state, model, hidden, fps) {
  if (hidden.length || state.removedLanes?.size) return 'Some tabs are hidden. Review them in Guided before exporting the full recording.';
  const reason = plainUnavailable(model);
  if (reason) return reason;
  const plan = scenePlanOf(model, plainVideo(model, fps));
  if (plan.skippedMs || model.tabs.some(t => !plan.scenes.some(s => s.tabId === t.tabId))) return 'Plain cannot show all captured pages on one clock. Review the tabs in Guided.';
  return '';
}

// The one-click "Export video" (Library card, control panel): the Export dialog's video job as it first opens, in
// landscape, with no dialog. Same lanes (hidden tabs, blank lanes and screen video left out), range and privacy.
export function defaultVideoJob(state, h) {
  const source = h.exportSnapshot ? { ...state, ...h.exportSnapshot } : state;
  const m = withoutScreens(excludeVideoLanes(source.model, state.removedLanes));
  const recordingId = state.sessionId || m.session?.id;
  const hidden = recordingId ? state.prefs?.['exportHidden:' + recordingId] || [] : [];
  if (plainSelected(state, m)) return plainError(state, m, hidden, state.prefs?.export?.fps) ? null : plainVideo(m, state.prefs?.export?.fps);
  const activity = videoActivity(m);
  const tabIds = actedTabIds(m, hidden, activity);
  if (!tabIds.length && !(codingOnly(m) && state.settings?.chatInVideo !== false)) return null;
  const saved = state.prefs?.export;
  const job = videoJob(m, { ...DEFAULTS, ...saved, cut: cutFromPrefs(saved), range: 'all', titleCard: false }, { selected: new Set(tabIds), activity });
  return {
    ...job, kind: 'video', format: '16x9', separate: false, unblurred: false, showPrivate: false, includeScreens: false, left: hidden,
    blankMs: m.tabs.reduce((ms, t) => ms + (tabIds.includes(t.tabId) ? blankMs(t, job.range) : 0), 0),
    failedMs: m.tabs.reduce((ms, t) => ms + (tabIds.includes(t.tabId) ? failedMs(t, job.range) : 0), 0),
  };
}

// Offview's walkthrough for a video job: the cut an agent's stop --export walkthrough gets for this
// recording, asked from the worker, so Studio's Walkthrough is the same video. null when the job is not a
// walkthrough, or when the worker has none for this recording: Studio's own cut is used then.
const STORY_WAIT_MS = 30000;
export async function walkthroughAnswer(state, job) {
  const id = state.sessionId || state.model?.session?.id;
  if (job.includeScreens || !wantsStory(job) || !id || !globalThis.chrome?.runtime?.sendMessage) return { story: null, simple: null };
  try {
    // (a lane the person removed from this Studio view is not in the export's model: it is left out of the cut too)
    const ask = storyAsk({ ...job, left: [...(job.left || []), ...[...(state.removedLanes || [])].filter(Number.isSafeInteger)] });
    let late;
    const r = await Promise.race([chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'walkthrough', id, ...ask, ...(job.recorded ? { recorded: true } : {}), ...(job.agentFilm ? { agentFilm: true } : {}) }), new Promise((resolve) => { late = setTimeout(resolve, STORY_WAIT_MS, { simple: 'timeout' }); })]).finally(() => clearTimeout(late));
    return r?.ok && r.story ? { story: r.story, simple: null } : { story: null, simple: r?.partial ? 'long' : r?.simple || (r ? 'none' : 'worker') };
  } catch { return { story: null, simple: 'worker' }; }
}
export const walkthroughStory = async (state, job) => (await walkthroughAnswer(state, job)).story;

// Working out the video of a long recording takes up to half a minute. It is said at once, and until then Export does
// nothing else. Resolves to false when the person cancelled.
async function whilePreparing(state, work) {
  const bar = preparingBar('Preparing the video. A long recording can take half a minute.');
  state.exporting = true;
  try { return await Promise.race([work.then(() => true), new Promise(resolve => { bar.cancel.onclick = () => resolve(false); })]); }
  finally { state.exporting = false; bar.root.remove(); }
}
export function preparingBar(text) {
  const bar = buildViewerBar({ kind: 'video' });
  bar.root.querySelector('.xbar-head b').textContent = 'Preparing export';
  for (const el of [bar.root.querySelector('.xbar-where'), bar.bar.parentElement, bar.show, bar.finish, bar.retry]) el.remove();
  bar.status.textContent = text;
  return bar;
}

export function startDefaultVideo(state, h) {
  const job = defaultVideoJob(state, h);
  if (!job) { h.toast('No active, non-hidden page tabs to export. Open Export to choose pages or review screen video.', 'triangle-alert'); return false; }
  const session = h.exportSnapshot?.model.session || state.model.session;
  Object.assign(job, withBlur(state, session, job, studioBlur(state, session)));
  const story = walkthroughStory(state, job);
  whilePreparing(state, story).then(async (go) => { if (go && !state.disposed) startExportWindow(state, h, withStory(job, await story)); });
  return true;
}

// The person's choice for one export. Without blur the tabs show their real video, and what was hidden by hand stays
// hidden: a tab that has some of it shows its rebuilt page.
function withBlur(state, session, job, blur) {
  const hand = handHidden(state.settings, session);
  return { unblurred: !blur && !hand.any, handOnly: !blur && hand.any, ...(!blur && job.kind === 'video' && !job.clean && !job.includeScreens && { withVideo: true }) };
}
// Whether a tab's own video must stay out of an export without blur: something hidden by hand, or a private site.
function videoHides(state, job, tabId) {
  if (handHidden(state.settings, state.model.session).hides(tabId)) return true;
  const tab = !job.showPrivate && state.model.tabs.find(t => t.tabId === tabId);
  return !!tab && [tab.url, tab.firstUrl, ...tab.navs.map(n => n.url)].some(u => isPrivateUrl(state, u, job.studioPages));
}

// A subagent's title as its file and the index say it: under the export's own blur.
const laneTitle = (lane, clean) => lane.title && clean(lane.title);
// The site of a lane as it may be named: null for a window, and changed where the site itself is private.
function laneHost(state, lane, tab, formatSite, settings = state.settings) {
  const url = tab?.firstUrl || tab?.url || '';
  return lane.kind === 'window' || !tab ? null : url && isPrivateUrl(state, url, settings) ? 'private site' : formatSite(hostOf(url) || '');
}

// What a person hid by hand in this recording. pages: something is marked, so pages keep that part of the blur. words: a
// marked word can stand on any page. tabs: those whose own video would show something hidden, because video has no blur.
// settings: private sites are the ones the person listed, and the suggested ones only where Studio covers them.
function hiddenByHand(state, model, session, blur, settings) {
  const nodes = session?.blurNodes || [];
  const words = !!state.settings?.blur?.terms?.length || blur.overrides.some(o => o[1] === true) || nodes.some(n => (typeof n?.text === 'string' && n.text.trim().length >= 2) || n?.words?.length);
  const tabs = model.tabs.filter(t => t.kind !== 'screen' && (words || nodes.some(n => n.tabId === t.tabId) ||
    [t.url, t.firstUrl, ...t.navs.map(n => n.url)].some(u => isPrivateUrl(state, u, settings)))).map(t => t.tabId);
  return { pages: words || nodes.length > 0, words, tabs };
}

// The walkthrough an agent's command makes (agent/jobs.mjs), with the tabs' real video: the cut the worker has for it, the
// same choices as agent/media-router.js media.direct, and the video only in the clips it is right for (core/film-video.js).
// settings: as the export itself has them without blur (startOwnerClean's listed).
// -> { job, model, real, clips }, or null when there is no such cut or no clip that real video could show.
async function realWalkthrough(state, model, { hidden, fps, blur, settings }) {
  const pages = withoutScreens(model), activity = videoActivity(pages), tabIds = actedTabIds(pages, hidden, activity);
  if (!tabIds.length) return null;
  const recorded = hasTaskChat(pages.chat);
  let job = videoJob(pages, { ...DEFAULTS, fps, cut: 'walkthrough', includeScreens: false, titleCard: false, separate: false, left: hidden, camera: !recorded }, { selected: new Set(tabIds), activity });
  if (recorded) Object.assign(job, { recorded, captions: false, range: { from: pages.start, to: pages.end } });
  job.agentFilm = true;
  const story = await walkthroughStory(state, job);
  if (!story) return null;
  job = Object.assign(withStory(job, story), blur, { withVideo: true });
  const tabOf = new Map(story.lanes.map(l => [l.lane, l.tabId])), clips = story.items.filter(it => it.kind === 'clip').map(it => ({ tabId: tabOf.get(it.lane), from: story.start + it.from, to: story.start + it.to }));
  const made = videoForClips(model.tabs, clips, pageChanges(pages), tabId => !videoHides({ ...state, settings }, job, tabId));
  return made.real ? { job, model: { ...model, tabs: made.tabs }, real: made.real, clips: made.clips } : null;
}

// The owner's clean export from the CLI or MCP (offview video ID --clean --per-lane): the worker opened this Studio tab
// with a one-time token after the owner approved; it hands the clean batch to the background queue and reports the job.
export async function startOwnerClean(state, h, token) {
  const tell = (m) => chrome.runtime.sendMessage({ ownerClean: 'started', token, ...m }).catch(() => null);
  const claim = await chrome.runtime.sendMessage({ ownerClean: 'claim', token }).catch(() => null);
  if (!claim?.ok) return;
  const source = h.exportSnapshot ? { ...state, ...h.exportSnapshot } : state;
  const m = filmLanes(state, excludeVideoLanes(source.model, state.removedLanes));
  const hidden = state.sessionId ? state.prefs?.['exportHidden:' + state.sessionId] || [] : [];
  const chatIn = state.settings?.chatInVideo !== false;
  const session = h.exportSnapshot?.model.session || state.model.session;
  const blur = editableBlur(session) ? recordingBlur(state.settings, session) : null;
  // Video of a tab or a window cannot be blurred. A tab's own video is part of the export only when blur is off for
  // this recording and nobody asked for a blurred copy (claim.blurred), or when the caller asked for one without
  // (claim.unblurred). A window's is, too, when no person looks at the
  // export before it is made. What the person hid by hand stays hidden without blur as well.
  const tabVideo = !!blur && (claim.unblurred === true || !exportBlurred(state.settings, session, claim.blurred));
  const listed = tabVideo && !state.privateView ? { ...state.settings, privateSuggested: false } : state.settings;
  const byHand = tabVideo ? hiddenByHand(state, m, session, blur, listed) : { pages: false, words: false, tabs: [] };
  const screens = tabVideo && !byHand.words || !claim.unattended;
  const { tabs } = m, fps = claim.fps || cleanFps({ ...m, tabs: tabs.filter(t => t.kind !== 'screen' || (t.of == null ? screens : tabVideo)) }, state.prefs?.export?.fps);
  // the walkthrough as one video (agent/jobs.mjs): Studio's own, with the real video of the tabs
  if (claim.film) {
    let film = null;
    try { film = tabVideo && await realWalkthrough(state, m, { hidden, fps: claim.fps === 30 ? 30 : 15, blur: { unblurred: !byHand.pages, handOnly: byHand.pages }, settings: listed }); }
    catch (e) { console.error(e); await tell({ message: 'Studio could not prepare the walkthrough.' }); return; }
    if (!film) { await tell({ message: 'No real video of the tabs fits this walkthrough.' }); return; }
    await start(film.job, undefined, { ...h, exportSnapshot: { ...h.exportSnapshot, model: film.model } }, { real: film.real, clips: film.clips });
    return;
  }
  const make = () => {
    const made = cleanVideo(m, fps, hidden, screens, chatIn, tabVideo, byHand.tabs);
    return made && Object.assign(made, blur && { unblurred: tabVideo && !byHand.pages, handOnly: byHand.pages, covered: !!claim.blurred });
  };
  const job = make();
  // what the owner reviews (claim.phase 'plan') and, once approved, must still be exactly what is rendered
  const { lanes, skipped } = job ? { lanes: job.lanes, skipped: job.skippedLanes } : cleanLanes(m, { hidden, screens, chat: chatIn, tabVideo, marked: byHand.tabs, tasks: true });
  const review = cleanReview({ model: m, session, fps: job?.fps ?? (fps === 30 ? 30 : 15), lanes, skipped, blur, boxes: sanitizeBoxes(session?.screenBlur) });
  // the names the files will have, so that one that cannot be made can be named
  if (claim.unattended && blur) {
    const opts = job?.unblurred ? uncovered(h.blurOpts()) : studioPageOptions(h.blurOpts(), state.settings, session);
    lanes.forEach((lane, i) => {
      const tab = m.tabs.find(t => t.tabId === lane.tabId), host = laneHost(state, lane, tab, site => redactPlain(site, opts), listed);
      review.lanes[i].file = cleanFileName(laneNumber(lanes, i) - 1, { ...lane, title: laneTitle(lane, text => redactPlain(hideHome(text), opts)), surface: laneSurface(tab), unblurred: tabVideo || lane.kind === 'window' },
        host === hostOf(tab?.firstUrl || tab?.url || '') ? host : '');
    });
  }
  if (claim.phase !== 'run') await chrome.runtime.sendMessage({ ownerClean: 'plan', token, review }).catch(() => null);
  if (claim.phase === 'plan') return;
  if (claim.phase === 'run' && !sameReview(claim.review, review)) {
    await tell({ changed: true, message: 'This recording’s lanes, masks or blur changed after you approved the export. Run the command again to review it.' });
    return;
  }
  if (!job) { await tell({ message: 'No lane has recorded pictures to export.' }); return; }
  async function start(one, lane, host = h, more = {}) {
    if (lane !== undefined) oneLane(one, lane);
    window.__abxLastExport = null;
    if (claim.unattended) one.agentJob = true;
    startExportWindow(state, host, one);
    const until = performance.now() + 60000;
    while (performance.now() < until && !state.disposed) {
      const x = window.__abxLastExport;
      if (x?.job) return tell({ job: x.job, ...more }); // a short one can already be over
      if (x?.status) break;
      await new Promise(r => setTimeout(r, 200));
    }
    return tell({ message: window.__abxLastExport?.message || 'The clean export needs Offline replay and a browser with WebCodecs.' });
  }
  if (claim.phase === 'run') { await start(job, claim.lane); return; }
  // an export job: this page stays open and starts the lanes it is asked for, until it is told to stop
  for (let next; (next = await chrome.runtime.sendMessage({ ownerClean: 'next', token }).catch(() => null))?.ok && !state.disposed;) await start(make(), next.lane);
  // the worker closes this tab; if it restarted meanwhile, nobody else would
  chrome.tabs.getCurrent().then(tab => chrome.tabs.remove(tab.id)).catch(() => {});
}

// The Export tab of Studio's inspector: every choice the Export dialog held, in the right-hand
// column, sized to fit it without scrolling. The look of the video (captions bar, camera zoom, cursor trail, title
// cards) is the Style tab's: h.style() reads it, h.refresh() is called when it changes. The tabs list and the privacy
// block fold to one line when the column is too short for them; the summary card and its button always show.
// h.pane is the tab panel, h.close() closes the tab, h.setFormat(f) saves the shape the header also shows.
export function openExportPane(state, h) {
  const source = h.exportSnapshot ? { ...state, ...h.exportSnapshot } : state;
  const prefs = { ...DEFAULTS, ...state.prefs?.export, cut: cutFromPrefs(state.prefs?.export), layout: 'director', separate: false, ...h.style() };
  const recordingId = state.sessionId || source.model.session?.id;
  const hiddenKey = recordingId ? 'exportHidden:' + recordingId : null;
  const hidden = new Set(hiddenKey ? state.prefs?.[hiddenKey] : []);
  let plain = !state.sel && plainSelected(state, source.model);
  let clean = !state.sel && recordingId && state.prefs?.['presentation:' + recordingId] === 'clean';
  // The Task view on screen is what a video is expected to show, unless another choice was made for this recording.
  const chosen = state.prefs?.['presentation:' + recordingId];
  let task = !state.sel && recordingId && (chosen ? chosen === 'task' : state.mode === 'task');
  if (task) plain = false;
  let cleanWindows = true, cleanTasks = true, taskWhole = false;
  if (state.sel) prefs.range = 'sel'; else if (prefs.range === 'sel') prefs.range = 'all';
  const d = h.pane;
  const narration = voicePicker((control, reveal) => {
    rerender(control);
    if (reveal) d.querySelector('.xd-voice')?.scrollIntoView({ block: 'nearest' });
  }, h.toast);
  // A fold the person opened or closed stays so; null folds by itself when the column is too short.
  const fold = { tabs: null, privacy: null };
  let cloudPaired = false;
  chrome.runtime?.sendMessage?.({ cmd: 'cloud', op: 'status' }).then(r => {
    if (r?.origin && r.render !== false && !cloudPaired && !state.disposed) { cloudPaired = true; rerender(); }
  }, () => {});
  const layer = editableBlur(source.model.session) ? recordingBlur(state.settings, source.model.session) : null;
  let unblurred = !studioBlur(state, source.model.session);
  let showPrivate = false; // never remembered
  let includeScreens = false;
  let writingSkill = false;
  let writing = false;
  const nBoxes = source.model.session?.screenBlur?.length || 0;
  const capture = modelWindowReceipt(source.model);
  const stories = new Map();
  const unticked = new Set(); // tabs the person took out of this video by hand
  const ticked = new Set();   // tabs the person ticked by hand: the walkthrough shows each at least once
  let m, sopSource, activity, active, selected, pageIds, nScreen, nPrivate, estimate;
  const syncLanes = () => {
    m = excludeVideoLanes(source.model, state.removedLanes);
    sopSource = { ...source, model: m };
    const pages = withoutScreens(m);
    pageIds = new Set(pages.tabs.map(t => t.tabId));
    nScreen = m.tabs.length - pages.tabs.length;
    nPrivate = privateTabCount(sopSource);
    activity = videoActivity(pages);
    active = new Set(actedTabIds(pages, [], activity));
    selected = new Set(m.tabs.filter(t => t.kind === 'screen' ? includeScreens && selected?.has(t.tabId)
      : !hidden.has(t.tabId) && !unticked.has(t.tabId) && (active.has(t.tabId) || ticked.has(t.tabId))).map(t => t.tabId));
    if (!nScreen) includeScreens = false;
    stories.clear();
    estimate = lengthEstimator(m);
  };
  syncLanes();
  const exportingScreens = () => includeScreens && (prefs.kind === 'sop' || m.tabs.some(t => t.kind === 'screen' && selected.has(t.tabId)));
  const ctx = () => ({ sel: state.sel, selected, activity });
  const rangeOf = (p) => (p.kind === 'video' ? videoJob(m, p, ctx()).range : p.range === 'sel' && state.sel ? state.sel : { from: m.playStart, to: m.end });
  const blankOf = t => blankMs(t, rangeOf(prefs));
  const selectedBlank = () => m.tabs.reduce((ms, t) => ms + (selected.has(t.tabId) ? blankOf(t) : 0), 0);
  // Pages that failed to load: out of the default video and SOP, never silently (the dialog and the toast say how much).
  let includeFailed = false;
  const failedOf = t => failedMs(t, rangeOf(prefs));
  const failedTotal = () => prefs.kind === 'video' ? m.tabs.reduce((ms, t) => ms + (selected.has(t.tabId) ? failedOf(t) : 0), 0)
    : m.tabs.reduce((ms, t) => ms + (t.kind === 'screen' ? 0 : failedOf(t)), 0);
  const failedBlock = () => {
    const ms = failedTotal();
    if (!ms) return '';
    const what = prefs.kind === 'video' ? 'video' : 'SOP';
    return `<div class="xd-failed"><p class="xd-tabs-note xd-blank-note">${icon('triangle-alert', 14)}${includeFailed
      ? `The ${what} includes ${fmtTime(ms)} of pages that failed to load. They are exported as recorded.`
      : `Pages that failed to load (${fmtTime(ms)}${prefs.kind === 'video' && selected.size > 1 ? ' across the selected tabs' : ''}) are left out of the ${what}.`}</p>
      <label class="xd-unblur"><input type="checkbox" id="xdFailed" ${includeFailed ? 'checked' : ''}> Include pages that failed to load</label></div>`;
  };
  // Pages whose stylesheets the recording does not have: exported as recorded, and said.
  const plainCount = () => m.tabs.filter((t) => t.kind !== 'screen' && t.stylesMissing > 0 && (prefs.kind !== 'video' || selected.has(t.tabId))).length;
  const plainNote = () => {
    const n = plainCount();
    return n ? `<p class="xd-tabs-note xd-blank-note xd-styles-note">${icon('triangle-alert', 14)}${n === 1 ? 'One tab is' : n + ' tabs are'} missing some page styles and can look plainer than the page did.</p>` : '';
  };
  const directorLayout = () => prefs.format === '9x16' || prefs.layout === 'director';
  // The video job of a set of choices, and what each Length choice yields (core/export-length.js).
  // Length Walkthrough is Offview's cut, asked from the worker once per set of choices that change it; until it
  // answers (and when it has none) the line shows Studio's own cut.
  const leftOut = () => [...new Set([...hidden, ...unticked, ...[...active].filter((id) => !selected.has(id))])].filter((id) => pageIds.has(id));
  const storyOf = (job) => {
    if (!wantsStory(job)) {
      if (job.cut !== 'walkthrough') return null;
      if (job.layout !== 'director') return { done: true, simple: 'grid' };
      if (job.includeFailed) return { done: true, simple: 'failed' };
      if (job.notes === false) return { done: true, simple: 'notes' };
      return null;
    }
    const key = JSON.stringify(storyAsk(job));
    if (!stories.has(key)) {
      const entry = { story: null, simple: null, done: false };
      stories.set(key, entry);
      entry.ready = walkthroughAnswer(state, job).then((a) => {
        Object.assign(entry, a, { done: true });
        const refresh = () => {
          if (!open || stories.get(key) !== entry) return;
          if (d.querySelector('button:active')) requestAnimationFrame(refresh);
          else rerender(d.contains(document.activeElement) ? document.activeElement : null);
        };
        refresh();
        return a.story;
      });
    }
    return stories.get(key);
  };
  const guidedJob = (p) => ({ ...videoJob(m, p, ctx(), { includeFailed, director: directorLayout() }), left: leftOut(), kept: [...ticked].filter((id) => selected.has(id) && pageIds.has(id)) });
  // a screen or app lane in the video is Studio's own cut: the walkthrough is of pages
  const storyFor = (p) => ([...selected].some((id) => !pageIds.has(id)) ? { done: true, simple: 'screen' } : storyOf(guidedJob(p)));
  const jobOf = (p) => withStory(guidedJob(p), storyFor(p)?.story);
  const lengthOf = (choice) => estimate(jobOf(chooseLength(prefs, choice)));
  const selectionError = () => codingOnly(m) ? state.settings?.chatInVideo === false ? 'Turn on conversation in video to export a chat-only task.' : ''
    : !selected.size ? 'Select at least one tab or screen lane to export a video.' : !directorLayout() && selected.size > MAX_GRID_TABS ? `Grid supports up to ${MAX_GRID_TABS} tabs and screen lanes. Select fewer or use Director.` : '';
  const plainIssue = () => plainError(state, m, leftOut(), prefs.fps);
  const omitted = () => new Set([...state.removedLanes, ...hidden, ...unticked]);
  // The one line that says what the file will show, with the switch that changes it for this export.
  const blurRow = () => {
    const words = layer?.categories.amounts === false ? 'names and emails' : 'names, emails and amounts', said = words[0].toUpperCase() + words.slice(1);
    const more = unblurred ? 'Blur them in this export' : (state.blurOn ? '' : 'Studio still shows them. ') + 'Tabs show the rebuilt page, not the real video';
    return `<div class="xd-blur${unblurred ? ' is-open' : ''}" title="${more}">${icon(unblurred ? 'eye' : 'eye-off', 16)}
      <label for="xdBlur"><b>${said} are ${unblurred ? 'visible' : 'blurred<span> in this export</span>'}</b><small>${more}</small></label>
      <span class="switch"><input type="checkbox" role="switch" id="xdBlur" aria-label="Blur ${words} in this export" ${unblurred ? '' : 'checked'}><span class="track"></span></span></div>`;
  };
  const handoff = () => {
    const excluded = omitted();
    const pages = m.tabs.filter(t => t.kind !== 'screen' && !excluded.has(t.tabId)).length;
    const chat = m.chat?.length && !m.session.chatHidden && state.settings?.chatInVideo !== false;
    const blocked = !pages && !chat;
    return `<div class="ipx-body handoff">
      ${blurRow()}
      <h3>One offline recording</h3>
      <p>Double-click the HTML file to play it in a browser. No extension, upload or internet connection needed.</p>
      <div>${icon('clapperboard', 17)}<section><b>Read-only replay</b><p>${pages ? `${pages} page ${pages === 1 ? 'tab' : 'tabs'} with captions and steps${chat ? ', plus chat and Trace' : ''}` : chat ? 'Chat and Trace, without page tabs' : 'No visible pages or chat'}.${state.sel ? ' Includes the whole recording, not just the selection.' : ''}</p></section></div>
      <div>${icon('shield-check', 17)}<section><b>${unblurred ? 'Text as recorded' : 'Blurred text is replaced'}</b><p>Hidden reasoning stays out.${m.chat?.length && !chat ? ' Conversation text and Trace are excluded.' : ''} Review the file before sending it. Detection can miss details.</p></section></div>
      <div>${icon('image', 17)}<section><b>What stays behind</b><p>Images, canvas and real window or screen video. Pages can look simpler than in Studio.</p></section></div>
      ${blocked ? '<p role="status">No pages or visible conversation to export. Use Video for screen recordings.</p>' : ''}
      </div>
      <div class="ipx-sum"><span class="xd-est num">Full recording · ${fmtTime(recordedEnd(m) - m.start)} · HTML</span>
      <button class="btn btn-primary" data-go ${blocked || writing ? 'disabled' : ''}>${icon('file-down', 16)}${writing ? 'Preparing file…' : 'Export HTML'}</button></div>`;
  };
  // tabs whose own video would show what was hidden by hand, or a private site: only their rebuilt page goes in
  const listed = { ...state.settings, ...(!state.privateView && { privateSuggested: false }) };
  const handTabs = () => m.tabs.filter(t => t.kind !== 'screen' && videoHides({ settings: listed, model: m }, { showPrivate }, t.tabId)).map(t => t.tabId);
  const cleanJob = () => cleanVideo(filmLanes(state, m), prefs.fps, [...hidden], cleanWindows, state.settings?.chatInVideo !== false, unblurred, handTabs(), cleanTasks);
  // window lanes by what they show: an entire screen, an app window, the Aside window, a shared window
  const surfaceCounts = lanes => {
    const n = new Map(), all = filmLanes(state, m).tabs;
    for (const l of lanes) if (l.kind === 'window') { const k = laneSurface(all.find(t => t.tabId === l.tabId)); n.set(k, (n.get(k) || 0) + 1); }
    return [...n].map(([k, c]) => `${c} ${SURFACE_LABEL[k].toLowerCase()}${c === 1 ? '' : 's'}`).join(' · ');
  };
  const cleanSection = (error, notice) => {
    const job = !error && cleanJob();
    const pages = job ? job.lanes.filter(l => l.kind === 'page').length : 0, windows = job ? job.lanes.filter(l => l.kind === 'window').length : 0;
    const talk = job && job.lanes[0].kind === 'chat' ? chatLane(m) : null, shells = job ? job.lanes.filter(l => l.kind === 'terminal').length : 0;
    const real = job ? job.lanes.filter(l => l.kind === 'page' && l.real != null).length : 0;
    const nWindows = (unblurred ? filmLanes(state, m) : m).tabs.filter(t => t.kind === 'screen' && !t.emptyReplay).length;
    const videosOut = job ? job.skippedLanes.filter(s => s.reason === 'not-blurred').length : 0;
    const out = job ? job.skippedLanes.filter(s => s.reason !== 'window-left-out' && s.reason !== 'not-blurred') : [];
    const tasks = job ? cleanLanes(filmLanes(state, m), { hidden: [...hidden], chat: state.settings?.chatInVideo !== false, tasks: true }).lanes.filter(l => l.kind === 'task') : [], helpers = tasks.filter(l => l.part === 'agent').length;
    return `<section class="xd-plain xd-clean" role="status">
      ${error ? `<p>${esc(error)}</p>` : `
      <b>Clean · one video per lane · 1×</b>
      <p>${talk ? 'The chat, each page tab' : 'Each page tab'} and window lane as its own MP4, start to end, with no cuts. No cursor, clicks, steps, captions, zoom or titles on top. Quiet stretches hold the last picture. One ZIP with index.json.</p>
      <div class="xd-grid"><span class="xd-l">Lanes</span><span>${talk ? `Chat (${talk.label}) · ` : ''}${pages} page ${pages === 1 ? 'tab' : 'tabs'}${real ? ` (${real} with real video)` : ''}${windows ? ' · ' + surfaceCounts(job.lanes) : ''}${shells ? ` · ${shells} command output` : ''}</span>
      <span class="xd-l">Frame rate</span><div class="seg seg-sm" role="group" aria-label="Frame rate"><button data-fps="15" aria-pressed="${prefs.fps === 15}">15 fps</button><button data-fps="30" aria-pressed="${prefs.fps === 30}">30 fps</button></div></div>
      <p class="xd-protection">${icon('shield-check', 16)}<span>${notice} Typed text shows as recorded; password fields stay masked.</span></p>
      ${nWindows ? `<p class="xd-protection xd-clean-window">${icon('monitor', 16)}<span><b>${m.tabs.some(t => t.kind === 'screen') ? 'Window lanes' : 'Tab videos'} are raw video.</b> Only your X-box masks are applied (${nBoxes ? nBoxes + (nBoxes === 1 ? ' box' : ' boxes') : 'none yet'}). Nothing else in the window is blurred: mail, banking and anything typed there can appear.${m.tabs.some(t => laneSurface(t) === 'monitor' && !t.emptyReplay) ? ' An entire-screen lane also shows every other app and notification on that monitor.' : ''}</span></p>
      <label class="xd-unblur"><input type="checkbox" id="xdCleanWindows" ${cleanWindows ? 'checked' : ''}> Include window lanes</label>` : ''}
      ${videosOut ? `<p class="xd-tabs-note">${videosOut === 1 ? 'One tab also has a real video. It is' : `${videosOut} tabs also have real videos. They are`} not blurred, so ${videosOut === 1 ? 'it is' : 'they are'} left out while blur is on.</p>` : ''}
      ${tasks.length ? `<label class="xd-unblur"><input type="checkbox" id="xdCleanTasks" ${cleanTasks ? 'checked' : ''}> Include the Task view${tasks.some(l => l.parts) ? ', without its waits and uncut' : ''}${helpers ? ` and ${helpers === 1 ? 'a video of the subagent' : `one video for each of ${helpers} subagents`}` : ''}</label>` : ''}
      ${out.length ? `<p class="xd-tabs-note">${out.length} ${out.length === 1 ? 'lane is' : 'lanes are'} left out (hidden, blank or failed to load) and listed in index.json.</p>` : ''}`}
      <a href="clean-review.html" target="_blank" rel="noopener">Review two Clean exports in sync</a>
    </section>`;
  };
  const taskJob = () => taskVideo(m, prefs.fps, [...hidden], taskWhole);
  const taskMs = () => { const job = taskJob(); return !job ? 0 : taskWhole ? job.range.to - m.start : scenePlanOf(m, job).frames * 1000 / job.fps; };
  const taskSection = (error, notice) => `<section class="xd-plain" role="status">${error ? `<p>${esc(error)}</p>` : `
      <b>Task · one video, ${taskWhole ? 'start to end' : 'without the waiting'} · 1×</b>
      <p>${m.chat?.length ? 'The conversation, its steps and subagents, with every open tab beside them.' : 'Every open tab in one picture.'} The tab being worked in is shown larger. ${taskWhole ? 'Nothing is cut or sped up.' : 'Waits of more than 3 seconds are cut, and the picture says how much later it goes on.'} Drawn from the recording and labelled so.</p>
      <div class="xd-grid"><span class="xd-l">Tabs</span><span>${taskJob().tabIds.length}</span>
      <span class="xd-l">Frame rate</span><div class="seg seg-sm" role="group" aria-label="Frame rate"><button data-fps="15" aria-pressed="${prefs.fps === 15}">15 fps</button><button data-fps="30" aria-pressed="${prefs.fps === 30}">30 fps</button></div></div>
      <label class="xd-unblur"><input type="checkbox" id="xdTaskWhole" ${taskWhole ? 'checked' : ''}> Keep every second, also the waits</label>
      <p class="xd-protection">${icon('shield-check', 16)}<span>${notice}</span></p>`}</section>`;
  const cleanIssue = () => cleanJob() ? '' : 'No lane has recorded pictures to export. Unhide a tab or include window lanes.';
  // names in this window follow its own switch
  const seen = text => unblurred && !handHidden(state.settings, source.model.session).words ? String(text ?? '') : redactPlain(text, h.blurOpts());
  const render = () => {
    const cleanOn = prefs.kind === 'video' && clean;
    const taskOn = prefs.kind === 'video' && task;
    const simple = prefs.kind === 'video' && plain && !cleanOn && !taskOn;
    const p = simple ? plainVideo(m, prefs.fps) : prefs, f = FORMATS[cleanOn || taskOn ? '16x9' : p.format], r = simple ? p.range : rangeOf(p);
    const director = directorLayout(), error = p.kind === 'video' && (cleanOn ? cleanIssue() : taskOn ? taskJob() ? '' : 'No visible page tab to show. Unhide a tab.' : simple ? plainIssue() : selectionError());
    const sopModel = includeFailed ? (includeScreens ? m : withoutScreens(m)) : withoutFailedPages(includeScreens ? m : withoutScreens(m));
    const choice = lengthChoice(p, state.sel);
    const lens = cleanOn || taskOn ? {} : simple && !error ? { full: estimate(p) } : p.kind === 'video' && !error ? Object.fromEntries(['walkthrough', 'full', ...(state.sel ? ['sel'] : [])].map((k) => [k, lengthOf(k)])) : {};
    // until the worker has answered, the walkthrough has no length to show: never the length of another cut
    const asked = p.kind === 'video' && !simple && !cleanOn && !taskOn && !error ? storyFor(chooseLength(prefs, 'walkthrough')) : null;
    const working = !!asked && !asked.done;
    if (working) lens.walkthrough = null;
    const len = lens[choice] || null;
    const line = len && lengthLine(len, choice, choice === 'walkthrough' ? storyTabs(jobOf(p), [...selected].filter((id) => pageIds.has(id))) : null, asked?.simple);
    const lengthButton = (k, label, attrs = '') => `<button data-length="${k}" aria-pressed="${choice === k}"${lens[k] ? ` data-ms="${lens[k].videoMs}"` : ''} ${attrs}>${label}</button>`;
    const mime = videoEncoderLikely() ? 'video/mp4' : pickMime();
    const nSteps = sopSteps(sopModel, p.range === 'sel' ? state.sel : null).length;
    const speaking = p.kind === 'video' && !simple && !cleanOn && !taskOn && narration.enabled;
    const blockedVoice = director && p.separate ? 'Choose one MP4 instead of separate clips.' : !nSteps ? 'This recording has no page steps to narrate.' : '';
    const nNotes = m.steps.filter((s) => s.kind === 'note' && s.ts >= r.from && s.ts <= r.to).length;
    const notes = !error && (selectedBlank() || failedTotal() || plainCount());
    const tabsOpen = !!error || fold.tabs !== false;
    const privOpen = fold.privacy !== false;
    const screenOn = exportingScreens();
    const cloudIssue = simple || !director ? 'Cloud render needs Guided with Director layout.' :
      speaking || p.separate || p.titleCard ? 'Turn off narration, separate clips and title cards for cloud render.' :
      screenOn || includeFailed ? 'Cloud render excludes screen video and failed pages. Deselect them first.' :
      showPrivate || unblurred !== !recordingBlur(state.settings, m.session).enabled ? 'Cloud render uses the saved blur settings. Restore them or export locally.' : '';
    const selectedBlur = layer && Object.keys(blurLabels).filter(key => layer.categories[key]).map(key => blurLabels[key].toLowerCase());
    const pageNotice = unblurred ? 'Passwords and card fields stay masked, and what you hid by hand stays hidden.' : layer ?
      `Page blur: ${selectedBlur.join(', ') || 'no categories'}. ${layer.overrides.length ? `${layer.overrides.length} individual ${layer.overrides.length === 1 ? 'exception' : 'exceptions'}. ` : ''}Review in Blur before sharing.` :
      m.session?.imported ? 'Imported recordings use the stricter shared blur rules, including phone numbers and addresses.' :
      `Page video blurs emails${state.settings?.blur?.names !== false ? ', recognized names and companies' : ''}${state.settings?.studioAmounts !== false ? ', and currency amounts' : ''}. Phone numbers, addresses and IDs can be visible.`;
    const loosened = [showPrivate && 'Private sites shown', screenOn && 'Screen video included'].filter(Boolean);
    const privacy = `<details class="xd-privacy ipx-fold" data-fold="privacy" ${privOpen ? 'open' : ''}>
          <summary><span class="xd-pi">${icon('shield-check', 16)}</span><b>${nScreen ? 'Private sites & screen video' : 'Private sites'}</b>${loosened.length ? `<span class="ipx-flag">${loosened.join(' · ')}</span>` : ''}<span class="ipx-chev">${icon('chevron-down', 14)}</span></summary>
          <div class="ipx-fold-body"><span>${pageNotice}</span>
          <span class="xd-private">${p.kind === 'video' && !m.session?.imported ? 'Sites you added in Settings are fully blurred. The Blur menu controls full blur on suggested sites.' : nPrivate ? `${nPrivate} tab${nPrivate === 1 ? ' is' : 's are'} on private sites (mail, chat, banking): all text and images there are blurred, and their steps say only what kind of action happened.` : 'Text and images on private sites (mail, chat, banking) are blurred completely.'}</span>
          <span>${isReplayOffline(state.settings) ? 'Offline replay blocks requests to the original asset hosts.' : 'Online replay loads assets from the original sites. Those hosts can see the requests and their timing.'}</span>
          <label class="xd-unblur"><input type="checkbox" id="xdPrivate" ${showPrivate ? 'checked' : ''}> Show text on private sites</label>
          ${nScreen ? `<span class="xd-private xd-screen" id="xdScreenWarning">${icon('monitor', 16)}<span>${!screenOn ? (nScreen === 1 ? 'The screen video is left out. ' : `${nScreen} screen videos are left out. `) : ''}Screen video is not blurred automatically. Mail, banking and anything typed in a recorded window can appear. Review each lane and press X to cover sensitive areas (${nBoxes ? nBoxes + (nBoxes === 1 ? ' box' : ' boxes') : 'none yet'}).${p.kind === 'video' && nScreen > 1 && m.tabs.some(automaticScreen) ? ' Then select the lanes to include above.' : ''}</span></span>
          <label class="xd-unblur"><input type="checkbox" id="xdScreen" aria-describedby="xdScreenWarning" ${includeScreens ? 'checked' : ''}> ${p.kind === 'sop' ? 'Include all screen lanes in this SOP' : 'Include screen video in this export'}</label>` : ''}</div>
        </details>`;
    d.innerHTML = `
      <div class="ipx-head">
        <div class="seg seg-sm ipx-kind" role="tablist" aria-label="Export type">
          <button role="tab" aria-selected="${p.kind === 'video'}" data-kind="video">${icon('film', 14)}Video</button>
          <button role="tab" aria-selected="${p.kind === 'sop'}" data-kind="sop">${icon('file-text', 14)}SOP</button>
          <button role="tab" aria-selected="${p.kind === 'handoff'}" data-kind="handoff">${icon('app-window', 14)}HTML</button>
        </div>
        <button class="btn btn-sm" data-skill ${writingSkill ? 'disabled' : ''} data-tip="Save redacted steps and checks as a reusable SKILL.md folder">${writingSkill ? 'Saving…' : 'Export skill'}</button>
        <button class="btn btn-ghost btn-icon btn-sm" data-close aria-label="Close Export (Esc)" data-tip="Close (Esc)">${icon('x', 16)}</button></div>
      ${p.kind === 'handoff' ? handoff() : `
      <div class="ipx-body">
      ${blurRow()}
      ${p.kind === 'video' ? `
        ${capture ? `<div class="xd-hint xd-coverage" role="status"><b>${capture.message}</b> ${capture.coverage === 'recorded'
          ? 'Window video is left out by default. To include it, choose Guided, review the warning under Sensitive details and select only the lanes you want.'
          : capture.action}</div>` : ''}
        <div class="ipx-presentation"><span class="xd-l">Presentation</span>
          <div class="seg seg-sm ipx-wide" role="group" aria-label="Presentation">
            <button data-presentation="plain" aria-pressed="${plain && !clean}">Plain</button>
            <button data-presentation="guided" aria-pressed="${!plain && !clean && !task}">Guided</button>
            <button data-presentation="task" aria-pressed="${!!task}" data-tip="The conversation and every tab in one uncut video">Task</button>
            <button data-presentation="clean" aria-pressed="${clean}" data-tip="One raw video per tab and window lane">Clean</button>
          </div>
        </div>
        ${cleanOn ? cleanSection(error, pageNotice) : taskOn ? taskSection(error, pageNotice) : simple ? `<section class="xd-plain" role="status">
          ${error ? `<p>${esc(error)}</p>` : `
          <b>Full recording · 1×</b>
          <p>Just the work, including waits${r.to > m.end + 500 ? ' through Stop' : ''}. No added titles, captions or zoom.</p>
          <div class="xd-grid"><span class="xd-l">Source</span><span>${m.tabs.length === 1 ? 'Full tab, fitted to frame' : `${m.tabs.length} tabs, one at a time`}</span>
          <span class="xd-l">Frame rate</span><div class="seg seg-sm" role="group" aria-label="Frame rate"><button data-fps="15" aria-pressed="${p.fps === 15}">15 fps</button><button data-fps="30" aria-pressed="${p.fps === 30}">30 fps</button></div></div>
          <p class="xd-protection">${icon('shield-check', 16)}<span>${pageNotice}</span></p>
          ${plainNote()}
          <p>For steps and notes, export the SOP separately.</p>`}
        </section>` : `
        <div class="seg ipx-fmt" role="radiogroup" aria-label="Format">
          ${Object.entries(FORMATS).map(([k, v]) => `<button class="xd-fmt" role="radio" aria-checked="${p.format === k}" data-fmt="${k}"><span class="xd-shape ${k}"></span><span><b>${v.label}</b><span class="mono">${v.sub}</span></span></button>`).join('')}
        </div>
        <div class="ipx-field">
          <span class="xd-l" id="xdLengthL">Length</span>
          <div class="seg seg-sm ipx-wide" role="group" aria-labelledby="xdLengthL">${lengthButton('walkthrough', 'Walkthrough')}${lengthButton('full', 'Full recording')}${lengthButton('sel', state.sel ? `Selection ${fmtTime(state.sel.from - m.start)}–${fmtTime(state.sel.to - m.start)}` : 'Selection (none)', state.sel ? '' : 'disabled aria-describedby="xdSelHint"')}</div>
          <span class="xd-hint xd-length" role="status" ${len ? `data-video-length="${len.videoMs}"` : ''}>${line ? `<b class="mono num">${line.arrow}</b> · ${line.detail}` : working && choice === 'walkthrough' ? 'Working out the walkthrough…' : ''}${state.sel ? '' : `${line || (working && choice === 'walkthrough') ? '. ' : ''}<span id="xdSelHint">Set a selection on the timeline with I and O, or Shift-drag.</span>`}</span>
        </div>
        <div class="xd-grid">
          <span class="xd-l">Speed</span>
          <div class="seg seg-sm" role="group" aria-label="Speed">${[1, 2, 4].map((s) => `<button data-speed="${s}" aria-pressed="${p.speed === s}">${s}x</button>`).join('')}</div>
          <span class="xd-l">Frame rate</span>
          <div class="seg seg-sm" role="group" aria-label="Frame rate"><button data-fps="15" aria-pressed="${p.fps === 15}">15 fps · Screen</button><button data-fps="30" aria-pressed="${p.fps === 30}">30 fps · Smooth</button></div>
          ${p.format === '16x9' ? `<span class="xd-l">Layout</span><div class="seg seg-sm" role="group" aria-label="Layout"><button data-layout="director" aria-pressed="${p.layout === 'director'}">${icon('clapperboard', 14)}Director</button><button data-layout="grid" aria-pressed="${p.layout === 'grid'}">${icon('layout-grid', 14)}Grid</button></div>` : ''}
        </div>
        <details class="xd-tabs ipx-fold" data-fold="tabs" ${codingOnly(m) ? 'hidden' : ''} ${tabsOpen ? 'open' : ''}>
          <summary><b>${nScreen ? 'Tabs and screen lanes to include' : 'Tabs to include'}</b> <span class="mono">${selected.size} of ${m.tabs.length}</span>${notes ? `<span class="ipx-warn" aria-label="Has notes">${icon('triangle-alert', 14)}</span>` : ''}<span class="ipx-chev">${icon('chevron-down', 14)}</span></summary>
          <div class="ipx-fold-body">
          <div class="xd-tabs-head"><p>${director ? 'Director shows one tab at a time and cuts when the action moves.' : 'Grid shows the selected tabs together.'}</p>
            <button class="btn btn-ghost btn-sm" data-acted-tabs>Select active tabs</button></div>
          <div class="xd-tablist">
            ${m.tabs.map((t, i) => {
              const screen = t.kind === 'screen';
              const site = screen ? (t.screen.surface === 'monitor' ? 'Screen' : capture && t.screen.source === 'session-share' ? 'Browser window' : 'App window') : esc(seen(t.name || hostOf(t.firstUrl || t.url) || 'Unknown site'));
              // the page's own title, as Studio shows it (blurred where it would be), never on a private site
              const title = screen || [t.url, t.firstUrl].some((u) => isPrivateUrl(source, u)) ? '' : String(t.title || '').trim();
              const named = title && title !== t.name ? `<span class="xd-tab-title">${esc(seen(title))}</span>` : '';
              const hiddenTab = hidden.has(t.tabId);
              return `<div class="xd-tab" data-lane-kind="${screen ? 'screen' : 'page'}">
                <label class="xd-tab-main"><input type="checkbox" id="xdTab${i}" data-scene-tab="${i}" ${selected.has(t.tabId) ? 'checked' : ''} ${hiddenTab || (screen && !includeScreens) ? 'disabled' : ''}>
                  ${faviconHtml(t)}<span class="xd-tab-name"><b>${site}</b>${named}<small>${screen ? `Lane ${i + 1}` : ''}${t.errorOnly ? ' · Failed to load' : t.emptyReplay ? ' · Blank' : !screen && !active.has(t.tabId) ? ' · No activity' : failedOf(t) ? ` · Failed to load ${fmtTime(failedOf(t))}` : blankOf(t) ? ` · Blank ${fmtTime(blankOf(t))}` : ''}</small></span></label>
                ${screen ? '' : `<label class="xd-tab-hide"><input type="checkbox" id="xdHide${i}" data-hide-tab="${i}" aria-label="Hide ${site}, tab ${i + 1}, from this recording’s video exports" ${hiddenTab ? 'checked' : ''}> Hidden</label>`}
              </div>`;
            }).join('')}
            ${(m.uncaptured || []).filter((u) => u.reason).map((u) => `<div class="xd-tab" data-lane-kind="uncaptured">
                <label class="xd-tab-main"><input type="checkbox" disabled aria-label="${esc(seen(u.host || 'Unknown site'))}: not captured, nothing to include">
                  <span>${esc(seen(u.host || 'Unknown site'))} <small>· Not captured · ${esc(u.label)}</small></span></label>
              </div>`).join('')}
          </div>
          <p class="xd-tabs-note" role="status">${error || 'Hidden tabs stay excluded from this recording’s videos until you unhide them.'}</p>
          ${!error && selectedBlank() ? `<p class="xd-tabs-note xd-blank-note">${icon('triangle-alert', 14)}The selection includes ${fmtTime(selectedBlank())} the recorder saw as blank. It is exported as recorded.</p>` : ''}
          ${!error ? failedBlock() : ''}
          ${!error ? plainNote() : ''}
          </div>
        </details>
        <div class="xd-opts xd-scene-opts">
          <div class="xd-delivery">
          ${director ? `<label class="opt" data-tip="${speaking ? 'Turn off narration to export separate clips' : 'One ZIP with video clips and a site-only chapter list'}"><span class="txt"><b>Export scenes as separate clips</b></span><span class="switch"><input type="checkbox" data-opt="separate" ${p.separate ? 'checked' : ''} ${speaking ? 'disabled' : ''}><span class="track"></span></span></label>` : ''}
          ${narration.render(blockedVoice)}
          </div>
          ${nNotes ? toggle('notes', 'Note cards', `${nNotes} agent ${nNotes === 1 ? 'note' : 'notes'} as a card at ${nNotes === 1 ? 'its' : 'their'} moment`, p.notes) : ''}
        </div>
        ${privacy}`}` : `
        <p class="xd-lead">A step-by-step guide in Markdown, with a screenshot of the replay at each step, in one .zip.</p>
        <div class="xd-grid">
          <span class="xd-l">Range</span>
          <div class="seg seg-sm" role="group" aria-label="Range"><button data-range="all" aria-pressed="${p.range === 'all'}">Whole session</button><button data-range="sel" aria-pressed="${p.range === 'sel'}" ${state.sel ? '' : 'disabled aria-describedby="xdSelHint"'}>${state.sel ? `Selection ${fmtTime(state.sel.from - m.start)}–${fmtTime(state.sel.to - m.start)}` : 'Selection (none)'}</button></div>${state.sel ? '' : '<span class="xd-hint" id="xdSelHint">Set a range on the timeline with I and O, or Shift-drag.</span>'}
        </div>
        <div class="xd-opts">${toggle('shots', 'Screenshots', 'One image per step, captured from the replay', p.shots)}</div>
        ${failedBlock()}${plainNote()}
        ${privacy}`}
      </div>
      <div class="ipx-sum">
        <span class="xd-est num">${cleanOn ? `Clean · ${error ? 0 : cleanJob().lanes.length} MP4 files · ZIP · <span class="mono">${f.sub}</span>` : taskOn ? `Task · <b class="mono">${fmtTime(error ? 0 : taskMs())}</b> · <span class="mono">${f.sub}</span>` : p.kind === 'video' ? `${len ? `${speaking ? 'At least' : 'Export will be'} <b class="mono">${fmtTime(len.videoMs)}</b> · ` : ''}${director && p.separate ? 'ZIP · ' : ''}${mime.includes('mp4') ? 'MP4' : 'WebM'} · <span class="mono">${f.sub}</span>` : `${nSteps} step${nSteps === 1 ? '' : 's'}${p.shots ? ' · PNG screenshots' : ''}`}</span>
        <div class="ipx-sum-actions">
        ${p.kind === 'sop' ? `<button class="btn" data-copy>${icon('copy', 16)}Copy text</button>` : ''}
        ${p.kind === 'video' && location.protocol === 'chrome-extension:' && window.showSaveFilePicker ? `<button class="btn" data-save-as data-tip="Choose a file now and verify the save after rendering" ${error || (speaking && (blockedVoice || !narration.voice)) ? 'disabled' : ''}>Save as…</button>` : ''}
        ${p.kind === 'video' && !cleanOn && !taskOn && cloudPaired && state.sessionId && lengthChoice(p, state.sel) !== 'sel' ? `<button class="btn" data-cloud-render ${error || cloudIssue ? 'disabled' : ''} data-tip="${cloudIssue || 'Uploads the unblurred original of the selected tabs to your Offview Cloud and renders it there'}">${icon('upload', 16)}Render in cloud</button>` : ''}
        <button class="btn btn-primary" data-go ${error || (speaking && (blockedVoice || !narration.voice)) ? 'disabled' : ''}>${icon(p.kind === 'video' ? 'film' : 'file-down', 16)}${cleanOn ? 'Export clean lanes' : p.kind === 'video' ? director && p.separate ? 'Export clips' : 'Export video' : 'Export SOP'}</button>
        </div>
      </div>`}`;
    bind();
    fit();
    h.changed?.();
  };
  const toggle = (k, label, sub, on) => `<label class="opt"><span class="txt"><b>${label}</b><span>${sub}</span></span><span class="switch"><input type="checkbox" data-opt="${k}" ${on ? 'checked' : ''}><span class="track"></span></span></label>`;
  const save = () => { const { kind, format, range, speed, fps, captions, camera, trail, cut, shots, notes } = prefs; h.savePrefs({ export: { kind, format, range: range === 'sel' ? 'all' : range, speed, fps, captions, camera, trail, cut, skip: cut !== 'full', shots, notes } }); };
  const rerender = (control) => {
    if (!open) return;
    const scroll = d.querySelector('.xd-tablist')?.scrollTop || 0;
    const bodyScroll = d.querySelector('.ipx-body')?.scrollTop || 0;
    const selector = !control ? null : control.id ? `#${control.id}` : control.getAttributeNames().find((a) => a.startsWith('data-'));
    render();
    const list = d.querySelector('.xd-tablist');
    if (list) list.scrollTop = scroll;
    d.querySelector('.ipx-body').scrollTop = bodyScroll;
    const target = selector?.startsWith('#') ? selector : selector && `[${selector}="${control.getAttribute(selector)}"]`;
    if (target) d.querySelector(target)?.focus({ preventScroll: true });
  };
  // Folds left to themselves open, then the privacy block and then the tabs list fold until the column fits.
  const fit = () => {
    const body = d.querySelector('.ipx-body');
    if (!body || !body.clientHeight) return;
    const folds = ['privacy', 'tabs'].map((k) => [k, d.querySelector(`[data-fold="${k}"]`)]).filter(([k, el]) => el && fold[k] === null);
    for (const [, el] of folds) el.open = true;
    for (const [k, el] of folds) {
      if (body.scrollHeight <= body.clientHeight + 1) break;
      if (k === 'tabs' && selectionError()) continue;
      el.open = false;
    }
  };
  const bind = () => {
    narration.bind(d);
    d.querySelector('[data-close]').onclick = () => h.close();
    d.querySelector('[data-skill]').onclick = async () => {
      if (writingSkill) return;
      writingSkill = true;
      rerender();
      try {
        await exportSkill(sopSource, { opts: h.blurOpts(), covered: !(unblurred && typedOverflow(source.model.session)), settings: state.settings, range: prefs.range === 'sel' ? state.sel : null,
          isPrivate: url => isPrivateUrl(sopSource, url), download, toast: h.toast });
      } catch (e) { h.toast(e.message, 'triangle-alert'); }
      finally { writingSkill = false; rerender(); }
    };
    d.querySelectorAll('[data-fold] > summary').forEach((s) => { s.onclick = () => { fold[s.parentElement.dataset.fold] = !s.parentElement.open; }; });
    d.querySelectorAll('[data-fps]').forEach(b => { b.onclick = () => { prefs.fps = Number(b.dataset.fps); rerender(b); }; });
    d.querySelectorAll('[data-kind]').forEach((b) => { b.onclick = () => {
      if (prefs.kind !== b.dataset.kind) {
        includeScreens = false;
        for (const t of m.tabs) if (t.kind === 'screen') selected.delete(t.tabId);
      }
      prefs.kind = b.dataset.kind;
      rerender(b);
    }; });
    d.querySelectorAll('[data-presentation]').forEach(b => { b.onclick = () => {
      plain = b.dataset.presentation === 'plain';
      const wasClean = clean;
      clean = b.dataset.presentation === 'clean';
      task = b.dataset.presentation === 'task';
      if (clean && !wasClean) prefs.fps = cleanFps(m, prefs.fps);
      if (recordingId) h.savePrefs({ ['presentation:' + recordingId]: b.dataset.presentation });
      rerender(b);
    }; });
    d.querySelectorAll('[data-fmt]').forEach((b) => { b.onclick = () => { prefs.format = b.dataset.fmt; h.setFormat(prefs.format); rerender(b); }; });
    d.querySelectorAll('[data-range]').forEach((b) => { b.onclick = () => { prefs.range = b.dataset.range; rerender(b); }; });
    d.querySelectorAll('[data-length]').forEach((b) => { b.onclick = () => { Object.assign(prefs, chooseLength(prefs, b.dataset.length)); rerender(b); }; });
    d.querySelectorAll('[data-speed]').forEach((b) => { b.onclick = () => { prefs.speed = Number(b.dataset.speed); rerender(b); }; });
    d.querySelectorAll('[data-layout]').forEach((b) => { b.onclick = () => { prefs.layout = b.dataset.layout; rerender(b); }; });
    d.querySelectorAll('[data-opt]').forEach((i) => { i.onchange = () => { prefs[i.dataset.opt] = i.checked; if (['notes', 'separate', 'titleCard'].includes(i.dataset.opt)) rerender(i); }; });
    const acted = d.querySelector('[data-acted-tabs]');
    if (acted) acted.onclick = () => {
      selected = new Set([...active].filter(id => !hidden.has(id)).concat(m.tabs.filter(t => t.kind === 'screen' && selected.has(t.tabId)).map(t => t.tabId)));
      unticked.clear(); ticked.clear();
      rerender(acted);
    };
    d.querySelectorAll('[data-scene-tab]').forEach((i) => {
      i.onchange = () => {
        const id = m.tabs[i.dataset.sceneTab].tabId;
        if (i.checked) { selected.add(id); unticked.delete(id); ticked.add(id); } else { selected.delete(id); unticked.add(id); ticked.delete(id); }
        rerender(i);
      };
    });
    d.querySelectorAll('[data-hide-tab]').forEach((i) => {
      i.onchange = () => {
        const t = m.tabs[i.dataset.hideTab];
        if (i.checked) { hidden.add(t.tabId); selected.delete(t.tabId); ticked.delete(t.tabId); }
        else { hidden.delete(t.tabId); if (active.has(t.tabId)) { selected.add(t.tabId); unticked.delete(t.tabId); } }
        if (hiddenKey) h.savePrefs({ [hiddenKey]: [...hidden] });
        rerender(i);
      };
    });
    const bl = d.querySelector('#xdBlur'); if (bl) bl.onchange = () => { unblurred = !bl.checked; rerender(bl); };
    const tw = d.querySelector('#xdTaskWhole'); if (tw) tw.onchange = () => { taskWhole = tw.checked; rerender(tw); };
    const ct = d.querySelector('#xdCleanTasks'); if (ct) ct.onchange = () => { cleanTasks = ct.checked; rerender(ct); };
    const cw = d.querySelector('#xdCleanWindows'); if (cw) cw.onchange = () => { cleanWindows = cw.checked; rerender(cw); };
    const pv = d.querySelector('#xdPrivate'); if (pv) pv.onchange = () => { showPrivate = pv.checked; rerender(pv); };
    const sc = d.querySelector('#xdScreen');
    if (sc) sc.onchange = () => {
      includeScreens = sc.checked;
      const choose = prefs.kind === 'video' && nScreen > 1 && m.tabs.some(automaticScreen);
      if (includeScreens && choose) fold.tabs = true;
      for (const t of m.tabs) if (t.kind === 'screen') {
        if (includeScreens && !choose) selected.add(t.tabId); else selected.delete(t.tabId);
      }
      rerender(sc);
    };
    const fl = d.querySelector('#xdFailed');
    if (fl) fl.onchange = () => { includeFailed = fl.checked; rerender(fl); };
    const cp = d.querySelector('[data-copy]');
    if (cp) cp.onclick = async () => {
      const hand = handHidden(state.settings, source.model.session);
      const model = exportModel(includeFailed ? sopSource : { ...sopSource, model: withoutFailedPages(sopSource.model) }, showPrivate, includeScreens);
      const range = prefs.range === 'sel' ? state.sel : null;
      let opts = h.blurOpts();
      const issue = !unblurred && exportPrivacyIssue(model.session, opts);
      if (issue) { h.toast(issue.message, 'triangle-alert'); return; }
      try { opts = unblurred ? uncovered(opts, hand.overrides) : await studioSopOptions(sopSource, opts, globalThis.ABX?.detect); }
      catch (e) { h.toast(e.message, 'triangle-alert'); return; }
      const md = buildSopMarkdown(unblurred ? saidModel(model) : model, { blur: true, covered: !unblurred, detect: globalThis.ABX?.detect, opts, range, capture });
      try { await navigator.clipboard.writeText(md); h.toast('SOP copied', 'copy'); } catch (e) { h.toast('Clipboard is blocked here', 'triangle-alert'); }
    };
    const start = async (h) => {
      if (writing) return;
      if (prefs.kind === 'handoff') {
        writing = state.preparingExport = true;
        rerender();
        try {
          const html = await buildHandoff({ db: state.db, id: state.sessionId, model: m, settings: state.settings,
            opts: h.blurOpts(), covered: !unblurred, exclude: omitted(), omittedScreens: nScreen > 0 });
          if (state.disposed) return;
          const file = new Blob([html], { type: 'text/html;charset=utf-8' });
          download(file, 'offview-replay.html');
          h.toast(`HTML download requested · ${fmtBytes(file.size)}`, 'check');
        } catch (e) {
          if (!state.disposed) h.toast(e.message || 'Could not prepare the offline recording.', 'triangle-alert');
        } finally {
          writing = state.preparingExport = false;
          if (open) rerender();
        }
        return;
      }
      if (prefs.kind === 'video' && clean) {
        const job = cleanJob();
        if (!job) return rerender();
        Object.assign(job, withBlur(state, source.model.session, job, !unblurred));
        h.close();
        startExportWindow(state, h, job);
        return;
      }
      if (prefs.kind === 'video' && task) {
        const job = taskJob();
        if (!job) return rerender();
        Object.assign(job, withBlur(state, source.model.session, job, !unblurred));
        h.close();
        startExportWindow(state, h, job);
        return;
      }
      if (prefs.kind === 'video' && plain) {
        if (plainIssue()) return rerender();
        const job = plainVideo(m, prefs.fps);
        Object.assign(job, withBlur(state, source.model.session, job, !unblurred));
        h.close();
        startExportWindow(state, h, job);
        return;
      }
      Object.assign(prefs, h.style()); // the transport's Camera and Trail may have changed since the last render
      const director = directorLayout();
      if (prefs.kind === 'video' && selectionError()) return;
      save();
      // the walkthrough's cut is waited for, so the video is the one the line promised
      const pending = prefs.kind === 'video' ? storyFor(prefs) : null;
      const voice = prefs.kind === 'video' && narration.voice;
      const blank = selectedBlank(), failed = failedTotal();
      h.close();
      if (pending && !pending.done && !await whilePreparing(state, pending.ready)) return;
      if (state.disposed) return;
      const job = {
        ...(prefs.kind === 'video' ? jobOf(prefs) : prefs), showPrivate, includeScreens: exportingScreens(), includeFailed, failedMs: failed, range: rangeOf(prefs),
        ...(prefs.kind === 'video' ? { separate: director && prefs.separate, blankMs: blank } : { capture }),
        ...(voice ? { voice } : {}),
      };
      startExportWindow(state, h, Object.assign(job, withBlur(state, source.model.session, job, !unblurred)));
    };
    d.querySelector('[data-go]').onclick = () => start(h);
    const cloud = d.querySelector('[data-cloud-render]');
    if (cloud) cloud.onclick = async () => (await import('./core/cloud-render-ui.js')).openCloudRender({ id: state.sessionId, mode: lengthChoice(prefs, state.sel), fps: prefs.fps,
      format: prefs.format, speed: prefs.speed, include: [...selected].filter(id => pageIds.has(id)),
      style: { captions: prefs.captions !== false, camera: prefs.camera !== false, trail: prefs.trail !== false, notes: prefs.notes !== false } });
    const saveAs = d.querySelector('[data-save-as]');
    if (saveAs) saveAs.onclick = async () => {
      if (writing) return;
      writing = state.preparingExport = true;
      let destination;
      try {
        const zip = clean || (!plain && directorLayout() && prefs.separate);
        const ext = videoEncoderLikely() || pickMime().includes('mp4') ? 'mp4' : 'webm';
        const suggestedName = clean ? `${fileBase(state)}-clean.zip` : zip ? 'offview-scenes.zip' : `${fileBase(state)}-${plain ? '16x9' : prefs.format}.${ext}`;
        destination = await window.showSaveFilePicker({ suggestedName });
      } catch (e) {
        h.toast(e.name === 'AbortError' ? 'Save cancelled. Export did not start.' : 'Could not choose a file. Try Export video instead.', 'triangle-alert');
        return;
      } finally { writing = state.preparingExport = false; }
      if (open && !state.disposed) start({ ...h, destination });
    };
  };
  let open = true;
  const resize = new ResizeObserver(() => fit());
  resize.observe(d);
  d.setAttribute('data-open', '');
  render();
  return {
    get kind() { return prefs.kind; },
    get plain() { return prefs.kind === 'video' && plain && !clean && !task; },
    get clean() { return prefs.kind === 'video' && clean; },
    director: () => directorLayout(),
    // Length Walkthrough: Offview's cut places its own cards, so a title card per scene does not apply
    walkthrough: () => prefs.kind === 'video' && lengthChoice(prefs, state.sel) === 'walkthrough',
    // The Style tab or the header changed the look or the shape: show the length and size they give.
    // range 'sel': the timeline's Export range asked for the selection.
    refresh({ range, lanes, turn } = {}) {
      if (turn && h.exportSnapshot) Object.assign(h.exportSnapshot.model, turn);
      if (lanes) syncLanes();
      prefs.format = state.prefs?.export?.format === '9x16' ? '9x16' : '16x9';
      Object.assign(prefs, h.style());
      if (range === 'sel' && state.sel) { prefs.range = 'sel'; plain = clean = task = false; }
      else if (prefs.range === 'sel' && !state.sel) prefs.range = 'all';
      rerender();
    },
    close() { if (!open) return; open = false; narration.stop(); resize.disconnect(); d.removeAttribute('data-open'); d.replaceChildren(); },
  };
}

// ---------- export window (viewer side) ----------
// Inner size of the export window in CSS px: the composition at the output's device pixels (Element Capture only
// captures what is inside the viewport), capped to the screen. A screen too small for that captures a little less
// than the output size and the frames are scaled up (diag.scale < 1).
export function exportWindowSize(job, scr = globalThis.screen || {}, dpr = globalThis.devicePixelRatio || 1, compact = false) {
  const fmt = job.kind === 'sop' ? SOP_FMT : FORMATS[job.format] || FORMATS['16x9'];
  const vertical = job.kind === 'video' && job.format === '9x16';
  const bw = vertical ? fmt.H : fmt.W, bh = vertical ? fmt.W : fmt.H; // 9:16 is laid out rotated in a landscape box
  const sw = scr.availWidth || 1920, sh = scr.availHeight || 1080;
  let w = compact ? 560 : Math.ceil(bw / dpr), h = compact ? 480 : Math.ceil(bh / dpr);
  const k = Math.min(1, (sw - 16) / w, (sh - 72) / h); // room for the window frame and title bar
  w = Math.floor(w * k); h = Math.floor(h * k);
  const left = (scr.availLeft || 0) + Math.max(0, Math.round((sw - w) / 2));
  const top = (scr.availTop || 0) + Math.max(0, Math.round((sh - h - 40) / 2));
  return { w, h, left, top, scale: k };
}

const launchRetries = new WeakMap();
const studioExportKey = 'abx.export.studio-tab';
const studioTab = 'Restore the browser window if minimized, then click the Offview Studio tab for this recording (its title ends in “· Offview”).';
const studioRetry = `${studioTab} Then click Retry in Studio.`;
const studioHidden = () => document.hidden || document.visibilityState !== 'visible';
let preferStudioExport = false;
function useStudioExport() {
  if (preferStudioExport) return true;
  try { return localStorage.getItem(studioExportKey) === '1'; } catch (e) { return false; }
}
function rememberStudioExport() {
  try { localStorage.setItem(studioExportKey, '1'); } catch (e) { preferStudioExport = true; }
}
const launchFailures = {
  'window-load-timeout': 'The export page did not load.',
  'window-hidden': `The export could not become visible. ${studioRetry}`,
  'window-paint-timeout': 'The export did not produce a visible frame.',
  'window-fit-timeout': 'The export window did not finish sizing.',
  'export-data-timeout': 'The recording data did not finish loading for export.',
  'export-setup-timeout': 'The export did not finish preparing.',
};
const popupLaunchFailures = new Set(['window-load-timeout', 'window-hidden', 'window-paint-timeout', 'window-open-failed']);
const backgroundFallbackReasons = new Set(['window-hidden', 'window-paint-timeout', 'window-load-timeout']);
// A native agent render that fails for one of these reasons never wrote a file; the background renderer, which does
// not depend on the screen, gets the job before anything else is tried.
const nativeFallbackReasons = new Set([...backgroundFallbackReasons, 'source-marker', 'source-paint']);
// choices: what the agent asked for, { cut, zoom } (agent/protocol.js videoChoices); the rest is the default video.
export async function startAgentVideo(state, h, { signal, deferred = false, onBackground, surface: resumed, onScreen = true, choices = {} } = {}) {
  if (state.exporting) return { status: 'failed', reason: 'conflict', message: 'Studio is already exporting.' };
  if (signal?.aborted || state.disposed) return { status: 'cancelled', reason: 'user' };
  const source = excludeVideoLanes(h.exportSnapshot?.model || state.model, state.removedLanes);
  if (location.protocol !== 'chrome-extension:' || !source?.session?.endedAt || !state.sessionId || source.session.id !== state.sessionId) {
    return { status: 'failed', reason: 'conflict', message: 'Open a finished recording in Studio before exporting.' };
  }
  const pageOnly = pageOnlyVideo(source.session);
  const plain = choices.presentation === 'plain';
  if (plain) {
    const message = plainError(state, source, state.prefs?.['exportHidden:' + state.sessionId] || [], DEFAULTS.fps);
    if (message) return { status: 'failed', reason: 'plain-unavailable', message };
  }
  if (capturedPictures(source.session) && !pageOnly) {
    return { status: 'failed', reason: 'forbidden', message: 'Recordings with captured canvas require export from Studio.' };
  }
  const issue = exportPrivacyIssue(source.session, h.blurOpts());
  if (issue) return { status: 'failed', reason: issue.kind, message: issue.message };
  if (pageOnly) {
    try {
      const opts = await studioSopOptions({ ...state, model: source }, { ...h.blurOpts(), names: true }, globalThis.ABX.detect);
      h = { ...h, blurOpts: () => opts };
    } catch {
      return { status: 'failed', reason: 'privacy', message: 'Recorded names could not be checked for protected video.' };
    }
    if (signal?.aborted || state.disposed) return { status: 'cancelled', reason: 'user' };
  }
  const model = pageOnly ? pageOnlyModel(source) : withoutScreens(source);
  const activity = videoActivity(model);
  const tabIds = actedTabIds(model, state.prefs?.['exportHidden:' + state.sessionId] || [], activity);
  if (!tabIds.length && !(codingOnly(model) && state.settings?.chatInVideo !== false)) return { status: 'failed', reason: 'no-tabs', message: 'No active, non-hidden page tabs are available to export. Window video needs review and explicit selection in Studio.' };
  const cut = plain ? 'full' : cutOf(choices.cut);
  const recorded = !plain && choices.cut == null && (model.session.startedBy?.agent === 'aside' || model.chat?.some(codingRow));
  const job = plain ? plainVideo(model) : videoJob(model, { ...DEFAULTS, cut, includeScreens: false, unblurred: false, showPrivate: false, camera: recorded ? choices.zoom === true : choices.zoom !== false,
    separate: false, titleCard: false, left: state.prefs?.['exportHidden:' + state.sessionId] || [] }, { selected: new Set(tabIds), activity });
  if (pageOnly) job.pageOnly = true;
  if (recorded) Object.assign(job, { recorded, captions: false, range: { from: model.start, to: model.end } });
  Object.assign(job, withStory(job, await walkthroughStory(state, job)));
  // What this cut keeps of the recording, said in the result next to the file: never a shorter video without the reason.
  // The summary of the plan the renderer that painted the video ran: Studio's renderers keep the moments of notes,
  // the protected text renderer plans without notes. videoMs is the file's own length (its frames).
  const summaryOf = (notes) => cutSummary(scenePlanOf(model, { ...job, layout: 'director', notes }), job.range, { cut, fps: job.fps, speed: job.speed, recordedTo: recordedEnd(model) });
  const withLength = (r) => (r && r.status === 'done'
    ? { ...r, pageOnly, length: { ...summaryOf(r.surface !== 'text' && !!job.notes), ...(Number.isSafeInteger(r.frames) && r.frames > 0 && { videoMs: Math.round(r.frames * 1000 / job.fps) }) } } : r);
  job.blankMs = model.tabs.reduce((ms, t) => ms + (tabIds.includes(t.tabId) ? blankMs(t, job.range) : 0), 0);
  job.failedMs = model.tabs.reduce((ms, t) => ms + (tabIds.includes(t.tabId) ? failedMs(t, job.range) : 0), 0);
  const visible = () => document.visibilityState === 'visible';
  const cancelled = () => state.disposed || signal?.aborted;
  // Whether Studio is on screen comes from the browser at the moment of the decision: its tab is the selected tab of
  // a window that is not minimized. Some browsers (Aside on Windows) report a page in a minimized window or an
  // unselected tab as visible and give it animation frames, so the page's own visibility alone is not enough. The
  // worker's view at the time of the request is the fallback when the tab cannot be read.
  const onBrowserScreen = async () => {
    try {
      const tab = await chrome.tabs.getCurrent();
      const win = await chrome.windows.get(tab.windowId);
      return tab.active === true && win.state !== 'minimized';
    } catch { return onScreen; }
  };
  let nativeFailed = null, shown = false;
  // The path that paints the video (visible, background, text, or after a continuation selected or person), in the
  // result and in the export.agent_surface diagnostic.
  const path = name => h.diag?.('export.agent_surface', { kind: 'video', via: shown ? surface : 'hidden', deferred, onScreen: shown, surface: name });
  const chooseNative = async () => {
    let result = await new Promise(resolve => startExportWindow(state, h, job, { signal, resolve, noRefocus: true }));
    if (!deferred && result.status === 'failed' && nativeFallbackReasons.has(result.reason) && !cancelled()) {
      nativeFailed = result.reason;
      return null;
    }
    if (result.reason === 'source-marker') result.reason = 'privacy-checksum';
    if (backgroundFallbackReasons.has(result.reason)) {
      if (deferred && (result.reason === 'window-hidden' || !visible())) return { status: 'failed', reason: 'window-hidden' };
      if (!visible()) return null;
      if (result.reason === 'window-hidden') result = { status: 'failed', reason: 'window-paint-timeout' };
    }
    await reportAgentVideoResult(h, result, 'agent-native');
    return result;
  };
  state.exporting = true;
  let surface;
  try { surface = await observeStudioPaint({ signal }); }
  finally { state.exporting = false; }
  if (surface === 'cancelled' || cancelled()) return { status: 'cancelled', reason: 'user' };
  shown = deferred || await onBrowserScreen();
  if (cancelled()) return { status: 'cancelled', reason: 'user' };
  if (shown && visible() && (!deferred || surface === 'painted')) {
    const name = deferred ? (resumed === 'selected' ? 'selected' : 'person') : 'visible';
    path(name);
    const result = await chooseNative();
    if (result) return withLength({ ...result, surface: name });
    if (cancelled()) return { status: 'cancelled', reason: 'user' };
    h.diag?.('export.background_fallback', { kind: 'video', reason: nativeFailed || 'window-hidden' });
  }
  if (deferred) return { status: 'failed', reason: 'window-hidden' };
  // Hidden Studio: the background renderer draws the real page layout without a paint. Where it cannot run at all,
  // the protected text renderer is the older fallback; a person at a visible Studio stays the last resort.
  onBackground?.();
  path('background');
  let result = await backgroundVideo(state, h, job, signal);
  if (result) result.surface = 'background';
  else if (plain) return { status: 'failed', reason: 'plain-unavailable' };
  else {
    path('text');
    const textJob = { ...job, tabIds: tabIds.filter(id => id >= 0), includeScreens: false, settle: false };
    result = { ...await unattendedVideo(state, h, textJob, model, signal), surface: 'text' };
  }
  if (result.background && result.status === 'failed' && canRetryVisible(result.reason) && !cancelled() && !nativeFailed && visible() && await onBrowserScreen()) {
    path('visible');
    const retried = await chooseNative();
    if (retried) return withLength({ ...retried, surface: 'visible' });
  }
  if (job.blankMs && result.status === 'done') result.blankMs = job.blankMs;
  if (job.failedMs && result.status === 'done') Object.assign(result, { failedMs: job.failedMs, failedIncluded: false });
  if (result.background) await reportAgentVideoResult(h, result, 'agent-background');
  return withLength(result);
}

// Reasons that say the background renderer itself could not run here. A cancel, a privacy stop or a mostly
// omitted timeline is its answer, not a reason to try another renderer.
const backgroundUnavailable = new Set(['window-load-timeout', 'window-open-failed', 'export-data-timeout', 'export-setup-timeout',
  'unsupported', 'encode', 'error', 'stalled', 'quota', 'copy']);
async function backgroundVideo(state, h, job, signal) {
  if (!h.exportSettings?.replayOffline || !globalThis.VideoEncoder || !globalThis.VideoFrame) return null;
  const result = await new Promise(resolve => {
    if (!startExportWindow(state, h, job, { signal, resolve, noRefocus: true, background: true })) resolve(null);
  });
  if (!result) return null;
  if (result.reason === 'source-marker') result.reason = 'privacy-checksum';
  if (result.status === 'failed' && backgroundUnavailable.has(result.reason) && !signal?.aborted && !state.disposed) {
    h.diag?.('export.background_fallback', { kind: 'video', reason: result.reason, via: 'protected' });
    return null;
  }
  if (result.status === 'failed' && result.reason === 'privacy-checksum') result.message = 'A protected video frame failed its pixel integrity check. No file was saved.';
  return { ...result, background: true };
}

async function unattendedVideo(state, h, job, model, caller) {
  if (!model.session.sourceRevision || !h.exportSettings?.replayOffline) return { status: 'failed', reason: 'source' };
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
  const cancel = () => controller.abort();
  const settingsChanged = (changes, area) => {
    if (area === 'local' && Object.hasOwn(changes, globalThis.ABX.privacy.SETTINGS_KEY)) cancel();
  };
  const b = buildViewerBar(job);
  b.root.querySelector('.xbar-where').textContent = 'in the background';
  b.show.remove();
  b.status.textContent = 'Preparing protected video…';
  b.cancel.onclick = cancel;
  state.exporting = true;
  window.__abxLastExport = null;
  addEventListener('pagehide', cancel, { once: true });
  chrome.storage.onChanged.addListener(settingsChanged);
  let source;
  try {
    const { openRangeSource } = await import('./core/export-range.js');
    const { renderProtectedAgentVideo } = await import('./core/protected-agent-video.js');
    source = await openRangeSource(model, model.session.sourceRevision, signal);
    const settings = { ...h.exportSettings, replayOffline: true, privateSuggested: true };
    h.diag?.('export.start', { kind: 'video', via: 'agent-background' });
    const result = await renderProtectedAgentVideo({ model, job, settings, blur: { ...structuredClone(h.blurOpts()), amounts: agentAmounts(state.settings, model.session) },
      signal, loadWindow: source.readChunks,
      progress(p) {
        b.status.textContent = p.text;
        b.bar.style.width = `${Math.min(100, p.frac * 100)}%`;
      },
      async save(blob) {
        await source.check();
        signal.throwIfAborted();
        if (state.disposed) throw new Error('Studio is closed.');
        download(blob, 'offview-recording-16x9.mp4');
        return 'viewer-requested';
      },
    });
    window.__abxLastExport = result;
    return { ...result, background: true };
  } catch {
    return { status: signal.aborted ? 'cancelled' : 'failed', reason: signal.aborted ? 'user' : 'source' };
  } finally {
    removeEventListener('pagehide', cancel);
    chrome.storage.onChanged.removeListener(settingsChanged);
    source?.close();
    state.exporting = false;
    b.root.remove();
  }
}

export function startExportWindow(state, h, job, agent = null) {
  if (state.exporting || state.disposed) return;
  if (job.tabIds?.some(id => state.removedLanes?.has(id))) {
    const tabIds = job.tabIds.filter(id => !state.removedLanes.has(id));
    if (!tabIds.length) {
      if (agent) agent.resolve({ status: 'failed', reason: 'no-tabs' });
      else h.toast('No selected tabs remain. Open Export to choose tabs.', 'triangle-alert');
      return;
    }
    job = { ...job, tabIds, story: null };
  }
  const t0 = performance.now();
  const extension = location.protocol === 'chrome-extension:';
  launchRetries.get(state)?.();
  const full = excludeVideoLanes(h.exportSnapshot?.model || state.model, state.removedLanes);
  const m = job.pageOnly ? pageOnlyModel(full) : job.includeScreens ? full : withoutScreens(full);
  const selected = job.kind === 'video' ? selectVideoModel(m, job.tabIds) : job.includeFailed ? m : withoutFailedPages(m);
  const snapshot = { ...selected, session: structuredClone(m.session) };
  if (job.presentation === 'plain') snapshot.end = job.range.to;
  // an unblurred copy that keeps what the person hid by hand: no category is blurred, single marks and words are
  if (job.handOnly) snapshot.session.pageBlur = { ...snapshot.session.pageBlur, enabled: true, chosen: true, categories: Object.fromEntries(Object.keys(blurLabels).map(k => [k, false])) };
  // a blurred copy of a recording whose blur is off
  if (job.covered) snapshot.session.pageBlur = { ...snapshot.session.pageBlur, enabled: true, chosen: true };
  // without blur the messages are the words as they were said, not their protected copy
  if (job.unblurred || job.handOnly) Object.assign(snapshot, saidModel(snapshot));
  if (agent) snapshot.session.name = 'Offview-recording';
  if (job.pageOnly) snapshot.tabs = projectedTabs(snapshot.tabs);
  const dlog = h.diag || (() => {});
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  const compact = extension && !!globalThis.CanvasRenderingContext2D?.prototype.drawElementImage &&
    !!globalThis.HTMLCanvasElement?.prototype.requestPaint;
  const size = exportWindowSize(job, screen, devicePixelRatio, compact);
  dlog('export.start', { kind: job.kind, format: job.format, speed: job.speed, rangeMs: Math.round(job.range.to - job.range.from), unblurred: !!job.unblurred, showPrivate: !!job.showPrivate, tabs: m.tabs.length, window: `${size.w}x${size.h}` });
  window.__abxLastExport = null;
  let result = null, win = null, nativeWindowId, nativeTabId, poll = 0, launchTimer = 0, firstTimer = 0, last = {};
  let progressTimer = 0, stopping = false;
  let launchPhase = 'window-load-timeout', launching = true, focusRequested = false, inline = false, dialog, frame;
  let studioRetries = 0;
  let launchDeadline = t0 + LIMITS.launchMs;
  const firstDeadline = t0 + LIMITS.launchFirstMs;
  const focusRun = makeRun();
  const studioRun = makeRun();
  const bar = buildViewerBar(job);
  const onWindowRemoved = windowId => { if (windowId === nativeWindowId) finish({ status: 'cancelled', reason: 'window' }); };
  const closeNative = windowId => {
    try { chrome.windows.remove(windowId).catch(() => {}); } catch (e) { /* window already closed */ }
  };
  const disposePopup = (close) => {
    clearInterval(poll);
    focusRun.abort('cancel');
    if (nativeWindowId != null) {
      chrome.windows.onRemoved?.removeListener(onWindowRemoved);
      if (close) closeNative(nativeWindowId);
    }
    nativeWindowId = nativeTabId = null;
    try { if (close && win && !win.closed) win.close(); } catch (e) { /* window closed */ }
    win = null;
  };
  const finish = (x, launchFailure = false) => {
    if (result) return;
    if (x.status === 'failed' && toBackground(x.reason)) return;
    clearTimeout(progressTimer);
    bar.finish.remove();
    if (x.status === 'cancelled' && (x.reason === 'window' || host.windowClosed)) {
      const resume = last.checkpoint ? ' Retry to resume from the last available checkpoint.' : '';
      x = { ...x, reason: 'window', frames: x.frames ?? last.frames, message: 'Export window closed. No download was requested.' + resume };
    }
    result = x;
    host.ended = true;
    agent?.signal?.removeEventListener('abort', cancel);
    studioRun.abort('cancel');
    clearTimeout(launchTimer);
    clearTimeout(firstTimer);
    const ms = Math.round(performance.now() - t0);
    window.__abxLastExport = Object.assign({ ms }, x);
    const common = { kind: job.kind, ms, ...(agent ? { agent: true } : {}), partial: !!x.partial, bytes: x.bytes || 0, delivery: x.delivery || null, frames: x.frames ?? last.frames, steps: x.steps ?? last.steps, images: x.images ?? last.images };
    if (agent?.noRefocus && backgroundFallbackReasons.has(x.reason)) dlog('export.native_interrupted', { ...common, reason: x.reason });
    else if (x.status === 'cancelled') dlog('export.cancelled', { ...common, reason: x.reason });
    else if (x.status === 'failed') dlog('export.failed', { ...common, reason: x.reason, error: x.error || 'Error', message: x.message, diag: x.diag || (launchFailure ? { attempt: host.attempt, surface: inline ? 'studio-tab' : 'popup' } : null) });
    else dlog(x.unconfirmed ? 'export.rendered' : 'export.done', { ...common, mime: x.mime || '', diag: x.diag || null });
    if (state.exportHost === host) {
      state.exportHost = null;
      state.exporting = false;
    }
    if (x.reason === 'window') h.toast(x.message || 'Export window closed. Nothing was saved.', 'x');
    try { host.abort?.('cancel'); } catch (e) { /* window already closed */ }
    disposePopup(launchFailure || !x.retry);
    dialog?.close();
    dialog?.remove();
    frame?.remove();
    dialog = frame = null;
    bar.show.onclick = null;
    if (!agent && (launchFailure || (inline && x.retry) || (extension && job.kind === 'video' && (x.reason === 'window' || x.status === 'failed' && !x.retry)))) {
      const dismiss = () => {
        bar.root.remove();
        bar.cancel.onclick = bar.retry.onclick = null;
        launchRetries.delete(state);
      };
      launchRetries.set(state, dismiss);
      bar.root.querySelector('.xbar-head b').textContent = x.reason === 'window' ? 'Video export interrupted' : job.kind === 'video' ? 'Video export failed' : 'SOP export failed';
      bar.root.querySelector('.xbar-where').remove();
      bar.bar.parentElement.remove();
      bar.status.textContent = `${x.message}${x.frames ? ` (${x.frames} frames)` : ''}`;
      bar.show.remove();
      bar.cancel.textContent = 'Dismiss';
      bar.cancel.disabled = false;
      bar.cancel.onclick = dismiss;
      bar.retry.hidden = false;
      bar.retry.style.removeProperty('display');
      bar.retry.onclick = () => startExportWindow(state, h, job);
      document.body.appendChild(bar.root);
      bar.retry.focus();
    } else {
      bar.root.remove();
      bar.cancel.onclick = null;
    }
    Object.assign(host, { model: null, job: null, knownNames: null, selfTerms: null, settings: null, blurOpts: null, abort: null, save: null, startup: null, ready: null, claim: null, ownsFrame: null, launchFailed: null, recoverStudio: null, progress() {}, toast() {}, diag() {} });
    if (agent) {
      const omissions = agent.background ? videoOmissions(x, true) : null;
      if (x.status === 'done' && x.delivery === 'viewer-requested' && (!agent.background || omissions)) {
        agent.resolve({ status: 'done', bytes: x.bytes, frames: x.frames, mime: x.mime, partial: !!x.partial, delivery: x.delivery,
          ...(x.diag?.held && { held: x.diag.held }),
          ...(omissions || { omittedScenes: [], omittedDurationMs: 0, timelineDurationMs: x.durationMs }),
          ...(agent.background && { width: x.width, height: x.height, durationMs: x.durationMs, diag: x.diag }) });
      } else {
        const reason = x.status === 'done' ? 'privacy' : x.reason || 'error';
        agent.resolve({ status: x.status === 'cancelled' ? 'cancelled' : 'failed', reason,
          ...(x.diag?.plainFailure && { plainFailure: x.diag.plainFailure }),
          message: launchFailures[reason] || x.message || 'The protected Studio export did not complete.',
          ...(reason === 'omitted-majority' && omissions), ...(agent.background && { diag: x.diag }) });
      }
    }
  };
  const tryStudio = (reason) => {
    if (result || !launching || inline || !extension || !popupLaunchFailures.has(reason) || performance.now() >= launchDeadline) return false;
    rememberStudioExport();
    dlog('export.launch_fallback', { kind: job.kind, ms: Math.round(performance.now() - t0), reason, via: 'studio-tab' });
    openStudio(2);
    return true;
  };
  const failLaunch = (reason, message = inline && reason === 'window-paint-timeout'
    ? `Studio could not paint a verified export frame. ${studioRetry}` : launchFailures[reason]) => {
    if (!tryStudio(reason) && !toBackground(reason)) finish({ status: 'failed', reason, message, retry: true }, true);
  };
  // A person's video does not need Studio in front: when Studio (or the export window) is hidden or covered, at
  // startup or while it renders, the export starts again on the background renderer, the one agent exports use, and
  // the download arrives as usual. Nothing brings Studio or a window to the front. Needs Offline replay (the
  // background renderer never loads site assets) and WebCodecs; without them the export fails as before.
  function toBackground(reason) {
    if (result || stopping || !personBackground || host.background || reason !== 'window-hidden') return false;
    clearTimeout(progressTimer);
    bar.finish.hidden = true;
    dlog('export.background_fallback', { kind: job.kind, reason, via: 'person', phase: launching ? 'startup' : 'render', attempt: host.attempt + 1, frames: last.frames || 0 });
    host.attempt += 1;
    try { host.abort?.('cancel'); } catch (e) { /* window closed */ }
    host.abort = null;
    host.windowClosed = false;
    clearTimeout(firstTimer);
    disposePopup(true);
    dialog?.close();
    dialog?.remove();
    frame?.remove();
    dialog = frame = null;
    last = {};
    launching = true;
    launchDeadline = performance.now() + LIMITS.launchMs;
    bar.bar.style.width = '0%';
    document.body.appendChild(bar.root);
    openBackground();
    bar.status.textContent = 'Studio is hidden, so the video renders in the background…';
    return true;
  }
  const personBackground = !agent && extension && job.kind === 'video' && state.settings?.replayOffline !== false &&
    !!globalThis.VideoEncoder && !!globalThis.VideoFrame;
  const blurOptions = structuredClone(h.blurOpts());
  const settings = structuredClone(h.exportSettings || state.settings);
  const watchProgress = () => {
    if (agent || job.kind !== 'video' || result || launching) return;
    clearTimeout(progressTimer);
    progressTimer = setTimeout(() => {
      finish({ status: 'failed', reason: 'stalled', frames: last.frames,
        message: 'The export stopped responding. No file was requested. Retry with the same settings to resume an available checkpoint.' });
    }, Math.max(LIMITS.permissionMs, LIMITS.finishMs, LIMITS.watchdogMs) + 5000);
  };
  const personalLayer = !agent && editableBlur(snapshot.session);
  const studioPages = !agent && h.pane && job.kind === 'video' ? studioVideoSettings(settings, snapshot.session, state.privateView) : undefined;
  if (personalLayer) Object.assign(blurOptions, studioPageOptions(blurOptions, settings, snapshot.session));
  if (agent) Object.assign(blurOptions, { companies: true, amounts: agentAmounts(settings, snapshot.session) });
  if (studioPages) settings.privateSites = studioPages.privateSites;
  if (agent || job.presentation === 'plain') Object.assign(settings, { replayOffline: true, privateSuggested: true });
  // without blur only the sites the person listed stay covered, not the suggested ones
  if (!agent && (job.unblurred || job.handOnly) && !state.privateView) settings.privateSuggested = false;
  const host = {
    id, attempt: 1, inline: false, background: false, noRefocus: !!agent?.noRefocus, recoversHidden: personBackground, personVideo: !agent && extension && job.kind === 'video', nativeAvailable: compact, job: { ...structuredClone(job), studioPages, personalLayer }, model: snapshot, indexed: !!state.replay, limits: { ...LIMITS },
    knownNames: new Set(job.pageOnly ? blurOptions.knownNames : state.knownNames),
    selfTerms: new Set(job.pageOnly ? blurOptions.self : h.exportSnapshot?.selfTerms || state.selfTerms),
    recordingRevision: state.replay && state.db && state.sessionId === m.session?.id ? m.session.sourceRevision : undefined,
    recordingId: state.db && state.sessionId === m.session?.id ? state.sessionId : null,
    settings, blurOpts: () => blurOptions, diag: dlog, abort: null, destination: h.destination,
    toast: (text, ic) => h.toast(text, ic),
    save(blob, name, video) {
      if (state.disposed || window.closed || state.exportHost !== host || result || agent?.signal?.aborted || host.published) return false;
      host.published = true;
      if (video && !agent && extension) {
        offerVideoSave({ blob: structuredClone(blob), name, ...video, destination: h.destination, download,
          verified() {
            if (result && window.__abxLastExport?.diag === result.diag) Object.assign(window.__abxLastExport, { unconfirmed: false, delivery: 'file-verified' });
          } });
      } else download(blob, name);
      return true;
    },
    progress(p) {
      watchProgress();
      if (p.stopping) stopping = true;
      if (p.finalizing || stopping) {
        bar.finish.hidden = true;
        if (stopping) bar.cancel.disabled = true;
      }
      last = Object.assign(last, p);
      if (p.frac != null) bar.bar.style.width = (Math.min(1, p.frac) * 100).toFixed(1) + '%';
      if (p.text) bar.status.textContent = p.text;
    },
    startup(phase, text) {
      if (result || performance.now() >= launchDeadline) {
        if (!result) failLaunch(launchFailureReason());
        return false;
     }
     launchPhase = phase;
      if (performance.now() >= firstDeadline && tryStudio(phase)) return false;
      if (phase === 'window-hidden' && nativeWindowId != null && !focusRequested) focus();
      bar.status.textContent = text;
      return true;
    },
    ready() {
      if (!host.startup(launchPhase, 'Starting export…')) return false;
      launching = false;
      watchProgress();
      if (!agent && job.kind === 'video') bar.finish.hidden = false;
      clearTimeout(launchTimer);
      clearTimeout(firstTimer);
      if (inline && !host.background) {
        bar.root.remove();
        if (!agent?.noRefocus) frame.focus();
      }
      return true;
    },
    claim(tabId, windowId) {
      if (result || inline) return false;
      if (nativeTabId == null) return null;
      return nativeTabId === tabId && nativeWindowId === windowId;
    },
    ownsFrame: view => inline && !result && frame?.contentWindow === view,
    recoverStudio: (view, run, hidden) => host.ownsFrame(view) && recoverStudio(run, hidden),
    launchFailed: failLaunch,
    done: finish,
  };
  const cancel = () => { if (!launching && host.abort) host.abort('cancel'); else finish({ status: 'cancelled', reason: 'user' }); };
  bar.cancel.onclick = cancel;
  bar.finish.onclick = () => {
    if (!launching && !result && host.abort && !stopping) host.abort('finish');
  };
  const focus = () => {
    try { win?.focus(); } catch (e) { /* window already closed */ }
    if (nativeWindowId != null) {
      focusRequested = true;
      const attempt = host.attempt;
      focusExportWindow(nativeWindowId, size, focusRun)
        .then(via => { if (!result && !inline) dlog('export.launch_focus', { kind: job.kind, attempt, via }); });
    }
  };
  bar.show.onclick = focus;
  state.exportHost = host;
  state.exporting = true;
  h.setPlaying(false);
  const url = new URL('./export.html', location.href);
  url.searchParams.set('id', id);
  const launchAttempt = via => dlog('export.launch_attempt', { kind: job.kind, attempt: host.attempt, via, ms: Math.round(performance.now() - t0) });
  const launchFailureReason = () => inline && !host.background && studioHidden() ? 'window-hidden' : launchPhase;
  const armLaunch = () => {
    clearTimeout(launchTimer);
    launchTimer = setTimeout(() => { if (launching) failLaunch(launchFailureReason()); }, Math.max(0, launchDeadline - performance.now()));
  };
  const restoreStudioFocus = async (run, end, force = false) => {
    if (agent?.noRefocus || personBackground) return;
    const deadline = Math.min(end, performance.now() + LIMITS.studioFocusMs);
    const wait = op => {
      studioRun.check();
      run.check();
      if (result || state.disposed || state.exportHost !== host) return TIMEOUT;
      if (performance.now() >= deadline) return TIMEOUT;
      return run.wait(op(), Math.max(0, deadline - performance.now()));
    };
    let via = 'studio-focus-failed';
    try {
      const tab = await wait(() => chrome.tabs.getCurrent());
      if (tab?.id == null || tab.windowId == null) return;
      const active = tab.active ? tab : await wait(() => chrome.tabs.update(tab.id, { active: true }));
      if (!active || active === TIMEOUT || !active.active) return;
      const ownerWindow = await wait(() => chrome.windows.get(tab.windowId));
      if (!ownerWindow || ownerWindow.id !== tab.windowId || active.windowId !== tab.windowId) return;
      const minimized = ownerWindow.state === 'minimized';
      if (minimized) await wait(() => chrome.windows.update(ownerWindow.id, { state: 'normal' }));
      const focused = ownerWindow.focused && !minimized && !force ? ownerWindow :
        await wait(() => chrome.windows.update(ownerWindow.id, { focused: true }));
      if (focused?.focused && focused.state !== 'minimized') via = minimized ? 'studio-normalize-focus' : 'studio-focus';
    } catch (e) { /* browser declined focus */ }
    finally {
      if (!result && launching) dlog('export.launch_focus', { kind: job.kind, attempt: host.attempt, via });
    }
  };
  const recoverStudio = async (run, hidden) => {
    if (agent?.noRefocus || personBackground) return !hidden();
    const phase = launching ? 'startup' : 'render';
    const deadline = Math.min(launching ? launchDeadline : Infinity, performance.now() + LIMITS.studioRecoveryMs);
    while (hidden() && !result && studioRetries < 2 && performance.now() < deadline) {
      run.check();
      dlog('export.visibility_retry', { kind: job.kind, phase, retry: ++studioRetries });
      await restoreStudioFocus(run, deadline, true);
      const until = Math.min(deadline, performance.now() + LIMITS.studioSettleMs);
      while (hidden() && !result && performance.now() < until) {
        await run.sleep(Math.min(75, until - performance.now()));
      }
    }
    run.check();
    const visible = !result && !hidden() && performance.now() < deadline;
    if (!result) dlog('export.visibility_recovery', { kind: job.kind, phase, retries: studioRetries, visible });
    return visible;
  };
  const ensureStudioVisible = async (restore = false) => {
    let changed;
    try {
      if (personBackground && studioHidden()) {
        failLaunch('window-hidden');
        return false;
      }
      if (restore || studioHidden()) {
        launchPhase = 'window-hidden';
        bar.status.textContent = 'Bringing the Offview Studio tab to the front…';
        await restoreStudioFocus(studioRun, launchDeadline, studioHidden());
      }
      if (studioHidden()) bar.status.textContent = studioTab;
      if (inline && studioHidden() && !(await recoverStudio(studioRun, studioHidden))) {
        if (!result) failLaunch('window-hidden');
        return false;
      }
      while (studioHidden()) {
        await studioRun.wait(new Promise(resolve => {
          changed = () => { if (!studioHidden()) resolve(); };
          document.addEventListener('visibilitychange', changed);
          changed();
        }));
        document.removeEventListener('visibilitychange', changed);
      }
      return !result && performance.now() < launchDeadline;
    } catch (e) { return false; }
    finally { document.removeEventListener('visibilitychange', changed); }
  };
  async function openStudio(attempt) {
    inline = host.inline = true;
    host.attempt = attempt;
    try { host.abort?.('cancel'); } catch (e) { /* window closed */ }
    host.abort = null;
    host.windowClosed = false;
    clearTimeout(firstTimer);
    disposePopup(true);
    bar.root.querySelector('.xbar-where').textContent = 'in this Studio tab';
    bar.show.remove();
    launchAttempt('studio-tab');
    armLaunch();
    if (!(await ensureStudioVisible(true)) || result) return;
    launchPhase = 'window-load-timeout';
    const inlineUrl = new URL(url);
    inlineUrl.searchParams.delete('owner');
    inlineUrl.searchParams.set('surface', 'studio');
    dialog = document.createElement('dialog');
    dialog.className = 'xstudio';
    dialog.setAttribute('aria-label', 'Export in Studio');
    dialog.addEventListener('cancel', e => { e.preventDefault(); cancel(); });
    frame = document.createElement('iframe');
    frame.title = 'Offview export in Studio';
    frame.allow = "display-capture 'none'";
    frame.src = inlineUrl.href;
    bar.status.textContent = 'Opening the export in Studio…';
    dialog.append(frame, bar.root);
    document.body.appendChild(dialog);
    try {
      if (agent?.noRefocus) dialog.open = true;
      else {
        dialog.showModal();
        bar.cancel.focus();
      }
    }
    catch (e) { failLaunch('window-open-failed', 'The export could not open in Studio.'); }
  }
  // The background surface is the same export page in a frame nobody sees: it needs no paint, focus or visibility.
  function openBackground() {
    inline = host.inline = host.background = true;
    bar.root.querySelector('.xbar-where').textContent = 'in the background';
    bar.show.remove();
    bar.status.textContent = 'Preparing the background renderer…';
    launchAttempt('background');
    armLaunch();
    const backgroundUrl = new URL(url);
    backgroundUrl.searchParams.set('surface', 'background');
    frame = document.createElement('iframe');
    frame.className = 'xbackground';
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.inert = true;
    frame.allow = "display-capture 'none'";
    frame.src = backgroundUrl.href;
    document.body.appendChild(frame);
  }
  if (agent) {
    agent.signal?.addEventListener('abort', cancel, { once: true });
    if (agent.signal?.aborted) cancel();
    else if (agent.background) openBackground();
    else openStudio(1);
    return host;
  }
  // A person's video renders in the worker's offscreen document (core/export-queue.js) when it can: Studio may then be
  // hidden, minimized or closed, and no window opens or takes focus. Save as keeps its chosen file on the Studio path.
  // The suites that cover the Studio renderers (still used for Save as and without WebCodecs) set __abxExportInStudio.
  if (personBackground && !h.destination && window.__abxExportInStudio !== true) {
    armLaunch();
    bar.root.querySelector('.xbar-where').textContent = 'in the background';
    bar.show.remove();
    bar.status.textContent = 'Starting the export in the background…';
    void handOffExport(state, host, job).then(jobId => {
      if (result) {
        if (jobId) chrome.runtime.sendMessage({ exportJob: 'cancel', id: jobId }).catch(() => {});
        return;
      }
      if (!jobId) {
        dlog('export.offscreen_unavailable', { kind: job.kind });
        launchHere();
        return;
      }
      result = { status: 'background', job: jobId };
      clearTimeout(launchTimer);
      clearTimeout(firstTimer);
      studioRun.abort('cancel');
      focusRun.abort('cancel');
      if (state.exportHost === host) {
        state.exportHost = null;
        state.exporting = false;
      }
      bar.root.remove();
      bar.cancel.onclick = bar.finish.onclick = null;
      Object.assign(host, { model: null, job: null, knownNames: null, selfTerms: null, settings: null, blurOpts: null, save: null });
      const ms = Math.round(performance.now() - t0);
      window.__abxLastExport = { status: 'background', job: jobId, ms };
      dlog('export.offscreen', { kind: job.kind, ms });
      followBackgroundExport(h, job, jobId);
    });
    return host;
  }
  launchHere();
  return host;
  function launchHere() {
    if (extension && !compact && job.presentation === 'plain') { openBackground(); return; }
    armLaunch();
    const refused = () => failLaunch('window-open-failed', 'The export window could not be opened.');
    if (extension) {
      const open = async () => {
        try {
          const owner = await chrome.tabs.getCurrent().catch(() => null);
          const ownerWindow = personBackground && owner?.active && !studioHidden()
            ? await chrome.windows.get(owner.windowId).catch(() => null) : null;
          if (result || inline || performance.now() >= launchDeadline) return;
          if (personBackground && (!ownerWindow?.focused || ownerWindow.state === 'minimized' || studioHidden())) {
            dlog('export.background_fallback', { kind: job.kind, reason: 'window-hidden', via: 'person', phase: 'startup', attempt: 1, frames: 0 });
            openBackground();
            return;
          }
          if (useStudioExport()) { openStudio(1); return; }
          if (studioHidden() && (!(await ensureStudioVisible()) || result)) return;
          if (owner?.id == null) { refused(); return; }
          launchAttempt('chrome-windows-create');
          launchPhase = 'window-load-timeout';
          firstTimer = setTimeout(() => tryStudio(launchPhase), Math.max(0, firstDeadline - performance.now()));
          url.searchParams.set('owner', owner.id);
          const created = await chrome.windows.create({ url: url.href, type: 'popup', state: 'normal', focused: true, width: size.w, height: size.h, left: size.left, top: size.top });
          if (result || inline) { if (created?.id != null) closeNative(created.id); return; }
          if (created?.id == null) { refused(); return; }
          nativeWindowId = created.id;
          chrome.windows.onRemoved?.addListener(onWindowRemoved);
          const tabs = created.tabs || await focusRun.wait(chrome.tabs.query({ windowId: created.id }));
          if (result || inline) return;
          const tab = tabs.find(t => t.url === url.href || t.pendingUrl === url.href);
          if (tab?.id == null) { refused(); return; }
          nativeTabId = tab.id;
          dlog('export.launch_created', { kind: job.kind, attempt: host.attempt, focused: created.focused, state: created.state, active: tab.active });
          if (!created.focused || created.state !== 'normal' || !tab.active || isOffscreen(created)) focus();
        } catch (e) { if (!result && !inline) refused(); }
      };
      void open();
      return;
    }
    launchAttempt('window-open');
    try { win = window.open(url.href, 'abx-export-' + id, `popup,width=${size.w},height=${size.h},left=${size.left},top=${size.top}`); } catch (e) { /* handled below */ }
    if (!win) { refused(); return; }
    focus();
    poll = setInterval(() => { if (win.closed) finish({ status: 'cancelled', reason: 'window' }); }, 250);
  }
}

// Hands a person's video to the worker's background export queue: everything the renderer needs goes into the job
// store (core/export-jobs.js), and the worker renders it in its offscreen document. Resolves with the job id, or
// null when that is not possible here (the caller then renders in Studio as before).
async function handOffExport(state, host, job) {
  try {
    const { putJobPackage, deleteJobPackage, newJobId } = await import('./core/export-jobs.js');
    const id = newJobId();
    // With Offview Cloud paired, the finished MP4 is kept for its upload review, as Studio's save card offers it.
    const cloudReceipt = job.kind === 'video' && !job.separate && !!(await import('./core/cloud-upload.js')
      .then(m => m.callCloud('status')).then(s => s?.origin, () => null).catch(() => null));
    await putJobPackage(id, { cloudReceipt,
      job: host.job, model: host.model, indexed: host.indexed, limits: host.limits, settings: host.settings, blurOptions: host.blurOpts(),
      knownNames: [...host.knownNames], selfTerms: [...host.selfTerms], recordingRevision: host.recordingRevision, recordingId: host.recordingId,
      createdAt: Date.now(),
    });
    const title = `${state.model?.session?.name || 'Recording'} · ${job.clean ? 'clean lanes' : job.format === '9x16' ? 'vertical' : job.format === '1x1' ? 'square' : 'video'}`;
    const r = await chrome.runtime.sendMessage({ exportJob: 'start', id, sessionId: state.sessionId, title, ...(job.agentJob && { agentJob: true }) }).catch(() => null);
    if (r?.ok) return id;
    await deleteJobPackage(id).catch(() => {});
  } catch (e) { /* not storable here: render in Studio */ }
  return null;
}

// Studio's view of a background export: progress, Cancel, and the result. Closing Studio does not stop the export;
// the toolbar panel and Library show the same job.
function followBackgroundExport(h, job, id) {
  const b = buildViewerBar(job);
  b.root.querySelector('.xbar-where').textContent = 'in the background';
  b.show.remove();
  b.status.textContent = 'Rendering in the background. You can close Studio; the Offview panel and Library show progress.';
  b.cancel.onclick = () => { b.cancel.disabled = true; chrome.runtime.sendMessage({ exportJob: 'cancel', id }).catch(() => {}); };
  const KEY = 'abxExportJobs';
  let ended = false;
  const stop = () => { ended = true; clearInterval(timer); document.removeEventListener('visibilitychange', ask); chrome.storage.onChanged.removeListener(changed); removeEventListener('pagehide', stop); };
  const show = j => {
    if (!j || ended) return;
    if (j.status === 'queued' || j.status === 'running' || j.status === 'delivering') {
      if (j.status === 'delivering') b.cancel.disabled = true;
      if (j.frac != null) b.bar.style.width = (Math.min(1, j.frac) * 100).toFixed(1) + '%';
      if (j.text) b.status.textContent = `${j.text} · You can close Studio.`;
      return;
    }
    stop();
    window.__abxLastExport = { status: j.status, job: id, bytes: j.bytes, frames: j.frames, delivery: j.delivery, where: j.where, message: j.message };
    if (j.status === 'done') {
      b.root.remove();
      // the saved file's place and one button to get there; with a copy kept for Offview Cloud, the same in that card
      if (j.receipt) void import('./ui/export-jobs.js').then(m => m.offerReceiptUpload(j)).then(shown => shown || import('./ui/export-saved.js').then(m => m.savedCard(j, { clean: job.clean })));
      else void import('./ui/export-saved.js').then(m => m.savedCard(j, { clean: job.clean }));
      return;
    }
    if (j.status === 'cancelled') { b.root.remove(); h.toast('Export cancelled. Nothing was saved. Retry or discard it in the panel or Library.', 'x'); return; }
    b.root.querySelector('.xbar-head b').textContent = 'Video export failed';
    b.bar.parentElement.remove();
    b.status.textContent = j.message || 'The export failed. Nothing was saved.';
    b.cancel.disabled = false;
    b.cancel.textContent = 'Discard';
    b.cancel.title = 'Removes this export and its data. Retry is no longer possible.';
    b.cancel.onclick = () => {
      b.cancel.disabled = b.retry.disabled = true;
      chrome.runtime.sendMessage({ exportJob: 'dismiss', id }).then(r => {
        if (r?.ok) { b.root.remove(); return; }
        b.cancel.disabled = b.retry.disabled = false;
        b.status.textContent = r?.error || 'Offview could not discard this export. Try again.';
      }, () => { b.cancel.disabled = b.retry.disabled = false; });
    };
    b.retry.hidden = false;
    b.retry.style.removeProperty('display');
    b.retry.onclick = () => {
      b.root.remove();
      chrome.runtime.sendMessage({ exportJob: 'retry', id }).then(r => { if (r?.ok) followBackgroundExport(h, job, id); else h.toast(r?.error || 'This export can no longer be retried.', 'triangle-alert'); }, () => {});
    };
  };
  function changed(changes, area) {
    if (area === 'local' && changes[KEY]) show(changes[KEY].newValue?.find(j => j.id === id));
  }
  chrome.storage.onChanged.addListener(changed);
  addEventListener('pagehide', stop);
  chrome.storage.local.get(KEY).then(got => show(got[KEY]?.find(j => j.id === id)), () => {});
  // A page in the background can miss a change of the store: the worker is asked as well, so an export that has ended
  // never goes on here.
  function ask() { chrome.runtime.sendMessage({ exportJob: 'list' }).then(r => show(r?.jobs?.find(j => j.id === id)), () => {}); }
  const timer = setInterval(ask, 5000);
  document.addEventListener('visibilitychange', ask);
}

function isOffscreen(w) {
  const { availLeft = 0, availTop = 0, availWidth, availHeight } = screen;
  return w.left + w.width <= availLeft || w.top + w.height <= availTop ||
    w.left >= availLeft + availWidth || w.top >= availTop + availHeight;
}

async function focusExportWindow(windowId, size, run) {
  const deadline = performance.now() + 3000;
  const wait = p => run.wait(p, Math.max(0, deadline - performance.now()));
  try {
    const w = await wait(chrome.windows.get(windowId, { populate: true }));
    if (!w || w === TIMEOUT || performance.now() >= deadline) return 'focus-failed';
    if (w.state !== 'normal') {
      const normalized = await wait(chrome.windows.update(w.id, { state: 'normal' }));
      if (!normalized || normalized === TIMEOUT || performance.now() >= deadline) return 'focus-failed';
    }
    const tab = w.tabs?.[0];
    if (tab?.id != null && !tab.active) {
      const active = await wait(chrome.tabs.update(tab.id, { active: true }));
      if (!active || active === TIMEOUT || performance.now() >= deadline) return 'focus-failed';
    }
    const bounds = isOffscreen(w) ? { left: size.left, top: size.top } : {};
    const focused = await wait(chrome.windows.update(w.id, { ...bounds, focused: true }));
    if (focused && focused !== TIMEOUT) return w.state === 'normal' ? 'chrome-focus' : 'chrome-normalize-focus';
  } catch (e) { /* window closed or browser declined focus */ }
  return 'focus-failed';
}

function buildViewerBar(job) {
  const root = document.createElement('div');
  root.className = 'xbar';
  root.setAttribute('role', 'status');
  root.setAttribute('aria-label', 'Export progress');
  root.innerHTML = `<div class="xbar-head">${icon(job.kind === 'video' ? 'film' : 'file-down', 16)}<b>${job.kind === 'video' ? 'Exporting video' : 'Exporting SOP'}</b><span class="xbar-where">in its own window</span></div>
    <div class="progress"><i style="width:0%"></i></div>
    <span class="xbar-status num">Opening the export window…</span>
    <div class="xbar-foot"><span class="grow"></span><button class="btn btn-sm btn-ghost" data-show>Show window</button><button class="btn btn-sm" data-cancel>Cancel</button><button class="btn btn-sm btn-primary" data-finish hidden>Stop and save</button><button class="btn btn-sm btn-primary" data-retry hidden style="display:none">Retry</button></div>`;
  document.body.appendChild(root);
  return { root, bar: root.querySelector('.progress > i'), status: root.querySelector('.xbar-status'), cancel: root.querySelector('[data-cancel]'), show: root.querySelector('[data-show]'), retry: root.querySelector('[data-retry]'), finish: root.querySelector('[data-finish]') };
}

function videoEncoderLikely() { return !!(globalThis.VideoEncoder && globalThis.VideoFrame && globalThis.isSecureContext); }

export function captureIdentity() {
  try {
    const handle = crypto.randomUUID();
    navigator.mediaDevices.setCaptureHandleConfig({ handle, exposeOrigin: false, permittedOrigins: [location.origin] });
    return handle;
  } catch (e) { return null; }
}

export function requestStream() {
  // Size limits come after the capture is restricted to the composition (runExport): set here, Chrome letterboxes.
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 60, cursor: 'never' }, audio: false,
    preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', systemAudio: 'exclude', monitorTypeSurfaces: 'exclude',
  });
}

// Activates this tab and focuses its window (extension pages only); never waits more than 2 s.
async function bringToFront(run) {
  const until = performance.now() + 2000;
  const wait = p => run.wait(p, Math.max(0, until - performance.now()));
  try {
    if (!(globalThis.chrome && chrome.tabs && chrome.tabs.getCurrent)) return;
    const t = await wait(chrome.tabs.getCurrent());
    if (!t || t === TIMEOUT || performance.now() >= until) return;
    const active = await wait(chrome.tabs.update(t.id, { active: true }));
    if (active !== TIMEOUT && chrome.windows && performance.now() < until) await wait(chrome.windows.update(t.windowId, { focused: true }));
  } catch (e) { run.check(); }
}

// ---------- bounded waits ----------
function bounded(p, ms) {
  let t;
  return Promise.race([p, new Promise((r) => { t = setTimeout(() => r(TIMEOUT), ms); })]).finally(() => clearTimeout(t));
}

// One export run: the stop reason, the progress clock for the watchdog, and waits that end on stop.
export function makeRun() {
  const controller = new AbortController();
  const run = {
    stop: null, signal: controller.signal,
    progressAt: performance.now(),
    abort(kind, message) { if (!run.stop) { run.stop = new Stop(kind, message); controller.abort(run.stop); } },
    progress() { run.progressAt = performance.now(); },
    check() { if (run.stop) throw run.stop; },
    // The value of p, or TIMEOUT after ms; throws at once when the run stops.
    wait(p, ms) {
      run.check();
      return new Promise((resolve, reject) => {
        const finish = (fn, value) => {
          clearTimeout(timer);
          run.signal.removeEventListener('abort', abort);
          fn(value);
        };
        const abort = () => finish(reject, run.stop);
        const timer = ms == null ? null : setTimeout(() => finish(resolve, TIMEOUT), ms);
        run.signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(p).then(v => finish(resolve, v), e => finish(reject, e));
      });
    },
    sleep(ms) { return run.wait(new Promise(() => {}), ms); },
  };
  return run;
}

// The value of p, or TIMEOUT after ms. The wait has its own end, so the watchdog leaves it alone.
async function patient(run, p, ms) {
  for (const end = performance.now() + ms; ;) {
    const left = end - performance.now();
    if (left <= 0) return TIMEOUT;
    const value = await run.wait(p, Math.min(left, 5000));
    run.progress();
    if (value !== TIMEOUT) return value;
  }
}

const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
// A hidden document gets no animation frames and its timers are throttled; a message task still runs at once.
const nextTask = () => new Promise((r) => {
  const ch = new MessageChannel();
  ch.port1.onmessage = () => { ch.port1.close(); r(); };
  ch.port2.postMessage(0);
});
const nextFrame = c => (c.h.background ? nextTask() : raf());

// A hidden page holds its timers back, up to a second. The replayer builds parts of a page from timers that ask for
// "as soon as possible" (the first snapshot of a new replayer, the document of a nested frame), so whether a frame
// showed that part depended on when the browser let the timer run. On the background surface such a timer is a
// message task instead: after the current task, in order, at once. A longer timer stays a timer.
function promptTimers(win) {
  if (win.__abxPromptTimers) return;
  win.__abxPromptTimers = true;
  const set = win.setTimeout, clear = win.clearTimeout, waiting = new Map(), ch = new MessageChannel();
  let ids = 0;
  ch.port1.onmessage = (e) => {
    const run = waiting.get(e.data);
    if (!run) return;
    waiting.delete(e.data);
    run();
  };
  win.setTimeout = function (fn, ms, ...args) {
    if (typeof fn !== 'function' || ms > 4) return set.call(win, fn, ms, ...args);
    const id = -(++ids);
    waiting.set(id, () => fn(...args));
    ch.port2.postMessage(id);
    return id;
  };
  win.clearTimeout = function (id) { if (id < 0) waiting.delete(id); else clear.call(win, id); };
}

// Captured frames. With MediaStreamTrackProcessor each frame arrives as a VideoFrame; its pixels are copied out
// (RGBA) and put on a canvas, and the frame is closed at once. Drawing a <video> (or an ImageBitmap of it) into a
// canvas goes through the renderer's shared image decode cache instead, which keeps every frame (8 MB at 1080p)
// up to its budget until the machine runs short of memory. The <video> path stays as a fallback.
async function frameSource(run, stream) {
  const track = stream.getVideoTracks()[0];
  if (globalThis.MediaStreamTrackProcessor && globalThis.VideoFrame && VideoFrame.prototype.copyTo) {
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    let latest = null, held = null, seq = 0, done = false, wake = null, buf = null, stage = null, sg = null;
    (async () => {
      try {
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          if (done) { r.value.close(); continue; } // draining after close: every queued frame is closed
          if (latest && latest !== held) latest.close();
          latest = r.value; seq++;
          if (wake) { const w = wake; wake = null; w(); }
        }
      } catch (e) { /* track ended or cancelled */ }
      done = true;
      if (wake) { const w = wake; wake = null; w(); }
    })();
    return {
      kind: 'frames',
      size: () => (latest ? [latest.displayWidth, latest.displayHeight] : [0, 0]),
      next(ms) {
        const at = seq;
        if (done) return Promise.resolve(TIMEOUT);
        return run.wait(new Promise((r) => { wake = r; }), ms).then((x) => (x === TIMEOUT || seq === at ? TIMEOUT : true));
      },
      async paint(g, dx, dy, dw, dh) {
        const f = latest;
        if (!f) return false;
        held = f;
        try { return await this.copy(f, g, dx, dy, dw, dh); } finally { held = null; if (f !== latest) f.close(); }
      },
      async copy(f, g, dx, dy, dw, dh) {
        const w = f.displayWidth, h = f.displayHeight;
        if (!buf || buf.length !== w * h * 4) { buf = new Uint8ClampedArray(w * h * 4); stage = null; }
        if (await run.wait(f.copyTo(buf, { format: 'RGBA', colorSpace: 'srgb' }), LIMITS.frameMs) === TIMEOUT) return false;
        if (!stage) { stage = document.createElement('canvas'); stage.width = w; stage.height = h; sg = stage.getContext('2d', { alpha: false }); }
        sg.putImageData(new ImageData(buf, w, h), 0, 0);
        g.drawImage(stage, dx, dy, dw, dh);
        return true;
      },
      close() {
        done = true;
        // The track is stopped right after this, which ends the stream once its queued frames are read (and
        // closed above); cancelling at once would drop queued frames unclosed. Cancel later only if it never ends.
        setTimeout(() => { try { reader.cancel().catch(() => {}); } catch (e) { /* */ } }, 3000);
        if (latest) { latest.close(); latest = null; }
        buf = null;
        if (stage) { stage.width = 0; stage.height = 0; stage = null; }
      },
    };
  }
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.srcObject = stream;
  const src = {
    kind: 'video',
    size: () => [video.videoWidth, video.videoHeight],
    next(ms) {
      if (!video.requestVideoFrameCallback) return run.sleep(Math.min(ms, 60)).then(() => true);
      let id = null;
      const p = new Promise((r) => { id = video.requestVideoFrameCallback(() => r(true)); });
      return run.wait(p, ms).finally(() => { try { video.cancelVideoFrameCallback(id); } catch (e) { /* */ } });
    },
    async paint(g, dx, dy, dw, dh) { g.drawImage(video, dx, dy, dw, dh); return true; },
    close() { try { video.pause(); } catch (e) { /* */ } video.srcObject = null; video.remove(); },
  };
  if (await run.wait(video.play(), LIMITS.setupMs) === TIMEOUT) { src.close(); throw new Stop('error', 'the tab capture did not start'); }
  return src;
}

async function acquireStream(run, streamP, ui) {
  let s = document.visibilityState === 'hidden' ? TIMEOUT : await run.wait(streamP, LIMITS.promptMs);
  if (s === TIMEOUT) {
    ui.status.textContent = 'Waiting for permission to capture this window…';
    report(ui, { text: ui.status.textContent });
    await bringToFront(run);
    run.asking = true; // the person has permissionMs to answer: that is no stalled export
    try { s = await run.wait(streamP, Math.max(0, LIMITS.permissionMs - LIMITS.promptMs)); } finally { run.asking = false; run.progress(); }
    if (s === TIMEOUT) throw new Stop('permission', 'Bring the Offview export window to the front to allow capture');
  }
  return s;
}

// ---------- the run ----------
export async function runExport(state, h, job, streamP) {
  job.fps = job.fps === 15 ? 15 : 30;
  const run = makeRun();
  if (h.onRun) h.onRun(run);
  let stream = null, video = null, canvas = null, pv = null, output = null;
  let exportStage = null, relayout = null;
  const blurs = new Map();
  const ui = buildExportUi(job, h.inline);
  ui.progress = h.progress || null;
  ui.cancel.onclick = () => run.abort('cancel');
  ui.finish.onclick = () => run.abort('finish');
  run.signal.addEventListener('abort', () => {
    ui.finish.disabled = true;
    if (job.kind === 'video' && run.stop.kind === 'finish') {
      ui.cancel.disabled = true;
      ui.status.textContent = 'Finishing verified frames…';
      report(ui, { text: ui.status.textContent, stopping: true });
    }
  }, { once: true });
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); run.abort('cancel'); } };
  addEventListener('keydown', onKey, true);
  const watchdog = setInterval(() => {
    if (run.waitingForVisibility || run.asking) return;
    if (performance.now() - run.progressAt > LIMITS.watchdogMs) run.abort('stalled', `No export progress for ${Math.round(LIMITS.watchdogMs / 1000)} s. Retry or export a shorter selection.`);
  }, 250);
  state.exporting = true;
  h.setPlaying(false);
  // Manual screen video still requires per-export consent.
  const fullModel = state.model;
  if (job.clean) state.model = filmLanes(state, fullModel);
  if (!job.includeScreens) state.model = withoutScreens(state.model);
  let result;
  const diag = { window: h.background ? 'background' : h.inline ? 'studio-tab' : 'popup', restrict: 'none', sync: 'marker', late: 0, notReady: 0, mismatched: 0 };
  // The composition is read from the DOM: painted by the browser (native), or serialised and decoded (background).
  const dom = h.native || h.background;
  let snapper = null, decoder = null, parts = null;
  const prepareBackground = async () => {
    const { createSnapshotter, inlineFontFaces, xmlText, FONTS } = await run.wait(import('./core/dom-snapshot.js'));
    const fontCss = await patient(run, inlineFontFaces(document), LIMITS.decoderMs);
    if (fontCss === TIMEOUT) throw new Stop('unsupported', 'The export fonts could not be read.');
    snapper = createSnapshotter({ host: document });
    decoder = createPictureDecoder(run, { [FONTS]: xmlText(fontCss) });
    promptTimers(window);
  };
  window.__abxExportDiag = diag;
  try {
    if (!dom) {
      try { stream = await acquireStream(run, streamP, ui); }
      catch (e) {
        if (e instanceof Stop) throw e;
        throw new Stop('source-access', 'Tab sharing could not start. Focus the export window and choose this Offview tab when you retry.');
      }
    }
    run.progress();
    const track = stream?.getVideoTracks()[0];
    if (!dom && (!track || track.getSettings().displaySurface !== 'browser')) throw new Stop('source-surface', 'Choose this Offview export tab, not a window or screen.');
    if (h.captureHandle && track.getCaptureHandle && track.getCaptureHandle()?.handle !== h.captureHandle) {
      throw new Stop('source-handle', 'The selected tab is not this Offview export tab.');
    }
    if ((!job.unblurred || privateOn(state, job)) && !state.blurMod?.createBlur) {
      throw new Stop('privacy-module', 'Privacy protection could not start.');
    }
    // after overflow only an export with blur is refused, not one that hides what the person hid by hand, nor a voice
    const covered = !(typedOverflow(state.model.session) && (job.unblurred || job.handOnly));
    const issue = covered && (!job.unblurred || job.voice) && exportPrivacyIssue(state.model.session, h.blurOpts());
    if (issue) throw new Stop(issue.kind, issue.message);
    if (track && h.afterStream) { await run.wait(h.afterStream(run), 6500); run.progress(); }
    track?.addEventListener('ended', () => run.abort('ended', 'capture was stopped'));
    if (track?.readyState === 'ended') run.abort('ended', 'capture was stopped');
    if (!h.background) await run.sleep(50);
    // The viewer's own replayers sit idle behind the export; free them (they come back when it ends).
    if (state.stage && state.stage.releaseReplayers) state.stage.releaseReplayers();
    ui.status.textContent = h.software ? 'Starting again with another video encoder…' : 'Preparing…';
    report(ui, { text: ui.status.textContent });
    const copy = h.software ? null : await realVideoCopy({ state, job, h, run, diag });
    const fmt = copy ? { W: copy.width, H: copy.height, unit: 1 } : job.kind === 'sop' ? SOP_FMT : FORMATS[job.format];
    const plain = job.presentation === 'plain';
    // The mark of a frame goes under the picture where nothing may cover it: Plain, and the Task view's title.
    const under = plain || (job.layout === 'task' && !!h.native);
    const height = under ? fmt.H + MARK : fmt.H;
    const vertical = job.kind === 'video' && job.format === '9x16';
    let comp;
    if (h.native) {
      canvas = document.createElement('canvas');
      canvas.setAttribute('content', 'drawable');
      canvas.width = fmt.W; canvas.height = height;
      ui.comp.setAttribute('drawable', '');
      ui.comp.style.width = ui.inner.style.width = fmt.W + 'px';
      ui.comp.style.height = height + 'px';
      ui.inner.style.height = fmt.H + 'px';
      ui.box.style.width = ui.box.style.height = '100%';
      canvas.style.width = fmt.W + 'px'; canvas.style.height = height + 'px';
      ui.box.append(canvas); canvas.append(ui.comp);
      ui.title.style.setProperty('--xp-title-size', `${Math.min(fmt.W, fmt.H) * 0.076}px`);
      comp = { box: ui.box, inner: ui.inner, rotated: false, k: 1 };
    } else if (h.background) {
      if (job.kind !== 'video') throw new Stop('unsupported', 'Only video can be exported in the background.');
      canvas = document.createElement('canvas');
      canvas.width = fmt.W; canvas.height = height;
      ui.comp.style.width = ui.inner.style.width = ui.box.style.width = fmt.W + 'px';
      ui.comp.style.height = ui.inner.style.height = ui.box.style.height = fmt.H + 'px';
      ui.title.style.setProperty('--xp-title-size', `${Math.min(fmt.W, fmt.H) * 0.076}px`);
      comp = { box: ui.box, inner: ui.inner, rotated: false, k: 1 };
      await prepareBackground();
    } else {
      comp = layoutComp(ui, fmt, vertical);
      relayout = () => { comp = layoutComp(ui, fmt, vertical); if (exportStage) exportStage.layoutDirty = true; };
      addEventListener('resize', relayout);
    }
    const mode = job.kind === 'video' && job.format === '16x9' ? job.layout || 'director' : 'director';
    const model = exportModel(state, job.showPrivate);
    const selected = job.kind === 'video' ? selectVideoModel(model, job.tabIds) : model;
    const stageModel = job.kind === 'video' && job.skip ? walkthroughScreens(selected) : selected;
    const scenePlan = job.kind === 'video' ? job.clean ? cleanScenePlan(job.lanes, job.fps) : scenePlanOf(state.model, { ...job, layout: mode }) : null;
    if (plain && !job.clean && (scenePlan.skippedMs || stageModel.tabs.some(t => !scenePlan.scenes.some(s => s.tabId === t.tabId)))) {
      throw new Stop('plain-unavailable', 'Plain cannot show every recorded tab. Review the recording in Guided.');
    }
    // without blur a password, a code, a key or a card number is still taken out of the words Offview draws
    const bare = uncovered(h.blurOpts());
    const taskFilm = !!job.clean && !!(job.unblurred || job.handOnly) && job.lanes.some(l => l.kind === 'task');
    exportStage = new h.Stage(comp.inner, stageModel, {
      layout: 'export', format: job.kind === 'sop' ? '16x9' : job.format, captions: job.kind === 'video' && job.captions,
      camera: job.kind === 'video' && job.camera, trail: job.kind === 'video' && job.trail, speed: job.kind === 'video' ? job.speed : 1,
      mode, unit: fmt.unit, showStrip: false, reduced: false, plain, clean: !!job.clean,
      taskActions: hasTaskChat(stageModel.chat) ? taskActions(stageModel) : null,
      monitorTabs: stageModel.tabs.filter(automaticScreen),
      lastFrame: job.range?.to - scenePlan?.dt, endTime: job.range?.to,
      ...((job.withVideo || taskFilm) && { pictures: { sessionId: state.sessionId ?? state.model.session?.id, task: taskFilm, unnamed: !!job.agentFilm, shown: tabId => !videoHides(state, job, tabId) } }),
      settings: state.settings, whole: () => stageModel, story: !!scenePlan?.story, ...(job.kind === 'video' && !job.clean ? { chatTail: railTailFromPlan(scenePlan, job.skip ? null : stageModel) } : { chat: false }),
      // stepped clock; only the replayers on screen are kept
      step: true, keep: mode === 'grid' ? 10 : 2, cardAfterMs: 0, drawn: !!h.native,
      // the words drawn into an export pass here (a model's name: task-agents.js): no folder of the person, with or without blur
      textHtml: job.unblurred ? (t) => redactHtml(hideHome(t), bare, 'abx-redact') : (t) => (state.blurMod && state.blurMod.blurHtml ? state.blurMod.blurHtml(hideHome(t), h.blurOpts()) : esc(hideHome(t))),
      modelHtml: label => (job.unblurred ? redactHtml(hideHome(label), bare, 'abx-redact') : !state.blurMod?.blurHtml ? esc(hideHome(label)) : state.blurMod.blurHtml(hideHome(label), modelOpts(label, h.blurOpts()))),
      replayCanvas: !job.pageOnly && !!state.model.session?.settings?.recordCanvas,
      originalFields: fieldsAsTyped(job, state.model.session),
      ...(h.background ? { createReplayer: steppedReplayer(h.createReplayer) }
        : h.createReplayer ? { createReplayer: h.createReplayer } : {}),
      onReplayer: (tab, r) => attachExportBlur(state, h, blurs, tab, r, job),
      onReplayerGone: (tab, r) => { if (r) r.abxGone = true; const b = blurs.get(tab.tabId); if (b) { try { b.detach(); } catch (e) { /* */ } blurs.delete(tab.tabId); } },
    });
    if (h.background) {
      diag.restrict = 'dom-serialised';
      video = { kind: 'dom-snapshot', next: () => nextTask().then(() => true), close() {} };
    } else if (!h.native) {
      if (!globalThis.RestrictionTarget || !track.restrictTo) throw new Stop('restriction-unavailable', 'This browser cannot restrict capture to the export composition.');
      try {
        if (await run.wait(RestrictionTarget.fromElement(comp.box).then((t) => track.restrictTo(t)), LIMITS.setupMs) === TIMEOUT) {
          throw new Stop('restriction-timeout', 'Restricting capture to the export composition timed out.');
        }
      } catch (e) {
        if (e instanceof Stop) throw e;
        throw new Stop('restriction-rejected', 'Capture could not be restricted to this composition. Choose this Offview export tab.');
      }
      diag.restrict = 'element';
      const boxW = comp.rotated ? fmt.H : fmt.W, boxH = comp.rotated ? fmt.W : fmt.H;
      // The capture never needs more pixels than the output; a 4K display would otherwise send 3840x2160 frames.
      try { await run.wait(track.applyConstraints({ width: { max: boxW }, height: { max: boxH }, frameRate: { ideal: 60, max: 60 } }), LIMITS.setupMs); } catch (e) { if (e instanceof Stop) throw e; console.warn('capture constraints failed', e); }
      video = await frameSource(run, stream);
      canvas = document.createElement('canvas');
      canvas.width = fmt.W; canvas.height = fmt.H;
    } else {
      diag.restrict = 'dom-subtree';
      video = { kind: 'dom-paint', next: ms => run.wait(raf(), ms), close() {} };
    }
    const ts = track?.getSettings() || {};
    // The background renderer reads its mark back from every picture it draws, so its canvas stays in memory.
    const g = canvas.getContext('2d', { alpha: false, ...(h.background && { willReadFrequently: true }) });
    if (under) {
      output = document.createElement('canvas');
      output.width = fmt.W;
      output.height = fmt.H;
    }
    // The preview shows the output canvas now and then; a live <video> of the capture would repaint every frame.
    pv = document.createElement('canvas');
    const pk = Math.min(480 / fmt.W, 270 / fmt.H);
    pv.width = Math.round(fmt.W * pk); pv.height = Math.round(fmt.H * pk);
    ui.preview.appendChild(pv);
    const pg = pv.getContext('2d');
    const marker = document.createElement(dom ? 'div' : 'canvas');
    marker.className = 'xp-mark';
    marker.width = marker.height = MARK;
    const mg = !dom && marker.getContext('2d', { alpha: false });
    if (dom) {
      marker.style.cssText = `width:${MARK}px;height:${MARK}px;display:grid;grid-template:repeat(4,1fr)/repeat(4,1fr)`;
      if (under) marker.style.top = fmt.H + 'px';
      for (let i = 0; i < 16; i++) marker.append(document.createElement('i'));
    }
    // A serialised picture carries its mark in the image markup instead (see drawSerialised).
    if (!h.background) ui.comp.appendChild(marker);
    Object.assign(diag, { source: video.kind, capture: null, track: ts.width ? `${ts.width}x${ts.height}` : null, viewport: `${innerWidth}x${innerHeight}`, dpr: devicePixelRatio, scale: dom ? 1 : Math.round(comp.k * devicePixelRatio * 1000) / 1000 });
    const stageBg = getComputedStyle(ui.box).backgroundColor;
    const draw = async () => {
      if (h.background) return drawSerialised(c, { snapper, decoder, parts: make => parts ||= make() }, g, stageBg);
      if (h.native) {
        if (ui.comp.parentNode !== canvas || !ui.comp.isConnected) throw new Stop('restriction-rejected', 'The export composition is no longer attached.');
        try { g.drawElementImage(ui.comp, 0, 0, fmt.W, height); }
        catch (e) {
          if (e.name === 'InvalidStateError') return false;
          throw new Stop('source-paint', 'The browser could not paint the verified export composition.');
        }
        diag.capture = `${fmt.W}x${fmt.H}`;
        return true;
      }
      const [vw, vh] = video.size();
      if (!vw) return false;
      const W = comp.rotated ? fmt.H : fmt.W, H = comp.rotated ? fmt.W : fmt.H;
      if (vw > W + 2 || vh > H + 2) throw new Stop('source-size', 'The captured image exceeds the export composition size.');
      if (!diag.capture) diag.capture = `${vw}x${vh}`;
      g.save();
      if (comp.rotated) { g.translate(fmt.W, 0); g.rotate(Math.PI / 2); }
      let ok;
      try {
        // A capture whose shape differs from the composition (the tab resized mid-export) is fitted, never stretched.
        if (Math.abs(vw / vh - W / H) > 0.02) {
          diag.mismatched++;
          const k = Math.min(W / vw, H / vh);
          g.fillStyle = stageBg; g.fillRect(0, 0, W, H);
          ok = await video.paint(g, (W - vw * k) / 2, (H - vh * k) / 2, vw * k, vh * k);
        } else ok = await video.paint(g, 0, 0, W, H);
      } finally { g.restore(); }
      return ok;
    };
    const c = {
      run, state, h, job, ui, exportStage, blurs, canvas: output || canvas, video, fmt, T0: job.range.from, T1: job.range.to, diag, pageWatch: new WeakMap(),
      visibilityEpoch: h.visibility?.verifiedEpoch,
      scenePlan, copy, tabById: new Map(state.model.tabs.map((t) => [t.tabId, t])),
      mark: 0, draw,
      async continueHidden() {
        await prepareBackground();
        h.background = true;
        h.native = false;
        marker.remove();
        ui.box.moveBefore(ui.comp, canvas);
        canvas.remove();
        ui.box.style.width = ui.comp.style.width;
        ui.box.style.height = ui.comp.style.height;
        exportStage.o.createReplayer = steppedReplayer(h.createReplayer);
        for (const tile of exportStage.tiles.values()) if (tile.r) instantScroll(tile.r);
        c.paintWatch?.close();
        c.verifiedFrame = null;
        video.next = () => nextTask().then(() => true);
        diag.backgroundFrom = c.frame;
        ui.status.textContent = `Continuing in the background at frame ${c.frame}…`;
        report(ui, { text: ui.status.textContent });
      },
      preview: () => { try { pg.drawImage(c.canvas, 0, 0, pv.width, pv.height); } catch (e) { /* */ } },
      setMark(bits) {
        if (h.testFault === 'source-marker') return;
        if (h.background) { c.stamp = bits; return; }
        for (let i = 0; i < 16; i++) {
          const color = bits & (1 << i) ? '#fff' : '#000';
          if (dom) marker.children[i].style.background = color;
          else {
            mg.fillStyle = color;
            mg.fillRect((i % 4) * MARK_CELL, (i >> 2) * MARK_CELL, MARK_CELL, MARK_CELL);
          }
        }
      },
      readMark() {
        const d = g.getImageData(0, under ? fmt.H : 0, MARK, MARK).data;
        let bits = 0;
        for (let i = 0; i < 16; i++) {
          const x = (i % 4) * MARK_CELL + MARK_CELL / 2;
          const y = (i >> 2) * MARK_CELL + MARK_CELL / 2;
          const at = (y * MARK + x) * 4;
          if (d[at] + d[at + 1] + d[at + 2] > 384) bits |= 1 << i;
        }
        return bits;
      },
      coverMark: (checked) => {
        if (output) return output.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
        if (checked) return;
        g.fillStyle = ui.title.hidden && exportStage.layer.classList.contains('show-task') ? '#161616' : exportStage.view ? getComputedStyle(exportStage.view.el).backgroundColor : stageBg;
        g.fillRect(0, 0, MARK, MARK);
      },
    };
    if (h.native) canvas.addEventListener('paint', () => { c.paintEpoch = (c.paintEpoch || 0) + 1; });
    result = job.kind === 'video' ? await recordVideo(c) : await captureSop(c);
  } catch (e) {
    const s = asStop(e);
    if (s.kind === 'cancel') result = { status: 'cancelled', reason: 'user' };
    else if (e && e.name === 'NotAllowedError') result = { status: 'cancelled', reason: 'permission', message: 'Export needs permission to capture this tab. Nothing was recorded.' };
    else if (s.kind === 'ended' || s.kind === 'finish') result = { status: 'cancelled', reason: s.kind, message: 'Capture stopped before anything was recorded. Nothing was saved.' };
    else { console.warn('export failed', e); result = failedExport(s, diag); }
  } finally {
    clearInterval(watchdog);
    removeEventListener('keydown', onKey, true);
    if (relayout) removeEventListener('resize', relayout);
    if (video) video.close();
    if (stream) stream.getTracks().forEach((t) => t.stop());
    else streamP.then((s) => s?.getTracks().forEach((t) => t.stop()), () => {}); // a prompt answered after giving up
    if (exportStage) { try { exportStage.destroy(); } catch (e) { /* */ } }
    for (const b of blurs.values()) { try { b.detach(); } catch (e) { /* */ } }
    blurs.clear();
    if (canvas) { canvas.width = 0; canvas.height = 0; }
    if (output) { output.width = 0; output.height = 0; }
    if (pv) { pv.width = 0; pv.height = 0; }
    parts?.close();
    snapper?.close();
    decoder?.close();
    ui.root.remove();
    state.exporting = false;
    state.exportT = null;
    state.model = fullModel;
  }
  // The computer's encoder failed in the middle: the same video once more from the start, with the browser's own.
  if (result?.status === 'failed' && diag.encoderFailed && dom && !h.software && !run.stop) {
    console.warn('export: another encoder', diag.encoderFailed);
    h.software = true;
    const again = await runExport(state, h, job, streamP);
    if (again.diag) again.diag.encoderBefore = diag.encoderFailed;
    return again;
  }
  if (job.blankMs && result?.status === 'done') result.blankMs = job.blankMs;
  if (job.failedMs && result?.status === 'done') Object.assign(result, { failedMs: job.failedMs, failedIncluded: !!job.includeFailed });
  // a person's video interrupted by a hidden Studio continues in the background: the host says so, not a failure
  if (!(h.recoversHidden && result?.status === 'failed' && result.reason === 'window-hidden')) toastFor(h, job, result);
  return result;
}

function failedExport(stop, diag) {
  const retry = /^(restriction-|source-|privacy-)/.test(stop.kind) || ['permission', 'window-hidden', 'window-paint-timeout'].includes(stop.kind);
  return { status: 'failed', reason: stop.kind, error: 'Stop', message: launchFailures[stop.kind] || stop.message, retry, diag };
}

function toastFor(h, job, x) {
  const size = x.bytes ? ` · ${fmtBytes(x.bytes)}` : '';
  const sop = job.kind === 'sop' ? ` · ${x.images || 0} of ${x.steps || 0} steps` : '';
  const failed = job.failedMs ? job.includeFailed ? ` · includes ${fmtTime(job.failedMs)} of pages that failed to load` : ` · pages that failed to load left out (${fmtTime(job.failedMs)})` : '';
  if (x.status === 'cancelled') h.toast(x.message || 'Export cancelled. Nothing was saved.', x.reason === 'user' ? 'x' : 'triangle-alert');
  else if (x.status === 'failed') h.toast(x.delivery ? `Export stopped: ${x.message}. Partial download requested${sop}${size}` : `Export failed: ${x.message}`, 'triangle-alert');
  else if (x.unconfirmed) {
    if (x.delivery !== 'file-pending') h.toast(`${x.partial ? 'Partial video' : 'Video'} download requested${size} · Check Downloads.`, 'file-down');
  }
  else if (x.partial) h.toast(`Partial download requested${sop}${size}`, 'check');
  else if (x.diag?.held?.length) {
    const ms = x.diag.held.reduce((sum, h) => sum + h.outToMs - h.outFromMs, 0);
    h.toast(`Video download requested${size} · Held the last verified frame for ${ms} ms across ${x.diag.held.length} page load${x.diag.held.length === 1 ? '' : 's'}`, 'check');
  }
  else h.toast(job.kind === 'video' ? `${x.clips ? `${x.clips} scene clip${x.clips === 1 ? '' : 's'}` : 'Video'} download requested${size}${job.blankMs ? ` · includes ${fmtTime(job.blankMs)} recorded as blank` : ''}${failed}` : `SOP download requested · ${x.steps} steps${x.images ? ` · ${x.images} screenshots` : ''}${failed}`, 'check');
}

// Private sites in this export are fully blurred (unless "Show text on private sites"); that needs a blur instance
// even for an "unblurred" export.
const privateOn = (state, job) => {
  if (job.showPrivate) return false;
  if (state.indexed) return true;
  if (job.privateN == null) job.privateN = privateTabCount(state);
  return job.privateN > 0;
};
function attachExportBlur(state, h, blurs, tab, r, job) {
  const on = !job.unblurred;
  if (r.isScreen) return; // screen video: its manual blur boxes are drawn by its player
  if ((!on && !privateOn(state, job)) || h.testFault === 'privacy-scanner') return;
  const go = (n = 0) => {
    if (r.abxGone) return;
    const doc = r.iframe && r.iframe.contentDocument;
    if (!doc || !doc.documentElement) { if (n < 60) setTimeout(() => go(n + 1), 30); return; }
    try {
      const nodes = () => (state.model.session.blurNodes || []).filter((b) => b.tabId === tab.tabId).map((b) => r.getMirror().getNode(b.nodeId)).filter(Boolean);
      const orig = state.model.tabs.find((t) => t.tabId === tab.tabId) || tab;
      const b = state.blurMod.createBlur(doc, {
        opts: job.studioPages && !job.personalLayer ? studioPageOptions(h.blurOpts(), state.settings, state.model.session) : h.blurOpts(),
        mediaId: el => mediaKey(orig, state.exportT ?? orig.start, r.getMirror().getId(el)),
        knownNames: state.knownNames, selfTerms: state.selfTerms, blurNodes: nodes, guard: on, sliceMs: 12,
        fullCss: state.blurMod.FULL_BARS_CSS, full: privateOn(state, job) && isPrivateUrl(state, urlAt(orig, state.exportT != null ? state.exportT : orig.start), job.studioPages),
      });
      b.setEnabled(on);
      r.on('event-cast', e => {
        if (e.type === 3 && e.data?.source === 5) b.field(r.getMirror().getNode(e.data.id));
      });
      if (on && !hardenForExport(doc)) { b.detach(); return; }
      blurs.set(tab.tabId, b);
    } catch (e) { console.warn('export blur failed', e); }
  };
  go();
}

// Exported pixels leave the machine, and Gaussian-blurred text in a known font can sometimes be
// reconstructed, so exports draw solid bars over detected text and blur images harder than the viewer does.
const EXPORT_CSS = `::highlight(abx-blur){color:transparent !important;text-shadow:none !important;background-color:#D8D1C4 !important}
[data-abx-blur="text"],[data-abx-blur="text"] *{color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:none !important;background-color:#D8D1C4 !important;border-radius:3px}
[data-abx-blur]:not([data-abx-blur="text"]){filter:blur(18px) !important}`;
function hardenForExport(doc) {
  try {
    const sheet = new doc.defaultView.CSSStyleSheet();
    sheet.replaceSync(EXPORT_CSS);
    const keep = () => { if (!doc.adoptedStyleSheets.includes(sheet)) doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet]; };
    keep();
    new doc.defaultView.MutationObserver(keep).observe(doc, { childList: true });
    return true;
  } catch (e) { return false; }
}

// ---------- background renderer: the composition is serialised, decoded as an image and drawn ----------
// A replayed scroll is smooth, and a smooth scroll only moves on animation frames: in a hidden document it would
// stay where it started. Each replay window scrolls at once instead.
function steppedReplayer(create) {
  return (tab, root, opts) => {
    const r = create(tab, root, opts);
    instantScroll(r);
    return r;
  };
}

function instantScroll(r) {
  try {
    const win = r.iframe?.contentWindow;
    if (win && !win.__abxInstant) {
      const instant = (fn) => function scrollTo(a, b) {
        return a && typeof a === 'object' ? fn.call(this, { ...a, behavior: 'instant' }) : fn.call(this, a, b);
      };
      win.__abxInstant = true;
      win.scrollTo = win.scroll = instant(win.scrollTo);
      win.Element.prototype.scrollTo = win.Element.prototype.scroll = instant(win.Element.prototype.scrollTo);
    }
  } catch {}
}

const serialisedPrivacy = (b, full) => ({
  full: full || b.full, ranges: node => b.ranges(node), check: text => b.check(text),
  verify: (node, data) => b.check(data).map(m => [m.start, m.end]), masked: el => el.hasAttribute('data-abx-blur'),
});
const chromePrivacy = { masked: el => el.classList.contains('abx-redact') };

// What a serialised page depends on besides its scroll position: the nodes (any mutation), every replayed event
// that is not a pointer move, a page scroll or the recorder's clock tick (style rules, shadow trees, inputs, nested
// scrollers), the scanner's marks, and the frame size. While this is unchanged the page's markup is reused.
function pageKey(c, tile, b, T) {
  const frame = tile.r.iframe, doc = frame.contentDocument;
  if (doc.fonts?.status === 'loading') return null;
  let w = c.pageWatch.get(doc);
  if (!w) {
    w = { id: c.pagesWatched = (c.pagesWatched || 0) + 1, revision: 0, at: 0, quiet: 0, styles: 0, root: null };
    // Each replay step lifts and sets the replayer's pause class on the root element; that alone changes nothing.
    const paused = /(?:^|\s)rrweb-paused(?=\s|$)/g;
    const classes = value => (value || '').replace(paused, ' ').trim().replace(/\s+/g, ' ');
    w.consume = (records) => {
      let rootClass = null;
      for (const m of records) {
        if (m.type === 'attributes' && m.attributeName === 'class' && m.target === doc.documentElement) rootClass ??= classes(m.oldValue);
        else { w.revision++; return; }
      }
      if (rootClass != null && rootClass !== classes(doc.documentElement.getAttribute('class'))) w.revision++;
    };
    w.observer = new MutationObserver(w.consume);
    w.observer.observe(doc, { childList: true, characterData: true, attributes: true, attributeOldValue: true, subtree: true });
    doc.addEventListener('load', () => { w.revision++; }, true);
    try { w.root = tile.r.getMirror().getId(doc); } catch (e) { w.root = null; }
    c.pageWatch.set(doc, w);
  }
  w.consume(w.observer.takeRecords());
  const events = tile.tab.events;
  const end = upperBound(events, T, 'timestamp');
  if (end < w.at) { w.at = 0; w.quiet = 0; w.revision++; w.styles++; }
  for (; w.at < end; w.at++) {
    const e = events[w.at], d = e.data;
    if (e.type === 5 ? d?.tag === 'abx-tick' : e.type === 3 && d && (d.source === 1 || d.source === 2 || d.source === 6 || (d.source === 3 && d.id === w.root))) w.quiet++;
    else if (e.type !== 3 || d?.source) w.styles++; // it can alter a style without altering a node
  }
  let before = end;
  while (before > 0 && events[before - 1].timestamp === T) before--;
  const parts = [w.revision, end - w.quiet, end - before, b?.revision, b?.full, b?.enabled, b?.terms, frame.clientWidth, frame.clientHeight];
  return parts.join(':');
}

// For a clean lane drawn in the background: everything its picture depends on. The page by the same key that lets its
// markup be reused, where the page is scrolled to, and every element around it. While this is unchanged the picture on
// the canvas is this frame, and nothing has to be read again. Null when that cannot be told.
function stillKey(c, T) {
  const { ui, exportStage } = c;
  if (!c.h.background || !c.job.clean || exportStage.pictures) return null;
  if (!c.around) {
    const around = c.around = { revision: 0 };
    around.consume = (records) => {
      if (records.some(m => m.type !== 'attributes' || m.oldValue !== m.target.getAttributeNS(m.attributeNamespace, m.attributeName))) around.revision++;
    };
    around.observer = new MutationObserver(around.consume);
    around.observer.observe(ui.comp, { childList: true, characterData: true, attributes: true, attributeOldValue: true, subtree: true });
    ui.comp.addEventListener('load', () => { around.revision++; }, true);
  }
  c.around.consume(c.around.observer.takeRecords());
  if (ui.comp.getAnimations({ subtree: true }).some(a => a.pending || a.effect?.getComputedTiming().progress !== 1)) return null;
  const { task } = exportStage; // the drawn chat
  const parts = [c.around.revision, task && !task.el.hidden ? task.feed.scrollTop : ''];
  for (const tile of exportStage.tiles.values()) {
    if (!tile.visible) continue;
    const doc = !tile.r?.isScreen && tile.tier !== 'card' && tile.r?.iframe?.contentDocument;
    if (!doc?.body) return null;
    const { scan, full } = tilePrivacy(c, tile, T);
    const key = pageKey(c, tile, scan || full ? c.blurs.get(tile.tab.tabId) : null, T);
    if (key == null) return null;
    parts.push(c.pageWatch.get(doc).id, key, doc.defaultView.scrollX, doc.defaultView.scrollY);
  }
  return parts.join('|');
}

// Only an export asked to carry tab video has these (job.withVideo, or the Task films of a clean export): the picture
// stageReady confirmed for T. null: none is to be shown. false: it cannot be had, and the rebuilt page is shown instead.
function tabPicture(c, el, T) {
  const tile = [...c.exportStage.tiles.values()].find(t => t.visible && t.picture?.canvas === el), p = tile?.picture;
  if (!p) return null;
  // the rebuilt page shows, or, where the person excluded the page, nothing of the tab at all
  if (!c.exportStage.filmed(tile.tab, T) && getComputedStyle(el).visibility === 'hidden') return null;
  // the picture may have come after its place was made visible: what it is of decides
  if (el.style.visibility === 'hidden' || c.exportStage.excluded(urlAt(tile.tab, p.drawnT))) return null;
  // a very large picture is stored a little coarser, and does not end the film
  if (p.settled() && p.drawnFor === T) for (const quality of [.94, .8, .6]) {
    const src = el.toDataURL('image/jpeg', quality);
    if (src.length <= FRAME_CHARS) { c.filmShown = true; return src; }
  }
  if (!c.exportStage.filmed(tile.tab, T)) return null;
  c.diag.withoutFilm = (c.diag.withoutFilm || 0) + 1;
  return false;
}

function gridWindowFrame(c, el, T) {
  for (const tile of c.exportStage.tiles.values()) {
    const { r, tab } = tile;
    if (!tile.visible || tile.role !== 'grid' || !r?.isScreen || r.canvas !== el ||
        tab.screen?.surface !== 'window' || !c.job.tabIds.includes(tab.tabId) ||
        frozenAt(tab, T) || !hasScreenFrame(tab, T)) continue;
    if (!r.settled() || r.drawnFor !== T || r.drawnT == null || r.lane.laneId !== tab.tabId ||
        [T, r.drawnT].some(at => activeBoxes(c.state.model.session.screenBlur, tab.tabId, at).some(box => !r.paintedBoxes?.has(box.id)))) {
      throw new Stop('window-frame', 'The reviewed window frame and its masks could not be verified.');
    }
    const rect = el.getBoundingClientRect();
    const copy = c.gridCopy ||= document.createElement('canvas');
    copy.width = Math.min(el.width, c.fmt.W, Math.ceil(rect.width));
    copy.height = Math.min(el.height, c.fmt.H, Math.ceil(rect.height));
    copy.getContext('2d', { alpha: false }).drawImage(el, 0, 0, copy.width, copy.height);
    const src = copy.toDataURL('image/jpeg', .94);
    if (!src.startsWith('data:image/')) throw new Stop('window-frame', 'The reviewed window frame could not be prepared.');
    return src;
  }
}

const NOT_DRAWN = 'This page could not be drawn at this moment.';
function drawNote(g, fmt, text) {
  g.fillStyle = '#1F1D1A';
  g.fillRect(0, 0, fmt.W, fmt.H);
  g.fillStyle = '#EFE9DE';
  g.font = `500 ${Math.round(fmt.H * 0.026)}px system-ui, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, fmt.W / 2, fmt.H / 2, fmt.W * 0.9);
}

// The picture on the canvas lacks its page's pictures and it is time to try them again, even if nothing on the page changed.
const picturesDue = (c, T) => !!c.pictureless && !(T < c.noPictures?.until);

async function drawSerialised(c, { snapper, decoder, parts }, g, background) {
  const { run, fmt, ui, exportStage, state, diag } = c;
  const T = state.exportT;
  // The long exports, the Task view and one video per tab, keep what they read of a page's styles and leave out the
  // rows of a long table that are far outside the picture.
  const stylesOf = doc => (exportStage.view || c.job.clean ? c.pageWatch.get(doc)?.styles : undefined);
  const frame = (el) => {
    for (const t of exportStage.tiles.values()) {
      if (!t.r || t.r.isScreen || t.r.iframe !== el) continue;
      const doc = el.contentDocument;
      if (!doc?.body) return null;
      // A transition started by a replayed change never advances without frames: show where it ends.
      try { for (const a of doc.getAnimations()) if (a.transitionProperty) a.finish(); } catch (e) { /* */ }
      // A small tab of the Task view stands where it was last moved to: what was recorded since is not in it yet.
      const at = exportStage.view && !t.hot && t.refreshedAt < T ? t.refreshedAt : T;
      const { scan, full } = tilePrivacy(c, t, T);
      const b = c.blurs.get(t.tab.tabId);
      const originalFields = fieldsAsTyped(c.job, state.model.session);
      if (!scan && !full) {
        const key = pageKey(c, t, null, at);
        return { privacy: originalFields ? { originalFields } : null, key, styles: stylesOf(doc) };
      }
      if (!b || b.doc !== doc) return null;
      const key = pageKey(c, t, b, at);
      return { privacy: { ...serialisedPrivacy(b, full), originalFields }, key, styles: stylesOf(doc) };
    }
    return null;
  };
  const canvas = el => exportStage.o.replayCanvas && recordedCanvasPng(el) || unbuiltCanvas(el);
  if (exportStage.view) {
    const s = diag.snapshot ||= { frames: 0, same: 0, reused: 0, decoders: 0, serialiseMs: 0, decodeMs: 0, bytes: 0, maxBytes: 0, elements: 0, masked: 0 };
    s.frames++;
    c.partFrame = frame;
    const picture = parts(() => new TaskPicture({ snapper, frame: el => c.partFrame(el), privacy: chromePrivacy, stats: s, canvas, film: (el, at) => tabPicture(c, el, at), decode: (...a) => decoder.decode(...a) }));
    try {
      const drawn = await picture.draw(g, { comp: ui.comp, view: exportStage.view, width: fmt.W, height: fmt.H, T, background, fresh: !c.drawnPieces });
      s.decoders = decoder.opened;
      diag.capture = fmt.W + 'x' + fmt.H;
      c.pendingPieces = [];
      return drawn;
    } catch (e) {
      if (e instanceof Stop) throw e;
      throw new Stop(e.reason === 'mark' ? 'source-marker' : 'source-snapshot', e.message || 'A page could not be drawn for background rendering.');
    }
  }
  const grid = c.h.personVideo && c.job.includeScreens && c.job.layout === 'grid', films = new Map();
  const filmOf = el => { if (!films.has(el)) films.set(el, tabPicture(c, el, T)); return films.get(el); };
  const windowFrame = grid ? el => gridWindowFrame(c, el, T) : c.job.withVideo ? filmOf : undefined;
  // a real picture that cannot be had must not lie over the rebuilt page as an empty box
  const bare = !grid && c.job.withVideo ? el => el.classList.contains('tab-picture') && filmOf(el) === false : undefined;
  const height = g.canvas.height;
  const s = diag.snapshot ||= { frames: 0, same: 0, reused: 0, decoders: 0, serialiseMs: 0, decodeMs: 0, bytes: 0, maxBytes: 0, elements: 0, masked: 0, late: 0, joined: 0, holes: 0 };
  // This frame's mark, drawn over the corner of the picture: reading it back from the canvas shows that the pixels
  // there are the decoded markup of this frame.
  let cells = `<rect width="${MARK}" height="${MARK}" fill="#000"/>`;
  for (let i = 0; i < 16; i++) {
    if (c.stamp & (1 << i)) cells += `<rect x="${(i % 4) * MARK_CELL}" y="${(i >> 2) * MARK_CELL}" width="${MARK_CELL}" height="${MARK_CELL}" fill="#fff"/>`;
  }
  if (height > fmt.H) cells = `<g transform="translate(0 ${fmt.H})">${cells}</g>`;
  const attempt = async (pictures) => {
    const t0 = performance.now();
    let shot;
    try { shot = snapper.render(ui.comp, { width: fmt.W, height, privacy: chromePrivacy, frame, canvas, windowFrame, skip: bare, cull: !!c.job.clean, pictures }); }
    catch (e) {
      if (e instanceof Stop) throw e;
      throw new Stop('source-snapshot', 'A page could not be serialised for background rendering.');
    }
    s.frames++; s.reused += shot.stats.reused; s.serialiseMs += performance.now() - t0;
    s.bytes += shot.stats.bytes; s.maxBytes = Math.max(s.maxBytes, shot.stats.bytes); s.elements += shot.stats.elements;
    s.masked += shot.stats.masked; s.late += shot.stats.late; s.joined += shot.stats.joined; s.holes += shot.stats.holes;
    // The markup is the whole picture: it loads nothing and decodes the same way every time. When it equals the
    // markup of the verified picture still on the canvas, that picture is this frame.
    const pieces = shot.pieces, drawn = c.drawnPieces;
    if (drawn && drawn.length === pieces.length && pieces.every((p, i) => p === drawn[i])) { s.same++; return { same: true }; }
    const last = pieces.at(-1);
    if (typeof last !== 'string' || !last.endsWith('</svg>')) throw new Stop('source-snapshot', 'A page could not be serialised for background rendering.');
    const t1 = performance.now();
    try { return { pieces, bitmap: await decoder.decode([...pieces.slice(0, -1), last.slice(0, -6) + cells + '</svg>'], shot.units, fmt.W, height, { once: pictures && !windowFrame }) }; }
    catch (e) {
      if (e instanceof Stop) throw e;
      return null;
    } finally { s.decodeMs += performance.now() - t1; }
  };
  // A page that cannot be decoded with its pictures is drawn without them. They are tried again later, less and less
  // often while that keeps failing, since a failure can take seconds.
  const lane = exportStage.pinned, at = c.laneTime ?? T, skip = c.noPictures?.lane === lane && at < c.noPictures.until;
  let drawn = skip ? null : await attempt(true), pictures = !!drawn;
  if (drawn) c.noPictures = null;
  else if (!windowFrame) {
    if (!skip) {
      const wait = c.noPictures?.lane === lane ? Math.min(60_000, c.noPictures.wait * 2) : 1000;
      c.noPictures = { lane, wait, until: at + wait };
      diag.withoutPictures = (diag.withoutPictures || 0) + 1;
    }
    drawn = await attempt(false);
  }
  if (!drawn) throw new Stop('source-snapshot', 'A serialised page could not be decoded for background rendering.');
  c.pictureless = !pictures;
  if (drawn.same) return 'same';
  const { pieces, bitmap } = drawn;
  c.drawnPieces = null; // the canvas no longer holds a verified picture until this one's mark is read back
  g.fillStyle = background;
  g.fillRect(0, 0, fmt.W, height);
  g.drawImage(bitmap, 0, 0, fmt.W, height);
  bitmap.close();
  c.pendingPieces = pieces;
  s.decoders = decoder.opened;
  diag.capture = `${fmt.W}x${fmt.H}`;
  return true;
}

// Pictures are decoded in a sandboxed frame (decoder.html), which the browser runs in a process of its own. Chromium
// keeps each decoded SVG image, several megabytes with its fonts and layout, until a full garbage collection that
// a page cannot ask for. Replacing the frame every few dozen pictures ends its process and returns that memory.
const DECODER = { pictures: 16, chars: 64e6 };
// A long film needs hundreds of them, and on a busy computer one now and then is late: another takes over, and the
// pictures already made stay.
function createPictureDecoder(run, fixed) {
  let frame = null, port = null, ready = null, pictures = 0, chars = 0, sent = new Set(), serial = 0, pending = null;
  const close = () => {
    try { port?.close(); } catch (e) { /* */ }
    frame?.remove();
    frame = port = ready = pending = null;
    pictures = chars = 0;
    sent = new Set();
  };
  const open = () => new Promise((resolve) => {
    const f = frame = document.createElement('iframe');
    f.className = 'xdecoder';
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.inert = true;
    f.onload = () => {
      if (frame !== f) return;
      const channel = new MessageChannel();
      channel.port1.onmessage = (e) => {
        if (frame !== f) return;
        if (e.data?.ready) { port = channel.port1; resolve(); }
        else if (pending && e.data?.id === serial) { const done = pending; pending = null; done(e.data); }
        else e.data?.bitmap?.close();
      };
      // The frame is sandboxed, so its origin is opaque: the message can only be addressed to the window itself.
      f.contentWindow.postMessage('abx-decoder', '*', [channel.port2]);
    };
    f.src = new URL('./decoder.html', location.href).href;
    document.body.appendChild(f);
  });
  const decoder = {
    opened: 0,
    // once: a late picture is given up at once, since the caller has another way to draw it
    async decode(pieces, units, width, height, { once = false } = {}) {
      for (let late = 0; ;) {
        if (frame && (pictures >= DECODER.pictures || chars >= DECODER.chars)) close();
        if (!frame) { ready = open(); decoder.opened++; }
        if (await patient(run, ready, LIMITS.decoderMs) === TIMEOUT) {
          close();
          if (++late >= LIMITS.decoderTries) throw new Stop('unsupported', 'The picture decoder could not start.');
          continue;
        }
        const store = [], keys = new Set();
        let size = 0;
        for (const p of pieces) {
          if (typeof p === 'string') { size += p.length; continue; }
          const value = fixed[p] ?? (p % 2 ? units.get((p - 1) / 2).css : units.get(p / 2).body);
          size += value.length;
          keys.add(p);
          if (!sent.has(p)) store.push([p, value]);
        }
        sent = keys; // the decoder forgets what a picture did not use
        pictures++; chars += size;
        const id = ++serial;
        const reply = new Promise((resolve) => { pending = resolve; });
        port.postMessage({ id, width, height, parts: pieces, store });
        const answer = await patient(run, reply, once ? LIMITS.scanMs : LIMITS.decoderMs);
        if (answer !== TIMEOUT && answer.bitmap) return answer.bitmap;
        close();
        if (answer !== TIMEOUT || once || ++late >= LIMITS.decoderTries) throw new Error('decode');
      }
    },
    close,
  };
  return decoder;
}

function tilePrivacy(c, t, T) {
  const tab = c.tabById.get(t.tab.tabId);
  const paintedAt = Number.isFinite(t.refreshedAt) ? t.refreshedAt : tab?.start;
  const full = !!tab && privateOn(c.state, c.job) &&
    (isPrivateUrl(c.state, urlAt(tab, paintedAt), c.job.studioPages) || isPrivateUrl(c.state, urlAt(tab, T), c.job.studioPages));
  return { scan: !c.job.unblurred, full };
}

// The stage has no recorded page to show at this moment. Its key goes on with the name of the page that is loading.
const noPage = tile => !!tile.veilKey?.startsWith('missing');

// A new replayer puts its first page into the frame a moment later. Until then the frame is an empty white document.
const pageBuilt = (tile, doc) => tile.r.getMirror().getId(doc) > 0 || !tile.tab.events.some(e => e.type === 2);

// A screen tile must confirm it drew exactly T, with masks or as a slate. Retry a stalled player before failing.
async function stageReady(c, T, now) {
  const { run, exportStage, state, diag } = c;
  state.exportT = T;
  let end = performance.now() + LIMITS.readyMs, tries = 0;
  const builtBy = performance.now() + LIMITS.buildMs;
  let picturesBy = performance.now() + LIMITS.tabPictureMs;
  const painted = async () => { const ms = await waitForVisiblePaint(c); end += ms; picturesBy += ms; };
  for (;;) {
    await painted();
    let ok = true, late = false;
    const stuck = [];
    for (const t of exportStage.tiles.values()) {
      if (!t.visible || t.tier === 'card') { if (t.visible && (t.role === 'main' || t.role === 'grid')) ok = false; continue; }
      if (t.r && t.r.isScreen) { if (!t.r.settled() || t.r.drawnFor !== T) { ok = false; stuck.push(t); } continue; }
      const doc = t.r && t.r.iframe && t.r.iframe.contentDocument;
      if (!doc || !doc.body || (!pageBuilt(t, doc) && performance.now() < builtBy)) ok = false;
      else {
        const pictures = picturesIn(t.r, c.pictures ||= new WeakSet());
        if (pictures) await run.wait(pictures, 400);
        const p = t.picture;
        if ((p || !exportStage.view || t.hot) && exportStage.filmed(t.tab, T) && !(p?.settled() && p.drawnFor === T && (p.drawnT == null || (p.canvas.style.visibility === 'hidden') === exportStage.excluded(urlAt(t.tab, p.drawnT))))) late = true;
      }
    }
    // a Task film that shows a tab's real picture says so in the index (core/clean-export.js)
    if (ok && !late && exportStage.taskLane && !exportStage.taskLane.filmed && [...exportStage.tiles.values()].some(t => t.visible && t.picture?.drawnT != null && t.picture.canvas.style.visibility !== 'hidden' && exportStage.filmed(t.tab, T))) exportStage.taskLane.filmed = true;
    if (ok && !late) return true;
    if (performance.now() > (ok ? picturesBy : end)) {
      if (stuck.length) {
        if (++tries >= LIMITS.screenTries) {
          const t = stuck[0];
          throw new Stop('stalled', `the screen lane "${t.tab.name || 'Screen'}" did not draw its frame at ${fmtTime(T - state.model.start)} after ${tries} tries`);
        }
        diag.screenRetries = (diag.screenRetries || 0) + 1;
        for (const t of stuck) t.r.retry();
        end = performance.now() + LIMITS.readyMs;
      } else {
        diag.notReady++;
        throw new Stop('privacy-stage', 'A visible page could not be prepared and checked.');
      }
    }
    await run.wait(nextFrame(c), 100);
    await painted();
    exportStage.frame(T, now);
  }
}

function privacyStatus(c, T, stamps, take = false) {
  let status = null;
  let checked = 0;
  for (const t of c.exportStage.tiles.values()) {
    if (!t.visible || !t.r || t.el.classList.contains('is-card')) continue;
    if (t.r.isScreen) continue; // screen video has no page to scan: stageReady confirmed its frame and masks for T
    const { scan, full } = tilePrivacy(c, t, T);
    const b = c.blurs.get(t.tab.tabId);
    try {
      if (b) b.setFull(full);
      if (!scan && !full) continue;
      const doc = t.r.iframe?.contentDocument;
      if (!doc?.body || b?.doc !== doc || (scan && !b.enabled) || (full && !b.full)) return 'privacy-scanner';
      if (b.pending !== 0) status = 'privacy-scan';
      if (take) stamps.set(b, b.revision);
      else if (stamps && stamps.get(b) !== b.revision) status = 'privacy-scan';
      checked++;
    } catch (e) { return 'privacy-scanner'; }
  }
  return status || (stamps && checked !== stamps.size ? 'privacy-scan' : null);
}

function privacyFailure(status) {
  return new Stop(status, status === 'privacy-scanner' ? 'Privacy protection could not attach to a visible page.' : 'A visible page could not be checked for private details in time.');
}

async function blurDrained(c, T, deadline = performance.now() + LIMITS.settleMs) {
  let start = performance.now(), moved = start, seen = -1;
  for (;;) {
    const paused = await waitForVisiblePaint(c);
    start += paused; moved += paused; deadline += paused;
    // The scanner works in timer slices, which a hidden document rarely gets: its queue is drained here instead.
    if (c.h.background || c.job.personalLayer) for (const b of c.blurs.values()) { try { b.flush(40); } catch (e) { /* reported below */ } }
    const status = privacyStatus(c, T);
    if (!status) return;
    const now = performance.now(), scanned = [...c.blurs.values()].reduce((n, b) => n + (b.scanned || 0), 0);
    if (scanned !== seen) { seen = scanned; moved = now; c.run.progress(); }
    if (now > deadline || (status === 'privacy-scanner' ? now - start > LIMITS.readyMs : now - moved > LIMITS.scanMs)) throw privacyFailure(status);
    await c.run.wait(nextFrame(c), 100);
  }
}

// CSS animations and transitions in the composition (cut, caption fade, caret) follow the output clock.
const animationClocks = new WeakMap();
function stepAnimations(root, dt) {
  for (const a of root.getAnimations({ subtree: true })) {
    try {
      a.pause();
      const time = animationClocks.has(a) ? animationClocks.get(a) + dt : dt / 2;
      a.currentTime = time;
      animationClocks.set(a, time);
    } catch (e) { /* */ }
  }
}

const studioPaintCurrent = c => !c.h.visibility ||
  (!c.h.visibility.hidden() && c.visibilityEpoch === c.h.visibility.epoch());

async function waitForVisiblePaint(c) {
  const { visibility } = c.h;
  if (visibility) {
    c.run.check();
    if (studioPaintCurrent(c)) return 0;
    const start = performance.now();
    c.verifiedFrame = null;
    c.run.waitingForVisibility = true;
    const text = 'Paused while bringing this Offview Studio tab to the front…';
    c.ui.status.textContent = text;
    report(c.ui, { text });
    try {
      while (!studioPaintCurrent(c)) {
        await visibility.recover(c.run);
        if (visibility.hidden()) continue;
        const epoch = visibility.epoch();
        const painted = await visibility.paint(c.run);
        if (visibility.hidden() || epoch !== visibility.epoch()) continue;
        if (!painted) throw new Stop('window-paint-timeout');
        c.visibilityEpoch = epoch;
      }
      c.run.progress();
      return performance.now() - start;
    } finally { c.run.waitingForVisibility = false; }
  }
  if (!c.h.native || !document.hidden) return 0;
  const start = performance.now();
  const text = c.h.inline ? 'Paused while hidden. Return to this Studio tab to continue.' : 'Paused while hidden. Restore the export window to continue.';
  c.ui.status.textContent = text;
  report(c.ui, { text });
  c.run.check();
  let visible;
  try {
    const restored = await c.run.wait(new Promise(resolve => {
      visible = () => { if (!document.hidden) resolve(); };
      document.addEventListener('visibilitychange', visible);
      visible();
    }), c.h.recoversHidden ? LIMITS.readyMs : LIMITS.watchdogMs);
    if (restored === TIMEOUT && document.hidden) {
      if (!c.h.recoversHidden) throw new Stop('window-hidden');
      await c.continueHidden();
    }
  } finally { document.removeEventListener('visibilitychange', visible); }
  c.verifiedFrame = null;
  c.run.progress();
  return performance.now() - start;
}

async function captureFrame(c, T) {
  const { video, diag } = c;
  let deadline = performance.now() + LIMITS.settleMs;
  for (;;) {
    deadline += await waitForVisiblePaint(c);
    const stamps = new Map();
    const before = privacyStatus(c, T, stamps, true);
    if (before) {
      if (performance.now() > deadline) throw privacyFailure(before);
      await blurDrained(c, T, deadline);
      continue;
    }
    let mark;
    do { mark = crypto.getRandomValues(new Uint16Array(1))[0]; } while (!mark || mark === 65535 || mark === c.mark);
    c.mark = mark;
    c.setMark(mark);
    const end = performance.now() + LIMITS.frameMs;
    for (;;) {
      const left = end - performance.now();
      const next = left <= 0 ? TIMEOUT : await video.next(left);
      if (!studioPaintCurrent(c)) break;
      if (next === TIMEOUT) {
        if (c.h.native && document.hidden) break;
        if (c.h.native && !c.h.inline && c.h.recoversHidden &&
            (left > LIMITS.frameMs / 2 || (await c.run.wait(chrome.windows.getCurrent(), LIMITS.setupMs))?.state === 'minimized')) {
          await c.continueHidden();
          break;
        }
        diag.late++;
        throw new Stop('source-marker', 'Could not verify the captured image came from this Offview export tab.');
      }
      diag.recv = (diag.recv || 0) + 1;
      const drawn = await c.draw();
      if (!studioPaintCurrent(c)) break;
      // 'same': the markup equals the picture already verified on the canvas, so nothing was decoded or drawn.
      const same = drawn === 'same', checked = drawn === 'checked';
      if (!same && !checked && (!drawn || c.readMark() !== mark)) {
        if (!c.h.background) continue;
        c.drawnPieces = null;
        throw new Stop('source-marker', 'Could not verify the rendered image came from this export.');
      }
      const privacy = privacyStatus(c, T, stamps);
      if (privacy) {
        if (performance.now() > deadline) throw privacyFailure(privacy);
        diag.privacyRetries = (diag.privacyRetries || 0) + 1;
        c.run.progress(); // a page that changes at every picture is waited for until the deadline
        await blurDrained(c, T, deadline);
        break;
      }
      if (!same) {
        c.coverMark(checked);
        if (c.h.background) c.drawnPieces = c.pendingPieces;
      }
      c.pendingPieces = null;
      c.repeated = same;
      diag.verified = true;
      return;
    }
  }
}

function frameIdentity(c, T) {
  if (!c.h.native || c.job.layout !== 'director' || c.exportStage.view || !isReplayOffline(c.state.settings) || c.sceneFrame.discontinuity) return null;
  const st = c.exportStage, tile = st.tiles.get(st.mainId);
  if ([...st.tiles.values()].some(t => t.visible && t.r?.isScreen && !t.el.classList.contains('is-card'))) return null;
  const doc = tile?.r?.iframe?.contentDocument;
  if (!doc?.body || !tile.visible || tile.tier !== 'live') return null;
  if (c.observedDoc !== doc) {
    c.paintWatch?.close(); c.observedDoc = doc; c.paintWatch = watchReplayPaint(doc);
  }
  const revision = c.paintWatch.inspect();
  if (revision === null) return null;
  if (c.ui.comp.getAnimations({ subtree: true }).some(a => {
    const p = a.effect?.getComputedTiming().progress;
    return a.pending || (p != null && p < 1);
  })) return null;
  const scanner = c.blurs.get(tile.tab.tabId);
  const event = upperBound(tile.tab.events, T, 'timestamp');
  return { doc, revision, scanner, privacy: scanner?.revision, full: scanner?.full, enabled: scanner?.enabled, event, scene: c.sceneFrame.sceneIndex,
    decoration: `${c.ui.inner.innerHTML}|${c.ui.title.outerHTML}|${c.ui.comp.style.cssText}|${st.task?.feed.scrollTop || 0}` };
}

function projectedTabs(tabs) {
  return tabs.map(t => ({ ...t, favicon: '', events: projectVideoEvents(t.events, globalThis.ABX.detect) }));
}

async function ensureExportRange(c, T, tabId) {
  if (!c.state.rangeSource) return;
  const pictures = c.state.model.tabs.find(t => t.tabId === tabId && t.of != null);
  if (pictures) {
    if (c.exportStage.tiles.has(tabId)) return;
    c.range = null;
    c.exportStage.setModel({ ...c.state.model, tabs: [pictures] }, { resetReplayers: true });
    c.exportStage.seek(T);
    return;
  }
  const ids = tabId != null ? [tabId] : c.exportStage.taskLane ? c.state.model.tabs.filter(t => t.kind !== 'screen' && c.job.tabIds.includes(t.tabId)).map(t => t.tabId) : (c.job.tabIds || c.state.model.tabs.map(t => t.tabId));
  const key = JSON.stringify(ids), old = c.range;
  const clip = c.exportStage.pageClip;
  const whole = clip && clip.from <= T && T < clip.to && clip.to - clip.from <= REPLAY_WINDOW_MS;
  const anchor = whole ? clip.from : T;
  if (old?.key === key && old.from <= anchor && (!whole || Math.min(clip.to, c.state.model.end) <= old.to) &&
      (T < old.to || T === old.to && T === c.state.model.end)) return;
  let loaded;
  try { loaded = await c.run.wait(c.state.rangeSource.read(anchor, ids), LIMITS.scanMs); } catch (e) {
    if (e instanceof Stop) throw e;
    throw new Stop('source-range', 'The selected part of this recording could not be verified.');
  }
  if (loaded === TIMEOUT || !loaded.model.tabs.length ||
      (!loaded.model.tabs.some(t => t.events.length) && !loaded.model.tabs.every(t => t.kind === 'screen'))) {
    throw new Stop('source-range', 'The recording checkpoint is unavailable.');
  }
  await waitForVisiblePaint(c);
  if (c.job.pageOnly) loaded.model.tabs = projectedTabs(loaded.model.tabs);
  c.range = { ...loaded.range, key };
  c.exportStage.pageRange = loaded.range;
  c.tabById = new Map(loaded.model.tabs.map(t => [t.tabId, t]));
  const model = exportModel({ ...c.state, model: loaded.model }, c.job.showPrivate);
  c.exportStage.setModel(c.job.kind === 'video' && c.job.skip ? walkthroughScreens(model) : model, { resetReplayers: true });
  c.exportStage.seek(T);
  c.verifiedFrame = null;
  c.diag.rangeReads = (c.diag.rangeReads || 0) + 1;
  c.diag.chunksRead = (c.diag.chunksRead || 0) + loaded.reads;
  c.diag.rangeBytes = (c.diag.rangeBytes || 0) + loaded.bytes;
}

function report(ui, p) { if (ui.progress) { try { ui.progress(p); } catch (e) { /* the viewer was closed */ } } }

function buildExportUi(job, inline) {
  const root = document.createElement('div');
  root.className = 'xp';
  root.innerHTML = `<div class="xp-box"><div class="xp-comp"><div class="xp-inner"></div><div class="xp-title-card" hidden aria-hidden="true"><span></span><b></b><p></p></div></div></div>
    <div class="xp-cover" role="dialog" aria-modal="true" aria-labelledby="xpTitle">
      <div class="xp-card">
        <div class="xp-head"><span class="badge badge-rec">REC</span><h2 id="xpTitle">${job.kind === 'video' ? 'Exporting video' : 'Capturing SOP screenshots'}</h2></div>
        <div class="xp-preview ${job.kind === 'video' && job.format === '9x16' ? 'v' : ''}"></div>
        <div class="progress"><i style="width:0%"></i></div>
        <div class="xp-meta"><span class="xp-status num">Preparing…</span><span class="grow"></span><span class="xp-keep">${inline ? '' : 'You can keep working or close Studio.'}</span></div>
        <div class="xp-foot"><button class="btn" data-cancel>Cancel export</button><button class="btn btn-primary" data-finish>Stop and save</button></div>
      </div>
    </div>`;
  document.body.appendChild(root);
  return {
    root, box: root.querySelector('.xp-box'), comp: root.querySelector('.xp-comp'), inner: root.querySelector('.xp-inner'), title: root.querySelector('.xp-title-card'),
    preview: root.querySelector('.xp-preview'), bar: root.querySelector('.progress > i'), status: root.querySelector('.xp-status'),
    cancel: root.querySelector('[data-cancel]'), finish: root.querySelector('[data-finish]'),
  };
}

// Fit the composition into the viewport at the highest possible pixel size. Vertical output is laid out
// rotated by 90 degrees inside a landscape box so it uses the screen's full width; the canvas turns it back.
function layoutComp(ui, fmt, vertical) {
  const vw = innerWidth, vh = innerHeight;
  const rotated = vertical && vw > vh;
  const boxW = rotated ? fmt.H : fmt.W, boxH = rotated ? fmt.W : fmt.H;
  // Never larger than the output in device pixels: on a DPR 2 screen a full-window composition would paint and
  // capture four times the pixels the file keeps.
  const k = Math.min(vw / boxW, vh / boxH, 1 / (devicePixelRatio || 1));
  Object.assign(ui.box.style, { width: boxW * k + 'px', height: boxH * k + 'px', left: (vw - boxW * k) / 2 + 'px', top: (vh - boxH * k) / 2 + 'px' });
  Object.assign(ui.comp.style, { width: fmt.W + 'px', height: fmt.H + 'px', transform: rotated ? `translate(0px, ${fmt.W * k}px) rotate(-90deg) scale(${k})` : `scale(${k})` });
  Object.assign(ui.inner.style, { width: fmt.W + 'px', height: fmt.H + 'px' });
  ui.title.style.setProperty('--xp-title-size', `${Math.min(fmt.W, fmt.H) * 0.076}px`);
  return { box: ui.box, inner: ui.inner, rotated, k };
}

// ---------- video ----------
// Failures of one page or one frame. Anything else (a failed checksum, the encoder, a cancel) ends the export.
const OMITTABLE = new Set(['privacy-stage', 'privacy-scan', 'privacy-scanner', 'source-snapshot', 'source-range']);

function drawOmissionCard(g, fmt, { tab, fromMs, toMs }) {
  const u = Math.min(fmt.W, fmt.H) / 720;
  const clock = (ms) => {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':') +
      '.' + String(ms % 1000).padStart(3, '0');
  };
  g.fillStyle = '#eee8de';
  g.fillRect(0, 0, fmt.W, fmt.H);
  g.fillStyle = '#faf9f5';
  g.fillRect(40 * u, 38 * u, fmt.W - 80 * u, fmt.H - 76 * u);
  g.fillStyle = '#232321';
  g.fillRect(40 * u, 38 * u, fmt.W - 80 * u, 74 * u);
  g.fillStyle = '#ff7a36';
  g.fillRect(60 * u, 64 * u, 18 * u, 18 * u);
  g.textBaseline = 'alphabetic';
  g.fillStyle = '#242421';
  g.font = `640 ${32 * u}px "Inter", system-ui, sans-serif`;
  g.fillText('Scene omitted: couldn’t render safely', 86 * u, fmt.H / 2 - 50 * u, fmt.W - 172 * u);
  g.fillStyle = '#53524e';
  g.font = `450 ${25 * u}px "Inter", system-ui, sans-serif`;
  g.fillText(`(tab ${tab}, ${clock(fromMs)}–${clock(toMs)})`, 86 * u, fmt.H / 2 - 6 * u, fmt.W - 172 * u);
}

// The recorded video of the one tab in this file, when it can go in as it is: the file then has the video's own size, and
// what is drawn beside it is drawn at that size. null: everything is drawn.
async function realVideoCopy({ state, job, h, run, diag }) {
  if (!job.clean || !h.background || job.lanes.length !== 1 || job.lanes[0].real == null || !videoEncoderLikely()) return null;
  const [lane] = job.lanes, { frames } = cleanScenePlan(job.lanes, job.fps).scenes[0];
  const t0 = performance.now();
  const copy = await realCopy({ db: await screenDB(), sessionId: state.sessionId ?? state.model.session.id, video: state.model.tabs.find(t => t.tabId === lane.real).screen,
    from: lane.from, frames, fps: job.fps, check: () => { run.check(); run.progress(); } });
  diag.copy = { ms: Math.round(performance.now() - t0), frames: copy ? frames - copy.drawn : 0, drawn: copy ? copy.drawn : frames };
  if (!copy) return null;
  const wait = async p => await bounded(p.then(() => true), LIMITS.setupMs) !== TIMEOUT;
  const like = await encoderLike(copy.stream, ['no-preference', 'prefer-software', 'prefer-hardware'].map(hardwareAcceleration => ({ codec: copy.codec, width: copy.width, height: copy.height,
    bitrate: 4_000_000, bitrateMode: 'variable', framerate: job.fps, latencyMode: 'quality', avc: { format: 'avc' }, hardwareAcceleration })), wait);
  diag.copy.encoder = !!like;
  return like && { ...copy, ...like };
}

async function recordVideo(c) {
  const { run, job, ui, exportStage, fmt, state, diag, scenePlan } = c;
  if (job.voice) {
    const model = selectVideoModel(exportModel(state, false, false), job.tabIds);
    c.audio = await prepareNarration(c, model, text => {
      ui.status.textContent = text;
      report(ui, { text });
    });
  }
  const owner = await videoSpoolOwner(state.recordingId, state.model.session);
  const fps = job.fps;
  const { scenes, frames: total, dt, skippedMs } = scenePlan;
  const separate = job.separate && (job.clean || scenes[0]?.tabId != null);
  // without blur a password, a code, a key or a card number is still taken out of the words that go with a video
  const bare = job.unblurred && uncovered(c.h.blurOpts());
  const formatSite = site => redactPlain(hideHome(site), bare || c.h.blurOpts());
  const clips = [], chapters = [];
  const outputs = [];
  let clipBytes = 0;
  let sink = null;
  const dtOut = 1000 / fps;
  let i = 0, clipFrame = 0, sceneIndex = 0, stop = null;
  let resumed = 0;
  let started, lastReport = 0;
  const progress = checkpoint => {
    run.progress();
    const now = performance.now();
    if (!checkpoint && i % 15 && now - lastReport < 1000 && i < total) return;
    lastReport = now;
    if (!c.h.background) c.preview();
    const frac = i / total;
    const speed = (i - resumed) * 1000 / (now - started);
    ui.bar.style.width = (frac * 100).toFixed(1) + '%';
    ui.status.textContent = `${fmtTime(i * dtOut)} / ${fmtTime(total * dtOut)} · frame ${i} of ${total}` +
      (now - started >= 1000 ? ` · ${speed.toFixed(1)} frames/s` : '');
    report(ui, { frac, text: ui.status.textContent, frames: i, ...(checkpoint && { checkpoint }) });
  };
  let previousPage = null, loading = null;
  const unavailablePage = (stage, T) => {
    const atMs = Math.max(0, Math.round(T - state.model.start));
    diag.plainFailure = { stage, atMs };
    throw new Stop('plain-unavailable', `A recorded page is unavailable at ${atMs} ms (${stage}). No plain video was saved.`);
  };
  const outMs = frame => Math.round(frame * 1000 / fps);
  // the agent's walkthrough tells its job what it showed (agent/film-facts.mjs)
  const asShown = job.agentFilm && c.h.background ? filmLog(outMs) : null;
  let lastGood = false, heldNow = 0, emptyUntil = -Infinity; // the hold of a guided video
  const tm = { stage: 0, ready: 0, scan: 0, capture: 0, encode: 0 };
  const pages = state.model.tabs.filter(t => t.kind !== 'screen' && !t.emptyReplay && !t.errorOnly);
  const unavailable = new Set();
  const fallback = T => {
    const actions = exportStage.o.taskActions || [];
    const last = actions[upperBound(actions, T) - 1]?.tabId;
    return exportStage.o.monitorTabs.find(t => hasScreenFrame(t, T))
      || pages.find(t => t.tabId === last) || pages[0];
  };
  ui.status.textContent = `0:00 / ${fmtTime(total * dtOut)}`;
  // Clean: the lane of the tab's own video while it has a picture, unless that picture could not be read.
  const realAt = T => {
    const real = job.clean ? job.lanes[sceneIndex]?.real : null;
    const tab = real != null && !unavailable.has(real) && state.model.tabs.find(t => t.tabId === real);
    return tab && hasScreenFrame(tab, T) ? real : null;
  };
  const render = async (T, card, discontinuity) => {
    run.check();
    c.frame = i;
    await waitForVisiblePaint(c);
    const real = realAt(T), laneId = real ?? scenes[sceneIndex].tabId;
    if (job.clean && real == null && clipFrame && T > (job.lanes[sceneIndex]?.holdAfter ?? Infinity)) { await holdFrame(laneId, T); return; }
    const tabId = unavailable.has(laneId) ? fallback(T)?.tabId ?? laneId : laneId;
    if (tabId != null && exportStage.pinned !== tabId) exportStage.setPinned(tabId);
    const drawnChat = job.clean && (laneId === CHAT_TAB || isTerminalTab(laneId)), taskLane = !!exportStage.taskLane;
    if (!drawnChat) await ensureExportRange(c, T, tabId);
    await exportStage.terminals.ready;
    if (sink.ready) await sink.ready();
    await waitForVisiblePaint(c);
    c.sceneFrame = { sceneIndex, card, discontinuity };
    ui.title.hidden = !card;
    const now = (i + (loading?.frames || 0)) * dtOut;
    let t = performance.now();
    const lap = (k) => { const n = performance.now(); tm[k] += n - t; t = n; };
    exportStage.frame(T, now);
    stepAnimations(ui.comp, i ? dtOut : 0);
    lap('stage');
    await stageReady(c, T, now);
    run.progress(); // on a busy computer this can have taken most of the time the watchdog gives one picture
    const tile = exportStage.tiles.get(tabId);
    if (real != null && tile?.r?.drawnT == null) {
      unavailable.add(real);
      return render(T, card, true);
    }
    if (job.clean && !drawnChat && !taskLane && cleanHold(tile, T)) { await holdFrame(tabId, T); return; }
    // A page that is not there yet: the last checked picture stays when the page comes within three seconds of the video.
    // A longer wait is said at once.
    if (!job.clean && job.presentation !== 'plain' && !exportStage.view && !card && lastGood) {
      const main = exportStage.tiles.get(tabId ?? exportStage.mainId), max = HOLD_MS * dt / dtOut;
      const wait = main && T >= emptyUntil ? exportStage.emptyFor(main, T, max) : 0;
      if (wait === Infinity) emptyUntil = T + max;
      else if (wait > 0 && heldNow < HOLD_MS / dtOut) {
        asShown?.add('held', i, 1, T - state.model.start);
        if (!heldNow++) (diag.held ||= []).push({ outFromMs: outMs(i), outToMs: outMs(i), srcMs: Math.round(T - state.model.start) });
        diag.held.at(-1).outToMs = outMs(i + 1);
        const checkpoint = await sink.add(separate ? clipFrame : i, true);
        i++; clipFrame++;
        progress(checkpoint);
        return;
      }
    }
    if (job.presentation === 'plain' && !job.clean) {
      if (!tile?.r || tile.r.isScreen || tile.el.classList.contains('is-card')) unavailablePage('replay', T);
      if (noPage(tile)) {
        const page = reloadWindow(tile, previousPage, T, state.model, state.settings);
        if (!page || !sink.repeatsVerified || loading && loading.page.ts !== page.ts) unavailablePage('checkpoint', T);
        loading ??= { page, frames: 0 };
        loading.frames++;
        return;
      }
      if (tile.veil.classList.contains('show') && !tile.veil.classList.contains('dim')) unavailablePage('capture-gap', T);
      if (loading) {
        if (tabId !== previousPage.tabId || tile.site?.url !== loading.page.url ||
            !validLanding(tile.tab, previousPage, loading.page, T)) unavailablePage('landing', T);
        c.verifiedFrame = c.drawnPieces = null;
      }
    }
    const monitor = !card && (job.clean || automaticScreen(tile?.tab)) && !!tile?.r?.isScreen;
    if (monitor && tile.r.drawnT == null && hasScreenFrame(tile.tab, T) && !unavailable.has(tabId)) {
      unavailable.add(tabId);
      exportStage.o.monitorTabs = exportStage.o.monitorTabs.filter(t => t.tabId !== tabId);
      if (fallback(T)) return render(T, card, true);
    }
    lap('ready');
    await blurDrained(c, T);
    lap('scan');
    let repeat;
    do {
      await waitForVisiblePaint(c);
      if (monitor && tile.r.drawnT != null && hasScreenFrame(tile.tab, T)) {
        const source = tile.r.canvas;
        const rect = containFit(source.width, source.height, fmt.W, fmt.H);
        if (job.clean) cleanScreen = { tabId, rect };
        // the same recorded picture under the same masks is still on the canvas
        const shown = `window ${tabId} ${tile.r.drawnT} ${rect.w}x${rect.h} ${JSON.stringify([...tile.r.paintedBoxes?.values() || []])}`;
        repeat = !!c.h.background && !!job.clean && c.drawnPieces?.[0] === shown;
        if (repeat) continue;
        const ctx = c.canvas.getContext('2d');
        ctx.fillStyle = '#1F1D1A';
        ctx.fillRect(0, 0, fmt.W, fmt.H);
        ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h);
        c.verifiedFrame = c.still = null;
        c.drawnPieces = [shown];
        continue;
      }
      const identity = frameIdentity(c, T);
      const still = stillKey(c, T);
      repeat = !picturesDue(c, c.laneTime ?? T) && (sameVerifiedFrame(identity, c.verifiedFrame) && c.verifiedEpoch === c.paintEpoch ||
        still != null && still === c.still && !!c.drawnPieces);
      if (!repeat) {
        const held = exportStage.view && (c.heldPages ||= new HeldPages(ui.comp, fmt.W));
        held?.before(c.canvas, exportStage, T);
        c.filmShown = false;
        await captureFrame(c, T);
        held?.after(c.canvas, T);
        c.still = still === stillKey(c, T) ? still : null;
        c.verifiedFrame = sameVerifiedFrame(identity, frameIdentity(c, T)) ? identity : null;
        c.verifiedEpoch = c.paintEpoch;
        repeat = !!c.repeated;
      }
    } while (!studioPaintCurrent(c));
    if (repeat) diag.reused = (diag.reused || 0) + 1;
    if (job.clean && c.pictureless && tile?.r && !tile.r.isScreen) noteGap('pictures');
    run.check();
    lap('capture');
    if (loading) {
      (diag.held ||= []).push({ outFromMs: outMs(i), outToMs: outMs(i + loading.frames), srcMs: Math.round(previousPage.t - state.model.start) });
      for (let k = 0; k < loading.frames; k++) {
        run.check();
        await sink.add(i++, true);
        clipFrame++;
      }
      loading = null;
    }
    if (asShown && !card) {
      const page = !c.filmShown && tile?.veil && exportStage.rebuilt(tile, T);
      if (c.filmShown) asShown.add('filmed', i);
      else if (page === null) asShown.add('omitted', i);
      else {
        if (page === 'held') asShown.add('held', i, 1, T - state.model.start);
        if (tile && exportStage.filmed(tile.tab, T)) asShown.add('gaveWay', i);
      }
    }
    if (job.clean && !repeat) changed.push(clipFrame);
    const checkpoint = await sink.add(separate ? clipFrame : i, repeat);
    if (job.presentation === 'plain' && !job.clean) previousPage = { tabId, t: T, url: tile.site?.url };
    if (checkpoint) diag.checkpointFrame = checkpoint;
    lastGood = !card;
    heldNow = 0;
    lap('encode');
    i++;
    clipFrame++;
    progress(checkpoint);
  };
  // Clean: a lane with no picture at this moment (a page loading, a capture gap, a window without a new frame) holds its
  // last picture instead of cutting; before its first picture it is black.
  // changed: the frames of this file that brought a new picture.
  let cleanHeld = 0, cleanScreen = null, changed = [];
  const cleanFiles = [];
  // the recording as the index may tell it, and the page a lane ended on
  let told;
  const toldModel = () => told ||= exportModel(state, job.showPrivate);
  const by = globalThis.ABX?.privacy?.excludedBy, leftOut = url => !!url && !!(by?.(url, state.settings) || by?.(url, state.model.session?.settings));
  const lanePage = lane => {
    const tab = lane.kind === 'page' || lane.picture === 'page' ? toldModel().tabs.find(t => t.tabId === lane.tabId) : null;
    if (tab && [tab.url, tab.title && urlAt(tab, tab.end)].some(leftOut)) return {};
    const path = tab?.url && job.unblurred && safePath(tab.url, formatSite);
    return { ...(tab?.title && { title: formatSite(tab.title) }), ...(path && { path }) };
  };
  const cleanMasks = job.clean ? sanitizeBoxes(state.model.session?.screenBlur) : [];
  const cleanHold = (tile, T) => !tile?.r || tile.el.classList.contains('is-card') || noPage(tile) ||
    (tile.veil?.classList.contains('show') && !tile.veil.classList.contains('dim')) ||
    (tile.r.isScreen && (tile.r.drawnT == null || !hasScreenFrame(tile.tab, T)));
  // A held window picture also gets every X-box mask active now, so a mask that starts during a gap covers it.
  let notedPart;
  const note = async (text) => {
    const same = !!clipFrame && notedPart === text && c.notedAt === clipFrame - 1;
    if (!same) drawNote(c.canvas.getContext('2d', { alpha: false }), fmt, text);
    notedPart = text;
    c.notedAt = clipFrame;
    c.verifiedFrame = c.drawnPieces = c.still = null;
    if (!same) changed.push(clipFrame);
    const checkpoint = await sink.add(clipFrame, same);
    i++; clipFrame++;
    progress(checkpoint);
  };
  // What a lane's file could not show, as frames of that file: its pictures, or the whole page for a while.
  let cleanGaps = [];
  const noteGap = (missing) => {
    const last = cleanGaps.at(-1);
    if (last?.missing === missing && last.to === clipFrame) last.to++;
    else cleanGaps.push({ missing, from: clipFrame, to: clipFrame + 1 });
  };
  // The recorded pictures of the tab's own video, as they are.
  let copied = null;
  const copyGroup = async (group) => {
    run.check();
    const t = performance.now(), first = clipFrame;
    await sink.copy(await c.copy.read(group), group.end);
    changed.push(...group.at);
    clipFrame = group.end;
    i += clipFrame - first;
    const lane = job.lanes[sceneIndex];
    copied = { frame: clipFrame, T: lane.from + (clipFrame - 1) * dt };
    tm.copy = (tm.copy || 0) + performance.now() - t;
    progress();
  };
  const holdFrame = async (tabId, T) => {
    const fresh = !clipFrame;
    if (copied?.frame === clipFrame) { // the last picture is in the file, not on the canvas
      const { T: last } = copied;
      copied = null;
      if (realAt(last) != null) return render(last, false, true);
    }
    const masks = !fresh && cleanScreen?.tabId === tabId ? activeBoxes(cleanMasks, tabId, T) : [];
    if (masks.length) {
      const g = c.canvas.getContext('2d', { alpha: false }), { rect } = cleanScreen;
      g.save();
      g.translate(rect.x, rect.y);
      drawBoxes(g, masks, rect.w, rect.h);
      g.restore();
      c.verifiedFrame = c.drawnPieces = null;
    }
    if (fresh) {
      const g = c.canvas.getContext('2d', { alpha: false });
      g.fillStyle = '#000';
      g.fillRect(0, 0, fmt.W, fmt.H);
      c.verifiedFrame = c.drawnPieces = null;
    }
    if (cleanGaps.at(-1)?.to === clipFrame) cleanGaps.at(-1).to++; // the held picture lacks what it lacked before
    cleanHeld++;
    if (fresh || masks.length) changed.push(clipFrame);
    const checkpoint = await sink.add(clipFrame, !fresh && !masks.length);
    i++; clipFrame++;
    progress(checkpoint);
  };
  // Background renderer: a frame that cannot be serialised or checked is never shown. The rest of its scene becomes
  // a labelled card, and an export that is mostly cards is not saved. What is counted is the recording: the moment its
  // last picture is held after the end is neither recorded nor omitted.
  const recorded = total - heldFrames(scenes.at(-1), state.model.recordedTo);
  const omittedScenes = [];
  let omittedFrames = 0, omission = null, sceneEnd = 0;
  const tabOrdinals = new Map((job.tabIds || state.model.tabs.map(t => t.tabId)).map((id, index) => [id, index + 1]));
  const omit = async (cause) => {
    if (!omission) {
      const left = Math.max(1, sceneEnd - i);
      if (omittedScenes.length >= 65536) throw new Stop('privacy-stage', 'Too many scenes could not be rendered safely.');
      const fromMs = outMs(i), toMs = outMs(i < recorded ? Math.min(i + left, recorded) : i + left);
      const tab = tabOrdinals.get(scenes[sceneIndex].tabId) || 1;
      if (i < recorded) omittedScenes.push({ tab, fromMs, toMs, durationMs: toMs - fromMs });
      asShown?.add('omitted', i, left);
      omission = { end: i + left, first: true };
      diag.omitted = { ...(diag.omitted || {}), [cause]: (diag.omitted?.[cause] || 0) + 1 };
      drawOmissionCard(c.canvas.getContext('2d', { alpha: false }), fmt, { tab, fromMs, toMs });
      lastGood = false;
      c.verifiedFrame = c.drawnPieces = null;
    }
    if (i < recorded) {
      if ((omittedFrames + 1) * 2 > recorded) throw new Stop('omitted-majority', 'More than half of the output timeline could not be rendered safely. No file was saved.');
      omittedFrames++;
    }
    if (sink.ready) await sink.ready();
    const checkpoint = await sink.add(separate ? clipFrame : i, !omission.first);
    omission.first = false;
    i++; clipFrame++;
    progress(checkpoint);
    if (i >= omission.end) omission = null;
  };
  // Task: one scene from start to end, so a picture that cannot be checked is held from the one before, never cut. The
  // very first has none before it: the film then begins black.
  // It is tried again after a while, less and less often while that keeps failing.
  let taskRetryAt = 0, taskWait = 0;
  const renderTask = async (at, card, discontinuity) => {
    // after the last picture of the pages only the conversation goes on, to a reply that came after Stop
    const T = Math.min(at, state.model.end), stop = taskStop(state.model);
    exportStage.late = Math.min(at, stop) - T;
    if (clipFrame && c.taskEnded) return holdFrame(null, T);
    if (!clipFrame) taskRetryAt = taskWait = 0;
    const held = () => {
      diag.taskHeld = (diag.taskHeld || 0) + 1;
      return diag.taskHeld * 2 <= total;
    };
    if (clipFrame < taskRetryAt && held()) return holdFrame(null, T);
    try { await render(T, card, discontinuity); taskWait = 0; c.taskEnded = at >= stop; }
    catch (e) {
      if (run.stop || !OMITTABLE.has(asStop(e).kind)) throw e;
      if (!held()) throw e;
      taskWait = Math.min(10 * fps, taskWait * 2 || 1);
      taskRetryAt = clipFrame + taskWait;
      await holdFrame(null, T);
    }
  };
  const renderFrame = (...frame) => (job.layout === 'task' || exportStage.taskLane ? renderTask : renderOther)(...frame);
  // Clean: a page that cannot be drawn costs its own moments, never the file. It is tried again after a while, less and
  // less often while that keeps failing.
  let retryAt = 0, retryWait = 0;
  const renderClean = async (T, card, discontinuity) => {
    if (!clipFrame) retryAt = retryWait = 0;
    c.laneTime = T;
    const gap = cleanGaps.at(-1)?.to === clipFrame && cleanGaps.at(-1).missing;
    if (gap === 'page' && clipFrame < retryAt && realAt(T) == null) { noteGap('page'); return note(NOT_DRAWN); }
    // the quiet end of a lane holds its last picture, but not a note or a page without its pictures: those are tried again
    if (gap === 'page' || gap === 'pictures' && picturesDue(c, T)) T = Math.min(T, job.lanes[sceneIndex].holdAfter ?? Infinity);
    try { await render(T, card, discontinuity); retryWait = 0; }
    catch (e) {
      if (run.stop || !OMITTABLE.has(asStop(e).kind)) throw e;
      retryWait = Math.min(60 * fps, retryWait * 2 || Math.ceil(fps / 2));
      retryAt = clipFrame + retryWait;
      diag.notDrawn = (diag.notDrawn || 0) + 1;
      noteGap('page');
      await note(NOT_DRAWN);
    }
  };
  const renderOther = job.clean ? renderClean : !c.h.background || job.presentation === 'plain' ? render : async (T, card, discontinuity) => {
    if (omission) return omit();
    try { await render(T, card, discontinuity); }
    catch (e) {
      const stop = asStop(e);
      if (run.stop || !OMITTABLE.has(stop.kind)) throw e;
      await omit(stop.kind);
    }
  };
  const omissionReport = () => (c.h.background ? { omittedScenes, omittedDurationMs: omittedScenes.reduce((sum, o) => sum + o.durationMs, 0), timelineDurationMs: outMs(recorded) } : {});
  const finishSink = async () => {
    run.progress();
    let blob;
    try { blob = await sink.finish(); }
    catch (e) { sink.close(); if (e instanceof EncoderError) diag.encoderFailed = e.message; throw new Stop(e.name === 'QuotaExceededError' ? 'quota' : 'encode', e.message || 'The video could not be written.'); }
    const mime = sink.mime;
    sink = null;
    return { blob, mime, ext: mime.includes('mp4') ? 'mp4' : 'webm' };
  };
  const finishClip = async () => {
    // A lane alone in its export that could never be drawn has no video. Beside others it stays, and says so.
    if (job.clean && job.lanes.length === 1 && cleanGaps[0]?.missing === 'page' && cleanGaps[0].to - cleanGaps[0].from === clipFrame) {
      throw new Stop('source-snapshot', 'This page could not be drawn at any moment. No video was saved.');
    }
    const { blob, ext } = await finishSink();
    clipBytes += blob.size;
    if (clipBytes + scenes.length * 512 >= 0xffffffff || clips.length >= 65534) {
      throw new Stop('archive', 'The clip ZIP exceeds its size limit. Export a shorter selection or one video.');
    }
    let name = `scene-${String(sceneIndex + 1).padStart(3, '0')}.${ext}`;
    if (job.clean) {
      const lane = job.lanes[sceneIndex], tab = state.model.tabs.find(t => t.tabId === lane.tabId);
      const url = tab?.firstUrl || tab?.url || '';
      if (lane.kind === 'task') Object.assign(lane, { title: laneTitle(lane, formatSite), large: largeSpans(exportStage.view?.large || [], lane.from, Math.min(lane.to, taskStop(state.model))) });
      const host = laneHost(state, lane, tab, formatSite);
      const surface = laneSurface(tab);
      const unblurred = !!job.unblurred || !!job.handOnly || lane.kind === 'window';
      name = cleanFileName(laneNumber(job.lanes, sceneIndex) - 1, { ...lane, surface, unblurred }, host && host !== hostOf(url) ? '' : host, ext);
      cleanFiles.push({ ...lane, ...(lane.kind === 'chat' && chatLane(state.model)), surface, unblurred, ...(lane.real != null && { video: state.model.tabs.find(t => t.tabId === lane.real).screen }), ...(c.copy && { width: fmt.W, height: fmt.H }), file: name, lane: laneNumber(job.lanes, sceneIndex), host, ...lanePage(lane), frames: clipFrame, changed, held: Math.round(cleanHeld * dtOut),
        gaps: cleanGaps.map(g => ({ missing: g.missing, from: laneTime(lane, g.from, dt), to: Math.min(lane.to, laneTime(lane, g.to, dt)) })) });
      cleanHeld = 0;
      changed = [];
      cleanGaps = [];
      cleanScreen = null;
    }
    let packaging = true;
    const file = await bounded(blobEntry(name, blob, () => {
      if (!packaging) throw new Stop('archive', 'A scene clip could not be packaged.');
      if (run.stop?.kind === 'cancel') throw run.stop;
      run.progress();
    }), LIMITS.finishMs).finally(() => { packaging = false; });
    if (file === TIMEOUT) throw new Stop('archive', 'A scene clip could not be packaged.');
    clips.push(file);
    chapters.push(scenes[sceneIndex]);
    clipFrame = 0;
    run.progress();
  };
  const open = async () => {
    try { sink = await openVideoSink(c, total, owner); }
    catch (e) {
      if (e instanceof Stop) throw e;
      throw new Stop(e.name === 'QuotaExceededError' ? 'quota' : 'encode', e.message || 'The local video file could not be opened.');
    }
    outputs.push(sink);
    diag.encoder = sink.label;
    run.progress();
    return sink.next;
  };
  const discard = async () => {
    await Promise.all(outputs.map(async (output) => {
      output.close();
      try { await output.discard(); } catch (e) { /* reclaimed by the spool's expiry sweep */ }
    }));
  };
  try {
    if (!separate) {
      i = resumed = await open();
      diag.resumedFrames = resumed;
      if (resumed) {
        ui.status.textContent = `Resuming at frame ${resumed} of ${total}…`;
        report(ui, { frac: resumed / total, text: ui.status.textContent, frames: resumed, checkpoint: resumed });
      }
    }
    started = performance.now();
    let nextT, frameStart = 0;
    for (sceneIndex = 0; sceneIndex < scenes.length; sceneIndex++) {
      const scene = scenes[sceneIndex];
      const cleanLane = job.clean && job.lanes[sceneIndex];
      const tabEnd = cleanLane && state.model.tabs.find(t => t.tabId === scene.tabId)?.end;
      const sceneFrames = scene.frames;
      if (frameStart + sceneFrames <= resumed) { frameStart += sceneFrames; continue; }
      if (separate) await open();
      if (cleanLane) exportStage.showTaskLane(cleanLane.kind === 'task' ? cleanLane : null);
      c.heldPages?.close(); // the picture of another file is none of this one's
      c.taskEnded = false;
      await waitForVisiblePaint(c);
      sceneEnd = i + sceneFrames; // a background export never resumes, so the scene starts at this frame
      // the walkthrough's closing cards are a scene with no clip: its page stands where the last clip ended
      const first = scene.spans[0]?.from ?? scene.at;
      const portrait = job.format === '9x16' && !job.camera && scene.tabId != null &&
        state.model.tabs.find(t => t.tabId === scene.tabId)?.kind !== 'screen';
      if (portrait && scene.spans.length) exportStage.pageClip = scene.spans[0];
      if (!portrait) exportStage.pageClip = null;
      if (scene.tabId != null) exportStage.setPinned(scene.tabId);
      const cardOffset = Math.max(0, resumed - frameStart);
      const drawCard = cardOffset < scene.cardFrames;
      if (drawCard) {
        if (nextT == null || Math.abs(nextT - first) > 1e-5) exportStage.seek(first);
        const cards = scene.notes || [{ label: `Scene ${sceneIndex + 1}`, title: formatSite(scene.site), text: '', frames: scene.cardFrames }];
        let cardStart = 0;
        for (const card of cards) {
          const cardEnd = cardStart + card.frames, at = Math.max(cardOffset, cardStart);
          if (at < cardEnd) {
            ui.title.classList.toggle('is-note', !!scene.notes);
            ui.title.querySelector('span').textContent = card.label || 'Note';
            // A walkthrough card was written and timed from redacted text. An export without blur draws the
            // person's own words in it for the same frames; a long card is set smaller, as the walkthrough's painter does.
            const own = scenePlan.story && job.unblurred ? ownCard(card, state.model, job.story.start) : null;
            const title = own ? formatSite(own.title) : scene.notes ? formatSite(card.title) : card.title;
            const text = own ? formatSite(own.text) : card.text ? formatSite(card.text) : '';
            ui.title.classList.toggle('is-long', !!scenePlan.story && (title.length > 90 || text.length > 220));
            ui.title.querySelector('b').textContent = title;
            ui.title.querySelector('p').textContent = text;
            exportStage.taskTime = card.asideAt;
            for (let j = at; j < cardEnd; j++) {
              if (card.asideThrough != null) exportStage.taskFrame = asideFrame(card, j - cardStart, fps);
              await renderFrame(first, card.asideAt == null, j === at);
            }
            exportStage.taskFrame = null;
            exportStage.taskTime = null;
          }
          cardStart = cardEnd;
        }
      }
      frameStart += scene.cardFrames;
      for (const [spanIndex, span] of scene.spans.entries()) {
        const offset = Math.max(0, resumed - frameStart);
        frameStart += span.frames;
        if (offset >= span.frames) continue;
        // a walkthrough wait (span.rate) steps more recording time per frame
        const step = dt * (span.rate || 1);
        const at = f => {
          if (cleanLane && !cleanLane.parts) return cleanFrameTime(cleanLane, f, span.frames, dt, tabEnd);
          if (span.samples) return sourceTime(span, f, fps);
          const t = spanTime(span, pictureFrame(span, f) * step);
          return span.settle ? Math.min(span.to, t) : t;
        };
        const from = at(offset);
        const jump = nextT == null || Math.abs(nextT - from) > 1e-5;
        await waitForVisiblePaint(c);
        if (jump && !(spanIndex === 0 && drawCard) && !c.copy?.starts.has(offset)) exportStage.seek(from);
        if (portrait) exportStage.pageClip = span;
        exportStage.taskTool = span.tool;
        exportStage.later = span.later ? { at: span.from, ms: span.later } : null;
        for (let f = offset, moved = jump || spanIndex === 0; f < span.frames; f++) {
          const group = c.copy?.starts.get(f);
          if (group) { await copyGroup(group); f = group.end - 1; moved = true; continue; }
          if (moved && f > offset) exportStage.seek(at(f));
          await renderFrame(at(f), false, moved);
          moved = false;
        }
        exportStage.taskTool = null;
        nextT = span.leadMs == null ? span.from + pictureFrame(span, span.frames) * step : span.to;
      }
      if (loading) unavailablePage('landing', loading.page.ts);
      if (separate) await finishClip();
    }
    run.check();
  } catch (e) {
    if (e instanceof EncoderError) diag.encoderFailed = e.message;
    stop = e.name === 'QuotaExceededError' ? new Stop('quota', e.message) : asStop(e);
  }
  finally { c.paintWatch?.close(); c.heldPages?.close(); }
  if (stop?.kind === 'interrupted') {
    await Promise.all(outputs.map((output) => output.interrupt().catch(() => {})));
    return { status: 'cancelled', reason: 'window', frames: i, diag };
  }
  if (stop && !['cancel', 'finish'].includes(stop.kind)) {
    await discard();
    return { ...failedExport(stop, diag), frames: i, ...(stop.kind === 'omitted-majority' && omissionReport()) };
  }
  for (const k of Object.keys(tm)) tm[k] = Math.round(tm[k]);
  Object.assign(diag, { fps, frames: i, skippedMs: Math.round(skippedMs), fastMs: Math.round(scenePlan.fastMs || 0), ms: tm });
  if (diag.snapshot) for (const k of ['serialiseMs', 'decodeMs']) diag.snapshot[k] = Math.round(diag.snapshot[k]);
  if (c.h.background) Object.assign(diag, { renderer: 'dom-serialised', omittedFrames });
  if ((stop && stop.kind === 'cancel') || !i) {
    await discard();
    return { status: 'cancelled', reason: stop ? (stop.kind === 'cancel' ? 'user' : stop.kind) : 'empty', frames: i, message: stop && stop.kind !== 'cancel' ? 'Nothing was recorded yet. Nothing was saved.' : undefined };
  }
  ui.status.textContent = 'Finishing the file…';
  ui.finish.disabled = true;
  report(ui, { text: ui.status.textContent, frames: i, finalizing: true });
  let blob, mime, name;
  try {
    if (separate) {
      if (sink && clipFrame) await finishClip();
      else if (sink) { sink.close(); await sink.discard(); }
      const said = job.clean ? chatMessages(state.model, cleanFiles, formatSite, fps) : [], startedAt = state.model.session.startedAt ?? state.model.start;
      const agents = job.clean && (job.batch || cleanFiles).some(f => f.kind === 'chat' || f.kind === 'task') ? indexAgents(state.model, startedAt, text => redactPlain(hideHome(text), bare || modelOpts(text, c.h.blurOpts()))) : null;
      const events = job.clean ? indexEvents({ model: toldModel(), files: cleanFiles, messages: said, agents, startedAt, fps, clean: formatSite, paths: !!job.unblurred, excluded: leftOut,
        first: !job.batch || job.batch[0].tabId === job.lanes[0].tabId && job.batch[0].kind === job.lanes[0].kind }) : [];
      blob = makeZipBlob([job.clean
        ? { name: 'index.json', data: cleanIndex({ recording: state.model.session.id, fps, width: FORMATS['16x9'].W, height: FORMATS['16x9'].H, startedAt, endedAt: state.model.session.endedAt ?? state.model.end, events,
          files: cleanFiles, skipped: job.skippedLanes || [], pageBlur: job.unblurred || job.handOnly ? 'off' : 'on', hiddenByHand: !!job.handOnly, chat: cleanChat(state.model, Date.now()), subtitles: said.length > 0,
          batch: job.batch, agents,
          windowMasks: laneId => (state.model.session.screenBlur || []).filter(b => b.laneId === laneId).length }) }
        : { name: 'chapters.txt', data: chapterList(chapters, fps, formatSite) }, ...(said.length ? [{ name: subtitleName(job.unblurred || job.handOnly), data: chatSubtitles(said) }] : []), ...clips]);
      mime = blob.type;
      name = job.clean ? `${fileBase(state)}-clean${stop ? '-partial' : ''}.zip` : `offview-scenes${stop ? '-partial' : ''}.zip`;
    } else {
      const video = await finishSink();
      ({ blob, mime } = video);
      name = `${fileBase(state)}-${job.format === '9x16' ? '9x16' : '16x9'}${stop ? '-partial' : ''}.${video.ext}`;
    }
  } catch (e) {
    await discard();
    const reason = asStop(e);
    if (reason.kind === 'cancel') return { status: 'cancelled', reason: 'user', frames: i, diag };
    return { ...failedExport(reason, diag), frames: i };
  }
  if (run.stop && run.stop.kind !== 'finish') {
    await discard();
    if (!['interrupted', 'cancel'].includes(run.stop.kind)) return { ...failedExport(run.stop, diag), frames: i };
    return { status: 'cancelled', reason: run.stop.kind, frames: i, diag };
  }
  let delivery;
  try {
    ui.status.textContent = 'Preparing the download…';
    report(ui, { text: ui.status.textContent });
    const t0 = performance.now();
    const transfer = new AbortController();
    const abort = () => { if (run.stop?.kind !== 'finish') transfer.abort(run.stop); };
    let lastCopy = t0, copied = 0, shown = t0;
    const timer = setInterval(() => {
      if (performance.now() - lastCopy > LIMITS.finishMs) {
        transfer.abort(new Stop('stalled', 'The local video copy stopped responding.'));
      }
    }, 250);
    run.signal.addEventListener('abort', abort);
    if (run.signal.aborted) abort();
    let detached;
    try {
      detached = await detachVideoOutput(blob, {
        signal: transfer.signal,
        progress: bytes => {
          lastCopy = performance.now();
          run.progress();
          copied += bytes;
          if (lastCopy - shown < 500) return;
          shown = lastCopy;
          ui.status.textContent = `Preparing ${fmtBytes(copied)} of ${fmtBytes(blob.size)}…`;
          report(ui, { text: ui.status.textContent });
        },
      });
    } catch (e) {
      if (transfer.signal.aborted) throw transfer.signal.reason;
      await withVideoSpoolOwner(owner, 'shared', () => checkVideoSpoolOwner(owner));
      throw new Stop('copy', 'The browser could not prepare the video download. Free disk space or try a shorter selection.');
    } finally {
      clearInterval(timer);
      run.signal.removeEventListener('abort', abort);
    }
    diag.detachMs = Math.round(performance.now() - t0);
    delivery = await withVideoSpoolOwner(owner, 'shared', async () => {
      await checkVideoSpoolOwner(owner);
      await state.rangeSource?.check();
      for (const output of outputs) await output.releaseStaging();
      if (run.stop && run.stop.kind !== 'finish') throw run.stop;
      await verifyDeliveryVisibility(c);
      if (run.stop && run.stop.kind !== 'finish') throw run.stop;
      return c.h.save(detached, name, { owner, partial: !!stop, unblurred: job.unblurred, includeScreens: job.includeScreens,
        showPrivate: job.showPrivate, timing: { format: 'offview-video', fps, frames: i, durationMs: Math.round(i * dtOut) } });
    });
  }
  catch (e) { await discard(); throw e; }
  const out = { kind: 'video', ...(asShown && { film: asShown.log }), mime, bytes: blob.size, width: fmt.W, height: fmt.H, frames: i, durationMs: Math.round(i * dtOut), partial: !!stop, delivery, diag, ...(separate ? { clips: clips.length } : {}), ...(job.clean ? { lanes: cleanFiles.map(({ file, lane, kind, surface, frames, held }) => ({ file, lane, kind, ...(kind === 'window' && { surface }), frames, ...(held ? { heldMs: held } : {}) })) } : {}), ...omissionReport() };
  return { status: 'done', ...(stop && { reason: stop.kind }), ...(c.h.personVideo && { unconfirmed: true }), ...out };
}

// An encoder that never finishes is given up before the watchdog ends the whole export.
const flushMs = () => Math.min(LIMITS.finishMs, LIMITS.watchdogMs * 0.75);

// H.264 through WebCodecs into MP4 when available; MediaRecorder (real-time paced) otherwise.
async function openVideoSink(c, total, owner) {
  const { run, fmt, job, canvas, state, scenePlan, h } = c;
  const fps = job.fps;
  if (c.copy) {
    const { cfg, stream, frameOf } = c.copy, spool = await openVideoSpool(null, total, { owner, progress: () => run.progress() });
    c.diag.codecPreference = cfg.hardwareAcceleration;
    try {
      return { ...openAvcSpool({ spool, cfg, stream, frameOf, canvas, fps, holdSeconds: 2, encodeMs: LIMITS.encodeMs, finishMs: flushMs(),
        wait: async (p, ms) => await bounded(p.then(() => true), ms) !== TIMEOUT }), repeatsVerified: true, interrupt: spool.discard };
    } catch (e) { await spool.discard().catch(() => {}); throw e; }
  }
  if (videoEncoderLikely()) {
    const base = { width: fmt.W, height: fmt.H, bitrate: job.format === '9x16' ? 5_000_000 : 4_000_000, bitrateMode: 'variable', framerate: fps, latencyMode: 'quality', avc: { format: 'avc' } };
    const configs = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028'].flatMap(codec =>
      ['prefer-hardware', 'no-preference'].map(hardwareAcceleration => ({ ...base, codec, hardwareAcceleration })));
    if (h.software) configs.unshift(...configs.filter(cfg => cfg.hardwareAcceleration === 'no-preference').map(cfg => ({ ...cfg, hardwareAcceleration: 'prefer-software' })));
    for (const cfg of configs) {
      let ok = false;
      try { const r = await run.wait(VideoEncoder.isConfigSupported(cfg), LIMITS.setupMs); ok = r !== TIMEOUT && r.supported; } catch (e) { if (e instanceof Stop) throw e; }
      if (ok) {
        c.diag.codecPreference = cfg.hardwareAcceleration;
        // A background export is not resumed: its omission report covers every frame of the file it saves.
        const key = h.background ? null : await exportJobKey({
          model: state.model, recordingRevision: state.recordingRevision, settings: state.settings, blur: h.blurOpts(),
          job, plan: scenePlan, cfg, audio: c.audio, version: globalThis.chrome?.runtime?.getManifest?.()?.version,
          progress: () => { run.check(); run.progress(); },
        });
        const spool = await openVideoSpool(key, total, { owner, progress: () => run.progress() });
        try {
          if (spool.privacy) {
            for (const name of spool.privacy.names) state.knownNames.add(name);
            for (const term of spool.privacy.self) state.selfTerms.add(term);
          }
          return { ...openAvcSpool({
            spool, cfg, canvas, fps, audio: c.audio, ...(h.software && { frameOf: canvasFrame }), holdSeconds: job.clean ? 2 : 0, encodeMs: LIMITS.encodeMs, finishMs: flushMs(),
            wait: async (p, ms) => await bounded(p.then(() => true), ms) !== TIMEOUT,
            privacyState: () => ({ names: [...state.knownNames], self: [...state.selfTerms] }),
          }), repeatsVerified: true, async interrupt() {
            if (spool.durable) spool.close();
            else await spool.discard();
          } };
        } catch (e) { await spool.discard().catch(() => {}); throw e; }
      }
    }
  }
  if (c.audio) throw new Stop('unsupported', 'This browser cannot encode a narrated H.264 MP4. Try another browser or turn off narration.');
  const spool = await openVideoSpool(null, total, { owner, progress: () => run.progress() });
  try { return recorderSink(run, canvas, job, fps, spool); }
  catch (e) { await spool.discard().catch(() => {}); throw e; }
}

// Fallback without WebCodecs: the recorder only runs while a finished frame is on the canvas, 1/30 s each.
// It films the canvas as it is, and after a failed check the canvas holds the picture that was refused. A repeated frame
// is therefore the last picture that was added, put back first.
function recorderSink(run, canvas, job, fps, spool) {
  const mime = pickMime();
  const shown = document.createElement('canvas');
  let rec, track;
  let writes = Promise.resolve(), queued = 0, failure;
  const start = () => {
    const stream = canvas.captureStream(0);
    track = stream.getVideoTracks()[0];
    rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: job.format === '9x16' ? 14_000_000 : 12_000_000 });
    rec.ondataavailable = ({ data }) => {
      if (!data?.size || failure) return;
      if (queued + data.size > MAX_VIDEO_WRITE) { failure = new Error('The local video file could not keep up.'); return; }
      queued += data.size;
      writes = writes.then(async () => { if (!failure) await spool.append(data); })
        .catch((e) => { failure = e; }).finally(() => { queued -= data.size; });
    };
    rec.start(1000);
    rec.pause();
  };
  const close = () => { try { if (rec && rec.state !== 'inactive') rec.stop(); } catch (e) { /* */ } track?.stop(); shown.width = shown.height = 0; };
  return {
    next: 0, label: 'mediarecorder', mime, close, interrupt: spool.discard, releaseStaging: spool.releaseStaging,
    async discard() { await writes; await spool.discard(); },
    async ready() {
      await writes;
      if (failure) throw failure;
    },
    async add(i, repeat = false) {
      if (repeat && shown.width === canvas.width) canvas.getContext('2d', { alpha: false }).drawImage(shown, 0, 0);
      else {
        if (shown.width !== canvas.width || shown.height !== canvas.height) Object.assign(shown, { width: canvas.width, height: canvas.height });
        shown.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
      }
      if (!rec) start();
      rec.resume();
      track.requestFrame();
      try { await run.sleep(1000 / fps); } finally { if (rec.state === 'recording') rec.pause(); }
    },
    async finish() {
      const done = new Promise((r) => { rec.onstop = r; });
      rec.stop();
      if (await bounded(done, LIMITS.finishMs) === TIMEOUT) throw new Error('The video recorder did not finish.');
      track.stop();
      await writes;
      if (failure) throw failure;
      return spool.finish(mime.split(';')[0]);
    },
  };
}

async function verifyDeliveryVisibility(c) {
  if (!c.h.visibility) return;
  if (!c.run.stop) await waitForVisiblePaint(c);
  else if (c.run.stop.kind !== 'finish') throw c.run.stop;
  if (!studioPaintCurrent(c)) {
    if (c.run.stop?.kind === 'finish') throw new Stop('finish-hidden', 'Studio was hidden before the partial video could be verified. No download was requested.');
    throw new Stop('window-hidden');
  }
}

// ---------- SOP ----------
export function sopShotTime(step, next, tab, end) {
  const events = tab.events;
  const at = step.ts;
  const nav = step.kind === 'nav' || step.kind === 'spa';
  const start = upperBound(events, at - 8, 'timestamp');
  let limit = Math.min(next?.ts ?? Infinity, end);
  // the clip end is inclusive: the last action of a recording is often its last event (its own repaint at the end)
  let atEnd = limit === end && (next?.ts ?? Infinity) > end;
  const settleEnd = at + (nav ? 1600 : 350);
  for (let i = start; i < events.length && events[i].timestamp < Math.min(limit, settleEnd); i++) {
    const e = events[i];
    const click = e.type === EV.Incremental && e.data?.source === SRC.MouseInteraction && e.data.type === MI.Click;
    if ((!nav && e.type === EV.Meta && e.timestamp > at) || (click && e.timestamp > at + 8)) {
      limit = e.timestamp;
      atEnd = false;
      break;
    }
  }
  const last = Math.min(limit, settleEnd);
  const inclusive = atEnd && last === limit;
  let mutation = null, first = null;
  for (let i = start; i < events.length && (events[i].timestamp < last || (inclusive && events[i].timestamp === last)); i++) {
    const e = events[i];
    if (e.type === EV.FullSnapshot || (e.type === EV.Incremental && e.data?.source === SRC.Mutation)) {
      if (!nav && first != null && e.timestamp > first + 80) break;
      first ??= e.timestamp;
      mutation = e.timestamp;
      if (nav && e.type === EV.FullSnapshot) break;
    }
  }
  if (limit <= Math.max(at, tab.start)) return null;
  const cap = inclusive && mutation === limit ? limit : limit - 0.01;
  return Math.min(cap, Math.max(tab.start, at + 1, mutation != null ? mutation + 1 : Math.min(last, at + 90)));
}

async function captureSop(c) {
  const { run, job, ui, exportStage, canvas, state, h, diag } = c;
  const m = state.model;
  const range = job.range.from === m.playStart && job.range.to === m.end ? null : job.range;
  const list = sopSteps(m, range);
  const images = new Map();
  const files = [];
  const next = new Map(), following = new Map();
  for (const { s, i } of sopSteps(m).reverse()) {
    next.set(i, following.get(s.tabId));
    following.set(s.tabId, s);
  }
  let lastCaptured = null;
  let stop = null;
  if (job.shots) {
    try {
      for (let k = 0; k < list.length; k++) {
        run.check();
        await waitForVisiblePaint(c);
        const { s, i } = list[k];
        await ensureExportRange(c, s.ts, s.tabId);
        await waitForVisiblePaint(c);
        const T = sopShotTime(s, next.get(i), c.tabById.get(s.tabId), c.T1);
        if (T == null) continue;
        const now = k * 2000;
        // Each screenshot shows the step's own tab: the Director's hysteresis would keep the previous step's tab
        // on screen whenever that tab was still active around T (SOP images showing other tabs).
        exportStage.setPinned(s.tabId);
        exportStage.seek(T);
        for (let n = 0; n < 3; n++) exportStage.frame(T, now + n * 100);
        exportStage.frame(T, now + 400);
        // a page that is only beginning to load has nothing to show: this step has no picture, the others keep theirs
        if (!await stageReady(c, T, now + 400).then(() => true, e => { if (e?.kind !== 'privacy-stage') throw e; return false; })) { run.progress(); continue; }
        if (h.native) hideTurned(exportStage.tiles.get(s.tabId)?.r?.iframe?.contentDocument);
        stepAnimations(ui.comp, 5000); // a still per step: a cut or caption animation is shown finished, never half way (a cut fades the new tile in)
        await blurDrained(c, T);
        do { await captureFrame(c, T); } while (!studioPaintCurrent(c));
        const blob = await run.wait(new Promise((r) => canvas.toBlob(r, 'image/png')), LIMITS.encodeMs);
        if (blob === TIMEOUT || !blob) throw new Stop('stalled', 'a screenshot could not be encoded');
        const name = `images/step-${String(k + 1).padStart(2, '0')}.png`;
        const entry = await run.wait(blobEntry(name, blob), LIMITS.encodeMs);
        if (entry === TIMEOUT) throw new Stop('stalled', 'a screenshot could not be stored');
        files.push(entry);
        lastCaptured = s.ts;
        images.set(i, name);
        run.progress();
        c.preview();
        ui.bar.style.width = (((k + 1) / list.length) * 100).toFixed(1) + '%';
        ui.status.textContent = `Step ${k + 1} of ${list.length}`;
        report(ui, { frac: (k + 1) / list.length, text: ui.status.textContent, steps: list.length, images: files.length });
      }
    } catch (e) { stop = asStop(e); }
  }
  const counts = { steps: list.length, images: files.length };
  if (stop && failedExport(stop, diag).retry) return { ...failedExport(stop, diag), ...counts };
  if (stop && stop.kind === 'cancel') return { status: 'cancelled', reason: 'user', ...counts };
  if (stop && !files.length) {
    if (stop.kind === 'finish' || stop.kind === 'ended') return { status: 'cancelled', reason: stop.kind, message: 'No step was captured yet. Nothing was saved.', ...counts };
    return { status: 'failed', reason: stop.kind, error: 'Stop', message: stop.message, diag, ...counts };
  }
  // A partial SOP lists the steps up to the last screenshot taken.
  const mdRange = stop ? { from: range ? range.from : Math.min(m.start, list[0].s.ts), to: lastCaptured } : range;
  const opts = job.unblurred ? uncovered(h.blurOpts()) : await studioSopOptions(state, h.blurOpts(), globalThis.ABX?.detect);
  const seen = exportModel(state, job.showPrivate);
  const md = buildSopMarkdown(job.unblurred || job.handOnly ? saidModel(seen) : seen, { blur: true, covered: !job.unblurred && !job.handOnly, detect: globalThis.ABX && ABX.detect, opts, range: mdRange, images, capture: job.capture });
  const zip = makeZipBlob([{ name: 'sop.md', data: md }, ...files]);
  await state.rangeSource?.check();
  await verifyDeliveryVisibility(c);
  const delivery = h.save(zip, `${fileBase(state)}-sop${stop ? '-partial' : ''}.zip`);
  const listed = sopSteps(m, mdRange).length;
  const out = { kind: 'sop', ...counts, listed, bytes: zip.size, md, partial: !!stop, delivery, diag };
  if (!stop) return { status: 'done', ...out };
  if (stop.kind === 'finish' || stop.kind === 'ended') return { status: 'done', reason: stop.kind, ...out };
  return { status: 'failed', reason: stop.kind, error: 'Stop', message: stop.message, ...out };
}
