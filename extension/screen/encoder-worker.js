// Encoder for one screen or app source (a dedicated module worker, one per source, started by capture.js).
// Reads the captured frames, keeps only frames where the picture changed, encodes them with WebCodecs and writes
// GOP records to IndexedDB 'abxScreen' (screen/store.js). Nothing leaves the machine.
//
// page -> worker: { type: 'start', readable, sessionId, laneId, quality, lane }   readable: ReadableStream<VideoFrame>
//                 { type: 'stop', reason }                                          flush and finish the lane
// worker -> page: { type: 'started', config } | { type: 'stats', ... } | { type: 'error', message } | { type: 'stopped', lane }
import { LANE, packGop, encodeSize, bitrateFor, qualityFor } from '../core/screen-lane.js';
import { openScreenDB, putLane, putGop, updateLane, isSessionGone } from './store.js';

const REFRESH_MS = 30000;
const PARTIAL_MS = 3000;      // the GOP being written is saved this often, so closing the window loses at most this much     // a frame is encoded at least this often while frames arrive, even if no change was seen
const CODECS = ['avc1.640034', 'avc1.640033', 'avc1.640028', 'vp8', 'vp09.00.10.08'];

let db, S = null, failWrites = false, failLane = false, failRead = false;
const writers = new Map();

const wallNow = () => performance.timeOrigin + performance.now();

async function pickConfig(w, h, q) {
  const bitrate = bitrateFor(w, h, q);
  for (const codec of CODECS) {
    for (const hw of ['prefer-hardware', 'no-preference']) {
      const cfg = { codec, width: w, height: h, bitrate, framerate: q.fps, latencyMode: 'realtime', bitrateMode: 'variable', hardwareAcceleration: hw };
      if (codec.startsWith('avc1')) cfg.avc = { format: 'annexb' };
      try { const r = await VideoEncoder.isConfigSupported(cfg); if (r.supported) return r.config || cfg; } catch (e) { /* next */ }
    }
  }
  return null;
}

function post(m) { self.postMessage(m); }

async function start(m) {
  const q = qualityFor(m.quality);
  S = {
    sessionId: m.sessionId, laneId: m.laneId, q, reader: m.readable.getReader(), stopping: false,
    enc: null, cfg: null, w: 0, h: 0, gop: [], gopBytes: 0,
    clock: null, lastIn: -Infinity, lastEnc: -Infinity, bufA: null, bufB: null, prevOk: false,
    inFrames: 0, same: 0, dropped: 0, nextKey: true,
  };
  S.ready = join(m);
  await S.ready;
  if (S.stopping || !writers.size) return;
  loop().then(() => { if (!S.stopping) return stop('sharing stopped'); }).catch(fail);
  statsTimer = setInterval(stats, 1000);
}

async function join(m) {
  const { sessionId, laneId } = m;
  const lane = { ...m.lane, sessionId, laneId, state: 'live', endLogged: false, bytes: 0, frames: 0, gops: 0, quality: m.quality, fps: S.q.fps };
  const writer = { sessionId, laneId, lane, writes: Promise.resolve(), committedBytes: 0, committedFrames: 0, committedGops: 0,
    saveFailures: 0, lostMs: 0, act: new Uint8Array(0), lastFrameAt: null };
  try {
    db ||= await openScreenDB();
    if ((await putLane(db, lane))?.gone) writer.gone = true;
  } catch (e) {
    saveFailed(writer, e);
  }
  if (writer.gone || writer.err || S.stopped) {
    await finish(writer, 'save failed');
    return;
  }
  writers.set(sessionId, writer);
  S.nextKey = true;
  post({ type: 'joined', sessionId, laneId });
}

let statsTimer = null;
function stats() {
  for (const w of writers.values()) {
    report(w);
    if (!S.stopping && !w.checkingGone) {
      w.checkingGone = isSessionGone(db, w.sessionId).then((gone) => { if (gone) deleted(w); }).catch(() => {}).finally(() => { w.checkingGone = null; });
    }
  }
}

function report(w) {
  post({ type: 'stats', sessionId: w.sessionId, laneId: w.laneId, frames: w.committedFrames, bytes: w.committedBytes, gops: w.committedGops, inFrames: S.inFrames, same: S.same, dropped: S.dropped, w: S.w, h: S.h, codec: S.cfg && S.cfg.codec, lastFrameAt: w.lastFrameAt, queue: S.enc ? S.enc.encodeQueueSize : 0 });
}

