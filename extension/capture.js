// Capture window: the screen and app sources of the current recording. One extension page holds every source,
// because a stream chosen in the browser's picker can only be used by the page that asked for it (an offscreen
// document gets "Error starting tab capture", measured in docs/SCREEN-CAPTURE.md).
// Each source: chrome.desktopCapture picker -> getUserMedia track -> MediaStreamTrackProcessor -> encoder worker
// (screen/encoder-worker.js) -> IndexedDB 'abxScreen'. Lane events (added, renamed, ended, markers) go to the
// service worker as steps on the lane, so they share the session's step log and clock.
import { BRAND_MARK } from './ui/brand.js';
import { icon } from './ui/icons.js';
import { installDiag } from './ui/diag-client.js';
import { nextLaneId, sizePerMinute, encodeSize } from './core/screen-lane.js';
import { openScreenDB, getLanes, updateLane } from './screen/store.js';

const $ = (id) => document.getElementById(id);
const sources = new Map(); // laneId -> { laneId, track, worker, name, surface, stats, state, startedAt }
let state = null, settings = null, db = null, pending = null, closing = false;
const diagLog = installDiag('capture');
const PICK_TIMEOUT_MS = 60000;
const surfaceLabel = (surface) => surface === 'window' ? 'App window' : surface === 'monitor' ? 'Entire screen' : 'Unverified source';

const send = (msg) => new Promise((res) => { try { chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; res(r); }); } catch (e) { res(null); } });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mb = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB');
const quality = () => (settings && settings.screenQuality) || 'standard';

function setMsg(text, ok = false) {
  const m = $('msg');
  m.textContent = text || '';
  m.classList.toggle('hidden', !text);
  m.classList.toggle('is-ok', !!ok);
}

function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function renderState() {
  const el = $('state');
  if (state && state.recording) {
    const live = [...sources.values()].filter((s) => s.state === 'live').length;
    el.className = 'cp-state';
    el.innerHTML = '<span class="dot"></span>Recording ' + fmtClock(Date.now() - state.startedAt) + (live ? ' · ' + live + ' on screen' : '');
  } else {
    el.className = 'cp-state is-idle';
    el.innerHTML = '<span class="dot"></span>Not recording';
  }
  document.title = 'Offview capture' + (sources.size ? ' · ' + [...sources.values()].filter((s) => s.state === 'live').length + ' live' : '');
}

function defaultName(surface) {
  const base = surface === 'monitor' ? 'Screen' : surface === 'browser' ? 'Browser tab' : 'App window';
  const n = [...sources.values()].filter((s) => s.surface === surface).length;
  return n ? base + ' ' + (n + 1) : base;
}

function saveStatus(lane) {
  if (lane.endReason === 'recording deleted') return '';
  if (!lane.frames) return 'Screen video could not be saved';
  if (lane.saveFailures || lane.error) {
    return 'Screen video partly saved' + (lane.lostMs ? ' (about ' + Math.ceil(lane.lostMs / 1000) + ' s lost)' : '');
  }
  return 'Screen video saved';
}

