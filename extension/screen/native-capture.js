import { windowConsent } from '../agent/consent.js';
import { nextLaneId, qualityFor } from '../core/screen-lane.js';
import { getLanes, updateLane } from './store.js';
import { nativeStream } from './native-stream.js';

const streams = new Map();
const waiting = new Set();
// Tasks whose window was there but not visible at Start (minimized, or no usable bounds yet): their window lane
// starts when that same window is restored. sessionId -> { db, state, events, code }
const held = new Map();
const LATER = new Set(['minimized', 'bounds']);
const RACE = new Set(['caller_tab', 'bounds']);
const RETRY = { tries: 5, ms: 200 };
// The helper's window handle for a browser window it filmed, so a later lane of that window asks for that exact window,
// even when another Aside window now has the same bounds. windowId -> hwnd
const pins = new Map();
const near = (a, b) => Math.abs(a.left - b.left) <= 12 && Math.abs(a.top - b.top) <= 12 && Math.abs(a.width - b.width) <= 24 && Math.abs(a.height - b.height) <= 24;
let port = null, revision = 0;
let failure = false;
const notify = () => chrome.runtime.sendMessage({ screenChanged: true }).catch(() => {});
const receive = m => {
  if (m?.type !== 'screen' || m.v !== 1) return;
  const active = streams.get(m.id);
  if (!active || active.port !== port) return;
  active.stream.receive(m);
};

export function screenPort(next) {
  if (port === next) return;
  port?.onMessage.removeListener(receive);
  for (const s of streams.values()) s.stream.interrupt('disconnected');
  revision++;
  port = next;
  port?.onMessage.addListener(receive);
  if (port) for (const resolve of waiting) resolve();
  notify();
}

export const hasNative = (sessionId, laneId) => [...streams.values()].some(s => s.sessionId === sessionId && (laneId == null ? !s.app : s.laneId === laneId));
export const hasNativeApp = sessionId => [...streams.values()].some(s => s.sessionId === sessionId && s.app);
export const heldWindow = sessionId => held.get(sessionId)?.code ?? null;
export const windowChoice = sessionId => held.get(sessionId)?.offer?.number;

export async function nativeState() {
  return { available: !!port, enabled: await windowConsent(), active: streams.size, failure };
}

export async function stopWindows(sessionId, endedAt = Date.now(), appOnly = false) {
  if (!sessionId) revision++;
  if (!appOnly) {
    for (const [id, h] of held) {
      if (sessionId && id !== sessionId) continue;
      held.delete(id);
      h.offer?.remove();
      if (h.state.capture) await h.events.missed(id, h.code === 'identity' ? 'window' : 'minimized', h.code).catch(() => {});
    }
  }
  const target = [...streams.values()].filter(s => (!sessionId || s.sessionId === sessionId) && (!appOnly || s.app));
  await Promise.all(target.map(s => { s.cancelled = true; return s.stream.stop(endedAt); }));
  if (!sessionId) notify();
}

export function nativeFocus({ windowId, tabId }) {
  const ts = Date.now();
  for (const s of streams.values()) {
    if (s.app || s.windowId !== windowId || s.foreground.at(-1)?.tabId === tabId) continue;
    if (s.named && s.stream.stopping()) continue;
    if (s.named && !s.named.includes(tabId)) {
      s.stream.stop(Math.max(ts, s.startedAt), 'scope lost');
      continue;
    }
    if (ts < s.startedAt) continue;
    s.foreground.push({ ts, tabId });
    updateLane(s.db, s.sessionId, s.laneId, () => ({ foreground: s.foreground })).catch(() => {});
  }
}

