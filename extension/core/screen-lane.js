// Screen and app lanes (pure): the lane format, the chunk index and the seek maths.
// A lane is a sequence of GOP records written by any frame source (the extension's capture window today, a native
// helper later). Each record starts with a key frame and holds the encoded frames that follow it, with their times:
//   { sessionId, laneId, t0, t1, n, codec, w, h, desc?, bytes, ts: Float64Array (ms, wall clock), sizes: Uint32Array,
//     keys: Uint8Array (1 = key frame), data: Uint8Array (frames back to back) }
// Times are wall-clock ms (Date.now() base), the same clock as the tab events, so lanes share the session clock.
// Frames exist only where the screen changed: between two frames the last one is still what was on screen.

export const LANE = Object.freeze({
  firstId: -1,          // screen lanes use negative ids so they never collide with Chrome tab ids
  keyMs: 10000,         // a new key frame at most this long after the previous one (bounds a seek's decode)
  maxGopBytes: 6 << 20, // or once the record holds this much
  maxGopFrames: 60,     // a busy screen gets a key frame every 6 s at 10 fps (bounds the worst seek, measured)
  maxNativeGopFrames: 150, // the Windows helper's window lanes, up to 30 fps: a key frame at least every 5 s when busy
  smallChange: 1024,    // sampled pixels: a caret, a spinner or a typed letter changes fewer; the Windows helper sends them at its frame rate like any other change
  stillMs: 5000,        // a fully covered window whose picture shows no larger change for this long is a still stretch
});

// Quality presets. fps is a ceiling: frames are only encoded when the picture changed.
// The bitrate target scales with the square root of the pixel count from bitsAt1080 at 1920x1080 (H.264 at 0.8 to
// 1.5 Mbit/s kept 10-point terminal text legible at 1080p and 4K, docs/SCREEN-CAPTURE.md).
// nativeFps, nativeMaxLong: the ceiling and long edge for the Windows helper's window lanes, which send nothing while
// the window is unchanged. 2880 keeps a maximized laptop window (2576 wide) at its own size, so the helper copies whole
// rows instead of resampling (tests/fixtures/windows-capture.mjs --bench).
export const SCREEN_QUALITY = Object.freeze({
  standard: { fps: 10, nativeFps: 30, nativeMaxLong: 2880, maxLong: 3840, bitsAt1080: 900_000 },
  light: { fps: 5, nativeFps: 15, nativeMaxLong: 1920, maxLong: 2560, bitsAt1080: 600_000 },
});

export function qualityFor(name) { return SCREEN_QUALITY[name] || SCREEN_QUALITY.standard; }

// Output size for a source of w x h under a quality preset: the long edge capped, both sides even (H.264 needs it).
export function encodeSize(w, h, quality) {
  const q = typeof quality === 'string' ? qualityFor(quality) : quality;
  const s = Math.min(1, q.maxLong / Math.max(w, h, 1));
  const even = (v) => Math.max(2, Math.floor(v * s / 2) * 2);
  return { w: even(w), h: even(h) };
}

export function bitrateFor(w, h, quality) {
  const q = typeof quality === 'string' ? qualityFor(quality) : quality;
  const k = Math.sqrt((w * h) / (1920 * 1080));
  return Math.round(Math.max(300_000, Math.min(4_000_000, q.bitsAt1080 * Math.max(0.5, k))) / 1000) * 1000;
}

// Stored MB per minute, fitted to the measurements in docs/SCREEN-CAPTURE.md (Chromium 159, H.264, changed frames
// only): it grows with the square root of the pixel count. idle: nothing on screen changes. active: a terminal that
// redraws every second while someone types. busy: the whole screen scrolls without pause (the encoder overshoots
// its target there). Shown as the cost before recording; real use falls between active and busy.
export const SIZE_MODEL = Object.freeze({ idle: 0, active: 2.6, busy: 9 });

export function sizePerMinute(w, h, quality = 'standard') {
  const q = typeof quality === 'string' ? qualityFor(quality) : quality;
  const e = encodeSize(w, h, q);
  const r = Math.sqrt((e.w * e.h) / 1e6);
  const f = (v) => Math.round(v * 10) / 10;
  return { w: e.w, h: e.h, idle: 0, active: f(SIZE_MODEL.active * r), busy: f(SIZE_MODEL.busy * r * (q.fps / 10)) };
}

// ---------- lane ids ----------
export function nextLaneId(existing) {
  let id = LANE.firstId;
  for (const x of existing || []) if (typeof x === 'number' && x <= id) id = x - 1;
  return id;
}
export const isScreenLane = (id) => typeof id === 'number' && id < 0;

export function screenSourceType(surface) {
  if (surface === 'monitor') return 'Entire screen';
  if (surface === 'window') return 'App window';
  return 'Video source';
}

