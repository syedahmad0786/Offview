// Builds the replay model from a portable session dump (v0.1 "version 1" or v1 "version 2").
// Pure: no DOM, no chrome APIs. Used by the viewer, the export and tests.
import { siteName, hostOf } from './format.js';
import { INTERACTION_KINDS } from './summary.js';
import { attachTabVideo, hasScreenFrame, screenLaneTab, screenActivity, attachSessionMarkers, automaticScreen } from './screen-model.js';
import { addLaneEvidence, failedSpans, verifiedEmptyLane } from './lane-health.js';
import { modelAgents } from './agent-parts.js';
import { withoutHiddenChat } from './chat-lane.js';
import { isTerm, terminalSpan, terminalsOf } from './terminal.js';
import { protectedStep, chatOf, isChat, clampChat, maskChat, hasTaskChat, chatHidden } from './conversation.js';
import { traceFacts } from './trace-facts.js';
import { replaySteps } from './buffer-gaps.js';
import { CLOSING_HOLD_MS, endOf, settleDump, settlePage, settleSteps } from './recording-end.js';
import '../shared/styles.js';

const { applyPageStyles } = globalThis.ABX.styles;

export const VEIL_THRESHOLD_MS = 1500;   // tabs starting within this of the session start never show "Opens at"
export const NAV_DEDUPE_MS = 2000;       // same tab + same URL within this is one navigation
export const LEAD_IN_MS = 700;           // playback starts this long before the first interaction

// rrweb 1.x event and source numbers
export const EV = { DomContentLoaded: 0, Load: 1, FullSnapshot: 2, Incremental: 3, Meta: 4, Custom: 5 };
export const SRC = { Mutation: 0, MouseMove: 1, MouseInteraction: 2, Scroll: 3, ViewportResize: 4, Input: 5, TouchMove: 6 };
export const MI = { MouseUp: 0, MouseDown: 1, Click: 2, ContextMenu: 3, DblClick: 4, Focus: 5, Blur: 6, TouchStart: 7, TouchEnd: 9 };

// MouseMove 1, MouseInteraction 2, Scroll 3, Input 5 (capture event sources)
const ACT_W = { 1: 0.1, 2: 2, 3: 0.4, 5: 2 };
export const ACT_STEP = 3;
export const DENS_MS = 500;
const DENS_W = { 0: 0.15, 1: 0.1, 2: 2, 3: 0.4, 5: 2 };
// Activity density per tab for the timeline lanes: weighted event counts in DENS_MS buckets from the session start.
export function activityDensity(tab, steps, start, end) {
  const n = Math.max(1, Math.ceil((end - start) / DENS_MS) + 1);
  const d = new Float32Array(n);
  const add = (ts, w) => { const i = Math.floor((ts - start) / DENS_MS); if (i >= 0 && i < n) d[i] += w; };
  for (const e of tab.events) if (e.type === EV.Incremental && e.data && DENS_W[e.data.source] != null) add(e.timestamp, DENS_W[e.data.source]);
  for (const s of steps) if (s.tabId === tab.tabId && !MINOR_KINDS.has(s.kind)) add(s.ts, ACT_STEP);
  return d;
}

// Timeline density of a screen lane: changed frames per second (from the lane record) plus its markers.
function screenDensity(tab, steps, start, end, bucket = DENS_MS) {
  const n = Math.max(1, Math.ceil((end - start) / bucket) + 1);
  const d = new Float32Array(n);
  const act = (tab.screen && tab.screen.act) || [];
  for (let sec = 0; sec < act.length; sec++) {
    if (!act[sec]) continue;
    const at = tab.screen.startedAt + sec * 1000;
    if (tab.screen.trimmed && (at + 1000 <= tab.start || at > tab.end)) continue;
    const i = Math.floor((Math.max(at, tab.start) - start) / bucket);
    if (i >= 0 && i < n) d[i] += Math.min(2, act[sec] * 0.15);
  }
  for (const s of steps) if (s.tabId === tab.tabId && !MINOR_KINDS.has(s.kind)) { const i = Math.floor((s.ts - start) / bucket); if (i >= 0 && i < n) d[i] += ACT_STEP; }
  return d;
}

const MINOR_KINDS = new Set(['focus', 'open', 'close', 'frozen', 'resumed', 'discarded', 'restored', 'excluded', 'gap', 'scope', 'screen', 'screen-end', 'back', 'loaderror', 'uncaptured', 'term']);

export function upperBound(arr, ts, key = 'ts') {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m][key] <= ts) lo = m + 1; else hi = m; }
  return lo;
}

// Split a legacy label like `Clicked "Send"` into { verb, target }.
export function parseLabel(label) {
  const s = String(label || '');
  const m = s.match(/^(.*?)\s*"(.*)"(.*)$/);
  if (m) return { verb: m[1].trim(), target: m[2], rest: m[3].trim() };
  return { verb: s, target: '', rest: '' };
}

export function isMinorStep(step) { return MINOR_KINDS.has(step.kind); }

const inTrim = (ts, trim) => !trim || (ts >= trim.from && ts <= trim.to);

function replayTrim(session) {
  const trim = session?.trim;
  return Number.isFinite(trim?.from) && Number.isFinite(trim?.to) && trim.to > trim.from ? trim : null;
}

function replayBounds(start, end, trim) {
  if (!trim) return { start, end };
  const from = Math.min(trim.to, Math.max(trim.from, start));
  return { start: from, end: Math.max(from, Math.min(trim.to, end)) };
}

const shownUntil = (t) => Math.max(t.end, t.video?.parts.at(-1).to ?? 0);

