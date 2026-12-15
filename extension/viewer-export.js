// Stepped export: verified DOM paint or restricted tab capture, then local video or SOP output.
import { esc, fmtTime, fmtBytes, hostOf } from './core/format.js';
import { icon } from './ui/icons.js';
import { redactPlain } from './ui/mask.js';
import { capturedPictures, exportPrivacyIssue, pageOnlyVideo } from './core/export-privacy.js';
import { studioPageOptions, studioVideoSettings } from './core/studio-page.js';
import { projectVideoEvents } from './handoff/model.js';
import { pageOnlyModel } from './core/media-timeline.js';
import { plainRange, plainUnavailable } from './core/plain-video.js';
import { sourceTime } from './core/edit-list.js';
import { reloadWindow, validLanding } from './media/page-time.js';
import { sopSteps, buildSopMarkdown } from './core/sop.js';
import { studioSopOptions } from './core/names.js';
import { EV, MI, SRC, stepText, upperBound, urlAt, privateModel } from './core/session.js';
import { REPLAY_WINDOW_MS } from './core/replay-window.js';
import { makeZipBlob, blobEntry } from './core/zip.js';
import { exportSkill } from './viewer-skill.js';
import { voicePicker, prepareNarration } from './viewer-narration.js';
import { pictureFrame } from './core/narration.js';
import { actedTabIds, chapterList, excludeVideoLanes, selectVideoModel, withoutFailedPages, videoActivity } from './core/export-scenes.js';
import { blankMs, failedMs } from './core/lane-health.js';
import { detachVideoOutput, exportJobKey, openAvcSpool, openVideoSpool, MAX_VIDEO_WRITE } from './core/video-spool.js';
import { checkVideoSpoolOwner, videoSpoolOwner, withVideoSpoolOwner } from './core/video-spool-files.js';
import { isReplayOffline } from './stage/replay-policy.js';
import { recordedCanvasPng } from './stage/replay-canvas.js';
import { railTailFromPlan } from './stage/chat-rail.js';
import { hasTaskChat, taskActions, codingOnly, codingRow } from './core/conversation.js';
import { asideFrame } from './core/aside-display.js';
import { sameVerifiedFrame, watchReplayPaint } from './core/verified-frame.js';
import { automaticScreen, hasScreenFrame, withoutScreens } from './core/screen-model.js';
import { modelWindowReceipt } from './core/window-coverage.js';
import { containFit } from './core/screen-blur.js';
import { canRetryVisible, reportAgentVideoResult, videoOmissions } from './core/video-omissions.js';
import { observeStudioPaint } from './core/studio-paint-signal.js';
import { faviconHtml } from './stage/stage.js';
import { cutFromPrefs, cutOf, cutSummary } from './core/export-cut.js';
import { ownCard, scenePlanOf, spanTime, storyAsk, storyTabs, wantsStory, withStory } from './core/walkthrough-plan.js';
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
  screenTries: 3, // a screen lane that has not drawn exactly T is asked again this many times, then the export fails
  scanMs: 10000, // blur scan of one frame; a page that cannot be checked stops the export (fail closed)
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

// "Blur all text on this site" (REVIEW 8.9): exports hide every text node and image of private-site pages and say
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

function fileBase(state) {
  return ((state.model.session && state.model.session.name) || 'offview-recording').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'offview';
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

function plainError(state, model, hidden, fps) {
  if (hidden.length || state.removedLanes?.size) return 'Some tabs are hidden. Review them in Guided before exporting the full recording.';
  const reason = plainUnavailable(model);
  if (reason) return reason;
  const plan = scenePlanOf(model, plainVideo(model, fps));
  if (plan.skippedMs || model.tabs.some(t => !plan.scenes.some(s => s.tabId === t.tabId))) return 'Plain cannot show all captured pages on one clock. Review the tabs in Guided.';
  return '';
}

// The one-click "Export video" (Library card, control panel): the Export dialog's video job as it first opens, in
// landscape, with no dialog. Same lanes (hidden tabs, blank lanes and manual screen video left out), range and privacy.
export function defaultVideoJob(state, h) {
  const source = h.exportSnapshot ? { ...state, ...h.exportSnapshot } : state;
  const m = excludeVideoLanes(source.model, state.removedLanes);
  const recordingId = state.sessionId || m.session?.id;
  const hidden = recordingId ? state.prefs?.['exportHidden:' + recordingId] || [] : [];
  if (plainSelected(state, m)) return plainError(state, m, hidden, state.prefs?.export?.fps) ? null : plainVideo(m, state.prefs?.export?.fps);
  const pages = withoutScreens(m);
  const activity = videoActivity(pages);
  const monitors = m.tabs.filter(automaticScreen);
  const tabIds = actedTabIds(pages, hidden, activity).concat(monitors.map(t => t.tabId));
  if (!tabIds.length && !(codingOnly(m) && state.settings?.chatInVideo !== false)) return null;
  const saved = state.prefs?.export;
  const job = videoJob(m, { ...DEFAULTS, ...saved, cut: cutFromPrefs(saved), range: 'all', titleCard: false }, { selected: new Set(tabIds), activity });
  return {
    ...job, kind: 'video', format: '16x9', separate: false, unblurred: false, showPrivate: false, includeScreens: !!monitors.length, left: hidden,
    blankMs: m.tabs.reduce((ms, t) => ms + (tabIds.includes(t.tabId) ? blankMs(t, job.range) : 0), 0),
    failedMs: m.tabs.reduce((ms, t) => ms + (tabIds.includes(t.tabId) ? failedMs(t, job.range) : 0), 0),
  };
}

// Offview's walkthrough for a video job: the cut an agent's stop --export walkthrough gets for this
// recording, asked from the worker, so Studio's Walkthrough is the same video. null when the job is not a
// walkthrough, or when the worker has none for this recording (it cannot be read for agents, it is longer than one
// cut holds, or the worker did not answer): Studio's own cut is used then.
const STORY_WAIT_MS = 30000;
// -> { story, simple }: simple says why there is no story ('long': the recording is longer than one directed
// walkthrough holds; 'none': it could not be made), for the length line.
export async function walkthroughAnswer(state, job) {
  const id = state.sessionId || state.model?.session?.id;
  if (job.includeScreens || !wantsStory(job) || !id || !globalThis.chrome?.runtime?.sendMessage) return { story: null, simple: null };
  try {
    // (a lane the person removed from this Studio view is not in the export's model: it is left out of the cut too)
    const ask = storyAsk({ ...job, left: [...(job.left || []), ...[...(state.removedLanes || [])].filter(Number.isSafeInteger)] });
    let late;
    const r = await Promise.race([chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'walkthrough', id, ...ask, ...(job.recorded ? { recorded: true } : {}) }), new Promise((resolve) => { late = setTimeout(resolve, STORY_WAIT_MS, null); })]).finally(() => clearTimeout(late));
    return r && r.ok && r.story ? { story: r.story, simple: null } : { story: null, simple: r?.partial ? 'long' : 'none' };
  } catch { return { story: null, simple: 'none' }; }
}
export const walkthroughStory = async (state, job) => (await walkthroughAnswer(state, job)).story;

export function startDefaultVideo(state, h) {
  const job = defaultVideoJob(state, h);
  if (!job) { h.toast('No active, non-hidden page tabs to export. Open Export to choose tabs.', 'triangle-alert'); return false; }
  walkthroughStory(state, job).then((story) => { if (!state.disposed) startExportWindow(state, h, withStory(job, story)); });
  return true;
}