function fail(e) {
  const message = String((e && e.message) || e);
  for (const w of writers.values()) w.err ||= message;
  post({ type: 'error', laneId: S && S.laneId, message, terminal: true });
  void stop('error');
}

function saveFailed(w, e) {
  const message = String((e && e.message) || e);
  w.err = message;
  w.saveFailures++;
  post({ type: 'error', sessionId: w.sessionId, laneId: w.laneId, message, saveFailure: true, quota: e?.name === 'QuotaExceededError' });
}

function deleted(w) {
  w.gone = true;
  void leave(w.sessionId, 'recording deleted');
}

// VideoFrame timestamps are microseconds on the capture clock; they are mapped to wall-clock ms once, at the first
// frame, and re-anchored if the two clocks ever disagree by more than a second (a clock jump or a suspended machine).
function wallOf(tsUs) {
  const now = wallNow(), t = tsUs / 1000;
  if (S.clock == null || Math.abs(t + S.clock - now) > 1000) S.clock = now - t;
  return t + S.clock;
}

// Change check: the frame's pixels are copied (VideoFrame.copyTo, its native format, usually I420) into one of two
// reused buffers and compared with the last encoded frame's copy. Drawing captured frames on any canvas instead
// filled the renderer's image cache: 560 MB at 4K against 89 MB this way (measured, docs/SCREEN-CAPTURE.md).
async function changed(f) {
  const n = f.allocationSize();
  if (!S.bufA || S.bufA.byteLength !== n) { S.bufA = new ArrayBuffer(n); S.bufB = new ArrayBuffer(n); S.prevOk = false; }
  await f.copyTo(S.bufA);
  let diff = !S.prevOk;
  if (!diff) {
    const a = new Uint32Array(S.bufA, 0, n >> 2), b = new Uint32Array(S.bufB, 0, n >> 2);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { diff = true; break; }
  }
  return { diff };
}

// The frame just checked becomes the reference (only when it is encoded).
function keepReference() { const t = S.bufA; S.bufA = S.bufB; S.bufB = t; S.prevOk = true; }

async function configure(w, h) {
  const out = encodeSize(w, h, S.q);
  const cfg = await pickConfig(out.w, out.h, S.q);
  if (S.stopping) return;
  if (!cfg) throw new Error('No video encoder is available in this browser');
  if (S.enc) { await S.enc.flush(); if (S.stopping) return; S.enc.close(); }
  await flushGop();
  if (S.stopping) return;
  S.enc = new VideoEncoder({ output: onChunk, error: (e) => fail(e) });
  S.enc.configure(cfg);
  S.cfg = cfg; S.srcW = w; S.srcH = h; S.w = out.w; S.h = out.h; S.nextKey = true; S.prevOk = false;
  S.decoderConfig = null;
  post({ type: 'started', laneId: S.laneId, config: { codec: cfg.codec, w: out.w, h: out.h, bitrate: cfg.bitrate, hardware: cfg.hardwareAcceleration } });
}

function onChunk(chunk, meta) {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  if (meta && meta.decoderConfig) {
    const d = meta.decoderConfig;
    S.decoderConfig = { codec: d.codec, codedWidth: d.codedWidth || S.w, codedHeight: d.codedHeight || S.h };
    if (d.description) S.decoderConfig.description = new Uint8Array(d.description.buffer ? d.description.buffer.slice(0) : d.description);
  }
  const key = chunk.type === 'key';
  const ts = chunk.timestamp / 1000; // wall ms (encoded with wall-clock microseconds)
  if (key && S.gop.length) cutGop();
  if (!S.gop.length && !key) return; // a delta without its key frame (never expected): dropped rather than undecodable
  S.gop.push({ ts, key, data });
  S.gopBytes += data.byteLength;
  if (key || ts - S.partialAt >= PARTIAL_MS) savePartial(ts);
}

// The open GOP is written under its own key (its t0) and overwritten as it grows; cutGop writes the final record.
function savePartial(ts) {
  S.partialAt = ts;
  for (const w of writers.values()) writeGop(w, S.gop, true);
}

