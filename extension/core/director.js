// Director: which tab is on screen, how the strip is ordered, and where the camera looks.
// Pure functions; times are session milliseconds unless noted.
import { upperBound, ACT_STEP } from './session.js';
import { screenFocusAt } from './screen-steps.js';

export const CAMERA = {
  zoom: 1.6,            // 16:9 action zoom
  zoomVertical: 2.0,    // 9:16 exports frame tighter
  maxZoom: 1.8,         // 16:9 ceiling (design direction)
  leadMs: 150,          // arrive this long before the action (wall ms)
  transitionMs: 800,    // camera move duration (wall ms)
  holdMs: 1500,         // stay on the last action before considering a zoom-out (wall ms)
  idleMs: 3500,         // gap between actions that triggers a zoom-out (wall ms)
  safe: 0.6,            // inner fraction of the view that does not trigger a re-centre
  pad: 32,              // page px kept around a framed container
  maxZoomVertical: 4,   // 9:16 ceiling when fitting a container's width
  coverVertical: 0.86,  // 9:16 resting view: this fraction of a cover crop (matches coverTransform)
  minFit: 1.15,         // 16:9: frame a container only when that zooms in at least this much
  minFitVertical: 0.6,  // 9:16: ... and when its width needs no more than this fraction of the resting zoom
};

// Cut decisions with a minimum shot length that scales with playback speed so 8x stays calm.
export function createDirector() {
  return { shown: null, lastCut: -Infinity };
}

// Minimum scene length: about 3 s of what the viewer sees, so session time scales with playback speed.
export function minShotMs(speed) { return Math.min(12000, 3000 * Math.max(1, speed)); }
// A scene whose tab has gone quiet may end sooner when another tab takes a step, so fast playback still
// visits every tab that does real work.
export function quietShotMs(speed) { return Math.min(6000, 3000 * Math.max(1, speed / 2)); }

// Activity score of each tab around T, from steps only (clicks, typing, keys, navigations): background page
// changes, scrolling, hovering, snapshots and focus changes never win the stage. A short look-ahead lets the
// cut land just before the action.
export function activityScores(model, T, speed = 1) {
  const k = Math.max(1, speed / 4);
  const t0 = T - 2500 * k, t1 = T + 500 * k;
  const act = model.act;
  const scores = new Map();
  for (let i = upperBound(act, t0); i < act.length && act[i].ts <= t1; i++) {
    const a = act[i];
    if (a.w < ACT_STEP) continue;
    scores.set(a.tabId, (scores.get(a.tabId) || 0) + a.w);
  }
  // A screen lane leads while he is away from the browser and for a while after a marker: his choice, not pixels.
  const f = model.screenSteps && model.screenSteps.length ? screenFocusAt(model.screenSteps, T) : null;
  if (f) scores.set(f.laneId, (scores.get(f.laneId) || 0) + ACT_STEP * 2);
  return scores;
}

// Director: the acting tab wins, not the focused one. A cut needs the scene to have run its minimum length
// and the new tab to clearly out-act the current one (hysteresis), so alternating noise does not flicker.
export function decideTab(dir, model, T, { speed = 1, pinned = null } = {}) {
  if (!model.tabs.length) return null;
  if (pinned != null) {
    dir.shown = null;
    dir.lastCut = -Infinity;
    return pinned;
  }
  const scores = activityScores(model, T, speed);
  let cand = null, best = 0;
  for (const [id, v] of scores) if (v > best || (v === best && id === dir.shown)) { best = v; cand = id; }
  if (dir.shown == null) {
    if (cand == null) {
      // nothing acting yet: the tab of the next action, else the first tab
      const next = model.act.slice(upperBound(model.act, T)).find((a) => a.w >= ACT_STEP);
      cand = next ? next.tabId : model.tabs[0].tabId;
    }
    dir.shown = cand; dir.lastCut = T;
    return cand;
  }
  if (T < dir.lastCut) dir.lastCut = -Infinity; // seeked backwards
  if (cand == null || cand === dir.shown) return dir.shown;
  const cur = scores.get(dir.shown) || 0;
  const held = T - dir.lastCut;
  if (held < quietShotMs(speed)) return dir.shown;
  if (held < minShotMs(speed) && cur > 0) return dir.shown;
  if (best < cur * 1.5 + 0.5) return dir.shown;
  dir.shown = cand; dir.lastCut = T;
  return cand;
}

export function lastActivity(tab, T) {
  const a = tab.actTs;
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= T) lo = m + 1; else hi = m; }
  return lo > 0 ? a[lo - 1] : -Infinity;
}

