// The whole task as one video without its waiting: a stretch in which nothing is said and nobody acts for more than
// three seconds is left out, and the picture says how much later it goes on. The clock in the picture stays that of the
// recording. What an agent said and each new page keep the time a person needs to read them. Pure.
import { asideTranscript, studioOnly } from './conversation.js';
import { addVideoChanges, videoActivity } from './export-scenes.js';
import { agentsOf } from './task-agents.js';

export const STILL_MS = 3000;  // a longer stretch without anything new is a wait
const HOLD_MS = 700, LEAD_MS = 500, LEAST_MS = 1500; // what stays of a wait at its start and its end; the least left out
const PAGE_MS = 3500, ACT_MS = 1500, RESULT_MS = 2000, CHAIN_MS = 1500, SETTLE_MS = 8000, STEADY_MS = 30000;
const GOES = new Set(['open', 'nav', 'spa']), ACTS = new Set([...GOES, 'click', 'type', 'key', 'select', 'toggle']);
const STEP = new Set(['action', 'command', 'output']);

// How long a message is on its own in the picture: its words arrive first, then it is read.
export const readingMs = text => Math.max(1800, Math.min(8000, 1200 + 32 * String(text || '').length));

// When something new is to be seen: [{ from, to }], joined and in order.
export function taskMoments(model, range) {
  const list = [], add = (from, to) => { if (to > range.from && from < range.to) list.push({ from: Math.max(range.from, from), to: Math.min(range.to, to) }); };
  const rows = asideTranscript(model.said || model.chat || []);
  add(range.from, range.from + 2500);
  for (const m of rows) {
    if (studioOnly(m)) continue;
    if (STEP.has(m.intent)) { add(m.ts - 200, m.ts + 1500); if (m.endedAt) add(m.endedAt - 200, m.endedAt + 800); }
    else if (m.actor) add(m.ts - 200, m.ts + 1200); // a subagent's words stand small in the list of agents
    else { const from = m.startedAt < m.ts ? m.startedAt : m.ts; add(from - 200, m.ts + readingMs(m.text)); }
  }
  for (const a of agentsOf(model, rows)) if (a.parentId != null) { add(a.start - 200, a.start + 2500); if (a.end != null) add(a.end - 200, a.end + 3000); }
  const acts = videoActivity(model).sort((a, b) => a.ts - b.ts);
  for (const a of acts) add(a.ts - 600, a.ts + ACT_MS);
  const changes = changesOf(model);
  for (const n of resultsOf(model, changes)) add(n.ts - 300, n.ts + RESULT_MS);
  for (const t of model.tabs) {
    add(t.start - 200, t.start + 2500);
    for (const n of t.navs || []) add(n.ts - 200, n.ts + PAGE_MS);
    if (t.closedAt) add(t.closedAt - 200, t.closedAt + 1200);
  }
  list.sort((a, b) => a.from - b.from);
  // A page that goes on changing right after one of these is still arriving. One that keeps moving by itself is not news.
  const out = [];
  let c = 0;
  const settle = s => { const last = s.to + SETTLE_MS; for (; c < changes.length && changes[c].ts <= Math.min(last, s.to + CHAIN_MS); c++) if (changes[c].ts + 1000 > s.to) s.to = Math.min(range.to, last, changes[c].ts + 1000); };
  for (const s of list) {
    const prev = out.at(-1);
    if (prev && s.from <= prev.to) { prev.to = Math.max(prev.to, s.to); continue; }
    if (prev) { settle(prev); if (s.from <= prev.to) { prev.to = Math.max(prev.to, s.to); continue; } }
    out.push({ ...s });
  }
  if (out.length) settle(out.at(-1));
  return out;
}

const seen = new WeakMap();
// When a page visibly changed, and with which words: [{ ts, tabId, news }], in order.
function changesOf(model) {
  const key = model.videoChanges || model.tabs;
  let list = seen.get(key);
  if (!list) {
    const buckets = new Map();
    if (!model.videoChanges) for (const t of model.tabs) if (t.events) addVideoChanges(buckets, t.tabId, t.events, model.start, model.end);
    list = (model.videoChanges || [...buckets.values()]).slice().sort((a, b) => a.ts - b.ts);
    seen.set(key, list);
  }
  return list;
}

// What an action did can come long after it. Until the next action in the same tab, the first new words of the page count,
// and the most: what loads says "Loading" before it says what was found. A place that kept changing by itself does not.
function resultsOf(model, changes) {
  const out = [];
  for (const { tabId } of model.tabs) {
    const news = changes.filter(c => c.tabId === tabId && c.news).map(c => c.news);
    const acts = model.steps.filter(s => s.tabId === tabId && ACTS.has(s.kind)).sort((a, b) => a.ts - b.ts);
    acts.forEach((a, i) => {
      const until = acts[i + 1]?.ts ?? Infinity, from = a.ts + (GOES.has(a.kind) ? PAGE_MS : ACT_MS);
      const steady = by => news.filter(n => n.by === by && n.ts >= a.ts - STEADY_MS && n.ts < a.ts).length >= 3;
      const came = news.filter(n => n.ts > from && n.ts < until && !steady(n.by));
      if (came.length) out.push(...new Set([came[0], came.reduce((x, y) => (y.n > x.n ? y : x))]));
    });
  }
  return out;
}

// The parts of the recording that play, one after the other: [{ from, to, later }]. later: what was left out before it.
export function taskParts(model, range) {
  const parts = [];
  for (const m of taskMoments(model, range)) {
    const prev = parts.at(-1), gap = prev ? m.from - prev.to : 0, left = gap - HOLD_MS - LEAD_MS;
    if (prev && (gap <= STILL_MS || left < LEAST_MS)) { prev.to = Math.max(prev.to, m.to); continue; }
    if (prev) prev.to += HOLD_MS;
    parts.push({ from: prev ? m.from - LEAD_MS : m.from, to: m.to, ...(prev && { later: left }) });
  }
  const last = parts.at(-1);
  if (!last) return [{ from: range.from, to: range.to }];
  // the end of the recording: its last picture, not a wait for it
  if (range.to - last.to <= STILL_MS) last.to = range.to;
  else { last.to += HOLD_MS; parts.push({ from: range.to - 1200, to: range.to, later: range.to - 1200 - last.to }); }
  return parts;
}

// The parts as spans of a video, each with its number of frames.
export const partSpans = (parts, dt) => parts.map(p => ({ from: p.from, to: p.to, frames: Math.max(1, Math.round((p.to - p.from) / dt)), ...(p.later && { later: Math.round(p.later) }) }));

// The scene plan of the one video: one scene, a span for each part.
export function taskPlan(model, { range, fps }) {
  const dt = 1000 / fps, plan = { dt, frames: 0, skippedMs: 0, failedMs: 0, fastMs: 0, fastFrames: 0, scenes: [] };
  const scene = { tabId: null, site: 'Task', at: range.from, outputFrame: 0, cardFrames: 0, frames: 0, spans: [] };
  for (const span of partSpans(taskParts(model, range), dt)) {
    scene.spans.push(span);
    scene.frames += span.frames;
    plan.skippedMs += span.later || 0;
  }
  plan.frames = scene.frames;
  plan.scenes.push(scene);
  return plan;
}