function cutGop() {
  const frames = S.gop;
  S.gop = []; S.gopBytes = 0;
  for (const w of writers.values()) writeGop(w, frames, false);
}

function writeGop(writer, frames, open) {
  if (writer.endedAt != null) frames = frames.filter(f => f.ts <= writer.endedAt);
  if (!frames.length || writer.gone || frames[0].ts < writer.lane.startedAt) return;
  const { codec } = S.cfg, { w, h, decoderConfig } = S;
  const rec = packGop(frames, { sessionId: writer.sessionId, laneId: writer.laneId, codec, w, h, decoderConfig, open });
  const lastChangeAt = Math.min(rec.t1, S.lastChangeAt ?? rec.t0);
  writer.writes = writer.writes.then(async () => {
    if (writer.gone) return;
    const prev = writer.lastCommit?.t0 === rec.t0 ? writer.lastCommit : null;
    if (writer.pendingLoss && writer.pendingLoss.t0 !== rec.t0) { writer.lostMs += writer.pendingLoss.ms; writer.pendingLoss = null; }
    const bytes = writer.committedBytes + rec.bytes - (prev?.bytes || 0);
    const frames = writer.committedFrames + rec.n - (prev?.n || 0);
    const gops = writer.committedGops + (prev ? 0 : 1);
    const sec = (ts) => Math.max(0, Math.floor((ts - writer.lane.startedAt) / 1000));
    const act = new Uint8Array(Math.max(writer.act.length, sec(rec.t1) + 1));
    act.set(writer.act);
    for (let i = prev?.n || 0; i < rec.n; i++) { const t = sec(rec.ts[i]); if (act[t] < 255) act[t]++; }
    try {
      if (failWrites) throw new DOMException('test GOP failure', 'QuotaExceededError');
      const result = await putGop(db, rec, {
        w, h, codec, decoderConfig, firstFrameAt: writer.firstFrameAt ?? rec.t0, lastFrameAt: rec.t1, lastChangeAt, bytes, frames, gops, act,
        ...(writer.saveFailures ? { error: writer.err, saveFailures: writer.saveFailures, partial: true } : {}),
      });
      if (result?.gone) { deleted(writer); return; }
      writer.firstFrameAt ??= rec.t0;
      Object.assign(writer, { committedBytes: bytes, committedFrames: frames, committedGops: gops, lastFrameAt: rec.t1, act, lastCommit: { t0: rec.t0, bytes: rec.bytes, n: rec.n, t1: rec.t1 }, pendingLoss: null });
    } catch (e) {
      writer.pendingLoss = { t0: rec.t0, ms: rec.n > (prev?.n || 0) ? Math.max(1000 / S.q.fps, rec.t1 - (prev?.t1 ?? rec.t0)) : 0 };
      saveFailed(writer, e);
    }
  });
}

async function flushGop() {
  if (S.gop.length) cutGop();
  await Promise.all([...writers.values()].map(w => w.writes));
}

async function loop() {
  const minGap = 1000 / S.q.fps * 0.9;
  if (failRead) throw new Error('test read failure');
  for (;;) {
    const { value: f, done } = await S.reader.read();
    if (done || S.stopping) { if (f) f.close(); break; }
    if (failRead) { f.close(); throw new Error('test read failure'); }
    S.inFrames++;
    try {
      const T = wallOf(f.timestamp);
      if (T - S.lastIn < minGap) { f.close(); continue; }
      S.lastIn = T;
      if (!S.enc || f.displayWidth !== S.srcW || f.displayHeight !== S.srcH) await configure(f.displayWidth, f.displayHeight);
      if (S.stopping) { f.close(); break; }
      const g = await changed(f);
      if (S.stopping) { f.close(); break; }
      if (!S.nextKey && !g.diff && T - S.lastEnc < REFRESH_MS) { S.same++; f.close(); continue; }
      if (S.enc.encodeQueueSize > 2) { S.dropped++; f.close(); continue; } // the reference stays the last encoded frame
      keepReference();
      if (g.diff) S.lastChangeAt = T;
      const key = S.nextKey || (S.gop.length && T - S.gop[0].ts >= LANE.keyMs) || S.gopBytes > LANE.maxGopBytes || S.gop.length >= LANE.maxGopFrames;
      S.nextKey = [...writers.values()].some(w => T < w.lane.startedAt);
      let frame = f;
      if (f.displayWidth !== S.w || f.displayHeight !== S.h) {
        frame = new VideoFrame(await createImageBitmap(f, { resizeWidth: S.w, resizeHeight: S.h, resizeQuality: 'high' }), { timestamp: Math.round(T * 1000) });
        f.close();
      } else {
        frame = new VideoFrame(f, { timestamp: Math.round(T * 1000) });
        f.close();
      }
      if (!S.stopping) S.enc.encode(frame, { keyFrame: !!key });
      frame.close();
      S.lastEnc = T;
    } catch (e) { try { f.close(); } catch (x) { /* */ } throw e; }
  }
}

