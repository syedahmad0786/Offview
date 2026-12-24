// Service-worker side of screen and app lanes: opens the capture window, writes lane steps (started, ended,
// markers, left/back in the browser) into the session's step log, and answers the screen commands.
// Installed from sw.js with installScreen(deps); deps = { getState, addStep, diag, summarize?, updateSession? }.
import { openScreenDB, dropTabPictures, getLanes, allLanes, updateLane, trimSessionScreens } from './store.js';
import { MAX_SCREEN_MASKS, sanitizeBoxes } from '../core/screen-blur.js';
import { pickMarkerLane, screenStep } from '../core/screen-steps.js';
import { windowReceipt } from '../core/window-coverage.js';
import { CONTENT_MATCHES } from '../core/inject.js';
import { owns } from '../core/session-membership.js';
import { endPart, isTabVideo, startPart } from '../core/tab-video.js';
import { delay } from './delay.js';
import { GUARD_FILES, installPictures } from './tab-pictures.js';
import { hasNative, hasNativeApp, heldWindow, windowChoice, nativeFocus, nativeState, startWindow, stopWindows } from './native-capture.js';

const CAPTURE = 'capture.html';
const SHARE = 'screen/share.html';
const shared = async msg => {
  try { return await chrome.runtime.sendMessage(msg); } catch { return null; }
};
// SILENT: the page is there and does not answer. (Without it, the answer is null or undefined at once.)
const SHARED_MS = 2000, SILENT = Symbol('silent');
const soon = (promise) => Promise.race([promise, delay(SHARED_MS, SILENT)]);
const sharedState = () => soon(shared({ share: 'state' }));
const appKey = id => 'screen-app:' + id;

async function foreground() {
  const windows = await chrome.windows.getAll().catch(() => []);
  const win = windows.find(w => w.focused && w.state !== 'minimized');
  const [tab] = win ? await chrome.tabs.query({ windowId: win.id, active: true }).catch(() => []) : [];
  return { tabId: tab?.id ?? null, multipleWindows: windows.length > 1 };
}

function session(state, focus) {
  return { sessionId: state.sessionId, startedAt: state.startedAt, quality: state.settings?.screenQuality || 'standard', ...focus };
}

export async function startShare(state) {
  if (state.startedBy || state.via === 'agent' || state.capture) {
    if (state.capture && state.startedBy?.screen === 'window') await startWindow(await screenDb(), state, nativeEvents);
    return;
  }
  if (await startWindow(await screenDb(), state, nativeEvents).catch(() => false)) return;
  if (!(await sharedState())?.armed) return;
  await shared({ share: 'start', ...session(state, await foreground()) });
}

