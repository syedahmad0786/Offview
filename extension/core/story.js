// The director (docs/DIRECTOR.md): one story from the lanes of a recording. Pure: no DOM, no chrome, no
// clock and no randomness, so the same timeline gives the same cut. It reads the public media timeline
// (core/media-timeline.js) and returns an ordinary edit list (core/edit-list.js) with one reason per segment.
//   directStory(timeline, opts)            the default cut, no model involved
//   storyboard(timeline, opts)             the recording as an agent reads it: beats, waits, the proposed cut
//   applyDirection(direction, timeline)    an agent's (or the person's) changes, checked against the rules
// Every time is whole milliseconds from the start of the recording.
import { compileEdit, EDIT_LIMITS, shorten } from './edit-list.js';
import { fmtTime } from './format.js';
import { DIRECTION_MARKER } from './legacy.js';
import { changeParts, playWaits, withoutFailed } from './waits.js';
import { LEFT_MS, byWeight, framesMs, leftCard, leftNote, mostMs, mostThatFit } from './cut-budget.js';
import { hideHome, listBullets, saidText } from './aside-display.js';
import { asideTranscript, asideTurns, hasTaskChat, studioOnly, taskLabel } from './conversation.js';

export const STORY = Object.freeze({
  leadMs: 700, tailMs: 1500, // around each moment of work (the timeline's busy spans carry the same padding)
  stayMs: 4000,        // a lull shorter than this keeps the stage: the lane's work on both sides is one beat,
  yieldMs: 2000,       // unless the lull is at least this long and another lane starts working in it
  arriveMs: 1500,      // a page that finished loading is held this long, so the viewer sees where the action led
  minShotMs: 2000,     // a shorter beat is extended into its own lane's quiet time
  readMs: 3000,        // one shot of a page that was opened and read
  readTotalMs: 15000,  // at most this much of the cut is pages that were only read
  meanwhileMs: 1500,   // a beat that began this long before the shots before it ended was simultaneous work
  cardMs: 1200,        // the Meanwhile card
  fastMs: 1500,        // waits: 'fast' plays each wait in at most this long,
  fastMaxSpeed: 16,    // at no more than this speed
  loadMinMs: 300,      // a shorter load is not a wait
  boardChars: 21000,   // the storyboard as JSON stays under about 6,000 tokens
  whatSteps: 3, whatChars: 60, messageChars: 240, noteChars: 240,
});
const S = STORY;
const QUIET = new Set(['focus', 'open', 'close', 'frozen', 'resumed', 'discarded', 'restored', 'excluded', 'gap', 'scope', 'screen', 'screen-end', 'back', 'note', 'mark', 'marker', 'loaderror', 'uncaptured', 'chat', 'term']);
const WORK = new Set(['click', 'type', 'key', 'select', 'toggle']);
// auto: the walkthrough's one rule (core/waits.js): a wait where the page changes plays fast-forward, a wait where
// nothing changes is cut
export const WAITS = Object.freeze(['auto', 'cut', 'fast', 'keep']);
const RESTORABLE = ['copy', 'read_cap'];
const DEAD_TEXT = {
  screen: 'Screen and app lanes are not drawn in a walkthrough.',
  blank: 'The page stayed blank.',
  load_error: 'The page failed to load.',
  never_loaded: 'The tab never showed a page.',
  copy: (l) => 'The same address is already shown in lane ' + l.copyOf + '.',
  read_cap: 'Opened and read, with no click, scroll or typing. Left out because the walkthrough already shows ' + S.readTotalMs / 1000 + ' s of pages that were only read.',
  dropped: 'Left out by the direction.',
};

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
const str = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObj) : []);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// text made to fit: never cut inside a word (edit-list.js shorten)
// words for a picture: without the person's folder, then cut to length
const clip = (text, max) => shorten(hideHome(text), max);
const readMs = (text) => clamp(1500 + 45 * text.length, 2000, 6000);
// a turn of an Aside task: a glance at the transcript between page clips. The conversation panel beside every page
// clip carries the words, so the card is not held for reading (a held still picture is most of a frozen video).
const TURN_MAX_MS = 1900;
const turnMs = (text) => clamp(800 + 10 * text.length, 1200, TURN_MAX_MS);
// A wait plays only where a page in the cut visibly changes: each change with PART_LEAD before and PART_TAIL after.
// Changes closer than PART_JOIN are one part, whichever lanes they are on (core/waits.js changeParts); a wait whose parts need more than PART_BUDGET of video joins them more coarsely; a part shorter than
// PART_MIN (a sliver before a cut) is not played. Still time is cut.
const PART_LEAD = 500, PART_TAIL = 1000, PART_JOIN = 2500, PART_BUDGET = 12000, PART_MS = 1500, PART_MIN = 800;
const noteMs = (length) => clamp(2500 + 25 * length, 2500, 6000);
// the opening card: the task's name with the request under it
const OPEN_MS = 3000;
const secs = (ms) => Math.round(ms / 100) / 10 + ' s';
const byStart = (a, b) => a.from - b.from || a.lane - b.lane;

function read(t) {
  const durationMs = Math.max(0, num(t?.durationMs));
  const within = (v) => clamp(num(v), 0, durationMs);
  const span = (x) => ({ lane: num(x.lane), from: within(x.fromMs), to: within(x.toMs) });
  const lanes = list(t?.lanes).map((l) => ({ lane: num(l.lane), kind: str(l.kind) || 'page', site: str(l.site) || 'Lane ' + num(l.lane), from: within(l.fromMs), to: within(l.openToMs ?? l.toMs ?? durationMs),
    first: within(l.firstPageMs ?? l.fromMs), viewable: l.viewable === true, flags: Array.isArray(l.flags) ? l.flags.map(String) : [], copyOf: num(l.copyOf) || null,
    failed: list(l.failed).map((x) => ({ from: within(x.fromMs), to: within(x.toMs) })) }));
  const byLane = new Map(lanes.map((l) => [l.lane, l]));
  const steps = list(t?.steps).map((s) => ({ t: within(s.t), lane: num(s.lane), kind: str(s.kind), text: str(s.text) })).filter((s) => !QUIET.has(s.kind)).sort((a, b) => a.t - b.t);
  // a timeline from before the director has no busy spans: the steps give them
  let busy = Array.isArray(t?.busy) ? list(t.busy).map(span) : steps.filter((s) => byLane.has(s.lane) && (WORK.has(s.kind) || ((s.kind === 'nav' || s.kind === 'spa') && s.t > byLane.get(s.lane).first + 50)))
    .map((s) => ({ lane: s.lane, from: Math.max(byLane.get(s.lane).first, s.t - S.leadMs), to: Math.min(byLane.get(s.lane).to, s.t + S.tailMs) }));
  busy = busy.filter((x) => x.to > x.from).sort(byStart);
  return {
    durationMs, lanes, byLane, steps, busy, ending: t?.ending, keep: Array.isArray(t?.keep) ? t.keep : [],
    notes: list(t?.notes).map((n) => ({ t: within(n.t), lane: num(n.lane) || null, title: str(n.title), text: str(n.text) })).sort((a, b) => a.t - b.t),
    marks: list(t?.marks).map((m) => ({ t: within(m.t), lane: num(m.lane) || null, text: str(m.label) })).filter((m) => m.text).sort((a, b) => a.t - b.t),
    gaps: list(t?.gaps).map(span), loads: list(t?.loads).map(span).filter((x) => x.to - x.from >= S.loadMinMs),
    // where a lane's page visibly changed (only a timeline that was scanned for it has this)
    changing: list(t?.changing).map(span),
    taskLabel: hasTaskChat(t?.conversation) ? taskLabel(t.conversation) : null,
    chat: list(t?.chatInVideo === false ? [] : t?.conversation).map((m) => ({ t: within(m.t), role: m.role === 'person' ? 'person' : 'agent', intent: str(m.intent || m.kind), text: str(m.role === 'person' ? m.text : listBullets(m.text)),
      ...(m.task ? { task: m.task } : {}), ...(m.inferred ? { inferred: true } : {}) })).filter((m) => m.text && !studioOnly(m)).sort((a, b) => a.t - b.t),
  };
}

const isTask = (n) => /^task$/i.test(n.title);
const isResult = (n) => /^result$/i.test(n.title);
const name = (l) => 'lane ' + l.lane + ' (' + l.site + ')';
const Name = (l) => 'L' + name(l).slice(1);

