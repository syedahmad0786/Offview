// The media page: draws frames, contact sheets and edit renders for agents. It has no Studio in it and no
// chrome.* use beyond one runtime port to the service worker (agent/media.js), so it runs as an offscreen document
// or, where that is unavailable, as an inactive tab. One job at a time; the worker queues. Every picture comes from
// the protected frame source (media/source.js: the page layout, or text rows where that cannot run); see
// docs/AGENT-MEDIA.md for limits and privacy rules.
import '../shared/privacy.js';
import '../shared/words.js';
import '../shared/given-names.js';
import '../shared/place-names.js';
import '../shared/detect.js';
import { openDB, get, getAllBySession, loadReplayIndex, loadReplayWindow, replayEventChunks } from '../db.js';
import { buildReplayOverview, buildReplayStage, EV } from '../core/session.js';
import { addVideoEventActivity, addVideoChanges } from '../core/export-scenes.js';
import { addLaneEvidence, verifiedEmptyLane } from '../core/lane-health.js';
import { capturedPictures, exportPrivacyIssue, pageOnlyVideo } from '../core/export-privacy.js';
import { projectVideoChunks } from '../handoff/model.js';
import { buildMediaTimeline, pageOnlyModel } from '../core/media-timeline.js';
import { plainRange, plainUnavailable } from '../core/plain-video.js';
import { asSaid } from '../core/agent-parts.js';
import { agentAmounts, handHidden, handWords, uncovered } from '../core/studio-page.js';
import { openMediaDB, getScan, putScan } from '../core/media-db.js';
import { EncoderError, canvasFrame, openVideoSpool, openAvcSpool, detachVideoOutput } from '../core/video-spool.js';
import { clipActions, clipCamera } from '../core/media-camera.js';
import { videoSpoolOwner, withVideoSpoolOwner } from '../core/video-spool-files.js';
import { openProtectedSource, deadline } from './source.js';
import { landingFrame, pageBlock, protectedPlainPlan, redirectedLoad } from './page-time.js';
import { W, H, FILM, clock, paintFrame, paintCard, paintTask, sheetLayout, paintSheetBase, paintTile } from './paint.js';
import { asideFrame, hidePaths } from '../core/aside-display.js';
import { sourceTime } from '../core/edit-list.js';
import { HOLD_MS } from '../core/tab-video.js';
import { hasRecordedTask } from '../core/recorded-order.js';
import { panelAt, panelKey } from '../core/media-chat.js';

const PORT = 'abx-media';
const CHUNK = 256 * 1024;
const PAUSE_BUDGET_MS = 5 * 60 * 1000;

class MediaError extends Error {
  constructor(code, message, extra) { super(message); this.code = code; if (extra) this.extra = extra; }
}
const yieldNow = () => (globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); }));
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  signal?.addEventListener('abort', abort, { once: true });
});

function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// ---------- the open recording (kept between jobs while this page lives) ----------
let opened = null;

async function scanRecording(db, mdb, session, model, signal, plain) {
  const cached = await getScan(mdb, session.id).catch(() => null);
  // (a scan kept from before page changes were read has none: it is read again)
  if (cached?.revision === session.sourceRevision && cached.end === session.endedAt && Array.isArray(cached.changes) && Array.isArray(cached.snapshots) &&
      (!plain || Array.isArray(cached.plainActivity))) return cached;
  const tabIds = new Set(model.tabs.filter((t) => t.kind !== 'screen').map((t) => t.tabId));
  let layout = session.chunkLayoutRevision;
  for (let attempt = 0; attempt < 2; attempt++) {
    const buckets = new Map(), changes = new Map(), evidence = new Map(), snapshots = [];
    const detail = plain ? new Map() : null;
    for await (const { tabId, events } of replayEventChunks(db, session.id, tabIds, model.start, model.end)) {
      signal.throwIfAborted();
      addVideoEventActivity(buckets, tabId, events, model.start, model.end, detail);
      addVideoChanges(changes, tabId, events, model.start, model.end);
      for (const e of events) if (e?.type === EV.FullSnapshot && Number.isFinite(e.timestamp)) snapshots.push({ tabId, ts: e.timestamp });
      if (!evidence.has(tabId)) evidence.set(tabId, {});
      addLaneEvidence(evidence.get(tabId), events);
      await yieldNow();
    }
    const current = await get(db, 'sessions', session.id);
    if (current?.sourceRevision !== session.sourceRevision) break;
    if (current.chunkLayoutRevision === layout) {
      const scan = { sessionId: session.id, revision: session.sourceRevision, end: session.endedAt, activity: [...buckets.values()], changes: [...changes.values()], snapshots,
        empty: [...evidence].filter(([, e]) => verifiedEmptyLane(e)).map(([id]) => id) };
      if (detail) scan.plainActivity = [...detail.values()];
      await putScan(mdb, scan).catch(() => {});
      return scan;
    }
    layout = current.chunkLayoutRevision;
  }
  throw new MediaError('conflict', 'The recording changed while it was being read. Try again.');
}

