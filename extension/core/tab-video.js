// Real pictures of a background tab (pure): what each stretch of the tab's video is. The pictures of one tab are one
// lane (core/screen-lane.js) whose row names the tab, and its parts say what may be shown when:
//   { from, to: ms | null while it goes on, kind: 'video' | 'still' | 'gap', reason?, fps? }
// Outside every part the tab has only its rebuilt page.
export const TAB_VIDEO = 'tab-video';

export const isTabVideo = (lane) => lane?.source === TAB_VIDEO;

const REASONS = {
  password: 'a password was readable', access: 'a private address or token was on screen', card: 'a card field held a value', excluded: 'this site is not recorded',
  strict: 'Strict privacy is on for this site', load: 'the machine was busy', busy: 'the page did not answer',
  'page-change': 'the page was changing', unconfirmed: 'the page could not be confirmed', hidden: 'the tab was not drawn',
  interrupted: 'the recording was interrupted', cancelled: 'the browser’s notice about Offview was closed',
  permission: 'this browser does not let Offview film tabs', off: 'filming was turned off', slow: 'the browser got slow', refused: 'the browser did not let Offview film this tab', encoder: 'the video could not be encoded', save: 'the video could not be saved',
};
// What people see changes between the real pictures and the rebuilt page as seldom as possible. While a page changes, or the
// machine is late, the last picture that was checked stays (reason: held). Not for a gap that hides something: there the
// rebuilt page shows, with that part covered. And pictures of a moment are left out between two stretches without any.
export const HOLD_MS = 3000;
const STAY_MS = 1500, HELD = 'held';
const PASSING = new Set(['page-change', 'unconfirmed', 'busy', 'hidden', 'load', 'interrupted', 'encoder', 'save']);
// Whether a gap for this reason hides nothing, so that the picture before it may stay.
export const passes = (reason) => PASSING.has(reason);
export function steadyVideo(video, { short = true } = {}) {
  const out = [];
  let holes = [];
  for (const p of video.parts) {
    if (p.kind === 'gap') { holes.push(p); continue; }
    const last = out.findLast((q) => q.kind !== 'gap');
    if (last && p.from > last.to && p.from - last.to < HOLD_MS && holes.every((h) => PASSING.has(h.reason))) out.push({ from: last.to, to: p.from, kind: 'still', reason: HELD });
    else out.push(...holes);
    holes = [];
    out.push(p);
  }
  out.push(...holes);
  const parts = [];
  for (let i = 0; i < out.length;) {
    let j = i;
    while (j < out.length && out[j].kind !== 'gap' && (j === i || out[j].from === out[j - 1].to)) j++;
    if (j === i) { parts.push(out[i++]); continue; }
    if (!short || out[j - 1].to - out[i].from >= STAY_MS) parts.push(...out.slice(i, j));
    i = j;
  }
  return parts.some((p) => p.kind !== 'gap') ? { ...video, parts, gaps: blanks(parts) } : video;
}

export const gapReason = (reason) => REASONS[reason] || REASONS.unconfirmed;

export function partLabel(part) {
  if (!part) return 'Rebuilt page';
  if (part.kind === 'gap') return 'Video gap: ' + gapReason(part.reason);
  if (part.reason === HELD) return 'Tab video';
  const kind = part.kind === 'still' ? 'Still picture' : 'Tab video';
  return part.reason === 'load' ? kind + ' (fewer pictures: the machine was busy)' : kind;
}

export function endPart(parts, at) {
  const last = parts.at(-1);
  if (!last || last.to !== null) return parts;
  return at > last.from ? [...parts.slice(0, -1), { ...last, to: at }] : parts.slice(0, -1);
}

// The part running from `at` on. One that says the same as the running part changes nothing.
export function startPart(parts, at, { kind, reason, fps }) {
  const last = parts.at(-1);
  if (last?.to === null && last.kind === kind && last.reason === reason && last.fps === fps) return parts;
  const ended = endPart(parts, at);
  return [...ended, { from: Math.max(at, ended.at(-1)?.to ?? at), to: null, kind, ...(reason && { reason }), ...(fps && { fps }) }];
}

