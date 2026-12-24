// Ruler intervals for Studio's timeline: how far apart the time labels and the ticks between them sit, chosen by
// pixels per second so labels never collide and ticks subdivide them evenly at every zoom level.
// Ported to plain JS from OpenCut's ruler-utils.ts, without its per-frame branch (Studio's time is in ms, so the frame
// intervals are replaced by sub-second ones):
//   https://github.com/OpenCut-app/OpenCut/blob/cf5e79e919/apps/web/src/timeline/ruler-utils.ts
//   commit cf5e79e919, MIT, OpenCut contributors (full licence in ../THIRD_PARTY_NOTICES.md)

// sub-second intervals in ms, used before whole seconds when zoomed far in; labels start at 100 ms so there is always
// at least one tick between two labels
const LABEL_SUB_MS = [100, 200, 500];
const TICK_SUB_MS = [20, 50, 100, 200, 500];

// second intervals for when sub-second detail is too dense
// (extended past an hour for long agent runs)
const SECOND_MULTIPLIERS = [1, 2, 3, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];

// minimum pixel spacing between labels to keep them readable
export const MIN_LABEL_SPACING_PX = 120;
// minimum pixel spacing between ticks, much denser than labels
export const MIN_TICK_SPACING_PX = 18;

// { labelMs, tickMs } for a zoom level given as pixels per second. The tick interval always divides the label interval,
// so every label lands on a tick.
export function rulerConfig(pxPerSecond) {
  const pps = Number.isFinite(pxPerSecond) && pxPerSecond > 0 ? pxPerSecond : 1;
  const labelMs = findOptimalInterval(pps, MIN_LABEL_SPACING_PX, LABEL_SUB_MS);
  const rawTickMs = findOptimalInterval(pps, MIN_TICK_SPACING_PX, TICK_SUB_MS);
  return { labelMs, tickMs: ensureTickDividesLabel(rawTickMs, labelMs, pps) };
}

function ensureTickDividesLabel(tickMs, labelMs, pps) {
  if (labelMs % tickMs === 0) return tickMs;
  // the smallest tick interval that divides the label interval and still has adequate spacing
  for (const ms of [...TICK_SUB_MS, ...SECOND_MULTIPLIERS.map((s) => s * 1000)]) {
    if (labelMs % ms === 0 && (pps * ms) / 1000 >= MIN_TICK_SPACING_PX) return ms;
  }
  // fallback: the label interval itself (no intermediate ticks)
  return labelMs;
}

function findOptimalInterval(pps, minSpacingPx, subSecond) {
  // sub-second intervals first, then whole seconds
  for (const ms of subSecond) if ((pps * ms) / 1000 >= minSpacingPx) return ms;
  for (const s of SECOND_MULTIPLIERS) if (pps * s >= minSpacingPx) return s * 1000;
  return SECOND_MULTIPLIERS[SECOND_MULTIPLIERS.length - 1] * 1000;
}

// A label for a time from the recording's start: m:ss (h:mm:ss from an hour) on second boundaries, m:ss.t between
// them. Studio's other timecodes use the same shape (core/format.js).
export function rulerLabel(ms, labelMs) {
  const t = Math.max(0, Math.round(ms));
  const total = Math.floor(t / 1000);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const base = (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
  return labelMs < 1000 && t % 1000 ? base + '.' + Math.round((t % 1000) / 100) : base;
}

// The label and tick times (ms from the recording's start) inside a view [from, to], also in ms from the start.
// Ticks that fall on a label are left out (the label draws its own line).
export function rulerMarks(from, to, pxPerSecond) {
  const { labelMs, tickMs } = rulerConfig(pxPerSecond);
  const labels = [], ticks = [];
  const lo = Math.max(0, from);
  for (let n = Math.ceil(lo / labelMs); n * labelMs <= to; n++) labels.push(n * labelMs);
  for (let n = Math.ceil(lo / tickMs); n * tickMs <= to; n++) if ((n * tickMs) % labelMs) ticks.push(n * tickMs);
  return { labelMs, tickMs, labels, ticks };
}