async function open(job, signal) {
  const pageOnly = job.pageOnly === true && (job.kind === 'timeline' || job.kind === 'render');
  const ownerRender = job.kind === 'render' && job.ownerRender === true;
  const key = JSON.stringify([job.sessionId, job.revision, job.privacy, pageOnly, !!job.plain, ownerRender]);
  if (opened?.key === key) return opened;
  opened?.close();
  opened = null;
  const D = globalThis.ABX.detect;
  const db = await openDB();
  let source = null;
  const close = () => { source?.close(); db.close(); };
  try {
    const session = await get(db, 'sessions', job.sessionId);
    if (!session || session.discardedAt) throw new MediaError('not_found', 'The recording is no longer available.');
    if (!session.endedAt || !session.sourceRevision || session.sourceRevision !== job.revision) throw new MediaError('conflict', 'The recording changed or has not finished saving. Try again shortly.', { saving: true });
    if (capturedPictures(session) && !((pageOnly || ownerRender) && pageOnlyVideo(session))) throw new MediaError('forbidden', 'A recording made with canvas capture cannot be drawn for agents.', 'The person can export it from Studio.');
    const index = await loadReplayIndex(db, session) || { session, pages: [], start: session.startedAt, end: session.endedAt };
    const [tabs, steps] = await Promise.all(['tabs', 'steps'].map((store) => getAllBySession(db, store, session.id)));
    const screens = await import('../screen/store.js').then(async (m) => m.getLanes(await m.openScreenDB(), session.id)).catch(e => { if (job.plain) throw e; return []; });
    const covered = job.privacy.covered !== false;
    const said = covered ? { session: index.session, steps } : asSaid({ session: index.session, steps });
    const overview = buildReplayOverview({ ...index, session: said.session }, tabs, said.steps, { screens, hold: !!job.plain });
    if (job.plain) {
      const reason = plainUnavailable(overview);
      if (reason) throw new MediaError('unavailable', reason);
    }
    const model = pageOnly || ownerRender ? pageOnlyModel(overview) : overview;
    if (job.plain) model.end = plainRange(overview).to;
    if (!index.pages.length && !hasRecordedTask(model.chat)) throw new MediaError('conflict', 'This recording has no replay index (an older or imported recording), so it cannot be drawn for agents.');
    const texts = [], urls = [];
    for (const t of model.tabs) {
      texts.push(t.title, t.url, t.firstUrl);
      urls.push(t.url, t.firstUrl);
      for (const n of t.navs || []) { texts.push(n.title, n.url); urls.push(n.url); }
    }
    for (const s of model.steps) if (s.url || s.title) texts.push(s.url, s.title);
    const typedKey = session.typed?.h?.length ? await get(db, 'abxEchoKeys', session.id) : null;
    const b = job.privacy.settings.blur || {};
    let blur = { amounts: agentAmounts(job.privacy.settings, session), names: b.names !== false, terms: [...(b.terms || []), ...handWords(session)], knownNames: job.privacy.knownNames || [],
      self: [...new Set([...(job.privacy.self || []), ...(D.selfIdentifiers ? D.selfIdentifiers(texts) : [])])],
      site: D.siteWords ? D.siteWords(urls.filter(Boolean)) : new Set(), typed: typedKey ? { key: typedKey, h: new Set(session.typed.h) } : null };
    const issue = exportPrivacyIssue(session, blur);
    if (issue && covered) throw new MediaError('forbidden', issue.message);
    if (!covered) blur = uncovered(blur, handHidden(job.privacy.settings, session).overrides);
    const settings = { ...job.privacy.settings, replayOffline: true, privateSuggested: covered };
    const mdb = await openMediaDB();
    let scan;
    try { scan = await scanRecording(db, mdb, session, model, signal, job.plain); } finally { mdb.close(); }
    const timeline = buildMediaTimeline(model, job.plain ? { ...scan, snapshots: scan.snapshots.filter(s => s.ts <= model.end) } : scan);
    const read = async (range) => {
      const current = await get(db, 'sessions', session.id);
      if (!current || current.sourceRevision !== session.sourceRevision) throw new MediaError('conflict', 'The recording changed. Nothing was produced.');
      const data = await loadReplayWindow(db, index, range);
      return pageOnly ? { ...data, chunks: projectVideoChunks(data.chunks, true) } : data;
    };
    let fallback = null;
    source = await openProtectedSource({ model, settings, blur, read, signal, ownerRender, onFallback: (reason) => { fallback = reason; } });
    if (ownerRender && source.kind !== 'page-layout') throw new MediaError('unavailable', 'The saved page layout could not be rendered. No video was made.');
    if (job.plain && source.kind !== 'page-layout') throw new MediaError('unavailable', 'Plain needs protected page layout. No video was made.');
    opened = { key, session, model, timeline, source, close, fallback, read, settings, plainActivity: scan.plainActivity };
    return opened;
  } catch (e) { close(); throw e; }
}

