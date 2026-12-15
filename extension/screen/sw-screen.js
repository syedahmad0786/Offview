// Service-worker side of screen and app lanes: opens the capture window, writes lane steps (started, ended,
// markers, left/back in the browser) into the session's step log, and answers the screen commands.
// Installed from sw.js with installScreen(deps); deps = { getState, addStep, diag, summarize?, updateSession? }.
import { openScreenDB, getLanes, allLanes, updateLane, trimSessionScreens } from './store.js';
import { MAX_SCREEN_MASKS, sanitizeBoxes } from '../core/screen-blur.js';
import { pickMarkerLane, screenStep } from '../core/screen-steps.js';
import { windowReceipt } from '../core/window-coverage.js';
import { hasNative, hasNativeApp, nativeFocus, nativeState, startWindow, stopWindows } from './native-capture.js';

const CAPTURE = 'capture.html';
const SHARE = 'screen/share.html';
const shared = async msg => {
  try { return await chrome.runtime.sendMessage(msg); } catch { return null; }
};
const sharedState = () => shared({ share: 'state' });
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

export async function stopShare(sessionId, endedAt, handBack = false) {
  await Promise.all([stopWindows(sessionId, endedAt, handBack), shared({ share: handBack ? 'return' : 'stop', sessionId, endedAt })]);
  const key = appKey(sessionId);
  const app = (await chrome.storage.session.get(key))[key];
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
let deps = null, sdb = null, reconciling = null, opening = null;
const screenDb = () => (sdb ||= openScreenDB().catch((e) => { sdb = null; throw e; }));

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
    return { screenBytes: lanes.reduce((a, l) => a + (l.bytes || 0), 0), screenLanes: lanes.map((l) => ({ laneId: l.laneId, label: l.label || '', surface: l.surface || '' })) };
  } catch (e) {
    if (required) throw e;
    return {};
  }
}

export async function trimScreens(sessionId, range) {
  await reconcileLanes();
  const result = await trimSessionScreens(await screenDb(), sessionId, range);
  if (result.gone) throw new Error('The recording was deleted.');
  return result;
}

export async function liveLanes(sessionId) {
  try { return (await getLanes(await screenDb(), sessionId)).filter((l) => l.state === 'live'); } catch (e) { return []; }
}

export async function windowCapture(sessionId, screen) {
  const request = { startedBy: { screen } };
  try {
    const [session, lanes] = await Promise.all([deps.getSession(sessionId), getLanes(await screenDb(), sessionId)]);
    if (!session) return windowReceipt(request, null);
    const key = appKey(sessionId);
    const picking = !session.endedAt && session.appWindowRequests && (await chrome.storage.session.get(key))[key]?.token;
    const rows = lanes.some(l => l.covers?.length) ? await deps.getSteps(sessionId).catch(() => []) : [];
    return windowReceipt(session, lanes, { browserPending: hasNative(sessionId), appPending: !!picking || hasNativeApp(sessionId), rows });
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

const nativeEvents = {
  touch: id => deps.touch(id),
  unmatched: id => deps.updateSession(id, { windowTargetMismatch: true }),
  missed: (id, windowMissed) => deps.updateSession(id, { windowMissed }),
  started: l => laneStep(l.sessionId, l.laneId, 'screen', l.label, l.startedAt, { surface: l.surface }),
  async ended(l, result) {
    if (result.endReason === 'scope lost' && !result.frames) await deps.updateSession(l.sessionId, { windowScopeLost: true });
    const windowMissed = { unavailable: 'window', error: 'helper', disconnected: 'helper' }[result.endReason];
    if (windowMissed && !result.frames && l.source === 'session-share') await deps.updateSession(l.sessionId, { windowMissed });
    await laneStep(l.sessionId, l.laneId, 'screen-end', l.label, result.endedAt, { reason: result.endReason });
    await updateLane(await screenDb(), l.sessionId, l.laneId, () => ({ endLogged: true }));
  },
};

function reconcileLanes() {
  if (reconciling) return reconciling;
  reconciling = (async () => {
    const db = await screenDb();
    // live lanes with no capture window, and lanes the window ended but whose end never reached this worker (the
    // window closed between writing the lane and sending its end event): one end step each
    const lanes = (await allLanes(db)).filter((l) => l.state === 'live' || (l.state === 'ended' && l.endLogged === false));
    if (!lanes.length) return;
    const [capture, share] = await Promise.all([captureContext(), sharedState()]);
    for (const lane of lanes) {
      if (lane.source === 'session-share' || lane.source === 'agent-app') {
        if (hasNative(lane.sessionId, lane.laneId)) continue;
        if (share?.live?.some(s => s.sessionId === lane.sessionId && s.laneId === lane.laneId)) continue;
      } else if (capture) continue;
      let end;
      const result = await updateLane(db, lane.sessionId, lane.laneId, (cur) => {
        if (cur.state === 'live') { end = { endedAt: cur.lastFrameAt || cur.startedAt, reason: 'interrupted' }; return { state: 'ended', endReason: 'interrupted', endedAt: end.endedAt, endLogged: true }; }
        if (cur.state === 'ended' && cur.endLogged === false) { end = { endedAt: cur.endedAt || cur.lastFrameAt || cur.startedAt, reason: cur.endReason || 'stopped' }; return { endLogged: true }; }
      });
      if (result?.updated) await laneStep(lane.sessionId, lane.laneId, 'screen-end', lane.label, end.endedAt, { reason: end.reason });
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
      return { lanes: (await getLanes(await screenDb(), id)).map(({ act, decoderConfig, ...l }) => l) };
    }
    case 'session.screenBlur': {
      // manual blur boxes on screen lanes (core/screen-blur.js); replaces the stored list
      if (!deps.updateSession) return { error: 'not available' };
      if (!Array.isArray(msg.boxes) || msg.boxes.length > MAX_SCREEN_MASKS) return { error: 'Invalid screen mask list or too many masks.' };
      const boxes = sanitizeBoxes(msg.boxes);
      if (boxes.length !== msg.boxes.length) return { error: 'Invalid screen mask. No changes saved.' };
      if (!await deps.updateSession(msg.id, { screenBlur: boxes })) return { error: 'Recording no longer exists.' };
      return { ok: true, boxes };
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
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.afrState?.oldValue?.recording && !changes.afrState?.newValue?.recording) reconcileLanes().catch(() => {});
  });
  reconcileLanes().catch(() => {});
}