// The last thing to be seen (a change of a page, a step, a printed line, a message) stands for two seconds before what is
// played ends. Only the playing goes on: the recording is as long as it was. A cut ends where it was made.
// hold: this model is played or made into a file, not read for a report. late: something was saved after Stop.
function taskBounds(chat, start, end, trim, session, { tabs = [], terminals = null, steps = [], late, hold } = {}) {
  const bounds = workBounds(chat, start, end, trim, session, tabs, terminals);
  if (!hold && !late || trim?.to <= session?.endedAt || endOf(session) === Infinity) return bounds;
  const pages = tabs.filter((t) => t.kind !== 'screen');
  const seen = Math.max(...pages.map((t) => t.end), steps.findLast((s) => !isMinorStep(s))?.ts ?? 0, terminals ? terminalSpan(terminals, session)?.to ?? 0 : 0,
    (hasTaskChat(chat) ? chat.at(-1) : chat.findLast((m) => m.src === 'post' && m.ts <= session.endedAt))?.ts ?? 0);
  return { ...bounds, end: replayBounds(bounds.start, Math.max(bounds.end, seen + CLOSING_HOLD_MS), trim).end, playedTo: bounds.end, seen };
}

// A window or app whose video goes on to the end of the recording keeps its last picture for that moment too.
const holdScreens = (tabs, { heldTo, recordedTo }) => (heldTo == null ? tabs : tabs.map((t) =>
  (t.kind === 'screen' && t.end < heldTo && t.end >= recordedTo - 500 && hasScreenFrame(t, t.end - 1) ? { ...t, held: true, end: heldTo + 1, spans: [{ t0: t.start, t1: heldTo + 1 }] } : t)));

function workBounds(chat, start, end, trim, session, tabs = [], terminals = null) {
  const ran = terminals && terminalSpan(terminals, session);
  if (ran) start = Math.min(start, ran.from);
  if (hasTaskChat(chat)) return replayBounds(Math.min(start, chat[0].ts), Math.max(end, chat.at(-1).ts, session?.endedAt || 0), trim);
  if (!session?.startedBy || !Number.isFinite(session.endedAt) || session.endedAt < start || !tabs.length || tabs.some(t => t.kind === 'screen')) return replayBounds(start, end, trim);
  const last = chat.findLast(m => m.src === 'post' && m.ts <= session.endedAt);
  const to = Math.min(session.endedAt, Math.max(end, last?.ts ?? end, ran?.to ?? end));
  return { ...replayBounds(start, to, trim), pageEnd: end, printed: ran?.to };
}

function playbackClock({ start, end, pageEnd, printed, playedTo = end, seen = -Infinity }, chat, tabs, steps, session) {
  const hold = (to) => { const heldTo = Math.min(seen + CLOSING_HOLD_MS, end); return heldTo > to ? { end: heldTo, heldTo, heldFrom: Math.max(to, seen), recordedTo: to } : { end: to }; };
  let held = hold(playedTo);
  if (pageEnd == null) return { start, ...held, chat: clampChat(chat, start, held.end), said: chat };
  const tab = tabs.reduce((a, b) => a.end > b.end ? a : b);
  const lastSite = steps.findLast(s => s.tabId === tab.tabId && (s.kind === 'excluded' || s.kind === 'nav'));
  const blocked = session.damaged?.all || lastSite?.kind === 'excluded' || tab.status !== 'live' || tab.closedAt ||
    tab.emptyReplay || tab.errorOnly || tab.loadError || tab.failed?.some(s => s.t1 >= tab.end) ||
    tab.life.some(s => s.t0 <= end && s.t1 >= tab.end);
  if (blocked) {
    held = hold(Math.max(start, Math.min(Math.max(pageEnd, printed ?? pageEnd), playedTo)));
  }
  end = held.end;
  const settle = !blocked && tab.end >= start && tab.end <= end && end < (session.trim?.to ?? Infinity);
  const visible = chat.filter(m => m.src !== 'post' || m.ts <= end);
  return { start, ...held, chat: clampChat(visible, start, end), said: chat, browserEnd: { ts: pageEnd, to: end, tabId: settle ? tab.tabId : null } };
}