// ---------- pictures ----------
const canvas = new OffscreenCanvas(W, H);
const active = (list, t, laneNo) => (list || []).filter((x) => (x.from == null || (t >= x.from && t < x.to)) && (x.lane == null || x.lane === laneNo));

async function frameFor(o, t, laneNo, signal) {
  const lane = o.timeline.lanes[laneNo - 1];
  if (!lane) throw new MediaError('bad_request', 'No lane ' + laneNo + ' in this recording.', 'Lane numbers are in timeline.');
  if (lane.kind === 'screen') return { coverage: 'omitted', site: '', reason: 'Screen and app lanes are not drawn for agents.' };
  if (lane.kind === 'conversation') return { coverage: 'omitted', site: '', reason: 'The conversation lane has no page to draw; its messages are in timeline.conversation.' };
  if (!lane.viewable) return { coverage: 'omitted', site: '', reason: 'This lane is blank or its page failed to load.' };
  const block = pageBlock(o, lane, t);
  if (block?.coverage === 'omitted') block.omission = block.loading == null ? 'gap' : block.loading ? 'loading' : 'no_snapshot';
  return block || o.source.frameAt(lane.tabId, o.model.start + t, signal);
}

function laneAt(o, t) {
  const scene = o.timeline.scenes.find((s) => t >= s.fromMs && t < s.toMs) || o.timeline.scenes.at(-1);
  return scene?.lane ?? (o.timeline.lanes.find((l) => l.viewable)?.lane || 1);
}

async function drawStill(o, t, laneNo, extras, signal) {
  const frame = await frameFor(o, t, laneNo, signal);
  const zoom = active(extras.zoom, t, laneNo)[0]?.rect || null;
  const blur = active(extras.blur, t, laneNo).map((x) => x.rect);
  await paintFrame(canvas, { ...frame, lane: laneNo, time: clock(t) }, { zoom, blur });
  return frame;
}

async function jpeg(source, width, quality, maxBytes) {
  let out = source;
  if (width && width !== source.width) {
    out = new OffscreenCanvas(width, Math.round(width * source.height / source.width));
    const ctx = out.getContext('2d', { alpha: false });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, out.width, out.height);
  }
  let blob = await out.convertToBlob({ type: 'image/jpeg', quality });
  for (let q = quality - 0.15; blob.size > maxBytes && q >= 0.5; q -= 0.15) blob = await out.convertToBlob({ type: 'image/jpeg', quality: q });
  // still too large: a smaller picture, never a failed call
  for (let w = Math.round(out.width * 0.75 / 2) * 2; blob.size > maxBytes && w >= 320; w = Math.round(w * 0.75 / 2) * 2) {
    const small = new OffscreenCanvas(w, Math.round(w * out.height / out.width / 2) * 2);
    const ctx = small.getContext('2d', { alpha: false });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(out, 0, 0, small.width, small.height);
    out = small;
    blob = await out.convertToBlob({ type: 'image/jpeg', quality: 0.6 });
  }
  if (blob.size > maxBytes) throw new MediaError('internal', 'The picture is larger than its size limit.');
  return { width: out.width, height: out.height, mime: 'image/jpeg', bytes: blob.size, data: base64(new Uint8Array(await blob.arrayBuffer())) };
}

// Which frame source drew this recording: 'page-layout' or 'text-rows' (and why the page layout could not run).
const drawnBy = (o) => ({ renderer: o.source.kind, ...(o.fallback ? { fallback: o.fallback } : {}), ...(o.source.decoder ? { decoder: o.source.decoder } : {}) });