// A page that changes all day, or a tab that has video only by turns, would give its row more parts than a database row
// should hold (64 KB). Past `most`, the shortest are given up, step by step until it is enough:
//   video of another rate, or a moment in which the page could not be asked, goes to the video before it, whose last
//   picture then stands a little longer; never a page change, for the picture before it is of another page;
//   a moment without pictures goes to the one before it, or into the time around it that has no part;
//   short video goes the same way: the pictures stay stored, and the rebuilt page is shown;
//   and at last one gap goes to the gap before it, over the time between them.
// A gap for something protected never becomes video, nor time without a part.
const PASSED = new Set(['page-change', 'unconfirmed', 'busy', 'load', 'hidden']);
export function fitParts(parts, most = 450) {
  if (parts.length <= most) return parts;
  const gap = (p) => p?.kind === 'gap', passed = (p) => gap(p) && PASSED.has(p.reason);
  const same = (a, b) => a.kind === b.kind && a.reason === b.reason && a.fps === b.fps;
  const steps = [
    (p, before, touches) => touches && !gap(before) && (!gap(p) || passed(p) && p.reason !== 'page-change'),
    (p, before, touches, open) => passed(p) && (!touches || open || gap(before)),
    (p, before, touches) => !gap(p) && (!touches || gap(before)),
    (p, before) => gap(p) && gap(before),
  ];
  let list = parts;
  // video is given up in small steps, and each short stretch of it that goes lets two gaps become one
  for (const n of [0, 1, 2, 2, 2, 3]) {
    const goes = steps[n], many = n < 2 ? list.length - most * 0.8 : n === 2 ? (list.length - most * 0.97) / 2 : list.length - most * 0.97;
    const drop = new Set(list.map((p, i) => ({ p, i, ms: p.to - p.from }))
      .filter(({ p, i }) => i && p.to !== null && goes(p, list[i - 1], list[i - 1].to === p.from, i + 1 < list.length && list[i + 1].from !== p.to))
      .sort((a, b) => a.ms - b.ms).slice(0, Math.ceil(many)).map(({ i }) => i));
    const out = [];
    list.forEach((p, i) => {
      const last = out.at(-1), touches = last?.to === p.from;
      if (!drop.has(i)) {
        if (touches && same(last, p)) out[out.length - 1] = { ...last, to: p.to };
        else out.push(p);
      } else if (gap(last) ? touches || n === 3 : touches && p.reason !== 'page-change') out[out.length - 1] = { ...last, to: p.to };
    });
    list = out;
    if (list.length <= most) break;
  }
  return list;
}

export function partAt(video, T) {
  const parts = video?.parts || [];
  let lo = 0, hi = parts.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (parts[m].from <= T) lo = m + 1; else hi = m; }
  const part = parts[lo - 1];
  return part && T < part.to ? part : null;
}

// A saved lane as its tab shows it: every part closed and inside [from, to], and as gaps for the player everything
// that is not a picture.
export function tabVideo(lane, from, to) {
  const end = Math.min(to, lane.endedAt ?? lane.lastFrameAt ?? to);
  const parts = (lane.parts || []).map((p) => ({ ...p, from: Math.max(from, p.from), to: Math.min(end, p.to ?? end) })).filter((p) => p.to > p.from);
  return parts.length ? { ...lane, parts, gaps: blanks(parts) } : null;
}
function blanks(parts) {
  const gaps = [];
  let at = -Infinity;
  for (const p of parts) {
    if (p.kind === 'gap') continue;
    if (p.from > at) gaps.push({ from: at, to: p.from });
    at = p.to;
  }
  return [...gaps, { from: at, to: Infinity }];
}

