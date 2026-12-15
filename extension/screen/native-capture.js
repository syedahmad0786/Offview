import { windowConsent } from '../agent/consent.js';
import { nextLaneId, qualityFor } from '../core/screen-lane.js';
import { getLanes, updateLane } from './store.js';
import { nativeStream } from './native-stream.js';

const streams = new Map();
const waiting = new Set();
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

export async function nativeState() {
  return { available: !!port, enabled: await windowConsent(), active: streams.size, failure };
}

export async function stopWindows(sessionId, endedAt = Date.now(), appOnly = false) {
  if (!sessionId) revision++;
  const target = [...streams.values()].filter(s => (!sessionId || s.sessionId === sessionId) && (!appOnly || s.app));
  await Promise.all(target.map(s => s.stream.stop(endedAt)));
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

async function asideTarget({ capture, scope }) {
  const normal = { windowTypes: ['normal'], populate: true };
  const windowId = capture ? capture.windowId : scope?.windowId;
  if (capture && (!Number.isSafeInteger(windowId) || windowId < 0)) return null;
  const win = await (windowId == null ? chrome.windows.getLastFocused(normal) : chrome.windows.get(windowId, normal));
  if (win?.type !== 'normal') return null;
  const tabId = win.tabs?.find(t => t.active)?.id ?? null;
  if (capture?.callerId != null && !win.tabs.some(t => t.id === capture.callerId)) return null;
  if (capture?.tabIds && (!capture.tabIds.includes(tabId) || !capture.tabIds.every(id => win.tabs.some(t => t.id === id)))) return null;
  const target = { kind: 'aside' };
  if (win.state === 'minimized') {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (windows.length !== 1 || windows[0].id !== win.id) return null;
  } else {
    const { left, top, width, height } = win;
    if (![left, top, width, height].every(Number.isInteger) || width < 1 || height < 1) return null;
    target.bounds = { left, top, width, height };
  }
  return { target, windowId: win.id, tabId };
}

export async function startWindow(db, state, events, app = null) {
  if (!port && await windowConsent()) {
    await new Promise(resolve => {
      const ready = () => { clearTimeout(timer); waiting.delete(ready); resolve(); };
      const timer = setTimeout(ready, 1000);
      if (port) ready(); else waiting.add(ready);
    });
  }
  const rev = revision;
  const { sessionId } = state;
  const miss = async reason => { if (state.capture) await events.missed(sessionId, reason).catch(() => {}); };
  if (!await windowConsent()) { await miss('off'); return false; }
  if (!port) { await miss('helper'); return false; }
  const startedAt = app ? Date.now() : state.startedAt;
  const quality = state.settings?.screenQuality || 'standard';
  const { fps, bitsAt1080 } = qualityFor(quality);
  const maxLong = 2560;
  const existing = await getLanes(db, sessionId);
  const source = app ? { target: { kind: 'app', name: app } } : await asideTarget(state).catch(() => null);
  if (!source) {
    failure = true;
    notify();
    if (state.capture?.tabIds?.length) await events.unmatched(sessionId);
    else await miss('window');
    return true;
  }
  const { target, windowId, tabId = null } = source;
  const reserved = [...streams.values()].filter(s => s.sessionId === sessionId);
  const laneId = nextLaneId([...existing, ...reserved].map(s => s.laneId));
  const foreground = [{ ts: startedAt, tabId }];
  const lane = { sessionId, laneId, surface: 'window', source: app ? 'agent-app' : 'session-share', label: app || 'Aside window',
    native: true, quality, fps, foreground, startedAt };
  if (rev !== revision || !port) { await miss('helper'); return false; }
  const owner = port;
  const id = crypto.randomUUID();
  const send = msg => {
    if (port === owner) owner.postMessage({ ...msg, type: 'screen', v: 1, id });
  };
  const stream = nativeStream({
    db, lane, send, touch: () => events.touch(sessionId),
    ended: result => {
      streams.delete(id);
      if (!result.frames || result.partial) failure = true;
      notify();
      return events.ended(lane, result);
    },
  });
  streams.set(id, { db, sessionId, laneId, startedAt, foreground, windowId, named: state.capture?.tabIds, app, stream, port });
  try {
    send({ op: 'start', sessionId, laneId, startedAt, optIn: true, cover: true, target, fps, maxLong, bitrate: bitsAt1080 * (maxLong / 1920) });
  } catch {
    await stream.interrupt('unavailable');
    await miss('helper');
    return false;
  }
  failure = false;
  notify();
  await events.started(lane).catch(() => {});
  return true;
}