export function buildReplayOverview(index, records, rawSteps, { relabel, screens = [], studio = false, hold = false } = {}) {
  const shown = withoutHiddenChat({ session: index.session, pages: index.pages, tabs: records, steps: rawSteps, screens });
  ({ tabs: records, steps: rawSteps, screens } = shown);
  if (shown.pages !== index.pages) index = { ...index, pages: shown.pages };
  const stop = endOf(index.session);
  const late = !!index.late || index.pages.some((p) => p.t1 > stop) || settleSteps(rawSteps, stop) !== rawSteps;
  if (index.pages.some((p) => p.t1 > stop)) index = { ...index, start: Math.min(index.start, stop), end: Math.min(index.end, stop), pages: index.pages.map((p) => settlePage(p, stop)) };
  rawSteps = rawSteps.map(s => protectedStep(s, studio));
  rawSteps = settleSteps(replaySteps(rawSteps), stop);
  const trim = replayTrim(index.session);
  const byId = new Map(records.map((r) => [r.tabId, r]));
  const tabById = new Map();
  for (const p of index.pages) {
    let t = tabById.get(p.tabId);
    if (!t) {
      const { url = '', title = '', favicon = '', status = 'live', errorOnly, loadError, stylesMissing, stylesMissingAt, assetsMissing, agents } = byId.get(p.tabId) || {};
      t = { tabId: p.tabId, start: Infinity, end: -Infinity, navs: [], spans: [], sizes: [], clicks: [], inputs: [], changes: [], events: [], actTs: [], url, title, favicon, status, ...(agents && { agents }),
        ...(errorOnly === true && { errorOnly: true }), ...(loadError && { loadError }),
        ...(stylesMissing > 0 && { stylesMissing, stylesMissingAt: stylesMissingAt || null }), ...(assetsMissing > 0 && { assetsMissing }) };
      tabById.set(p.tabId, t);
    }
    t.start = Math.min(t.start, p.t0);
    t.end = Math.max(t.end, p.t1);
    t.spans.push(p);
  }
  const ordered = rawSteps.filter(s => s && Number.isFinite(s.ts) && inTrim(s.ts, trim) && !isChat(s) && !isTerm(s)).sort((a, b) => a.ts - b.ts);
  const chat = maskChat(chatOf(rawSteps, trim, false, index.session), index.session);
  for (const lane of screens) {
    const t = screenLaneTab(lane, ordered, trim, chat);
    if (t) tabById.set(t.tabId, t);
  }
  const tabs = [...tabById.values()].sort((a, b) => a.start - b.start);
  attachTabVideo(tabs, screens, trim);
  const steps = dedupeRepeatSteps(dedupeNavSteps(attachSessionMarkers(ordered, tabs).filter(s => tabById.has(s.tabId))))
    .map((s) => relabel && s.url && (s.kind === 'nav' || s.kind === 'spa') ? { ...s, label: relabel(s) || s.label } : s);
  const terminals = terminalRows(rawSteps, trim, chat);
  const bounds = taskBounds(chat, Math.min(index.start, tabs[0]?.start ?? index.start),
    Math.max(index.end, steps.at(-1)?.ts ?? index.start, ...tabs.map(shownUntil)), trim, index.session, { tabs, ...terminals, steps, late, hold });
  const { start, end } = bounds;
  const byTab = new Map(tabs.map((t) => [t.tabId, []]));
  for (const s of steps) byTab.get(s.tabId).push(s);
  const shared = recordingGaps(ordered, index.session);
  const densityMs = Math.max(DENS_MS, Math.ceil((end - start) / 4096));
  for (const [idx, t] of tabs.entries()) {
    const list = byTab.get(t.tabId);
    t.idx = idx;
    t.opensLate = t.start - start > VEIL_THRESHOLD_MS;
    if (t.kind === 'screen') {
      t.idle = false;
      t.actTs = list.filter(s => !isMinorStep(s)).map(s => s.ts);
      t.densityMs = densityMs;
      t.dens = screenDensity(t, list, start, end, densityMs);
      continue;
    }
    t.spans.sort((a, b) => a.t0 - b.t0);
    t.closedAt = list.find((s) => s.kind === 'close')?.ts || null;
    t.life = lifeSpans(list, t.tabId, end, byId.get(t.tabId), shared);
    for (const s of list) {
      const prev = t.navs.at(-1);
      if (s.url && (s.url !== prev?.url || (s.title || '') !== prev?.title)) t.navs.push({ ts: s.ts, url: s.url, title: s.title || '' });
    }
    t.firstUrl = t.navs[0]?.url || t.url;
    t.name = siteName(t.firstUrl);
    t.host = hostOf(t.firstUrl);
    t.interactions = list.filter((s) => INTERACTION_KINDS.has(s.kind)).length;
    t.idle = t.interactions === 0;
    t.failed = failedSpans(t, list);
    t.densityMs = densityMs;
    t.dens = new Float32Array(Math.ceil((end - start) / densityMs) + 1);
    for (const s of list) if (!isMinorStep(s)) {
      t.actTs.push(s.ts);
      t.dens[Math.max(0, Math.floor((s.ts - start) / densityMs))] += ACT_STEP;
    }
  }
  const act = steps.filter((s) => !isMinorStep(s) && s.kind !== 'note').map((s) => ({ ts: s.ts, tabId: s.tabId, w: ACT_STEP }));
  for (const t of tabs) if (t.kind === 'screen') for (const a of screenActivity(t.screen)) act.push(a);
  act.sort((a, b) => a.ts - b.ts);
  const first = act.find((a) => a.w >= 1 && a.ts > start + 50);
  const clock = playbackClock(bounds, chat, tabs, steps, index.session);
  return {
    session: index.session, tabs: holdScreens(tabs, clock), steps, act, ...clock, ...modelAgents(index.session, tabs, byId), ...traceRows(rawSteps, index.session, trim), ...terminals,
    playStart: first && !trim && !hasTaskChat(chat) && !tabs.some(automaticScreen) ? Math.max(start, first.ts - LEAD_IN_MS) : start,
    accounting: accountTabs(records, tabs), badChunks: 0, screenSteps: screenDirectorSteps(steps),
    uncaptured: uncapturedTabs(records, tabs, trim, index.session),
  };
}

// What the agent's commands printed (core/terminal.js), only where there is any.
function terminalRows(steps, trim, chat) {
  const terminals = steps?.some(isTerm) ? terminalsOf(steps, { trim, chat }) : null;
  return terminals?.list.length || terminals?.gaps.length ? { terminals } : {};
}

export function traceRows(steps, session, trim = null) {
  if (chatHidden(session) || !steps?.some(s => isChat(s) && s.trace)) return {};
  return { traceRows: chatOf(steps, trim, true, session).map(m => m.trace ? { ...m, trace: traceFacts(m.trace) } : m) };
}

export function buildReplayStage(overview, chunks, { from, to }) {
  const steps = overview.steps.slice(upperBound(overview.steps, from - 1000), upperBound(overview.steps, to + 1000));
  const local = buildSession({ session: overview.session, tabs: overview.tabs, chunks, steps, screens: overview.tabs.filter(t => t.kind === 'screen').map(t => t.screen) }, { density: false });
  const active = new Map(local.tabs.map((t) => [t.tabId, t]));
  const tabs = overview.tabs.map((t) => {
    const a = active.get(t.tabId);
    return a ? { ...a, ...(t.kind === 'screen' && { end: t.end, spans: t.spans, held: t.held }), ...(t.video && { video: t.video }), idx: t.idx, name: t.name, life: t.life, closedAt: t.closedAt, opensLate: t.opensLate, liveStart: t.start, liveEnd: t.end, idle: t.idle, emptyReplay: t.emptyReplay, errorOnly: t.errorOnly, loadError: t.loadError, failed: t.failed } : t;
  });
  return { ...overview, tabs, steps, act: local.act };
}