// agent: only an app that the person gave the task can be recorded in the shared page. Without one nothing there is waited for.
export async function stopShare(sessionId, endedAt, handBack = false, agent = false) {
  const key = appKey(sessionId);
  const app = (await chrome.storage.session.get(key))[key], told = shared({ share: handBack ? 'return' : 'stop', sessionId, endedAt });
  await Promise.all([stopWindows(sessionId, endedAt, handBack), agent && !app ? soon(told) : told]);
  if (app) {
    await chrome.storage.session.remove(key);
    if (app.tabId != null) {
      const tab = await chrome.tabs.get(app.tabId).catch(() => null);
      if (tab?.url === app.url) await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
}

export async function takeApp(sessionId, name, release, share = false) {
  const key = appKey(sessionId);
  const current = (await chrome.storage.session.get(key))[key];
  if (release) {
    if (current?.name !== name) return null;
    await stopShare(sessionId, Date.now(), true);
    return 'released';
  }
  if (current?.name === name && (current.token || hasNativeApp(sessionId))) return 'already-requested';
  await stopShare(sessionId, Date.now(), true);
  if (!share) {
    if (!await startWindow(await screenDb(), { sessionId }, nativeEvents, name)) return 'unavailable';
    await chrome.storage.session.set({ [key]: { name } });
    return 'native';
  }
  const token = crypto.randomUUID();
  const url = chrome.runtime.getURL('screen/app.html#' + token);
  await chrome.storage.session.set({ [key]: { name, token, url } });
  try {
    const tab = await chrome.tabs.create({ url, active: false });
    await chrome.storage.session.set({ [key]: { name, token, url, tabId: tab.id } });
  } catch (e) {
    await chrome.storage.session.remove(key);
    throw e;
  }
  return 'requested';
}

async function grant(appId) {
  const focus = await foreground();
  const live = deps.active();
  if (!appId) return { sessions: live.filter(s => !s.startedBy && s.via !== 'agent' && !hasNative(s.sessionId)).map(s => session(s, focus)) };
  for (const st of live) {
    if (!['window', 'app'].includes(st.startedBy?.screen)) continue;
    const key = appKey(st.sessionId);
    const app = (await chrome.storage.session.get(key))[key];
    if (app?.token === appId) return { name: app.name, sessions: [session(st, focus)] };
  }
  return { error: 'The app request expired.' };
}

// ---------- tab video (agent/tab-video.mjs, screen/tab-stream.js) ----------
const GUARD = { id: 'offview-pictures', js: GUARD_FILES };

// Runs once an agent browser records, before the agent gets its address: every page from then on answers for itself
// whether it may be pictured, and the shared offscreen page holds the encoders.
async function openTabVideo(sessionId) {
  const [guard] = await chrome.scripting.getRegisteredContentScripts({ ids: [GUARD.id] });
  if (!guard) await chrome.scripting.registerContentScripts([{ ...GUARD, matches: ['<all_urls>'], allFrames: true, matchOriginAsFallback: true, runAt: 'document_start', persistAcrossSessions: false }]);
  for (const tab of await chrome.tabs.query({ url: CONTENT_MATCHES })) {
    chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: GUARD.js, injectImmediately: true }).catch(() => {});
  }
  return await openEncoder() && !!deps.active().find(s => s.sessionId === sessionId);
}

// The shared offscreen page that holds the encoders. false: another one is open, and Chrome allows only one.
async function openEncoder() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return existing[0].documentUrl === chrome.runtime.getURL(SHARE);
  await chrome.offscreen.createDocument({ url: SHARE, reasons: ['WORKERS'], justification: 'Encode the video of background tabs while an agent records them.' });
  return true;
}

async function closeTabVideo() {
  await chrome.scripting.unregisterContentScripts({ ids: [GUARD.id] }).catch(() => {});
}

// May pictures be taken on this address? Both the settings the recording started with and today's must allow it.
async function pictureRule(url, tabId) {
  const P = globalThis.ABX.privacy;
  const film = pictures.of(tabId);
  const state = deps.active().find(s => film ? s.sessionId === film && owns(s.scope, tabId) : s.keeper);
  if (!state) return null;
  const saved = (await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY];
  const all = [state.settings, saved].map(P.withDefaults);
  if (all.some(s => P.excludedBy(url, s))) return { url, sessionId: state.sessionId, ok: false, reason: 'excluded' };
  return all.some(s => P.strictFor(url, s)) ? { url, sessionId: state.sessionId, ok: false, reason: 'strict' } : { url, sessionId: state.sessionId, ok: true };
}

export let pictures = null;
let deps = null, sdb = null, reconciling = null, opening = null;
const screenDb = () => (sdb ||= openScreenDB(() => { sdb = null; }).catch((e) => { sdb = null; throw e; }));

async function captureContext() {
  const url = chrome.runtime.getURL(CAPTURE);
  try {
    const list = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
    return list.find((c) => String(c.documentUrl || '').startsWith(url)) || null;
  } catch (e) {
    const tabs = await chrome.tabs.query({ url: url + '*' });
    return tabs.find((t) => String(t.url || '').startsWith(url)) || null;
  }
}

export function openCapture() {
  return opening ||= showCapture().finally(() => { opening = null; });
}

