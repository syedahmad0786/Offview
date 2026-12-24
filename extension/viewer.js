// Offview replay editor: loads a session, drives the stage on one clock, step log, timeline,
// blur, keyboard, and opens the export (lazy-loaded) on demand.
import './shared/words.js';
import './shared/given-names.js';
import './shared/place-names.js';
import { buildReplayOverview, buildReplayStage, buildSession, stepText, stepParts, isMinorStep, upperBound, urlAt, veilAt, traceRows, privateModel } from './core/session.js';
import { LONG_REPLAY_MS, replayWindow } from './core/replay-window.js';
import { esc, fmtTime, fmtTimecode, fmtDate, fmtBytes } from './core/format.js';
import { Stage, faviconHtml, buildSplit, defaultCreateReplayer } from './stage/stage.js';
import { isReplayOffline } from './stage/replay-policy.js';
import { withScreenLanes, screenDB } from './screen/replayer.js';
import { getLanes } from './screen/store.js';
import { partLabel } from './core/tab-video.js';
import { UNFINISHED } from './core/password-cleaning.js';
import { modelWindowReceipt, COVERED_LABEL } from './core/window-coverage.js';
import { studioAsideNotice } from './agent/aside-tabs.js';
import { createBlurEditor } from './screen/blur-editor.js';
import { MAX_SCREEN_MASKS } from './core/screen-blur.js';
import { Timeline } from './viewer-timeline.js';
import { installCuts } from './viewer-cuts.js';
import { ChatPanel } from './viewer-chat.js';
import { TracePanel } from './viewer-trace.js';
import { recordedEnd } from './core/recording-end.js';
import { protectedStep, studioWords, chatOf, hasTaskChat, maskChat, codingOnly, codingRow, taskLabel, taskActions } from './core/conversation.js';
import { icon } from './ui/icons.js';
import { BRAND_MARK } from './ui/brand.js';
import { mountShell } from './ui/shell.js';
import { installDiag } from './ui/diag-client.js';
import { applyShortcut } from './ui/shortcut.js';
import { mountSafeNotice, marksHtml } from './ui/safe-notice.js';
import { recordingBytes, diskScale } from './core/storage.js';
import { recordingFiles } from './ui/storage-files.js';
import { modelOpts, redactHtml, redactPlain } from './ui/mask.js';
import { blurOptions, sessionSelfTerms as selfTermsOf, sessionSiteWords as siteWordsOf, studioSopMarkdown } from './core/studio-sop.js';
import { editableBlur, handHidden, hiddenWords, mediaKey, recordingBlur, studioPageOptions, textsOf, uncovered } from './core/studio-page.js';
import { blurPanel } from './viewer-blur.js';
import { accountDisplayNames, priorPageNames } from './core/names.js';
import { excludeVideoLanes, noteCard } from './core/export-scenes.js';
import { addLaneEvidence, failedAt, failedText, tileReplayIssue, verifiedEmptyLane, STYLES_MISSING_TEXT } from './core/lane-health.js';
import { VIDEO_PORT } from './agent/video.js';
import { videoChoices } from './core/export-cut.js';
import { deferredVideoOffer, deferredStudioOwner, waitForDeferredVideo } from './core/viewer-deferred-video.js';
import { installEdits } from './viewer-edits.js';
import { keyAction, isMacPlatform, modKeys } from './core/viewer-keys.js';
import { createCommandMenu } from './ui/command-menu.js';
import { createUndoStack, actionToast } from './ui/undo.js';
import { hideRefusal } from './core/session-row.js';
import { RecordingNotFound, openFailureKind, openFailureCopy } from './core/open-failure.js';

const diagLog = installDiag('viewer');

const isExt = !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);
const $ = (s) => document.querySelector(s);
const P = globalThis.ABX && ABX.privacy;
const params = new URLSearchParams(location.search);
const demo = !isExt && location.protocol === 'http:' ? params.get('demo') : null;
// export=video (the one-click "Export video" of the Library and the control panel) starts the default video export
// once; any other value opens the Export dialog. The address loses it at once, so a reload never repeats it.
const exportIntent = params.get('export');
// export=clean&owner=TOKEN: the owner approved offview video ID --clean --per-lane; this tab starts it and is closed.
const cleanToken = exportIntent === 'clean' ? params.get('owner') : null;
if (exportIntent != null) {
  const u = new URL(location.href);
  u.searchParams.delete('export');
  u.searchParams.delete('owner');
  history.replaceState(history.state, '', u);
}

const state = {
  model: null, stage: null, tl: null, T: 0, playing: false, speed: 1, mode: 'director', pinned: null,
  skip: true, camera: true, trail: true, group: 'time', query: '', settings: P ? P.withDefaults({}) : null,
  blurOn: false, blurMod: null, blurs: new Map(), blurPick: false, sel: null, sessionId: null, db: null, prefs: {},
  collapsed: new Set(), kbIndex: -1, selectedMarker: -1, exporting: false, layout: null,
  trimRetry: null,
  removedLanes: new Set(), sourceModel: null, stageSource: null,
  typed: null, knownNames: new Set(), selfTerms: new Set(), siteWords: new Set(), privateView: false, disposed: false,
};
window.__abx = state; // for tests and the export module
let deferredVideo = null;
let pendingTrim = null; // a trim waiting out its Undo window (scheduleTrim)

// ---------- static chrome ----------
mountShell();
$('#mDirector').innerHTML = icon('clapperboard', 16) + '<span class="lbl">Director</span>';
$('#mGrid').innerHTML = icon('layout-grid', 16) + '<span class="lbl">Grid</span>';
$('#mTask').innerHTML = icon('panel-left', 16) + '<span class="lbl">Task</span>';
const IS_MAC = isMacPlatform();
// "Switched to this tab" rows are left out of the step list: the timeline shows them as lane changes.
const unlisted = (s) => s.kind === 'focus';
const MOD_K = modKeys('K', { mac: IS_MAC });
$('#cmdkOpen').innerHTML = `<span class="vb-cmdk-keys" aria-hidden="true">${MOD_K.map((k) => `<kbd>${k}</kbd>`).join('')}</span>`;
$('#cmdkOpen').setAttribute('aria-keyshortcuts', IS_MAC ? 'Meta+K' : 'Control+K');
$('#cmdkOpen').setAttribute('aria-label', `Commands ${MOD_K.join(IS_MAC ? '' : ' ')}`);
$('#cmdkOpen').dataset.tip = `Commands (${MOD_K.join(IS_MAC ? '' : '+')})`;
$('#export').innerHTML = icon('film', 16) + '<span class="lbl">Export</span>';
$('#copySop').innerHTML = icon('copy', 16) + 'Copy SOP';
$('#searchIcon').outerHTML = icon('search', 16);
$('#stepClear').innerHTML = icon('x', 14);
$('#prevStep').innerHTML = icon('skip-back', 16);
$('#nextStep').innerHTML = icon('skip-forward', 16);
$('#zoomOut').innerHTML = icon('zoom-out', 16);
$('#zoomIn').innerHTML = icon('zoom-in', 16);
if (IS_MAC) $('#tlHint').textContent = '⌘ + wheel to zoom';
$('#tlToggle').innerHTML = icon('chevron-up', 16) + 'Tab lanes';
renderPlay();
renderBlurButton();

function toast(text, ic = 'check', detail) {
  if (state.disposed) return;
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerHTML = icon(ic, 16) + `<span>${esc(text)}</span>`;
  const host = $('#toasts');
  host.appendChild(t);
  if (detail) {
    host.querySelector('.toast--detail')?.remove();
    t.classList.add('toast--detail');
    const body = t.lastElementChild;
    if (detail.lines?.length) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = `Omitted scenes (${detail.lines.length})`;
      const ranges = document.createElement('pre');
      ranges.tabIndex = 0;
      ranges.textContent = detail.lines.join('\n');
      details.append(summary, ranges);
      body.appendChild(details);
    }
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'Dismiss';
    dismiss.onclick = () => t.remove();
    t.appendChild(dismiss);
    return t;
  }
  setTimeout(() => { t.style.transition = 'opacity 200ms'; t.style.opacity = '0'; setTimeout(() => t.remove(), 220); }, 2600);
}
state.toast = toast;

// Every tab title, URL and step text the viewer shows goes through here (or attrText for attributes),
// so Reveal (B) toggles all of it together. Blurred matches never reach the DOM (ui/mask.js).
function textHtml(text) {
  if (state.blurOn || byHand().words) return redactHtml(text, displayOptions(), 'abx-redact');
  return esc(text);
}
const modelHtml = label => state.blurOn || byHand().words ? redactHtml(label, modelOpts(label, displayOptions()), 'abx-redact') : esc(label);
function attrText(text) {
  return state.blurOn || byHand().words ? redactPlain(text, displayOptions()) : String(text ?? '');
}
// Detector options; one object per change of settings, learned names or self identifiers, so the compiled
// patterns are reused across calls. self: identifiers of the account owner, local to this session.
let optsCache = null;
function blurOpts(settings = state.settings, session = state.model?.session) {
  const b = settings?.blur || { amounts: false, names: true, terms: [] };
  const key = textVersion() + '|' + JSON.stringify([b, settings?.studioAmounts, session?.pageBlur?.categories?.amounts, session?.pageBlur?.overrides]);
  const nodes = session?.blurNodes;
  if (optsCache && optsCache.key === key && optsCache.nodes === nodes) return optsCache.opts;
  const opts = blurOptions(settings, { session, knownNames: state.knownNames || [], self: state.selfTerms || [],
    site: state.siteWords, typed: state.typed, blurNodes: nodes || [] });
  optsCache = { key, nodes, opts };
  return opts;
}
function pageBlurOpts() {
  const base = blurOpts();
  if (!state.blurOn) return optsCache.hand ??= uncovered(base, byHand().overrides);
  return optsCache.page ??= studioPageOptions(base, state.settings, state.model?.session);
}
function displayOptions() { return !state.blurOn || editableBlur(state.model?.session) ? pageBlurOpts() : blurOpts(); }
// What stays hidden with blur off, and whether a tab's own video may be shown.
const byHand = () => handHidden(state.settings, state.model?.session);
function realVideo(tabId) {
  if (state.blurOn || byHand().hides(tabId)) return false;
  const tab = state.privateView && state.model.tabs.find(t => t.tabId === tabId);
  return !tab || ![tab.url, tab.firstUrl, ...tab.navs.map(n => n.url)].some(isPrivateUrl);
}
function textVersion() { return (state.knownNames ? state.knownNames.size : 0) + ':' + (state.selfTerms ? state.selfTerms.size : 0); }
// Self identifiers: account emails in this session's tab titles and URLs. Derived at load, never stored.
function sessionSelfTerms(m) { return selfTermsOf(m, globalThis.ABX && ABX.detect); }
// Host labels of every page in the session ("google", "gemini"): never blurred as learned words.
function sessionSiteWords(m) { return siteWordsOf(m, globalThis.ABX && ABX.detect); }
function learnAccountNames(tabs) {
  const read = attrs => {
    if (!attrs) return;
    for (const label of [attrs['aria-label'], attrs.title]) {
      if (typeof label !== 'string' || !label.includes('@')) continue;
      for (const name of accountDisplayNames(label, ABX.detect)) state.knownNames.add(name);
    }
  };
  const stack = [];
  for (const tab of tabs) for (const { type, data } of tab.events || []) {
    if (type === 2) stack.push(data?.node);
    else if (type === 3 && data?.source === 0) {
      for (const add of data.adds || []) stack.push(add.node);
      for (const change of data.attributes || []) read(change.attributes);
    } else continue;
    while (stack.length) {
      const node = stack.pop();
      if (!node) continue;
      read(node.attributes);
      if (node.childNodes) for (const child of node.childNodes) stack.push(child);
    }
  }
}
function mergeDictionaries(model) {
  for (const term of sessionSelfTerms(model)) state.selfTerms.add(term);
  for (const word of sessionSiteWords(model)) state.siteWords.add(word);
  if (state.settings?.blur?.names !== false) {
    const tabs = state.replay?.initial?.tabs || model.tabs;
    learnAccountNames(tabs);
    const time = atInitialTime ? initialTime(model) : state.T;
    for (const name of priorPageNames(tabs, time, ABX.detect, state.siteWords)) state.knownNames.add(name);
  }
  optsCache = null;
  const opts = pageBlurOpts();
  for (const b of [...state.blurs.values(), pv.blur]) b?.setOptions(opts);
}
// Keyed tags of what was typed in this session: page text that matches is blurred. Never the values.
async function sessionTyped(m) {
  const t = m.session && m.session.typed;
  const db = state.db;
  if (!db || !Array.isArray(t?.h) || !t.h.length) return null;
  const { get } = await import('./db.js');
  if (state.disposed) return null;
  const key = await get(db, 'abxEchoKeys', m.session.id);
  return key ? { key, h: new Set(t.h) } : null;
}
function isPrivateUrl(url) { return !!(P && P.privateFor && url && P.privateFor(url, state.settings)); }
function syncPrivate() {
  for (const [tabId, b] of state.blurs) {
    const tab = state.stage.tiles.get(tabId)?.tab;
    if (tab && b.setFull) b.setFull(state.privateView && isPrivateUrl(urlAt(tab, state.T)));
  }
}
let textSeen = '';
function refreshText() {
  textSeen = textVersion() + ':' + state.blurOn;
  if (!state.model) return;
  if (state.stage) state.stage.refreshText();
  if (state.tl) state.tl.build();
  if (state.chat) state.chat.refresh();
  mountTrace();
  renderMarkerMenu();
  if ($('#accPop').open) renderSources();
  buildLog();
}

// ---------- loading ----------
function showLoading(html, progress) {
  if (state.disposed) return;
  const el = $('#loading');
  el.classList.add('show');
  el.innerHTML = html + (progress != null ? `<div class="progress" aria-hidden="true"><i style="width:${Math.round(progress * 100)}%"></i></div>` : '');
}
function hideLoading() { $('#loading').classList.remove('show'); }

async function loadPrefs() {
  if (!isExt) { try { return JSON.parse(localStorage.getItem('abxViewer') || '{}'); } catch (e) { return {}; } }
  const r = await chrome.storage.local.get(['abxViewer', P ? P.SETTINGS_KEY : 'abxSettings']);
  if (P && !state.disposed) state.settings = P.withDefaults(r[P.SETTINGS_KEY]);
  return r.abxViewer || {};
}
const MODE_KEY = 'abx.viewerMode.' + (params.get('session') || demo || '');
const validMode = (m) => (m === 'grid' || m === 'director' || m === 'task' ? m : null);
function modeFromUrl() { return validMode(params.get('mode')); }
function sessionMode() { try { return validMode(sessionStorage.getItem(MODE_KEY)); } catch (e) { return null; } }
function savePrefs(patch) {
  Object.assign(state.prefs, patch);
  if (patch.export) syncFrame();
  if (isExt) chrome.storage.local.set({ abxViewer: state.prefs });
  else { try { localStorage.setItem('abxViewer', JSON.stringify(state.prefs)); } catch (e) { /* demo page without storage */ } }
}

async function loadDump() {
  if (demo) {
    showLoading('<span>Loading recording…</span>', 0.2);
    const dump = await (await fetch(demo)).json();
    if (dump.session) dump.session.startsClear = true; // read like an import
    return dump;
  }
  if (!isExt) return null;
  const dbm = await import('./db.js');
  if (state.disposed) return null;
  const db = await dbm.openDB();
  if (state.disposed) { db.close(); return null; }
  state.db = db;
  let id = params.get('session');
  if (!id) {
    const list = dbm.listSessions ? await dbm.listSessions(state.db) : (await dbm.getAll(state.db, 'sessions')).sort((a, b) => b.startedAt - a.startedAt);
    if (state.disposed || !list.length) return null;
    id = list[0].id;
    history.replaceState(null, '', '?session=' + encodeURIComponent(id));
  }
  state.sessionId = id;
  chrome.runtime.sendMessage({ cmd: 'session.opened', id }).catch(() => {});
  showLoading('<span>Opening recording…</span>', 0.05);
  // Screen and app lanes (their records, not their video, which the stage reads GOP by GOP when it plays them).
  const lanesP = screenDB().then((db) => getLanes(db, id)).catch((e) => { console.warn('screen lanes unavailable', e); return []; });
  const session = await dbm.get(db, 'sessions', id);
  if (!session) throw new RecordingNotFound(id);
  // what Studio shows and exports is read now: a password typed while recording is taken out of it first
  if (session.cleaning && session.endedAt) state.unfinished = !(await dbm.cleanRecording(db, id).catch(() => false));
  if ((session?.endedAt || Date.now()) - session?.startedAt >= LONG_REPLAY_MS && session?.indexedReplay) {
    const index = await dbm.loadReplayIndex(db, session);
    if (index) {
      const [tabs, steps] = await Promise.all([dbm.getAllBySession(db, 'tabs', id), dbm.loadReplaySteps(db, id)]);
      state.replay = { read: (range) => dbm.loadReplayWindow(db, index, range), index };
      return { index, tabs, steps, screens: await lanesP };
    }
  }
  const load0 = dbm.loadSession || dbm.dumpSession;
  const load = async (...a) => { const d = await load0(...a); return { ...d, screens: await lanesP }; };
  const progress = (p) => showLoading(`<span>Decompressing ${Math.round(p * 100)}%</span>`, p);
  // Progressive open: the tab of the first action first, so the stage shows content at once; the other
  // tabs' chunks load behind it (state.rest) and the filmstrip, timeline and steps fill in.
  const mainId = requestedTab ?? await firstActionTab(dbm, id);
  if (state.disposed) return null;
  if (mainId == null) return load(db, id, { onProgress: progress });
  const blobCache = new Map();
  const part = await load(db, id, { tabIds: [mainId], blobCache });
  if (state.disposed) return null;
  state.rest = async () => {
    let r;
    try { r = await load(db, id, { skipTabIds: [mainId], blobCache }); }
    finally { blobCache.clear(); }
    const chunks = part.chunks.concat(r.chunks).sort((a, b) => a.t0 - b.t0 || (a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : a.seq - b.seq));
    return { ...r, chunks };
  };
  return part;
}

// The tab of the session's first real action (where the Director opens), from the steps alone.
async function firstActionTab(dbm, id) {
  if (!dbm.getAllBySession) return null;
  const steps = (await dbm.getAllBySession(state.db, 'steps', id)).filter((s) => s && typeof s.ts === 'number' && !isMinorStep(s)).sort((a, b) => a.ts - b.ts);
  return steps.length ? steps[0].tabId : null;
}

const requestedTime = params.has('t') ? Number(params.get('t')) : NaN;
const requestedTab = Number.isFinite(requestedTime) && params.has('tab') && Number.isSafeInteger(Number(params.get('tab')))
  ? Number(params.get('tab')) : null;
let atInitialTime = true;
function initialTime(model) {
  return Number.isFinite(requestedTime) && requestedTime >= 0
    ? Math.min(model.end, model.start + requestedTime) : model.playStart;
}

