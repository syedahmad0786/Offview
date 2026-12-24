import { changeParts, playWaits, withoutFailed } from './waits.js';
import { taskRow, studioOnly, taskLabel } from './conversation.js';
import { changeMs } from './code-changes.js';
import { actorId, actorName } from './agent-lanes.js';
import { asideVideoLayout } from './aside-display.js';
import { byWeight, framesMs, leftCard, leftNote, mostMs, mostThatFit } from './cut-budget.js';

const actions = new Set(['click', 'type', 'key', 'toggle', 'select', 'scroll', 'nav', 'spa', 'focus']);
const LEAD = 700, HOLD = 1500, SCROLL_HOLD = 500, LAST_SAMPLE = 100;
const readingTime = m => Math.min(8000, Math.max(2000, 1000 + 32 * m.text.length));
// A wait plays only where a page in the video visibly changes: each change with PART_LEAD before and PART_TAIL after.
// Changes closer than PART_JOIN are one part, whichever lanes they are on (core/waits.js changeParts); a wait whose parts need more than WAIT_VIDEO_MS joins them more coarsely. Still time is cut.
const PART_LEAD = 500, PART_TAIL = 1000, PART_JOIN = 2500, WAIT_VIDEO_MS = 12000, PART_VIDEO_MS = 1500, PART_MIN = 800;
const WORK = new Set(['click', 'type', 'key', 'toggle', 'select']);
const FEW = 4;
const PAGES_PART = .6; // of a cut that is too long, before the messages have what they need
const chatView = asideVideoLayout(1280, 720);
const columns = Math.floor(chatView.width / chatView.size);
const openingRows = Math.floor(720 / (2 * chatView.size));

function openingLines(text, columns) {
  if (/[\r\n\t]/.test(text)) return Infinity;
  let lines = 1, used = 0;
  for (const [part] of text.matchAll(/\s+|\S+/g)) {
    if (part.length <= columns && used + part.length > columns) {
      lines++;
      used = 0;
    }
    used += part.length;
    while (used > columns) { lines++; used -= columns; }
  }
  return lines;
}

function sharesReadingTime(ask, intro, page) {
  if (ask?.t !== 0 || !ask.task || ask.role !== 'person' || intro?.t !== 0 || intro.task !== ask.task ||
      intro.role !== 'agent' || intro.intent && intro.intent !== 'plan' || intro.change) return false;
  if (!page) return ask.text.length + intro.text.length <= 320 && !/[\r\n]/.test(ask.text + intro.text);
  return openingLines(ask.text, Math.floor(columns * .8) - 1) + openingLines(intro.text, columns) <= openingRows;
}

function cardTime(chat, run, batch, shared) {
  const m = chat[run.first];
  if (m.change) return changeMs(m.change);
  const ms = readingTime(m);
  const next = chat[run.first + 1];
  if (run.first === 0 ? shared : sharesReadingTime(m, next, false)) return Math.max(2000, ms - readingTime(next));
  if (shared && run.first === 1 && batch > 1 && run.index - run.first > batch) {
    const count = (run.index - run.first) % batch || batch;
    const firstBatch = chat.slice(run.first + 1, run.first + 1 + count);
    const lines = firstBatch.reduce((n, a) => n + openingLines(a.text, columns - 2), 0);
    if (openingLines(m.text, columns) + lines < openingRows) return Math.max(2000, ms - 1000);
  }
  return ms;
}

function closingScroll(timeline, run, reply, from, to) {
  if (reply?.intent !== 'result' || reply.role !== 'agent' || !taskRow(reply) || reply.inferred ||
      from !== reply.t || to !== timeline.durationMs || to - from >= LEAD || run.t !== run.until || run.t <= from) return false;
  const steps = timeline.steps?.filter(s => s.lane === run.lane && actions.has(s.kind) && s.t >= from && s.t <= to);
  return steps?.length && steps.every(s => s.t === run.t && s.kind === 'scroll') &&
    timeline.changing?.every(c => c.lane !== run.lane || c.toMs < from || c.fromMs > to);
}