// Strip order: active tabs first, grouped by site, groups and tabs by most recent activity; idle tabs last.
export function stripOrder(model, T, mainTabId) {
  const active = [], idle = [];
  for (const t of model.tabs) {
    if (t.tabId === mainTabId) continue;
    (t.idle ? idle : active).push({ tab: t, last: lastActivity(t, T) });
  }
  const groups = new Map();
  for (const x of active) {
    const key = x.tab.name;
    const g = groups.get(key) || { site: key, last: -Infinity, tabs: [] };
    g.tabs.push(x); g.last = Math.max(g.last, x.last); groups.set(key, g);
  }
  const ordered = [...groups.values()].sort((a, b) => (b.last - a.last) || a.site.localeCompare(b.site));
  for (const g of ordered) g.tabs.sort((a, b) => (b.last - a.last) || (a.tab.idx - b.tab.idx));
  return {
    groups: ordered.map((g) => ({ site: g.site, tabs: g.tabs.map((x) => x.tab) })),
    idle: idle.sort((a, b) => a.tab.idx - b.tab.idx).map((x) => x.tab),
  };
}

// ---------- camera ----------
const easeInOut = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);

export function clampCenter(cx, cy, zoom, w, h) {
  const hw = w / (2 * zoom), hh = h / (2 * zoom);
  return {
    cx: zoom <= 1 ? w / 2 : Math.min(w - hw, Math.max(hw, cx)),
    cy: zoom <= 1 ? h / 2 : Math.min(h - hh, Math.max(hh, cy)),
  };
}

// Page px visible at zoom z in a box of aspect A (= W/H). z is relative to fitting the whole page in the box.
export function viewSize(z, w, h, aspect) {
  const A = aspect || w / h;
  const s0 = Math.min(A / w, 1 / h);
  return { vw: A / (s0 * z), vh: 1 / (s0 * z) };
}

// 9:16 resting zoom: the centre crop coverTransform shows, expressed in fit-relative zoom.
export function restZoom(w, h, aspect, vertical) {
  if (!vertical) return 1;
  const A = aspect || 9 / 16;
  return Math.max(1, (Math.max(A / w, 1 / h) * CAMERA.coverVertical) / Math.min(A / w, 1 / h));
}