async function showCapture() {
  const st = await deps.getState();
  if (!st || !st.recording || st.via === 'agent') return { error: 'Start a personal recording first, then add a screen or app.' };
  const ctx = await captureContext();
  if (ctx) {
    try { await chrome.windows.update(ctx.windowId, { focused: true, state: 'normal' }); } catch (e) { /* */ }
    return { ok: true, opened: false };
  }
  await reconcileLanes().catch(() => {});
  const at = { width: 440, height: 620 };
  try {
    const cur = await chrome.windows.getLastFocused();
    if (cur && cur.width) { at.left = Math.max(0, cur.left + cur.width - at.width - 24); at.top = Math.max(0, cur.top + 72); }
  } catch (e) { /* default placement */ }
  const w = await chrome.windows.create(Object.assign({ url: CAPTURE, type: 'popup', focused: true }, at));
  return { ok: true, opened: true, windowId: w && w.id };
}

// Summary fields for the session record: screen video bytes and the lanes (name and kind only).
export async function laneSummary(sessionId, required = false) {
  try {
    const lanes = await getLanes(await screenDb(), sessionId);
    return { screenBytes: lanes.reduce((a, l) => a + (l.bytes || 0), 0), ...(lanes.some(isTabVideo) && { tabVideo: true }),
      screenLanes: lanes.filter(l => !isTabVideo(l)).map((l) => ({ laneId: l.laneId, label: l.label || '', surface: l.surface || '' })) };
  } catch (e) {
    if (required) throw e;
    return {};
  }
}

export const savedLanes = async (sessionId) => getLanes(await screenDb(), sessionId);
export async function trimScreens(sessionId, range) {
  await reconcileLanes();
  const result = await trimSessionScreens(await screenDb(), sessionId, range);
  if (result.gone) throw new Error('The recording was deleted.');
  return result;
}

export async function trimTabVideo(sessionId, keptTabIds) { return dropTabPictures(await screenDb(), sessionId, keptTabIds); }

export async function liveLanes(sessionId) {
  try { return (await getLanes(await screenDb(), sessionId)).filter((l) => l.state === 'live' && !isTabVideo(l)); } catch (e) { return []; }
}

export async function windowCapture(sessionId, screen) {
  const request = { startedBy: { screen } };
  try {
    const [session, lanes] = await Promise.all([deps.getSession(sessionId), getLanes(await screenDb(), sessionId)]);
    if (!session) return windowReceipt(request, null);
    const key = appKey(sessionId);
    const picking = !session.endedAt && session.appWindowRequests && (await chrome.storage.session.get(key))[key]?.token;
    const rows = lanes.some(l => l.covers?.length) ? await deps.getSteps(sessionId).catch(() => []) : [];
    return windowReceipt(session, lanes, { browserPending: hasNative(sessionId), browserWaiting: heldWindow(sessionId), choice: windowChoice(sessionId), appPending: !!picking || hasNativeApp(sessionId), rows });
  } catch {
    return windowReceipt(request, null);
  }
}

export async function liveScreenActivity(sessionId) {
  const live = (await liveLanes(sessionId)).filter(l => (l.source === 'session-share' || l.source === 'agent-app') && l.frames > 0);
  if (!live.length) return null;
  return { first: Math.min(...live.map(l => l.firstFrameAt)), last: Math.max(...live.map(l => l.lastChangeAt ?? l.lastFrameAt)) };
}

async function laneStep(sessionId, laneId, kind, label, ts = Date.now(), extra = {}) {
  await deps.addStep(sessionId, Object.assign(screenStep(kind, laneId, label, ts), extra));
}

function target(id, code, patch) {
  deps.diag?.('screen.target', { code: code || 'none', missed: patch.windowMissed || null });
  return deps.updateSession(id, { ...patch, ...(code && { windowMissCode: code }) });
}