function renderList() {
  const ul = $('list');
  const items = [...sources.values()].sort((a, b) => b.laneId - a.laneId);
  $('empty').classList.toggle('hidden', items.length > 0);
  for (const s of items) {
    let li = ul.querySelector('[data-lane="' + s.laneId + '"]');
    if (!li) {
      li = document.createElement('li');
      li.className = 'cp-src';
      li.dataset.lane = s.laneId;
      li.innerHTML = '<span class="cp-ic">' + icon(s.surface === 'monitor' ? 'monitor' : 'app-window', 18) + '</span>' +
        '<span class="cp-txt"><input class="cp-name" maxlength="60" aria-label="Lane name" spellcheck="false"><span class="cp-meta"></span></span>' +
        '<span class="cp-btns"><button class="btn btn-sm" type="button" data-mark>' + icon('bookmark', 14) + 'Mark</button>' +
        '<button class="btn btn-sm" type="button" data-stop>' + icon('square', 14) + 'Stop</button></span>';
      const inp = li.querySelector('.cp-name');
      inp.value = s.name;
      inp.addEventListener('change', () => rename(s, inp.value));
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      li.querySelector('[data-stop]').addEventListener('click', () => stopSource(s, 'stopped'));
      li.querySelector('[data-mark]').addEventListener('click', () => mark(s));
      ul.appendChild(li);
    }
    li.classList.toggle('is-live', s.state === 'live');
    li.querySelector('.cp-name').disabled = s.state === 'starting';
    const st = s.stats || {};
    const size = st.w ? st.w + '×' + st.h : '';
    const status = s.state === 'live'
      ? '<span class="live">Live</span> · ' + [size, mb(st.bytes || 0), (st.frames || 0) + ' changes'].filter(Boolean).join(' · ')
      : s.state === 'starting' ? 'Starting…' : 'Ended' + (s.endReason && s.endReason !== 'stopped' ? ' (' + esc(s.endReason) + ')' : '') +
        ' · ' + [s.result && saveStatus(s.result), mb(st.bytes || 0)].filter(Boolean).join(' · ');
    li.querySelector('.cp-meta').innerHTML = surfaceLabel(s.surface) + ' · ' + status;
    const c = s.config;
    li.querySelector('.cp-meta').title = c ? (/^avc1/.test(c.codec) ? 'H.264' : /^vp8/.test(c.codec) ? 'VP8' : 'VP9') + ' · ' + (c.hardware === 'prefer-hardware' ? 'hardware encoder' : 'software or browser-chosen encoder') + ' · ' + Math.round(c.bitrate / 1000) + ' kbit/s' : '';
    li.querySelector('[data-stop]').disabled = s.state !== 'live' || !!s.stopping;
    li.querySelector('[data-mark]').disabled = s.state !== 'live' || !!s.stopping;
  }
  renderState();
}

function renderAdd() {
  const rec = !!(state && state.recording);
  $('add-window').disabled = $('add-screen').disabled = !rec || closing || !!pending;
  $('cancel-pick').hidden = !pending;
  const px = { w: Math.round(screen.width * devicePixelRatio), h: Math.round(screen.height * devicePixelRatio) };
  const c = sizePerMinute(px.w, px.h, quality());
  $('cost').textContent = rec
    ? 'Whole screen at ' + c.w + '×' + c.h + ': about ' + c.active + ' MB a minute while it changes, up to ' + c.busy + ' MB when everything moves, nothing while it is still.'
    : 'Start a recording in the Offview panel first, then add screens and apps here.';
}

async function laneIds(sessionId) {
  const ids = new Set(sources.keys());
  for (const l of await getLanes(db, sessionId)) ids.add(l.laneId);
  return [...ids];
}

function requestLog(type, request, extra = {}) {
  diagLog.log('screen.' + type, { requestId: request.id, requestedSurface: request.surface, elapsedMs: performance.now() - request.started, ...extra });
  diagLog.flush();
}

function wanted(request) {
  return pending === request && !closing && state?.recording && state.sessionId === request.sessionId && performance.now() < request.deadline;
}

function clearRequest(request) {
  if (pending !== request) return false;
  pending = null;
  clearTimeout(request.timer);
  const pickerId = request.pickerId;
  request.finishPicker?.({});
  if (pickerId != null) {
    try { chrome.desktopCapture.cancelChooseDesktopMedia(pickerId); } catch (e) { /* picker already closed */ }
  }
  stopTracks(request.stream);
  request.stream = null;
  renderAdd();
  return true;
}

function cancelRequest(reason, message) {
  const request = pending;
  if (!request || !clearRequest(request)) return;
  requestLog('request_cancelled', request, { reason });
  if (message) setMsg(message);
}