function rawParts(s) {
  if (s.verb != null || s.target != null) return { verb: s.verb || '', target: s.target || '', rest: '' };
  return parseLabel(s.label);
}

// Display wording for stored verbs (old recordings read the same): a field click names the field, and a typed
// step says a value was typed, without copying it into the step.
export function stepParts(s) {
  const p = rawParts(s);
  if (p.verb === 'Typed in') return { ...p, verb: 'Typed a value in' };
  if (p.verb === 'Clicked into') {
    if (!p.target || /^an? (field|text field)$/i.test(p.target)) return { verb: 'Clicked', target: '', rest: '', text: 'Clicked a field' };
    return { verb: 'Clicked the', target: p.target, rest: 'field' };
  }
  return p;
}

// Display text without quotes: "Clicked Send", "Typed a value in Subject".
export function stepText(s) {
  if (s.kind === 'note') return noteHeadline(s);
  const p = stepParts(s);
  if (p.text) return p.text;
  if (!p.target) return (s.label || p.verb || '').trim();
  return [p.verb, p.target, p.rest].filter(Boolean).join(' ');
}

// A note (agent narration, kind 'note'): its title, else the start of its text.
export const NOTE_HEADLINE = 160;
export function noteHeadline(s) {
  const title = String(s.title || s.label || '').trim();
  if (title) return title;
  const text = String(s.text || '').replace(/\s+/g, ' ').trim();
  return !text ? 'Note' : text.length > NOTE_HEADLINE ? text.slice(0, NOTE_HEADLINE - 1).trimEnd() + '…' : text;
}

export function dedupeNavSteps(steps, windowMs = NAV_DEDUPE_MS) {
  const lastByTab = new Map();
  const out = [];
  for (const s of steps) {
    if (s.kind === 'nav' || s.kind === 'spa') {
      const prev = lastByTab.get(s.tabId);
      if (prev && s.ts - prev.ts <= windowMs && prev.documentId === s.documentId && prev.url === s.url) continue;
      lastByTab.set(s.tabId, s);
    }
    out.push(s);
  }
  return out;
}

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'image', 'hidden']);

// Collect ids of form fields that are not typed into (toggles, selects, buttons) from snapshot/mutation nodes.
function collectNonTextFields(node, out) {
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (!n) continue;
    if (n.type === 2 && n.tagName) {
      const tag = n.tagName.toLowerCase();
      const type = String((n.attributes && n.attributes.type) || '').toLowerCase();
      if (tag === 'select' || (tag === 'input' && NON_TEXT_INPUTS.has(type))) out.add(n.id);
    }
    if (n.childNodes) for (const c of n.childNodes) stack.push(c);
  }
}

function chunkEvents(c) {
  if (Array.isArray(c.events)) return c.events;
  if (typeof c.json === 'string') { try { return JSON.parse(c.json); } catch (e) { return []; } }
  return [];
}

function observedGaps(record) {
  if (!Array.isArray(record?.captureGaps)) return [];
  return record.captureGaps.filter(g => Number.isSafeInteger(g?.from) && g.from >= 0 &&
    (g.to === null || (Number.isSafeInteger(g.to) && g.to >= g.from)));
}

// Gaps of the whole recording, drawn on every lane: the browser or the computer stopped without warning (a gap
// step with no tab, written when an interrupted recording is restored), and a part that can no longer be read
// from disk (the session's damaged range).
function recordingGaps(steps, session) {
  const out = [];
  for (const s of steps) {
    if (s.tabId != null || s.kind !== 'gap' || typeof s.reason !== 'string') continue;
    const t0 = s.from ?? s.ts;
    out.push({ t0, t1: Math.max(t0, s.to ?? t0), kind: 'gap', reason: s.reason });
  }
  const dmg = session?.damaged;
  if (dmg && !dmg.all && Number.isFinite(dmg.from) && Number.isFinite(dmg.to) && dmg.to >= dmg.from) out.push({ t0: dmg.from, t1: dmg.to, kind: 'gap', reason: 'damaged' });
  return out;
}

function lifeSpans(steps, tabId, end, record, shared = []) {
  const spans = [];
  let open = null;
  for (const s of steps) {
    if (s.tabId !== tabId) continue;
    if ((s.kind === 'frozen' || s.kind === 'discarded') && !open) open = { t0: s.ts, kind: s.kind };
    else if ((s.kind === 'resumed' || s.kind === 'restored') && open) { spans.push({ t0: open.t0, t1: s.ts, kind: open.kind }); open = null; }
    else if (s.kind === 'gap') spans.push({
      t0: s.from ?? (s.ts - (s.durationMs || 0)), t1: s.to ?? (s.ts + (s.ms || 0)), kind: 'gap',
      ...(typeof s.reason === 'string' && { reason: s.reason }),
    });
  }
  if (open) spans.push({ t0: open.t0, t1: end, kind: open.kind });
  for (const { from, to } of observedGaps(record)) spans.push({ t0: from, t1: to ?? end, kind: 'interrupted', open: to === null });
  for (const g of shared) spans.push({ ...g, t1: Math.min(Math.max(g.t1, g.t0), Math.max(end, g.t0)) });
  return spans;
}

// A click the browser made itself, such as the one on Search after Enter in its field, is reported at 0,0: nobody knows
// where the pointer was, so it is not moved there.
export const hasPlace = (p) => p.x !== 0 || p.y !== 0;

// Which nodes stand inside a frame. The positions recorded there count from that frame's own corner, so they are only
// places on the page together with it. of(id) -> the ids of the <iframe> elements around the node, the nearest first.
export function frameScan() {
  const inside = new Map();
  const visit = (node, frames) => {
    if (!node) return;
    if (frames) inside.set(node.id, frames);
    for (const child of node.childNodes || []) visit(child, child?.type === 0 ? [node.id, ...(frames || [])] : frames);
  };
  return {
    see(e) {
      if (e.type === EV.FullSnapshot) { inside.clear(); visit(e.data?.node, null); }
      else if (e.type === EV.Incremental && e.data?.source === SRC.Mutation) for (const { parentId, node } of e.data.adds || []) {
        const around = inside.get(parentId), frames = node?.type === 0 ? [parentId, ...(around || [])] : around;
        if (frames) visit(node, frames);
      }
    },
    of: (id) => inside.get(id),
  };
}