const nativeEvents = {
  offerWindow: (...args) => deps.offerWindow(...args),
  touch: id => deps.touch(id),
  // code: which targeting branch missed (core/window-coverage.js), never a title
  unmatched: (id, code) => target(id, code, { windowTargetMismatch: true }),
  missed: (id, windowMissed, code) => target(id, code, { windowMissed }),
  waiting: (id, code) => target(id, code, {}),
  started: l => laneStep(l.sessionId, l.laneId, 'screen', l.label, l.startedAt, { surface: l.surface }),
  async ended(l, result) {
    if (result.endReason === 'scope lost' && !result.frames) await deps.updateSession(l.sessionId, { windowScopeLost: true });
    const windowMissed = { unavailable: 'window', error: 'helper', disconnected: 'helper' }[result.endReason];
    if (windowMissed && !result.frames && l.source === 'session-share') await target(l.sessionId, l.boundsShared ? 'bounds_shared' : result.endCode || result.endReason, { windowMissed });
    await laneStep(l.sessionId, l.laneId, 'screen-end', l.label, result.endedAt, { reason: result.endReason });
    await updateLane(await screenDb(), l.sessionId, l.laneId, () => ({ endLogged: true }));
  },
};

// The page that writes a recording's video did not end it: each lane ends at its last picture, and says why.
async function endTabVideo(sessionId, at, reason) {
  const db = await screenDb();
  for (const lane of await getLanes(db, sessionId)) {
    if (!isTabVideo(lane) || lane.state !== 'live') continue;
    await updateLane(db, sessionId, lane.laneId, (cur) => {
      if (cur.state !== 'live') return;
      const last = cur.lastFrameAt || cur.startedAt, open = cur.parts?.at(-1), gap = open?.to === null && open.kind === 'gap';
      const parts = gap ? cur.parts : startPart(cur.parts || [], last, { kind: 'gap', reason });
      return { state: 'ended', endReason: 'interrupted', endedAt: Math.max(at, last), endLogged: true, parts: endPart(parts, Math.max(at, last)) };
    });
  }
}

function reconcileLanes() {
  if (reconciling) return reconciling;
  reconciling = (async () => {
    const db = await screenDb();
    // live lanes with no capture window, and lanes the window ended but whose end never reached this worker (the
    // window closed between writing the lane and sending its end event): one end step each
    const lanes = (await allLanes(db)).filter((l) => l.state === 'live' || (l.state === 'ended' && l.endLogged === false));
    if (!lanes.length) return;
    const [capture, share] = await Promise.all([captureContext(), sharedState()]);
    if (share === SILENT) return;                // what is live there cannot be told now
    for (const lane of lanes) {
      if (lane.source === 'session-share' || lane.source === 'agent-app' || isTabVideo(lane)) {
        if (hasNative(lane.sessionId, lane.laneId)) continue;
        if (share?.live?.some(s => s.sessionId === lane.sessionId && s.laneId === lane.laneId)) continue;
      } else if (capture) continue;
      let end;
      const result = await updateLane(db, lane.sessionId, lane.laneId, (cur) => {
        if (cur.state === 'live') { end = { endedAt: cur.lastFrameAt || cur.startedAt, reason: 'interrupted' }; return { state: 'ended', endReason: 'interrupted', endedAt: end.endedAt, endLogged: true }; }
        if (cur.state === 'ended' && cur.endLogged === false) { end = { endedAt: cur.endedAt || cur.lastFrameAt || cur.startedAt, reason: cur.endReason || 'stopped' }; return { endLogged: true }; }
      });
      if (result?.updated && !isTabVideo(lane)) await laneStep(lane.sessionId, lane.laneId, 'screen-end', lane.label, end.endedAt, { reason: end.reason });
    }
  })().finally(() => { reconciling = null; });
  return reconciling;
}

export async function addMarker({ laneId = null, label = '', via = 'page' } = {}) {
  const st = await deps.getState();
  if (!st || !st.recording) return { error: 'Not recording' };
  await reconcileLanes().catch(() => {});
  let lanes = [];
  if (await captureContext().catch(() => null)) {
    const capture = await chrome.runtime.sendMessage({ cmd: 'capture.list' }).catch(() => null);
    const active = new Set(capture?.sources?.filter((s) => s.state === 'live' && s.sessionId === st.sessionId).map((s) => s.laneId));
    lanes = (await liveLanes(st.sessionId)).filter((l) => active.has(l.laneId));
  }
  const lane = laneId != null ? lanes.find((l) => l.laneId === Number(laneId)) : pickMarkerLane(lanes);
  // A marker with no screen source goes on the session as a whole (lane 0), so a shortcut press is never lost.
  const id = lane ? lane.laneId : 0;
  const ts = Date.now();
  await laneStep(st.sessionId, id, 'marker', String(label || '').slice(0, 120), ts, { via });
  deps.diag('screen.marker', { via, lane: !!lane });
  return { ok: true, laneId: id, ts };
}