// What each lane is to the story, and the beats: the stretches of work, in start order, numbered b1, b2, …
function plan(tl) {
  const roles = new Map();
  const tied = new Map();   // lane -> the first time a note or mark names it
  for (const x of [...tl.notes, ...tl.marks]) if (x.lane && !tied.has(x.lane)) tied.set(x.lane, x.t);
  const dead = (l, reason) => roles.set(l.lane, { role: 'dead', reason, text: typeof DEAD_TEXT[reason] === 'function' ? DEAD_TEXT[reason](l) : DEAD_TEXT[reason] });
  let reads = 0;
  for (const l of tl.lanes) {
    if (l.kind === 'conversation') roles.set(l.lane, { role: 'conversation' });
    else if (l.kind === 'screen') dead(l, 'screen');
    else if (l.flags.includes('blank')) dead(l, 'blank');
    else if (l.flags.includes('load_error')) dead(l, 'load_error');
    else if (!l.viewable || l.to - l.first < 500) dead(l, 'never_loaded');
    else if (tl.busy.some((b) => b.lane === l.lane)) roles.set(l.lane, { role: 'work' });
    else if (tied.has(l.lane)) roles.set(l.lane, { role: 'read', tied: true });
    else if (l.copyOf && tl.byLane.get(l.copyOf)?.viewable) dead(l, 'copy');
    else if ((reads += S.readMs) <= S.readTotalMs) roles.set(l.lane, { role: 'read' });
    else dead(l, 'read_cap');
  }
  const beats = [];
  // every working lane's windows of work first: whether a lull keeps the stage depends on the other lanes
  const windowsOf = new Map();
  for (const l of tl.lanes) {
    if (roles.get(l.lane).role !== 'work') continue;
    const windows = tl.busy.filter((b) => b.lane === l.lane).map((b) => ({ lane: l.lane, from: Math.max(b.from, l.first), to: Math.min(b.to, l.to) }));
    // the page a navigation led to, held once it is drawn (the lane's first page is where its first beat starts anyway)
    for (const load of tl.loads) if (load.lane === l.lane && load.from > l.first + 50) windows.push({ lane: l.lane, from: load.to, to: Math.min(l.to, load.to + S.arriveMs) });
    windowsOf.set(l.lane, windows.filter((w) => w.to > w.from).sort((a, b) => a.from - b.from));
  }
  const starts = [...windowsOf.values()].flat();
  const yields = (lane, from, to) => to - from >= S.yieldMs && starts.some((w) => w.lane !== lane && w.from >= from && w.from < to);
  for (const l of tl.lanes) {
    const r = roles.get(l.lane);
    if (r.role === 'work') {
      const mine = [];
      for (const w of windowsOf.get(l.lane)) {
        const last = mine.at(-1);
        if (last && w.from - last.to < S.stayMs && !yields(l.lane, last.to, w.from)) last.to = Math.max(last.to, w.to); else mine.push({ lane: l.lane, kind: 'work', from: w.from, to: w.to });
      }
      for (const [i, b] of mine.entries()) {
        if (b.to - b.from >= S.minShotMs) continue;
        b.to = Math.min(b.from + S.minShotMs, mine[i + 1]?.from ?? l.to, l.to);
        if (b.to - b.from < S.minShotMs) b.from = Math.max(b.to - S.minShotMs, mine[i - 1]?.to ?? l.first, l.first);
      }
      for (const [i, b] of mine.entries()) {
        const until = mine[i + 1]?.from ?? null;
        if (until == null) b.then = { wait: 'end', ms: 0 };
        else {
          const waits = (x) => x.lane === l.lane && x.from < until && x.to > b.to;
          b.then = { wait: tl.loads.some(waits) ? 'load' : tl.gaps.some(waits) ? 'gap' : 'idle', ms: until - b.to };
        }
        beats.push(b);
      }
    } else if (r.role === 'read' || RESTORABLE.includes(r.reason)) {
      // a tab nobody acted on is shown where its page first changes after it was drawn (work done in the background)
      const change = tl.changing.find((c) => c.lane === l.lane && c.from > l.first + 1000 && c.from < l.to - 500);
      const at = r.tied ? tied.get(l.lane) : change ? change.from : null;
      const from = at != null ? clamp(at - S.leadMs, l.first, Math.max(l.first, l.to - S.readMs)) : l.first;
      beats.push({ lane: l.lane, kind: 'read', from, to: Math.min(l.to, from + S.readMs), then: { wait: 'end', ms: 0 }, ...(r.role === 'dead' ? { dead: true } : {}) });
    }
  }
  beats.sort(byStart);
  beats.forEach((b, i) => {
    b.id = 'b' + (i + 1);
    b.steps = tl.steps.filter((s) => s.lane === b.lane && s.t >= b.from && s.t < b.to);
  });
  for (const b of beats) b.parallel = b.dead ? [] : beats.filter((o) => o !== b && !o.dead && o.lane !== b.lane && o.from < b.to - S.meanwhileMs && o.to > b.from + S.meanwhileMs).map((o) => o.id);
  const messages = tl.chat.map((m, i) => ({ id: 'm' + (i + 1), ...m }));
  return { roles, beats, messages, byId: new Map(beats.map((b) => [b.id, b])) };
}

// One conversation message in the cut: a card with its text (the conversation lane itself when a timeline can draw
// it). The panel beside the page clips shows the conversation the rest of the time.
function sayItem(tl, m, title, reason = null) {
  const convo = tl.lanes.find((l) => l.kind === 'conversation' && l.viewable);
  const who = (m.role === 'person' ? 'The person' : 'The agent') + ' wrote this at ' + fmtTime(m.t) + '.';
  const to = Math.min(tl.durationMs, m.t + readMs(m.text));
  if (convo && to > m.t) return { clip: { from: m.t, to, lane: convo.lane }, why: reason || { code: 'conversation', text: who }, message: m.id };
  const text = saidText(m); // a card draws plain text: an answer's **bold** would show as asterisks
  return { card: { title, text: clip(text, EDIT_LIMITS.maxCardText), ms: readMs(text) }, why: reason || { code: 'conversation', text: who }, message: m.id };
}

// The cards, conversation moments and captions the default story adds around the beats. panel: the conversation is
// drawn beside the page clips, so what the agent said is not also a caption over the page.
function narration(tl, p, panel = true) {
  const aside = tl.taskLabel && panel && p.messages.length > 0;
  const task = tl.notes.find(isTask) || null, result = tl.notes.findLast(isResult) || null;
  const person = p.messages.filter((m) => m.role === 'person');
  const ask = person.find((m) => m.intent === 'instruction') || person[0] || null;
  const answer = p.messages.findLast((m) => m.role === 'agent' && m.intent === 'result') || null;
  const nativeAsk = aside && !!ask?.task;
  const title = task?.text && !nativeAsk && (!aside || task.text === ask?.text) ? { text: clip(task.text, EDIT_LIMITS.maxText) } : null;
  const turn = m => ({ t: m.t, card: { title: tl.taskLabel, asideAt: m.t, ms: turnMs(m.text) },
    why: { code: 'conversation', text: tl.taskLabel + ' at ' + fmtTime(m.t) + '.' }, message: m.id });
  const opening = ask && !(title && ask.text === task.text) ? aside ? turn(ask) : sayItem(tl, ask, 'The request') : null;
  const turns = aside ? asideTurns(p.messages).filter(m => m !== ask).map(turn)
    : person.filter((m) => m !== ask).map((m) => ({ t: m.t, ...sayItem(tl, m, 'The person') }));
  const linked = aside && p.messages.some(m => m.task);
  // between the beats, at their time: chapter notes and what the person said later
  const between = [
    ...tl.notes.filter((n) => n.title && (aside ? !((title || nativeAsk) && n === task) && !(linked && isResult(n)) : !isTask(n) && !isResult(n))).map((n) => ({ t: n.t, lane: n.lane, card: { title: clip(n.title, EDIT_LIMITS.maxText), ...(n.text ? { text: clip(n.text, EDIT_LIMITS.maxCardText) } : {}), ms: noteMs(n.title.length + n.text.length) }, why: { code: 'chapter', text: 'A note written at ' + fmtTime(n.t) + '.' }, note: n.t })),
    ...turns,
  ].sort((a, b) => a.t - b.t);
  const closing = result?.text ? { card: { title: 'Result', text: clip(result.text, EDIT_LIMITS.maxCardText), ms: noteMs(result.text.length) }, why: { code: 'closing', text: 'The result note written at ' + fmtTime(result.t) + '.' }, note: result.t }
    : answer ? sayItem(tl, answer, 'Result') : null;
  const captions = [
    ...tl.notes.filter((n) => !n.title && n.text).map((n) => ({ t: n.t, lane: n.lane, text: n.text })),
    ...tl.marks.map((m) => ({ t: m.t, lane: m.lane, text: m.text })),
    ...(panel || tl.taskLabel ? [] : p.messages.filter((m) => m.role === 'agent' && m !== answer).map((m) => ({ t: m.t, lane: null, text: m.text }))),
  ];
  // A recording with a name opens on it: the name large and the request under it on one card for three seconds, where
  // the request alone would have been a card of words for up to six. A Task note that gives the title keeps it, and
  // so does a request that is shown as a moment of the conversation.
  const named = !title && tl.name && opening?.card ? { text: clip(tl.name, EDIT_LIMITS.maxText), subtitle: clip(ask.text, EDIT_LIMITS.maxText), ms: OPEN_MS } : null;
  return { title: named || title, titleNote: title ? task.t : null, titleMessage: named ? ask.id : null, opening: named ? null : opening, between,
    closing: aside ? nativeAsk ? null : turns.at(-1) : closing, captions, aside };
}

const sharedFrameMs = 200;
function nextSharedFrame(from, t, speed) {
  const grid = sharedFrameMs * speed;
  return from + Math.ceil((t - from) / grid) * grid;
}

function chapterBreak(tl, b, note, speed, previous) {
  if (!note?.lane || note.lane !== b.lane || note.t <= b.from || note.t >= b.to || b.kind !== 'work') return null;
  const before = b.steps.findLast(s => s.t <= note.t && WORK.has(s.kind)) || previous;
  const after = b.steps.find(s => s.t > note.t && WORK.has(s.kind));
  if (!before || before.t === note.t || !after) return null;
  if (tl.steps.some(s => s.lane !== b.lane && s.t >= before.t && s.t <= after.t && WORK.has(s.kind))) return null;
  const at = nextSharedFrame(b.from, note.t, speed);
  return at < after.t ? at : null;
}

// The cards between the beats that a part of the cut (entries a to b) owns. A card is placed before the first beat
// that starts after it, so it belongs to the part with that beat; the last part also has the cards after every beat.
// Parts that follow each other therefore show every card once, and the same part always has the same cards.
function cardsOf(between, entries, a, b) {
  const before = entries.slice(0, a).findLast((e) => e.beat), after = entries.slice(b + 1).some((e) => e.beat);
  const lo = before ? before.beat.from : -Infinity, hi = after ? entries.slice(a, b + 1).findLast((e) => e.beat).beat.from : Infinity;
  return between.filter((x) => x.t > lo && x.t <= hi);
}