async function frames(job, signal) {
  const o = await open(job, signal);
  const p = job.params, out = [];
  for (const t of p.t) {
    if (t > o.timeline.durationMs) throw new MediaError('bad_request', 'Time ' + t + ' is after the end of the recording (' + o.timeline.durationMs + ' ms).');
    const laneNo = p.lane ?? laneAt(o, t);
    const frame = await drawStill(o, t, laneNo, p, signal);
    out.push({ t, lane: laneNo, site: frame.site || '', coverage: frame.coverage, ...(frame.coverage === 'omitted' && frame.reason ? { reason: frame.reason } : {}),
      ...await jpeg(canvas, p.width, p.quality, p.maxBytes) });
    await yieldNow();
  }
  return { frames: out, ...drawnBy(o) };
}

async function sheet(job, signal) {
  const o = await open(job, signal);
  const p = job.params;
  const layout = sheetLayout(p.tiles.length, p.cols);
  const board = new OffscreenCanvas(layout.width, layout.height);
  paintSheetBase(board, layout);
  const tiles = [];
  for (const [n, tile] of p.tiles.entries()) {
    const laneNo = tile.lane ?? laneAt(o, tile.t);
    const frame = await drawStill(o, tile.t, laneNo, p, signal);
    paintTile(board, layout, n, canvas, { label: (n + 1) + '  ·  ' + clock(tile.t) + '  ·  L' + laneNo });
    tiles.push({ n: n + 1, t: tile.t, lane: laneNo, coverage: frame.coverage, ...(tile.scene ? { scene: tile.scene } : {}) });
    await yieldNow();
  }
  return { sheet: { cols: layout.cols, rows: layout.rows, ...await jpeg(board, null, p.quality, p.maxBytes) }, tiles, ...drawnBy(o) };
}

// ---------- render ----------
// A video is 1920×1080 (paint.js FILM), with the bit rate in step with its size: 2 Mbit/s was set for 1280×720.
const filmBitrate = (size) => Math.round(2_000_000 * size.width * size.height / (W * H));
async function codec(fps, signal, size = FILM, software = false) {
  const base = { width: size.width, height: size.height, bitrate: filmBitrate(size), bitrateMode: 'variable', framerate: fps, latencyMode: 'quality', avc: { format: 'avc' } };
  const which = software ? [{ hardwareAcceleration: 'prefer-software' }, {}] : [{}];
  for (const more of which) for (const name of ['avc1.640028', 'avc1.4d0028', 'avc1.42e028']) {
    const cfg = { ...base, ...more, codec: name };
    if ((await deadline(globalThis.VideoEncoder.isConfigSupported(cfg), signal, 5000, 'The video encoder did not answer.')).supported) return cfg;
  }
  throw new MediaError('export_failed', 'This browser has no H.264 encoder for the protected video.');
}

function pacer(signal, report) {
  let state = 'nominal', paused = 0, observer = null;
  try {
    observer = new PressureObserver((records) => { state = records.at(-1)?.state || 'nominal'; });
    observer.observe('cpu', { sampleInterval: 1000 }).catch(() => {});
  } catch { observer = null; }
  return {
    get pausedMs() { return paused; },
    async turn() {
      await yieldNow();
      if (state !== 'critical' || paused >= PAUSE_BUDGET_MS) return;
      report(true);
      while (state === 'critical' && paused < PAUSE_BUDGET_MS) { await sleep(1000, signal); paused += 1000; }
      report(false);
    },
    close() { observer?.disconnect(); },
  };
}

// The automatic camera of one clip (edit: camera "auto"): the clicks of its lane, read a window at a time.
const CAMERA_WINDOW_MS = 120_000;
async function cameraFor(o, lane, item, signal, lastFrame) {
  const tab = o.model.tabs.find((t) => t.tabId === lane.tabId);
  if (!tab || lane.kind === 'screen' || !lane.viewable) return null;
  const from = o.model.start + item.from, to = o.model.start + item.to, actions = [];
  for (let a = from; a < to; a += CAMERA_WINDOW_MS) {
    signal.throwIfAborted();
    const range = { from: a, to: Math.min(to, a + CAMERA_WINDOW_MS) };
    const data = await o.read({ ...range, tabIds: [tab.tabId] });
    const stage = buildReplayStage({ ...o.model, tabs: [tab] }, data?.chunks || [], range);
    actions.push(...clipActions(stage.tabs[0], range.from, range.to));
    await yieldNow();
  }
  const camera = actions.length ? clipCamera(actions, { speed: item.speed, from, lastFrame }) : null;
  return camera?.moves ? camera : null;
}

// The computer's encoder can fail in the middle: then the same video once more, with the browser's own.
async function render(job, signal, port) {
  try { return await renderWith(job, signal, port, false); }
  catch (e) {
    if (signal.aborted || !(e instanceof EncoderError)) throw e;
    console.warn('media: another encoder', e.message);
    try { return await renderWith(job, signal, port, true); }
    catch (again) {
      if (signal.aborted || !(again instanceof EncoderError)) throw again;
      throw new MediaError('export_failed', again.message);
    }
  }
}

