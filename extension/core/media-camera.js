// The automatic camera of agent renders (docs/DIRECTOR.md): the camera of Studio's export (core/director.js:
// the same zoom, lead, hold and idle times), planned for one clip from the clicks recorded in its lane. Pure.
// The camera only chooses which part of the already protected picture fills the page area; it draws nothing new.
import { CAMERA, cameraPlan, evalCamera } from './director.js';
import { sizeAt, roiFor, grownRoiAfter } from './session.js';

// tab: a lane of buildReplayStage (clicks, sizes and the recorded regions of interest). from, to: epoch ms.
// -> [{ ts, x, y, w, h, roi }] in time order, as cameraPlan reads them (page viewport px)
export function clipActions(tab, from, to) {
  const acts = [];
  for (const c of tab?.clicks || []) {
    if (!(c.ts >= from && c.ts < to) || !Number.isFinite(c.x) || !Number.isFinite(c.y) || c.frames) continue;
    const s = sizeAt(tab, c.ts);
    const roi = roiFor(tab, c.ts, c.x, c.y, 1000);
    acts.push({ ts: c.ts, x: c.x, y: c.y, w: s.w, h: s.h, roi });
    const g = grownRoiAfter(tab, c.ts, roi);
    if (g && g.ts < to) acts.push({ ts: g.ts, x: c.x, y: c.y, w: s.w, h: s.h, roi: { x: g.x, y: g.y, w: g.w, h: g.h } });
  }
  return acts.sort((a, b) => a.ts - b.ts);
}

// One plan per clip: it starts at rest (the whole page) and is not carried into the next clip.
// speed: the clip's playback speed, so a fast clip moves as calmly as a normal one.
// from: where the clip starts (epoch ms). A move toward a click right at the start begins there, so the first frame
// of the clip is the whole page and never a view caught halfway.
// -> { moves, at(t) -> { z, cx, cy } in page px, or null while the whole page is shown }
export function clipCamera(actions, { speed = 1, from = null, lastFrame = null } = {}) {
  if (lastFrame != null) {
    const returnMs = (CAMERA.holdMs + CAMERA.transitionMs) * Math.max(0.25, speed);
    actions = actions.filter(a => a.ts + returnMs <= lastFrame);
  }
  const plan = cameraPlan(actions, { speed });
  if (plan.length && from != null && plan[0].t0 < from) {
    // Moves planned to begin before the clip are retimed from its first frame, in order, each starting from where
    // the camera then is: several clicks right at the start still open on the whole page, with no jump.
    const least = 200 * Math.max(0.25, speed);
    plan[0].t0 = from;
    plan[0].t1 = Math.max(plan[0].t1, from + least);
    for (let i = 1; i < plan.length; i++) {
      const prev = plan[i - 1], p = plan[i];
      if (p.t0 >= prev.t1) break;
      p.t0 = Math.max(p.t0, prev.t0 + least / 2);
      p.from = evalCamera(plan.slice(0, i), p.t0);
      p.t1 = Math.max(p.t1, p.t0 + least);
    }
    if (lastFrame != null && plan.at(-1).t1 > lastFrame) plan.length = 0;
  }
  return {
    moves: plan.length,
    at(t) {
      const v = evalCamera(plan, t);
      return v && v.z > 1.001 ? v : null;
    },
  };
}