let away = null, awayTimer = null;
const AWAY_SETTLE_MS = 600;
// Focus moving between two Chrome windows passes through WINDOW_ID_NONE for a moment; only a focus loss that is
// still there after AWAY_SETTLE_MS means another app has the focus.
function onFocus(windowId) {
  clearTimeout(awayTimer);
  if (windowId === chrome.windows.WINDOW_ID_NONE) { awayTimer = setTimeout(() => { leave().catch(() => {}); }, AWAY_SETTLE_MS); return; }
  back().catch(() => {});
}

async function leave() {
  if (away) return;
  const wins = await chrome.windows.getAll().catch(() => []);
  if (wins.some((w) => w.focused)) return;
  const st = await deps.getState();
  if (!st || !st.recording) return;
  const lanes = await liveLanes(st.sessionId);
  if (!lanes.length) return;
  const lane = pickMarkerLane(lanes);
  away = { ts: Date.now() - AWAY_SETTLE_MS, laneId: lane.laneId, sessionId: st.sessionId };
  await laneStep(st.sessionId, lane.laneId, 'away', '', away.ts);
}

async function back() {
  if (!away) return;
  const a = away; away = null;
  const st = await deps.getState();
  if (!st || st.sessionId !== a.sessionId) return;
  await laneStep(a.sessionId, a.laneId, 'back', '', Date.now(), { awayMs: Date.now() - a.ts });
}

export async function screenCommand(msg, sender) {
  switch (msg.cmd) {
    case 'screen.native': return nativeState();
    case 'screen.granted':
      if (sender.url !== chrome.runtime.getURL(SHARE) || sender.tab) return { error: 'Only Offview can start sharing.' };
      return grant(msg.appId);
    case 'screen.open': return openCapture();
    case 'screen.mark': return addMarker({ laneId: msg.laneId, label: msg.label, via: msg.via || 'page' });
    case 'screen.list': {
      await reconcileLanes();
      const st = await deps.getState();
      const id = msg.sessionId || (st && st.sessionId);
      if (!id) return { lanes: [] };
      return { lanes: (await getLanes(await screenDb(), id)).filter(l => !isTabVideo(l)).map(({ act, decoderConfig, ...l }) => l) };
    }
    case 'session.screenBlur': {
      // manual blur boxes on screen lanes (core/screen-blur.js); replaces the stored list
      if (!deps.updateSession) return { error: 'not available' };
      if (!Array.isArray(msg.boxes) || msg.boxes.length > MAX_SCREEN_MASKS) return { error: 'Invalid screen mask list or too many masks.' };
      const boxes = sanitizeBoxes(msg.boxes);
      if (boxes.length !== msg.boxes.length) return { error: 'Invalid screen mask. No changes saved.' };
      const row = await deps.updateSession(msg.id, current => ({
        screenBlur: boxes, ...(current.sourceRevision && { sourceRevision: crypto.randomUUID(), priorRevision: current.sourceRevision, earlierRevisions: undefined }),
      }));
      if (!row) return { error: 'Recording no longer exists.' };
      return { ok: true, boxes, sourceRevision: row.sourceRevision, priorRevision: row.priorRevision };
    }
    case 'screen.stop': return chrome.runtime.sendMessage({ cmd: 'capture.stop', laneId: msg.laneId }).catch((e) => ({ error: String(e && e.message || e) }));
    case 'screen.event': {
      const automatic = sender?.url === chrome.runtime.getURL(SHARE) && !sender.tab;
      if (!automatic && !String(sender?.url || '').startsWith(chrome.runtime.getURL(CAPTURE))) return { error: 'screen events come from the capture window only' };
      const st = await deps.getState();
      if (!msg.sessionId || (!automatic && st && st.sessionId !== msg.sessionId && msg.kind === 'start')) return { error: 'not the current recording' };
      if (msg.kind === 'start') { await laneStep(msg.sessionId, Number(msg.laneId), 'screen', msg.label, msg.ts || Date.now(), { surface: msg.surface }); deps.diag('screen.start', { surface: msg.surface }); }
      else if (msg.kind === 'end') {
        if (automatic && msg.appId) {
          const key = appKey(msg.sessionId);
          const app = (await chrome.storage.session.get(key))[key];
          if (app?.token === msg.appId) await chrome.storage.session.set({ [key]: { name: app.name } });
        }
        await laneStep(msg.sessionId, Number(msg.laneId), 'screen-end', msg.label, msg.ts || Date.now(), { reason: msg.reason });
        await updateLane(await screenDb(), msg.sessionId, Number(msg.laneId), () => ({ endLogged: true })).catch(() => {});
        deps.diag('screen.end', { reason: msg.reason });
        // the last lane of a stopped recording ends after Stop's summary: refresh its sizes
        if (!automatic && deps.summarize && (!st || !st.recording || st.sessionId !== msg.sessionId)) deps.summarize(msg.sessionId).catch(() => {});
      }
      else if (msg.kind === 'save-failed') deps.diag('screen.save_failed', { laneId: Number(msg.laneId), quota: msg.quota === true });
      return { ok: true };
    }
  }
  return undefined;
}