function openRequestedChange() {
  if (!atInitialTime || !params.has('change') || params.get('pane') !== 'trace') return;
  const index = Number(params.get('change'));
  const edit = state.trace?.allEdits[index];
  if (!edit || edit.ts !== state.model.start + requestedTime) return;
  state.chat.setOpen(true, false);
  showChange(index);
}

function currentWindow(time, model = state.model) {
  return replayWindow(model.start, model.end, time);
}

function hasWindow(time) {
  return !state.replay || state.replay.range.from === currentWindow(time).from;
}

async function readWindow(model, range) {
  const started = performance.now();
  const data = await state.replay.read(range);
  const stage = buildReplayStage(model, data.chunks, range);
  diagLog.log('viewer.window', { from: range.from - model.start, reads: data.reads, blobReads: data.blobReads, bytes: data.bytes, ms: Math.round(performance.now() - started) });
  return stage;
}

function requestWindow() {
  const r = state.replay;
  if (hasWindow(state.T)) {
    if (r) { r.failed = null; $('#stage').removeAttribute('aria-busy'); syncSuspend(); }
    return true;
  }
  const range = currentWindow(state.T);
  if (r.failed === range.from) return false;
  $('#stage').setAttribute('aria-busy', 'true');
  syncSuspend();
  if (r.pending) return false;
  r.pending = readWindow(state.sourceModel, range).then((model) => {
    if (state.disposed || currentWindow(state.T).from !== range.from) return;
    r.range = range;
    dropPreview();
    mergeDictionaries(model);
    state.stageSource = model;
    state.stage.setModel(excludeVideoLanes(model, state.removedLanes), { resetReplayers: true });
    state.stage.seek(state.T);
    state.stage.setPlaying(state.playing, state.T);
  }).catch((error) => {
    if (state.disposed || currentWindow(state.T).from !== range.from) return;
    r.failed = range.from;
    setPlaying(false);
    recheck(error);
    $('#stage').removeAttribute('aria-busy');
    console.warn('Could not load replay window', error);
    toast('Could not load this part of the recording; seek to retry.', 'triangle-alert');
  }).finally(() => {
    r.pending = null;
    if (!state.disposed) requestWindow();
  });
  return false;
}

async function readRemaining() {
  const rest = state.rest;
  state.rest = null;
  return rest();
}

// Second half of a progressive open: every tab, swapped in under the running stage (the main replayer is kept).
async function completeLoad(relabelOpts) {
  const t0 = performance.now();
  let full;
  try { full = await readRemaining(); } catch (e) {
    if (state.disposed) return;
    if (await recheck(e)) return;
    state.exportSourceIncomplete = true;
    console.warn('loading the other tabs failed', e);
    document.body.classList.remove('loading-tabs');
    renderMeta();
    toast('Some tabs could not be loaded', 'triangle-alert');
    return;
  }
  if (state.disposed) return;
  const model = buildSession(full, relabelOpts);
  state.selectedMarker = -1;
  state.sourceModel = state.stageSource = model;
  state.model = excludeVideoLanes(model, state.removedLanes);
  mergeDictionaries(model);
  state.stage.setModel(state.model);
  state.tl.setModel(state.model);
  state.chat?.setModel(state.model);
  if (atInitialTime && params.get('pane') === 'chat') state.chat?.setOpen(true, false);
  const T = atInitialTime ? initialTime(model) : state.T;
  const requested = atInitialTime && Number.isFinite(requestedTime);
  if (T !== state.T || requested) { // a moment that was asked for: the Director chose from the first tab alone and picks again
    state.T = T;
    state.stage.seek(state.T, { exact: requested });
    const main = state.stage.tiles.get(state.stage.mainId);
    if (state.stage.pinned == null && main?.tab.start > T) startDirectorOnFirstTab(model);
  }
  document.body.classList.remove('loading-tabs');
  mountCuts();
  renderMeta();
  renderAccounting();
  refreshText();
  render(true);
  openRequestedChange();
  diagLog.log('viewer.loaded', { tabs: model.tabs.length, firstMs: Math.round(state.firstAt || 0), allMs: Math.round(performance.now() - t0 + (state.firstAt || 0)) });
}

function startDirectorOnFirstTab(model) {
  state.stage.dir.shown = (state.stage.cutModel.tabs[0] || model.tabs[0])?.tabId ?? null;
  state.stage.dir.lastCut = state.T;
}

let tickFrame, loadFrame, loadTimer, finishTabLoad;
function loadAfterFirstFrame(relabelOpts) {
  document.body.classList.add('loading-tabs');
  const t0 = performance.now();
  let loading;
  const finish = finishTabLoad = () => loading ||= (async () => {
    cancelAnimationFrame(loadFrame);
    clearTimeout(loadTimer);
    document.removeEventListener('visibilitychange', hidden);
    if (state.disposed) return;
    state.firstAt = performance.now();
    await completeLoad(relabelOpts);
    if (!state.disposed && exportIntent) openExport(null, { oneClick: exportIntent === 'video' || (cleanToken ? 'clean' : false) });
  })();
  const wait = () => {
    if (state.disposed) { document.removeEventListener('visibilitychange', hidden); return; }
    const main = state.stage.tiles.get(state.stage.mainId);
    const doc = main?.r?.iframe?.contentDocument;
    if (!document.hidden && !doc?.body?.childElementCount && !(main?.r?.isScreen && main.r.drawnFor != null) && performance.now() - t0 <= 3000) {
      loadFrame = requestAnimationFrame(wait);
      return;
    }
    loadTimer = setTimeout(finish, 0);
  };
  // A hidden page gets no frames: there is no first frame to wait for, so the other tabs load now.
  const hidden = () => { if (document.hidden) { cancelAnimationFrame(loadFrame); wait(); } };
  document.addEventListener('visibilitychange', hidden);
  if (document.hidden) wait(); else loadFrame = requestAnimationFrame(wait);
}

async function relabeler() {
  try { const r = await import('./core/routes.js'); return r.navLabel || r.routeLabel || null; } catch (e) { return null; }
}

// A part of the recording that cannot be read from disk (NotReadableError): the worker checks the recording once,
// keeps what still reads and marks it damaged, and the page opens again with what is left.
const CHECK_KEY = 'abx.safeCheck';
const unreadable = (e) => e?.name === 'NotReadableError';
async function recheck(e) {
  const id = state.sessionId;
  if (!isExt || !id || !unreadable(e)) return false;
  try { if (sessionStorage.getItem(CHECK_KEY) === id) return false; sessionStorage.setItem(CHECK_KEY, id); } catch (err) { return false; }
  showLoading('<span>Part of this recording could not be read from disk. Checking what can still be played…</span>', 0.5);
  await chrome.runtime.sendMessage({ cmd: 'safe.check', id }).catch(() => null);
  if (!state.disposed) location.reload();
  return true;
}

function nothingLeft(s) {
  showLoading(`<div class="empty-state" data-nothing-left>${icon('triangle-alert', 20)}<h2>Nothing in this recording can be played</h2><p>It could not be read back from disk. Its name, date and length are still here, and you can delete it.</p><div class="vl-acts"><a class="btn" href="library.html">Back to library</a><button type="button" class="btn btn-ink" id="deleteDamaged">${icon('trash-2', 16)}Delete recording</button></div></div>`);
  $('#deleteDamaged').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    const r = await chrome.runtime.sendMessage({ cmd: 'session.delete', id: state.sessionId }).catch((err) => ({ error: String(err?.message || err) }));
    if (r?.error) { e.currentTarget.disabled = false; toast('Could not delete: ' + r.error, 'triangle-alert'); return; }
    location.href = 'library.html';
  });
}

// ---------- boot ----------
const viewerReady = (async function boot() {
  const prefs = await loadPrefs();
  if (state.disposed) return;
  state.prefs = prefs;
  state.layout = readLayout(state.prefs);
  setPanesOpen(state.layout.panes);
  Object.assign(state, {
    // every recording opens in Director; a switch to Grid holds for this recording while this tab is open
    mode: modeFromUrl() || sessionMode() || 'director', speed: state.prefs.speed || 1,
    skip: state.prefs.skip !== false, camera: state.prefs.camera !== false, trail: state.prefs.trail !== false, group: state.prefs.group || 'time',
  });
  state.blurOn = state.settings?.blur.enabled === true;
  renderBlurButton();
  let dump, model, relabelOpts, typed, fallback = false;
  try {
    dump = await loadDump();
    if (state.disposed) return;
    if (dump) {
      const relabel = await relabeler();
      if (state.disposed) return;
      relabelOpts = relabel ? { relabel: (s) => relabel(s.url, s.kind) } : {};
      relabelOpts.studio = relabelOpts.hold = true;
      if (dump.index) {
        model = buildReplayOverview(dump.index, dump.tabs, dump.steps, { ...relabelOpts, screens: dump.screens });
        state.replay.range = currentWindow(initialTime(model), model);
        state.replay.initial = await readWindow(model, state.replay.range);
      } else model = buildSession(dump, relabelOpts);
      if (!model.tabs.length && state.rest) {
        const full = await readRemaining();
        if (state.disposed) return;
        model = buildSession(full, relabelOpts);
        fallback = true;
      }
      typed = await sessionTyped(model);
    }
  } catch (e) {
    if (state.disposed) return;
    if (await recheck(e)) return;
    const kind = openFailureKind(e), copy = openFailureCopy(kind);
    if (kind === 'not-found') showLoading(`<div class="empty-state" data-open-failure="not-found">${icon('search', 20)}<h2>${copy.title}</h2><p>${copy.text}</p><a class="btn" href="library.html">${copy.action}</a></div>`);
    else {
      console.error(e);
      showLoading(`<div class="empty-state" data-open-failure="damaged">${icon('triangle-alert', 20)}<h2>${copy.title}</h2><p>${copy.text}</p><details class="vl-detail"><summary>Technical detail</summary><code>${esc(e.message || String(e))}</code></details><a class="btn" href="library.html">${copy.action}</a></div>`);
    }
    disableEditor();
    return;
  }
  if (state.disposed) return;
  if (!dump) {
    const copy = openFailureCopy('none');
    showLoading(`<div class="empty-state" data-open-failure="none">${BRAND_MARK.replace('class="brand-mark"', 'class="brand-mark" style="width:40px;height:40px"')}<h2>${copy.title}</h2><p>${copy.text}</p><a class="btn" href="library.html">${copy.action}</a></div>`);
    disableEditor();
    return;
  }
  try { if (sessionStorage.getItem(CHECK_KEY) === state.sessionId) sessionStorage.removeItem(CHECK_KEY); } catch (e) { /* storage blocked */ }
  state.model = state.sourceModel = model;
  for (const [key, value] of model.session?.pageDetections || []) {
    if (key.startsWith('names:') && ABX.detect.studioName(value)) state.knownNames.add(value);
  }
  state.blurOn = recordingBlur(state.settings, model.session).enabled;
  renderBlurButton();
  initTrim();
  if (history.state?.studioChanged) {
    history.replaceState({ ...history.state, studioChanged: null }, '');
    toast('This recording had changed. Studio now shows its current state.');
  }
  state.typed = typed;
  mergeDictionaries(model);
  state.privateView = model.session?.pageBlur?.privateView ?? !!state.prefs.privateView;
  textSeen = textVersion() + ':' + state.blurOn;
  const s = model.session || {};
  $('#name').value = s.name || 'Untitled session';
  if (state.sessionId && s.endedAt) {
    $('#compareRun').href = 'compare.html?left=' + encodeURIComponent(state.sessionId);
    $('#compareRun').hidden = false;
  }
  document.title = (s.name || 'Session') + ' · Offview';
  renderMeta(1);
  // The same backend-agnostic scale as the library
  if (isExt) Promise.all([chrome.runtime.sendMessage({ cmd: 'storage' }), chrome.runtime.sendMessage({ cmd: 'sessions' })]).then(async ([r, list]) => {
    if (state.disposed || !r || r.error) return;
    const files = await recordingFiles(Array.isArray(list) ? list.map((x) => x.id) : [state.sessionId]);
    diskFile = files.get(state.sessionId) || null;
    renderMeta(diskScale(r.usage, Array.isArray(list) ? list.reduce((a, x) => a + recordingBytes(x, files.get(x.id)), 0) : r.sessionsBytes));
  }).catch(() => {});
  $('#marks').innerHTML = marksHtml(s);
  if (state.unfinished) sayUnfinished();
  if (!state.rest) renderAccounting();
  if (!model.tabs.length && s.damaged?.all) {
    nothingLeft(s);
    disableEditor();
    return;
  }
  if (isExt && state.sessionId) mountSafeNotice($('#safe'), { only: state.sessionId, afterDismiss: () => $('#log').focus() });
  if (!model.tabs.length && !hasTaskChat(model.chat)) {
    showLoading(`<div class="empty-state">${icon('film', 20)}<h2>No replayable tabs yet</h2><p>${accountingText() || 'If this session is still recording, do something in a tab and reload this page.'}</p><a class="btn" href="library.html">Back to library</a></div>`);
    disableEditor();
    return;
  }
  try { state.blurMod = await import('./stage/blur.js'); } catch (e) { console.warn('blur module unavailable', e); }
  if (state.disposed) return;
  hideLoading();
  mountStage();
  mountTimeline();
  if (codingOnly(model) || params.get('pane') === 'trace' && state.trace) {
    if (params.get('pane') === 'trace') setPanesOpen(true);
    showInspectorTab('trace');
  }
  if (params.get('pane') === 'chat') state.chat?.setOpen(true, false);
  renderMarkerMenu();
  buildLog();
  setMode(requestedTab != null ? 'director' : state.mode, true);
  if (model.tabs.some(t => t.tabId === requestedTab)) pin(requestedTab);
  setSpeed(state.speed, true);
  $('#skip').checked = state.skip; $('#camera').checked = state.camera; $('#trail').checked = state.trail;
  state.T = initialTime(model);
  state.stage.seek(state.T, { exact: Number.isFinite(requestedTime) });
  if (fallback && !params.has('t')) startDirectorOnFirstTab(model);
  render(true);
  if (!state.rest) openRequestedChange();
  tickFrame = requestAnimationFrame(tick);
  installEdits({ state, seek, pin, toast,
    showHistory: () => { keepPanes(); setPanesOpen(true, true); showInspectorTab('history'); },
    closeHistory: () => { if (inspectorTab() === 'history') closeInspector(); },
  }).then(edits => {
    state.edits = edits;
    mountCuts();
  }).catch(() => {});
  if (state.rest) loadAfterFirstFrame(relabelOpts);
  else if (exportIntent) openExport(null, { oneClick: exportIntent === 'video' || (cleanToken ? 'clean' : false) });
})();