export function buildSession(dump, opts = {}) {
  dump = settleDump(withoutHiddenChat(dump));
  const d = dump?.steps ? { ...dump, steps: replaySteps(dump.steps, dump.chunks).map(s => protectedStep(s, opts.studio)) } : dump || {};
  const trim = replayTrim(d.session);
  const relabel = opts.relabel || null; // optional (step) => label for nav/spa steps
  const meta = new Map((d.tabs || []).map((t) => [t.tabId, t]));
  const byTab = new Map();
  let badChunks = 0;
  for (const c of d.chunks || []) {
    if (!c || c.tabId == null) { badChunks++; continue; }
    if (!byTab.has(c.tabId)) byTab.set(c.tabId, []);
    byTab.get(c.tabId).push(c);
  }
  const chat = maskChat(chatOf(d.steps, trim, false, d.session), d.session);
  let allSteps = (d.steps || []).filter((s) => s && typeof s.ts === 'number' && inTrim(s.ts, trim) && !isChat(s) && !isTerm(s)).sort((a, b) => a.ts - b.ts);
  allSteps = dedupeNavSteps(allSteps);
  if (relabel) allSteps = allSteps.map((s) => ((s.kind === 'nav' || s.kind === 'spa') && s.url ? { ...s, label: relabel(s) || s.label } : s));

  const tabs = [];
  for (const [tabId, chunks] of byTab) {
    chunks.sort((a, b) => (a.t0 - b.t0) || ((a.seq || 0) - (b.seq || 0)));
    // Stylesheet text the recorder stored beside a page's events ('abx-style', shared/styles.js) goes into that
    // page's <link> nodes here, so every reader of the model replays styled pages and none loads anything.
    const byPage = new Map();
    for (const c of chunks) { const ce = chunkEvents(c); if (!ce.length && !Array.isArray(c.events)) badChunks++; if (!byPage.has(c.pageId)) byPage.set(c.pageId, []); for (const e of ce) byPage.get(c.pageId).push(e); }
    const events = [];
    for (const list of byPage.values()) for (const e of applyPageStyles(list)) events.push(e);
    events.sort((a, b) => a.timestamp - b.timestamp);
    const firstMeta = events.findIndex((e) => e.type === EV.Meta);
    if (firstMeta < 0) continue;
    const ev = events.slice(firstMeta);
    if (ev.length < 2 || !ev.some((e) => e.type === EV.FullSnapshot)) continue;
    const pages = new Map();
    for (const c of chunks) {
      const p = pages.get(c.pageId) || { t0: c.t0, t1: c.t1, pageId: c.pageId };
      p.t0 = Math.min(p.t0, c.t0); p.t1 = Math.max(p.t1, c.t1); pages.set(c.pageId, p);
    }
    const m = meta.get(tabId) || {};
    const firstUrl = (ev[0].data && ev[0].data.href) || m.url || '';
    const navs = allSteps.filter((s) => s.tabId === tabId && s.url).map((s) => ({ ts: s.ts, url: s.url, title: s.title || '' }));
    for (const e of ev) if (e.type === EV.Meta && e.data && e.data.href) navs.push({ ts: e.timestamp, url: e.data.href, title: '' });
    navs.sort((a, b) => a.ts - b.ts);
    const sizes = [];
    const clicks = [];
    const inputs = [];
    const rois = [];
    const changes = [];
    let interactions = 0, scrolls = 0;
    const nonText = new Set();
    for (const e of ev) {
      if (e.type === EV.FullSnapshot && e.data) collectNonTextFields(e.data.node, nonText);
      else if (e.type === EV.Incremental && e.data && e.data.source === SRC.Mutation && e.data.adds) for (const a of e.data.adds) collectNonTextFields(a.node, nonText);
    }
    const frames = frameScan();
    for (const e of ev) {
      frames.see(e);
      if (e.type === EV.Meta && e.data) sizes.push({ ts: e.timestamp, w: e.data.width || 1280, h: e.data.height || 800 });
      else if (e.type === EV.Custom && e.data && e.data.tag === 'abx-roi') { const r = e.data.payload || {}; if ([r.x, r.y, r.w, r.h].every(Number.isFinite)) rois.push({ ts: e.timestamp, x: r.x, y: r.y, w: r.w, h: r.h, grow: !!r.grow }); }
      else if (e.type === EV.Incremental && e.data) {
        const src = e.data.source;
        if (src === SRC.ViewportResize) sizes.push({ ts: e.timestamp, w: e.data.width, h: e.data.height });
        else if (src === SRC.MouseInteraction) {
          if (e.data.type === MI.Click || e.data.type === MI.DblClick || e.data.type === MI.TouchEnd) {
            if (typeof e.data.x === 'number') clicks.push({ ts: e.timestamp, ...(hasPlace(e.data) ? { x: e.data.x, y: e.data.y } : { x: null, y: null }), id: e.data.id, ...(frames.of(e.data.id) && { frames: frames.of(e.data.id) }) });
            interactions++;
          }
        } else if (src === SRC.Input) { if (!nonText.has(e.data.id)) inputs.push({ ts: e.timestamp, id: e.data.id }); changes.push({ ts: e.timestamp, id: e.data.id }); interactions++; }
        else if (src === SRC.Scroll) scrolls++;
      }
    }
    const tabSteps = allSteps.filter((s) => s.tabId === tabId);
    const stepInteractions = tabSteps.filter((s) => INTERACTION_KINDS.has(s.kind)).length;
    const url = m.url || firstUrl;
    tabs.push({
      tabId, events: ev, start: ev[0].timestamp, end: ev[ev.length - 1].timestamp,
      emptyReplay: !!d.session?.endedAt && verifiedEmptyLane(addLaneEvidence({}, ev)),
      spans: [...pages.values()].sort((a, b) => a.t0 - b.t0),
      title: m.title || '', firstUrl, url, name: siteName(firstUrl || url), host: hostOf(firstUrl || url),
      favicon: m.favicon || '', status: m.status || 'live', ...(m.agents && { agents: m.agents }), navs, sizes, clicks, inputs, rois, changes,
      ...(m.errorOnly === true && { errorOnly: true }), ...(m.loadError && { loadError: m.loadError }),
      ...(m.stylesMissing > 0 && { stylesMissing: m.stylesMissing, stylesMissingAt: m.stylesMissingAt || null }),
      ...(m.assetsMissing > 0 && { assetsMissing: m.assetsMissing }),
      interactions: interactions + stepInteractions + (scrolls > 3 ? 1 : 0),
      closedAt: (tabSteps.find((s) => s.kind === 'close') || {}).ts || null,
      life: [],
    });
  }
  // Screen and app lanes (video, core/screen-lane.js): one lane per source, never idle (he chose to add it).
  for (const lane of d.screens || []) { const t = screenLaneTab(lane, allSteps, trim, chat); if (t) tabs.push(t); }
  tabs.sort((a, b) => a.start - b.start);
  attachTabVideo(tabs, d.screens, trim);
  tabs.forEach((t, i) => { t.idx = i; t.idle = t.kind === 'screen' ? false : t.interactions === 0; });
  const tabIds = new Set(tabs.map((t) => t.tabId));
  allSteps = attachSessionMarkers(allSteps, tabs);
  const steps = dedupeRepeatSteps(allSteps.filter((s) => tabIds.has(s.tabId)));
  for (const t of tabs) if (t.kind !== 'screen') t.failed = failedSpans(t, steps);

  const act = [];
  for (const t of tabs) {
    for (const e of t.events) {
      if (!inTrim(e.timestamp, trim)) continue;
      // Weights say how strongly an event means "the work is happening here" (Director, core/director.js):
      // a step or an input outranks the scrolling, hovering and snapshots of whichever tab merely has focus.
      if (e.type === EV.FullSnapshot) act.push({ ts: e.timestamp, tabId: t.tabId, w: 0 });
      else if (e.type === EV.Incremental && e.data && ACT_W[e.data.source] != null) act.push({ ts: e.timestamp, tabId: t.tabId, w: ACT_W[e.data.source] });
    }
  }
  for (const s of steps) if (!MINOR_KINDS.has(s.kind) && s.kind !== 'note') act.push({ ts: s.ts, tabId: s.tabId, w: ACT_STEP });
  for (const t of tabs) if (t.kind === 'screen') for (const a of screenActivity(t.screen)) act.push(a);
  act.sort((a, b) => a.ts - b.ts);

  const accounting = accountTabs(d.tabs || [], tabs);
  const uncaptured = uncapturedTabs(d.tabs || [], tabs, trim, d.session);
  if (!tabs.length) {
    const terminals = terminalRows(d.steps, trim, chat), printed = terminals.terminals && terminalSpan(terminals.terminals, d.session)?.to;
    const { start, end } = hasTaskChat(chat) ? taskBounds(chat, chat[0].ts, chat.at(-1).ts, trim, d.session, { hold: opts.hold, steps: printed ? [{ ts: printed }] : [] }) : { start: 0, end: 0 };
    return { session: d.session || { name: 'Imported session' }, tabs, steps, act, chat, said: chat, ...modelAgents(d.session, tabs, meta), ...traceRows(d.steps, d.session, trim), ...terminals, start, end, playStart: start, accounting, badChunks, uncaptured, raw: d };
  }
  const terminals = terminalRows(d.steps, trim, chat);
  const bounds = taskBounds(chat, Math.min(...tabs.map(t => t.start)),
    Math.max(...tabs.map(shownUntil), steps.at(-1)?.ts ?? 0), trim, d.session, { tabs, ...terminals, steps, late: d.late, hold: opts.hold });
  const { start, end } = bounds;
  const shared = recordingGaps(allSteps, d.session);
  for (const t of tabs) {
    t.life = t.life.concat(lifeSpans(steps, t.tabId, end, meta.get(t.tabId), shared));
    t.opensLate = t.start - start > VEIL_THRESHOLD_MS;
    t.actTs = act.filter((a) => a.tabId === t.tabId && a.w >= 1).map((a) => a.ts);
    if (opts.density !== false) t.dens = t.kind === 'screen' ? screenDensity(t, steps, start, end) : activityDensity(t, steps, start, end);
  }
  const firstInteraction = act.find((a) => a.w >= 1 && a.ts > start + 50);
  const playStart = firstInteraction && !trim && !hasTaskChat(chat) && !tabs.some(automaticScreen) ? Math.max(start, firstInteraction.ts - LEAD_IN_MS) : start;
  const screenSteps = screenDirectorSteps(steps);
  const clock = playbackClock(bounds, chat, tabs, steps, d.session);
  return { session: d.session || { name: 'Imported session' }, tabs: holdScreens(tabs, clock), steps, act, ...clock, ...modelAgents(d.session, tabs, meta), ...traceRows(d.steps, d.session, trim), ...terminals, playStart, accounting, badChunks, screenSteps, uncaptured, raw: d };
}