// The parts of a wait (w: { from, to, lane }) that play: where a lane of the cut visibly changes and no beat of that
// lane already shows the time. The lane the wait is on goes first when two lanes change at once.
function waitParts(tl, w, lanes, worked) {
  const partsAt = (join) => {
    const all = [];
    for (const c of tl.changing) {
      const l = tl.byLane.get(c.lane);
      // (a lane's first page being drawn is its own beat's start, not a change to wait through)
      if (!l || !lanes.has(c.lane) || c.to <= w.from || c.from >= w.to || c.to <= l.first + 50) continue;
      const a = Math.max(w.from, l.first, c.from - PART_LEAD), b = Math.min(w.to, l.to, c.to + PART_TAIL);
      if (b > a && !worked(c.lane, a, b)) all.push({ lane: c.lane, from: a, to: b });
    }
    return changeParts(all, { lane: w.lane, join, minMs: PART_MIN, fits: (lane, from, to) => {
      const l = tl.byLane.get(lane);
      return from >= l.first && to <= l.to && !worked(lane, from, to);
    } });
  };
  let join = PART_JOIN, out = partsAt(join);
  while (out.length * PART_MS > PART_BUDGET && join < w.to - w.from) out = partsAt(join *= 2);
  return out;
}

// Turns an ordered list of entries ({ beat } | { card, why } | { clip, why }) into an edit list with one reason per
// segment. narrate: the default story's own cards, conversation moments and captions.
// beats: every beat of the recording (the plan's), so a wait never shows work that is not in the cut.
function assemble(tl, entries, options = {}) {
  const { waits = 'auto', camera = 'auto', panel = true, title = null, closing = null, by = null, narrate = null,
    beats = [], sequence = false, speed = 1, maxBreaks = EDIT_LIMITS.maxSegments, left = null } = options;
  const segments = [], why = [], shots = [], captions = [...(narrate?.captions || [])];
  const push = (segment, reason, extra = {}) => { segments.push(segment); why.push(by && !reason.by ? { ...reason, by } : reason); shots.push(extra); };
  // (a card's shot says where its words came from: a conversation message, or a note by its time)
  const place = (x) => push(x.clip || { card: x.card }, x.why, x.message ? { message: x.message } : x.note != null ? { note: x.note } : {});
  const later = (i, lane) => entries.slice(i + 1).some((e) => e.beat && e.beat.lane === lane);
  const changes = (lane, from, to) => tl.changing.some((c) => c.lane === lane && c.to > from && c.from < to);
  // A wait is time in which its lane has no beat at all. A beat left out of the cut (dropped by a direction, or
  // past the part this cut holds) is work, not waiting: time that holds one is cut, never played.
  const works = (lane, from, to, a, b) => beats.some((x) => x !== a && x !== b && x.lane === lane && x.to > from && x.from < to);
  // a wait held for the walkthrough's rule (waits: 'auto'), put before the cards that lead the next beat. It is
  // decided for all waits together once the cut is laid out: the rule has one budget for the whole video.
  const hold = (at, w) => {
    for (const [list, x] of [[segments, { from: w.from, to: w.to, lane: w.lane }], [why, by ? { code: 'wait', text: '', by } : { code: 'wait', text: '' }], [shots, {}]]) list.splice(at, 0, x);
    pending.push({ at, ...w });
    return pending.at(-1);
  };
  let prev = null, hw = 0, parallel = false;
  const shown = new Set(), pending = [];
  const between = narrate ? [...narrate.between] : [];
  let breaks = 0;
  const singleFull = waits === 'keep' && !sequence && !narrate?.aside && tl.lanes.filter(l => l.kind === 'page').length === 1;
  if (narrate?.opening) place(narrate.opening);
  entries.forEach((e, i) => {
    if (!e.beat) {
      place(e);
      if (e.clip) prev = null;
      return;
    }
    const b = e.beat, l = tl.byLane.get(b.lane);
    const continuous = singleFull && b.kind === 'work' && prev?.lane === b.lane && prev.to < b.from &&
      prev.then?.ms === b.from - prev.to && segments.at(-1)?.lane === b.lane &&
      !tl.gaps.some(g => g.lane === b.lane && g.to > prev.to && g.from < b.from);
    const at0 = segments.length; // a wait before this beat plays before the cards that lead it
    const boundary = narrate?.aside ? b.steps[0]?.t ?? b.from : b.from;
    while (!continuous && between.length && between[0].t <= boundary) place(between.shift());
    let held = null;
    const caught = b.from >= hw - S.meanwhileMs;
    if (caught) parallel = false;
    let reason;
    if (b.kind === 'read') {
      reason = { code: 'read', text: 'Recording started on ' + name(l) + ' at ' + fmtTime(l.from) + '. No click, scroll or typing was recorded. It is shown once for ' + secs(b.to - b.from) + (caught ? '.' : ', after the work it overlapped.') };
      // the pages that changed before it are played as a wait first, as before a cut to a working tab
      const last = segments[at0 - 1], from = prev ? Math.max(prev.to, hw) : Infinity;
      if (waits === 'auto' && caught && b.from > from && last && !last.card) {
        held = hold(at0, { from, to: b.from, lane: prev.lane, name: Name(tl.byLane.get(prev.lane)), what: prev.then?.wait === 'load' ? 'waiting for a page' : 'with nothing happening', before: null });
      }
    } else if (!prev) {
      reason = shown.size ? { code: 'handoff', text: Name(l) + ' is next: its work starts at ' + fmtTime(b.from) + '.' }
        : { code: 'open', text: 'The walkthrough starts where the work starts: ' + name(l) + ' at ' + fmtTime(b.from) + '.' };
    } else if (prev.lane === b.lane && b.from >= prev.to) {
      const gap = b.from - prev.to;
      const what = prev.then?.wait === 'load' ? 'waiting for a page' : prev.then?.wait === 'gap' ? 'with no capture' : prev.then?.wait === 'work' ? 'more work, left out to be no longer than the recording' : 'with nothing happening';
      const before = Name(l) + ' keeps working at ' + fmtTime(b.from) + '. The ' + secs(gap) + ' before it (' + what + ') ';
      reason = { code: 'continue', text: before + (waits === 'cut' || waits === 'auto' ? 'are cut.' : waits === 'fast' ? 'play fast.' : 'are kept.') };
      if (continuous) {
        let from = prev.to;
        const keepUntil = to => {
          if (to <= from) return;
          push({ from, to, lane: b.lane }, { code: 'wait', text: Name(l) + ' waits ' + what + ' from ' + fmtTime(from) + ' to ' + fmtTime(to) + '.' });
          from = to;
        };
        while (between.length && between[0].t <= b.from) {
          const card = between.shift();
          if (card.t > from) {
            const at = card.lane === b.lane && breaks < maxBreaks ? Math.min(b.from, nextSharedFrame(prev.to, card.t, speed)) : b.from;
            if (at < b.from) breaks++;
            keepUntil(at);
          }
          place(card);
        }
        keepUntil(b.from);
      } else if (gap > 0 && waits === 'auto' && at0 && !segments[at0 - 1].card && !works(b.lane, prev.to, b.from, prev, b) && Math.max(prev.to, hw) < b.from) held = hold(at0, { from: Math.max(prev.to, hw), to: b.from, lane: b.lane, name: Name(l), what, before });
      else if (gap > 0 && waits !== 'cut' && waits !== 'auto' && segments.length && !segments.at(-1).card) {
        const speed = waits === 'fast' ? clamp(Math.ceil(gap / S.fastMs * 4) / 4, 1, S.fastMaxSpeed) : 1;
        const from = waits === 'fast' ? Math.max(prev.to, b.from - S.fastMs * speed) : prev.to;
        push({ from, to: b.from, lane: b.lane, ...(speed !== 1 ? { speed } : {}) }, { code: 'wait', text: Name(l) + ' waits ' + what + ' from ' + fmtTime(prev.to) + ' to ' + fmtTime(b.from) + (speed !== 1 ? ', played at ' + speed + '×.' : '.') });
      }
    } else {
      const pl = tl.byLane.get(prev.lane);
      if (!caught) {
        reason = { code: 'meanwhile', text: Name(l) + ' worked from ' + fmtTime(b.from) + ' to ' + fmtTime(b.to) + ' while ' + name(pl) + ' was on screen (' + fmtTime(prev.from) + ' to ' + fmtTime(prev.to) + '), so it is shown after it.' };
        if (!parallel && !(segments.length && segments.at(-1).card)) {
          // one card for the whole stretch of parallel work: count the lanes it brings in
          const others = new Set();
          let mark = hw;
          for (const n of entries.slice(i)) {
            if (!n.beat || n.beat.from >= mark - S.meanwhileMs) break;
            if (n.beat.kind !== 'read') others.add(n.beat.lane);
            mark = Math.max(mark, n.beat.to);
          }
          others.delete(prev.lane);
          // "in en.wikipedia.org" tells nothing when the shot before was on that site too: then it is another tab of it
          push({ card: { title: 'Meanwhile', text: others.size > 1 ? 'in ' + others.size + ' other tabs' : l.site === pl.site ? 'in another ' + l.site + ' tab' : 'in ' + l.site, ms: S.cardMs } },
            { code: 'meanwhile-card', text: (others.size > 1 ? 'The next shots happened' : 'The next shot happened') + ' at the same time as the work before.' });
        }
        parallel = true;
      } else if (shown.has(b.lane)) reason = { code: 'return', text: 'Back to ' + name(l) + ': its next work starts at ' + fmtTime(b.from) + ', the earliest left.' };
      else if (later(i, prev.lane)) {
        const w = prev.then || { wait: 'idle', ms: 0 };
        reason = { code: 'cutaway', text: Name(pl) + (w.wait === 'load' ? ' waits for a page' : w.wait === 'work' ? ' goes on working' : ' has nothing happening') + ' from ' + fmtTime(prev.to) + ' to ' + fmtTime(prev.to + w.ms) + '. ' + Name(l) + ' starts working at ' + fmtTime(b.from) + '.' };
      } else reason = { code: 'handoff', text: Name(pl) + ' has no work left. ' + Name(l) + ' starts at ' + fmtTime(b.from) + '.' };
      // The wait before a cut to another tab follows the same rule: time in which no tab works plays fast when the
      // page on screen changes in it, or else when the page the cut goes to does (it is still loading); a wait
      // where neither changes is cut. Only right after the clip of the work before, and only time not yet shown.
      // (the parts of it a page changes in, on the tab on screen or the tab that changes: core/story.js waitParts)
      const last = segments[at0 - 1], from = Math.max(prev.to, hw);
      if (waits === 'auto' && caught && b.from > from && last && !last.card) {
        held = hold(at0, { from, to: b.from, lane: pl.lane, name: Name(pl), what: prev.then?.wait === 'load' ? 'waiting for a page' : 'with nothing happening', before: null });
      }
    }
    // another tab chosen for the time of this beat: the beat keeps its place in the story, the picture is the other tab's
    const other = e.show ? tl.byLane.get(e.show) : null;
    if (other) reason = { code: 'show', text: Name(other) + ' is shown from ' + fmtTime(b.from) + ' to ' + fmtTime(b.to) + ', in place of ' + name(l) + ', which worked then.' };
    const on = other ? other.lane : b.lane;
    if (held) held.next = segments.length;
    let from = b.from, shot = { ...(e.more ? {} : { beat: b.id }), ...(other ? { show: on } : {}) };
    while (breaks < maxBreaks && !other && !narrate?.aside && between.length) {
      const at = chapterBreak(tl, b, between[0], speed, continuous && prev.steps.at(-1));
      if (at == null) break;
      if (at > from) {
        push({ from, to: at, lane: on }, reason, shot);
        breaks++;
      }
      place(between.shift());
      from = at;
      reason = { code: 'continue', text: Name(l) + ' continues after the note.' };
      shot = {};
    }
    push({ from, to: b.to, lane: on, ...(e.speed ? { speed: e.speed } : {}) }, reason, shot);
    if (e.caption) captions.push({ t: Math.min(b.to - 1, b.from + 300), lane: on, text: e.caption });
    shown.add(b.lane);
    hw = Math.max(hw, b.to);
    if (b.kind !== 'read') prev = b;
  });
  const final = !sequence && finalChange(tl, entries.at(-1), beats);
  if (final?.changedAt != null) Object.assign(why.at(-1), { ending: true, changedAt: final.changedAt });
  else if (final) {
    while (between.length && between[0].t <= final.from) place(between.shift());
    const name = Name(tl.byLane.get(final.lane));
    if (waits === 'keep') final.from = prev.to;
    else if (waits === 'auto' && prev.to < final.from && changes(final.lane, prev.to, final.from)) {
      hold(segments.length, { from: prev.to, to: final.from, lane: final.lane, name, what: 'for the last page change' });
    }
    push(final, { code: 'page-change', ending: true, text: name + ' changed after the last action. The walkthrough shows its final recorded state.' });
  }
  for (const x of between) place(x);
  const end = closing || narrate?.closing || null;
  if (left) place(left);
  if (end && !(narrate?.aside && end.message && shots.at(-1)?.message === end.message)) place(end);
  // waits: 'auto'. A wait plays the stretches in which a page in the cut changes, fast-forward; still time is cut.
  // only lanes this cut shows (a dropped lane, or one a direction replaced, never comes back through a wait)
  const inCut = new Set(entries.filter((e) => e.beat).map((e) => e.show ?? e.beat.lane));
  const parts = pending.map((w) => waitParts(tl, w, inCut, (lane, a, b) => works(lane, a, b, null, null)));
  const flat = parts.flat();
  const played = playWaits(flat, () => true);
  let first = flat.length;
  for (let k = pending.length - 1; k >= 0; k--) {
    const w = pending[k];
    first -= parts[k].length;
    const shown = parts[k].map((part, i) => ({ part, p: played[first + i] })).filter((x) => x.p);
    if (!shown.length) {
      if (w.before) why[w.next].text = w.before + 'are cut: nothing on the page changes.';
      for (const list of [segments, why, shots]) list.splice(w.at, 1);
      continue;
    }
    const fast = shown.some((x) => (x.p.rate || 1) > 1 + 1e-9);
    if (w.before) why[w.next].text = w.before + (fast ? 'play fast: the page changes.' : 'are kept: the page changes.');
    const segs = [], whys = [];
    for (const { part, p } of shown) {
      const speed = Math.round((p.rate || 1) * 100) / 100, from = Math.round(p.from);
      const name = part.lane === w.lane ? w.name : Name(tl.byLane.get(part.lane));
      segs.push({ from, to: part.to, lane: part.lane, ...(speed !== 1 ? { speed } : {}) });
      whys.push({ ...why[w.at], ...(part.changed.length > 1 ? { changed: part.changed } : {}), text: (part.lane === w.lane ? name + ' waits ' + w.what : name + ' changes while no tab is worked on') + ' from ' + fmtTime(part.from) + ' to ' + fmtTime(part.to) +
        (part.lane === w.lane ? ' while its page changes' : '') + (speed !== 1 ? ', played at ' + speed + '×' : '') + (from > part.from ? ' (the last ' + secs(part.to - from) + '; the ' + secs(from - part.from) + ' before are cut).' : '.') +
        (part.changed.length > 1 ? ' Pages changed then in lanes ' + part.changed.join(', ') + '.' : '') });
    }
    segments.splice(w.at, 1, ...segs);
    why.splice(w.at, 1, ...whys);
    shots.splice(w.at, 1, ...segs.map(() => ({})));
  }
  // a page that failed to load stays out, unless it is all there is to show or a direction asked for this very clip
  const loaded = segments.map((s, i) => (s.card || why[i].code === 'clip' ? [s] : withoutFailed(s, tl.byLane.get(s.lane)?.failed)));
  if (loaded.some((p) => p.some((s) => !s.card))) {
    for (let i = segments.length - 1; i >= 0; i--) {
      const [first, ...rest] = loaded[i], s = segments[i], reason = why[i], shot = shots[i];
      if (first === s) continue;
      const left = { ...reason, text: reason.text + ' The time in which its page had failed to load is left out.' };
      const on = rest.map(() => ({ ...(reason.by ? { by: reason.by } : {}), code: 'continue', text: Name(tl.byLane.get(s.lane)) + ' continues after the page that failed to load.' }));
      segments.splice(i, 1, ...loaded[i]);
      why.splice(i, 1, ...(first ? [left, ...on] : []));
      shots.splice(i, 1, ...(first ? [shot, ...rest.map(() => ({}))] : [])); // a beat is named once, by its first clip
    }
  }
  // two transcript cards of the same moment draw the same picture: one card for both
  for (let i = segments.length - 1; i > 0; i--) {
    const a = segments[i - 1].card, b = segments[i].card;
    if (a?.asideAt == null || b?.asideAt !== a.asideAt) continue;
    a.ms = TURN_MAX_MS;
    for (const list of [segments, why, shots]) list.splice(i, 1);
  }
  const overflow = segments.length - EDIT_LIMITS.maxSegments;
  if (breaks && overflow > 0) return assemble(tl, entries, { ...options, maxBreaks: Math.max(0, breaks - overflow) });
  // a caption sits on the first clip that shows its moment, on its own lane when it names one
  const clips = segments.filter((s) => !s.card);
  const items = [];
  for (const c of captions.map((c, i) => [c, i]).sort((a, b) => a[0].t - b[0].t || a[1] - b[1]).map(([c]) => c)) {
    const on = clips.find((s) => s.from <= c.t && c.t < s.to && (!c.lane || s.lane === c.lane));
    if (!on || items.length >= EDIT_LIMITS.maxCaptions) continue;
    const text = clip(c.text, EDIT_LIMITS.maxText), ms = noteMs(text.length);
    items.push({ at: c.t, lane: on.lane, text, ...(ms !== 2500 ? { ms } : {}) });
  }
  const head = title || narrate?.title || null;
  const edit = { offviewEdit: 1, ...(head ? { title: head } : {}), segments, ...(items.length ? { captions: { items } } : {}), ...(camera === 'auto' ? { camera: 'auto' } : {}), ...(panel && tl.chat.length && !tl.taskLabel ? { conversation: 'panel' } : {}) };
  return { edit, why, shots, titleNote: !title && narrate?.title ? narrate.titleNote ?? null : null, titleMessage: !title && narrate?.title ? narrate.titleMessage ?? null : null };
}

