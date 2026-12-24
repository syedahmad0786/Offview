// The walkthrough's one rule for waiting time (first written for Studio's export), shared
// by Studio's scene plan (core/export-scenes.js) and the director (core/story.js). Pure.
//   A wait where a page in the video changes (a page loading, a list filling) is kept and plays fast-forward: about
//   8x, at least 2 s and at most 6 s of video.
//   A wait where nothing changes shows nothing and is left out.
//   A wait longer than two minutes keeps its last two minutes at 20x, the time that leads into the next action.
//   All waits together play in at most 1:30 of video: past it every wait plays in proportionally less, and a wait
//   left with under 1 s is left out.
export const WAITS_RULE = Object.freeze({ rate: 8, minMs: 2000, maxMs: 6000, maxRate: 20, changeMs: 1000, budgetMs: 90000, minFastMs: 1000 });
const R = WAITS_RULE;

// waits: [{ from, to }] in recording ms. changed(from, to): whether a page in the video changes inside (from, to).
// -> one entry per wait, in order: null (left out) or { from, to, rate? } (the part that plays; rate is recording ms
// per ms of video at the chosen speed, absent when it plays as it is).
export function playWaits(waits, changed, budgetMs = R.budgetMs) {
  const shown = waits.map((w) => {
    const ms = w.to - w.from;
    return ms > 0 && changed(w.from, w.to) ? Math.min(ms, Math.max(R.minMs, Math.min(R.maxMs, ms / R.rate))) : 0;
  });
  const total = shown.reduce((sum, s) => sum + s, 0);
  const fit = total > budgetMs ? budgetMs / total : 1;
  return waits.map((w, i) => {
    if (!shown[i]) return null;
    const ms = w.to - w.from, play = Math.min(ms, shown[i] * fit);
    if (fit < 1 && play < R.minFastMs) return null;
    if (ms / play > R.maxRate) return { from: w.to - play * R.maxRate, to: w.to, rate: R.maxRate };
    return play < ms ? { from: w.from, to: w.to, rate: ms / play } : { from: w.from, to: w.to };
  });
}

// changed() over sorted change times: one inside (from, to), ends excluded.
export function changeIn(times) {
  return (from, to) => {
    let lo = 0, hi = times.length;
    while (lo < hi) { const k = (lo + hi) >> 1; if (times[k] <= from) lo = k + 1; else hi = k; }
    return lo < times.length && times[lo] < to;
  };
}

// The parts of one wait in which pages change. spans: [{ lane, from, to }], what each change needs on its own lane.
// Changes no more than join ms apart are one part whichever tabs they come from: tabs that change at the same time
// neither cut each other into slivers nor take turns on screen. A part is shown on one lane: the one that changes for
// most of it, the wait's own lane first when equal. fits(lane, from, to): whether a lane may be shown for that time; a
// part never grows past what one of its lanes may show. -> [{ lane, from, to, changed: [lanes] }] in time order.
export function changeParts(spans, { lane, join, minMs = 0, fits = () => true }) {
  const first = (a, b) => Number(b === lane) - Number(a === lane) || a - b;
  const shownOn = (list, from, to) => {
    const ms = new Map(), end = new Map();
    for (const s of list) {
      ms.set(s.lane, (ms.get(s.lane) || 0) + Math.max(0, s.to - Math.max(s.from, end.get(s.lane) ?? -Infinity)));
      end.set(s.lane, Math.max(s.to, end.get(s.lane) ?? -Infinity));
    }
    return [...ms.keys()].sort((a, b) => ms.get(b) - ms.get(a) || first(a, b)).find((l) => fits(l, from, to));
  };
  const parts = [];
  for (const span of [...spans].sort((a, b) => a.from - b.from || first(a.lane, b.lane))) {
    const last = parts.at(-1);
    if (last && span.from - last.to <= join) {
      const list = [...last.list, span], to = Math.max(last.to, span.to), on = shownOn(list, last.from, to);
      if (on != null) { Object.assign(last, { list, to, lane: on }); continue; }
    }
    const from = last ? Math.max(span.from, last.to) : span.from;
    if (span.to > from) parts.push({ lane: span.lane, from, to: span.to, list: [span] });
  }
  return parts.filter((p) => p.to - p.from >= minMs).map(({ list, ...p }) => ({ ...p, changed: [...new Set(list.map((s) => s.lane))].sort((a, b) => a - b) }));
}

// The stretches of a clip in which its page had not failed to load. A sliver is not shown.
const FAILED_PART_MS = 500;
export function withoutFailed(clip, failed = []) {
  let parts = [clip];
  for (const x of failed) parts = parts.flatMap((p) => (x.to <= p.from || x.from >= p.to ? [p] : [{ ...p, to: x.from }, { ...p, from: x.to }].filter((q) => q.to - q.from >= FAILED_PART_MS)));
  return parts;
}
