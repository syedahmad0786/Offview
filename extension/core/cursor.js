// Cursor track extraction, smooth interpolation and a critically damped spring.
import { EV, SRC, MI, frameScan, hasPlace } from './session.js';

export function buildTrack(events) {
  const pts = [], scan = frameScan();
  const put = (t, p) => { const frames = scan.of(p.id); pts.push({ t, x: p.x, y: p.y, ...(frames && { frames }) }); };
  for (const e of events) {
    scan.see(e);
    if (e.type !== EV.Incremental || !e.data) continue;
    const d = e.data;
    if ((d.source === SRC.MouseMove || d.source === SRC.TouchMove) && Array.isArray(d.positions)) {
      for (const p of d.positions) if (typeof p.x === 'number') put(e.timestamp + (p.timeOffset || 0), p);
    } else if (d.source === SRC.MouseInteraction && typeof d.x === 'number' && d.type !== MI.Focus && d.type !== MI.Blur && hasPlace(d)) {
      put(e.timestamp, d);
    }
  }
  pts.sort((a, b) => a.t - b.t);
  const out = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && p.t - last.t < 1) { out[out.length - 1] = { ...p, t: last.t }; continue; }
    out.push(p);
  }
  return out;
}

const GAP_MS = 1200;   // longer gaps: hold still, then move in MOVE_MS
const MOVE_MS = 450;

function catmull(p0, p1, p2, p3, u) {
  const u2 = u * u, u3 = u2 * u;
  return 0.5 * ((2 * p1) + (-p0 + p2) * u + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 + (-p0 + 3 * p1 - 3 * p2 + p3) * u3);
}
const smooth = (u) => u * u * (3 - 2 * u);

// Position at time T, or null before the first sample. place(point) -> where a recorded point is on the page, or null
// when that is not known: the pointer is then left out.
export function sampleTrack(track, T, place = (p) => p) {
  const n = track.length;
  if (!n || T < track[0].t) return null;
  const at = (p) => { const q = place(p); return q && { x: q.x, y: q.y }; };
  if (T >= track[n - 1].t) return at(track[n - 1]);
  let lo = 0, hi = n;
  while (lo < hi) { const m = (lo + hi) >> 1; if (track[m].t <= T) lo = m + 1; else hi = m; }
  const i = lo - 1;
  const a = at(track[i]), b = at(track[i + 1]);
  if (!a || !b) return a;
  const span = track[i + 1].t - track[i].t;
  if (span > GAP_MS) {
    const startMove = track[i + 1].t - MOVE_MS;
    if (T <= startMove) return { x: a.x, y: a.y };
    const u = smooth((T - startMove) / MOVE_MS);
    return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
  }
  const u = (T - track[i].t) / span;
  const p0 = at(track[Math.max(0, i - 1)]) || a, p3 = at(track[Math.min(n - 1, i + 2)]) || b;
  return { x: catmull(p0.x, a.x, b.x, p3.x, u), y: catmull(p0.y, a.y, b.y, p3.y, u) };
}

// Critically damped spring following a moving target, stepped in wall-clock milliseconds.
export class Spring {
  constructor(tauMs = 55) { this.omega = 1000 / tauMs; this.x = null; this.y = null; this.vx = 0; this.vy = 0; }
  snap(p) { this.x = p.x; this.y = p.y; this.vx = 0; this.vy = 0; }
  step(target, dtMs) {
    if (this.x == null) { this.snap(target); return this; }
    const dt = Math.min(0.1, Math.max(0, dtMs / 1000));
    const w = this.omega, e = Math.exp(-w * dt);
    const x0 = this.x - target.x, y0 = this.y - target.y;
    const nx = target.x + (x0 + (this.vx + w * x0) * dt) * e;
    const ny = target.y + (y0 + (this.vy + w * y0) * dt) * e;
    this.vx = (this.vx - w * (this.vx + w * x0) * dt) * e;
    this.vy = (this.vy - w * (this.vy + w * y0) * dt) * e;
    this.x = nx; this.y = ny;
    return this;
  }
}

// Click ripples and bubbles visible at T (session ms). durations are wall ms, scaled by speed.
export function rippleAt(clicks, T, speed = 1, durMs = 450) {
  const span = durMs * Math.max(1, speed);
  const out = [];
  for (let i = clicks.length - 1; i >= 0; i--) {
    const c = clicks[i];
    if (c.ts > T) continue;
    if (T - c.ts > span) break;
    out.push({ ...c, u: (T - c.ts) / span });
  }
  return out;
}

// Bubble timing: in 120 ms, hold 1.6 s / max(1, speed/2), out 160 ms; all wall ms.
export function bubbleTiming(speed = 1) {
  const k = Math.max(1, speed);
  const hold = 1600 / Math.max(1, speed / 2);
  return { inMs: 120 * k, holdMs: hold * k, outMs: 160 * k, total: (120 + hold + 160) * k };
}

export function bubbleAt(bubbles, T, speed = 1) {
  const tm = bubbleTiming(speed);
  let best = null;
  for (let i = bubbles.length - 1; i >= 0; i--) {
    const b = bubbles[i];
    if (b.ts > T) continue;
    if (T - b.ts > tm.total) break;
    best = b; break;
  }
  if (!best) return null;
  const dt = T - best.ts;
  let alpha = 1, phase = 'hold';
  if (dt < tm.inMs) { alpha = dt / tm.inMs; phase = 'in'; } else if (dt > tm.inMs + tm.holdMs) { alpha = 1 - (dt - tm.inMs - tm.holdMs) / tm.outMs; phase = 'out'; }
  return { ...best, alpha: Math.max(0, Math.min(1, alpha)), phase };
}