let diskK = 1, diskFile = null;
function renderMeta(k) {
  if (k != null) diskK = k;
  const m = state.model, s = m.session || {};
  const steps = m.steps.filter((x) => !isMinorStep(x)).length;
  $('#meta').textContent = codingOnly(m) ? `${fmtTime(recordedEnd(m) - m.start)} · ${taskLabel(m.chat)} · ${m.chat.length} message${m.chat.length === 1 ? '' : 's'}`
    : [fmtTime(recordedEnd(m) - m.start), state.rest || document.body.classList.contains('loading-tabs') ? 'loading tabs…' : `${m.tabs.length} tab${m.tabs.length === 1 ? '' : 's'}`, steps ? `${steps} step${steps === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
  $('#meta').title = [s.startedAt ? fmtDate(s.startedAt) : '', s.bytesStored ? fmtBytes(Math.round(recordingBytes(s, diskFile) * diskK)) + ' on disk' : ''].filter(Boolean).join(' · ');
}

// No model (error, empty): the editor controls around the message do nothing, so take them out of reach.
function disableEditor() {
  for (const el of document.querySelectorAll('.tl > :not(.tl-trim-recovery), .steps')) el.inert = true;
  for (const id of ['#export', '#blur', '#blurMenu', '#mDirector', '#mGrid', '#mTask', '#aspect button']) for (const b of document.querySelectorAll(id)) b.disabled = true;
  document.body.classList.add('no-model');
}

// Replayed pages are pictures of other sites: keep keyboard focus and screen readers out of their iframes,
// so Tab moves through Offview's own controls. Pointer handling is on the tiles, not the iframes.
const iframeObservers = [];
function fenceIframes(root) {
  const fence = (f) => { if (f.tabIndex !== -1) f.tabIndex = -1; if (!f.inert) { f.inert = true; f.setAttribute('aria-hidden', 'true'); } };
  root.querySelectorAll('iframe').forEach(fence);
  const observer = new MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) { if (n.nodeType !== 1) continue; if (n.tagName === 'IFRAME') fence(n); else n.querySelectorAll && n.querySelectorAll('iframe').forEach(fence); } });
  observer.observe(root, { childList: true, subtree: true });
  iframeObservers.push(observer);
}

function indexedTaskActions() {
  return state.replay && hasTaskChat(state.model.chat) ? taskActions(state.model) : null;
}

function mountStage() {
  const m = state.replay ? state.replay.initial : state.model;
  state.stageSource = m;
  if (state.replay) state.replay.initial = null;
  state.stage = new Stage($('#stage'), m, {
    mode: state.mode, speed: state.speed, camera: state.camera, trail: state.trail, textHtml, modelHtml, attrText, words: row => studioWords(row, state.blurOn),
    taskActions: indexedTaskActions(),
    settings: state.settings, blurOn: () => state.blurOn, whole: () => state.model,
    excludeAutoCut: t => (t.emptyReplay || t.errorOnly) && ![t.firstUrl, t.url, ...t.navs.map(n => n.url)].some(isPrivateUrl),
    replayCanvas: !!(m.session && m.session.settings && m.session.settings.recordCanvas),
    originalFields: !!m.session?.originalFields,
    createReplayer: withScreenLanes(defaultCreateReplayer, { sessionId: state.sessionId, boxes: screenBoxes, onUnreadable: (e) => { recheck(e); } }),
    pictures: { sessionId: state.sessionId, shown: realVideo },
    strip: { open: state.layout.stripOpen, h: state.layout.stripH },
    onStrip: (st) => { state.layout.stripOpen = st.open; state.layout.stripH = st.h; saveLayout(); },
    onActivate: (tabId) => {
      if (state.blurPick) return;
      if (tabId === state.stage.talk?.tabId) { setMode('director'); if (!state.stage.beside) chatBeside(); }
      else if (state.mode === 'grid') { setMode('director'); pin(tabId); } else pin(tabId); // in the Task view the tab becomes the large one
    },
    onChat: () => chatBeside(),
    onReplayer: (tab, r) => attachBlur(tab, r),
    onRebuild: (tab) => { const b = state.blurs.get(tab.tabId); if (b && b.rescan) b.rescan(); },
    onReplayerGone: (tab) => { const b = state.blurs.get(tab.tabId); if (b) { try { b.detach(); } catch (e) { /* */ } state.blurs.delete(tab.tabId); } },
    frame: exportFrame(), frameNote: FRAME_NOTE,
  });
  syncFrame();
  $('#stage').addEventListener('click', onStageClickForBlur, true);
  fenceIframes($('#stage'));
  fenceIframes($('#tlPreview'));
}

function mountCuts() {
  if (!state.edits || state.disposed || state.tl.cut || state.exportSourceIncomplete || document.body.classList.contains('loading-tabs')) return;
  const session = state.model.session;
  if (!session?.endedAt || !session.indexedReplay || session.settings?.recordCanvas) return;
  if (state.model.end <= state.model.start || !state.model.tabs.some(t => t.kind !== 'screen')) return;
  installCuts({ state, edits: state.edits, seek, setPlaying, expand: () => setTimelineOpen(true, true), undoable, toast,
    showZoom: () => { keepPanes(); setPanesOpen(true, true); selectInspectorTab('style'); } });
  applyTimelineLayout();
}

function showChange(i) {
  keepPanes();
  setPanesOpen(true, true);
  const edit = state.trace.allEdits[i];
  if (edit && !state.trace.edits.includes(edit)) selectAgent(edit.agentId);
  state.trace.view = 'changes';
  showInspectorTab('trace');
  state.trace.jumpChange(state.trace.edits.indexOf(edit));
}

function selectAgent(id) {
  state.chat.selectAgent(id);
  state.tl.selectAgent(id);
  state.trace.selectAgent(id);
  if (id && !state.chat.isOpen) state.chat.toggle();
}

function seekChat(ts, index) {
  state.chat.selectedChange = index;
  if (state.stage.task) state.stage.task.selectedChange = index;
  state.tl.reveal(ts);
  seek(ts, false);
}

function mountTimeline() {
  state.tl = new Timeline({
    labels: $('#tlLabels'), view: $('#tlView'), ruler: $('#tlRuler'), lanes: $('#tlLanes'), sel: $('#tlSel'),
    hover: $('#tlHover'), playhead: $('#tlPlayhead'),
  }, state.model, {
    onSeek: (t, scrub) => seek(t, scrub),
    onSelect: (sel) => { state.sel = sel; renderSel(); state.tl.cut?.summary(); exportPane?.refresh(); },
    onStep: (s) => jumpToStep(s),
    onPin: (tabId) => { setMode('director'); pin(tabId); },
    onHover: (h) => hoverPreview(h),
    onExpand: () => setTimelineOpen(true, true),
    onChange: showChange,
    onProblem: i => {
      keepPanes();
      setPanesOpen(true, true);
      const flag = state.trace.allFlags[i];
      if (flag && !state.trace.flags.includes(flag)) selectAgent(flag.agentId || 0);
      state.trace.view = 'problems';
      showInspectorTab('trace');
      if (flag) state.trace.jumpProblem(state.trace.flags.indexOf(flag));
    },
    onAgent: (id, index) => {
      keepPanes();
      setPanesOpen(true, true);
      state.trace.view = 'activity';
      selectAgent(id);
      showInspectorTab('trace');
      const chatIndex = index ?? state.chat.indices[0];
      const m = state.model.chat[chatIndex];
      if (m) {
        setPlaying(false);
        seekChat(m.ts, chatIndex);
      }
    },
    onTerminal: () => { setMode('director'); state.stage.setBeside(false); state.stage.terminals.toggle(true); },
    onChat: () => {
      if (state.chat && !state.chat.isOpen) state.chat.toggle();
      if (state.stage.weave) {
        setMode('director');
        if (state.pinned != null) pin(state.pinned);
        const chat = state.model.chat;
        seek(chat[Math.max(0, upperBound(chat, state.T) - 1)].ts, false);
      }
    },
    textHtml, attrText,
  });
  state.chat = new ChatPanel({ main: $('.vm'), pane: $('#conv'), list: $('#convList'), toggle: $('#convToggle'), source: $('#convSrc'), count: $('#convN'), aside: $('#convAside') },
    state.model, { words: row => studioWords(row, state.blurOn), onSeek: seekChat, onStep: (s) => jumpToStep(s), textHtml, stepHtml, follow: () => true,
      onAgent: selectAgent,
      onChange: index => showChange(state.trace.allEdits.findIndex(m => m.codeIndex === index)),
      ...(state.sessionId && globalThis.chrome?.runtime?.id && !state.model.chat?.some(codingRow) ? { importAside } : {}) });
  mountChatMask();
  mountTrace();
  applyTimelineLayout();
}

function mountTrace() {
  const present = !!state.model?.chat?.length;
  if (!present) {
    if (inspectorTab() === 'trace') closeInspector();
    $('#insTabTrace')?.remove();
    $('#insTrace').replaceChildren();
    state.trace = null;
    state.tl?.setProblems([]);
    return;
  }
  if (!state.trace) {
    $('#insTabSteps').insertAdjacentHTML('afterend', '<button type="button" role="tab" id="insTabTrace" data-ins="trace" aria-selected="false" aria-controls="insTrace" tabindex="-1">Trace</button>');
    state.trace = new TracePanel($('#insTrace'), textHtml, (step) => {
      setPlaying(false);
      if (step.tabId != null || step.codeIndex != null) setMode('director');
      if (step.codeIndex != null && !state.chat.isOpen) state.chat.toggle();
      state.pinned = step.tabId ?? null;
      state.stage.setPinned(state.pinned);
      seekChat(step.ts, step.codeIndex ?? step.chatIndex);
    }, selectAgent);
  }
  state.trace.setModel(state.blurOn ? privateModel(state.model, isPrivateUrl) : state.model);
  state.tl?.setProblems(state.trace.allFlags);
  state.trace.setTime(state.T);
}

// "Hide the conversation's words" for this recording (core/conversation.js maskChat): Studio, the video, the SOP and
// agents then show who spoke and when, not what was said. Saved on the recording; pressing it again shows them.
function mountChatMask() {
  const { chat, session } = state.model;
  const available = isExt && state.sessionId && chat?.length;
  for (const [button, key] of [[$('#convMask'), 'chatHidden'], [$('#codeMask'), 'codeHidden']]) {
    const code = key === 'codeHidden', hidden = session?.[key] === true;
    button.hidden = !available || (code && (session?.chatHidden || (!hidden && !chat.some(m => m.change))));
    button.setAttribute('aria-pressed', String(hidden));
    if (code) {
      button.textContent = hidden ? 'Show code' : 'Hide code';
      button.dataset.tip = button.textContent + ' in Studio, exports and agent reads';
    } else {
      button.innerHTML = icon(hidden ? 'eye' : 'eye-off', 16);
      button.setAttribute('aria-label', hidden ? 'Show the conversation text' : 'Hide the conversation text everywhere (Studio, video, SOP, agents)');
      button.dataset.tip = hidden ? 'Text hidden. Show it' : 'Hide all conversation text';
    }
    button.onclick = async () => {
      button.disabled = true;
      const r = await chrome.runtime.sendMessage({ cmd: 'session.' + key, id: state.sessionId, hidden: !hidden }).catch((e) => ({ error: String(e?.message || e) }));
      if (r && r.error) { button.disabled = false; toast('Could not change the conversation: ' + r.error, 'triangle-alert'); return; }
      location.reload();
    };
  }
}

// ---------- layout: timeline and filmstrip sizes (remembered in abxViewer.layout) ----------
// Defaults give the stage the window: the timeline is a compact scrubber (lanes on demand), the filmstrip compact.
const TL_MIN = 76, TL_DEFAULT = 216, TL_STEP = 26;
function readLayout(p) {
  const l = (p && p.layout) || {};
  return { tlOpen: !!l.tlOpen, tlH: Number.isFinite(l.tlH) ? l.tlH : TL_DEFAULT, stripOpen: l.stripOpen === true, stripH: Number.isFinite(l.stripH) ? l.stripH : null, panes: l.panes !== false, frame: l.frame === true };
}
function saveLayout() { savePrefs({ layout: { ...state.layout } }); }
const tlMax = () => Math.max(TL_MIN, Math.round(innerHeight * 0.5));
function applyTimelineLayout() {
  const L = state.layout, tl = $('#tl'), body = $('#tlBody');
  const h = Math.max(TL_MIN, Math.min(tlMax(), L.tlH));
  tl.classList.toggle('collapsed', !L.tlOpen);
  if (state.tl) state.tl.setCollapsed(!L.tlOpen);
  body.style.height = L.tlOpen ? Math.max(TL_MIN, h - ($('#tl .cut-bar')?.offsetHeight || 0)) + 'px' : '';
  const b = $('#tlToggle');
  b.setAttribute('aria-expanded', String(L.tlOpen));
  b.innerHTML = icon(L.tlOpen ? 'chevron-down' : 'chevron-up', 16) + (L.tlOpen ? 'Hide lanes' : state.tl?.cut ? 'Edit timeline' : 'Tab lanes');
  const g = $('#tlGrip');
  g.setAttribute('aria-valuenow', String(L.tlOpen ? Math.round((h / tlMax()) * 100) : 0));
  g.setAttribute('aria-valuetext', L.tlOpen ? `Tab lanes shown, ${h} pixels` : 'Compact scrubber');
}
function setTimelineOpen(open, save) { state.layout.tlOpen = open; applyTimelineLayout(); if (save) saveLayout(); }
function setTimelineHeight(h, save) {
  if (h < TL_MIN - 20) { state.layout.tlOpen = false; }
  else { state.layout.tlOpen = true; state.layout.tlH = Math.max(TL_MIN, Math.min(tlMax(), Math.round(h))); }
  applyTimelineLayout();
  if (save) saveLayout();
}
(function bindTimelineGrip() {
  const g = $('#tlGrip');
  let drag = null;
  g.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !state.model) return;
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, h: state.layout.tlOpen ? Math.min(tlMax(), state.layout.tlH) : 0 };
    document.body.classList.add('resizing');
  });
  g.addEventListener('pointermove', (e) => { if (drag) setTimelineHeight(drag.h + (drag.y - e.clientY), false); });
  const end = () => { if (!drag) return; drag = null; document.body.classList.remove('resizing'); saveLayout(); };
  g.addEventListener('pointerup', end);
  g.addEventListener('pointercancel', end);
  g.addEventListener('dblclick', () => { if (state.model) setTimelineOpen(!state.layout.tlOpen, true); });
  g.addEventListener('keydown', (e) => {
    const L = state.layout;
    if (!state.model) return;
    const cur = L.tlOpen ? Math.min(tlMax(), L.tlH) : 0;
    let h = null;
    if (e.key === 'ArrowUp') h = L.tlOpen ? cur + TL_STEP : Math.max(TL_MIN, Math.min(tlMax(), L.tlH));
    else if (e.key === 'ArrowDown') h = cur - TL_STEP;
    else if (e.key === 'Home') h = 0;
    else if (e.key === 'End') h = tlMax();
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setTimelineOpen(!L.tlOpen, true); return; }
    else return;
    e.preventDefault(); e.stopPropagation();
    setTimelineHeight(h, true);
  });
  $('#tlToggle').addEventListener('click', () => { if (state.model) setTimelineOpen(!state.layout.tlOpen, true); });
  addEventListener('resize', () => { if (state.layout.tlOpen) applyTimelineLayout(); });
})();

// ---------- clock ----------
let lastTick = performance.now();
let lastSync = 0;
// Diagnostics: frame rate and live-replayer counts every 5 s while playing (or exporting).
const fpsSample = { frames: 0, since: 0, worst: 0, last: 0, base: null };
function sampleFps(now) {
  if (!state.playing && !state.exporting) { fpsSample.since = 0; return; }
  if (!fpsSample.since) { Object.assign(fpsSample, { frames: 0, since: now, worst: 0, last: now, base: state.stage ? { ...state.stage.stats } : null }); return; }
  fpsSample.frames++;
  fpsSample.worst = Math.max(fpsSample.worst, now - fpsSample.last);
  fpsSample.last = now;
  const el = now - fpsSample.since;
  if (el < 5000) return;
  const st = state.stage;
  const tiles = st ? [...st.tiles.values()] : [];
  const stats = st ? st.stats : {}, base = fpsSample.base || {};
  const delta = (k) => (stats[k] || 0) - (base[k] || 0);
  // rebuilds: full page rebuilds in the window (rewinds are the ones caused by moving a replayer back in time)
  diagLog.log('viewer.fps', {
    fps: Math.round((fpsSample.frames * 1000 / el) * 10) / 10, worstFrameMs: Math.round(fpsSample.worst), live: tiles.filter((t) => t.r && t.tier === 'live').length,
    posters: tiles.filter((t) => t.r && t.tier === 'poster').length, replayers: tiles.filter((t) => t.r).length, tabs: state.model ? state.model.tabs.length : 0,
    mode: state.mode, speed: state.speed, exporting: !!state.exporting, blur: !!state.blurOn,
    rebuilds: delta('rebuilds'), rewinds: delta('rewinds'), created: delta('created'), dropped: delta('dropped'),
  });
  Object.assign(fpsSample, { frames: 0, since: now, worst: 0, last: now, base: st ? { ...st.stats } : null });
}

function tick(now) {
  if (state.disposed) return;
  tickFrame = requestAnimationFrame(tick);
  sampleFps(now);
  const m = state.model;
  // The export renders its own stage in its own window (viewer-export.js). Meanwhile the viewer's replayers are
  // released (memory: both stages at once passed 1.1 GB on the heavy fixture) until the user does something here.
  if (state.stage) {
    if (!state.exporting) suspended.touched = false;
    const want = !!state.exporting && !suspended.touched;
    if (want !== suspended.export) { suspended.export = want; syncSuspend(); }
  }
  if (!m) { lastTick = now; return; }
  // Up to 1 s per frame: replayers run on wall time, so a smaller cap after a slow frame put them ahead of the clock.
  const dt = Math.min(1000, now - lastTick);
  lastTick = now;
  if (!hasWindow(state.T)) { requestWindow(); render(false); return; }
  const end = Math.min(state.sel?.to ?? m.end, state.tl.cut?.end ?? m.end);
  if (state.playing) {
    state.T += dt * state.speed;
    if (state.skip && !state.stage.o.plain && !state.stage.monitor?.at(state.T)) {
      const local = state.replay ? state.stage.model.act : m.act;
      const i = upperBound(local, state.T);
      let prev = local[i - 1], next = local[i] || m.act[upperBound(m.act, state.T)];
      if (state.stage.task) {
        const j = upperBound(m.chat, state.T);
        if (m.chat[j - 1] && (!prev || prev.ts < m.chat[j - 1].ts)) prev = m.chat[j - 1];
        if (m.chat[j] && (!next || next.ts > m.chat[j].ts)) next = m.chat[j];
      }
      const said = state.stage.terminals.around(state.T);
      if (said.prev && (!prev || prev.ts < said.prev.ts)) prev = said.prev;
      if (said.next && (!next || next.ts > said.next.ts)) next = said.next;
      if (next && (!prev || state.T - prev.ts > 1500) && next.ts - state.T > 2500 / Math.min(state.speed, 2)) {
        const limit = state.stage.monitor?.spans.reduce((to, s) => s.from > state.T ? Math.min(to, s.from) : to, end);
        state.T = Math.min(limit ?? end, Math.max(state.T, next.ts - 700));
        if (hasWindow(state.T)) state.stage.seek(state.T);
      }
    }
    const next = state.tl.cut?.playback(state.T);
    if (next > state.T) {
      state.T = Math.min(end, next);
      if (hasWindow(state.T)) state.stage.seek(state.T);
    }
    if (state.T >= end) { state.T = end; setPlaying(false); }
  }
  if (!hasWindow(state.T)) { requestWindow(); render(false); return; }
  state.stage.frame(state.T, now);
  if (now - (tick.healthAt || 0) > 250) { tick.healthAt = now; renderLaneHealth(); renderNoteCard(); }
  syncScreenEditors();
  syncModeSwitch();
  // names or self identifiers learned from the replayed pages: re-render the chrome text (checked once a second)
  if (now - (tick.textAt || 0) > 1000) { tick.textAt = now; if (state.blurOn && textVersion() + ':' + state.blurOn !== textSeen) refreshText(); }
  if (state.privateView || tick.privateWas) { tick.privateWas = state.privateView; syncPrivate(); }
  render(false);
}

// Agent notes (kind 'note') show over the stage from their moment for as long as the video's note card would.
let noteKey = '';
function renderNoteCard() {
  const steps = state.model.steps;
  let note = null;
  for (let i = upperBound(steps, state.T) - 1; i >= 0 && state.T - steps[i].ts <= 6000; i--) {
    if (steps[i].kind === 'note') { note = steps[i]; break; }
  }
  const card = note && noteCard(studioWords(note, state.blurOn));
  const taskNote = card && /^task$/i.test(card.title) && state.model.chat?.some(m => m.role === 'person' && m.task);
  const show = !!card && !taskNote && !state.stage.o.plain && state.T - note.ts <= Math.max(4000, card.ms) && !state.stage.monitor?.at(state.T);
  const key = show ? `${note.ts}|${state.model.steps.indexOf(note)}|${textSeen}` : '';
  if (key === noteKey) return;
  noteKey = key;
  const box = $('#noteCard');
  box.hidden = !show;
  if (!show) return;
  box.querySelector('b').innerHTML = textHtml(card.title);
  box.querySelector('p').innerHTML = card.text ? textHtml(card.text) : '';
}

let flaggedLane = null;
function renderLaneHealth() {
  const stage = state.stage;
  const issue = tile => tileReplayIssue(tile, state.T,
    veilAt(stage.model, tile.tab, state.T), isPrivateUrl(urlAt(tile.tab, state.T)));
  let tile = stage.tiles.get(stage.mainId), reason = tile && issue(tile);
  if (!reason) {
    tile = [...stage.tiles.values()].find(t => t.visible && issue(t)) ||
      [...stage.tiles.values()].find(t => (t.tab.errorOnly || t.tab.emptyReplay) && ![t.tab.firstUrl, t.tab.url, ...t.tab.navs.map(n => n.url)].some(isPrivateUrl));
    reason = tile && (issue(tile) || (tile.tab.errorOnly ? 'failed-lane' : 'empty-lane'));
  }
  flaggedLane = reason ? tile.tab.tabId : null;
  const removed = state.removedLanes.size;
  const box = $('#laneHealth'), text = $('#laneHealthText');
  const failed = reason && (failedAt(tile.tab, state.T) || tile.tab.failed?.[0]);
  const message = ({
    'failed-lane': `${failedText(failed)} It isn’t selected by default for video.`,
    'failed-scene': `${failedText(failed)} This part is left out of the video and SOP by default.`,
    'empty-lane': 'No visible content was captured in this lane. It isn’t selected by default for video.',
    'empty-scene': 'This scene appears empty. Check the replay before exporting.',
    'blank-gap': 'The recorder reported a blank page here.',
    'missing-frame': 'No frame could be read at this point in the lane.',
    'black-scene': 'This scene has sustained black frames. Check whether that was intentional.',
    'styles-missing': STYLES_MISSING_TEXT,
  })[reason] || `${removed} ${removed === 1 ? 'lane' : 'lanes'} removed from this view and its exports. The recording is unchanged.`;
  const html = reason ? `<b>${textHtml(tile.tab.name || 'Lane')}</b> · ${esc(message)}` : esc(message);
  if (text.dataset.html !== html) { text.dataset.html = html; text.innerHTML = html; }
  const remove = $('#removeLane'), label = reason ? `Remove ${attrText(tile.tab.name || 'this lane')} from this view and its exports` : '';
  if (remove.getAttribute('aria-label') !== label) remove.setAttribute('aria-label', label);
  box.hidden = !reason && !removed;
  $('#removeLane').hidden = !reason || reason === 'styles-missing' || state.model.tabs.length <= 1;
  $('#restoreLanes').hidden = !removed;
}

// A whole-lane verdict from the full scan (indexed recordings, made when Export opens) reaches the open Studio too.
function markEmptyLanes(empty) {
  if (!empty.size || state.disposed || !state.stage) return;
  let changed = false;
  for (const m of [state.sourceModel, state.model, state.stageSource]) for (const t of m?.tabs || []) {
    if (empty.has(t.tabId) && !t.emptyReplay) { t.emptyReplay = true; changed = true; }
  }
  for (const tile of state.stage.tiles.values()) if (empty.has(tile.tab.tabId)) tile.tab.emptyReplay = true;
  if (changed) state.stage.setModel(excludeVideoLanes(state.stageSource, state.removedLanes));
}

function applyRemovedLanes(turn) {
  setPlaying(false);
  state.model = excludeVideoLanes(state.sourceModel, state.removedLanes);
  state.selectedMarker = -1;
  if (state.removedLanes.has(state.pinned)) {
    state.pinned = null;
    state.stage.setPinned(null);
  }
  dropPreview();
  state.stage.setOptions({ taskActions: indexedTaskActions() });
  state.stage.setModel(excludeVideoLanes(state.stageSource, state.removedLanes));
  state.stage.seek(state.T);
  state.tl.setModel(state.model);
  state.chat?.setModel(state.model);
  mountTrace();
  exportPane?.refresh({ lanes: true, turn });
  renderMeta();
  renderMarkerMenu();
  buildLog();
  render(true);
  renderLaneHealth();
}

$('#removeLane').onclick = () => {
  if (flaggedLane == null) return;
  const lane = flaggedLane;
  const name = state.model.tabs.find((t) => t.tabId === lane)?.name;
  state.removedLanes.add(lane);
  applyRemovedLanes();
  ($('#removeLane').hidden ? $('#restoreLanes') : $('#removeLane')).focus();
  const set = (gone) => { if (gone) state.removedLanes.add(lane); else state.removedLanes.delete(lane); applyRemovedLanes(); };
  undoable({ label: 'Remove lane', standalone: true, undo: () => set(false), redo: () => set(true) }, `Removed ${attrText(name || 'the lane')} from this view and its exports`, 'eye-off');
};
$('#restoreLanes').onclick = () => {
  state.removedLanes.clear();
  applyRemovedLanes();
  ($('#removeLane').hidden ? $('#export') : $('#removeLane')).focus();
};

// Replayers are released after the viewer has been hidden for HIDDEN_RELEASE_MS, and while an export runs until the
// viewer is used (a pointer press or a key in it brings them back).
const HIDDEN_RELEASE_MS = 60000;
const suspended = { hidden: false, export: false, touched: false, timer: 0 };
function syncSuspend() {
  const v = suspended.hidden || suspended.export || !!(state.replay?.range && state.model && !hasWindow(state.T));
  if (state.stage && state.stage.suspended !== v) state.stage.setSuspended(v);
}
for (const t of ['pointerdown', 'keydown']) addEventListener(t, () => { if (state.exporting && !suspended.touched) { suspended.touched = true; suspended.export = false; syncSuspend(); } }, true);
document.addEventListener('visibilitychange', () => {
  if (state.disposed) return;
  // A hidden or throttled page gets no frames: the gap is not a slow frame, so the fps window starts again.
  fpsSample.since = 0;
  clearTimeout(suspended.timer);
  if (document.hidden) suspended.timer = setTimeout(() => { suspended.hidden = true; syncSuspend(); dropPreview(); }, HIDDEN_RELEASE_MS);
  else if (suspended.hidden) { suspended.hidden = false; syncSuspend(); }
});

function render(force) {
  const m = state.model;
  $('#time').innerHTML = `<b>${fmtTimecode(state.T - m.start)}</b> / ${fmtTimecode(m.end - m.start)}`;
  const selected = state.selectedMarker;
  const si = selected >= 0 && m.steps[selected]?.ts === state.T ? selected : upperBound(m.steps, state.T) - 1;
  state.tl.setTime(state.T, state.playing, si);
  state.chat?.setTime(state.T);
  state.trace?.setTime(state.T);
  state.tl.setActiveTab(state.mode === 'director' ? state.stage.mainId : null);
  // the step list's current row: tab switches are not listed, so the step before one stays current
  let ls = si;
  while (ls >= 0 && unlisted(m.steps[ls])) ls--;
  if (ls !== state.curStep || force) {
    state.curStep = ls;
    if (stepWindow) {
      const i = stepWindow.byStep.get(ls);
      if (i != null && (state.playing || force)) scrollLogRow(i);
      paintLogWindow();
      logEl.querySelector('.cur')?.classList.remove('cur');
      logEl.querySelector(`[data-i="${ls}"]`)?.classList.add('cur');
      return;
    }
    const prev = $('#log li.cur'); if (prev) prev.classList.remove('cur');
    const li = $(`#log li[data-i="${ls}"]`);
    if (li) { li.classList.add('cur'); if (state.playing || force) li.scrollIntoView({ block: 'nearest' }); }
  }
}

