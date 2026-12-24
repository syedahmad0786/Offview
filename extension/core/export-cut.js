// Video cuts: how much of the recording a video keeps. Pure (its one import is pure too), so the worker, Studio and
// Node share it.
//   walkthrough  waits tightened (the smart cut): every action, with the time between actions shortened
//   full         the recording's first captured moment to its end with nothing skipped: every recorded moment, in
//                real time at the default speed 1x
// A cut never changes silently: the export dialog shows each cut's length before export, and an agent's result says
// how long the recording is, how long the video is and how much time the cut left out, and why.
import { fmtTime } from './format.js';

export const CUTS = Object.freeze(['walkthrough', 'full']);
export const DEFAULT_CUT = 'walkthrough';
export const isCut = (v) => CUTS.includes(v);
export const cutOf = (v) => (isCut(v) ? v : DEFAULT_CUT);

// The job fields a cut decides: whether waits are skipped. Speed stays the person's choice (1x unless chosen).
export function withCut(job, cut = job.cut) {
  const c = cutOf(cut);
  return { ...job, cut: c, skip: c !== 'full' };
}

// A saved Studio preference from before cuts existed: "Skip idle" off asked for every moment.
export const cutFromPrefs = (p) => (isCut(p?.cut) ? p.cut : p?.skip === false ? 'full' : DEFAULT_CUT);

// The whole recording as a cut asks for it. Walkthrough starts just before the first action (from), full at the
// first captured moment.
export function cutRange(model, cut, walkthroughFrom) {
  return cutOf(cut) === 'full' ? { from: model.start, to: model.end } : { from: walkthroughFrom, to: model.end };
}

const whole = (n) => Math.max(0, Math.round(Number(n) || 0));

// What a scene plan keeps of its range, in whole ms: sourceMs is the recorded time in the range (without the moment a
// last picture is held after recordedTo), videoMs the output, leftOutMs the recording time not shown (time skipped,
// pages that failed to load), shortenedMs the waits played faster and shortenedToMs the video they take, cardsMs the
// video of title and note cards (time the recording does not have).
export function cutSummary(plan, range, { cut, fps, speed = 1, recordedTo = Infinity }) {
  const cardFrames = (plan.scenes || []).reduce((sum, sc) => sum + (sc.cardFrames || 0), 0);
  const sourceMs = whole(Math.min(range.to, recordedTo) - range.from);
  const skippedMs = Math.min(sourceMs, Math.max(0, whole(plan.skippedMs) - whole(plan.failedMs)));
  const failedMs = Math.min(sourceMs - skippedMs, whole(plan.failedMs));
  return { cut: cutOf(cut), sourceMs, videoMs: whole(plan.frames * 1000 / fps), leftOutMs: skippedMs + failedMs, skippedMs, failedMs,
    shortenedMs: Math.min(sourceMs, whole(plan.fastMs)), shortenedToMs: whole((plan.fastFrames || 0) * 1000 / fps), cardsMs: whole(cardFrames * 1000 / fps), speed,
    // story: the plan is Offview's walkthrough (core/walkthrough-plan.js), the cut stop --export walkthrough gives
    ...(plan.story ? { story: true } : {}) };
}

// The sentence an agent reads next to the numbers, in the same m:ss (whole seconds, rounded down) as Studio's length
// line, so one export reads the same in both.
export function cutNote(s, fmt = fmtTime) {
  const parts = [];
  if (s.skippedMs > 0 && s.skippedMs < 1000 && s.story) parts.push('Less than a second was left out by the walkthrough');
  else if (s.skippedMs > 0) {
    parts.push(s.story
      ? `${fmt(s.skippedMs)} was left out by the walkthrough (waiting where no page changed, all but the last two minutes of a longer wait, all but a short look at tabs that were only read, and tabs that showed nothing new)`
      : `${fmt(s.skippedMs)} of waiting was left out by the walkthrough cut (time where no page changed, all but the last two minutes of a longer wait, and waits past the walkthrough's 1:30 of fast-forward)`);
  }
  const short = s.shortenedMs > 0 ? ` ${fmt(s.shortenedMs)} of waiting while pages changed plays faster, in ${fmt(s.shortenedToMs)}.` : '';
  if (s.failedMs > 0) parts.push(`${fmt(s.failedMs)} of pages that failed to load was left out`);
  const left = parts.length ? parts.join('; ') + '.' : 'Nothing was left out.';
  const pace = s.speed > 1 ? ` Played at ${s.speed}x.` : '';
  const cards = s.cardsMs >= 1000 ? ` The video adds ${fmt(s.cardsMs)} of title and note cards.` : '';
  const ask = s.cut === 'walkthrough' && (s.skippedMs > 0 || s.shortenedMs > 0) ? ' Export again with cut "full" for every recorded moment in real time.' : '';
  return `${s.cut === 'full' ? 'Full recording' : 'Walkthrough'}: ${fmt(s.videoMs)} of video from ${fmt(s.sourceMs)} of recording.${short} ${left}${pace}${cards}${ask}`;
}

// A cut summary from another context (Studio to the worker), checked field by field; null when it does not hold.
export function checkCutSummary(v) {
  if (!v || typeof v !== 'object' || !isCut(v.cut)) return null;
  const n = (k) => Number.isSafeInteger(v[k]) && v[k] >= 0;
  if (!['sourceMs', 'videoMs', 'leftOutMs', 'skippedMs', 'failedMs', 'shortenedMs', 'shortenedToMs', 'cardsMs'].every(n) || ![1, 2, 4].includes(v.speed)) return null;
  if (v.leftOutMs > v.sourceMs || v.skippedMs + v.failedMs !== v.leftOutMs || v.shortenedMs > v.sourceMs || v.shortenedToMs > v.videoMs || v.cardsMs > v.videoMs) return null;
  return { cut: v.cut, sourceMs: v.sourceMs, videoMs: v.videoMs, leftOutMs: v.leftOutMs, skippedMs: v.skippedMs, failedMs: v.failedMs,
    shortenedMs: v.shortenedMs, shortenedToMs: v.shortenedToMs, cardsMs: v.cardsMs, speed: v.speed, ...(v.story === true ? { story: true } : {}) };
}

// An agent's video choices as they cross a message boundary: only a known cut and a boolean zoom survive.
export function videoChoices(v) {
  const out = {};
  if (v?.presentation === 'plain' || v?.presentation === 'guided') out.presentation = v.presentation;
  if (isCut(v?.cut)) out.cut = v.cut;
  if (typeof v?.zoom === 'boolean') out.zoom = v.zoom;
  return out;
}

export function plainConflict(args) {
  return args.presentation === 'plain' && (args.cut === 'walkthrough' || args.zoom === true || args.direction != null ||
    args.editHandle != null || args.render === false || args.label != null);
}