const droppedOf = (tl, p, restored = new Set()) => tl.lanes.filter((l) => p.roles.get(l.lane).role === 'dead' && !restored.has(l.lane))
  .map((l) => ({ lane: l.lane, site: l.site, reason: p.roles.get(l.lane).reason, text: p.roles.get(l.lane).text, restorable: RESTORABLE.includes(p.roles.get(l.lane).reason) }));

function finalChange(tl, entry, beats) {
  const b = entry?.beat, end = tl.ending;
  if (!end || !b || b.kind !== 'work' || entry.show || b.lane !== end.lane || b.id !== beats.findLast(x => !x.dead)?.id) return null;
  const l = tl.byLane.get(b.lane);
  if (end.t < b.from || end.t > l.to) return null;
  const change = tl.changing.findLast(c => c.lane === b.lane && c.to >= b.from && c.to <= end.t);
  if (!change || tl.gaps.some(g => g.lane === b.lane && g.to >= Math.min(b.to, change.to) && g.from <= Math.max(b.to, end.t))) return null;
  if (end.t <= b.to) return { changedAt: change.to };
  if (change.to < b.to) return null;
  return { lane: b.lane, from: Math.max(b.to, end.t - S.leadMs), to: Math.min(l.to, end.t + S.tailMs) };
}