function setPlaying(p) {
  const m = state.model;
  if (!m) return;
  if (p) {
    state.selectedMarker = -1;
    atInitialTime = false;
    const end = Math.min(state.sel?.to ?? m.end, state.tl.cut?.end ?? m.end);
    if (state.T >= end - 50) { state.T = state.sel?.from ?? state.tl.cut?.start ?? m.playStart; if (hasWindow(state.T)) state.stage.seek(state.T); }
  }
  state.playing = p;
  if (requestWindow()) state.stage.setPlaying(p, state.T);
  renderPlay();
}

function seek(t, scrub, markerIndex = -1) {
  const m = state.model;
  if (!m) return;
  atInitialTime = false;
  state.selectedMarker = markerIndex;
  state.T = Math.max(m.start, Math.min(m.end, t));
  if (state.replay) state.replay.failed = null;
  if (!requestWindow()) { render(true); return; }
  const now = performance.now();
  if (!scrub || now - lastSync > 120) { lastSync = now; state.stage.seek(state.T, { exact: !scrub }); }
  else state.stage.T = state.T;
  render(true);
}

// Studio's "Import the task chat from Aside…" (docs/CONVERSATION.md): the worker asks the bridge, whose own window
// lets the person pick the task and say yes; the recording then reloads with the new messages.
async function importAside() {
  const id = state.sessionId;
  if (!id) return;
  toast('Offview\'s window is asking which Aside task. Answer it within 60 seconds.', 'message-square');
  const r = await chrome.runtime.sendMessage({ cmd: 'aside.import', id }).catch((e) => ({ state: 'failed', reason: String(e?.message || e) }));
  if (state.sessionId !== id) return;
  if (r?.state === 'done') {
    toast(!r.found ? 'That Aside task has no chat in this recording, only Aside\'s own events. Nothing was added.' : r.added ? 'Added ' + r.added + (r.added === 1 ? ' message' : ' messages') + ' from the Aside task' + (r.duplicates ? ' (' + r.duplicates + ' already there)' : '') : 'Nothing new: the recording already has these messages', 'check');
    if (r.added) location.reload();
  } else toast(r?.reason || 'Nothing was imported.', r?.code === 'denied' || r?.code === 'expired' ? 'x' : 'triangle-alert');
}

function jumpToStep(s) {
  state.pinned = null; state.stage.setPinned(null);
  if (s.kind === 'marker') seek(s.ts, false, state.model.steps.indexOf(s));
  else seek(s.ts + 250, false);
}

// The chat in a column beside the work. A pinned chat page would leave no work to show beside it.
function chatBeside() {
  const { stage } = state;
  if (state.pinned != null && state.pinned === stage.talk?.tabId) { state.pinned = null; stage.setPinned(null); }
  stage.setBeside(!stage.beside);
}

function pin(tabId) {
  state.pinned = state.pinned === tabId && state.mode !== 'grid' ? null : tabId;
  state.stage.setPinned(state.pinned);
}

function setMode(m, quiet) {
  m = validMode(m) || 'director';
  state.mode = m;
  if (state.stage) state.stage.setMode(m);
  // The Task view holds the conversation itself: Studio's own pane steps aside and comes back after it.
  if (state.chat) {
    if (m === 'task' && state.chat.isOpen) { state.chatAside = true; state.chat.setOpen(false, false); }
    else if (m !== 'task' && state.chatAside) { state.chatAside = false; state.chat.setOpen(true, false); }
  }
  if (m === 'grid' && state.stage) { state.pinned = null; state.stage.setPinned(null); }
  syncModeSwitch();
  if (!quiet) { try { sessionStorage.setItem(MODE_KEY, m); } catch (e) { /* storage blocked */ } }
}
// The Director/Grid switch always shows the mode the stage is really in (read back from the stage).
function syncModeSwitch() {
  const m = (state.stage && state.stage.mode) || state.mode;
  for (const [id, v] of [['#mDirector', 'director'], ['#mGrid', 'grid'], ['#mTask', 'task']]) {
    const b = $(id);
    if (b && b.getAttribute('aria-pressed') !== String(m === v)) b.setAttribute('aria-pressed', String(m === v));
  }
}

function setSpeed(s, quiet) {
  state.speed = s;
  state.stage.setSpeed(s);
  $('#speed').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.s) === s)));
  if (!quiet) savePrefs({ speed: s });
}

function renderPlay() {
  $('#play').innerHTML = icon(state.playing ? 'pause' : 'play', 16);
  $('#play').setAttribute('aria-label', state.playing ? 'Pause (Space)' : 'Play (Space)');
}

function renderSel() {
  const s = state.sel, m = state.model;
  const trim = state.sessionId && !state.trimRetry?.partial ? `<button type="button" class="btn btn-ghost btn-sm" id="trimSel"${pendingTrim ? ' disabled' : ''}>${icon('scissors', 16)}${pendingTrim ? 'Trimming…' : 'Trim to selection'}</button>` : '';
  $('#selInfo').innerHTML = s ? `<span class="badge badge-accent" aria-label="Selection from ${fmtTime(s.from - m.start)} to ${fmtTime(s.to - m.start)}">${fmtTime(s.from - m.start)} → ${fmtTime(s.to - m.start)}</span><span class="mono" aria-label="length">${fmtTime(s.to - s.from)}</span><button class="btn btn-ghost btn-sm" id="exportSel" data-tip="Export this range (E)" data-tip-pos="top">${icon('film', 16)}Export range</button>${trim}<button class="btn btn-ghost btn-sm" id="clearSel" data-tip="Clear (Esc)" data-tip-pos="top">Clear</button>` : '';
  const c = $('#clearSel'); if (c) c.onclick = () => state.tl.setSelection(null);
  const x = $('#exportSel'); if (x) x.onclick = () => openExport(null, { range: 'sel' });
  const t = $('#trimSel'); if (t) t.onclick = () => openTrim();
}

function validTrimRange(r) {
  return Number.isFinite(r?.from) && Number.isFinite(r?.to) && r.to > r.from;
}

function initTrim() {
  if (!state.sessionId) return;
  const pending = state.model.session?.pendingScreenTrim;
  const last = history.state?.studioTrim;
  if (validTrimRange(pending)) {
    state.trimRetry = { range: { from: pending.from, to: pending.to }, partial: true, error: last?.id === state.sessionId ? last.error : null };
    renderTrimRecovery();
  } else if (last?.id === state.sessionId && validTrimRange(last.unknownRange)) {
    state.trimRetry = { range: last.unknownRange, partial: false, error: last.error };
    renderTrimRecovery();
  }
  if (last?.id === state.sessionId) {
    try { history.replaceState({ ...history.state, studioTrim: null }, ''); } catch (e) {}
    if (Number.isFinite(last.freedBytes)) toast(last.freedBytes > 0 ? `Recording trimmed · ${fmtBytes(last.freedBytes)} freed` : 'Recording trimmed');
  }
}

function trimRecoveryMessage(retry) {
  const message = retry.partial
    ? 'Trim incomplete. Part of the recording was already trimmed. Retry to finish using the same range.'
    : 'Could not complete the trim. Retry to use the same range.';
  return retry.error ? `${message} ${retry.error}` : message;
}

function renderTrimRecovery() {
  const retry = state.trimRetry;
  $('#trimRecovery').classList.toggle('hidden', !retry);
  $('#trimRecoveryStatus').textContent = retry ? trimRecoveryMessage(retry) : '';
}

let trimRange, trimming = false;

// Trim to selection asks nothing first: it waits TRIM_UNDO_MS behind a toast with Undo (Cmd/Ctrl+Z), and only then
// trims the stored recording (which frees its bytes and cannot be reversed afterwards). Closing Studio inside the
// window keeps the whole recording. A retry runs at once.
const TRIM_UNDO_MS = 8000;
function openTrim(retry = false) {
  const d = $('#trimDialog');
  if (!state.sessionId || d.open || trimming || pendingTrim || (!retry && state.trimRetry?.partial)) return;
  if (state.exporting || state.preparingExport) { toast('Wait for the export to finish before trimming.', 'triangle-alert'); return; }
  const range = retry ? state.trimRetry?.range : state.sel;
  if (!validTrimRange(range)) return;
  if (state.stage) setPlaying(false);
  if (!retry) { scheduleTrim({ from: range.from, to: range.to }); return; }
  runTrim(range, true);
}
function scheduleTrim(range) {
  const start = state.model.start;
  const span = `${fmtTimecode(range.from - start)}–${fmtTimecode(range.to - start)}`;
  const entry = {
    label: 'Trim', standalone: true, ms: state.trimUndoMs ?? TRIM_UNDO_MS,
    alive: () => pendingTrim === entry,
    undo: () => { pendingTrim = null; renderSel(); },
    // the toast's own clock decides: it holds while the pointer or focus is on it
    onExpire: () => {
      if (pendingTrim !== entry || state.disposed) return;
      pendingTrim = null;
      undoStack.drop(entry);
      if (state.exporting || state.preparingExport || exportPane || document.querySelector('dialog[open]:not([hidden] dialog)')) { cancelPendingTrim(); return; }
      runTrim(range, false);
    },
  };
  pendingTrim = entry;
  renderSel();
  undoable(entry, `Trimming to ${span}. The rest is removed from this computer when this closes.`, 'scissors');
}
// An export (or anything else that takes over the page) cancels a trim still in its Undo window.
function cancelPendingTrim() {
  const entry = pendingTrim;
  pendingTrim = null;
  if (entry) { undoStack.drop(entry); entry.toast?.close(); }
  renderSel();
  if (!state.disposed) toast('Trim cancelled. Nothing was removed.', 'info');
}
function runTrim(range, retry) {
  const d = $('#trimDialog');
  if (d.open || trimming) return;
  trimRange = { from: range.from, to: range.to };
  $('#trimTitle').textContent = retry ? 'Retry trim' : 'Trimming';
  const start = state.model.start;
  $('#trimDescription').textContent = retry ? 'This retry uses the same range.'
    : `Keeping ${fmtTimecode(range.from - start)} to ${fmtTimecode(range.to - start)} in Studio and video or SOP exports. The raw Library JSON can still contain data outside this range.`;
  $('#trimStatus').textContent = '';
  $('#trimCancel').textContent = 'Cancel';
  $('#trimConfirm').textContent = retry ? 'Retry trim' : 'Trim to selection';
  d.showModal();
  return submitTrim();
}

async function submitTrim() {
  if (trimming || !$('#trimDialog').open || !trimRange) return;
  deferredVideo?.cancel();
  const range = trimRange, id = state.sessionId;
  const confirm = $('#trimConfirm'), cancel = $('#trimCancel'), status = $('#trimStatus');
  trimming = confirm.disabled = cancel.disabled = true;
  status.textContent = 'Trimming recording…';
  let result, unknown = false;
  try { result = await chrome.runtime.sendMessage({ cmd: 'session.trim', id, range }); }
  catch (e) { unknown = true; }
  if (state.disposed) return;
  const success = !result?.error && !result?.partial && Number.isFinite(result?.freedBytes);
  const partial = result?.partial === true;
  unknown ||= result == null;
  if (success || partial || unknown) {
    status.textContent = success ? 'Trim complete. Reloading replay…' : 'Reloading replay to check the trim…';
    const next = success ? { freedBytes: result.freedBytes } : partial ? { error: result.error } : {
      error: 'Studio could not confirm the result.', unknownRange: range,
    };
    try { history.replaceState({ ...history.state, studioTrim: { id, ...next } }, ''); } catch (e) {}
    location.reload();
    return;
  }
  state.trimRetry = { range, partial: state.trimRetry?.partial === true, error: result?.error };
  renderTrimRecovery();
  if (state.trimRetry.partial) renderSel();
  $('#trimTitle').textContent = 'Retry trim';
  $('#trimDescription').textContent = 'This retry uses the same range.';
  status.textContent = trimRecoveryMessage(state.trimRetry);
  confirm.textContent = 'Retry trim';
  cancel.textContent = 'Close';
  trimming = confirm.disabled = cancel.disabled = false;
  cancel.focus();
}

$('#trimRetry').onclick = () => openTrim(true);
$('#trimConfirm').onclick = submitTrim;
$('#trimCancel').onclick = () => $('#trimDialog').close();
$('#trimDialog').addEventListener('cancel', (e) => { if (trimming) e.preventDefault(); });
$('#trimDialog').addEventListener('close', () => { if (state.trimRetry) $('#trimRetry').focus(); });

