import manifest from '../manifest.json' with { type: 'json' };
import { getLanes, openScreenDB, updateLane } from './store.js';
import { nextLaneId } from '../core/screen-lane.js';
import { exportFrames, hostExportFrames } from '../core/export-frames.js';
import { streaming, tabStreams } from './tab-stream.js';

hostExportFrames();

const db = openScreenDB();
const apps = new Map();
let main, picking, closing = false, queue = Promise.resolve();
const request = m => chrome.runtime.sendMessage(m).catch(() => null);
const send = (kind, s, extra) => request({ cmd: 'screen.event', kind, sessionId: s.sessionId, laneId: s.laneId, label: s.label, surface: s.surface, ...extra });
const sources = () => [...apps.values(), ...(main ? [main] : [])];
const active = () => sources().flatMap(src => [...src.sessions.values()]);
const status = () => ({
  armed: main?.track.readyState === 'live', surface: main?.surface, picking: !!picking, apps: apps.size,
  live: [...active().map(({ sessionId, laneId }) => ({ sessionId, laneId })), ...tabStreams()],
});
const notify = () => request({ screenChanged: true });
const serial = fn => {
  const result = queue.then(fn);
  queue = result.catch(() => {});
  return result;
};

function releaseEncoder(src) {
  src.worker?.terminate();
  src.worker = null;
  src.clone?.stop();
  src.clone = null;
}

function finish(src, s, lane) {
  if (!src.sessions.delete(s.sessionId)) return;
  if (!src.sessions.size) releaseEncoder(src);
  if (src.appId) {
    src.track.stop();
    apps.delete(src.appId);
  }
  clearTimeout(s.timer);
  s.ready(false);
  send('end', s, { ts: lane.endedAt, reason: lane.endReason, appId: src.appId }).finally(s.done);
  notify();
}

async function failed(src) {
  releaseEncoder(src);
  for (const s of [...src.sessions.values()]) {
    const end = { state: 'ended', endedAt: Date.now(), partial: true, endReason: 'error', error: 'Screen encoder stopped.' };
    await updateLane(await db, s.sessionId, s.laneId, () => end).catch(() => {});
    finish(src, s, end);
  }
}

function encoder(src) {
  const w = new Worker('encoder-worker.js', { type: 'module', name: 'Offview shared screen' });
  w.onerror = () => failed(src);
  w.onmessage = ({ data: m }) => {
    const s = src.sessions.get(m.sessionId);
    if (!s) return;
    if (m.type === 'joined') {
      clearTimeout(s.timer);
      send('start', s, { ts: s.startedAt });
      s.ready(true);
      notify();
    } else if (m.type === 'stats' && s.bytes !== m.bytes) {
      s.bytes = m.bytes;
      request({ cmd: 'safe.touch', id: s.sessionId });
    } else if (m.type === 'stopped') finish(src, s, m.lane);
    else if (m.type === 'error' && m.saveFailure) send('save-failed', s, { quota: m.quota });
  };
  return w;
}

const visibleTab = (src, focus) => src.surface === 'window' && focus.multipleWindows ? null : focus.tabId;

async function attach(src, session) {
  const { sessionId, quality, startedAt } = session;
  if (!src || src.track.readyState !== 'live' || src.sessions.has(sessionId)) return false;
  const laneId = nextLaneId((await getLanes(await db, sessionId)).map(l => l.laneId));
  const { width, height } = src.track.getSettings();
  const lane = { label: src.label, surface: src.surface, source: src.appId ? 'agent-app' : 'session-share',
    startedAt: Math.max(startedAt, src.granted), srcW: width, srcH: height, foreground: [{ ts: startedAt, tabId: visibleTab(src, session) }] };
  const s = { sessionId, laneId, ...lane };
  const ready = new Promise(r => { s.ready = r; });
  s.finished = new Promise(r => { s.done = r; });
  src.sessions.set(sessionId, s);
  s.timer = setTimeout(() => failed(src), 8000);
  try {
    const msg = { sessionId, laneId, quality, lane };
    if (src.worker) src.worker.postMessage({ type: 'join', ...msg });
    else {
      src.clone = src.track.clone();
      const { readable } = new MediaStreamTrackProcessor({ track: src.clone });
      src.worker = encoder(src);
      src.worker.postMessage({ type: 'start', ...msg, readable }, [readable]);
    }
  } catch {
    await failed(src);
  }
  return ready;
}