function choose(request) {
  return new Promise((resolve) => {
    request.finishPicker = (result) => {
      request.finishPicker = null;
      request.pickerId = null;
      resolve(result);
    };
    try {
      const pickerId = chrome.desktopCapture.chooseDesktopMedia([request.surface === 'monitor' ? 'screen' : 'window'], (id) => {
        const err = chrome.runtime.lastError?.message;
        const current = wanted(request);
        requestLog('picker_resolved', request, { granted: !!id, current });
        if (id && !current) requestLog('late_discarded', request, { stage: 'picker' });
        request.finishPicker?.({ id, err });
      });
      if (request.finishPicker) request.pickerId = pickerId;
    } catch (e) {
      request.finishPicker?.({ err: String(e && e.message || e) });
    }
  });
}

async function addSource(surface) {
  if ((surface !== 'monitor' && surface !== 'window') || pending || closing || !state?.recording) return;
  const { sessionId } = state;
  const timeout = window.__abxTestHooks?.pickMs || PICK_TIMEOUT_MS;
  const started = performance.now();
  const request = { id: crypto.randomUUID(), surface, sessionId, started, deadline: started + timeout };
  pending = request;
  request.timer = setTimeout(() => {
    if (pending === request) cancelRequest('timeout', 'The share request timed out. Nothing was added. Choose a source to try again.');
  }, timeout);
  requestLog('request', request);
  setMsg('Choose ' + (surface === 'window' ? 'an app window' : 'an entire screen') + ' in the browser dialog.');
  renderAdd();
  let s;
  try {
    const pick = await choose(request);
    if (!wanted(request)) return;
    if (!pick.id) {
      cancelRequest(pick.err ? 'picker-error' : 'picker-cancelled', pick.err ? 'The browser could not open its sharing dialog.' : 'No source was chosen. Nothing was added.');
      return;
    }
    const q = quality();
    const big = encodeSize(7680, 4320, q);
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: pick.id, maxFrameRate: q === 'light' ? 5 : 10, maxWidth: big.w, maxHeight: big.h } } });
    request.stream = stream;
    const track = stream.getVideoTracks()[0];
    const set = track?.getSettings?.() || {};
    const actual = ['monitor', 'window', 'browser'].includes(set.displaySurface) ? set.displaySurface : 'unknown';
    const nativeLabelKind = /^(screen|window|tab):[-\d:]+$/.exec(track?.label || '')?.[1] || (track?.label ? 'omitted' : 'none');
    const resolved = { displaySurface: actual, sourceLabel: surfaceLabel(actual), nativeLabelKind };
    requestLog('resolved', request, resolved);
    if (!wanted(request)) { requestLog('late_discarded', request, resolved); return; }
    if (actual !== surface || stream.getTracks().length !== 1 || track?.readyState !== 'live') {
      requestLog('surface_rejected', request, resolved);
      setMsg('The browser did not return the requested ' + surfaceLabel(surface).toLowerCase() + '. Nothing was added.');
      return;
    }
    const laneId = nextLaneId(await laneIds(sessionId));
    if (!wanted(request)) { requestLog('late_discarded', request, resolved); return; }
    const active = (await chrome.storage.local.get('afrState')).afrState;
    if (!wanted(request) || !active?.recording || active.sessionId !== sessionId || track.readyState !== 'live') {
      requestLog('late_discarded', request, resolved);
      return;
    }
    try { track.contentHint = 'text'; } catch (e) { /* */ }
    s = { laneId, stream, track, surface, name: defaultName(surface), state: 'starting', stats: {}, startedAt: Date.now(), sessionId };
    sources.set(laneId, s);
    request.stream = null;
    clearRequest(request);
    setMsg('');
    renderList();
    const proc = new MediaStreamTrackProcessor({ track });
    const worker = new Worker('screen/encoder-worker.js', { type: 'module', name: 'Offview encoder ' + laneId });
    s.worker = worker;
    worker.onmessage = (e) => onWorker(s, e.data || {});
    worker.onerror = (e) => finishSource(s, { ...s.stats, endReason: 'error', error: e.message || 'the encoder failed' });
    const lane = { label: s.name, surface, source: 'extension', startedAt: s.startedAt, srcW: set.width || 0, srcH: set.height || 0 };
    const hooks = window.__abxTestHooks;
    if (hooks?.failWrites || hooks?.failLane) worker.postMessage({ type: 'test-fail-writes', on: hooks.failWrites, lane: hooks.failLane });
    if (hooks?.failRead) worker.postMessage({ type: 'test-fail-read', on: true });
    worker.postMessage({ type: 'start', readable: proc.readable, sessionId, laneId, quality: q, lane }, [proc.readable]);
    track.addEventListener('ended', () => stopSource(s, surface === 'window' ? 'window closed or sharing stopped' : 'sharing stopped'));
    s.startedEvent = true;
    await send({ cmd: 'screen.event', kind: 'start', sessionId, laneId, label: s.name, surface, ts: s.startedAt });
  } catch (e) {
    const error = String((e && e.message) || e);
    if (s) finishSource(s, { endReason: 'error', error });
    else if (wanted(request)) setMsg('Could not start capturing: ' + error);
  } finally {
    if (pending === request && performance.now() >= request.deadline) {
      cancelRequest('timeout', 'The share request timed out. Nothing was added. Choose a source to try again.');
    } else clearRequest(request);
    stopTracks(request.stream);
  }
}