export function storyEnding(story, timeline) {
  const page = timeline.ending && story?.why?.find(w => w.ending);
  return page ? { ...timeline.ending, beforeCards: true, changedAt: page.changedAt } : null;
}

function finish(tl, timeline, p, built, dropped = droppedOf(tl, p)) {
  const errors = [], warnings = [];
  if (!built.edit.cards?.task && !built.edit.segments.some((s) => !s.card)) errors.push('This recording has no page that can be shown.');
  else if (built.edit.segments?.length > EDIT_LIMITS.maxSegments) errors.push('The cut has ' + built.edit.segments.length + ' clips and cards; the limit is ' + EDIT_LIMITS.maxSegments + '. Drop beats or lanes, or export a part with range.');
  let compiled = null;
  if (!errors.length) {
    compiled = compileEdit(built.edit, timeline, { ending: storyEnding(built, timeline) });
    errors.push(...compiled.errors);
    warnings.push(...compiled.warnings);
  }
  if (built.note) warnings.push(built.note);
  return { ok: !errors.length, errors, warnings, edit: built.edit, why: built.why, shots: built.shots, titleNote: built.titleNote ?? null, titleMessage: built.titleMessage ?? null, dropped, durationMs: compiled?.durationMs ?? 0, summary: compiled?.summary ?? null, beats: p.beats, lanes: p.roles, messages: p.messages };
}

// ---------- no longer than the recording ----------
// A beat of a tab that was worked in while others were, as its shots: the first look, each action with its result (of
// typing only what stands there after it), and the last state.
function shotsOf(tl, e, first, last) {
  const b = e.beat, shots = [], add = (from, to) => { from = Math.max(b.from, from); to = Math.min(b.to, to); if (to - from >= 300) shots.push({ lane: b.lane, e, from, to }); };
  if (first) add(b.from, b.from + S.arriveMs);
  for (const s of b.steps) if (WORK.has(s.kind)) s.kind === 'type' ? add(s.t, s.t + 1000) : add(s.t - S.leadMs, s.t + S.tailMs);
  if (last || !shots.length) add(b.to - S.arriveMs, b.to);
  return shots.sort((a, b) => a.from - b.from);
}

// The entries with fewer shots of parallel work when the cut they give is longer than the recording, or null when it
// is not. lengthOf(entries): that length, Infinity when one video cannot hold so many clips. span: the recording time the entries are about.
function fitted(tl, entries, lengthOf, span = tl.durationMs) {
  const most = mostMs(span), whole = lengthOf(entries, true);
  if (whole <= most) return null;
  const inCut = new Set(entries.map((e) => e.beat?.id));
  // the work that overlapped gives way first, and all of it only when that is not enough
  const all = entries.filter((e) => e.beat), parallel = all.filter((e) => e.beat.parallel.some((id) => inCut.has(id)));
  let out = null;
  for (const many of [parallel, new Set(all.map((e) => e.beat.lane)).size > 1 ? all : []]) if (many.length && (!out || out.ms > most || out.left.length)) out = fewer(tl, entries, many, lengthOf, most);
  return out;
}
function fewer(tl, entries, many, lengthOf, most) {
  const of = (lane) => many.filter((e) => e.beat.lane === lane);
  const shots = many.flatMap((e) => shotsOf(tl, e, e === of(e.beat.lane)[0], e === of(e.beat.lane).at(-1)));
  const order = byWeight(shots.sort(byStart), new Set(many.filter((e) => e.beat.steps.some((s) => WORK.has(s.kind))).map((e) => e.beat.lane)), tl.keep);
  const fixed = entries.filter((e) => !many.includes(e)), lanesOf = (list) => new Set(list.map((e) => e.beat?.lane));
  const pick = (n) => {
    const kept = new Map();
    for (const s of order.slice(0, n)) kept.set(s.e, [...(kept.get(s.e) || []), s]);
    const pieces = [...kept].flatMap(([e, list]) => {
      const parts = [];
      for (const s of list.sort((a, b) => a.from - b.from)) if (parts.length && s.from - parts.at(-1).to < 1000) parts.at(-1).to = Math.max(parts.at(-1).to, s.to); else parts.push({ from: s.from, to: s.to });
      return parts.map((p, i) => ({ ...e, ...(i ? { more: true, caption: undefined } : {}), beat: { ...e.beat, from: p.from, to: p.to, steps: e.beat.steps.filter((s) => s.t >= p.from && s.t < p.to),
        then: i < parts.length - 1 ? { wait: 'work', ms: parts[i + 1].from - p.to } : e.beat.then } }));
    });
    const out = [...fixed, ...pieces].sort((a, b) => (a.beat && b.beat ? byStart(a.beat, b.beat) : 0));
    const has = lanesOf(out), left = [...lanesOf(many)].filter((l) => !has.has(l)).sort((a, b) => a - b).map((l) => tl.byLane.get(l));
    return { entries: out, left, note: leftNote(left, n, order.length, lanesOf(entries).size) };
  };
  const n = mostThatFit(order.length, (k) => { const c = pick(k); return !!c.entries.length && lengthOf(c.entries) + (c.left.length ? LEFT_MS : 0) <= most; });
  const c = pick(Math.max(1, n));
  return { ...c, ms: lengthOf(c.entries) + (c.left.length ? LEFT_MS : 0) };
}

const spanOf = (entries) => { const beats = entries.filter((e) => e.beat).map((e) => e.beat); return Math.max(...beats.map((b) => b.to)) - Math.min(...beats.map((b) => b.from)); };
const outputMs = ({ title, segments }) => (title ? [{ card: { ms: 2500, ...title } }, ...segments] : segments).reduce((n, s) => n + framesMs(s.card ? s.card.ms ?? 2000 : (s.to - s.from) / (s.speed || 1)), 0);
// make(entries, extra): the cut of those entries (assemble's result). -> the cut, no longer than the recording
function within(tl, entries, make, waits, span) {
  const built = make(entries);
  if (waits === 'keep') return built;
  const less = fitted(tl, entries, (list, all) => { const { edit } = make(list); return all || edit.segments.length < EDIT_LIMITS.maxSegments ? outputMs(edit) : Infinity; }, span);
  return less ? { ...make(less.entries, less.left.length ? { left: { card: leftCard(less.left), why: { code: 'left-out', text: less.note } } } : {}), note: less.note } : built;
}

const waitsOf = (v, fallback = 'auto') => (WAITS.includes(v) ? v : fallback);
// the conversation panel is drawn unless the direction or the caller says "off"
const panelOf = (d, opts) => (d?.conversation || opts.conversation) !== 'off';

// The default cut. opts: { waits: 'cut' | 'fast' | 'keep', camera: 'auto' | 'off', conversation: 'panel' | 'off' }
// A recording with more work than one video holds (the edit list's limits: clips and cards, output length) still
// gets a walkthrough: the first beats that fit, with `partial` and a warning that names the range for the rest.
// Every beat keeps its id either way, so storyboard pages reach all of them and a direction can name any.
// opts.name: the recording's name, for the opening card (see narration).
export function directStory(timeline, opts = {}) {
  const tl = read(timeline), p = plan(tl);
  tl.name = str(opts.name);
  const entries = p.beats.filter((b) => !b.dead).map((beat) => ({ beat }));
  const panel = panelOf(null, opts);
  if (panel && tl.taskLabel && tl.chat.length && !tl.lanes.some(l => l.viewable)) {
    const turns = asideTranscript(p.messages);
    return finish(tl, timeline, p, { edit: { offviewEdit: 1, cards: { task: true } },
      shots: turns.map(m => ({ message: m.id })), why: turns.map(m => ({ code: 'conversation', text: tl.taskLabel + ' at ' + fmtTime(m.t) + '.' })) });
  }
  // a part has the cards that lead into its beats (cardsOf; the rest, directed by range, has the others, so none is
  // shown twice or lost) and no Result card, which belongs to the end
  const narrate = (n) => {
    const all = narration(tl, p, panel);
    return n >= entries.length ? all : { ...all, between: cardsOf(all.between, entries, 0, n - 1), closing: null };
  };
  const cut = (n) => finish(tl, timeline, p, within(tl, entries.slice(0, n), (list, extra) => assemble(tl, list,
    { waits: waitsOf(opts.waits), camera: opts.camera === 'off' ? 'off' : 'auto', panel, narrate: narrate(n), beats: p.beats, speed: opts.speed, ...extra }), waitsOf(opts.waits), n < entries.length ? spanOf(entries.slice(0, n)) : tl.durationMs));
  const whole = cut(entries.length);
  if (whole.ok || entries.length < 2 || !whole.errors.some((e) => /the limit is/.test(e))) return whole;
  let lo = 1, hi = entries.length - 1, best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, story = cut(mid);
    if (story.ok) { best = { story, n: mid }; lo = mid + 1; } else hi = mid - 1;
  }
  if (!best) return whole;
  const last = entries[best.n - 1].beat, next = entries[best.n].beat;
  best.story.partial = { beats: best.n, of: entries.length, toMs: last.to, next: next.id, last: entries.at(-1).beat.id };
  best.story.warnings.push('This recording has more work than one walkthrough holds (' + entries.length + ' beats). This one shows the first ' + best.n + ', to ' + fmtTime(last.to) +
    '. For the rest, direct with "range": { "from": "' + next.id + '", "to": "' + entries.at(-1).beat.id + '" }.');
  return best.story;
}