// The same video without the pages that are not to be seen, also where one is only held. address(T): the page a tab was on.
// When the tab leaves such a page, the newest picture is still of it, until one is taken of the next page. That was at the
// latest when the next part began, for every part begins with a picture, or by the end of the first second that began after
// the change and has one (act: the pictures of each second). Only what is half a second after the change counts: the two
// clocks can differ a little.
const LEFT_MS = 500;
export function withoutPages(video, changes, address, excluded) {
  const from = video.parts[0].from;
  if (![from, ...changes].some((t) => excluded(address(t)))) return video;
  const safe = (t) => {
    const { startedAt, act = [] } = video, part = video.parts.find((p) => p.kind !== 'gap' && p.reason !== HELD && p.from >= t + LEFT_MS)?.from ?? Infinity;
    for (let s = Math.floor((t + LEFT_MS - startedAt) / 1000) + 1; s < act.length; s++) if (act[s]) return Math.min(part, startedAt + (s + 1) * 1000);
    return part;
  };
  const left = changes.filter((t) => excluded(address(t - 1)) && !excluded(address(t))).map((t) => ({ from: t, to: safe(t) }));
  const barred = (t) => excluded(address(t)) || left.some((l) => t >= l.from && t < l.to);
  const cut = (p) => {
    if (p.kind === 'gap') return [p];
    if (p.reason === HELD && excluded(address(p.from - 1))) return [{ ...p, kind: 'gap', reason: 'excluded' }];
    const at = [p.from, ...[...new Set([...changes, ...left.map((l) => l.to)])].filter((t) => t > p.from && t < p.to).sort((a, b) => a - b), p.to];
    const out = [];
    at.slice(1).forEach((to, i) => {
      const gone = barred(at[i]), last = out.at(-1);
      if (last && (last.kind === 'gap') === gone) last.to = to;
      else out.push(gone ? { from: at[i], to, kind: 'gap', reason: 'excluded' } : { ...p, from: at[i], to });
    });
    return out;
  };
  const parts = video.parts.flatMap(cut);
  return { ...video, parts, gaps: blanks(parts) };
}

// Rebuilt page, tab video, still and gap for [from, to], back to back: what the index of an export says of a tab.
export function pictureSpans(video, from, to) {
  const spans = [];
  let at = from;
  const page = (end) => { if (end > at) spans.push({ from: at, to: end, kind: 'rebuilt' }); };
  for (const p of video?.parts || []) {
    const a = Math.max(from, p.from), b = Math.min(to, p.to);
    if (b <= a) continue;
    page(a);
    spans.push({ from: a, to: b, kind: p.kind, ...(p.reason && { reason: p.reason }) });
    at = b;
  }
  page(to);
  return spans;
}

// Which recorded groups of pictures a file can take over as they are: [{ t0, at: [frame of each picture], end }], on the
// file's own grid of frames from `from`. A picture is up from the first frame at or after its moment, as when it is
// drawn. Pictures build on each other, so none may be left out: two in one frame follow one frame apart, and a group
// that would fall behind by more than two frames is drawn instead.
const MAX_LATE = 2;
export function copyPlan(video, groups, { from, frames, fps }) {
  const runs = [];
  for (const p of video.parts) {
    if (p.kind === 'gap') continue;
    if (runs.at(-1)?.to === p.from) runs.at(-1).to = p.to; else runs.push({ from: p.from, to: p.to });
  }
  const frameOf = (t) => Math.max(0, Math.ceil((t - from) * fps / 1000 - 1e-6));
  const out = [];
  groups.forEach(({ t0, ts, ok }, k) => {
    const run = ok && runs.find((r) => ts[0] >= r.from && ts[0] < r.to);
    if (!run) return;
    const next = groups[k + 1]?.ts[0], end = Math.min(frames, frameOf(run.to), next < run.to ? frameOf(next) : Infinity);
    const at = [];
    for (const t of ts) {
      const own = frameOf(t), frame = Math.max(own, at.length ? at.at(-1) + 1 : out.at(-1)?.end ?? 0);
      if (own >= end) break;
      if (frame - own > MAX_LATE) return;
      if (frame >= end) break;
      at.push(frame);
    }
    if (at.length) out.push({ t0, at, end });
  });
  return out;
}