// ---------- accounting ----------
function accountingText() {
  const a = state.model && state.model.accounting;
  if (!a) return '';
  const missing = a.registered - a.captured;
  const failed = [
    a.uncaptured && `${a.uncaptured} ${a.uncaptured === 1 ? 'tab' : 'tabs'} could not start or resume capture.`,
    a.interruptions?.length && 'The recorder observed an attachment failure. This recording may be incomplete.',
  ].filter(Boolean).join(' ');
  if (missing <= 0) return failed;
  const parts = [];
  if (a.frozen) parts.push(`${a.frozen} frozen by the browser`);
  if (a.discarded) parts.push(`${a.discarded} discarded`);
  if (a.excluded) parts.push(`${a.excluded} excluded by you`);
  if (a.unsupported) parts.push(`${a.unsupported} not web pages`);
  if (a.closedEarly) parts.push(`${a.closedEarly} closed before recording could start`);
  if (a.stoppedEarly) parts.push(`${a.stoppedEarly} not reached before the recording stopped`);
  if (a.empty) parts.push(`${a.empty} without a recorded reason`);
  return `${missing} of ${a.registered} tabs captured nothing${parts.length ? ': ' + parts.join(', ') : ''}.${failed ? ' ' + failed : ''}`;
}
function renderAccounting() {
  const a = state.model.accounting;
  const b = $('#accounting');
  const capture = modelWindowReceipt(state.model);
  const warning = capture && capture.coverage !== 'recorded';
  const missing = a.registered - a.captured;
  const interrupted = a.interruptions?.length || a.uncaptured;
  const hasBreak = state.model.tabs.some(t => t.life.length);
  const aside = studioAsideNotice(state.model.session.asideReport);
  const alert = warning || interrupted || missing || hasBreak || aside;
  b.classList.toggle('hidden', !alert && !capture);
  const label = warning ? (capture.coverage === 'missing' ? 'No window video' : 'Check window video')
    : interrupted ? 'Capture interrupted' : missing ? `${missing} not captured` : hasBreak ? 'Capture gaps' : aside ? 'Check Aside task' : 'Recording sources';
  b.innerHTML = icon(alert ? 'triangle-alert' : 'layers', 16) + label;
  b.classList.toggle('has-gaps', !!alert);
  b.onclick = () => { renderSources(); $('#accPop').showModal(); };
}

function renderSources() {
  const m = state.model, a = m.accounting;
  const origin = m.start || m.session.startedAt;
  const names = new Map(m.tabs.map((t, i) => [t.tabId, `Tab ${i + 1} · ${textHtml(t.name)}`]));
  for (const u of m.uncaptured || []) if (u.reason) names.set(u.tabId, textHtml(u.name));
  const name = id => names.get(id) || 'Non-replayable tab';
  const row = (label, value) => `<li><span>${label}</span><b>${value}</b></li>`;
  const interval = (from, to) => `${fmtTimecode(from - origin)} – ${to == null ? 'no recovery observed' : fmtTimecode(to - origin)}`;
  const gaps = (a.interruptions || []).flatMap(({ tabId, gaps }) => gaps.map(({ from, to }) =>
    row(`${name(tabId)}<small>Attachment interrupted</small>`, interval(from, to))));
  const reasons = { gap: 'Recorder buffer gap', frozen: 'Frozen by browser', discarded: 'Discarded by browser', covered: COVERED_LABEL };
  for (const t of m.tabs) for (const span of t.life) {
    const windowGap = span.reason === 'identity' ? 'Waiting for window confirmation' : 'Window minimized';
    if (reasons[span.kind]) gaps.push(row(`${name(t.tabId)}<small>${t.kind === 'screen' && span.kind === 'gap' ? windowGap : reasons[span.kind]}</small>`, interval(span.t0, span.t1)));
  }
  const counts = [['Could not start or resume capture', a.uncaptured], ['Frozen before capture', a.frozen],
    ['Discarded before capture', a.discarded], ['Excluded sites', a.excluded], ['Not web pages', a.unsupported],
    ['Closed before recording could start', a.closedEarly], ['Recording stopped before the tab was recorded', a.stoppedEarly], ['No replay captured', a.empty]];
  const starter = m.session.startedBy;
  const aside = studioAsideNotice(m.session.asideReport);
  const capture = modelWindowReceipt(m);
  const frames = l => `${l.frames} saved frame${l.frames === 1 ? '' : 's'}${l.lastFrameAt ? ` · last at ${fmtTimecode(l.lastFrameAt - origin)}` : ''}${l.gaps ? ` · gaps: ${l.gaps}` : ''}`;
  $('#sourcesBody').innerHTML = `<p>${starter ? `Started by agent${starter.agent ? ` · ${textHtml(starter.agent)}` : ''}` : 'Recording starter not identified'}</p>
    ${capture ? `<section><h3>${capture.message}</h3><p>${capture.action}</p><ul>
      ${starter.screen === 'window' ? row('Browser window', frames(capture)) : ''}
      ${(capture.appRequests || starter.screen === 'app') && !capture.apps.length ? row('App window', 'No frames saved') : ''}
      ${capture.apps.map((l, i) => row(`App window ${i + 1}`, frames(l))).join('')}</ul></section>` : ''}
    ${aside ? `<section><h3>Aside task</h3><p>${textHtml(aside)}</p></section>` : ''}
    <section><h3>Recorded gaps</h3>${gaps.length ? `<p>Activity may be missing during these intervals.</p><ul>${gaps.join('')}</ul>` :
      (capture && capture.coverage !== 'recorded' ? '<p>Missing footage may have no recorded interval.</p>' : '<p>No gap interval reported. Older recordings may not track interruptions.</p>')}</section>
    ${m.tabs.some(t => t.video) ? `<section><h3>Tab pictures</h3><p>At every other time a tab shows its rebuilt page. With blur on, all of it does.</p><ul>${m.tabs.filter(t => t.video).flatMap(t =>
      t.video.parts.map(p => row(`${name(t.tabId)}<small>${esc(partLabel(p))}</small>`, interval(p.from, p.to)))).join('')}</ul></section>` : ''}
    <section><h3>Replay captured · ${a.captured} of ${a.registered} tabs</h3><ul>
    ${m.tabs.map(t => row(name(t.tabId), t.kind === 'screen' && !t.screen.frames ? 'No frames saved' : t.idle ? 'No interaction observed' : 'Replay available')).join('')}
    ${(m.uncaptured || []).filter(u => u.reason).map(u => `<li data-uncaptured="${u.reason}"><span>${textHtml(u.name)}<small>${textHtml(u.label)}</small></span><b>Not captured</b></li>`).join('')}
    ${counts.filter(([, n]) => n).map(([label, n]) => row(label, n)).join('')}</ul></section>`;
}
$('#accPop').addEventListener('close', () => $('#sourcesBody').replaceChildren());

let renderedMarks;
function renderMarkerMenu() {
  const menu = $('#markerJump'), marks = state.tl?.agentMarks || [];
  menu.hidden = !marks.length;
  menu.querySelector('summary').textContent = `Agent markers (${marks.length})`;
  const list = menu.querySelector('ul');
  if (renderedMarks !== marks) {
    list.innerHTML = marks.map(({ s, i }) =>
      `<li><button type="button" data-i="${i}"><time>${fmtTime(s.ts - state.model.start)}</time><span></span></button></li>`).join('');
    renderedMarks = marks;
  }
  marks.forEach(({ s }, i) => {
    list.children[i].querySelector('button > span').innerHTML = textHtml(stepText(s)) + (s.agent ? ` · ${textHtml(s.agent)}` : '');
  });
}
$('#markerJump').onclick = e => {
  const item = e.target.closest('button[data-i]');
  if (!item) return;
  jumpToStep(state.model.steps[Number(item.dataset.i)]);
  const menu = e.currentTarget;
  menu.open = false;
  menu.querySelector('summary').focus();
};

// ---------- step log ----------
const KIND_ICON = { marker: 'bookmark', click: 'mouse-pointer-click', select: 'list', type: 'text-cursor-input', key: 'corner-down-left', nav: 'navigation', spa: 'navigation', focus: 'app-window', open: 'plus', close: 'x', frozen: 'snowflake', resumed: 'snowflake', discarded: 'snowflake', restored: 'refresh-cw', excluded: 'ban', gap: 'triangle-alert', note: 'file-text', loaderror: 'triangle-alert' };
const LOG_ROW = 42, LOG_WINDOW_AT = 250, LOG_OVERSCAN = 8;
const logEl = $('#log');
let stepWindow = null;

function paintLogWindow(force = false) {
  const w = stepWindow;
  if (!w) return;
  const top = Math.min(logEl.scrollTop, Math.max(0, w.entries.length * LOG_ROW - logEl.clientHeight));
  const first = Math.max(0, Math.floor(top / LOG_ROW) - LOG_OVERSCAN);
  const end = Math.min(w.entries.length, Math.ceil((top + logEl.clientHeight) / LOG_ROW) + LOG_OVERSCAN);
  if (!force && first === w.first && end === w.end) return;
  w.first = first; w.end = end;
  const spacer = (rows) => rows ? `<li class="log-spacer" aria-hidden="true" style="height:${rows * LOG_ROW}px"></li>` : '';
  logEl.innerHTML = spacer(first) + w.entries.slice(first, end).map((item, i) => w.row(item, first + i)).join('') + spacer(w.entries.length - end);
  if (w.query) markMatches(logEl, w.query);
}

function scrollLogRow(i) {
  const top = 6 + LOG_ROW * i, bottom = top + LOG_ROW;
  if (top < logEl.scrollTop) logEl.scrollTop = top;
  else if (bottom > logEl.scrollTop + logEl.clientHeight) logEl.scrollTop = bottom - logEl.clientHeight;
}

logEl.addEventListener('scroll', () => paintLogWindow(), { passive: true });
new ResizeObserver(() => paintLogWindow()).observe(logEl);

function stepHtml(s) {
  const p = stepParts(s);
  if (p.target) return `<span class="v">${textHtml(p.verb)}</span> <b>${textHtml(p.target)}</b>${p.rest ? ' <span class="v">' + textHtml(p.rest) + '</span>' : ''}`;
  return textHtml(stepText(studioWords(s, state.blurOn)));
}

function buildLog() {
  const m = state.model;
  const q = state.query.trim().toLowerCase();
  const tabs = new Map(m.tabs.map((t) => [t.tabId, t]));
  const match = (s) => !q || stepText(s).toLowerCase().includes(q) || (tabs.get(s.tabId) || {}).name?.toLowerCase().includes(q);
  const items = m.steps.map((s, i) => ({ s, i })).filter((x) => !unlisted(x.s) && match(x.s));
  const major = m.steps.filter((s) => !isMinorStep(s)).length;
  const shownMajor = items.filter((x) => !isMinorStep(x.s)).length;
  $('#stepCount').textContent = !major ? '' : q ? `· ${shownMajor} of ${major}` : `· ${major}`;
  $('#stepCount').title = 'New tabs are listed but not counted; tab switches show as lane changes on the timeline';
  $('#stepClear').hidden = !state.query;
  const row = ({ s, i }, entryIndex) => {
    const t = tabs.get(s.tabId);
    const minor = isMinorStep(s);
    const cur = i === state.curStep ? ' cur' : '';
    const kb = entryIndex != null && entryIndex === stepWindow?.kb ? ' kb' : '';
    return `<li data-i="${i}" class="${minor ? 'minor' : ''}${s.kind === 'frozen' || s.kind === 'discarded' ? ' frozen' : ''}${s.kind === 'note' ? ' note' : ''}${cur}${kb}" role="option" aria-label="${esc(attrText(stepText(s)))}, ${t ? esc(attrText(t.name)) : ''}, ${fmtTime(s.ts - m.start)}"><span class="t">${fmtTime(s.ts - m.start)}</span><span class="k">${icon(KIND_ICON[s.kind] || 'circle-dot', 16)}</span><span class="l">${stepHtml(s)}</span><span>${t ? faviconHtml(t) : ''}</span></li>`;
  };
  let entries = items;
  if (state.group === 'tab' && items.length) {
    const byTab = new Map();
    for (const item of items) {
      const list = byTab.get(item.s.tabId) || [];
      list.push(item);
      byTab.set(item.s.tabId, list);
    }
    entries = [];
    for (const t of m.tabs) {
      const its = byTab.get(t.tabId);
      if (!its?.length) continue;
      const open = !state.collapsed.has(t.tabId);
      entries.push({ group: t, open, count: its.filter((x) => !isMinorStep(x.s)).length });
      if (open) for (const item of its) entries.push(item);
    }
  }
  const entry = (item, i) => {
    if (!item.group) return row(item, i);
    const t = item.group;
    return `<li class="grp" data-g="${t.tabId}" aria-expanded="${item.open}" role="button" tabindex="-1">${faviconHtml(t)}<span>${textHtml(t.name)}</span><span class="n">${item.count}</span>${icon('chevron-down', 16, 'chev')}</li>`;
  };
  const virtual = entries.length > LOG_WINDOW_AT;
  logEl.classList.toggle('grouped', state.group === 'tab');
  logEl.classList.toggle('windowed', virtual);
  if (virtual) {
    const byStep = new Map();
    entries.forEach((item, i) => { if (!item.group) byStep.set(item.i, i); });
    stepWindow = { entries, byStep, row: entry, kb: -1, query: q };
    paintLogWindow(true);
  } else {
    stepWindow = null;
    logEl.innerHTML = entries.length ? entries.map((item) => entry(item)).join('')
      : q ? `<li class="none"><b>No steps match “${esc(state.query.trim())}”</b><span>Search looks at what each step did and the page it was on.</span><button type="button" class="btn btn-sm" data-clear-search>Clear search</button></li>`
        : '<li class="none"><b>No steps in this recording</b><span>Clicks, typing and page visits show here as steps. Click one to jump the replay to it.</span></li>';
    if (q) markMatches(logEl, q);
  }
  state.curStep = -2;
  render(true);
}

function markMatches(root, q) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement.closest('.l') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
  const hits = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.toLowerCase().includes(q)) hits.push(n);
  for (const n of hits) {
    const frag = document.createDocumentFragment();
    let rest = n.nodeValue;
    for (let i = rest.toLowerCase().indexOf(q); i >= 0; i = rest.toLowerCase().indexOf(q)) {
      frag.append(rest.slice(0, i));
      const mk = document.createElement('mark'); mk.textContent = rest.slice(i, i + q.length); frag.append(mk);
      rest = rest.slice(i + q.length);
    }
    frag.append(rest);
    n.replaceWith(frag);
  }
}

function clearSearch() { $('#stepSearch').value = ''; state.query = ''; buildLog(); $('#stepSearch').focus(); }
$('#stepClear').addEventListener('click', clearSearch);

$('#log').addEventListener('click', (e) => {
  if (e.target.closest('[data-clear-search]')) { clearSearch(); return; }
  const g = e.target.closest('.grp');
  if (g) { const id = Number(g.dataset.g); if (state.collapsed.has(id)) state.collapsed.delete(id); else state.collapsed.add(id); buildLog(); return; }
  const li = e.target.closest('li[data-i]');
  if (li) jumpToStep(state.model.steps[Number(li.dataset.i)]);
  if (li && e.detail > 0 && !$('#log').querySelector('li.kb')) $('#log').blur();
});
$('#log').addEventListener('keydown', (e) => {
  if (stepWindow) {
    const w = stepWindow;
    if (e.key === 'Enter' && w.entries[w.kb]?.s) { e.preventDefault(); jumpToStep(w.entries[w.kb].s); }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault(); e.stopPropagation();
    const d = e.key === 'ArrowDown' ? 1 : -1;
    let i = w.kb < 0 ? (d > 0 ? w.first : w.end - 1) : w.kb + d;
    while (w.entries[i]?.group) i += d;
    if (w.entries[i]?.s) { w.kb = i; scrollLogRow(i); paintLogWindow(true); }
    return;
  }
  const lis = [...$('#log').querySelectorAll('li[data-i]')];
  if (!lis.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); e.stopPropagation();
    state.kbIndex = Math.max(0, Math.min(lis.length - 1, state.kbIndex + (e.key === 'ArrowDown' ? 1 : -1)));
    lis.forEach((l, i) => l.classList.toggle('kb', i === state.kbIndex));
    lis[state.kbIndex].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && lis[state.kbIndex]) { e.preventDefault(); jumpToStep(state.model.steps[Number(lis[state.kbIndex].dataset.i)]); }
});
$('#log').addEventListener('blur', () => {
  if (stepWindow) stepWindow.kb = -1;
  logEl.querySelectorAll('.kb').forEach((l) => l.classList.remove('kb'));
});
$('#stepSearch').addEventListener('input', (e) => { state.query = e.target.value; buildLog(); });
$('#gTime').onclick = () => { state.group = 'time'; $('#gTime').setAttribute('aria-pressed', 'true'); $('#gTab').setAttribute('aria-pressed', 'false'); savePrefs({ group: 'time' }); buildLog(); };
$('#gTab').onclick = () => { state.group = 'tab'; $('#gTab').setAttribute('aria-pressed', 'true'); $('#gTime').setAttribute('aria-pressed', 'false'); savePrefs({ group: 'tab' }); buildLog(); };

// ---------- controls ----------
$('#play').onclick = () => setPlaying(!state.playing);
$('#mDirector').onclick = () => setMode('director');
$('#mGrid').onclick = () => setMode('grid');
$('#mTask').onclick = () => setMode('task');
$('#speed').addEventListener('click', (e) => { const b = e.target.closest('button[data-s]'); if (b) setSpeed(Number(b.dataset.s)); });
$('#skip').onchange = (e) => { state.skip = e.target.checked; savePrefs({ skip: state.skip }); };
$('#camera').onchange = (e) => { state.camera = e.target.checked; state.stage.setOptions({ camera: state.camera }); savePrefs({ camera: state.camera, export: { ...state.prefs.export, camera: state.camera } }); syncStyle(); exportPane?.refresh(); };
$('#trail').onchange = (e) => { state.trail = e.target.checked; state.stage.setOptions({ trail: state.trail }); savePrefs({ trail: state.trail, export: { ...state.prefs.export, trail: state.trail } }); syncStyle(); exportPane?.refresh(); };
$('#aspect').addEventListener('click', (e) => { const b = e.target.closest('button[data-f]'); if (b) setAspect(b.dataset.f); });

