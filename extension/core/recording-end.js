// A recording ends at Stop. A page can write its last change a moment later (an idle page holds changes until it is
// asked for them, a busy one answers late), so what was saved with a later time is read as happening at the end.
// The end never moves and the saved rows stay as they are. Where there is such a change, what is played goes on for a
// moment after the end, so that it can be read. Pure.
import { isChat } from './conversation.js';

export const endOf = (session) => (Number.isFinite(session?.endedAt) && session.endedAt > (session.startedAt || 0) ? session.endedAt : Infinity);

export const CLOSING_HOLD_MS = 2000;
// Where the recording itself ends in a model that is played: a length told to a person or an agent goes to here.
export const recordedEnd = (model) => model.recordedTo ?? model.end;

const settled = (rows, key, end) => (rows.some((r) => r?.[key] > end) ? rows.map((r) => (r?.[key] > end ? { ...r, [key]: end } : r)) : rows);
export const settleEvents = (events, end) => settled(events, 'timestamp', end);
// Messages keep their own times. A buffer gap names the batch it stands for by its times, so those move with it.
const lateStep = (s, end) => !!s && !isChat(s) && (s.ts > end || s.to > end);
export const settleSteps = (steps, end) => (steps.some((s) => lateStep(s, end)) ? steps.map((s) => (!lateStep(s, end) ? s
  : { ...s, ts: Math.min(s.ts, end), ...(s.from > end ? { from: end } : {}), ...(s.to > end ? { to: end } : {}) })) : steps);

export function settleChunk(c, end) {
  if (!c || c.t1 <= end) return c;
  let events = c.events;
  if (!Array.isArray(events) && typeof c.json === 'string') { try { events = JSON.parse(c.json); } catch { return c; } }
  if (!Array.isArray(events)) return c;
  const own = settleEvents(events, end);
  if (own === events && !(c.t1 > end)) return c;
  return { ...c, t0: Math.min(c.t0, end), t1: Math.min(c.t1, end), events: own };
}

export function settlePage(p, end) {
  return p.t1 > end ? { ...p, t0: Math.min(p.t0, end), t1: end, firstFull: Math.min(p.firstFull, end) } : p;
}

// What a trim may keep of a stored recording. It knows only the stored time, never the hold: both ends are brought into
// it, and a part with nothing to be seen in it (neither a page nor video) is refused. A part in which nothing was clicked
// is kept like any other: a page can play, or only be read. Where a recording has neither pages nor video, one of its
// steps must be left. pages, lanes: rows with their first and last time. Returns { range } or { error }.
export function storedRange(range, { session, pages = [], steps = [], lanes = [] }) {
  const end = endOf(session), at = (s) => (isChat(s) ? s.ts : Math.min(s.ts, end)), own = steps.filter((s) => Number.isFinite(s?.ts));
  const video = lanes.filter((l) => Number.isFinite(l.firstFrameAt)).map((l) => ({ t0: l.firstFrameAt, t1: l.lastFrameAt ?? l.firstFrameAt }));
  const known = pages.filter((p) => Number.isFinite(p.t0)).map((p) => ({ t0: Math.min(p.t0, end), t1: Math.min(p.t1, end) }));
  const times = [session?.startedAt, session?.endedAt, ...own.map(at), ...known.flatMap((p) => [p.t0, p.t1]), ...video.flatMap((v) => [v.t0, v.t1])].filter(Number.isFinite);
  const first = times.reduce((a, b) => Math.min(a, b), Infinity), last = times.reduce((a, b) => Math.max(a, b), -Infinity);
  const from = Math.max(range.from, first), to = Math.min(range.to, last);
  // the last page stands until the end; after it there is at most a later message
  const picture = video.some((v) => v.t0 <= to && v.t1 >= from) || known.some((p) => p.t0 <= to) && from < end;
  const kept = to > from && (video.length || known.length ? picture : !own.length || own.some((s) => at(s) >= from && at(s) <= to));
  return kept ? { range: { from, to } } : { error: 'This part keeps nothing to be seen of the recording, so nothing was trimmed.' };
}

export function settleDump(dump) {
  const end = endOf(dump?.session);
  if (end === Infinity) return dump;
  const chunks = (dump.chunks || []).map((c) => settleChunk(c, end)), steps = settleSteps(dump.steps || [], end);
  return steps === dump.steps && chunks.every((c, i) => c === dump.chunks[i]) ? dump : { ...dump, chunks, steps, late: true };
}