const lengthOf = segments => segments.reduce((n, s) => n + framesMs(s.card ? s.card.ms : (s.to - s.from) / (s.speed || 1) + (s.leadMs || 0) + (s.holdMs || 0)), 0);

// Messages that follow each other without a page between them share two cards: the earlier ones come up one after the
// other, and the last one stands long enough to be read, with the others above it. share: how much of its time it has.
// own: the runs that keep a card and the reading time of their own. many: so many runs at most share.
function joinCards(runs, chat, share, own, many) {
  const groups = [];
  for (const run of runs) {
    const last = groups.at(-1);
    if (run.index != null && last?.index != null && !own.has(run) && !last.own && last.runs < many && !chat[run.index].change && !chat[last.index].change && chat[last.first].role === chat[run.first].role) { last.index = run.index; last.runs++; }
    else groups.push({ ...run, own: own.has(run), runs: 1 });
  }
  const card = (run, first, index, ms) => {
    const batch = Math.max(1, Math.ceil((index - first) / 3));
    return { ...run, t: chat[index].t, first, index, batch, ms: Math.round(ms) + 1000 * Math.ceil((index - first) / batch), mixed: chat.slice(first, index + 1).some(m => actorId(m) !== actorId(chat[first])) };
  };
  return groups.flatMap(run => {
    if (run.index == null || run.own || chat[run.index].change) return [run];
    let main = run.index;
    while (main > run.first && chat[main].intent === 'action') main--;
    // an answer and the last words of the task keep more of it
    const last = chat[main].intent === 'result' || run.index === chat.length - 1;
    const read = card(run, main, run.index, Math.max(last ? 2000 : 1200, readingTime(chat[main]) * (last ? Math.max(share, .6) : share)));
    return main > run.first ? [card(run, run.first, main - 1, 1200), read] : [read];
  });
}

// The whole cut, or, when it is longer than the recording, one in which some messages in a row share a card and the tabs
// have as many of their shots as fit (core/cut-budget.js). No message is lost, and no time is left over that the words or
// the pages could have: the pages have their part first, then as many messages as fit keep their own card, the requests,
// the answers and the longest first, and what is left goes to the pages again.
function fitted(build, runs, chat, timeline) {
  const whole = build(runs), most = mostMs(timeline.durationMs);
  if (lengthOf(whole) <= most) return whole;
  const worked = new Set((timeline.steps || []).filter(s => WORK.has(s.kind)).map(s => s.lane));
  const shots = byWeight(runs.filter(r => r.index == null), worked, timeline.keep), site = new Map(timeline.lanes.map(l => [l.lane, l]));
  const tabs = new Set(shots.map(s => s.lane)), few = Math.min(shots.length, 3 * tabs.size);
  const first = r => Number(chat[r.first].role === 'person' || chat[r.first].intent === 'result' || r.index === chat.length - 1);
  // among equals the ones that share a card are a few in a row, here and there
  const spread = r => { let v = Math.floor(r.first / FEW), out = 0; for (let k = 0; k < 12; k++, v >>= 1) out = out * 2 + (v & 1); return out; };
  const said = runs.filter(r => r.index != null && !chat[r.index].change).sort((a, b) => first(b) - first(a) || chat[b.first].text.length - chat[a.first].text.length || spread(a) - spread(b) || a.index - b.index);
  const cut = (n, m, { share, many }) => {
    const kept = new Set(shots.slice(0, n)), lanes = new Set(shots.slice(0, n).map(s => s.lane));
    const segments = build(joinCards(runs.filter(r => r.index != null || kept.has(r)), chat, share, new Set(said.slice(0, m)), many), shots.slice(n));
    const left = [...tabs].filter(l => !lanes.has(l)).sort((a, b) => a - b).map(l => site.get(l));
    if (left.length) segments.splice(segments.at(-1)?.card ? segments.length - 1 : segments.length, 0, { card: leftCard(left) });
    segments.note = leftNote(left, n, shots.length, tabs.size, true);
    return segments;
  };
  const fits = (n, m, way) => lengthOf(cut(n, m, way)) <= most;
  let best;
  for (const way of [{ share: 1, many: FEW }, ...[1, .6, .35].map(share => ({ share, many: Infinity }))]) {
    const n = mostThatFit(shots.length, k => { const c = cut(k, 0, way); return lengthOf(c) <= most && (k <= few || lengthOf(c.filter(x => !x.card)) <= most * PAGES_PART); });
    if (!best || n > best.n) best = { n, way };
    if (n >= few) break;
  }
  const { way } = best, least = Math.max(best.n, Math.min(1, shots.length));
  const m = mostThatFit(said.length, k => fits(least, k, way));
  return cut(least + mostThatFit(shots.length - least, k => fits(least + k, m, way)), m, way);
}