// ---------- export frame ----------
// Director can draw the replay inside the video's own frame (stage/stage.js layoutFrame, core/export-frame.js): the
// shape, captions bar, camera zoom and cursor trail come from the export settings, so what Studio shows is what
// exports. While a person watches, the page keeps its full size (the frame is off); it turns on by itself while
// the inspector's Export or Style tab is open, and whenever the person picks a shape in the header or "Show the
// export frame" in the command menu (remembered). The camera and trail switches in the transport and the Style tab
// change the same two settings.
const FRAME_NOTE = `What you see is what exports<span aria-hidden="true"> · <span class="kbd">Space</span>play · <span class="kbd">J</span><span class="kbd">K</span><span class="kbd">L</span>shuttle · <span class="kbd">${MOD_K.join(IS_MAC ? '' : ' ')}</span>commands</span>`;
function exportFrame() {
  if (panesOpen() && inspectorTab() === 'export' && exportPane?.kind === 'handoff') return null;
  const live = inspectorFrame();
  if (live) return live;
  if (!state.layout?.frame) return null;
  const x = state.prefs?.export || {};
  return { format: x.format === '9x16' ? '9x16' : '16x9', captions: x.captions !== false };
}
// While the Export or Style tab is open the stage shows the video they set up. Both tabs save the shape and the
// captions bar at once, so this reads the saved settings; an SOP is landscape screenshots without captions.
function inspectorFrame() {
  const tab = panesOpen() && inspectorTab();
  if (tab !== 'export' && tab !== 'style') return null;
  const x = state.prefs?.export || {};
  if (tab === 'export' && exportPane?.kind === 'sop') return { format: '16x9', captions: false };
  if (tab === 'export' && exportPane?.plain) return { format: '16x9', captions: false, plain: true };
  return { format: x.format === '9x16' ? '9x16' : '16x9', captions: x.captions !== false };
}
// The camera zoom and cursor trail the stage draws: the saved export settings (the transport and the Style tab both
// write them).
function exportMotion() {
  const x = state.prefs?.export || {};
  return { camera: x.camera ?? (state.prefs?.camera !== false), trail: x.trail ?? (state.prefs?.trail !== false) };
}
function syncFrame() {
  syncStyle();
  const f = exportFrame(), x = state.prefs?.export || {};
  const format = !f?.plain && x.format === '9x16' ? '9x16' : '16x9';
  for (const b of document.querySelectorAll('#aspect button')) {
    b.disabled = !!f?.plain;
    b.setAttribute('aria-pressed', String(b.dataset.f === format));
  }
  if (!state.stage) return;
  const cur = state.stage.o.frame;
  if (!f !== !cur || (f && (cur.format !== f.format || cur.captions !== f.captions || !!state.stage.o.plain !== !!f.plain))) state.stage.setFrame(f);
  const { camera, trail } = exportMotion();
  if (camera !== state.camera || trail !== state.trail) {
    state.camera = camera; state.trail = trail;
    $('#camera').checked = camera; $('#trail').checked = trail;
    state.stage.setOptions({ camera, trail });
  }
  for (const id of ['skip', 'camera', 'trail']) {
    const input = $('#' + id);
    input.disabled = !!f?.plain;
    input.checked = !f?.plain && state[id];
  }
}
function setAspect(format) {
  setExportFormat(format);
  exportPane?.refresh();
  if (!state.layout.frame) setFrameShown(true);
  if (state.mode !== 'director') setMode('director');
}
function setExportFormat(format) {
  if ((state.prefs.export?.format === '9x16' ? '9x16' : '16x9') !== format) savePrefs({ export: { ...state.prefs.export, format } });
}
function setFrameShown(on) {
  state.layout.frame = on;
  saveLayout();
  syncFrame();
}
$('#prevStep').onclick = () => stepJump(-1);
$('#nextStep').onclick = () => stepJump(1);
$('#zoomIn').onclick = () => state.tl.zoom(0.6);
$('#zoomOut').onclick = () => state.tl.zoom(1.6);
$('#zoomFit').onclick = () => state.tl.fit();
$('#copySop').onclick = () => copySop();
$('#export').onclick = () => openExport();
$('#blur').onclick = () => setBlur(!state.blurOn);
$('#cmdkOpen').onclick = () => commandMenu.open();
let savingBlur = Promise.resolve();
const onDetect = blurPanel(state, {
  change: applyPageBlur,
  privateView(on) {
    state.privateView = on;
    if (editableBlur(state.model.session)) applyPageBlur(recordingBlur(state.settings, state.model.session));
    else savePrefs({ privateView: on });
    syncPrivate();
  },
  pick() { setBlurPick(true); },
  saveItems(items) {
    state.model.session.pageDetections = items;
    if (isExt && state.sessionId) chrome.runtime.sendMessage({ cmd: 'session.pageDetections', id: state.sessionId, items }).catch(() => {});
  },
});

function stepJump(dir) {
  const steps = state.model.steps.filter((s) => !isMinorStep(s));
  if (!steps.length) return;
  const cur = state.T + 900;
  let target;
  if (dir > 0) target = steps.find((s) => s.ts > cur + 50);
  else { const prev = steps.filter((s) => s.ts < cur - 950); target = prev[prev.length - 1]; }
  if (target) jumpToStep(target);
}

const nameEl = $('#name');
nameEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameEl.blur(); if (e.key === 'Escape') { nameEl.value = state.model?.session?.name || ''; nameEl.blur(); } e.stopPropagation(); });
nameEl.addEventListener('change', async () => {
  const name = nameEl.value.trim();
  if (!name || !state.sessionId || !state.model) return;
  const before = state.model.session.name || '';
  if (name === before) return;
  if (!(await renameTo(name))) return;
  if (before) undoable({ label: 'Rename', undo: () => renameTo(before), redo: () => renameTo(name) }, 'Renamed');
  else toast('Renamed');
});
let savingName = Promise.resolve();
async function renameTo(name) {
  try {
    const saved = chrome.runtime.sendMessage({ cmd: 'session.rename', id: state.sessionId, name });
    savingName = saved.catch(() => {});
    const row = await saved;
    if (!row || row.error) throw new Error('The name could not be saved.');
    if (state.disposed) return false;
    state.model.session.name = name;
    takeRevision(state.model.session, row);
    document.title = name + ' · Offview';
    if (document.activeElement !== nameEl) nameEl.value = name;
    return true;
  } catch (e) { toast('Could not rename', 'triangle-alert'); return false; }
}

// ---------- keyboard ----------
// One table (core/viewer-keys.js) maps keys to actions; letters work in both cases. Cmd/Ctrl+K and undo work from
// anywhere outside a text field; the rest only while focus is not on a control that uses the key itself.
const FIELD = 'input, select, textarea, [contenteditable]:not([contenteditable="false"])';
const CONTROL = 'button, a[href], input, select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="separator"]';
const ACTIONS = {
  split: () => state.tl.cut?.split(), removeClip: () => state.tl.cut?.remove(), addZoom: () => state.tl.cut?.addZoom(),
  play: () => setPlaying(!state.playing),
  back5: () => seek(state.T - 5000), forward5: () => seek(state.T + 5000),
  back1: () => seek(state.T - 1000), forward1: () => seek(state.T + 1000),
  prevStep: () => stepJump(-1), nextStep: () => stepJump(1),
  start: () => seek(state.model.start), end: () => seek(state.model.end),
  director: () => setMode('director'), grid: () => setMode('grid'), task: () => setMode('task'),
  unpin: () => { state.pinned = null; state.stage.setPinned(null); state.stage.setBeside(false); },
  chatBeside: () => { if (state.stage.talk) { setMode('director'); chatBeside(); } },
  in: () => { const s = state.sel || { to: state.model.end }; state.tl.setSelection({ from: state.T, to: Math.max(state.T + 300, s.to) }); },
  out: () => { const s = state.sel || { from: state.model.start }; state.tl.setSelection({ from: Math.min(s.from, state.T - 300), to: state.T }); },
  escape: () => {
    if (state.blurPick) setBlurPick(false);
    else if (inspectorTab() === 'history') { if (!commandMenu.isOpen && !document.querySelector(':popover-open')) $('#editsDialog').close(); }
    else if (inspectorTab() !== 'steps') closeInspector();
    else if (state.sel) state.tl.setSelection(null);
  },
  zoomIn: () => state.tl.zoom(0.6), zoomOut: () => state.tl.zoom(1.6), fit: () => state.tl.fit(),
  lanes: () => setTimelineOpen(!state.layout.tlOpen, true),
  blur: () => setBlur(!state.blurOn), blurPick: () => setBlurPick(!state.blurPick),
  export: () => openExport(), copySop: () => copySop(),
  slower: () => setSpeed(Math.max(1, state.speed / 2)), faster: () => setSpeed(Math.min(8, state.speed * 2)),
  search: () => { keepPanes(); setPanesOpen(true, true); if (inspectorTab() !== 'steps') selectInspectorTab('steps'); $('#stepSearch').focus(); },
  help: () => openCheatsheet(),
  panes: () => setPanesOpen(!panesOpen(), true),
  chat: () => state.chat?.toggle(),
};
addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return;
  const a = keyAction(e, { mac: IS_MAC });
  if (!a) return;
  const otherDialog = document.querySelector('dialog[open]:not(#cmdk, #editsDialog)');
  if (a === 'commands') {
    if (otherDialog) return;
    e.preventDefault();
    commandMenu.toggle();
    return;
  }
  if (a === 'undo' || a === 'redo') {
    if (otherDialog || e.target.closest?.(FIELD)) return;
    e.preventDefault();
    if (a === 'undo') undoLast(); else redoLast();
    return;
  }
  if (!state.stage || !state.tl) return;
  if (a !== 'escape' && e.target.closest?.(CONTROL) && !(['split', 'removeClip', 'addZoom'].includes(a) && e.target.closest('#tlToggle, .cut-bar button'))) return;
  if (otherDialog) return;
  if (a.startsWith('pin:')) {
    const t = state.model.tabs[Number(a.slice(4)) - 1];
    if (!t) return;
    setMode('director'); pin(t.tabId);
    return;
  }
  if (a === 'play' || a === 'search' || a === 'removeClip' || a.startsWith('back') || a.startsWith('forward')) e.preventDefault();
  ACTIONS[a]();
});

export const SHORTCUTS = [
  ['Playback', [['Space K', 'Play / pause'], ['← →', 'Back / forward 5 s'], ['Shift ← →', 'Back / forward 1 s'], [', .', 'Previous / next step'], ['J L', 'Slower / faster'], ['Home End', 'Start / end']]],
  ['View', [['D', 'Director'], ['G', 'Grid'], ['1 – 9', 'Pin a tab'], ['0', 'Back to auto-cut'], ['B', 'Blur on / reveal'], ['X', 'Blur an element'], ['\\', 'Conversation pane'], [']', 'Show / hide the steps pane']]],
  ['Timeline', [['I O', 'Set in / out'], ['Esc', 'Clear selection'], ['+ −', 'Zoom'], ['F', 'Fit'], ['T', 'Tab lanes'], ['Shift drag', 'Select a range']]],
  ['Edit', [['S', 'Split at playhead'], ['Z', 'Add zoom'], ['Backspace', 'Remove clip, range or zoom'], ['MOD K', 'Command menu'], ['MOD Z', 'Undo'], ['MOD SHIFT Z', 'Redo']]],
  ['Share', [['E', 'Export video or SOP'], ['C', 'Copy SOP'], ['/', 'Search steps'], ['?', 'This sheet']]],
];

const keyLabel = (x) => x === 'MOD' ? MOD_K[0] : x === 'SHIFT' ? (IS_MAC ? '\u21e7' : 'Shift') : x;

// ---------- command menu ----------
// Everything the header no longer shows (recording sources, blur an element, blur options, settings, the
// shortcut sheet, agent edits) plus the main actions, searchable, with their keys.
const keysOf = (k) => k.split(' ').map(keyLabel);
function viewerCommands() {
  const has = !!(state.model && state.stage && state.tl);
  const edits = $('#edits');
  const sel = state.sel && state.model;
  const undoNext = undoStack.peekUndo(), redoNext = undoStack.peekRedo();
  return [
    { group: 'Playback', label: state.playing ? 'Pause' : 'Play', ic: state.playing ? 'pause' : 'play', keys: ['Space'], enabled: has, run: ACTIONS.play },
    { group: 'Playback', label: 'Next step', ic: 'skip-forward', keys: ['.'], enabled: has, run: ACTIONS.nextStep },
    { group: 'Playback', label: 'Previous step', ic: 'skip-back', keys: [','], enabled: has, run: ACTIONS.prevStep },
    { group: 'Playback', label: 'Faster', ic: 'fast-forward', keys: ['L'], hint: `now ${state.speed}x`, enabled: has, run: ACTIONS.faster },
    { group: 'Playback', label: 'Slower', ic: 'rewind', keys: ['J'], hint: `now ${state.speed}x`, enabled: has, run: ACTIONS.slower },
    { group: 'Edit', label: undoNext ? `Undo ${undoNext.label}` : 'Undo', ic: 'rotate-ccw', keys: keysOf('MOD Z'), enabled: !!undoNext, words: ['undo'], run: undoLast },
    { group: 'Edit', label: redoNext ? `Redo ${redoNext.label}` : 'Redo', ic: 'refresh-cw', keys: keysOf('MOD SHIFT Z'), enabled: !!redoNext, words: ['redo'], run: redoLast },
    { group: 'Edit', label: 'Trim to selection', ic: 'scissors', hint: sel ? `${fmtTime(state.sel.from - state.model.start)} → ${fmtTime(state.sel.to - state.model.start)}` : '', enabled: has && !!sel && !!$('#trimSel'), run: () => openTrim() },
    { group: 'Edit', label: 'Clear selection', ic: 'x', keys: ['Esc'], enabled: has && !!state.sel, run: () => state.tl.setSelection(null) },
    { group: 'Edit', label: 'Agent edits and sharing', ic: 'scissors', words: ['history', 'edits', 'share', 'agents', 'versions', 'edit with ai'], enabled: !!edits, run: () => edits.click() },
    { group: 'Privacy', label: state.blurOn ? 'Reveal (turn blur off)' : 'Turn blur on', ic: state.blurOn ? 'eye' : 'eye-off', keys: ['B'], words: ['blur', 'privacy'], enabled: has, run: ACTIONS.blur },
    { group: 'Privacy', label: state.blurPick ? 'Stop blurring elements' : 'Blur an element', ic: 'crosshair', keys: ['X'], words: ['blur', 'mask', 'hide', 'box'], enabled: has, run: ACTIONS.blurPick },
    { group: 'Privacy', label: 'Blur options', ic: 'shield', words: ['private', 'sites'], enabled: has && !!$('#blurPop'), run: () => $('#blurPop').showPopover() },
    { group: 'View', label: 'Director', ic: 'clapperboard', keys: ['D'], enabled: has, run: ACTIONS.director },
    { group: 'View', label: 'Grid', ic: 'layout-grid', keys: ['G'], enabled: has, run: ACTIONS.grid },
    { group: 'View', label: 'Task view', ic: 'panel-left', words: ['agents', 'subagents', 'conversation', 'chat'], enabled: has, run: ACTIONS.task },
    { group: 'View', label: 'Landscape video (16:9)', ic: 'monitor', words: ['aspect', 'shape', 'wide'], enabled: has && state.prefs.export?.format === '9x16', run: () => setAspect('16x9') },
    { group: 'View', label: 'Vertical video (9:16)', ic: 'smartphone', words: ['aspect', 'shape', 'portrait', 'shorts', 'reels'], enabled: has && state.prefs.export?.format !== '9x16', run: () => setAspect('9x16') },
    { group: 'View', label: state.layout?.frame ? 'Hide the export frame (bigger page)' : 'Show the export frame', ic: 'maximize', words: ['frame', 'preview', 'canvas', 'wysiwyg', 'what you see'], enabled: has, run: () => setFrameShown(!state.layout.frame) },
    { group: 'View', label: panesOpen() ? 'Hide steps pane' : 'Show steps pane', ic: 'panel-right', keys: [']'], words: ['side', 'panel', 'log'], enabled: has, run: ACTIONS.panes },
    { group: 'View', label: state.chat?.isOpen ? 'Hide conversation pane' : 'Show conversation pane', ic: 'message-square', keys: ['\\'], words: ['chat', 'messages', 'agent'], enabled: has && !!state.chat, run: ACTIONS.chat },
    { group: 'View', label: state.layout?.tlOpen ? 'Hide tab lanes' : 'Show tab lanes', ic: 'rows-3', keys: ['T'], enabled: has, run: ACTIONS.lanes },
    { group: 'View', label: 'Fit timeline', ic: 'maximize', keys: ['F'], enabled: has, run: ACTIONS.fit },
    { group: 'Recording', label: 'Recording sources', ic: 'layers', hint: $('#accounting')?.classList.contains('has-gaps') ? $('#accounting').textContent : '', words: ['tabs', 'gaps', 'captured', 'accounting'], enabled: !!state.model?.accounting && !state.rest, run: () => { renderSources(); $('#accPop').showModal(); } },
    { group: 'Recording', label: 'Search steps', ic: 'search', keys: ['/'], enabled: has, run: ACTIONS.search },
    { group: 'Recording', label: 'Compare with…', ic: 'panel-left', words: ['runs', 'differences'], enabled: !$('#compareRun').hidden, run: () => $('#compareRun').click() },
    { group: 'Share', label: 'Export video, SOP or HTML', ic: 'film', keys: ['E'], enabled: has, run: ACTIONS.export },
    { group: 'Share', label: 'Copy SOP', ic: 'copy', keys: ['C'], enabled: has, run: ACTIONS.copySop },
    { group: 'Go to', label: 'Recordings', ic: 'library', words: ['library', 'home'], run: () => { location.href = 'library.html'; } },
    { group: 'Go to', label: 'Settings', ic: 'settings', words: ['preferences', 'options'], run: () => { location.href = 'settings.html'; } },
    { group: 'Go to', label: 'Keyboard shortcuts', ic: 'keyboard', keys: ['?'], words: ['help', 'keys'], run: openCheatsheet },
  ];
}
const commandMenu = createCommandMenu({ commands: viewerCommands, placeholder: 'Type a command or search' });

// ---------- undo ----------
// Person edits in Studio apply at once with a toast and Undo (Cmd/Ctrl+Z), never a confirm dialog.
const undoStack = createUndoStack();
const UNDO_KEYS = keysOf('MOD Z');
function undoable(entry, text, ic = 'check') {
  undoStack.push(entry);
  if (!state.disposed) entry.toast = actionToast($('#toasts'), { text, ic, keys: UNDO_KEYS, ms: entry.ms || 6000, onAction: () => undoEntry(entry), onExpire: entry.onExpire });
  return entry;
}
// The toast's Undo undoes its own edit. Below a later edit it does so only when the edit stands alone (one element's
// blur, one lane); an edit that restores an earlier state (blur boxes, a name) would also undo the later ones.
async function undoEntry(entry) {
  if (!undoStack.has(entry)) return;
  if (undoStack.peekUndo() === entry) await undoStack.undo();
  else if (entry.standalone) { undoStack.drop(entry); await entry.undo(); }
  else { toast(`Undo the later edits first (${UNDO_KEYS.join(IS_MAC ? '' : '+')}).`, 'info'); return; }
  if (!state.disposed) toast(`Undone: ${entry.label}`, 'rotate-ccw');
}
async function undoLast() {
  const e = await undoStack.undo();
  if (state.disposed) return;
  e?.toast?.close();
  toast(e ? `Undone: ${e.label}` : 'Nothing to undo', e ? 'rotate-ccw' : 'info');
}
async function redoLast() {
  const e = await undoStack.redo();
  if (state.disposed) return;
  toast(e ? `Redone: ${e.label}` : 'Nothing to redo', e ? 'refresh-cw' : 'info');
}