// ---------- storyboard ----------
// The whole recording for a model's context: lanes with their part in the story, beats with what happened and the
// wait after each, the conversation, notes, and the default cut with its reasons. from/to read a part of a long one.
// -> { board (plain JSON for the agent), story (the directStory result) }
export function storyboard(timeline, opts = {}) {
  const tl = read(timeline), story = directStory(timeline, opts);
  const from = opts.from ?? 0, to = Math.max(opts.to ?? tl.durationMs + 1, from + 1);
  const inRange = (t) => t >= from && t < to;
  const task = tl.notes.find(isTask)?.text || story.messages.find((m) => m.role === 'person')?.text || '';
  const cutIds = new Set(story.shots.filter((s) => s.beat).map((s) => s.beat));
  const beatOf = new Map(story.beats.map((b) => [b.id, b]));
  const shown = story.beats.filter((b) => inRange(b.from));
  const view = (detail, count) => {
    const what = (b) => {
      const texts = detail ? b.steps.filter((s) => s.text).map((s) => clip(s.text, S.whatChars)) : [];
      return texts.length > detail ? [...texts.slice(0, detail), '+' + (texts.length - detail) + ' more'] : texts;
    };
    const beats = shown.slice(0, count);
    const ids = new Set(beats.map((b) => b.id));
    return {
      durationMs: tl.durationMs, ...(task ? { task: clip(task, 300) } : {}),
      lanes: tl.lanes.map((l) => {
        const r = story.lanes.get(l.lane), mine = story.beats.filter((b) => b.lane === l.lane && !b.dead);
        return { lane: l.lane, site: l.site, role: r.role, ...(mine.length ? { beats: mine.length, workMs: mine.reduce((n, b) => n + b.to - b.from, 0) } : {}), ...(r.role === 'dead' ? { reason: r.reason, restorable: RESTORABLE.includes(r.reason) } : {}) };
      }),
      beats: beats.map((b) => ({ id: b.id, lane: b.lane, fromMs: b.from, toMs: b.to, ...(b.kind === 'read' ? { read: true } : { steps: b.steps.length }),
        ...(what(b).length ? { what: what(b) } : {}), ...(b.then.wait !== 'end' ? { then: b.then } : {}), ...(detail > 1 && b.parallel.length ? { parallel: b.parallel } : {}), ...(cutIds.has(b.id) ? {} : { inCut: false }) })),
      ...(story.messages.length ? { conversation: story.messages.filter((m) => inRange(m.t)).slice(0, 60).map((m) => ({ id: m.id, t: m.t, role: m.role, ...(m.intent ? { intent: m.intent } : {}), text: clip(m.text, detail ? S.messageChars : 80) })) } : {}),
      ...(tl.notes.length ? { notes: tl.notes.filter((n) => inRange(n.t)).slice(0, 40).map((n) => ({ t: n.t, ...(n.lane ? { lane: n.lane } : {}), ...(n.title ? { title: clip(n.title, 80) } : {}), text: clip(n.text, detail ? S.noteChars : 80) })) } : {}),
      ...(tl.marks.length ? { marks: tl.marks.filter((m) => inRange(m.t)).slice(0, 40).map((m) => ({ t: m.t, ...(m.lane ? { lane: m.lane } : {}), label: clip(m.text, 80) })) } : {}),
      cut: { ok: story.ok, durationMs: story.durationMs, waits: waitsOf(opts.waits),
        sequence: story.shots.map((s, i) => (s.beat || s.message || (story.edit.segments[i].card ? 'card:' + clip(story.edit.segments[i].card.title, 40) : null))).filter((x) => x && (x[0] !== 'b' || ids.has(x))),
        why: story.why.map((w, i) => ({ w, id: story.shots[i].beat })).filter((x) => x.id && ids.has(x.id) && x.w.code !== 'continue').map((x) => ({ at: x.id, code: x.w.code, ...(detail ? { text: x.w.text } : {}) })),
        dropped: story.dropped.map(({ lane, reason, text, restorable }) => ({ lane, reason, ...(detail ? { text } : {}), restorable })),
        ...(story.partial ? { partial: story.partial } : {}), ...(story.errors.length ? { errors: story.errors.slice(0, 5) } : {}) },
    };
  };
  const size = (b) => JSON.stringify(b).length + 60; // what is added at the end: truncated and nextFromMs
  let board = view(S.whatSteps, shown.length), truncated = false, count = shown.length;
  for (const detail of [1, 0]) {
    if (size(board) <= S.boardChars) break;
    truncated = true;
    board = view(detail, count);
  }
  // still too long: the earliest beats that fit, and where to read on
  while (size(board) > S.boardChars && count > 1) board = view(0, count = Math.max(1, Math.floor(count * 0.8)));
  const next = count < shown.length ? shown[count].from : null;
  return { board: { ...board, truncated, ...(next != null ? { nextFromMs: next } : {}) }, story, beatOf };
}