function onWorker(s, m) {
  if (s.state === 'ended') return;
  if (m.type === 'started') { s.state = 'live'; s.config = m.config; s.wasLive = true; }
  else if (m.type === 'stats') {
    // frames were saved since the last look: the worker copies them to the recording's second store (safe/store.js)
    if (m.bytes !== s.stats?.bytes) send({ cmd: 'safe.touch', id: s.sessionId });
    s.stats = m;
  }
  else if (m.type === 'error') {
    if (m.saveFailure) {
      setMsg(s.name + ': Could not save screen video: ' + m.message);
      reportSaveFailure(s, m.quota);
    } else setMsg(s.name + ': ' + m.message);
    if (m.terminal) stopSource(s, 'error', true);
  } else if (m.type === 'stopped') { finishSource(s, m.lane); return; }
  renderList();
}

function reportSaveFailure(s, quota = false) {
  s.reportedSaveFailure = true;
  return send({ cmd: 'screen.event', kind: 'save-failed', sessionId: s.sessionId, laneId: s.laneId, quota });
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() || []) {
    try { track.stop(); } catch (e) { /* continue releasing the other tracks */ }
  }
}

function finishSource(s, lane) {
  stopTracks(s.stream);
  if (s.state === 'ended') return;
  clearTimeout(s.stopTimer);
  s.worker?.terminate();
  s.state = 'ended';
  s.endReason = lane.endReason;
  s.endedAt = lane.endedAt || Date.now();
  s.result = lane;
  s.stats = { ...s.stats, ...lane };
  const result = saveStatus(lane);
  if (!s.wasLive && lane.endReason === 'error') {
    sources.delete(s.laneId);
    $('list').querySelector('[data-lane="' + s.laneId + '"]')?.remove();
    setMsg('Could not start capturing: ' + (lane.error || 'the encoder failed'));
  } else setMsg(s.name + ': ' + (result || 'Screen capture stopped: ' + lane.endReason + '.'), result === 'Screen video saved');
  if (lane.endReason === 'save failed' && !s.reportedSaveFailure) reportSaveFailure(s);
  renderList();
  const end = s.startedEvent ? send({ cmd: 'screen.event', kind: 'end', sessionId: s.sessionId, laneId: s.laneId, label: s.name, reason: lane.endReason, ts: s.endedAt }) : Promise.resolve();
  if (s.done) end.then(s.done);
}

function stopSource(s, reason, release = false) {
  if (release || s.state === 'ended') stopTracks(s.stream);
  if (s.stopping) return s.stopping;
  if (s.state === 'ended') return Promise.resolve();
  s.stopping = new Promise((resolve) => { s.done = resolve; });
  const failed = () => finishSource(s, { ...s.stats, endReason: 'save failed', saveFailures: 1, error: 'The encoder did not finish saving' });
  s.stopTimer = setTimeout(failed, 8000); // never wait forever on a stuck encoder
  try { if (s.worker) s.worker.postMessage({ type: 'stop', reason }); else failed(); }
  catch (e) { failed(); }
  return s.stopping;
}