function clampAxis(c, v, size) { return v >= size ? size / 2 : Math.min(size - v / 2, Math.max(v / 2, c)); }
const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Where the camera looks for one action. With a region of interest (the target's container, page px) the
// whole container is framed with padding when it fits under the zoom ceiling; 9:16 fits its width. When it
// cannot fit, the view centres on the action but stays inside the container on each axis it overflows,
// so content wins over empty gutters. Without a region it centres on the point. Always clamped to the page.
export function frameAction(a, { aspect, vertical = false, zoom } = {}) {
  const w = a.w || 1280, h = a.h || 800;
  const A = aspect || (vertical ? 9 / 16 : 16 / 9);
  const rest = restZoom(w, h, A, vertical);
  const Z = zoom || (vertical ? rest * (CAMERA.zoomVertical / 1.6) : CAMERA.zoom);
  const zMax = vertical ? Math.max(CAMERA.maxZoomVertical, rest) : CAMERA.maxZoom;
  const r = roiInPage(a.roi, w, h);
  let z = Math.min(Z, zMax), fits = false;
  if (r) {
    const pad = CAMERA.pad;
    const rw = Math.min(w, r.w + 2 * pad), rh = Math.min(h, r.h + 2 * pad);
    const one = viewSize(1, w, h, A);
    const zW = one.vw / rw, zH = one.vh / rh;
    const zf = vertical ? zW : Math.min(zW, zH);
    // a container that only fits by showing (nearly) the whole page is not worth a shot of its own
    if (zf >= (vertical ? rest * CAMERA.minFitVertical : CAMERA.minFit)) { z = Math.min(zf, zMax); fits = true; }
  }
  const { vw, vh } = viewSize(z, w, h, A);
  let cx = a.x, cy = a.y;
  if (r) {
    const x0 = r.x - CAMERA.pad, x1 = r.x + r.w + CAMERA.pad, y0 = r.y - CAMERA.pad, y1 = r.y + r.h + CAMERA.pad;
    cx = x1 - x0 <= vw ? (x0 + x1) / 2 : clampTo(a.x, x0 + vw / 2, x1 - vw / 2);
    cy = y1 - y0 <= vh ? (y0 + y1) / 2 : clampTo(a.y, y0 + vh / 2, y1 - vh / 2);
  }
  return { z, cx: clampAxis(cx, vw, w), cy: clampAxis(cy, vh, h), fits };
}

function roiInPage(roi, w, h) {
  if (!roi || !(roi.w > 0) || !(roi.h > 0)) return null;
  const x = Math.max(0, roi.x), y = Math.max(0, roi.y);
  const x1 = Math.min(w, roi.x + roi.w), y1 = Math.min(h, roi.y + roi.h);
  if (x1 - x < 8 || y1 - y < 8) return null;
  return { x, y, w: x1 - x, h: y1 - y };
}

// Is (x,y) inside the inner safe area of the current view? Sides where the view touches the page edge
// extend the safe area to that edge, so actions near a page edge do not cause needless re-centring.
export function inSafeArea(x, y, view, w, h, aspect) {
  const sz = aspect ? viewSize(view.z, w, h, aspect) : { vw: w / view.z, vh: h / view.z };
  const hw = sz.vw / 2, hh = sz.vh / 2;
  const mx = hw * (1 - CAMERA.safe), my = hh * (1 - CAMERA.safe);
  let x0 = view.cx - hw + mx, x1 = view.cx + hw - mx, y0 = view.cy - hh + my, y1 = view.cy + hh - my;
  if (view.cx - hw <= 0.5) x0 = 0;
  if (view.cx + hw >= w - 0.5) x1 = w;
  if (view.cy - hh <= 0.5) y0 = 0;
  if (view.cy + hh >= h - 0.5) y1 = h;
  return x >= x0 && x <= x1 && y >= y0 && y <= y1;
}

function rectInView(r, view, w, h, aspect) {
  const { vw, vh } = viewSize(view.z, w, h, aspect);
  return r.x >= view.cx - vw / 2 - 1 && r.x + r.w <= view.cx + vw / 2 + 1 && r.y >= view.cy - vh / 2 - 1 && r.y + r.h <= view.cy + vh / 2 + 1;
}

// Build camera transitions for one tab. actions: [{ts, x, y, w, h, roi?}] in page viewport px.
// aspect is the on-screen box (W/H); speed scales wall durations into session time so 4x moves as calmly as 1x.
export function cameraPlan(actions, { speed = 1, vertical = false, zoom, aspect } = {}) {
  const A = aspect || (vertical ? 9 / 16 : null);
  const k = Math.max(0.25, speed);
  const dur = CAMERA.transitionMs * k, lead = CAMERA.leadMs * k, hold = CAMERA.holdMs * k, idle = CAMERA.idleMs * k;
  const plan = [];
  let cur = null;
  const evalAt = (t) => evalCamera(plan, t);
  const restOf = (w, h) => ({ z: restZoom(w, h, A, vertical), cx: w / 2, cy: h / 2 });
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    const w = a.w || 1280, h = a.h || 800;
    const arrive = a.ts - lead;
    const rest = restOf(w, h);
    const f = frameAction(a, { aspect: A || w / h, vertical, zoom });
    const r = roiInPage(a.roi, w, h);
    const same = cur && Math.abs(cur.z - f.z) < 1e-3 && Math.abs(cur.cx - f.cx) < 2 && Math.abs(cur.cy - f.cy) < 2;
    const inside = same || (cur && cur.z > rest.z && (r && f.fits ? rectInView(r, cur, w, h, A || w / h) : inSafeArea(a.x, a.y, cur, w, h, A || w / h)));
    if (!inside) {
      const t0 = Math.max(arrive - dur, plan.length ? plan[plan.length - 1].t0 : -Infinity);
      const from = evalAt(t0) || rest;
      const to = { z: f.z, cx: f.cx, cy: f.cy };
      plan.push({ t0, t1: Math.max(t0 + 1, arrive), from, to, w, h });
      cur = to;
    }
    const next = actions[i + 1];
    if (!next || next.ts - a.ts > idle) {
      const t0 = a.ts + hold;
      const from = evalAt(t0) || cur;
      plan.push({ t0, t1: t0 + dur, from, to: rest, w, h });
      cur = rest;
    }
  }
  return plan;
}

export function evalCamera(plan, T) {
  if (!plan.length) return null;
  let lo = 0, hi = plan.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (plan[m].t0 <= T) lo = m + 1; else hi = m; }
  const i = lo - 1;
  if (i < 0) return { ...plan[0].from };
  const p = plan[i];
  if (T >= p.t1) return { ...p.to };
  const u = easeInOut(Math.min(1, Math.max(0, (T - p.t0) / (p.t1 - p.t0))));
  return { z: p.from.z + (p.to.z - p.from.z) * u, cx: p.from.cx + (p.to.cx - p.from.cx) * u, cy: p.from.cy + (p.to.cy - p.from.cy) * u };
}

// Screen transform for a page of size (w,h) shown in a box (W,H) at camera c.
// Returns {s, tx, ty}: screen = (tx + px * s, ty + py * s).
export function viewTransform(W, H, w, h, c) {
  const s0 = Math.min(W / w, H / h);
  const z = c ? c.z : 1;
  const s = s0 * z;
  const cx = c ? c.cx : w / 2, cy = c ? c.cy : h / 2;
  let tx = W / 2 - cx * s, ty = H / 2 - cy * s;
  if (w * s <= W) tx = (W - w * s) / 2; else tx = Math.min(0, Math.max(W - w * s, tx));
  if (h * s <= H) ty = (H - h * s) / 2; else ty = Math.min(0, Math.max(H - h * s, ty));
  return { s, tx, ty };
}