async function renderWith(job, signal, port, software) {
  const started = performance.now();
  const o = await open(job, signal);
  const p = job.params, fps = p.fps === 30 ? 30 : 15;
  const total = p.items.reduce((n, item) => n + item.frames, 0);
  const clipFrames = p.items.reduce((n, item) => n + (item.kind === 'clip' ? item.frames : 0), 0);
  const taskCards = !clipFrames && hasRecordedTask(p.chat) && p.items.every(item => item.kind === 'card' && item.asideAt != null && item.asideThrough > item.asideFrom && item.asideThrough <= p.chat.length);
  if (!total || (!clipFrames && !taskCards)) throw new MediaError('bad_request', 'The edit has nothing to render.');
  if (!globalThis.VideoEncoder || !globalThis.VideoFrame) throw new MediaError('export_failed', 'This browser has no video encoder for the protected video.');
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  // A plain walkthrough is the page alone, as it was recorded, and keeps 1280×720.
  const size = job.plain ? { width: W, height: H } : FILM;
  const film = new OffscreenCanvas(size.width, size.height);
  const need = Math.ceil(total / fps) * (filmBitrate(size) / 8) * 2 + 16 * 1024 * 1024;
  if (estimate?.quota && estimate.quota - (estimate.usage || 0) < need) throw new MediaError('conflict', 'Not enough free browser storage to render this video.', 'Free some disk space or delete old recordings.');
  const cfg = await codec(fps, signal, size, software);
  const owner = await videoSpoolOwner(o.session.id, o.session);
  // the shape of the recording's pages, from the first one that is drawn: the card keeps one size through the video
  let shape = 0;
  // the task's name, as the opening card has it: it stands above the card of every page picture
  const name = p.items.find((item) => item.kind === 'card' && item.role === 'title')?.title || '';
  let spool = null, sink = null, paused = false, lastReport = 0;
  const pace = pacer(signal, (on) => { paused = on; port.postMessage({ type: 'progress', id: job.id, frac: i / total, frames: i, paused }); });
  const ids = new WeakMap();
  let nextId = 1, i = 0, omittedFrames = 0, maskedFrames = 0, previous = null, cameraClips = 0;
  let shownAt = null, shownSite = null; // the moment and site of the page's picture that is on screen, null for anything else
  const lastSite = new Map(); // lane -> the site its last drawn page was named by
  const omitted = [], held = [], obscured = new Map();
  const omissionCounts = job.pageOnly === true ? {} : null;
  const outMs = (frame) => Math.round(frame * 1000 / fps);
  try {
    spool = await openVideoSpool(null, total, { owner });
    sink = openAvcSpool({ spool, cfg, canvas: film, fps, ...(software && { frameOf: canvasFrame }), encodeMs: 8000, finishMs: 30000,
      wait: async (promise, ms) => {
        try { await deadline(promise, signal, ms, 'The video encoder stopped responding.'); return true; }
        catch (e) { if (!signal.aborted && e?.name === 'TimeoutError') return false; throw e; }
      } });
    const add = async (repeat) => {
      await sink.add(i++, repeat);
      const now = performance.now();
      if (now - lastReport > 500 || i === total) { lastReport = now; port.postMessage({ type: 'progress', id: job.id, frac: i / total, frames: i, paused }); }
      await pace.turn();
    };
    const task = p.items.some(item => item.asideAt != null || item.recorded);
    // a walkthrough's transcript cards are glances: its page clips keep the conversation beside them (an export as
    // recorded draws the transcript itself in place of a panel)
    const panel = !p.items.some(item => item.recorded);
    const finalPage = p.finishWide && p.items.findLast(item => item.kind === 'clip' && o.timeline.lanes[item.lane - 1]?.kind === 'page');
    for (const item of p.items) {
      signal.throwIfAborted();
      if (item.kind === 'card') {
        let draw, through;
        if (item.asideAt == null) paintCard(film, item);
        previous = shownAt = null;
        for (let k = 0; k < item.frames; k++) {
          const reveal = item.asideAt == null ? null : asideFrame(item, k, fps);
          if (reveal && (!draw || through !== reveal.through)) {
            through = reveal.through;
            draw = paintTask(film, p.chat, item.asideAt, through);
          }
          const changed = draw ? draw(reveal.progress) : k === 0;
          await add(!changed);
        }
        continue;
      }
      const lane = o.timeline.lanes[item.lane - 1];
      const lastFrame = item === finalPage ? o.model.start + sourceTime(item, item.frames - 1, fps) : null;
      const camera = p.camera === 'auto' && lane ? await cameraFor(o, lane, item, signal, lastFrame).catch((e) => { if (signal.aborted) throw e; return null; }) : null;
      if (camera) cameraClips++;
      let verified = false, missingUntil = 0;
      const known = new Map(); // moments already looked at that have no picture
      for (let k = 0; k < item.frames; k++) {
        let t = sourceTime(item, k, fps);
        let frame = known.get(k) || (lane ? await frameFor(o, t, item.lane, signal) : { coverage: 'omitted', site: '' });
        if (verified && frame.loading) {
          const ctx = { item, fps, k, lane, tab: o.model.tabs[item.lane - 1], start: o.model.start, blur: p.blur };
          const end = landingFrame(ctx);
          if (end != null) {
            const at = sourceTime(item, end, fps);
            const landing = await frameFor(o, at, item.lane, signal);
            if (landing.coverage === 'page') {
              held.push({ lane: item.lane, outFromMs: outMs(i), outToMs: outMs(i + end - k), srcMs: sourceTime(item, k - 1, fps) });
              for (; k < end; k++) await add(true);
              t = at;
              frame = landing;
            }
          } else if (job.plain) missingUntil = redirectedLoad(o, ctx, omittedFrames) ?? 0;
        }
        // The last checked picture stays while the next is not there, for three seconds of the video at most. A longer
        // wait is said from its first moment, and so is a scene in which no picture comes.
        if (!job.plain && lane && shownAt != null && frame.coverage === 'omitted' && !known.has(k)) {
          const last = held.at(-1), already = last?.outToMs === outMs(i) ? last.outToMs - last.outFromMs : 0;
          const most = Math.min(item.frames, k + Math.ceil((HOLD_MS - already) * fps / 1000));
          let end = k, landing = null;
          for (known.set(end++, frame); end < most; end++) {
            const next = await frameFor(o, sourceTime(item, end, fps), item.lane, signal);
            if (next.coverage !== 'omitted') { landing = next; break; }
            known.set(end, next);
          }
          const after = sourceTime(item, Math.min(end, item.frames - 1), fps);
          const covers = p.blur?.some(b => (b.lane == null || b.lane === item.lane) && b.from != null && b.from > t && b.from <= after);
          const ends = end === item.frames && k > 0 && (!frame.site || frame.site === shownSite);
          if ((landing || ends) && !covers) {
            held.push({ lane: item.lane, outFromMs: outMs(i), outToMs: outMs(i + end - k), srcMs: shownAt });
            for (; k < end; k++) await add(true);
            if (!landing) break;
            t = after;
            frame = landing;
          }
        }
        verified = frame.coverage === 'page';
        const missingLoad = job.plain && k < missingUntil && frame.loading && frame.omission === 'loading';
        if (job.plain && !verified && !missingLoad) throw new MediaError('export_failed', `Plain cannot show lane ${item.lane} at ${t} ms safely. No video was made.`,
          { frameReason: frame.coverage === 'masked' ? 'masked' : frame.omission || 'lane' });
        const out = outMs(i);
        const caption = hidePaths(p.chat?.[item.tool]?.text || '') || (p.captions || []).findLast((c) => out >= c.outFromMs && out < c.outToMs)?.text || '';
        // a zoom rectangle the edit gives wins over the automatic camera while it is active
        const zoom = active(p.zoom, t, item.lane)[0]?.rect || camera?.at(o.model.start + t) || null;
        const blur = active(p.blur, t, item.lane).map((x) => x.rect);
        // the conversation as it stood at this moment of the recording, beside the page
        const chat = panel && p.chat?.length ? panelAt(p.chat, t) : null;
        if (frame.coverage === 'omitted') {
          omittedFrames++;
          if (omissionCounts) {
            const code = frame.omission || 'lane';
            omissionCounts[code] = (omissionCounts[code] || 0) + 1;
          }
          if (omittedFrames * 2 > clipFrames) {
            throw new MediaError('export_failed', 'More than half of this video could not be drawn safely. No file was written.',
              { omittedFrames, clipFrames, ...(omissionCounts ? { omissionCounts } : {}), hint: 'Cut to the lanes and times that frame and sheet can show, or ask the person to export from Studio.' });
          }
          const last = omitted.at(-1);
          if (last && last.lane === item.lane && last.outToMs === outMs(i)) last.outToMs = outMs(i + 1);
          else omitted.push({ lane: item.lane, outFromMs: outMs(i), outToMs: outMs(i + 1), srcMs: t, ...(missingLoad && { reason: 'loading' }) });
        } else if (frame.coverage === 'masked') maskedFrames++;
        const raster = frame.scene?.raster;
        if (raster && !ids.has(raster)) ids.set(raster, nextId++);
        const s = frame.scene;
        if (job.walkthrough && verified && !zoom && !obscured.has(item.lane) && s?.obscured?.()) {
          obscured.set(item.lane, { lane: item.lane, outMs: out });
        }
        // A moment without a picture is headed by the site this tab last showed in the video, which a picture has
        // already named; a page that is protected keeps its own head.
        if (verified && frame.site) lastSite.set(item.lane, frame.site);
        else if (frame.coverage === 'omitted' && !frame.site && lastSite.has(item.lane)) frame = { ...frame, site: lastSite.get(item.lane) };
        const key = JSON.stringify([frame.coverage, frame.site, item.lane, s?.stamp != null ? 's' + s.stamp : raster ? ids.get(raster) : 0, clock(t), s?.point, s?.click, s?.scrolling, caption, zoom, blur, chat ? panelKey(chat) : 0]);
        const repeat = key === previous;
        if (!shape && verified && s?.width > 0 && s?.height > 0) shape = s.width / s.height;
        if (!repeat) await paintFrame(film, { ...frame, lane: item.lane, time: clock(t) }, { zoom, blur, caption, chat, recorded: item.recorded, plain: job.plain, video: { shape, name } });
        previous = key;
        shownAt = verified ? t : null;
        shownSite = frame.site;
        await add(repeat);
      }
    }
    const blob = await sink.finish();
    signal.throwIfAborted();
    port.postMessage({ type: 'progress', id: job.id, frac: 1, frames: i, delivering: true });
    const file = p.download ? await saveToBrowser(blob, p.download, signal) : await deliver(port, job.id, 'video', blob, signal);
    await withVideoSpoolOwner(owner, 'shared', () => sink.releaseStaging()).catch(() => {});
    sink = spool = null;
    return { file, frames: i, fps, width: size.width, height: size.height, durationMs: outMs(i), mime: 'video/mp4', omitted, omittedMs: outMs(omittedFrames), held,
      ...(obscured.size && { obscured: [...obscured.values()] }),
      maskedFrames, ...(p.camera === 'auto' ? { camera: { clips: cameraClips } } : {}), ...(p.chat?.length ? { conversation: { panel, messages: p.chat.length } } : {}), pausedMs: pace.pausedMs, renderMs: Math.round(performance.now() - started), reads: o.source.reads, ...drawnBy(o),
      ...(o.source.stats ? { source: o.source.stats } : {}),
      heap: globalThis.performance?.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null };
  } finally {
    pace.close();
    sink?.close();
    await spool?.discard().catch(() => {});
  }
}