async function leave(sessionId, reason, endedAt = wallNow()) {
  const w = writers.get(sessionId);
  if (!w || S.stopping || w.endedAt != null) return;
  w.endedAt = endedAt;
  if (writers.size === 1) return stop(reason, endedAt);
  try { if (S.enc?.state === 'configured') await S.enc.flush(); } catch (e) { saveFailed(w, e); }
  if (S.stopping) return;
  writers.delete(sessionId);
  writeGop(w, S.gop, false);
  await finish(w, reason, endedAt);
}

async function stop(reason, endedAt = wallNow()) {
  if (!S || S.stopped) return;
  S.stopping = true; S.stopped = true;
  clearInterval(statsTimer);
  try { await S.reader.cancel(); } catch (e) { /* */ }
  await S.ready;
  try { if (S.enc?.state === 'configured') await S.enc.flush(); } catch (e) { for (const w of writers.values()) saveFailed(w, e); }
  try { if (S.enc && S.enc.state !== 'closed') S.enc.close(); } catch (e) { /* */ }
  S.gop = S.gop.filter(f => f.ts <= endedAt);
  try { await flushGop(); } catch (e) { for (const w of writers.values()) saveFailed(w, e); }
  await Promise.all([...writers.values()].map(w => finish(w, reason, w.endedAt ?? endedAt)));
  writers.clear();
}

async function finish(writer, reason, endedAt = wallNow()) {
  await writer.writes;
  const end = {
    state: 'ended', endedAt, w: S.w, h: S.h, codec: S.cfg?.codec, decoderConfig: S.decoderConfig, lastFrameAt: writer.lastFrameAt,
    bytes: writer.committedBytes, frames: writer.committedFrames, gops: writer.committedGops,
  };
  const outcome = () => ({
    endReason: writer.gone ? 'recording deleted' : (writer.saveFailures || !end.frames ? 'save failed' : reason || 'stopped'),
    error: writer.err || (!end.frames && !writer.gone ? 'No screen frames committed' : undefined),
    saveFailures: writer.saveFailures, partial: writer.saveFailures > 0, lostMs: writer.lostMs + (writer.pendingLoss?.ms || 0),
  });
  if (db && !writer.gone) {
    try {
      if (failLane) throw new DOMException('test lane failure', 'QuotaExceededError');
      const patch = { ...end, act: writer.act, ...outcome() };
      let result = await updateLane(db, writer.sessionId, writer.laneId, () => patch);
      if (!result.updated && !result.gone) result = await putLane(db, { ...writer.lane, ...patch });
      if (result?.gone) writer.gone = true;
    } catch (e) {
      saveFailed(writer, e);
      try {
        if ((await updateLane(db, writer.sessionId, writer.laneId, () => ({ ...end, ...outcome() })))?.gone) writer.gone = true;
      } catch (err) { saveFailed(writer, err); }
    }
  }
  report(writer);
  post({ type: 'stopped', sessionId: writer.sessionId, laneId: writer.laneId, lane: { ...end, ...outcome() } });
}

self.onmessage = (e) => {
  const m = e.data || {};
  if (m.type === 'start') start(m).catch(fail);
  else if (m.type === 'join') join(m).catch(fail);
  else if (m.type === 'leave') leave(m.sessionId, m.reason, m.endedAt).catch(fail);
  else if (m.type === 'stop') stop(m.reason);
  else if (m.type === 'test-fail-writes') { failWrites = m.on === true; failLane = m.lane === true; }
  else if (m.type === 'test-fail-read') failRead = m.on === true;
};