// The window a task's lane films, by the browser's own window id: the caller's window (agent page), the named
// tabs' window, or the scope's. Never another window. A miss carries a branch code, never a title.
export async function asideTarget({ capture, scope }) {
  const normal = { windowTypes: ['normal'], populate: true };
  const windowId = capture ? capture.windowId : scope?.windowId;
  let win;
  if (capture?.soleWindow) {
    const windows = await chrome.windows.getAll(normal);
    if (windows.length !== 1 || windows[0].incognito) return { miss: 'not_sole_window' };
    if (streams.size) return { miss: 'sole_window_busy' };
    win = windows[0];
  } else {
    if (capture && (!Number.isSafeInteger(windowId) || windowId < 0)) return { miss: 'no_window_id' };
    win = await (windowId == null ? chrome.windows.getLastFocused(normal) : chrome.windows.get(windowId, normal)).catch(() => null);
    if (!win) {
      if (windowId != null) pins.delete(windowId);
      return { miss: 'window_gone' };
    }
  }
  if (win.type !== 'normal') return { miss: 'not_normal' };
  const tabs = win.tabs || [];
  const tabId = tabs.find(t => t.active)?.id ?? null;
  if (capture?.callerId != null && !tabs.some(t => t.id === capture.callerId)) return { miss: 'caller_tab', windowId: win.id };
  if (capture?.tabIds && (!capture.tabIds.includes(tabId) || !capture.tabIds.every(id => tabs.some(t => t.id === id)))) return { miss: 'tabs', windowId: win.id };
  // A request without bounds cannot tell the browser window from Aside's other windows: a minimized window waits.
  if (win.state === 'minimized') return { miss: 'minimized', windowId: win.id };
  const { left, top, width, height } = win;
  if (![left, top, width, height].every(Number.isInteger) || width < 1 || height < 1) return { miss: 'bounds', windowId: win.id };
  const bounds = { left, top, width, height };
  // Another Aside window (an app or popup window) at the same place: the helper, matching by bounds, cannot tell
  // them apart. Asked anyway; the code explains a refusal.
  const others = await chrome.windows.getAll({ windowTypes: ['app', 'popup'] }).catch(() => []);
  const shared = others.some(o => o.id !== win.id && o.state !== 'minimized' && near(o, bounds));
  const hwnd = capture?.asideTaskWindow ? [...streams.values()].find(s => s.windowId === win.id && s.verified && !s.stream.stopping())?.verified : pins.get(win.id);
  return { target: { kind: 'aside', bounds, ...(hwnd && { hwnd }) }, windowId: win.id, tabId, ...(shared && { boundsShared: true }) };
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// The caller's tab can reach its window's tab list a moment after the start request: look again briefly.
async function locate(state) {
  for (let i = 0; ; i++) {
    const found = await asideTarget(state).catch(() => ({ miss: 'lookup_failed' }));
    if (!found.miss || !RACE.has(found.miss) || i >= RETRY.tries) return found;
    await pause(RETRY.ms);
  }
}

let unwatch = null, checking = false;
function watch() {
  if (unwatch) return;
  const check = () => { recheck().catch(() => {}); };
  const sources = [chrome.windows.onBoundsChanged, chrome.windows.onFocusChanged, chrome.windows.onRemoved].filter(Boolean);
  for (const e of sources) e.addListener(check);
  const timer = setInterval(check, 1000);
  unwatch = () => { for (const e of sources) e.removeListener(check); clearInterval(timer); unwatch = null; };
}

export async function recheck() {
  if (checking) return;
  checking = true;
  try {
    for (const [id, h] of [...held]) {
      if (h.code === 'identity') continue;
      const found = await asideTarget(h.state).catch(() => ({ miss: 'lookup_failed' }));
      if (held.get(id) !== h || (found.miss && LATER.has(found.miss))) continue;
      const miss = (reason, code) => {
        if (held.get(id) !== h) return null;
        held.delete(id);
        return h.state.capture ? h.events.missed(id, reason, code).catch(() => {}) : null;
      };
      if (found.miss) {
        failure = true;
        await miss('window', found.miss);
        continue;
      }
      if (!await windowConsent()) { await miss('off'); continue; }
      if (!port) { await miss('helper'); continue; }
      // stays held, so Stop can cancel it, until the stream is registered
      await film(h.db, h.state, h.events, found, null, Date.now(), h.code, () => held.get(id) === h && held.delete(id));
    }
  } finally {
    checking = false;
    if (![...held.values()].some(h => h.code !== 'identity')) unwatch?.();
  }
}

export async function startWindow(db, state, events, app = null) {
  if (!port && await windowConsent()) {
    await new Promise(resolve => {
      const ready = () => { clearTimeout(timer); waiting.delete(ready); resolve(); };
      const timer = setTimeout(ready, 1000);
      if (port) ready(); else waiting.add(ready);
    });
  }
  const { sessionId } = state;
  const miss = async (reason, code) => { if (state.capture) await events.missed(sessionId, reason, code).catch(() => {}); };
  if (!await windowConsent()) { await miss('off'); return false; }
  if (!port) { await miss('helper'); return false; }
  const source = app ? { target: { kind: 'app', name: app } } : await locate(state);
  if (source.miss) {
    failure = true;
    notify();
    if (!state.capture?.soleWindow && source.windowId != null && LATER.has(source.miss)) {
      // that exact window from now on, even where the start named none (personal recordings)
      const pinned = state.capture ? { ...state, capture: { ...state.capture, windowId: source.windowId } }
        : { ...state, scope: { ...state.scope, windowId: source.windowId } };
      held.set(sessionId, { db, state: pinned, events, code: source.miss });
      if (state.capture) await events.waiting(sessionId, source.miss).catch(() => {});
      watch();
    } else if (state.capture?.tabIds?.length) await events.unmatched(sessionId, source.miss);
    else await miss('window', source.miss);
    return true;
  }
  return film(db, state, events, source, app, app ? Date.now() : state.startedAt);
}

async function waitForIdentity(db, state, events, windowId) {
  const { sessionId } = state;
  const h = { db, state, events, code: 'identity' };
  held.set(sessionId, h);
  const valid = () => held.get(sessionId) === h;
  const accept = async binding => {
    if (!valid()) return false;
    h.offer = null;
    if (!binding || !port || !await windowConsent() || !await binding.valid()) return false;
    const retry = { ...state, capture: { ...state.capture, choice: { binding } } };
    const source = await asideTarget(retry);
    if (source.miss || source.windowId !== windowId || !valid()) return false;
    return film(db, retry, events, source, null, Date.now(), 'identity', () => valid() && held.delete(sessionId));
  };
  if (!state.capture.choice) h.offer = await events.offerWindow(windowId, valid, accept);
  if (!valid()) { h.offer?.remove(); return; }
  await events.waiting(sessionId, h.code);
}

async function film(db, state, events, source, app, startedAt, waitedFor = null, claim = () => true) {
  const rev = revision;
  const { sessionId } = state;
  const miss = async reason => { if (state.capture) await events.missed(sessionId, reason).catch(() => {}); };
  const quality = state.settings?.screenQuality || 'standard';
  const { nativeFps: fps, nativeMaxLong: maxLong, bitsAt1080 } = qualityFor(quality);
  // up to three times the pictures a second of a browser share while the window changes: half again the bitrate
  const bitrate = Math.round(bitsAt1080 * (maxLong / 1920) * 1.5);
  const existing = await getLanes(db, sessionId);
  const { target, windowId, tabId = null } = source;
  const binding = !app && state.capture?.choice?.binding;
  if (binding) Object.assign(target, { hwnd: '0', proof: binding.proof });
  const reserved = [...streams.values()].filter(s => s.sessionId === sessionId);
  const laneId = nextLaneId([...existing, ...reserved].map(s => s.laneId));
  // A lane that waited for its window starts at the recording's start, with that wait as its first gap.
  const from = waitedFor ? state.startedAt : startedAt;
  const foreground = [{ ts: from, tabId }];
  // Other tasks filming the same browser window at this moment: each keeps its own lane of it.
  const sharedWith = [...streams.values()].filter(s => !s.app && s.windowId === windowId && s.sessionId !== sessionId).length;
  const lane = { sessionId, laneId, surface: 'window', source: app ? 'agent-app' : 'session-share', label: app || 'Aside window',
    native: true, quality, fps, foreground, startedAt: from,
    ...(waitedFor && { waitedFor, gaps: [{ from, to: startedAt, reason: waitedFor === 'identity' ? 'identity' : 'minimized' }] }),
    ...(sharedWith && { sharedWindow: true }), ...(source.boundsShared && { boundsShared: true }) };
  if (binding && (!await binding.valid() || !await windowConsent())) {
    binding.finish?.(false);
    if (claim()) await waitForIdentity(db, state, events, windowId);
    return false;
  }
  if (rev !== revision || !port) { await miss('helper'); return false; }
  if (!claim()) return false;
  const owner = port;
  const id = crypto.randomUUID();
  const send = msg => {
    if (port === owner) owner.postMessage({ ...msg, type: 'screen', v: 1, id });
  };
  // The helper picks the window at these bounds when it starts, a moment after this lookup. The browser window still
  // there, at the same place, means the helper's pick is this window; anything else ends the lane before any picture.
  const verify = app ? null : async m => {
    const now = await chrome.windows.get(windowId).catch(() => null);
    if (!now) return 'window_gone';
    if (now.state === 'minimized' || !near(now, target.bounds)) return 'moved_at_start';
    if (binding && !await binding.valid()) return 'parent_lost';
    if (!binding && target.hwnd ? m.hwnd !== target.hwnd : !/^[1-9]\d{0,18}$/.test(m.hwnd ?? '')) return 'pin_mismatch';
    if (!binding) pins.set(windowId, m.hwnd);
    streams.get(id).verified = m.hwnd;
    binding?.finish?.(true);
    if (state.capture?.asideTaskWindow) await events.started(lane).catch(() => {});
    return null;
  };
  const stream = nativeStream({
    db, lane, send, verify, touch: () => events.touch(sessionId),
    ended: result => {
      const cancelled = streams.get(id)?.cancelled;
      binding?.finish?.(false);
      streams.delete(id);
      if (!result.frames || result.partial) failure = true;
      notify();
      if (!cancelled && !app && state.capture?.asideTaskWindow && !result.frames &&
          (result.endCode === 'ambiguous' || (binding && result.endReason === 'unavailable'))) {
        return waitForIdentity(db, state, events, windowId);
      }
      return events.ended(lane, result);
    },
  });
  streams.set(id, { db, sessionId, laneId, startedAt: from, foreground, windowId, named: state.capture?.tabIds, app, stream, port });
  try {
    send({ op: 'start', sessionId, laneId, startedAt: from, optIn: true, cover: true, target, fps, maxLong, bitrate });
  } catch {
    await stream.interrupt('unavailable');
    await miss('helper');
    return false;
  }
  failure = false;
  notify();
  if (!state.capture?.asideTaskWindow) await events.started(lane).catch(() => {});
  return true;
}