export function hasRecordedTask(chat) {
  return !!chat?.some(m => m.task > 0 && taskRow(m) && !studioOnly(m) && m.text?.trim());
}

export function recordedOrder(timeline, chat) {
  const end = timeline.durationMs;
  const title = taskLabel(chat);
  const multi = chat.some(m => m.actor);
  const lanes = new Map(timeline.lanes.filter(l => l.viewable && (!l.kind || l.kind === 'page')).map(l => [l.lane, l]));
  const shared = sharesReadingTime(chat[0], chat[1], !multi && lanes.size);
  const singlePage = lanes.size === 1 && !chat.some(m => m.task || m.src === 'aside') &&
    !timeline.steps?.some(s => (s.kind === 'nav' || s.kind === 'spa') && s.t > (lanes.get(s.lane)?.firstPageMs ?? 0));
  const events = [];
  for (const l of lanes.values()) {
    const from = l.firstPageMs ?? l.fromMs ?? 0;
    const to = l.openToMs ?? end;
    const times = new Set();
    let opening;
    for (const s of timeline.steps || []) {
      if (s.lane !== l.lane || !actions.has(s.kind)) continue;
      if (s.kind === 'focus' && s.t <= from + 50) continue;
      if (s.kind === 'nav' && s.t <= from) opening = s.t;
      times.add(s.t);
    }
    for (const a of timeline.gestures || []) if (a.lane === l.lane) times.add(a.t);
    // a lane nobody acted on is shown where its page first changes after it was drawn (work done in the background),
    // else once at its first page
    if (!times.size) times.add(timeline.changing?.find(c => c.lane === l.lane && c.fromMs > from + 1000 && c.fromMs < to)?.fromMs ?? from);
    for (const t of times) {
      if (to <= from) continue;
      events.push({ lane: l.lane, t: Math.max(from, Math.min(to - 1, t)), from, to, opening: t === opening });
    }
  }
  for (const [index, m] of chat.entries()) events.push({ t: m.t, index });
  events.sort((a, b) => a.t - b.t || Number(a.index == null) - Number(b.index == null));
  const runs = [];
  const changing = (lane, a, b) => a < b && timeline.changing?.some(c => c.lane === lane && c.fromMs < b && c.toMs > a);
  let page;
  for (const event of events) {
    const last = runs.at(-1);
    if (event.index != null) {
      if (multi || !lanes.size || chat[event.index].change || chat[event.index].intent !== 'action') runs.push({ ...event, first: event.index });
      else if (last?.index != null && !chat[last.index].change && chat[last.index].intent !== 'result' &&
          (!page || event.t === last.t) && !changing(page, chat[last.index].t, event.t)) {
        last.index = event.index;
      } else if (singlePage && page && chat[event.index + 1]?.intent !== 'command') {
        const l = lanes.get(page);
        const from = l.firstPageMs ?? l.fromMs ?? 0, to = l.openToMs ?? end;
        if (event.t >= from && event.t < to) runs.push({ lane: page, t: event.t, until: event.t, from, to, tool: event.index });
      }
    } else {
      page = event.lane;
      if (last?.lane === page && event.t - last.until <= 4000) {
        last.actionAt ??= event.t;
        last.until = event.t;
      } else runs.push({ ...event, actionAt: event.t, until: event.t });
    }
  }
  const partsOf = (lane, from, to, join) => {
    const parts = [];
    for (const c of timeline.changing || []) {
      const l = lanes.get(c.lane);
      if (!l || c.toMs <= from || c.fromMs >= to || c.toMs <= (l.firstPageMs ?? l.fromMs ?? 0) + 50) continue;
      const a = Math.max(from, l.firstPageMs ?? l.fromMs ?? 0, c.fromMs - PART_LEAD), b = Math.min(to, l.openToMs ?? end, c.toMs + PART_TAIL);
      if (b > a) parts.push({ lane: c.lane, from: a, to: b });
    }
    return changeParts(parts, { lane, join, minMs: PART_MIN, fits: (on, a, b) => {
      const l = lanes.get(on);
      return a >= (l.firstPageMs ?? l.fromMs ?? 0) && b <= (l.openToMs ?? end);
    } });
  };
  const build = (runs, left) => {
    const segments = [];
    const waitFor = (lane, from, to) => {
      // work that is left out is not a wait
      if (from >= to || left?.some(x => x.until > from && x.t < to)) return;
      let join = PART_JOIN, parts = partsOf(lane, from, to, join);
      while (parts.length * PART_VIDEO_MS > WAIT_VIDEO_MS && join < to - from) parts = partsOf(lane, from, to, join *= 2);
      const played = playWaits(parts, () => true, Infinity);
      parts.forEach((p, i) => {
        const wait = played[i];
        if (wait) segments.push({ lane: p.lane, from: Math.round(wait.from), to: wait.to, speed: wait.rate || 1 });
      });
    };
    let previous, cursor = 0;
    for (const [i, run] of runs.entries()) {
      if (run.index != null) {
        if (previous) waitFor(previous.lane, cursor, Math.min(run.t, previous.stop));
        cursor = Math.max(cursor, chat[run.index].t);
        const m = chat[run.first];
        const titles = run.index - run.first;
        const batch = run.batch ?? (titles > 2 && m.task && m.t === 0 && chat[run.index].t === 0 ? 3 : 1);
        const ms = run.ms ?? cardTime(chat, run, batch, shared) + 1000 * Math.ceil(titles / batch);
        const speaker = multi && m.role !== 'person' && !run.mixed ? actorName(actorId(m)) : title;
        segments.push({ card: { title: speaker, asideAt: run.t, asideFrom: run.first, asideThrough: run.index + 1, ...(batch > 1 && { asideBatch: batch }), ms } });
        continue;
      }
      const next = runs[i + 1];
      const from = run.tool != null ? run.t : Math.max(run.from, run.t - LEAD, Math.min(run.t, cursor));
      const to = Math.min(run.to, run.until + HOLD, Math.max(run.until + 1, next?.t ?? end));
      if (previous) waitFor(previous.lane, cursor, Math.min(from, previous.stop));
      else waitFor(run.lane, Math.max(cursor, run.from), from);
      const scrollTail = !next && !multi && closingScroll(timeline, run, chat[runs[i - 1]?.index], from, to) &&
        segments.some(s => s.lane === run.lane);
      const leadMs = scrollTail || run.opening || run.actionAt == null ? 0 : Math.max(0, from + LEAD - run.actionAt);
      const holdMs = scrollTail ? Math.max(LAST_SAMPLE, run.until + SCROLL_HOLD - to) : run.until + HOLD - to;
      segments.push({ lane: run.lane, from, to, tool: run.tool, leadMs, holdMs });
      previous = { lane: run.lane, stop: run.to };
      cursor = to;
    }
    if (previous) waitFor(previous.lane, cursor, Math.min(end, previous.stop));
    return segments;
  };
  const segments = fitted(build, runs, chat, timeline);
  // a page that failed to load stays out, unless it is all there is to show
  const shown = segments.flatMap(s => s.card ? [s] : withoutFailed(s, lanes.get(s.lane).failed?.map(x => ({ from: x.fromMs, to: x.toMs })))
    .map(p => ({ ...p, ...(p.from !== s.from && { leadMs: 0 }), ...(p.to !== s.to && { holdMs: 0 }) })));
  const out = shown.some(s => !s.card) ? shown : segments;
  if (segments.note) out.note = segments.note; // what the answer says of what was left out
  return out;
}
