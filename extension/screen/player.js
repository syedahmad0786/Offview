// Plays one screen lane from its GOP records: WebCodecs VideoDecoder -> a <canvas> the size of the video.
// Seeks are exact (decode from the GOP's key frame to the frame on screen at T); playing forward only decodes the
// new frames. Manual blur boxes are drawn into the canvas itself, so the stage, thumbnails and the export capture
// never see the pixels under them.
//
// The stage drives it like a page replayer: play(offset), pause(offset), getCurrentTime(), setConfig({ speed }),
// on(), destroy(), with offsets from the lane's start. show(T) / readyFor(T) are the direct form (export, SOP).
import { decodePlan, gopIndexAt, laneSpan } from '../core/screen-lane.js';
import { activeBoxes, drawBoxes } from '../core/screen-blur.js';
import { isBlackFrame, observeBlackFrame } from '../core/lane-health.js';
import { getGop, gopTimes } from './store.js';

const CACHE_GOPS = 3;
const OUTPUT_WAIT_MS = 400;

export class ScreenLanePlayer {
  // o: { db (an IDBDatabase or a promise of one), sessionId, lane, root, boxes: () => [], start? (the lane tab's start,
  // so offsets match the stage's clock) }
  constructor(o) {
    this.o = o;
    this.lane = o.lane;
    this.isScreen = true;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'screen-canvas';
    this.canvas.width = this.lane.w || 1280;
    this.canvas.height = this.lane.h || 720;
    // A 2D canvas. A WebGL renderer was measured too (docs/SCREEN-CAPTURE.md): same memory, 7 fps instead of 30 at
    // 4K under software GL, so it was dropped.
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.ctx.fillStyle = '#1F1D1A';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (o.root) o.root.appendChild(this.canvas);
    this.iframe = null;
    this.t0s = null;
    this.cache = new Map(); // t0 -> GOP record
    this.cur = null;        // { gop, frame } last decoded
    this.drawnT = null;     // wall time of the frame on the canvas
    this.blackEvidence = {};
    this.drawnFor = null;   // the T the canvas answers
    this.frame = null;
    this.pixels = null;
    this.sparePixels = null;
    this.dec = null; this.decKey = null; this.pendingOut = null;
    this.want = null; this.busy = false; this.gen = 0; this.rewindSeq = 0;
    this.speed = 1; this.playing = false; this.anchor = null; this.handlers = {};
    this.span = laneSpan(this.lane, []);
    this.ready = this.init();
    this.stats = { decoded: 0, seeks: 0, loads: 0 };
  }

  async init() {
    this.db = await this.o.db;
    this.t0s = await gopTimes(this.db, this.o.sessionId, this.lane.laneId);
    this.span = laneSpan(this.lane, this.t0s);
    return this;
  }

  // Re-reads the GOP index (a lane that is still being recorded keeps growing).
  async refresh() { this.t0s = await gopTimes(this.db, this.o.sessionId, this.lane.laneId); }

  get start() { return this.o.start != null ? this.o.start : this.span.start; }

