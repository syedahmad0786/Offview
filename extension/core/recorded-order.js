import { playWaits } from './waits.js';
import { taskRow, studioOnly, taskLabel } from './conversation.js';
import { changeMs } from './code-changes.js';
import { actorId, actorName } from './agent-lanes.js';
import { asideVideoLayout } from './aside-display.js';

const actions = new Set(['click', 'type', 'key', 'toggle', 'select', 'scroll', 'nav', 'spa', 'focus']);
const LEAD = 700, HOLD = 1500, SCROLL_HOLD = 500, LAST_SAMPLE = 100;
const readingTime = m => Math.min(8000, Math.max(2000, 1000 + 32 * m.text.length));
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
    if (!times.size) times.add(from);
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
  const segments = [];
  const waitFor = (lane, from, to) => {
    if (from >= to) return;
    const [wait] = playWaits([{ from, to }], (a, b) => changing(lane, a, b), Infinity);
    if (wait) segments.push({ lane, from: Math.round(wait.from), to: wait.to, speed: wait.rate || 1 });
  };
  let previous, cursor = 0;
  for (const [i, run] of runs.entries()) {
    if (run.index != null) {
      if (previous) waitFor(previous.lane, cursor, Math.min(run.t, previous.stop));
      cursor = Math.max(cursor, chat[run.index].t);
      const m = chat[run.first];
      const titles = run.index - run.first;
      const batch = titles > 2 && m.task && m.t === 0 && chat[run.index].t === 0 ? 3 : 1;
      const ms = cardTime(chat, run, batch, shared) + 1000 * Math.ceil(titles / batch);
      const speaker = multi && m.role !== 'person' ? actorName(actorId(m)) : title;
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
}