// ---------- side pane: the inspector (Steps | Style | Export | History) ----------
const panesOpen = () => !document.body.classList.contains('panes-hidden');
// A column Export opened for itself becomes the person's open column (they went on to use it): remembered as open.
function keepPanes() {
  if (!panesForExport) return;
  panesForExport = false;
  if (state.layout) { state.layout.panes = true; saveLayout(); }
}
function setPanesOpen(open, save) {
  if (open === panesOpen()) return;
  if (!open) { panesForExport = false; if (inspectorTab() !== 'steps') closeInspector(); }
  document.body.classList.toggle('panes-hidden', !open);
  if (state.layout && !panesForExport) { state.layout.panes = open; if (save) saveLayout(); }
  if (!open && document.activeElement?.closest('.steps')) $('#cmdkOpen').focus();
  syncFrame();
}
// Export opens in the inspector's Export tab (viewer-export.js openExportPane) instead of a dialog; Style holds the
// look of the video. The Export tab keeps its choices while the person looks at Style; Escape, the Steps tab, the
// close button and starting the export close it. A hidden column opens for Export and hides again after it.
let exportPane = null, panesForExport = false;
const inspector = $('#inspector');
const inspectorTab = () => inspector.dataset.tab;
function showInspectorTab(tab) {
  inspector.dataset.tab = tab;
  for (const b of inspector.querySelectorAll('[data-ins]')) { const on = b.dataset.ins === tab; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
  for (const p of inspector.querySelectorAll('.ins-pane')) p.hidden = p.dataset.pane !== tab;
  if (tab === 'export') exportPane?.refresh();
  if (tab === 'trace') state.trace?.show();
  syncFrame();
}
function closeInspector() {
  const pane = exportPane;
  exportPane = null;
  pane?.close();
  if (pane) state.titleCard = false;
  const focused = document.activeElement?.id === 'insTabHistory' || [...inspector.querySelectorAll('.ins-pane:not([data-pane="steps"])')].some((p) => p.contains(document.activeElement));
  if (inspectorTab() !== 'steps') showInspectorTab('steps');
  if (panesForExport) { panesForExport = false; setPanesOpen(false); }
  else if (focused && panesOpen()) $('#insTabSteps').focus({ preventScroll: true });
}
function selectInspectorTab(tab) {
  if (tab === 'steps') closeInspector();
  else if (tab === 'history') state.edits?.open();
  else if (tab === 'style' || tab === 'trace') showInspectorTab(tab);
  else if (exportPane) showInspectorTab('export');
  else openExport();
}
inspector.querySelector('.ins-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-ins]'); if (b) selectInspectorTab(b.dataset.ins); });
inspector.querySelector('.ins-tabs').addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const tabs = [...inspector.querySelectorAll('[data-ins]')];
  const i = tabs.indexOf(e.target.closest('[data-ins]'));
  const n = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  e.preventDefault(); e.stopPropagation();
  tabs[n].focus();
  selectInspectorTab(tabs[n].dataset.ins);
});
// The Style tab's switches: the captions bar and the shape are export settings; camera zoom and cursor trail are the
// transport's Camera and Trail too; a title card per scene lasts until the Export tab closes, as it did in the dialog.
const styleOf = () => ({ captions: state.prefs?.export?.captions !== false, ...exportMotion(), titleCard: !!state.titleCard });
function syncStyle() {
  const s = styleOf();
  for (const i of document.querySelectorAll('#insStyle input[data-opt]')) i.checked = !!s[i.dataset.opt];
  const card = document.querySelector('#insStyle input[data-opt="titleCard"]');
  if (!card) return;
  // with Length Walkthrough the switch is shown off and disabled, and says why
  const own = !!exportPane?.walkthrough();
  card.disabled = own || (!!exportPane && !exportPane.director());
  if (own) card.checked = false;
  card.closest('.opt').querySelector('.txt span').textContent = own ? 'The walkthrough places its own cards' : 'Show the site name for 0.8 seconds';
}
for (const input of document.querySelectorAll('#insStyle input[data-opt]')) input.onchange = () => {
  const k = input.dataset.opt, on = input.checked;
  if (k === 'titleCard') { state.titleCard = on; syncStyle(); }
  else if (k === 'captions') savePrefs({ export: { ...state.prefs.export, captions: on } });
  else savePrefs({ [k]: on, export: { ...state.prefs.export, [k]: on } });
  exportPane?.refresh();
};

// Said once on opening, so before anything can be exported or shared from here.
function sayUnfinished() {
  state.unfinished = false;
  const d = document.createElement('dialog');
  d.id = 'unfinished'; d.className = 'dlg'; d.setAttribute('aria-labelledby', 'unfinishedTitle'); d.setAttribute('aria-describedby', 'unfinishedText');
  d.innerHTML = `<div class="dlg-head"><h2 id="unfinishedTitle">Read this before you share</h2></div>
    <div class="dlg-body"><p id="unfinishedText">${esc(UNFINISHED)} Check its pages and messages before you export or share it.</p></div>
    <div class="dlg-foot"><button type="button" class="btn btn-ink" autofocus>Continue</button></div>`;
  d.querySelector('button').onclick = () => d.close();
  d.addEventListener('close', () => d.remove());
  document.body.appendChild(d);
  d.showModal();
}

function openCheatsheet() {
  let d = $('#cheat');
  if (!d) {
    d = document.createElement('dialog');
    d.id = 'cheat'; d.className = 'dlg cheat'; d.setAttribute('aria-label', 'Keyboard shortcuts');
    d.innerHTML = `<div class="dlg-head"><h2>Keyboard shortcuts</h2><button class="btn btn-ghost btn-icon" aria-label="Close" data-close>${icon('x', 16)}</button></div><div class="dlg-body">${SHORTCUTS.map(([h, rows]) => `<h3>${h}</h3>${rows.map(([k, v]) => `<div class="row"><span>${v}</span><span class="keys">${k.split(' ').map((x) => `<span class="kbd">${esc(keyLabel(x))}</span>`).join('')}</span></div>`).join('')}`).join('')}<h3>Recording</h3><div class="row"><span>Start / stop recording</span><span class="keys" data-shortcut><span class="kbd">Alt</span><span class="kbd">Shift</span><span class="kbd">R</span></span></div></div>`;
    applyShortcut(d);
    d.querySelector('[data-close]').onclick = () => d.close();
    d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
    document.body.appendChild(d);
  }
  d.showModal();
}

// ---------- blur ----------
function refreshAccount() {
  if (state.disposed || !state.blurOn || textSeen === textVersion() + ':' + state.blurOn) return;
  for (const b of [...state.blurs.values(), pv.blur]) b?.flush(16);
  refreshText();
}

function attachBlur(tab, r) {
  if (!state.blurMod || !state.blurMod.createBlur || state.blurs.has(tab.tabId)) return;
  const tryAttach = (n = 0) => {
    if (state.disposed || (n && state.stage?.tiles.get(tab.tabId)?.r !== r)) return;
    const doc = r.iframe && r.iframe.contentDocument;
    if (!doc || !doc.documentElement) { if (n < 40) setTimeout(() => tryAttach(n + 1), 50); return; }
    try {
      const nodes = () => (state.model.session.blurNodes || []).filter((b) => b.tabId === tab.tabId).map((b) => r.getMirror().getNode(b.nodeId)).filter(Boolean);
      const b = state.blurMod.createBlur(doc, { opts: pageBlurOpts(), knownNames: state.knownNames, selfTerms: state.selfTerms, blurNodes: nodes,
        onDetect, mediaId: el => mediaKey(state.model.tabs.find(t => t.tabId === tab.tabId) || tab, state.T, r.getMirror().getId(el)), onAccount: refreshAccount, full: state.privateView && isPrivateUrl(urlAt(tab, state.T)) });
      r.on('event-cast', e => {
        if (e.type === 3 && e.data?.source === 5) b.field(r.getMirror().getNode(e.data.id));
      });
      b.setEnabled(state.blurOn || byHand().any);
      state.blurs.set(tab.tabId, b);
    } catch (e) { console.warn('blur attach failed', e); }
  };
  tryAttach();
}

function applyPageBlur(pageBlur) {
  const session = state.model.session;
  session.pageBlur = { ...pageBlur, chosen: true, privateView: state.privateView };
  optsCache = null;
  showBlur(pageBlur.enabled);
  saveBlurEdit({ cmd: 'session.pageBlur', pageBlur: session.pageBlur });
}

// Studio's own edit gives the recording a new revision. It stands for what Studio shows only when nothing else changed
// in between; otherwise Export reads the recording again.
function takeRevision(session, { sourceRevision, priorRevision }) {
  if (sourceRevision && session.sourceRevision === priorRevision) session.sourceRevision = sourceRevision;
}

function saveBlurEdit(patch) {
  if (!isExt || !state.sessionId) { if (exportPane) closeInspector(); return; }
  inBlurOrder(() => sendBlurEdit(patch));
}
// One blur edit after the other, each from what the one before left. Export waits for them (openExport).
function inBlurOrder(edit) {
  if (exportPane) closeInspector();
  savingBlur = savingBlur.catch(() => {}).then(edit);
  savingBlur.catch(() => toast('Blur changes could not be saved. Try again before exporting.', 'triangle-alert'));
  return savingBlur.catch(() => {});
}
// -> why the worker refused it, null once it is saved
async function sendBlurEdit(patch) {
  if (!isExt || !state.sessionId) return null;
  const session = state.model.session, reply = await chrome.runtime.sendMessage({ ...patch, id: state.sessionId });
  if (reply?.refused) return reply.refused;
  if (!reply || reply.error || reply.saved === false) throw new Error('Blur changes could not be saved.');
  takeRevision(session, reply);
  return null;
}
const NOT_HIDDEN = {
  size: 'This place holds too much text to hide at once. Hide smaller parts of it.',
  room: 'This recording has no room left to hide more. Leave the tab out of the export instead.',
  live: 'This recording is still running. Stop it first, then hide this place.',
};

function setBlur(on) {
  const session = state.model?.session;
  if (editableBlur(session)) applyPageBlur({ ...recordingBlur(state.settings, session), enabled: on });
  else { if (exportPane) closeInspector(); showBlur(on); }
  toast(on ? 'Blur on.' : editableBlur(session) ? 'Blur off in Studio and your exports.' : 'Blur off.', on ? 'eye-off' : 'eye');
}

function showBlur(on) {
  state.blurOn = on;
  const opts = pageBlurOpts(), any = on || byHand().any;
  for (const b of [...state.blurs.values(), pv.blur]) { b?.setOptions(opts); b?.setEnabled(any); }
  renderBlurButton();
  refreshText();
  if (state.stage) for (const t of state.stage.tiles.values()) if (t.ovl) t.ovl.bubbleKey = '';
}

function renderBlurButton() {
  const b = $('#blur');
  b.setAttribute('aria-pressed', String(state.blurOn));
  b.innerHTML = state.blurOn ? icon('eye-off', 16) + '<span class="lbl">Blur on</span>' : icon('eye', 16) + '<span class="lbl">Blur off</span>';
}

let pickToast = null;
function setBlurPick(on) {
  state.blurPick = on;
  document.body.classList.toggle('blur-pick', on);
  pickToast?.close();
  pickToast = null;
  if (on && !state.disposed) {
    pickToast = actionToast($('#toasts'), {
      text: screenShown() ? 'On a screen video, drag a box over what to cover in replay and exports (the stored video keeps it). On a page, click anything to blur it.' : 'Click anything in the replay to blur it for this whole session.',
      ic: 'crosshair', action: 'Done', keys: ['Esc'], ms: 0, onAction: () => setBlurPick(false),
    });
  }
  syncScreenEditors();
}

// ---------- blur boxes on screen and app lanes ----------
// Screen video is not scanned for private details; in blur-pick mode (X) each screen tile on the stage gets the box
// editor. Boxes are stored on the session (session.screenBlur) and drawn into the lane's pixels by its player, so the
// viewer, the thumbnails, the hover preview, the SOP and the video export all show them.
function screenBoxes() { return (state.model && state.model.session && state.model.session.screenBlur) || []; }
function screenShown() { return !!state.stage && [...state.stage.tiles.values()].some((t) => t.visible && t.tab.kind === 'screen'); }
const screenEds = new Map();
function syncScreenEditors() {
  if (!state.stage) return;
  for (const tile of state.stage.tiles.values()) {
    if (tile.tab.kind !== 'screen') continue;
    const want = state.blurPick && tile.visible && (tile.role === 'main' || tile.role === 'grid') && tile.r && tile.tier !== 'card';
    let ed = screenEds.get(tile.tab.tabId);
    if (!want) { if (ed && ed.on) { ed.ed.setActive(false); ed.on = false; } continue; }
    if (!ed || ed.host !== tile.screen) {
      if (ed) ed.ed.destroy();
      const laneId = tile.tab.tabId;
      ed = { host: tile.screen, on: false, at: null, ed: createBlurEditor(tile.screen, {
        laneId, video: () => ({ w: tile.vw, h: tile.vh }), boxes: screenBoxes, now: () => state.T,
        selection: () => (state.sel ? { from: state.sel.from, to: state.sel.to } : null),
        onChange: (all) => editScreenBoxes(all),
      }) };
      screenEds.set(laneId, ed);
    }
    if (!ed.on) { ed.ed.setActive(true); ed.on = true; }
    if (ed.at !== state.T) { ed.at = state.T; ed.ed.render(); }
  }
}
function editScreenBoxes(all) {
  const before = screenBoxes().slice();
  if (!saveScreenBoxes(all)) return;
  const after = all.slice();
  const put = (boxes) => { saveScreenBoxes(boxes); for (const ed of screenEds.values()) if (ed.on) ed.ed.render(); };
  const entry = { label: after.length > before.length ? 'Add blur box' : after.length < before.length ? 'Remove blur box' : 'Move blur box', undo: () => put(before), redo: () => put(after) };
  if (after.length === before.length) undoStack.push(entry);
  else undoable(entry, after.length > before.length ? 'Blur box added' : 'Blur box removed', 'eye-off');
}
function saveScreenBoxes(all) {
  if (all.length > MAX_SCREEN_MASKS) {
    toast(`This recording already has ${MAX_SCREEN_MASKS} screen masks. The new mask was not added.`, 'triangle-alert');
    return false;
  }
  const s = state.model.session;
  s.screenBlur = all;
  for (const t of state.stage.tiles.values()) if (t.r && t.r.isScreen) t.r.redraw();
  if (pv.replayer && pv.replayer.isScreen) pv.replayer.redraw();
  saveBlurEdit({ cmd: 'session.screenBlur', boxes: all });
  return true;
}

async function onStageClickForBlur(e) {
  if (!state.blurPick || e.target.closest('.blur-editor')) return;
  e.preventDefault(); e.stopPropagation();
  const tileEl = e.target.closest('.tile');
  if (!tileEl) return;
  const tile = state.stage.tileFor(Number(tileEl.dataset.tab));
  if (!tile || !tile.r || !tile.r.iframe) return;
  const doc = tile.r.iframe.contentDocument;
  const ir = tile.r.iframe.getBoundingClientRect();
  const sx = ir.width / (tile.r.iframe.offsetWidth || 1);
  const x = (e.clientX - ir.left) / sx, y = (e.clientY - ir.top) / sx;
  const el = state.blurMod && state.blurMod.hitTestElement ? state.blurMod.hitTestElement(doc, x, y) : doc.elementFromPoint(x, y);
  if (!el) return;
  const nodeId = tile.r.getMirror().getId(el);
  const text = (el.textContent || el.getAttribute('alt') || '').trim().slice(0, 80);
  const tabId = tile.tab.tabId;
  const node = { tabId, nodeId, text, words: hiddenWords(textsOf(el)) };
  // Saved first, covered then: a place that was refused looks as it did, and nothing of it is kept.
  const setNode = (on) => inBlurOrder(async () => {
    const { session } = state.model, before = session.blurNodes || [], same = (x) => JSON.stringify(x) === JSON.stringify(node);
    if (on && before.some(same)) return false; // hidden already
    const list = on ? before.concat([node]) : before.filter((x) => !same(x));
    // whether the recording has stopped by now only the worker knows
    const refused = hideRefusal(session, { ...session, endedAt: session.endedAt ?? 0, blurNodes: list }) || await sendBlurEdit({ cmd: 'session.blurNodes', blurNodes: list });
    if (state.disposed) return false;
    if (refused) { toast(NOT_HIDDEN[refused], 'triangle-alert'); return false; }
    session.blurNodes = list;
    const target = state.stage?.tileFor(tabId)?.r?.getMirror().getNode(nodeId), blur = state.blurs.get(tabId);
    if (target && blur) on ? blur.blurElement?.(target) : blur.unblurElement?.(target);
    const opts = pageBlurOpts();
    for (const b of [...state.blurs.values(), pv.blur]) { b?.setOptions(opts); b?.setEnabled(state.blurOn || byHand().any); }
    refreshText();
    return true;
  });
  if (await setNode(true)) undoable({ label: 'Blur element', standalone: true, undo: () => setNode(false), redo: () => setNode(true) }, 'Blurred for this session', 'eye-off');
}

// ---------- hover preview ----------
let pv = { replayer: null, tabId: null, at: 0, timer: null };
function hoverPreview(h) {
  if (state.disposed) return;
  const box = $('#tlPreview');
  clearTimeout(pv.dropTimer);
  clearTimeout(pv.timer);
  if (!h || state.playing) { box.hidden = true; pv.dropTimer = setTimeout(dropPreview, 5000); return; }
  const m = state.model;
  const found = h.tabId != null && hasWindow(h.t) ? state.stage.tiles.get(h.tabId)?.tab : null;
  const tab = found?.kind === 'screen' || found?.events.length ? found : null;
  const si = upperBound(m.steps, h.t) - 1;
  let near = h.step != null ? m.steps[h.step] : null;
  for (let i = si; !near && i >= 0 && i > si - 200; i--) { const s = m.steps[i]; if ((!tab || s.tabId === tab.tabId) && !isMinorStep(s)) { near = s; break; } }
  box.querySelector('.pv-t').textContent = fmtTime(h.t - m.start);
  box.querySelector('.pv-s').innerHTML = near ? textHtml(stepText(near)) : (tab ? textHtml(tab.name) : '');
  const scr = box.querySelector('.pv-screen');
  scr.style.display = tab ? '' : 'none';
  box.hidden = false;
  const r = h.laneRect || { top: innerHeight - 260 };
  const x = Math.max(8, Math.min(innerWidth - 280, h.clientX - 136));
  box.style.left = x + 'px';
  const barTop = $('.tl-bar').getBoundingClientRect().top;
  box.style.top = Math.max(8, Math.min((r.top || 0), barTop) - (tab ? 212 : 50) - 8) + 'px';
  if (!tab) return;
  // A new tab, or a time before the preview's, rebuilds a whole page (hundreds of ms on a heavy one): only after the
  // pointer rests there, not on every tab or step the pointer passes over.
  const rebuild = !pv.replayer || pv.tabId !== tab.tabId || h.t - tab.start < (pv.at || 0);
  pv.timer = setTimeout(() => renderPreview(tab, h.t, scr), rebuild ? 350 : 90);
}