function screenDirectorSteps(steps) {
  return steps.filter(s => s.tabId < 0 && (s.kind === 'away' || s.kind === 'back' || s.kind === 'marker' || s.kind === 'screen-end'));
}

// Tabs of the recording that were never recorded. With a reason (the recorder's tab row: status 'uncaptured' and
// an uncapturedReason) Studio's sources and the export dialog list them; there is nothing of them to play, so they
// are not lanes. The SOP lists every entry, also the ones with reason null: a tab the recorder could never attach
// to (status 'uncaptured' and no reason: Studio counts those as "could not start or resume capture"), and a page
// no extension can record in a tab the recording was given by name (status 'unsupported' in an agent recording of a
// tab, tabs or group). Content-free: site, reason and times.
export const UNCAPTURED_REASONS = Object.freeze({
  closed_early: 'Closed before recording could start',
  stopped_early: 'Recording stopped before this tab was recorded',
  // a tab on an Aside task's own list that the recording does not have (agent/aside-tabs.js)
  task_gone: 'Opened by the Aside task, not found among the open tabs',
  task_unsure: 'Opened by the Aside task, not told apart from another tab at the same address',
  task_held: 'Opened by the Aside task, held by another recording',
  task_late: 'Opened by the Aside task just before the recording stopped',
});
export function uncapturedTabs(tabRecords, builtTabs = [], trim = null, session = null) {
  const built = new Set(builtTabs.map((t) => t.tabId));
  const at = (r) => (Number.isFinite(r.firstSeen) ? r.firstSeen : Number.isFinite(r.closedAt) ? r.closedAt : 0);
  const named = !!session?.startedBy && ['tab', 'tabs', 'group'].includes(session.scope?.mode);
  const listed = (r) => r.status === 'uncaptured' || (r.status === 'unsupported' && named);
  return (tabRecords || [])
    .filter((r) => r && listed(r) && !built.has(r.tabId) && inTrim(at(r), trim))
    .map((r) => {
      const reason = r.status === 'uncaptured' && UNCAPTURED_REASONS[r.uncapturedReason] ? r.uncapturedReason : null;
      return { tabId: r.tabId, reason, label: reason ? UNCAPTURED_REASONS[reason] : null, at: at(r),
        closedAt: reason && Number.isFinite(r.closedAt) ? r.closedAt : null, url: originOf(r.url), name: siteName(r.url), host: hostOf(r.url) };
    })
    .sort((a, b) => a.at - b.at);
}

