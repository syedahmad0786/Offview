import { sopSteps } from './sop.js';
import { stepText, upperBound } from './session.js';
import { exportPrivacyIssue } from './export-privacy.js';

const page = new Set(['nav', 'spa', 'visit']);
const actions = new Set([...page, 'click', 'type', 'select', 'toggle', 'key', 'scroll', 'marker']);

export function guideCues(model, plan, range, detect, opts) {
  const issue = exportPrivacyIssue(model.session, opts);
  if (issue) throw new Error(issue.message);
  if (!detect?.placeholderText) throw new Error('Text protection is unavailable.');
  const picked = (model.session?.blurNodes || []).map(b => b.text).filter(Boolean);
  const protection = { ...opts, terms: [...(opts.terms || []), ...picked], typedStrict: true };
  const lanes = new Map();
  const all = [];
  for (const { s } of sopSteps(model, range)) {
    if (s.notCaptured || !actions.has(s.kind)) continue;
    if (!lanes.has(s.tabId)) lanes.set(s.tabId, { steps: [], pages: [] });
    const lane = lanes.get(s.tabId);
    lane.steps.push(s);
    if (page.has(s.kind)) lane.pages.push(s);
    all.push(s);
  }
  const cues = [], seen = new Set();
  for (const scene of plan.scenes) {
    const lane = lanes.get(scene.tabId);
    const steps = scene.tabId == null ? all : lane?.steps;
    if (!steps?.length) continue;
    let start = scene.outputFrame + scene.cardFrames;
    for (const span of scene.spans) {
      const step = plan.dt * (span.rate || 1);
      const add = s => {
        if (!s || seen.has(s)) return;
        seen.add(s);
        const text = detect.placeholderText(stepText(s), protection).replace(/\s+/g, ' ').trim();
        if (!text) return;
        const local = Math.max(0, Math.min(span.frames - 1, Math.ceil((s.ts - span.from + (span.leadMs || 0)) / step - 1e-6)));
        cues.push({ scene, span, local, frame: start + local, limit: start + span.frames, sourceMs: s.ts - model.start,
          text: text.length <= 240 ? text : text.slice(0, 239).replace(/\s*\S+$/, '').trimEnd() || text.slice(0, 239) });
      };
      if (lane) add(lane.pages[upperBound(lane.pages, span.from) - 1]);
      for (let i = upperBound(steps, span.from - 1); i < steps.length && steps[i].ts < span.to; i++) add(steps[i]);
      start += span.frames;
    }
  }
  if (!cues.length) throw new Error('This cut has no page steps to narrate. Choose another range or turn off narration.');
  return cues;
}

export async function timeNarration(plan, cues, fps, speak) {
  const timing = [];
  let added = 0;
  for (const [i, cue] of cues.entries()) {
    const { scene, span, local, frame, limit, sourceMs } = cue;
    const start = frame + added;
    const length = Math.min(limit, cues[i + 1]?.frame ?? Infinity) - frame;
    const durationMs = await speak(cue.text, start, i);
    const extra = Math.max(0, Math.ceil(durationMs * fps / 1000) - length);
    if (extra) {
      const holds = span.holds ||= [];
      const prev = holds.at(-1)?.added || 0;
      holds.push({ at: local + prev, local, added: prev + extra });
      span.frames += extra;
      scene.frames += extra;
      added += extra;
    }
    timing.push({ sourceMs, frame: start, until: start + length + extra });
  }
  plan.frames = 0;
  for (const scene of plan.scenes) {
    scene.outputFrame = plan.frames;
    plan.frames += scene.frames;
  }
  return { timing, added };
}

export function pictureFrame(span, frame) {
  if (!span.holds) return frame;
  const hold = span.holds[upperBound(span.holds, frame, 'at') - 1];
  return hold ? Math.max(hold.local, frame - hold.added) : frame;
}