  on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); }

  async gopAt(i) {
    const t0 = this.t0s[i];
    if (this.cache.has(t0)) { const g = this.cache.get(t0); this.cache.delete(t0); this.cache.set(t0, g); return g; }
    const g = await getGop(this.db, this.o.sessionId, this.lane.laneId, t0);
    this.stats.loads++;
    if (!g) return null;
    this.cache.set(t0, g);
    while (this.cache.size > CACHE_GOPS) this.cache.delete(this.cache.keys().next().value);
    return g;
  }

  configFor(g) {
    const d = g.decoderConfig || {};
    const cfg = { codec: d.codec || g.codec, codedWidth: d.codedWidth || g.w, codedHeight: d.codedHeight || g.h, optimizeForLatency: true };
    if (d.description) cfg.description = d.description;
    return cfg;
  }

  ensureDecoder(g) {
    const cfg = this.configFor(g);
    const key = cfg.codec + ':' + cfg.codedWidth + 'x' + cfg.codedHeight;
    if (this.dec && this.dec.state === 'configured' && this.decKey === key) return false;
    if (!this.dec || this.dec.state === 'closed') this.dec = new VideoDecoder({ output: (f) => this.onOutput(f), error: (e) => { this.decErr = e; this.decKey = null; } });
    this.dec.configure(cfg);
    this.decKey = key;
    if (this.canvas.width !== g.w || this.canvas.height !== g.h) {
      this.canvas.width = g.w;
      this.canvas.height = g.h;
      this.blank(null);
      this.pixels = this.sparePixels = null;
      this.emit('resize', { width: g.w, height: g.h });
    }
    return true;
  }

  onOutput(f) {
    if (this.destroyed) { f.close(); return; }
    const p = this.pendingOut;
    if (p && Math.abs(f.timestamp / 1000 - p.ts) < 0.5) { p.resolve(f); this.pendingOut = null; return; }
    f.close();
  }

  // Shows the frame that was on screen at wall time T. Calls coalesce: only the latest T is decoded.
  show(T) {
    if (this.want != null && T < this.want) this.rewindSeq++;
    this.want = T;
    if (this.drawnT != null && activeBoxes(this.o.boxes?.(), this.lane.laneId, T).some(b => !this.paintedBoxes?.has(b.id))) this.redraw();
    if (!this.busy) this.pump();
    return this.ready;
  }

  readyFor(T) {
    if (!this.t0s) return false;
    const g = gopIndexAt(this.t0s, T);
    if (g < 0) return this.drawnFor !== null && this.drawnT === null;
    return this.drawnFor != null && this.want === this.drawnFor && !this.busy && Math.abs(this.drawnFor - T) < 1;
  }

  // The last show() has been answered (a frame, or blank outside the lane); the export waits on this per frame.
  settled() { return !this.busy && this.want != null && this.drawnFor === this.want; }

  // Abandons a draw that has not answered (a stalled read or decoder) and asks for the wanted time again. The
  // abandoned run never touches the canvas or the decoder when it wakes up.
  retry() {
    if (this.destroyed || this.want == null) return false;
    this.gen++;
    this.busy = false;
    this.pendingOut = null; this.cur = null; this.needKey = true;
    if (!this.t0s) this.ready = this.init();
    this.pump();
    return true;
  }

  async pump() {
    const gen = this.gen;
    this.busy = true;
    try {
      await this.ready;
      while (this.want != null && gen === this.gen) {
        const T = this.want;
        await this.decodeTo(T, gen);
        if (gen !== this.gen) return;
        if (this.want === T) break;
      }
    } catch (e) {
      if (gen !== this.gen) return;
      this.lastError = String(e && e.message || e);
      this.errors = (this.errors || 0) + 1;
      // frames that can no longer be read from disk: the page has the recording checked (safe/store.js)
      if (e && e.name === 'NotReadableError' && this.o.onUnreadable) { try { this.o.onUnreadable(e); } catch (x) { /* */ } }
      this.cur = null; this.decKey = null;
      // answered with the neutral slate, never with an older picture: a damaged GOP never holds an export frame
      // and never shows pixels that were masked for another time
      if (this.want != null) this.blank(this.want);
    } finally {
      if (gen === this.gen) this.busy = false;
    }
  }

  async decodeTo(T, gen = this.gen) {
    if (this.lane.gaps?.some(g => T >= g.from && T < (g.to ?? Infinity))) return this.blank(T);
    if (this.lane.trimmed && (T < this.span.start || T > this.span.end)) return this.blank(T);
    const rewindSeq = this.rewindSeq;
    const stale = () => gen !== this.gen || this.destroyed;
    if (!this.t0s.length || (this.lane.state === 'live' && T > this.t0s[this.t0s.length - 1])) { await this.refresh(); if (stale()) return; }
    const tsOf = (i) => { const g = this.cache.get(this.t0s[i]); return g ? g.ts : null; };
    let plan = decodePlan(this.t0s, tsOf, T, this.cur);
    if (plan.load != null) { const g = await this.gopAt(plan.load); if (stale()) return; if (!g) return this.blank(T); plan = decodePlan(this.t0s, tsOf, T, this.cur); }
    if (plan.none) return this.blank(T);
    if (plan.hold) {
      if (tsOf(plan.gop)[plan.frame] === this.drawnT) { this.redraw(T); return; }
      plan = decodePlan(this.t0s, tsOf, T, null);
    }
    const g = await this.gopAt(plan.gop);
    if (stale()) return;
    if (!g) return this.blank(T);
    let reset = plan.reset || this.decErr || !this.dec || this.dec.state !== 'configured' || this.needKey;
    let from = reset ? 0 : plan.from;
    if (reset) { this.stats.seeks++; this.decErr = null; this.needKey = false; if (this.dec && this.dec.state !== 'closed') this.dec.reset(); this.decKey = null; }
    this.ensureDecoder(g);
    const offs = new Uint32Array(g.n + 1);
    for (let i = 0; i < g.n; i++) offs[i + 1] = offs[i] + g.sizes[i];
    const target = g.ts[plan.to];
    const got = new Promise((resolve) => { this.pendingOut = { ts: target, resolve }; });
    for (let i = from; i <= plan.to; i++) {
      const data = new Uint8Array(g.data.buffer, g.data.byteOffset + offs[i], g.sizes[i]);
      this.dec.decode(new EncodedVideoChunk({ type: g.keys[i] ? 'key' : 'delta', timestamp: Math.round(g.ts[i] * 1000), data }));
      this.stats.decoded++;
    }
    let f = await Promise.race([got, new Promise((r) => setTimeout(() => r(null), OUTPUT_WAIT_MS))]);
    if (!f) {
      if (stale()) return;
      // the decoder held the frame back: flush (after which it wants a key frame again)
      try { await this.dec.flush(); } catch (e) { /* */ }
      if (stale()) { got.then((late) => { if (late) late.close(); }); return; }
      this.needKey = true;
      f = await Promise.race([got, new Promise((r) => setTimeout(() => r(null), 50))]);
    }
    if (stale()) { got.then((late) => { if (late) late.close(); }); return; }
    this.pendingOut = null;
    // a frame that arrives after the wait gave up is closed, never left to the garbage collector
    got.then((late) => { if (late && late !== f) late.close(); });
    if (!f) return this.blank(T); // no picture for T: the slate, not the previous frame
    if (this.destroyed) { f.close(); return; }
    const w = this.canvas.width, h = this.canvas.height;
    let pixels = this.sparePixels, copied = false;
    this.sparePixels = null;
    if (f.visibleRect?.width === w && f.visibleRect?.height === h && f.displayWidth === w && f.displayHeight === h) {
      try {
        if (!pixels || pixels.width !== w || pixels.height !== h) pixels = new ImageData(w, h);
        await f.copyTo(pixels.data, { format: 'RGBA', colorSpace: 'srgb', layout: [{ offset: 0, stride: 4 * w }] });
        copied = true;
      } catch {}
    }
    if (stale()) { f.close(); return; }
    this.cur = { gop: plan.gop, frame: plan.to };
    if (this.want !== T && (rewindSeq !== this.rewindSeq || (this.lane.trimmed && this.want > this.span.end))) {
      f.close();
      this.sparePixels = pixels;
      return;
    }
    this.drawnT = target;
    if (this.blackEvidence.last == null || target < this.blackEvidence.last || target - this.blackEvidence.last >= 400) {
      this.blackScene = observeBlackFrame(this.blackEvidence, target, copied && isBlackFrame(pixels.data));
    }
    if (this.frame) this.frame.close();
    this.frame = copied ? null : f;
    this.sparePixels = copied ? this.pixels : pixels;
    this.pixels = copied ? pixels : null;
    if (copied) f.close();
    this.redraw(T);
  }

  blank(T) {
    if (this.frame) { this.frame.close(); this.frame = null; }
    this.cur = null; this.drawnT = null; this.paintedBoxes = null;
    this.boxesDrawn = 0;
    this.blackScene = observeBlackFrame(this.blackEvidence, null, false);
    this.ctx.fillStyle = '#1F1D1A';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.drawnFor = T;
    this.emit('draw', T);
  }

  // Draws the kept frame with the blur boxes that apply at T (also after the boxes change).
  redraw(T = this.drawnFor) {
    if (this.drawnT == null || (!this.pixels && !this.frame)) return;
    const w = this.canvas.width, h = this.canvas.height;
    // a box applies when it is active at the time shown or at the time this frame was captured (a frame captured
    // inside a box's range stays masked while it is on screen after the range ends)
    const all = this.o.boxes ? this.o.boxes() : [];
    const byId = new Map();
    for (const at of [T, this.drawnT, this.want]) if (at != null) for (const b of activeBoxes(all, this.lane.laneId, at)) byId.set(b.id, b);
    const boxes = [...byId.values()];
    if (this.pixels) this.ctx.putImageData(this.pixels, 0, 0);
    else this.ctx.drawImage(this.frame, 0, 0, w, h);
    if (boxes.length) drawBoxes(this.ctx, boxes, w, h);
    this.paintedBoxes = byId;
    this.boxesDrawn = boxes.length;
    if (T != null) this.drawnFor = T;
    this.emit('draw', T);
  }

  // RGBA of one pixel of what is on the canvas (tests and the SOP).
  readPixel(x, y) {
    return this.ctx.getImageData(x, y, 1, 1).data;
  }

  emit(ev, d) { for (const fn of this.handlers[ev] || []) { try { fn(d); } catch (e) { /* */ } } }

  // ---------- replayer-like interface (offsets in ms from the lane start) ----------
  setConfig(c) { if (c && c.speed) { const off = this.getCurrentTime(); this.speed = c.speed; if (this.playing) this.anchor = { off, at: performance.now() }; } }
  getCurrentTime() { if (!this.anchor) return this.pausedOff || 0; return this.anchor.off + (this.playing ? (performance.now() - this.anchor.at) * this.speed : 0); }
  play(off = this.getCurrentTime()) {
    this.playing = true;
    this.anchor = { off, at: performance.now() };
    if (!this.raf) { const tick = () => { if (!this.playing) { this.raf = null; return; } this.show(this.start + this.getCurrentTime()); this.raf = requestAnimationFrame(tick); }; this.raf = requestAnimationFrame(tick); }
    this.show(this.start + off);
  }
  pause(off) {
    if (off == null) off = this.getCurrentTime();
    this.playing = false;
    this.pausedOff = off; this.anchor = null;
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null; }
    this.show(this.start + off);
  }

  // Frees the decoder and cached video (a poster keeps its last picture on the canvas).
  release() {
    if (this.dec && this.dec.state !== 'closed') { try { this.dec.close(); } catch (e) { /* */ } }
    this.dec = null; this.decKey = null; this.cur = null;
    this.cache.clear();
    this.pixels = null;
    this.sparePixels = null;
  }

  destroy() {
    this.destroyed = true;
    this.want = null;
    this.playing = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.release();
    if (this.frame) { this.frame.close(); this.frame = null; }
    this.canvas.width = 1; this.canvas.height = 1;
    this.canvas.remove();
  }
}