async function rename(s, value) {
  const name = String(value || '').trim().slice(0, 60) || defaultName(s.surface);
  s.name = name;
  try { await updateLane(db, s.sessionId, s.laneId, () => ({ label: name })); } catch (e) { /* */ }
  await send({ cmd: 'screen.event', kind: 'rename', sessionId: s.sessionId, laneId: s.laneId, label: name, ts: Date.now() });
  renderList();
}

async function mark(s) {
  const r = await send({ cmd: 'screen.mark', laneId: s.laneId, via: 'capture' });
  setMsg(r && !r.error ? 'Marker added on ' + s.name + '.' : 'Could not add a marker' + (r && r.error ? ': ' + r.error : '.'), !!(r && !r.error));
}

async function stopAll(reason, release = false) {
  cancelRequest(release ? 'window-closed' : 'recording-stopped');
  await Promise.all([...sources.values()].map((s) => stopSource(s, reason, release)));
}

async function onState(next) {
  const prev = state;
  state = next?.via === 'agent' ? null : next || null;
  if (prev && prev.recording && (!state || !state.recording || state.sessionId !== prev.sessionId)) {
    closing = true;
    await stopAll('recording stopped');
    const results = [...sources.values()].map((s) => s.result).filter((l) => l && l.endReason !== 'recording deleted');
    const status = results.some((l) => !l.frames || l.saveFailures || l.error)
      ? saveStatus({ frames: results.some((l) => l.frames), saveFailures: 1, lostMs: results.reduce((sum, l) => sum + (l.lostMs || 0), 0) })
      : results.length ? 'Screen video saved' : '';
    setMsg('Recording stopped.' + (status ? ' ' + status + '.' : ''), status === 'Screen video saved');
    renderAdd();
    setTimeout(() => window.close(), 1200);
    return;
  }
  renderAdd(); renderState();
}

// The service worker forwards control-panel and agent requests for this window.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || sender.id !== chrome.runtime.id) return;
  if (msg.cmd === 'capture.list') reply({ sources: [...sources.values()].map((s) => ({ sessionId: s.sessionId, laneId: s.laneId, name: s.name, surface: s.surface, state: s.stopping ? 'ended' : s.state, bytes: s.stats.bytes || 0, frames: s.stats.frames || 0 })) });
  else if (msg.cmd === 'capture.stop') {
    const s = sources.get(Number(msg.laneId));
    if (!s) reply({ error: 'no such screen source' });
    else stopSource(s, 'stopped').then(() => reply({ ok: true }));
    return true;
  }
});

window.addEventListener('beforeunload', (e) => {
  if (closing || ![...sources.values()].some((s) => s.state === 'live')) return;
  e.preventDefault(); e.returnValue = '';
});
window.addEventListener('pagehide', () => { closing = true; void stopAll('capture window closed', true); });

$('add-window').addEventListener('click', () => addSource('window'));
$('add-screen').addEventListener('click', () => addSource('monitor'));
$('cancel-pick').addEventListener('click', () => cancelRequest('cancelled', 'Share request cancelled. Nothing was added.'));
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (ch.abxSettings) settings = ch.abxSettings.newValue || settings;
  if (ch.afrState) onState(ch.afrState.newValue);
});

(async () => {
  $('brand').innerHTML = BRAND_MARK + '<span>Offview</span>';
  db = await openScreenDB();
  const got = await chrome.storage.local.get(['afrState', 'abxSettings']);
  settings = got.abxSettings || {};
  state = got.afrState?.via === 'agent' ? null : got.afrState || null;
  renderAdd(); renderList();
  setInterval(renderState, 1000);
})();

globalThis.__abxCapture = { sources, addSource, stopAll, stopSource };
