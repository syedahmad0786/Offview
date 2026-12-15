// The walkthrough's one rule for waiting time (regression; first written for Studio's export in Offview#40), shared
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