function detach(src, sessionId, endedAt, reason) {
  const s = src.sessions.get(sessionId);
  if (!s) return;
  s.timer = setTimeout(() => failed(src), 8000);
  src.worker?.postMessage({ type: 'leave', sessionId, reason, endedAt });
  return s.finished;
}

async function release(src) {
  src.track.stop();
  const end = Date.now();
  await Promise.all([...src.sessions.keys()].map(id => detach(src, id, end, 'sharing stopped')));
  if (main === src) main = null;
  if (src.appId) apps.delete(src.appId);
  notify();
}

async function pick(appId) {
  if (closing || picking || (appId ? apps.has(appId) : main)) return { error: 'Another share request is active. Try again when it finishes.' };
  const token = picking = { appId };
  let track;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false, video: { displaySurface: 'window', frameRate: { max: 10 }, width: { max: 2560 }, height: { max: 2560 } },
      selfBrowserSurface: 'exclude', surfaceSwitching: 'exclude', ...(appId ? { monitorTypeSurfaces: 'exclude' } : {}),
    });
    track = stream.getVideoTracks()[0];
    const surface = track?.getSettings().displaySurface;
    if (track?.readyState !== 'live' || (surface !== 'window' && (appId || surface !== 'monitor'))) {
      stream.getTracks().forEach(t => t.stop());
      return { error: appId ? 'Choose the requested app window.' : 'Choose a window or an entire screen, not a tab.' };
    }
    return await serial(async () => {
      const grant = await request({ cmd: 'screen.granted', appId });
      if (picking !== token || !grant?.sessions || track.readyState !== 'live') return { error: 'Sharing request expired.' };
      track.contentHint = 'text';
      const src = { track, surface, appId, sessions: new Map(), granted: Date.now(), label: grant.name || (surface === 'monitor' ? 'Screen' : 'Aside window') };
      if (appId) apps.set(appId, src);
      else main = src;
      track.addEventListener('ended', () => serial(() => release(src)), { once: true });
      track = null;
      try {
        for (const session of grant.sessions) await attach(src, session);
        return status();
      } catch (e) {
        await release(src);
        throw e;
      }
    });
  } catch (e) {
    return { error: e.name === 'NotAllowedError' ? 'Screen not shared.' : 'Could not share this window. Try again from the panel.' };
  } finally {
    track?.stop();
    if (picking === token) picking = null;
    notify();
  }
}

async function control(m) {
  if (m.share === 'yield') {
    if (picking || sources().length || streaming() || exportFrames().length) return { released: false };
    closing = true;
    return { released: true };
  }
  if (m.share === 'start') return attach(main, m);
  if (m.share === 'stop' || m.share === 'return') {
    for (const src of sources()) {
      if (m.share === 'stop' || src.appId) await detach(src, m.sessionId, m.endedAt, 'stopped');
    }
  } else if (m.share === 'release') {
    picking = null;
    await Promise.all(sources().map(release));
  } else if (m.share === 'focus' && main) {
    const tabId = visibleTab(main, m);
    await Promise.all([...main.sessions.values()].map(async s => {
      if (s.foreground.at(-1)?.tabId === tabId || m.ts < s.startedAt) return;
      s.foreground.push({ ts: m.ts, tabId });
      await updateLane(await db, s.sessionId, s.laneId, () => ({ foreground: s.foreground }));
    }));
  }
  return status();
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (typeof m?.share !== 'string' || sender.id !== chrome.runtime.id) return;
  const page = sender.url?.split(/[?#]/)[0];
  const from = name => page === chrome.runtime.getURL(name);
  if (m.share === 'state') { reply(status()); return; }
  if (m.share === 'pick') {
    if (m.appId ? !from('screen/app.html') : !from('popup.html')) return;
    pick(m.appId).then(reply);
  } else {
    if (m.share === 'release' ? !(from('popup.html') || from('settings.html')) : sender.tab || (page && !from(manifest.background.service_worker))) return;
    serial(() => control(m)).then(reply, () => reply({ error: 'Screen capture unavailable.' }));
  }
  return true;
});