// How many registered tabs were captured, frozen, discarded, excluded...
export function accountTabs(tabRecords, builtTabs) {
  const captured = new Set(builtTabs.map((t) => t.tabId));
  const out = { registered: 0, captured: captured.size, frozen: 0, discarded: 0, excluded: 0, unsupported: 0, uncaptured: 0, empty: 0 };
  for (const r of tabRecords) {
    out.registered++;
    const gaps = observedGaps(r);
    if (gaps.length) (out.interruptions ??= []).push({ tabId: r.tabId, gaps });
    if (r.status === 'uncaptured' && UNCAPTURED_REASONS[r.uncapturedReason] && !captured.has(r.tabId)) {
      const key = r.uncapturedReason === 'closed_early' ? 'closedEarly' : r.uncapturedReason === 'stopped_early' ? 'stoppedEarly' : 'taskMissed';
      out[key] = (out[key] || 0) + 1;
      continue;
    }
    if (r.status === 'uncaptured') { out.uncaptured++; continue; }
    if (captured.has(r.tabId)) continue;
    if (r.status === 'frozen') out.frozen++;
    else if (r.status === 'discarded') out.discarded++;
    else if (r.status === 'excluded') out.excluded++;
    else if (r.status === 'unsupported') out.unsupported++;
    else out.empty++;
  }
  out.registered = Math.max(out.registered, captured.size);
  return out;
}

// Veil text for a tile at clock T (null when the tab is live).
export function veilAt(model, tab, T) {
  if (T > model.heldFrom) T = model.heldFrom; // the last picture is held as it is
  const start = tab.liveStart ?? tab.start, end = tab.liveEnd ?? tab.end;
  if (T < start && tab.opensLate) return { kind: 'before', at: start - model.start };
  if (tab.closedAt && T >= tab.closedAt && !(tab.closedAt >= model.heldTo - CLOSING_HOLD_MS)) return { kind: 'closed' }; // closed after the last thing to be seen: that is what is held
  for (const s of tab.life) if (T >= s.t0 && (T < s.t1 || (s.open && T === s.t1))) return s.reason ? { kind: s.kind, reason: s.reason } : { kind: s.kind };
  if (T > end + 1000 && !(model.browserEnd && tab.tabId === model.browserEnd.tabId && T <= model.end)) return { kind: 'idle' };
  return null;
}

export function urlAt(tab, T) {
  const i = upperBound(tab.navs, T) - 1;
  return i >= 0 ? tab.navs[i].url : tab.firstUrl || tab.url;
}

export function sizeAt(tab, T) {
  const i = upperBound(tab.sizes, T) - 1;
  const s = i >= 0 ? tab.sizes[i] : tab.sizes[0];
  return s ? { w: s.w, h: s.h } : { w: 1280, h: 800 };
}

// Typing spans per tab: consecutive input events on one field within holdMs merge.
// Typing pill spans: keystrokes in one field within mergeMs form one span. The pill clears tailMs after the
// last keystroke, or at once when typing moves to another field or the next click lands.
export function typingSpans(tab, steps, mergeMs = 1200, tailMs = 400) {
  const spans = [];
  const byId = new Map();
  for (const i of tab.inputs) {
    const cur = byId.get(i.id);
    if (cur && i.ts - cur.t1 <= mergeMs) cur.t1 = i.ts;
    else { const s = { t0: i.ts, t1: i.ts, id: i.id }; byId.set(i.id, s); spans.push(s); }
  }
  const typeSteps = steps.filter((s) => s.tabId === tab.tabId && s.kind === 'type');
  spans.sort((a, b) => a.t0 - b.t0);
  const clicks = tab.clicks || [];
  for (let k = 0; k < spans.length; k++) {
    const s = spans[k];
    let end = s.t1 + tailMs;
    if (spans[k + 1] && spans[k + 1].t0 > s.t1) end = Math.min(end, spans[k + 1].t0);
    const c = clicks[upperBound(clicks, s.t1)];
    if (c && c.ts < end) end = c.ts;
    s.t1 = Math.max(s.t1, end);
  }
  for (const s of spans) {
    let best = null;
    for (const st of typeSteps) if (st.ts <= s.t0 + 300 && st.ts >= s.t0 - 6000) best = st;
    if (best) s.t0 = Math.min(s.t0, best.ts);
    const target = best ? rawParts(best).target : '';
    s.label = target ? `Typing in ${target}` : 'Typing';
  }
  spans.sort((a, b) => a.t0 - b.t0);
  return spans;
}