export const SCREEN_CMDS = new Set(['screen.open', 'screen.mark', 'screen.list', 'screen.stop', 'screen.event', 'screen.granted', 'screen.native', 'session.screenBlur']);

export function installScreen(d) {
  deps = d;
  pictures = installPictures({ allowed: deps.mayFilm, active: deps.active, aliasOf: deps.aliasOf, tell: deps.tellVideo, lost: deps.videoLost, away: deps.videoAway, openEncoder, endVideo: endTabVideo, log: (event, fields) => deps.diag(event, fields) });
  let focusQueue = Promise.resolve();
  const changed = () => {
    if (!deps.active().length) return;
    const ts = Date.now();
    const current = foreground();
    focusQueue = focusQueue.then(async () => shared({ share: 'focus', ...await current, ts })).catch(() => {});
  };
  chrome.tabs.onActivated?.addListener(nativeFocus);
  chrome.tabs.onActivated?.addListener(changed);
  chrome.windows?.onCreated?.addListener(changed);
  chrome.windows?.onRemoved?.addListener(changed);
  chrome.windows?.onFocusChanged?.addListener(changed);
  chrome.windows?.onFocusChanged?.addListener(onFocus);
  if (globalThis.ABX) globalThis.ABX.tabVideo = { open: openTabVideo, close: closeTabVideo };
  chrome.runtime.onMessage?.addListener((msg, sender, reply) => {
    if (!msg?.offviewPictures || sender.id !== chrome.runtime.id || !sender.tab) return;
    if (msg.offviewPictures === 'acted') return void pictures.acted(sender.tab.id);
    if (msg.offviewPictures === 'moved') return void pictures.moved(sender.tab.id);
    if (msg.offviewPictures !== 'rule') return;
    // Chrome names the address a page was loaded with, and for a new frame sometimes still about:blank. Offview's own
    // script says where the page is now, which counts when it is on the site Chrome names (a sandboxed frame has none).
    const site = /^https?:/.test(sender.origin) ? sender.origin : null;
    const now = /^https?:/.test(msg.url) && (!site || new URL(msg.url).origin === site) ? msg.url : sender.url;
    pictureRule(now, sender.tab.id).then(reply, () => reply(null));
    return true;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[globalThis.ABX?.privacy?.SETTINGS_KEY] && deps.active().some(s => s.keeper || s.pictures)) {
      chrome.tabs.query({}).then(tabs => { for (const t of tabs) chrome.tabs.sendMessage(t.id, { offviewPictures: 'rule' }).catch(() => {}); }).catch(() => {});
    }
    if (area === 'local' && changes.afrState?.oldValue?.recording && !changes.afrState?.newValue?.recording) reconcileLanes().catch(() => {});
  });
  reconcileLanes().catch(() => {});
}