// ---------- file delivery to the worker (which forwards to the native host), one acknowledged piece at a time ----------
const waiting = new Map();
function ask(port, message, signal) {
  return new Promise((resolve, reject) => {
    const key = message.id + ':' + message.op + ':' + (message.seq ?? '');
    const abort = () => { waiting.delete(key); reject(signal.reason); };
    signal?.addEventListener('abort', abort, { once: true });
    waiting.set(key, (ack) => {
      signal?.removeEventListener('abort', abort);
      waiting.delete(key);
      if (ack.ok) resolve(ack); else reject(new MediaError(ack.code || 'unavailable', ack.error || 'The file could not be delivered.'));
    });
    port.postMessage({ type: 'file', ...message });
  });
}

async function deliver(port, id, role, blob, signal) {
  await ask(port, { id, op: 'open', role, size: blob.size }, signal);
  let seq = 0;
  for (let offset = 0; offset < blob.size; offset += CHUNK) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer());
    await ask(port, { id, op: 'chunk', seq: seq++, data: base64(bytes), bytes: bytes.length }, signal);
  }
  const ack = await ask(port, { id, op: 'close', bytes: blob.size }, signal);
  return ack.file;
}

// No bridge: the finished video goes to the browser as a download, the way Studio's own export hands its file over
// (a link with a download name; no extra permission). The copy is taken out of the staging file first, which is
// removed as soon as this returns.
const HASH_MAX = 256 * 1024 * 1024;
async function saveToBrowser(blob, name, signal) {
  const detached = await detachVideoOutput(blob, { signal });
  const sha256 = detached.size <= HASH_MAX
    ? [...new Uint8Array(await crypto.subtle.digest('SHA-256', await detached.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('') : null;
  signal.throwIfAborted();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(detached); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return { name, bytes: detached.size, ...(sha256 ? { sha256 } : {}), download: true };
}

// ---------- jobs ----------
async function timeline(job, signal) {
  const o = await open(job, signal);
  const tl = o.timeline;
  if (!job.plain) return publicSteps(tl);
  const plan = protectedPlainPlan(o, job.fps === 30 ? 30 : 15);
  if (plan.issue) throw new MediaError('export_failed', `Plain cannot show lane ${plan.issue.lane} at ${plan.issue.t} ms safely. No video was made.`,
    { frameReason: plan.issue.reason });
  return publicSteps({ ...tl, plainPlan: plan });
}

async function studioTimeline(job, signal) {
  const db = await openDB();
  try {
    const session = await get(db, 'sessions', job.sessionId);
    if (!session || session.discardedAt) throw new MediaError('not_found', 'The recording is no longer available.');
    if (!session.endedAt || !session.sourceRevision || session.sourceRevision !== job.revision) throw new MediaError('conflict', 'The recording changed or has not finished saving.', { saving: true });
    const key = session.typed?.h?.length ? await get(db, 'abxEchoKeys', session.id) : null;
    const issue = exportPrivacyIssue(session, { typed: { key, h: session.typed?.h } });
    if (issue) throw new MediaError('forbidden', issue.message);
    const index = await loadReplayIndex(db, session) || { session, pages: [], start: session.startedAt, end: session.endedAt };
    const [tabs, steps] = await Promise.all(['tabs', 'steps'].map(store => getAllBySession(db, store, session.id)));
    const overview = buildReplayOverview(index, tabs, steps);
    if (!index.pages.length && !hasRecordedTask(overview.chat)) throw new MediaError('unavailable', 'No replay index.', { noIndex: true });
    const model = pageOnlyVideo(session) ? pageOnlyModel(overview) : overview;
    const mdb = await openMediaDB();
    try {
      const scan = await scanRecording(db, mdb, session, model, signal, false);
      return publicSteps(buildMediaTimeline(model, scan));
    } finally { mdb.close(); }
  } finally { db.close(); }
}

const KINDS = { timeline, studioTimeline, frames, sheet, render };

// Steps cross the port as plain rows; the worker redacts them for the caller.
function publicSteps(tl) {
  const row = ({ step: s, ...rest }) => ({ ...rest, step: { ts: s.ts, tabId: s.tabId, kind: s.kind, verb: s.verb, target: s.target, rest: s.rest, label: s.label, text: s.text, title: s.title, url: s.url, context: s.context } });
  return { timeline: { ...tl, steps: tl.steps.map(row), notes: tl.notes.map(row), marks: tl.marks.map(row) } };
}

let current = null;
function connect() {
  const port = chrome.runtime.connect({ name: PORT });
  port.onMessage.addListener(async (m) => {
    if (m?.type === 'ack') { waiting.get(m.id + ':' + m.op + ':' + (m.seq ?? ''))?.(m); return; }
    if (m?.type === 'cancel') { if (current?.id === m.id) current.controller.abort(new MediaError('cancelled', 'The job was cancelled.')); return; }
    if (m?.type !== 'job' || !KINDS[m.job?.kind]) return;
    if (current) { port.postMessage({ type: 'done', id: m.job.id, error: { code: 'conflict', message: 'The media page is busy.' } }); return; }
    const controller = new AbortController();
    current = { id: m.job.id, controller };
    let reply;
    try { reply = { type: 'done', id: m.job.id, result: await KINDS[m.job.kind](m.job, controller.signal, port) }; }
    catch (e) {
      const aborted = controller.signal.aborted && controller.signal.reason instanceof MediaError ? controller.signal.reason : null;
      const err = aborted || e;
      const code = err instanceof MediaError ? err.code : err?.name === 'TimeoutError' ? 'timeout' : err?.name === 'QuotaExceededError' ? 'conflict' : 'internal';
      reply = { type: 'done', id: m.job.id, error: { code, message: err instanceof MediaError || code !== 'internal' ? String(err.message) : 'The media page failed: ' + String(err?.message || err).slice(0, 200), ...(err?.extra ? { extra: err.extra } : {}) } };
    }
    current = null;
    try { port.postMessage(reply); } catch { /* the worker went away */ }
  });
  port.onDisconnect.addListener(() => {
    current?.controller.abort(new MediaError('cancelled', 'The worker disconnected.'));
    opened?.close();
    opened = null;
    if (new URLSearchParams(location.search).has('tab')) window.close();
  });
  port.postMessage({ type: 'ready' });
}
document.fonts?.load('600 26px Inter').catch(() => {}).finally(connect);