// The region of interest recorded for an action at time t (a click at x,y, or typing): the nearest
// 'abx-roi' within the window, before or just after t, that contains the point when one is given.
export function roiFor(tab, t, x, y, windowMs = 1000) {
  const rois = (tab && tab.rois) || [];
  let best = null, bd = Infinity;
  for (const r of rois) {
    if (r.grow || r.ts < t - windowMs || r.ts > t + 300) continue;
    if (x != null && !(x >= r.x - 4 && x <= r.x + r.w + 4 && y >= r.y - 4 && y <= r.y + r.h + 4)) continue;
    const d = Math.abs(r.ts - t);
    if (d < bd) { best = r; bd = d; }
  }
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

// A container that grew within growMs after an action at t (recorded as a second 'abx-roi' with grow set),
// overlapping the action's own region: the camera follows it so an appended result stays in frame.
export function grownRoiAfter(tab, t, roi, growMs = 1500) {
  if (!roi) return null;
  for (const r of (tab && tab.rois) || []) {
    if (!r.grow || r.ts <= t || r.ts > t + growMs) continue;
    const ox = Math.min(r.x + r.w, roi.x + roi.w) - Math.max(r.x, roi.x), oy = Math.min(r.y + r.h, roi.y + roi.h) - Math.max(r.y, roi.y);
    if (ox > roi.w * 0.5 && oy > roi.h * 0.5) return { ts: r.ts, x: r.x, y: r.y, w: r.w, h: r.h };
  }
  return null;
}

export function dedupeRepeatSteps(steps) {
  const seen = new Set();
  return steps.filter((s) => {
    const identity = s.id == null ? s : `${s.tabId}:${s.id}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

// How many steps a recording has, wherever a number is said for it: Studio's head, the Library's card and an agent's
// `show`. It is what was done in the pages. Chat and terminal rows are not steps, a row that only keeps the books (a
// tab opened, a gap) is not counted, and a navigation that was reported twice is one. Studio counts its model
// (viewer.js renderMeta); this is the same count from the stored rows. session: for its trim.
export function countSteps(steps, session = null) {
  const trim = replayTrim(session);
  const rows = (Array.isArray(steps) ? steps : []).filter((s) => s && Number.isFinite(s.ts) && inTrim(s.ts, trim) && !isChat(s) && !isTerm(s)).sort((a, b) => a.ts - b.ts);
  return dedupeRepeatSteps(dedupeNavSteps(rows)).filter((s) => !isMinorStep(s)).length;
}

// Exports of private sites ("Blur all text on this site"): a model whose steps on those sites say only
// what kind of thing happened ("Clicked an item", "Typed in a field"), whose URLs there are reduced to the origin and
// whose titles there are dropped. isPrivate(url) -> bool. Other tabs and steps are the same objects as before.
const GENERIC = { click: ['Clicked', 'an item'], type: ['Typed in', 'a field'], select: ['Chose', 'an option'], toggle: ['Changed', 'a setting'], key: ['Pressed', 'a key'] };
function originOf(url) { try { const u = new URL(url); return u.origin + '/'; } catch (e) { return ''; } }
export function privateModel(model, isPrivate) {
  const byId = new Map(model.tabs.map((t) => [t.tabId, t]));
  const priv = (tab, ts, url) => !!isPrivate(url || (tab ? urlAt(tab, ts) : ''));
  let changed = false;
  const tabs = model.tabs.map((t) => {
    const anyPriv = [t.url, t.firstUrl, ...t.navs.map((n) => n.url)].some((u) => u && isPrivate(u));
    if (!anyPriv) return t;
    changed = true;
    const navs = t.navs.map((n) => (isPrivate(n.url) ? { ts: n.ts, url: originOf(n.url), title: '', urlPartial: true } : n));
    const tp = isPrivate(t.url || t.firstUrl);
    return { ...t, navs, title: tp ? '' : t.title, url: isPrivate(t.url) ? originOf(t.url) : t.url, firstUrl: isPrivate(t.firstUrl) ? originOf(t.firstUrl) : t.firstUrl,
      firstUrlPartial: isPrivate(t.firstUrl || t.url) };
  });
  const steps = model.steps.map((s) => {
    if (!priv(byId.get(s.tabId), s.ts, s.url)) return s;
    changed = true;
    const out = { ...s, context: '', title: '', url: s.url ? originOf(s.url) : s.url, urlPartial: true };
    const g = GENERIC[s.kind];
    if (g) { out.verb = g[0]; out.target = g[1]; out.label = g[0] + ' ' + g[1]; }
    else if (s.kind === 'nav' || s.kind === 'spa') { const h = hostOf(s.url || ''); out.verb = 'Went to'; out.target = h || 'a page'; out.label = 'Went to ' + (h || 'a page'); }
    return out;
  });
  const traceRows = model.traceRows?.map(row => {
    if (!row.trace?.sources) return row;
    const sources = row.trace.sources.map(s => {
      if (s.kind !== 'page' || !isPrivate(s.value)) return s;
      changed = true;
      return { ...s, value: originOf(s.value), partial: true };
    });
    return { ...row, trace: { ...row.trace, sources } };
  });
  return changed ? { ...model, tabs, steps, ...(traceRows && { traceRows }) } : model;
}