// ---------- GOP packing ----------
// frames: [{ ts, key, data: Uint8Array }] in decode order, first one a key frame.
export function packGop(frames, meta) {
  if (!frames.length) throw new Error('empty GOP');
  if (!frames[0].key) throw new Error('a GOP starts with a key frame');
  let bytes = 0;
  for (const f of frames) bytes += f.data.byteLength;
  const data = new Uint8Array(bytes);
  const ts = new Float64Array(frames.length), sizes = new Uint32Array(frames.length), keys = new Uint8Array(frames.length);
  let o = 0;
  frames.forEach((f, i) => { data.set(f.data, o); o += f.data.byteLength; ts[i] = f.ts; sizes[i] = f.data.byteLength; keys[i] = f.key ? 1 : 0; });
  return Object.assign({}, meta, { t0: ts[0], t1: ts[frames.length - 1], n: frames.length, bytes, ts, sizes, keys, data });
}

// Frame i of a GOP record: { ts, key, data } (data is a view, not a copy).
export function gopFrame(g, i) {
  let o = 0;
  for (let j = 0; j < i; j++) o += g.sizes[j];
  return { ts: g.ts[i], key: !!g.keys[i], data: new Uint8Array(g.data.buffer, g.data.byteOffset + o, g.sizes[i]) };
}

// Byte offsets of every frame (one pass, for decoding a whole GOP).
export function gopOffsets(g) {
  const out = new Uint32Array(g.n + 1);
  for (let i = 0; i < g.n; i++) out[i + 1] = out[i] + g.sizes[i];
  return out;
}

// Whether the GOP being written should close before a frame at ts (the next frame is then a key frame).
export function shouldCut(gop, ts, frameBytes = 0) {
  if (!gop || !gop.n) return false;
  return ts - gop.t0 >= LANE.keyMs || gop.bytes + frameBytes > LANE.maxGopBytes || gop.n >= LANE.maxGopFrames;
}

// ---------- index and seek ----------
// keys: the t0 of every GOP of one lane, ascending (IndexedDB key order). Returns the index of the GOP that holds
// the frame on screen at T, or -1 before the first frame.
export function gopIndexAt(t0s, T) {
  let lo = 0, hi = t0s.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (t0s[m] <= T) lo = m + 1; else hi = m; }
  return lo - 1;
}

// Index of the last frame with ts <= T inside a GOP, -1 if T is before its first frame.
export function frameIndexAt(ts, T) {
  let lo = 0, hi = ts.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (ts[m] <= T) lo = m + 1; else hi = m; }
  return lo - 1;
}

// What the decoder must do to show the frame at T.
// cur: { gop, frame } of the last decoded frame, or null. Decoding only goes forward inside a GOP; anything else
// starts again at a key frame. Returns { gop, from, to, reset } or { none: true } (nothing on screen yet), or
// { hold: true } when the frame on screen is already the right one.
export function decodePlan(t0s, gopTs, T, cur) {
  const g = gopIndexAt(t0s, T);
  if (g < 0) return { none: true };
  const ts = gopTs(g);
  if (!ts) return { load: g };
  const f = Math.max(0, frameIndexAt(ts, T));
  if (cur && cur.gop === g && cur.frame === f) return { hold: true, gop: g, frame: f };
  if (cur && cur.gop === g && cur.frame < f) return { gop: g, from: cur.frame + 1, to: f, reset: false };
  return { gop: g, from: 0, to: f, reset: true };
}

// The lane's span: first frame to its end (the end of the capture, which may be long after its last frame).
export function laneSpan(lane, t0s) {
  const start = lane.startedAt != null ? lane.startedAt : (t0s.length ? t0s[0] : 0);
  const end = Math.max(lane.endedAt || 0, lane.lastFrameAt || 0, start);
  const keep = lane.trimmed;
  return keep ? { start: Math.max(start, keep.from), end: Math.min(end, keep.to) } : { start, end };
}

// Times at which a lane's picture changed, from GOP summaries ([{ t0, t1, n }]), bucketed for the timeline lane.
export function laneActivity(gops, start, end, bucketMs = 500) {
  const n = Math.max(1, Math.ceil((end - start) / bucketMs) + 1);
  const d = new Float32Array(n);
  for (const g of gops) {
    if (g.ts) { for (const t of g.ts) { const i = Math.floor((t - start) / bucketMs); if (i >= 0 && i < n) d[i] += 0.25; } continue; }
    const a = Math.floor((g.t0 - start) / bucketMs), b = Math.floor((g.t1 - start) / bucketMs);
    const per = (g.n || 1) / Math.max(1, b - a + 1) * 0.25;
    for (let i = Math.max(0, a); i <= Math.min(n - 1, b); i++) d[i] += per;
  }
  return d;
}

// Range trim: the GOPs to delete so that [from, to] still plays. The GOP on screen at 'from' stays (its key frame
// is needed); every GOP before it and every GOP starting after 'to' goes.
export function planScreenTrim(t0s, from, to) {
  const keepFrom = Math.max(0, gopIndexAt(t0s, from));
  return t0s.filter((t, i) => i < keepFrom || t > to);
}