// ---------- direction ----------
export const DIRECTION_LIMITS = Object.freeze({ maxBytes: 32768, maxSequence: EDIT_LIMITS.maxSegments });
export const DIRECTION_SCHEMA = Object.freeze({
  title: 'Offview direction (JSON Schema draft 2020-12)',
  description: 'Changes to the walkthrough, in the beat ids of storyboard. Without sequence the director\'s cut is the start, and drop, restore and range change it. With sequence you give the whole order. Rules: a lane\'s beats stay in their own order; a beat appears once; a lane the director left out appears only after restore. Unknown fields are rejected.',
  type: 'object', additionalProperties: false, required: ['offviewDirection'],
  properties: {
    offviewDirection: { const: 1 },
    title: { description: 'Title card. A string is the title text.', oneOf: [{ type: 'string', minLength: 1, maxLength: 200 }, { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', minLength: 1, maxLength: 200 }, subtitle: { type: 'string', maxLength: 200 } } }] },
    sequence: { type: 'array', minItems: 1, maxItems: DIRECTION_LIMITS.maxSequence, description: 'The whole output in order.', items: { oneOf: [
      { type: 'string', pattern: '^[bm][0-9]+$', description: 'A beat id (b3) or a conversation message id (m2).' },
      { type: 'object', additionalProperties: false, required: ['beat'], properties: { beat: { type: 'string', pattern: '^b[0-9]+$' }, caption: { type: 'string', minLength: 1, maxLength: 200 }, speed: { type: 'number', minimum: 0.25, maximum: 16 } } },
      { type: 'object', additionalProperties: false, required: ['card'], properties: { card: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string', minLength: 1, maxLength: 200 }, text: { type: 'string', maxLength: 400 }, ms: { type: 'integer', minimum: 500, maximum: 8000 } } } } },
      { type: 'object', additionalProperties: false, required: ['from', 'to', 'lane'], description: 'A clip the beats do not cover.', properties: { from: { type: 'integer', minimum: 0 }, to: { type: 'integer', minimum: 1 }, lane: { type: 'integer', minimum: 1 }, speed: { type: 'number', minimum: 0.25, maximum: 16 } } }] } },
    drop: { type: 'array', maxItems: 400, description: 'Beat ids ("b6") and lane numbers (2) to leave out.', items: { oneOf: [{ type: 'string', pattern: '^b[0-9]+$' }, { type: 'integer', minimum: 1 }] } },
    restore: { type: 'array', maxItems: 100, description: 'Lane numbers the director left out (storyboard lanes with "restorable": true) to put back.', items: { type: 'integer', minimum: 1 } },
    show: { type: 'array', maxItems: 100, description: 'Another tab for the time of a beat: { "beat": "b3", "lane": 2 } shows lane 2 from the start to the end of b3, in b3\'s place. The lane must be open with a page for that whole time.', items: { type: 'object', additionalProperties: false, required: ['beat', 'lane'], properties: { beat: { type: 'string', pattern: '^b[0-9]+$' }, lane: { type: 'integer', minimum: 1 } } } },
    range: { type: 'object', additionalProperties: false, required: ['from', 'to'], description: 'The part to export: from this beat to that beat of the final order, both included.', properties: { from: { type: 'string', pattern: '^b[0-9]+$' }, to: { type: 'string', pattern: '^b[0-9]+$' } } },
    closing: { type: 'object', additionalProperties: false, required: ['title'], description: 'A last card.', properties: { title: { type: 'string', minLength: 1, maxLength: 200 }, text: { type: 'string', maxLength: 400 } } },
    waits: { enum: ['auto', 'cut', 'fast', 'keep'], default: 'auto', description: 'Waiting time on the lane that is shown. auto: the walkthrough rule, a wait where the page changes plays fast-forward (about 8x, 2 to 6 s of video) and a wait where nothing changes is cut. cut: every wait is cut. fast: every wait plays in at most 1.5 s. keep: every wait is kept.' },
    camera: { enum: ['auto', 'off'], default: 'auto', description: 'Automatic zoom toward each action.' },
    conversation: { enum: ['panel', 'off'], default: 'panel', description: 'panel: the conversation between the person and the agent is drawn beside every page clip. off: the page takes the whole frame and what the agent said is a caption.' },
  },
});
export const DIRECTION_EXAMPLE = Object.freeze({ offviewDirection: 1, title: { text: 'Reconcile March invoices', subtitle: 'Recorded by an agent' },
  sequence: ['b1', { card: { title: 'Match the contacts' } }, 'b4', { beat: 'b2', caption: 'The sheet updates while the mail sends' }, 'b3'],
  restore: [3], closing: { title: 'Result', text: '3 invoices matched, 1 flagged' }, waits: 'cut', camera: 'auto' });

export function currentDirection(input) {
  if (!isObj(input) || !Object.hasOwn(input, DIRECTION_MARKER) || Object.hasOwn(input, 'offviewDirection')) return input;
  const { [DIRECTION_MARKER]: version, ...rest } = input;
  return { offviewDirection: version, ...rest };
}

export function checkDirection(d) {
  d = currentDirection(d);
  const errors = [];
  const fail = (path, msg) => { errors.push(path + ' ' + msg); };
  if (!isObj(d)) return ['direction must be an object'];
  let bytes = 0;
  try { bytes = new TextEncoder().encode(JSON.stringify(d)).length; } catch { return ['direction must be plain JSON data']; }
  if (bytes > DIRECTION_LIMITS.maxBytes) return ['direction is ' + bytes + ' bytes; the limit is ' + DIRECTION_LIMITS.maxBytes];
  const keys = (o, path, allowed) => { for (const k of Object.keys(o)) if (o[k] !== undefined && !allowed.includes(k)) fail(path ? path + '.' + k : k, 'is not a known field'); };
  const text = (v, path, max, min = 1) => { if (typeof v !== 'string') return fail(path, 'must be a string'); if (v.trim().length < min) return fail(path, 'must not be empty'); if (v.trim().length > max) fail(path, 'must be at most ' + max + ' characters'); };
  const speed = (v, path) => { if (typeof v !== 'number' || !(v >= EDIT_LIMITS.minSpeed && v <= EDIT_LIMITS.maxSpeed)) fail(path, 'must be a number from ' + EDIT_LIMITS.minSpeed + ' to ' + EDIT_LIMITS.maxSpeed); };
  const card = (c, path, allowed = ['title', 'text', 'ms']) => {
    if (!isObj(c)) return fail(path, 'must be an object');
    keys(c, path, allowed);
    text(c.title, path + '.title', EDIT_LIMITS.maxText);
    if (c.text !== undefined) text(c.text, path + '.text', EDIT_LIMITS.maxCardText, 0);
    if (c.ms !== undefined && !(Number.isSafeInteger(c.ms) && c.ms >= EDIT_LIMITS.minCardMs && c.ms <= EDIT_LIMITS.maxCardMs)) fail(path + '.ms', 'must be an integer from ' + EDIT_LIMITS.minCardMs + ' to ' + EDIT_LIMITS.maxCardMs);
  };
  keys(d, '', ['offviewDirection', 'title', 'sequence', 'drop', 'restore', 'show', 'range', 'closing', 'waits', 'camera', 'conversation']);
  if (d.offviewDirection !== 1) fail('offviewDirection', d.offviewDirection === undefined ? 'is required and must be 1' : 'must be 1');
  if (d.title !== undefined) {
    if (typeof d.title === 'string') text(d.title, 'title', EDIT_LIMITS.maxText);
    else if (!isObj(d.title)) fail('title', 'must be a string or an object');
    else { keys(d.title, 'title', ['text', 'subtitle']); text(d.title.text, 'title.text', EDIT_LIMITS.maxText); if (d.title.subtitle !== undefined) text(d.title.subtitle, 'title.subtitle', EDIT_LIMITS.maxText, 0); }
  }
  if (d.sequence !== undefined) {
    if (!Array.isArray(d.sequence) || !d.sequence.length) fail('sequence', 'must be a list with at least one item');
    else if (d.sequence.length > DIRECTION_LIMITS.maxSequence) fail('sequence', 'must have at most ' + DIRECTION_LIMITS.maxSequence + ' items');
    else d.sequence.forEach((x, i) => {
      const path = 'sequence[' + i + ']';
      if (typeof x === 'string') { if (!/^[bm][0-9]+$/.test(x)) fail(path, 'must be a beat id like "b3" or a message id like "m2"'); return; }
      if (!isObj(x)) return fail(path, 'must be a beat id, { beat }, { card } or a clip { from, to, lane }');
      if (x.card !== undefined) { keys(x, path, ['card']); card(x.card, path + '.card'); }
      else if (x.beat !== undefined) {
        keys(x, path, ['beat', 'caption', 'speed']);
        if (typeof x.beat !== 'string' || !/^b[0-9]+$/.test(x.beat)) fail(path + '.beat', 'must be a beat id like "b3"');
        if (x.caption !== undefined) text(x.caption, path + '.caption', EDIT_LIMITS.maxText);
        if (x.speed !== undefined) speed(x.speed, path + '.speed');
      } else {
        keys(x, path, ['from', 'to', 'lane', 'speed']);
        for (const k of ['from', 'to', 'lane']) if (!Number.isSafeInteger(x[k]) || x[k] < (k === 'lane' ? 1 : 0)) fail(path + '.' + k, 'must be a whole number');
        if (Number.isSafeInteger(x.from) && Number.isSafeInteger(x.to) && x.to <= x.from) fail(path + '.to', 'must be greater than from');
        if (x.speed !== undefined) speed(x.speed, path + '.speed');
      }
    });
  }
  if (d.drop !== undefined) {
    if (!Array.isArray(d.drop)) fail('drop', 'must be a list');
    else d.drop.forEach((x, i) => { if (!(typeof x === 'string' && /^b[0-9]+$/.test(x)) && !(Number.isSafeInteger(x) && x >= 1)) fail('drop[' + i + ']', 'must be a beat id like "b6" or a lane number'); });
  }
  if (d.restore !== undefined) {
    if (!Array.isArray(d.restore)) fail('restore', 'must be a list of lane numbers');
    else d.restore.forEach((x, i) => { if (!(Number.isSafeInteger(x) && x >= 1)) fail('restore[' + i + ']', 'must be a lane number'); });
  }
  if (d.show !== undefined) {
    if (!Array.isArray(d.show) || d.show.length > 100) fail('show', 'must be a list of at most 100 { beat, lane }');
    else d.show.forEach((x, i) => {
      const path = 'show[' + i + ']';
      if (!isObj(x)) return fail(path, 'must be { beat, lane }');
      keys(x, path, ['beat', 'lane']);
      if (typeof x.beat !== 'string' || !/^b[0-9]+$/.test(x.beat)) fail(path + '.beat', 'must be a beat id like "b3"');
      if (!(Number.isSafeInteger(x.lane) && x.lane >= 1)) fail(path + '.lane', 'must be a lane number');
    });
  }
  if (d.range !== undefined) {
    if (!isObj(d.range)) fail('range', 'must be { from, to } in beat ids');
    else { keys(d.range, 'range', ['from', 'to']); for (const k of ['from', 'to']) if (typeof d.range[k] !== 'string' || !/^b[0-9]+$/.test(d.range[k])) fail('range.' + k, 'must be a beat id like "b3"'); }
  }
  if (d.closing !== undefined) card(d.closing, 'closing', ['title', 'text']);
  if (d.waits !== undefined && !WAITS.includes(d.waits)) fail('waits', 'must be "auto", "cut", "fast" or "keep"');
  if (d.camera !== undefined && d.camera !== 'auto' && d.camera !== 'off') fail('camera', 'must be "auto" or "off"');
  if (d.conversation !== undefined && d.conversation !== 'panel' && d.conversation !== 'off') fail('conversation', 'must be "panel" or "off"');
  return errors.slice(0, 50);
}

// A direction against a recording. opts: waits and camera when the direction does not say; by: who gave it
// ('agent' or 'person'), noted on every reason of a cut the direction changed.
export function applyDirection(direction, timeline, opts = {}) {
  direction = currentDirection(direction);
  const tl = read(timeline), p = plan(tl);
  const bad = (errors) => ({ ok: false, errors, warnings: [], edit: null, why: [], shots: [], dropped: droppedOf(tl, p), durationMs: 0, summary: null, beats: p.beats, lanes: p.roles, messages: p.messages });
  const errors = checkDirection(direction);
  if (errors.length) return bad(errors);
  const d = direction;
  const panel = panelOf(d, opts);
  const restored = new Set();
  (d.restore || []).forEach((n, i) => {
    const r = p.roles.get(n);
    if (!r) errors.push('restore[' + i + '] names lane ' + n + ', which this recording does not have');
    else if (r.role !== 'dead') errors.push('restore[' + i + '] names lane ' + n + ', which is already in the cut');
    else if (!RESTORABLE.includes(r.reason)) errors.push('restore[' + i + '] names lane ' + n + ', which cannot be shown: ' + r.text);
    else restored.add(n);
  });
  const dropBeats = new Set(), dropLanes = new Set();
  (d.drop || []).forEach((x, i) => {
    if (typeof x === 'string') { if (!p.byId.has(x)) errors.push('drop[' + i + '] names beat ' + x + ', which the storyboard does not have'); else dropBeats.add(x); }
    else if (!p.roles.has(x)) errors.push('drop[' + i + '] names lane ' + x + ', which this recording does not have'); else dropLanes.add(x);
  });
  const usable = (b) => (!b.dead || restored.has(b.lane)) && !dropBeats.has(b.id) && !dropLanes.has(b.lane);
  let entries, narrate = null;
  if (d.sequence) {
    const seen = new Set(), lastOf = new Map();
    entries = [];
    d.sequence.forEach((x, i) => {
      const path = 'sequence[' + i + ']';
      const id = typeof x === 'string' ? x : x.beat;
      if (typeof x === 'string' && x[0] === 'm') {
        const m = p.messages.find((y) => y.id === x);
        if (!m) return errors.push(path + ' names message ' + x + ', which the storyboard does not have');
        return entries.push(sayItem(tl, m, m.role === 'person' ? 'The person' : 'The agent', { code: 'conversation', text: 'A message placed by the direction.' }));
      }
      if (id !== undefined) {
        const b = p.byId.get(id);
        if (!b) return errors.push(path + ' names beat ' + id + ', which the storyboard does not have');
        if (seen.has(id)) return errors.push(path + ' shows beat ' + id + ' a second time; a beat appears once');
        if (b.dead && !restored.has(b.lane)) return errors.push(path + ' shows beat ' + id + ' of lane ' + b.lane + ', which the director left out; add "restore": [' + b.lane + ']');
        if (dropBeats.has(id) || dropLanes.has(b.lane)) return errors.push(path + ' shows beat ' + id + ', which drop removes');
        const last = lastOf.get(b.lane);
        if (last && last.from > b.from) return errors.push(path + ' shows ' + id + ' after ' + last.id + ', but ' + id + ' happened first in lane ' + b.lane + '; a lane\'s beats stay in their own order');
        seen.add(id);
        lastOf.set(b.lane, b);
        return entries.push({ beat: b, ...(isObj(x) && x.caption ? { caption: x.caption.trim() } : {}), ...(isObj(x) && x.speed && x.speed !== 1 ? { speed: x.speed } : {}) });
      }
      if (x.card) return entries.push({ card: { title: x.card.title.trim(), ...(x.card.text?.trim() ? { text: x.card.text.trim() } : {}), ...(x.card.ms && x.card.ms !== 2000 ? { ms: x.card.ms } : {}) }, why: { code: 'card', text: 'A card placed by the direction.' } });
      const l = tl.byLane.get(x.lane);
      if (!l) return errors.push(path + '.lane names lane ' + x.lane + ', which this recording does not have');
      if (!l.viewable) return errors.push(path + '.lane names lane ' + x.lane + ', which cannot be shown');
      if (x.from >= tl.durationMs) return errors.push(path + ' is outside the recording, which is ' + tl.durationMs + ' ms long');
      entries.push({ clip: { from: x.from, to: Math.min(x.to, tl.durationMs), lane: x.lane, ...(x.speed && x.speed !== 1 ? { speed: x.speed } : {}) }, why: { code: 'clip', text: 'A clip placed by the direction.' } });
    });
    // a sequence brings its own cards; captions of notes and marks stay, since they belong to a moment
    narrate = { title: null, opening: null, between: [], closing: null, captions: narration(tl, p, panel).captions };
  } else {
    entries = p.beats.filter(usable).map((beat) => ({ beat }));
    narrate = narration(tl, p, panel);
  }
  const showAs = new Map();
  (d.show || []).forEach((x, i) => {
    const path = 'show[' + i + ']', b = p.byId.get(x.beat), l = tl.byLane.get(x.lane);
    if (!b) return errors.push(path + ' names beat ' + x.beat + ', which the storyboard does not have');
    if (!l) return errors.push(path + ' names lane ' + x.lane + ', which this recording does not have');
    if (showAs.has(x.beat)) return errors.push(path + ' names beat ' + x.beat + ' a second time');
    if (!entries.some((e) => e.beat === b)) return errors.push(path + ' names beat ' + x.beat + ', which is not in the cut');
    if (!l.viewable) return errors.push(path + ' names lane ' + x.lane + ', which cannot be shown');
    if (l.first > b.from || l.to < b.to) return errors.push(path + ' shows lane ' + x.lane + ' for ' + x.beat + ' (' + fmtTime(b.from) + ' to ' + fmtTime(b.to) + '), but that lane had a page only from ' + fmtTime(l.first) + ' to ' + fmtTime(l.to));
    showAs.set(x.beat, x.lane);
  });
  entries = entries.map((e) => (e.beat && showAs.has(e.beat.id) && showAs.get(e.beat.id) !== e.beat.lane ? { ...e, show: showAs.get(e.beat.id) } : e));
  if (d.range && !errors.length) {
    const at = (id) => entries.findIndex((e) => e.beat?.id === id);
    const a = at(d.range.from), b = at(d.range.to);
    if (a < 0) errors.push('range.from names beat ' + d.range.from + ', which is not in the cut');
    else if (b < 0) errors.push('range.to names beat ' + d.range.to + ', which is not in the cut');
    else if (b < a) errors.push('range.to (' + d.range.to + ') comes before range.from (' + d.range.from + ') in the cut');
    else {
      const first = !entries.slice(0, a).some((e) => e.beat), last = !entries.slice(b + 1).some((e) => e.beat);
      if (narrate) narrate = { ...narrate, title: first ? narrate.title : null, opening: first ? narrate.opening : null, closing: last ? narrate.closing : null, between: cardsOf(narrate.between, entries, a, b) };
      entries = entries.slice(a, b + 1);
    }
  }
  if (!errors.length && !entries.some((e) => e.beat || e.clip)) errors.push('The direction leaves nothing to show.');
  if (errors.length) return bad(errors.slice(0, 20));
  const title = d.title === undefined ? null : typeof d.title === 'string' ? { text: d.title.trim() } : { text: d.title.text.trim(), ...(d.title.subtitle?.trim() ? { subtitle: d.title.subtitle.trim() } : {}) };
  const closing = d.closing ? { card: { title: d.closing.title.trim(), ...(d.closing.text?.trim() ? { text: d.closing.text.trim() } : {}) }, why: { code: 'closing', text: 'The closing card of the direction.' } } : null;
  const changed = !!(d.sequence || d.drop?.length || d.restore?.length || d.show?.length || d.range);
  const waits = d.waits || waitsOf(opts.waits);
  const make = (list, extra) => assemble(tl, list, { waits, camera: d.camera || (opts.camera === 'off' ? 'off' : 'auto'), panel, title, closing, by: changed ? opts.by || 'agent' : null, narrate, beats: p.beats, sequence: !!d.sequence, speed: opts.speed, ...extra });
  // an order given clip by clip is kept as it is
  const built = d.sequence ? make(entries) : within(tl, entries, make, waits, d.range ? spanOf(entries) : tl.durationMs);
  const gone = [...droppedOf(tl, p, restored),
    ...[...dropLanes].filter((n) => p.roles.get(n).role !== 'dead').map((n) => ({ lane: n, site: tl.byLane.get(n).site, reason: 'dropped', text: DEAD_TEXT.dropped, restorable: true }))].sort((a, b) => a.lane - b.lane);
  return finish(tl, timeline, p, built, gone);
}

// ---------- the cut as a track ----------
// The direction that gives a story again: what a saved version keeps, so a person (or a later direction) changes the
// cut from where it is. The default cut is the empty direction; a first part of a long recording is its range.
export function directionOf(story, direction = null, opts = {}) {
  direction = currentDirection(direction);
  const ids = story.shots.filter((x) => x.beat).map((x) => x.beat);
  return { offviewDirection: 1, ...(direction || {}), ...(!direction && story.partial && ids.length ? { range: { from: ids[0], to: ids.at(-1) } } : {}),
    waits: direction?.waits || waitsOf(opts.waits), camera: direction?.camera || (opts.camera === 'off' ? 'off' : 'auto'), ...(panelOf(direction, opts) ? {} : { conversation: 'off' }) };
}

// A story (or a saved version: { why, shots, beats, dropped }) with its compiled edit, as Studio shows it: the Edits
// dialog now, a track timeline later. items: what is on screen, in output order; a clip has its place in the video
// and in the recording, the reason it is there, what was done in it, the tabs that can be shown in its place, and
// the wait after it. leftOut: what the cut does not show, each with its reason and whether it can be put back.
export function storyTrack(story, timeline, compiled) {
  const tl = read(timeline), at = (frame) => Math.round(frame * 1000 / compiled.fps);
  const byId = new Map(story.beats.map((b) => [b.id, b]));
  const pages = tl.lanes.filter((l) => l.viewable && l.kind !== 'screen' && l.kind !== 'conversation');
  const shownIds = new Set();
  const items = compiled.items.map((it) => {
    const out = { outFromMs: at(it.outFrame), outToMs: at(it.outFrame + it.frames) };
    const why = it.seg != null ? story.why[it.seg] : null, shot = it.seg != null ? story.shots[it.seg] : null;
    if (it.kind === 'card') return { kind: 'card', ...out, title: it.title, ...(it.text ? { text: it.text } : {}), ...(why ? { why: { code: why.code, text: why.text } } : {}) };
    const b = shot?.beat ? byId.get(shot.beat) : null;
    const view = { kind: 'clip', ...out, srcFromMs: it.from, srcToMs: it.to, speed: it.speed, lane: it.lane, site: tl.byLane.get(it.lane)?.site ?? null, ...(why ? { why: { code: why.code, text: why.text, ...(why.by ? { by: why.by } : {}), ...(why.changed ? { changed: why.changed } : {}) } } : {}) };
    if (!b) return view;
    shownIds.add(b.id);
    const what = b.steps.find((x) => x.text)?.text;
    const next = story.why[it.seg + 1];
    // with another tab on screen, what the beat's own tab did is not what the clip shows
    const own = it.lane === b.lane;
    return { ...view, beat: b.id, ownLane: b.lane, ...(b.kind === 'read' ? { read: true } : own ? { steps: b.steps.length } : {}), ...(what && own ? { what: clip(what, 80) } : {}),
      tabs: pages.filter((l) => l.first <= b.from && l.to >= b.to).map((l) => ({ lane: l.lane, site: l.site })),
      ...(b.then && b.then.ms > 0 ? { gapAfter: { fromMs: b.to, toMs: b.to + b.then.ms, wait: b.then.wait, cut: next?.code !== 'wait' } } : {}) };
  });
  const gone = new Set(story.dropped.map((d) => d.lane));
  return {
    durationMs: compiled.durationMs, items,
    leftOut: {
      lanes: story.dropped.map(({ lane, site, reason, text, restorable }) => ({ lane, site, reason, text, restorable: !!restorable })),
      // (the beat of a tab that was put back counts: its tab is no longer among the lanes left out)
      beats: story.beats.filter((b) => !shownIds.has(b.id) && !gone.has(b.lane)).map((b) => {
        const what = b.steps.find((x) => x.text)?.text;
        return { beat: b.id, lane: b.lane, site: tl.byLane.get(b.lane)?.site ?? null, fromMs: b.from, toMs: b.to, ...(what ? { what: clip(what, 80) } : {}) };
      }),
    },
  };
}