// The Export tab of Studio's inspector (regression slice C): every choice the Export dialog held, in the right-hand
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
  if (state.sel) prefs.range = 'sel'; else if (prefs.range === 'sel') prefs.range = 'all';
  const d = h.pane;
  const narration = voicePicker((control, reveal) => {
    rerender(control);
    if (reveal) d.querySelector('.xd-voice')?.scrollIntoView({ block: 'nearest' });
  }, h.toast);
  // A fold the person opened or closed stays so; null folds by itself when the column is too short.
  const fold = { tabs: null, privacy: null };
  let unblurred = false;
  let showPrivate = false; // never remembered, like "Include unblurred content"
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
    selected = new Set(m.tabs.filter(t => t.kind === 'screen' ? selected?.has(t.tabId) ?? automaticScreen(t)
      : !hidden.has(t.tabId) && !unticked.has(t.tabId) && (active.has(t.tabId) || ticked.has(t.tabId))).map(t => t.tabId));
    if (!nScreen) includeScreens = false;
    stories.clear();
    estimate = lengthEstimator(m);
  };
  syncLanes();
  const hasMonitor = () => prefs.kind === 'video' && m.tabs.some(t => automaticScreen(t) && selected.has(t.tabId));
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
    if (!wantsStory(job)) return null;
    const key = JSON.stringify(storyAsk(job));
    if (!stories.has(key)) {
      const entry = { story: null, simple: null, done: false };
      stories.set(key, entry);
      entry.ready = walkthroughAnswer(state, job).then((a) => { Object.assign(entry, a, { done: true }); if (open && stories.get(key) === entry) rerender(); return a.story; });
    }
    return stories.get(key);
  };
  const guidedJob = (p) => ({ ...videoJob(m, p, ctx(), { includeFailed, director: directorLayout() }), left: leftOut(), kept: [...ticked].filter((id) => selected.has(id) && pageIds.has(id)) });
  // a screen or app lane in the video is Studio's own cut: the walkthrough is of pages
  const storyFor = (p) => ([...selected].some((id) => !pageIds.has(id)) ? null : storyOf(guidedJob(p)));
  const jobOf = (p) => withStory(guidedJob(p), storyFor(p)?.story);
  const lengthOf = (choice) => estimate(jobOf(chooseLength(prefs, choice)));
  const selectionError = () => codingOnly(m) ? state.settings?.chatInVideo === false ? 'Turn on conversation in video to export a chat-only task.' : ''
    : !selected.size ? 'Select at least one tab or screen lane to export a video.' : !directorLayout() && selected.size > MAX_GRID_TABS ? `Grid supports up to ${MAX_GRID_TABS} tabs and screen lanes. Select fewer or use Director.` : '';
  const plainIssue = () => plainError(state, m, leftOut(), prefs.fps);
  const omitted = () => new Set([...state.removedLanes, ...hidden, ...unticked]);
  const handoff = () => {
    const excluded = omitted();
    const pages = m.tabs.filter(t => t.kind !== 'screen' && !excluded.has(t.tabId)).length;
    const chat = m.chat?.length && !m.session.chatHidden && state.settings?.chatInVideo !== false;
    const blocked = !pages && !chat;
    return `<div class="ipx-body handoff">
      <h3>One offline recording</h3>
      <p>Double-click the HTML file to play it in a browser. No extension, upload or internet connection needed.</p>
      <div>${icon('clapperboard', 17)}<section><b>Read-only replay</b><p>${pages ? `${pages} page ${pages === 1 ? 'tab' : 'tabs'} with captions and steps${chat ? ', plus chat and Trace' : ''}` : chat ? 'Chat and Trace, without page tabs' : 'No visible pages or chat'}.${state.sel ? ' Includes the whole recording, not just the selection.' : ''}</p></section></div>
      <div>${icon('shield-check', 17)}<section><b>Blurred text is replaced</b><p>Hidden reasoning stays out.${m.chat?.length && !chat ? ' Conversation text and Trace are excluded.' : ''} Review the file before sending it. Detection can miss details.</p></section></div>
      <div>${icon('image', 17)}<section><b>What stays behind</b><p>Images, canvas and real window or screen video. Pages can look simpler than in Studio.</p></section></div>
      ${blocked ? '<p role="status">No pages or visible conversation to export. Use Video for screen recordings.</p>' : ''}
      </div>
      <div class="ipx-sum"><span class="xd-est num">Full recording · ${fmtTime(m.end - m.start)} · HTML</span>
      <button class="btn btn-primary" data-go ${blocked || writing ? 'disabled' : ''}>${icon('file-down', 16)}${writing ? 'Preparing file…' : 'Export HTML'}</button></div>`;
  };
  const render = () => {
    const simple = prefs.kind === 'video' && plain;
    const p = simple ? plainVideo(m, prefs.fps) : prefs, f = FORMATS[p.format], r = simple ? p.range : rangeOf(p);
    const director = directorLayout(), error = p.kind === 'video' && (simple ? plainIssue() : selectionError());
    const sopModel = includeFailed ? (includeScreens ? m : withoutScreens(m)) : withoutFailedPages(includeScreens ? m : withoutScreens(m));
    const choice = lengthChoice(p, state.sel);
    const lens = simple && !error ? { full: estimate(p) } : p.kind === 'video' && !error ? Object.fromEntries(['walkthrough', 'full', ...(state.sel ? ['sel'] : [])].map((k) => [k, lengthOf(k)])) : {};
    // until the worker has answered, the walkthrough has no length to show: never the length of another cut
    const asked = p.kind === 'video' && !simple && !error ? storyFor(chooseLength(prefs, 'walkthrough')) : null;
    const working = !!asked && !asked.done;
    if (working) lens.walkthrough = null;
    const len = lens[choice] || null;
    const line = len && lengthLine(len, choice, choice === 'walkthrough' ? storyTabs(jobOf(p), [...selected].filter((id) => pageIds.has(id))) : null, choice === 'walkthrough' ? storyFor(p)?.simple : null);
    const lengthButton = (k, label, attrs = '') => `<button data-length="${k}" aria-pressed="${choice === k}"${lens[k] ? ` data-ms="${lens[k].videoMs}"` : ''} ${attrs}>${label}</button>`;
    const mime = videoEncoderLikely() ? 'video/mp4' : pickMime();
    const nSteps = sopSteps(sopModel, p.range === 'sel' ? state.sel : null).length;
    const speaking = p.kind === 'video' && !simple && narration.enabled;
    const blockedVoice = director && p.separate ? 'Choose one MP4 instead of separate clips.' : !nSteps ? 'This recording has no page steps to narrate.' : '';
    const nNotes = m.steps.filter((s) => s.kind === 'note' && s.ts >= r.from && s.ts <= r.to).length;
    const notes = !error && (selectedBlank() || failedTotal() || plainCount());
    const tabsOpen = !!error || fold.tabs !== false;
    const privOpen = fold.privacy !== false;
    const screenOn = includeScreens || hasMonitor();
    const pageNotice = m.session?.imported ? 'Imported recordings use the stricter shared blur rules, including phone numbers and addresses.' :
      `Page video blurs emails${state.settings?.blur?.names !== false ? ', recognized names and companies' : ''}${state.settings?.studioAmounts !== false ? ', and currency amounts' : ''}. Phone numbers, addresses and IDs can be visible.`;
    const loosened = [unblurred && 'Unblurred', showPrivate && 'Private sites shown', screenOn && 'Screen video included'].filter(Boolean);
    const privacy = `<details class="xd-privacy ipx-fold" data-fold="privacy" ${privOpen ? 'open' : ''}>
          <summary><span class="xd-pi">${icon('shield-check', 16)}</span><b>Sensitive details are blurred</b>${loosened.length ? `<span class="ipx-flag">${loosened.join(' · ')}</span>` : ''}<span class="ipx-chev">${icon('chevron-down', 14)}</span></summary>
          <div class="ipx-fold-body"><span>${p.kind === 'video' ? pageNotice : 'Emails, phone numbers, IP addresses, card and account numbers, text you typed and names Offview can recognise are blurred in screenshots and text.'}</span>
          <label class="xd-unblur"><input type="checkbox" id="xdUnblur" ${unblurred ? 'checked' : ''}> Include unblurred content</label>
          <span class="xd-private">${p.kind === 'video' && !m.session?.imported ? 'Sites you added in Settings are fully blurred. The Blur menu controls full blur on suggested sites.' : nPrivate ? `${nPrivate} tab${nPrivate === 1 ? ' is' : 's are'} on private sites (mail, chat, banking): all text and images there are blurred, and their steps say only what kind of action happened.` : 'Text and images on private sites (mail, chat, banking) are blurred completely.'}</span>
          <span>${isReplayOffline(state.settings) ? 'Offline replay blocks requests to the original asset hosts.' : 'Online replay loads assets from the original sites. Those hosts can see the requests and their timing.'}</span>
          <label class="xd-unblur"><input type="checkbox" id="xdPrivate" ${showPrivate ? 'checked' : ''}> Show text on private sites</label>
          ${nScreen ? `<span class="xd-private xd-screen">${icon('monitor', 16)}<span>${!screenOn ? (nScreen === 1 ? 'The screen video is left out. ' : `${nScreen} screen videos are left out. `) : hasMonitor() ? 'Your shared screen is included. ' : ''}Screen video is not blurred automatically: if you include it, it is exported as recorded and only your blur boxes are covered (${nBoxes ? nBoxes + (nBoxes === 1 ? ' box' : ' boxes') : 'none yet'}; press X in the viewer to draw one).</span></span>
          <label class="xd-unblur"><input type="checkbox" id="xdScreen" ${screenOn ? 'checked' : ''}> Include screen video</label>` : ''}</div>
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
      ${p.kind === 'video' ? `
        ${capture ? `<div class="xd-hint xd-coverage" role="status"><b>${capture.message}</b> ${capture.coverage === 'recorded'
          ? 'For window video only, choose Guided, select a gap-free range on the timeline and use Selection at 1× in Director. Keep only the window lanes checked.'
          : capture.action}</div>` : ''}
        <div class="ipx-presentation"><span class="xd-l">Presentation</span>
          <div class="seg seg-sm ipx-wide" role="group" aria-label="Presentation">
            <button data-presentation="plain" aria-pressed="${plain}">Plain</button>
            <button data-presentation="guided" aria-pressed="${!plain}">Guided</button>
          </div>
        </div>
        ${simple ? `<section class="xd-plain" role="status">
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
              const site = screen ? (t.screen.surface === 'monitor' ? 'Screen' : capture && t.screen.source === 'session-share' ? 'Browser window' : 'App window') : esc(redactPlain(t.name || hostOf(t.firstUrl || t.url) || 'Unknown site', h.blurOpts()));
              // the page's own title, as Studio shows it (blurred where it would be), never on a private site
              const title = screen || [t.url, t.firstUrl].some((u) => isPrivateUrl(source, u)) ? '' : String(t.title || '').trim();
              const named = title && title !== t.name ? `<span class="xd-tab-title">${esc(redactPlain(title, h.blurOpts()))}</span>` : '';
              const hiddenTab = hidden.has(t.tabId);
              return `<div class="xd-tab" data-lane-kind="${screen ? 'screen' : 'page'}">
                <label class="xd-tab-main"><input type="checkbox" id="xdTab${i}" data-scene-tab="${i}" ${selected.has(t.tabId) ? 'checked' : ''} ${hiddenTab || (screen && !includeScreens && !automaticScreen(t)) ? 'disabled' : ''}>
                  ${faviconHtml(t)}<span class="xd-tab-name"><b>${site}</b>${named}<small>${screen ? `Lane ${i + 1}` : ''}${t.errorOnly ? ' · Failed to load' : t.emptyReplay ? ' · Blank' : !screen && !active.has(t.tabId) ? ' · No activity' : failedOf(t) ? ` · Failed to load ${fmtTime(failedOf(t))}` : blankOf(t) ? ` · Blank ${fmtTime(blankOf(t))}` : ''}</small></span></label>
                ${screen ? '' : `<label class="xd-tab-hide"><input type="checkbox" id="xdHide${i}" data-hide-tab="${i}" aria-label="Hide ${site}, tab ${i + 1}, from this recording’s video exports" ${hiddenTab ? 'checked' : ''}> Hidden</label>`}
              </div>`;
            }).join('')}
            ${(m.uncaptured || []).filter((u) => u.reason).map((u) => `<div class="xd-tab" data-lane-kind="uncaptured">
                <label class="xd-tab-main"><input type="checkbox" disabled aria-label="${esc(redactPlain(u.host || 'Unknown site', h.blurOpts()))}: not captured, nothing to include">
                  <span>${esc(redactPlain(u.host || 'Unknown site', h.blurOpts()))} <small>· Not captured · ${esc(u.label)}</small></span></label>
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
        <span class="xd-est num">${p.kind === 'video' ? `${len ? `${speaking ? 'At least' : 'Export will be'} <b class="mono">${fmtTime(len.videoMs)}</b> · ` : ''}${director && p.separate ? 'ZIP · ' : ''}${mime.includes('mp4') ? 'MP4' : 'WebM'} · <span class="mono">${f.sub}</span>` : `${nSteps} step${nSteps === 1 ? '' : 's'}${p.shots ? ' · PNG screenshots' : ''}`}</span>
        <div class="ipx-sum-actions">
        ${p.kind === 'sop' ? `<button class="btn" data-copy>${icon('copy', 16)}Copy text</button>` : ''}
        <button class="btn btn-primary" data-go ${error || (speaking && (blockedVoice || !narration.voice)) ? 'disabled' : ''}>${icon(p.kind === 'video' ? 'film' : 'file-down', 16)}${p.kind === 'video' ? director && p.separate ? 'Export clips' : 'Export video' : 'Export SOP'}</button>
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
        await exportSkill(sopSource, { opts: h.blurOpts(), range: prefs.range === 'sel' ? state.sel : null,
          isPrivate: url => isPrivateUrl(sopSource, url), download, toast: h.toast });
      } catch (e) { h.toast(e.message, 'triangle-alert'); }
      finally { writingSkill = false; rerender(); }
    };
    d.querySelectorAll('[data-fold] > summary').forEach((s) => { s.onclick = () => { fold[s.parentElement.dataset.fold] = !s.parentElement.open; }; });
    d.querySelectorAll('[data-fps]').forEach(b => { b.onclick = () => { prefs.fps = Number(b.dataset.fps); rerender(b); }; });
    d.querySelectorAll('[data-kind]').forEach((b) => { b.onclick = () => { prefs.kind = b.dataset.kind; rerender(b); }; });
    d.querySelectorAll('[data-presentation]').forEach(b => { b.onclick = () => {
      plain = b.dataset.presentation === 'plain';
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
    const ub = d.querySelector('#xdUnblur'); if (ub) ub.onchange = () => { unblurred = ub.checked; };
    const pv = d.querySelector('#xdPrivate'); if (pv) pv.onchange = () => { showPrivate = pv.checked; };
    const sc = d.querySelector('#xdScreen');
    if (sc) sc.onchange = () => {
      includeScreens = sc.checked;
      for (const t of m.tabs) if (t.kind === 'screen') {
        if (includeScreens) selected.add(t.tabId); else selected.delete(t.tabId);
      }
      rerender(sc);
    };
    const fl = d.querySelector('#xdFailed');
    if (fl) fl.onchange = () => { includeFailed = fl.checked; rerender(fl); };
    const cp = d.querySelector('[data-copy]');
    if (cp) cp.onclick = async () => {
      const blur = !unblurred;
      const model = exportModel(includeFailed ? sopSource : { ...sopSource, model: withoutFailedPages(sopSource.model) }, showPrivate, includeScreens);
      const range = prefs.range === 'sel' ? state.sel : null;
      let opts = h.blurOpts();
      const issue = blur && exportPrivacyIssue(model.session, opts);
      if (issue) { h.toast(issue.message, 'triangle-alert'); return; }
      try { if (blur) opts = await studioSopOptions(sopSource, opts, globalThis.ABX?.detect); }
      catch (e) { h.toast(e.message, 'triangle-alert'); return; }
      const md = buildSopMarkdown(model, { blur, detect: globalThis.ABX?.detect, opts, range, capture });
      try { await navigator.clipboard.writeText(md); h.toast('SOP copied', 'copy'); } catch (e) { h.toast('Clipboard is blocked here', 'triangle-alert'); }
    };
    d.querySelector('[data-go]').onclick = async () => {
      if (writing) return;
      if (prefs.kind === 'handoff') {
        writing = state.preparingExport = true;
        rerender();
        try {
          const html = await buildHandoff({ db: state.db, id: state.sessionId, model: m, settings: state.settings,
            opts: h.blurOpts(), exclude: omitted(), omittedScreens: nScreen > 0 });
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
      if (prefs.kind === 'video' && plain) {
        if (plainIssue()) return rerender();
        const job = plainVideo(m, prefs.fps);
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
      if (pending && !pending.done) await pending.ready;
      if (state.disposed) return;
      startExportWindow(state, h, {
        ...(prefs.kind === 'video' ? jobOf(prefs) : prefs), unblurred, showPrivate, includeScreens: includeScreens || hasMonitor(), includeFailed, failedMs: failed, range: rangeOf(prefs),
        ...(prefs.kind === 'video' ? { separate: director && prefs.separate, blankMs: blank } : { capture }),
        ...(voice ? { voice } : {}),
      });
    };
  };
  let open = true;
  const resize = new ResizeObserver(() => fit());
  resize.observe(d);
  d.setAttribute('data-open', '');
  render();
  return {
    get kind() { return prefs.kind; },
    get plain() { return prefs.kind === 'video' && plain; },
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
      if (range === 'sel' && state.sel) { prefs.range = 'sel'; plain = false; }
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
  const model = pageOnly ? pageOnlyModel(source) : excludeVideoLanes(source, new Set(source.tabs.filter(t => t.kind === 'screen' && !automaticScreen(t)).map(t => t.tabId)));
  const pages = withoutScreens(model);
  const activity = videoActivity(pages);
  const monitors = model.tabs.filter(automaticScreen);
  const tabIds = actedTabIds(pages, state.prefs?.['exportHidden:' + state.sessionId] || [], activity).concat(monitors.map(t => t.tabId));
  if (!tabIds.length && !(codingOnly(model) && state.settings?.chatInVideo !== false)) return { status: 'failed', reason: 'no-tabs', message: 'No active, non-hidden page tabs are available to export.' };
  const cut = plain ? 'full' : cutOf(choices.cut);
  const recorded = !plain && choices.cut == null && (model.session.startedBy?.agent === 'aside' || model.chat?.some(codingRow));
  const job = plain ? plainVideo(model) : videoJob(model, { ...DEFAULTS, cut, includeScreens: !!monitors.length, unblurred: false, showPrivate: false, camera: recorded ? choices.zoom === true : choices.zoom !== false,
    separate: false, titleCard: false, left: state.prefs?.['exportHidden:' + state.sessionId] || [] }, { selected: new Set(tabIds), activity });
  if (pageOnly) job.pageOnly = true;
  if (recorded) Object.assign(job, { recorded, captions: false, range: { from: model.start, to: model.end } });
  Object.assign(job, withStory(job, await walkthroughStory(state, job)));
  // What this cut keeps of the recording, said in the result next to the file: never a shorter video without the reason.
  // The summary of the plan the renderer that painted the video ran: Studio's renderers keep the moments of notes,
  // the protected text renderer plans without notes. videoMs is the file's own length (its frames).
  const summaryOf = (notes) => cutSummary(scenePlanOf(model, { ...job, layout: 'director', notes }), job.range, { cut, fps: job.fps, speed: job.speed });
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
    result = { ...await unattendedVideo(state, h, textJob, pages, signal), surface: 'text' };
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
    const result = await renderProtectedAgentVideo({ model, job, settings, blur: structuredClone(h.blurOpts()),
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
    if (x.status === 'cancelled' && (x.reason === 'window' || host.windowClosed)) {
      const resume = last.checkpoint ? ' Export again with the same settings to resume.' : '';
      x = { ...x, reason: 'window', message: 'Export window closed. No download was requested.' + resume };
    }
    result = x;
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
    else dlog('export.done', { ...common, mime: x.mime || '', diag: x.diag || null });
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
    if (!agent && (launchFailure || (inline && x.retry))) {
      const dismiss = () => {
        bar.root.remove();
        bar.cancel.onclick = bar.retry.onclick = null;
        launchRetries.delete(state);
      };
      launchRetries.set(state, dismiss);
      bar.root.querySelector('.xbar-head b').textContent = job.kind === 'video' ? 'Video export failed' : 'SOP export failed';
      bar.root.querySelector('.xbar-where').remove();
      bar.bar.parentElement.remove();
      bar.status.textContent = x.message;
      bar.show.remove();
      bar.cancel.textContent = 'Dismiss';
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
    if (result || !personBackground || host.background || reason !== 'window-hidden') return false;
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
  const studioPages = !agent && h.pane && job.kind === 'video' ? studioVideoSettings(settings, snapshot.session, state.privateView) : undefined;
  if (studioPages) settings.privateSites = studioPages.privateSites;
  if (agent || job.presentation === 'plain') Object.assign(settings, { replayOffline: true, privateSuggested: true });
  const host = {
    id, attempt: 1, inline: false, background: false, noRefocus: !!agent?.noRefocus, recoversHidden: personBackground, nativeAvailable: compact, job: { ...structuredClone(job), studioPages }, model: snapshot, indexed: !!state.replay, limits: { ...LIMITS },
    knownNames: new Set(job.pageOnly ? blurOptions.knownNames : state.knownNames),
    selfTerms: new Set(job.pageOnly ? blurOptions.self : h.exportSnapshot?.selfTerms || state.selfTerms),
    recordingRevision: state.replay && state.db && state.sessionId === m.session?.id ? m.session.sourceRevision : undefined,
    recordingId: state.db && state.sessionId === m.session?.id ? state.sessionId : null,
    settings, blurOpts: () => blurOptions, diag: dlog, abort: null,
    toast: (text, ic) => h.toast(text, ic),
    save(blob, name) {
      if (state.disposed || window.closed || state.exportHost !== host || result || agent?.signal?.aborted) return false;
      download(blob, name);
      return true;
    },
    progress(p) {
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
  if (extension && !compact && job.presentation === 'plain') { openBackground(); return host; }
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
    return host;
  }
  launchAttempt('window-open');
  try { win = window.open(url.href, 'abx-export-' + id, `popup,width=${size.w},height=${size.h},left=${size.left},top=${size.top}`); } catch (e) { /* handled below */ }
  if (!win) { refused(); return host; }
  focus();
  poll = setInterval(() => { if (win.closed) finish({ status: 'cancelled', reason: 'window' }); }, 250);
  return host;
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
    <div class="xbar-foot"><span class="xbar-status num">Opening the export window…</span><span class="grow"></span><button class="btn btn-sm btn-ghost" data-show>Show window</button><button class="btn btn-sm" data-cancel>Cancel</button><button class="btn btn-sm btn-primary" data-retry hidden style="display:none">Retry</button></div>`;
  document.body.appendChild(root);
  return { root, bar: root.querySelector('.progress > i'), status: root.querySelector('.xbar-status'), cancel: root.querySelector('[data-cancel]'), show: root.querySelector('[data-show]'), retry: root.querySelector('[data-retry]') };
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
    s = await run.wait(streamP, Math.max(0, LIMITS.permissionMs - LIMITS.promptMs));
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
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); run.abort('cancel'); } };
  addEventListener('keydown', onKey, true);
  const watchdog = setInterval(() => {
    if (run.waitingForVisibility) return;
    if (performance.now() - run.progressAt > LIMITS.watchdogMs) run.abort('stalled', `no progress for ${Math.round(LIMITS.watchdogMs / 1000)} s`);
  }, 250);
  state.exporting = true;
  h.setPlaying(false);
  // Manual screen video still requires per-export consent.
  const fullModel = state.model;
  if (!job.includeScreens) state.model = withoutScreens(fullModel);
  let result;
  const diag = { window: h.background ? 'background' : h.inline ? 'studio-tab' : 'popup', restrict: 'none', sync: 'marker', late: 0, notReady: 0, mismatched: 0 };
  // The composition is read from the DOM: painted by the browser (native), or serialised and decoded (background).
  const dom = h.native || h.background;
  let snapper = null, decoder = null;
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
    const issue = (!job.unblurred || job.voice) && exportPrivacyIssue(state.model.session, h.blurOpts());
    if (issue) throw new Stop(issue.kind, issue.message);
    if (track && h.afterStream) { await run.wait(h.afterStream(run), 6500); run.progress(); }
    track?.addEventListener('ended', () => run.abort('ended', 'capture was stopped'));
    if (track?.readyState === 'ended') run.abort('ended', 'capture was stopped');
    if (!h.background) await run.sleep(50);
    // The viewer's own replayers sit idle behind the export; free them (they come back when it ends).
    if (state.stage && state.stage.releaseReplayers) state.stage.releaseReplayers();
    ui.status.textContent = 'Preparing…';
    report(ui, { text: 'Preparing…' });
    const fmt = job.kind === 'sop' ? SOP_FMT : FORMATS[job.format];
    const plain = job.presentation === 'plain';
    const height = plain ? fmt.H + MARK : fmt.H;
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
      const { createSnapshotter, inlineFontFaces, xmlText, FONTS } = await run.wait(import('./core/dom-snapshot.js'));
      const fontCss = await run.wait(inlineFontFaces(document), LIMITS.setupMs);
      if (fontCss === TIMEOUT) throw new Stop('unsupported', 'The export fonts could not be read.');
      snapper = createSnapshotter({ host: document });
      decoder = createPictureDecoder(run, { [FONTS]: xmlText(fontCss) });
    } else {
      comp = layoutComp(ui, fmt, vertical);
      relayout = () => { comp = layoutComp(ui, fmt, vertical); if (exportStage) exportStage.layoutDirty = true; };
      addEventListener('resize', relayout);
    }
    const mode = job.kind === 'video' && job.format === '16x9' ? job.layout || 'director' : 'director';
    const model = exportModel(state, job.showPrivate);
    const stageModel = job.kind === 'video' ? selectVideoModel(model, job.tabIds) : model;
    const scenePlan = job.kind === 'video' ? scenePlanOf(state.model, { ...job, layout: mode }) : null;
    if (plain && (scenePlan.skippedMs || stageModel.tabs.some(t => !scenePlan.scenes.some(s => s.tabId === t.tabId)))) {
      throw new Stop('plain-unavailable', 'Plain cannot show every recorded tab. Review the recording in Guided.');
    }
    if (h.background) promptTimers(window);
    exportStage = new h.Stage(comp.inner, stageModel, {
      layout: 'export', format: job.kind === 'sop' ? '16x9' : job.format, captions: job.kind === 'video' && job.captions,
      camera: job.kind === 'video' && job.camera, trail: job.kind === 'video' && job.trail, speed: job.kind === 'video' ? job.speed : 1,
      mode, unit: fmt.unit, showStrip: false, reduced: false, plain,
      taskActions: hasTaskChat(stageModel.chat) ? taskActions(stageModel) : null,
      monitorTabs: stageModel.tabs.filter(automaticScreen),
      lastFrame: job.range?.to - scenePlan?.dt, endTime: job.range?.to,
      settings: state.settings, story: !!scenePlan?.story, ...(job.kind === 'video' ? { chatTail: railTailFromPlan(scenePlan, job.skip ? null : stageModel) } : { chat: false }),
      // stepped clock; only the replayers on screen are kept
      step: true, keep: mode === 'grid' ? 10 : 2, cardAfterMs: 0,
      textHtml: job.unblurred ? (t) => esc(t) : (t) => (state.blurMod && state.blurMod.blurHtml ? state.blurMod.blurHtml(t, h.blurOpts()) : esc(t)),
      replayCanvas: !job.pageOnly && !!state.model.session?.settings?.recordCanvas,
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
    if (plain) {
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
      if (plain) marker.style.top = fmt.H + 'px';
      for (let i = 0; i < 16; i++) marker.append(document.createElement('i'));
    }
    // A serialised picture carries its mark in the image markup instead (see drawSerialised).
    if (!h.background) ui.comp.appendChild(marker);
    Object.assign(diag, { source: video.kind, capture: null, track: ts.width ? `${ts.width}x${ts.height}` : null, viewport: `${innerWidth}x${innerHeight}`, dpr: devicePixelRatio, scale: dom ? 1 : Math.round(comp.k * devicePixelRatio * 1000) / 1000 });
    const stageBg = getComputedStyle(ui.box).backgroundColor;
    const draw = async () => {
      if (h.background) return drawSerialised(c, { snapper, decoder }, g, stageBg);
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
      scenePlan, tabById: new Map(state.model.tabs.map((t) => [t.tabId, t])),
      mark: 0, draw,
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
        const d = g.getImageData(0, plain ? fmt.H : 0, MARK, MARK).data;
        let bits = 0;
        for (let i = 0; i < 16; i++) {
          const x = (i % 4) * MARK_CELL + MARK_CELL / 2;
          const y = (i >> 2) * MARK_CELL + MARK_CELL / 2;
          const at = (y * MARK + x) * 4;
          if (d[at] + d[at + 1] + d[at + 2] > 384) bits |= 1 << i;
        }
        return bits;
      },
      coverMark: () => {
        if (output) return output.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
        g.fillStyle = ui.title.hidden && exportStage.layer.classList.contains('show-task') ? '#161616' : stageBg;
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
    snapper?.close();
    decoder?.close();
    ui.root.remove();
    state.exporting = false;
    state.exportT = null;
    state.model = fullModel;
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
        opts: job.studioPages ? studioPageOptions(h.blurOpts(), state.settings) : h.blurOpts(),
        knownNames: state.knownNames, selfTerms: state.selfTerms, blurNodes: nodes, guard: on, sliceMs: 12,
        fullCss: state.blurMod.FULL_BARS_CSS, full: privateOn(state, job) && isPrivateUrl(state, urlAt(orig, state.exportT != null ? state.exportT : orig.start), job.studioPages),
      });
      b.setEnabled(on);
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
    } catch (e) { /* a screen lane has no replay window */ }
    return r;
  };
}

const serialisedPrivacy = (b, full) => ({
  full: full || b.full, ranges: node => b.ranges(node), check: text => b.check(text),
  verify: (node, data) => b.check(data).map(m => [m.start, m.end]), masked: el => el.hasAttribute('data-abx-blur'),
});
const chromePrivacy = { masked: el => el.classList.contains('abx-redact') };

// What a serialised page depends on besides its scroll position: the nodes (any mutation), every replayed event
// that is not a pointer move or a page scroll (style rules, shadow trees, inputs, nested scrollers), the scanner's
// marks, and the frame size. While this is unchanged the page's markup is reused.
function pageKey(c, tile, b, T) {
  const frame = tile.r.iframe, doc = frame.contentDocument;
  if (doc.fonts?.status === 'loading') return null;
  let w = c.pageWatch.get(doc);
  if (!w) {
    w = { revision: 0, at: 0, quiet: 0, root: null };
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
  if (end < w.at) { w.at = 0; w.quiet = 0; w.revision++; }
  for (; w.at < end; w.at++) {
    const e = events[w.at], d = e.data;
    if (e.type === 3 && d && (d.source === 1 || d.source === 2 || d.source === 6 || (d.source === 3 && d.id === w.root))) w.quiet++;
  }
  let before = end;
  while (before > 0 && events[before - 1].timestamp === T) before--;
  const parts = [w.revision, end - w.quiet, end - before, b?.revision, b?.full, b?.enabled, b?.terms, frame.clientWidth, frame.clientHeight];
  return parts.join(':');
}

async function drawSerialised(c, { snapper, decoder }, g, background) {
  const { run, fmt, ui, exportStage, state, diag } = c;
  const T = state.exportT;
  const frame = (el) => {
    for (const t of exportStage.tiles.values()) {
      if (!t.r || t.r.isScreen || t.r.iframe !== el) continue;
      const doc = el.contentDocument;
      if (!doc?.body) return null;
      // A transition started by a replayed change never advances without frames: show where it ends.
      try { for (const a of doc.getAnimations()) if (a.transitionProperty) a.finish(); } catch (e) { /* */ }
      const { scan, full } = tilePrivacy(c, t, T);
      const b = c.blurs.get(t.tab.tabId);
      if (!scan && !full) return { privacy: null, key: pageKey(c, t, null, T) };
      if (!b || b.doc !== doc) return null;
      return { privacy: serialisedPrivacy(b, full), key: pageKey(c, t, b, T) };
    }
    return null;
  };
  const t0 = performance.now();
  let shot;
  const canvas = exportStage.o.replayCanvas ? recordedCanvasPng : undefined;
  const height = g.canvas.height;
  try { shot = snapper.render(ui.comp, { width: fmt.W, height, privacy: chromePrivacy, frame, canvas }); }
  catch (e) { throw new Stop('source-snapshot', 'A page could not be serialised for background rendering.'); }
  const t1 = performance.now();
  const s = diag.snapshot ||= { frames: 0, same: 0, reused: 0, decoders: 0, serialiseMs: 0, decodeMs: 0, bytes: 0, maxBytes: 0, elements: 0, masked: 0, late: 0, joined: 0, holes: 0 };
  s.frames++; s.reused += shot.stats.reused; s.serialiseMs += t1 - t0;
  s.bytes += shot.stats.bytes; s.maxBytes = Math.max(s.maxBytes, shot.stats.bytes); s.elements += shot.stats.elements;
  s.masked += shot.stats.masked; s.late += shot.stats.late; s.joined += shot.stats.joined; s.holes += shot.stats.holes;
  // The markup is the whole picture: it loads nothing and decodes the same way every time. When it equals the
  // markup of the verified picture still on the canvas, that picture is this frame.
  const pieces = shot.pieces, drawn = c.drawnPieces;
  if (drawn && drawn.length === pieces.length && pieces.every((p, i) => p === drawn[i])) { s.same++; return 'same'; }
  const last = pieces.at(-1);
  if (typeof last !== 'string' || !last.endsWith('</svg>')) throw new Stop('source-snapshot', 'A page could not be serialised for background rendering.');
  // This frame's mark, drawn over the corner of the picture: reading it back from the canvas shows that the pixels
  // there are the decoded markup of this frame.
  let cells = `<rect width="${MARK}" height="${MARK}" fill="#000"/>`;
  for (let i = 0; i < 16; i++) {
    if (c.stamp & (1 << i)) cells += `<rect x="${(i % 4) * MARK_CELL}" y="${(i >> 2) * MARK_CELL}" width="${MARK_CELL}" height="${MARK_CELL}" fill="#fff"/>`;
  }
  let bitmap;
  if (height > fmt.H) cells = `<g transform="translate(0 ${fmt.H})">${cells}</g>`;
  try { bitmap = await decoder.decode([...pieces.slice(0, -1), last.slice(0, -6) + cells + '</svg>'], shot.units, fmt.W, height); }
  catch (e) {
    if (e instanceof Stop) throw e;
    throw new Stop('source-snapshot', 'A serialised page could not be decoded for background rendering.');
  }
  c.drawnPieces = null; // the canvas no longer holds a verified picture until this one's mark is read back
  g.fillStyle = background;
  g.fillRect(0, 0, fmt.W, height);
  g.drawImage(bitmap, 0, 0, fmt.W, height);
  bitmap.close();
  c.pendingPieces = pieces;
  s.decodeMs += performance.now() - t1;
  s.decoders = decoder.opened;
  diag.capture = `${fmt.W}x${fmt.H}`;
  return true;
}

// Pictures are decoded in a sandboxed frame (decoder.html), which the browser runs in a process of its own. Chromium
// keeps each decoded SVG image, several megabytes with its fonts and layout, until a full garbage collection that
// a page cannot ask for. Replacing the frame every few dozen pictures ends its process and returns that memory.
const DECODER = { pictures: 16, chars: 64e6 };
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
    async decode(pieces, units, width, height) {
      if (frame && (pictures >= DECODER.pictures || chars >= DECODER.chars)) close();
      if (!frame) { ready = open(); decoder.opened++; }
      if (await run.wait(ready, LIMITS.setupMs) === TIMEOUT) {
        close();
        throw new Stop('unsupported', 'The picture decoder could not start.');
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
      const answer = await run.wait(reply, LIMITS.scanMs);
      if (answer === TIMEOUT || !answer.bitmap) { close(); throw new Error('decode'); }
      return answer.bitmap;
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

// A screen tile must confirm it drew exactly T, with masks or as a slate. Retry a stalled player before failing.
async function stageReady(c, T, now) {
  const { run, exportStage, state, diag } = c;
  state.exportT = T;
  let end = performance.now() + LIMITS.readyMs, tries = 0;
  for (;;) {
    end += await waitForVisiblePaint(c);
    let ok = true;
    const stuck = [];
    for (const t of exportStage.tiles.values()) {
      if (!t.visible || t.tier === 'card') { if (t.visible && (t.role === 'main' || t.role === 'grid')) ok = false; continue; }
      if (t.r && t.r.isScreen) { if (!t.r.settled() || t.r.drawnFor !== T) { ok = false; stuck.push(t); } continue; }
      const doc = t.r && t.r.iframe && t.r.iframe.contentDocument;
      if (!doc || !doc.body) ok = false;
    }
    if (ok) return true;
    if (performance.now() > end) {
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
    end += await waitForVisiblePaint(c);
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

async function blurDrained(c, T, deadline = Infinity) {
  let start = performance.now();
  for (;;) {
    const paused = await waitForVisiblePaint(c);
    start += paused; deadline += paused;
    // The scanner works in timer slices, which a hidden document rarely gets: its queue is drained here instead.
    if (c.h.background) for (const b of c.blurs.values()) { try { b.flush(40); } catch (e) { /* reported below */ } }
    const status = privacyStatus(c, T);
    if (!status) return;
    const now = performance.now();
    if (now > deadline || now - start > (status === 'privacy-scanner' ? LIMITS.readyMs : LIMITS.scanMs)) throw privacyFailure(status);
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
  const { signal } = c.run;
  c.run.check();
  c.run.waitingForVisibility = true;
  await new Promise((resolve, reject) => {
    const done = () => {
      document.removeEventListener('visibilitychange', visible);
      signal.removeEventListener('abort', stop);
    };
    const stop = () => { done(); reject(signal.reason); };
    const visible = () => { if (!document.hidden) { done(); resolve(); } };
    document.addEventListener('visibilitychange', visible);
    signal.addEventListener('abort', stop, { once: true });
  });
  c.verifiedFrame = null;
  c.run.waitingForVisibility = false;
  c.run.progress();
  return performance.now() - start;
}

async function captureFrame(c, T) {
  const { video, diag } = c;
  let deadline = performance.now() + LIMITS.scanMs;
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
        diag.late++;
        throw new Stop('source-marker', 'Could not verify the captured image came from this Offview export tab.');
      }
      diag.recv = (diag.recv || 0) + 1;
      const drawn = await c.draw();
      if (!studioPaintCurrent(c)) break;
      // 'same': the markup equals the picture already verified on the canvas, so nothing was decoded or drawn.
      const same = drawn === 'same';
      if (!same && (!drawn || c.readMark() !== mark)) {
        if (!c.h.background) continue;
        c.drawnPieces = null;
        throw new Stop('source-marker', 'Could not verify the rendered image came from this export.');
      }
      const privacy = privacyStatus(c, T, stamps);
      if (privacy) {
        if (performance.now() > deadline) throw privacyFailure(privacy);
        diag.privacyRetries = (diag.privacyRetries || 0) + 1;
        await blurDrained(c, T, deadline);
        break;
      }
      if (!same) {
        c.coverMark();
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
  if (!c.h.native || c.job.layout !== 'director' || !isReplayOffline(c.state.settings) || c.sceneFrame.discontinuity) return null;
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
  const ids = tabId != null ? [tabId] : (c.job.tabIds || c.state.model.tabs.map(t => t.tabId));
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
  c.exportStage.setModel(exportModel({ ...c.state, model: loaded.model }, c.job.showPrivate), { resetReplayers: true });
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
        <div class="xp-meta"><span class="xp-status num">Preparing…</span><span class="grow"></span><span class="xp-keep">${inline ? 'Keep this Studio tab visible to continue.' : 'You can keep working or close Studio. Leave this export window open.'}</span></div>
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
  const separate = job.separate && scenes[0]?.tabId != null;
  const formatSite = site => job.unblurred ? site : redactPlain(site, c.h.blurOpts());
  const clips = [], chapters = [];
  const outputs = [];
  let clipBytes = 0;
  let sink = null;
  const dtOut = 1000 / fps;
  let i = 0, clipFrame = 0, sceneIndex = 0, stop = null;
  let resumed = 0;
  let previousPage = null, loading = null;
  const unavailablePage = (stage, T) => {
    const atMs = Math.max(0, Math.round(T - state.model.start));
    diag.plainFailure = { stage, atMs };
    throw new Stop('plain-unavailable', `A recorded page is unavailable at ${atMs} ms (${stage}). No plain video was saved.`);
  };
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
  const render = async (T, card, discontinuity) => {
    run.check();
    await waitForVisiblePaint(c);
    const laneId = scenes[sceneIndex].tabId;
    const tabId = unavailable.has(laneId) ? fallback(T)?.tabId ?? laneId : laneId;
    if (tabId != null && exportStage.pinned !== tabId) exportStage.setPinned(tabId);
    await ensureExportRange(c, T, tabId);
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
    const tile = exportStage.tiles.get(tabId);
    if (job.presentation === 'plain') {
      if (!tile?.r || tile.r.isScreen || tile.el.classList.contains('is-card')) unavailablePage('replay', T);
      if (tile.veilKey === 'missing') {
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
    const monitor = !card && automaticScreen(tile?.tab) && tile.r?.isScreen;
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
        const ctx = c.canvas.getContext('2d');
        ctx.fillStyle = '#1F1D1A';
        ctx.fillRect(0, 0, fmt.W, fmt.H);
        ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h);
        c.verifiedFrame = c.drawnPieces = null;
        repeat = false;
        continue;
      }
      const identity = frameIdentity(c, T);
      repeat = sameVerifiedFrame(identity, c.verifiedFrame) && c.verifiedEpoch === c.paintEpoch;
      if (!repeat) {
        await captureFrame(c, T);
        c.verifiedFrame = sameVerifiedFrame(identity, frameIdentity(c, T)) ? identity : null;
        c.verifiedEpoch = c.paintEpoch;
        repeat = !!c.repeated;
      }
    } while (!studioPaintCurrent(c));
    if (repeat) diag.reused = (diag.reused || 0) + 1;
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
    const checkpoint = await sink.add(separate ? clipFrame : i, repeat);
    if (job.presentation === 'plain') previousPage = { tabId, t: T, url: tile.site?.url };
    if (checkpoint) diag.checkpointFrame = checkpoint;
    lap('encode');
    i++;
    clipFrame++;
    run.progress();
    if (checkpoint || !(i % 15)) {
      c.preview();
      const frac = i / total;
      ui.bar.style.width = (frac * 100).toFixed(1) + '%';
      ui.status.textContent = `${fmtTime(i * dtOut)} / ${fmtTime(total * dtOut)} · frame ${i} of ${total}`;
      report(ui, { frac, text: ui.status.textContent, frames: i, ...(checkpoint && { checkpoint }) });
    }
  };
  // Background renderer: a frame that cannot be serialised or checked is never shown. The rest of its scene becomes
  // a labelled card, and an export that is mostly cards is not saved.
  const omittedScenes = [];
  let omittedFrames = 0, omission = null, sceneEnd = 0;
  const outMs = frame => Math.round(frame * 1000 / fps);
  const tabOrdinals = new Map((job.tabIds || state.model.tabs.map(t => t.tabId)).map((id, index) => [id, index + 1]));
  const omit = async (cause) => {
    if (!omission) {
      const left = Math.max(1, sceneEnd - i);
      if (omittedScenes.length >= 65536) throw new Stop('privacy-stage', 'Too many scenes could not be rendered safely.');
      const fromMs = outMs(i), toMs = outMs(i + left);
      const tab = tabOrdinals.get(scenes[sceneIndex].tabId) || 1;
      omittedScenes.push({ tab, fromMs, toMs, durationMs: toMs - fromMs });
      omission = { end: i + left, first: true };
      diag.omitted = { ...(diag.omitted || {}), [cause]: (diag.omitted?.[cause] || 0) + 1 };
      drawOmissionCard(c.canvas.getContext('2d', { alpha: false }), fmt, { tab, fromMs, toMs });
      c.verifiedFrame = c.drawnPieces = null;
    }
    if ((omittedFrames + 1) * 2 > total) throw new Stop('omitted-majority', 'More than half of the output timeline could not be rendered safely. No file was saved.');
    omittedFrames++;
    if (sink.ready) await sink.ready();
    const checkpoint = await sink.add(separate ? clipFrame : i, !omission.first);
    omission.first = false;
    i++; clipFrame++;
    run.progress();
    if (checkpoint || !(i % 15)) {
      const frac = i / total;
      ui.bar.style.width = (frac * 100).toFixed(1) + '%';
      ui.status.textContent = `${fmtTime(i * dtOut)} / ${fmtTime(total * dtOut)} · frame ${i} of ${total}`;
      report(ui, { frac, text: ui.status.textContent, frames: i });
    }
    if (i >= omission.end) omission = null;
  };
  const renderFrame = !c.h.background || job.presentation === 'plain' ? render : async (T, card, discontinuity) => {
    if (omission) return omit();
    try { await render(T, card, discontinuity); }
    catch (e) {
      const stop = asStop(e);
      if (run.stop || !OMITTABLE.has(stop.kind)) throw e;
      await omit(stop.kind);
    }
  };
  const omissionReport = () => (c.h.background ? { omittedScenes, omittedDurationMs: omittedScenes.reduce((sum, o) => sum + o.durationMs, 0), timelineDurationMs: outMs(total) } : {});
  const finishSink = async () => {
    run.progress();
    let blob;
    try { blob = await sink.finish(); }
    catch (e) { sink.close(); throw new Stop(e.name === 'QuotaExceededError' ? 'quota' : 'encode', e.message || 'The video could not be written.'); }
    const mime = sink.mime;
    sink = null;
    return { blob, mime, ext: mime.includes('mp4') ? 'mp4' : 'webm' };
  };
  const finishClip = async () => {
    const { blob, ext } = await finishSink();
    clipBytes += blob.size;
    if (clipBytes + scenes.length * 512 >= 0xffffffff || clips.length >= 65534) {
      throw new Stop('archive', 'The clip ZIP exceeds its size limit. Export a shorter selection or one video.');
    }
    const name = `scene-${String(sceneIndex + 1).padStart(3, '0')}.${ext}`;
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
    let nextT, frameStart = 0;
    for (sceneIndex = 0; sceneIndex < scenes.length; sceneIndex++) {
      const scene = scenes[sceneIndex];
      const sceneFrames = scene.frames;
      if (frameStart + sceneFrames <= resumed) { frameStart += sceneFrames; continue; }
      if (separate) await open();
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
            const title = own ? own.title : scene.notes ? formatSite(card.title) : card.title;
            const text = own ? own.text : card.text ? formatSite(card.text) : '';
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
          if (span.samples) return sourceTime(span, f, fps);
          const t = spanTime(span, pictureFrame(span, f) * step);
          return span.settle ? Math.min(span.to, t) : t;
        };
        const from = at(offset);
        const jump = nextT == null || Math.abs(nextT - from) > 1e-5;
        await waitForVisiblePaint(c);
        if (jump && !(spanIndex === 0 && drawCard)) exportStage.seek(from);
        if (portrait) exportStage.pageClip = span;
        exportStage.taskTool = span.tool;
        for (let f = offset; f < span.frames; f++) await renderFrame(at(f), false, f === offset && (jump || spanIndex === 0));
        exportStage.taskTool = null;
        nextT = span.leadMs == null ? span.from + pictureFrame(span, span.frames) * step : span.to;
      }
      if (loading) unavailablePage('landing', loading.page.ts);
      if (separate) await finishClip();
    }
    run.check();
  } catch (e) { stop = e.name === 'QuotaExceededError' ? new Stop('quota', e.message) : asStop(e); }
  finally { c.paintWatch?.close(); }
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
  let blob, mime, name;
  try {
    if (separate) {
      if (sink && clipFrame) await finishClip();
      else if (sink) { sink.close(); await sink.discard(); }
      blob = makeZipBlob([{ name: 'chapters.txt', data: chapterList(chapters, fps, formatSite) }, ...clips]);
      mime = blob.type;
      name = `offview-scenes${stop ? '-partial' : ''}.zip`;
    } else {
      const video = await finishSink();
      ({ blob, mime } = video);
      name = `${fileBase(state)}-${job.format === '9x16' ? '9x16' : '16x9'}.${video.ext}`;
    }
  } catch (e) {
    await discard();
    const reason = asStop(e);
    if (reason.kind === 'cancel') return { status: 'cancelled', reason: 'user', frames: i, diag };
    return { ...failedExport(reason, diag), frames: i };
  }
  if (run.stop && run.stop.kind !== 'finish') {
    await discard();
    if (run.stop.kind === 'window-hidden') return { ...failedExport(run.stop, diag), frames: i };
    return { status: 'cancelled', reason: run.stop.kind, frames: i, diag };
  }
  let delivery;
  try {
    ui.status.textContent = 'Preparing the download…';
    report(ui, { text: ui.status.textContent });
    const t0 = performance.now();
    const transfer = new AbortController();
    const abort = () => { if (run.stop?.kind !== 'finish') transfer.abort(run.stop); };
    let lastCopy = t0;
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
        progress: () => { lastCopy = performance.now(); run.progress(); },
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
      await verifyDeliveryVisibility(c);
      if (run.stop && run.stop.kind !== 'finish') throw run.stop;
      return c.h.save(detached, name);
    });
  }
  catch (e) { await discard(); throw e; }
  const out = { kind: 'video', mime, bytes: blob.size, width: fmt.W, height: fmt.H, frames: i, durationMs: Math.round(i * dtOut), partial: !!stop, delivery, diag, ...(separate ? { clips: clips.length } : {}), ...omissionReport() };
  return { status: 'done', ...(stop && { reason: stop.kind }), ...out };
}

// H.264 through WebCodecs into MP4 when available; MediaRecorder (real-time paced) otherwise.
async function openVideoSink(c, total, owner) {
  const { run, fmt, job, canvas, state, scenePlan, h } = c;
  const fps = job.fps;
  if (videoEncoderLikely()) {
    const base = { width: fmt.W, height: fmt.H, bitrate: job.format === '9x16' ? 5_000_000 : 4_000_000, bitrateMode: 'variable', framerate: fps, latencyMode: 'quality', avc: { format: 'avc' } };
    for (const cfg of ['avc1.640028', 'avc1.4d0028', 'avc1.42e028'].flatMap(codec =>
      ['prefer-hardware', 'no-preference'].map(hardwareAcceleration => ({ ...base, codec, hardwareAcceleration })))) {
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
            spool, cfg, canvas, fps, audio: c.audio, encodeMs: LIMITS.encodeMs, finishMs: LIMITS.finishMs,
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
function recorderSink(run, canvas, job, fps, spool) {
  const mime = pickMime();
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
  const close = () => { try { if (rec && rec.state !== 'inactive') rec.stop(); } catch (e) { /* */ } track?.stop(); };
  return {
    next: 0, label: 'mediarecorder', mime, close, interrupt: spool.discard, releaseStaging: spool.releaseStaging,
    async discard() { await writes; await spool.discard(); },
    async ready() {
      await writes;
      if (failure) throw failure;
    },
    async add() {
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
  if (!studioPaintCurrent(c)) throw new Stop('window-hidden');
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
        // on screen whenever that tab was still active around T (REVIEW, round 3: SOP images showing other tabs).
        exportStage.setPinned(s.tabId);
        exportStage.seek(T);
        for (let n = 0; n < 3; n++) exportStage.frame(T, now + n * 100);
        exportStage.frame(T, now + 400);
        await stageReady(c, T, now + 400);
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
  const opts = job.unblurred ? h.blurOpts() : await studioSopOptions(state, h.blurOpts(), globalThis.ABX?.detect);
  const md = buildSopMarkdown(exportModel(state, job.showPrivate), { blur: !job.unblurred, detect: globalThis.ABX && ABX.detect, opts, range: mdRange, images, capture: job.capture });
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