function renderPreview(tab, t, scr) {
  if (state.disposed) return;
  if (t < tab.start) { dropPreview(); scr.innerHTML = `<div class="pv-card">${faviconHtml(tab)}Opens later</div>`; return; }
  if (pv.tabId !== tab.tabId || !pv.replayer) {
    dropPreview();
    scr.innerHTML = '<div class="tile-cam"></div>';
    const root = scr.firstChild;
    if (tab.kind === 'screen') {
      pv.replayer = withScreenLanes(null, { sessionId: state.sessionId, boxes: screenBoxes })(tab, root, {});
      pv.tabId = tab.tabId; pv.root = root; pv.fresh = false;
    } else {
      // the same replayer as the stage's: with offline replay on, the page's links, hints and frames that would reach
      // a recorded site are taken out of the events first
      pv.replayer = defaultCreateReplayer(tab, root, { speed: 1, offline: isReplayOffline(state.settings),
        originalFields: !!state.model?.session?.originalFields, replayCanvas: !!state.model?.session?.settings?.recordCanvas });
    }
    pv.tabId = tab.tabId;
    pv.root = root;
    pv.fresh = true;
    if (state.blurMod && (state.blurOn || byHand().any) && tab.kind !== 'screen') pv.blurTimer = setTimeout(() => {
      try {
        const d = pv.replayer.iframe.contentDocument;
        const nodes = () => (state.model.session.blurNodes || []).filter(b => b.tabId === tab.tabId).map(b => pv.replayer.getMirror().getNode(b.nodeId)).filter(Boolean);
        pv.blur = state.blurMod.createBlur(d, { opts: pageBlurOpts(), knownNames: state.knownNames, selfTerms: state.selfTerms, blurNodes: nodes,
          mediaId: el => mediaKey(tab, t, pv.replayer.getMirror().getId(el)), onAccount: refreshAccount, full: state.privateView && isPrivateUrl(urlAt(tab, t)) });
        pv.blur.setEnabled(true);
      } catch (e) { /* */ }
    }, 60);
  }
  const off = Math.max(0, t - tab.start);
  // A rebuild (new preview, or back in time) on a heavy page goes in two steps, a frame apart: snapshot, then events.
  const split = tab.kind !== 'screen' && (pv.at == null || off < pv.at || pv.fresh) ? buildSplit(tab, off) : null;
  pv.fresh = false;
  pv.at = off;
  try {
    if (split != null) {
      const r = pv.replayer;
      r.pause(split);
      clearTimeout(pv.stepTimer);
      pv.stepTimer = setTimeout(() => { if (pv.replayer === r) { try { r.pause(pv.at); } catch (e) { /* */ } } }, 0);
    } else pv.replayer.pause(off);
  } catch (e) { /* */ }
  const ifr = pv.root.querySelector('iframe, canvas');
  const w = (ifr && ifr.width) || 1280, hh = (ifr && ifr.height) || 800;
  const s = Math.min(260 / w, 162 / hh);
  pv.root.style.transform = `translate(${(260 - w * s) / 2}px, ${(162 - hh * s) / 2}px) scale(${s})`;
}
// The hover preview holds a whole replayed page: release it a few seconds after the preview closes.
function dropPreview() {
  for (const id of [pv.timer, pv.dropTimer, pv.stepTimer, pv.blurTimer]) clearTimeout(id);
  if (pv.blur) { try { pv.blur.detach(); } catch (e) { /* */ } pv.blur = null; }
  if (pv.replayer) { try { pv.replayer.pause(); if (pv.replayer.destroy) pv.replayer.destroy(); } catch (e) { /* */ } pv.replayer = null; }
  pv.tabId = null;
  pv.at = null;
  if (pv.root) { pv.root.remove(); pv.root = null; }
}

// ---------- teardown ----------
// Closing the viewer (or leaving it) drops the replayers, blur scanners, hover preview, timeline and step list, the
// replay model and the database connection at once, so nothing the viewer built stays reachable from a live object
// and the extension process (shared with every Offview page and the service worker) can return it at its next GC.
function teardown() {
  if (state.disposed) return;
  state.disposed = true;
  deferredVideo?.cancel();
  cancelAnimationFrame(tickFrame);
  cancelAnimationFrame(loadFrame);
  clearTimeout(loadTimer);
  clearTimeout(suspended.timer);
  for (const o of iframeObservers.splice(0)) o.disconnect();
  $('#stage').removeEventListener('click', onStageClickForBlur, true);
  state.tl?.dispose();
  try { dropPreview(); } catch (e) { /* */ }
  $('#tlPreview').hidden = true;
  document.body.classList.remove('loading-tabs');
  for (const b of state.blurs.values()) { try { b.detach(); } catch (e) { /* */ } }
  state.blurs.clear();
  for (const e of screenEds.values()) { try { e.ed.destroy(); } catch (x) { /* */ } }
  screenEds.clear();
  if (state.stage) { try { state.stage.destroy(); } catch (e) { /* */ } }
  for (const id of ['#log', '#tlLanes', '#tlLabels', '#tlRuler']) { const el = $(id); if (el) el.textContent = ''; }
  stepWindow = null;
  state.replay = null;
  if (state.chat) { state.chat.dispose(); state.chat = null; }
  if (state.trace) { state.trace = null; $('#insTabTrace')?.remove(); $('#insTrace').replaceChildren(); }
  state.stage = null; state.tl = null; state.model = null; state.rest = null; state.knownNames = null; state.selfTerms = null;
  if (state.db) { try { state.db.close(); } catch (e) { /* */ } state.db = null; }
  optsCache = null;
}
addEventListener('pagehide', (e) => { if (!e.persisted) teardown(); });

// ---------- SOP + export (lazy) ----------
async function copySop() {
  if (!state.model) return;
  if (document.body.classList.contains('loading-tabs')) { toast('Still loading the other tabs…', 'triangle-alert'); return; }
  // Copy SOP is an export: steps on private sites say only what kind of action happened. Its term set is
  // the agent's too (core/names.js): names learned over the whole recording plus what this view has learned.
  // The Library card and the control panel's recent list use the same path (core/studio-sop.js).
  let md, steps, failedLeftOut;
  try { ({ md, steps, failedLeftOut } = await studioSopMarkdown(state, blurOpts(), { covered: state.blurOn, D: globalThis.ABX?.detect, range: state.sel,
    isPrivate: state.blurOn || state.privateView ? isPrivateUrl : url => !!P?.privateFor(url, { ...state.settings, privateSuggested: false }) })); }
  catch (e) { toast(e.message, 'triangle-alert'); return; }
  if (state.disposed) return;
  try { await navigator.clipboard.writeText(md); toast(`SOP copied · ${steps} steps${failedLeftOut ? ' · pages that failed to load left out' : ''}`, 'copy'); }
  catch (e) { toast('Clipboard is blocked here. Use Export > SOP.', 'triangle-alert'); }
}

// Another page or an agent changed the recording since it was read here (its name, its blur, a message, a trim).
async function changedElsewhere() {
  if (!isExt || !state.sessionId || !state.db) return false;
  const known = state.model.session?.sourceRevision;
  const { get } = await import('./db.js');
  const row = await get(state.db, 'sessions', state.sessionId);
  // read before it was finished: it has its first revision now, or was edited after that
  return !!row?.sourceRevision && row.sourceRevision !== known && !!(known || row.priorRevision);
}
async function openExport(agentVideo, { oneClick = false, range } = {}) {
  if (!state.model || state.exporting || state.preparingExport) return;
  if (!agentVideo && !oneClick && exportPane) { if (!panesOpen()) { panesForExport = true; setPanesOpen(true); } showInspectorTab('export'); if (range) exportPane?.refresh({ range }); return; }
  if (pendingTrim) cancelPendingTrim();
  if (!agentVideo && deferredVideo) { toast('Cancel the waiting agent video before starting another export.', 'triangle-alert'); return; }
  if (document.body.classList.contains('loading-tabs')) { toast('Still loading the other tabs…', 'triangle-alert'); return; }
  setPlaying(false);
  state.preparingExport = true;
  let waiting;
  try {
    if (!agentVideo) {
      await savingName;
      await savingBlur;
      if (!state.replay && oneClick !== 'clean' && await changedElsewhere()) {
        const u = new URL(location.href);
        u.searchParams.set('export', oneClick ? 'video' : 'open');
        history.replaceState({ ...history.state, studioChanged: true }, '', u);
        location.reload();
        return;
      }
    }
    const h = { textHtml, blurOpts, savePrefs, toast, setPlaying, Stage, diag: diagLog.log, flushDiag: diagLog.flush };
    if (agentVideo) {
      const settings = P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]);
      if (!settings.replayOffline || !state.settings.replayOffline) return { reason: 'offline' };
      h.exportSettings = settings;
      h.blurOpts = () => blurOpts(settings);
      if (agentVideo.onDetailToast) h.toast = (text, ic, detail) => {
        const notice = toast(text, ic, detail);
        if (detail) agentVideo.onDetailToast(notice);
      };
    }
    const mod = await import('./viewer-export.js');
    if (state.replay && !state.disposed) {
      const store = await import('./db.js');
      const row = () => store.get(state.db, 'sessions', state.sessionId);
      let session = await row();
      let model = state.sourceModel;
      let self = state.selfTerms;
      agentVideo?.signal.throwIfAborted();
      if (!session?.endedAt) throw new Error('Stop the recording before exporting a long session.');
      if (agentVideo && !matchingAgentRecording(session, agentVideo.revision)) return { status: 'failed', reason: 'stale' };
      if (!session.sourceRevision) {
        toast('Waiting for the last recording batches before export…');
        const until = Date.now() + 60000;
        while (!session?.sourceRevision && !state.disposed && Date.now() < until) {
          if (session?.sealedAt) await store.finalizeReplaySource(state.db, state.sessionId);
          else await new Promise(r => setTimeout(r, 500));
          if (state.disposed) return;
          agentVideo?.signal.throwIfAborted();
          session = await row();
          if (!session) throw new Error('The recording is no longer available.');
        }
        if (!session.sourceRevision) throw new Error('The recording has not finished saving yet. Try Export again shortly.');
      }
      if (session.sourceRevision !== state.model.session.sourceRevision) {
        const index = await store.loadReplayIndex(state.db, session);
        if (!index) throw new Error('The recording index is unavailable.');
        const [tabs, steps, screens] = await Promise.all([
          store.getAllBySession(state.db, 'tabs', state.sessionId),
          store.loadReplaySteps(state.db, state.sessionId),
          screenDB().then(db => getLanes(db, state.sessionId)),
        ]);
        model = buildReplayOverview(index, tabs, steps, { screens, hold: true });
        const typed = await sessionTyped(model);
        if (model.session.typed?.h?.length && !typed) throw new Error('The typed-text privacy key is unavailable.');
        self = new Set([...state.selfTerms, ...sessionSelfTerms(model)]);
        const options = { ...blurOpts(h.exportSettings, model.session), typed, self: [...self], site: new Set([...state.siteWords, ...sessionSiteWords(model)]) };
        h.blurOpts = () => options;
      }
      let activity = state.videoEventActivity;
      if (activity?.revision !== session.sourceRevision) {
        const { addVideoChanges, addVideoEventActivity } = await import('./core/export-scenes.js');
        const tabIds = new Set(model.tabs.filter(t => t.kind !== 'screen').map(t => t.tabId));
        if (!agentVideo) { waiting = mod.preparingBar('Reading the recording…'); waiting.cancel.remove(); }
        let layout = session.chunkLayoutRevision;
        for (let attempt = 0; attempt < 2; attempt++) {
          const buckets = new Map(), changes = new Map(), evidence = new Map();
          for await (const { tabId, events } of store.replayEventChunks(state.db, state.sessionId, tabIds, model.start, model.end)) {
            if (state.disposed) return;
            agentVideo?.signal.throwIfAborted();
            addVideoEventActivity(buckets, tabId, events, model.start, model.end);
            addVideoChanges(changes, tabId, events, model.start, model.end);
            if (!evidence.has(tabId)) evidence.set(tabId, {});
            addLaneEvidence(evidence.get(tabId), events);
          }
          const current = await row();
          if (current?.sourceRevision !== session.sourceRevision) break;
          if (current.chunkLayoutRevision === layout) {
            const empty = [...evidence].filter(([, e]) => verifiedEmptyLane(e)).map(([id]) => id);
            activity = state.videoEventActivity = { revision: session.sourceRevision, items: [...buckets.values()], changes: [...changes.values()], empty };
            break;
          }
          layout = current.chunkLayoutRevision;
        }
        if (activity?.revision !== session.sourceRevision) throw new Error('The recording changed while checking tab activity. Reopen Export to try again.');
      }
      const empty = new Set(activity.empty);
      const tabs = empty.size ? model.tabs.map(t => empty.has(t.tabId) ? { ...t, emptyReplay: true } : t) : model.tabs;
      h.exportSnapshot = { model: { ...model, tabs, videoEventActivity: activity.items, videoChanges: activity.changes }, selfTerms: self };
      markEmptyLanes(empty);
    }
    if (state.disposed) return;
    if (agentVideo) {
      agentVideo.signal.throwIfAborted();
      const store = await import('./db.js');
      const latest = !state.disposed && await store.get(state.db, 'sessions', state.sessionId);
      agentVideo.signal.throwIfAborted();
      if (!matchingAgentRecording(latest, agentVideo.revision)) return { status: 'failed', reason: 'stale' };
      if (agentVideo.deferred && (document.hidden || document.visibilityState !== 'visible')) {
        return { status: 'failed', reason: 'window-hidden' };
      }
      return mod.startAgentVideo(state, h, agentVideo);
    }
    if (oneClick === 'clean') await mod.startOwnerClean(state, h, cleanToken);
    else if (oneClick) mod.startDefaultVideo(state, h);
    else {
      if (!panesOpen()) { panesForExport = true; setPanesOpen(true); }
      exportPane?.close();
      exportPane = null;
      const pane = mod.openExportPane(state, { ...h, pane: $('#insExport'), close: closeInspector, style: styleOf, setFormat: setExportFormat, changed: () => { if (exportPane) syncFrame(); } });
      exportPane = pane;
      showInspectorTab('export');
      $('#insExport [data-go]')?.focus({ preventScroll: true });
    }
  } catch (e) {
    if (agentVideo) return { status: agentVideo.signal.aborted ? 'cancelled' : 'failed' };
    if (!state.disposed) toast(e.message || 'The export could not be prepared.', 'triangle-alert');
  }
  finally { state.preparingExport = false; waiting?.root.remove(); }
}

function matchingAgentRecording(session, revision) {
  return !!revision && !!session?.endedAt && session.sourceRevision === revision &&
    !session.discardedAt && !session.pendingScreenTrim && !state.exportSourceIncomplete;
}

const videoBusy = () => state.exporting || state.preparingExport || trimming || !!exportPane ||
  !!document.querySelector('#trimDialog[open]');

async function refreshAsideTurn(id) {
  await viewerReady;
  if (id !== state.sessionId || state.disposed || !state.model || !state.db) return;
  await finishTabLoad?.();
  if (state.exporting || state.preparingExport || trimming) {
    setTimeout(() => refreshAsideTurn(id).catch(console.warn), 1000);
    return;
  }
  const { get, getAllBySession } = await import('./db.js');
  const session = await get(state.db, 'sessions', id);
  if (!session || session.trim || session.discardedAt || session.chatRev === state.model.session.chatRev) return;
  const steps = (await getAllBySession(state.db, 'steps', id)).map(s => protectedStep(s, true));
  if (state.disposed) return;
  const chat = maskChat(chatOf(steps, null, false, session), session);
  const facts = traceRows(steps, session);
  for (const m of new Set([state.sourceModel, state.stageSource, state.model])) {
    m.session = session;
    m.chat = m.said = chat;
    m.traceRows = facts.traceRows;
    m.end = Math.max(m.end, chat.at(-1)?.ts ?? 0);
  }
  state.videoEventActivity = null;
  applyRemovedLanes({ session, chat, end: state.sourceModel.end });
  mountChatMask();
}

if (isExt) chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.cmd === 'aside.turn' && sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL(chrome.runtime.getManifest().background.service_worker)) refreshAsideTurn(msg.id).catch(console.warn);
});

async function runAgentVideo(id, revision, signal, { deferred, onDetailToast, onBackground, surface, onScreen, choices } = {}) {
  await viewerReady;
  signal.throwIfAborted();
  if (videoBusy() || (!deferred && deferredVideo)) return { reason: 'busy' };
  if (state.sessionId !== id || demo || !state.model || state.disposed) return { reason: 'stale' };
  await finishTabLoad?.();
  signal.throwIfAborted();
  const store = await import('./db.js');
  const latest = !state.disposed && await store.get(state.db, 'sessions', id);
  if (!matchingAgentRecording(latest, revision) || !state.settings.replayOffline ||
      (!state.replay && state.model.session.sourceRevision !== revision)) return { reason: 'stale' };
  if (videoBusy() || (!deferred && deferredVideo)) return { reason: 'busy' };
  return openExport({ signal, revision, deferred, onDetailToast, onBackground, surface, onScreen, choices: videoChoices(choices) });
}

if (isExt && window === window.top) chrome.runtime.onConnect.addListener(port => {
  if (port.name !== VIDEO_PORT || port.sender?.id !== chrome.runtime.id || port.sender?.url !== chrome.runtime.getURL(chrome.runtime.getManifest().background.service_worker)) return;
  const ctl = new AbortController();
  port.onDisconnect.addListener(() => ctl.abort());
  port.onMessage.addListener(async function run({ id, revision, allowDefer, onScreen, choices } = {}) {
    port.onMessage.removeListener(run);
    let result, manualNotice;
    try {
      // The worker turns a hidden-Studio render into a job and answers the agent once the background renderer is chosen.
      const onBackground = allowDefer === true ? () => { try { port.postMessage({ type: 'background' }); } catch { /* port closed */ } } : null;
      result = await runAgentVideo(id, revision, ctl.signal, { onDetailToast: notice => { manualNotice = notice; }, onBackground,
        onScreen: onScreen !== false, choices });
      const offer = allowDefer === true && result?.background === true && deferredVideoOffer(result);
      const owner = offer && !ctl.signal.aborted && await deferredStudioOwner(offer.reason);
      if (owner && !ctl.signal.aborted && !state.disposed && !deferredVideo && !videoBusy()) {
        const waiting = deferredVideo = waitForDeferredVideo({
          port, signal: ctl.signal, owner, offer,
          diag: diagLog.log,
          accepted: () => manualNotice?.remove(),
          offlineSettings: changes => !Object.hasOwn(changes, P.SETTINGS_KEY) ||
            P.withDefaults(changes[P.SETTINGS_KEY].newValue).replayOffline,
          render: (signal, surface) => runAgentVideo(id, revision, signal, { deferred: true, surface, choices }),
        });
        try { await waiting.done; }
        finally { if (deferredVideo === waiting) deferredVideo = null; }
        return;
      }
    } catch (e) { result = { status: 'failed' }; }
    const { background, ...reply } = result || { status: 'failed' };
    if (!ctl.signal.aborted) try { port.postMessage(reply); } catch (e) { /* port closed */ }
  });
});
