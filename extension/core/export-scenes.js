import { createDirector, decideTab, minShotMs, quietShotMs } from './director.js';
import { hostOf } from './format.js';
import { ACT_STEP, EV, LEAD_IN_MS, MI, SRC, noteHeadline, upperBound, urlAt } from './session.js';
import { redactPlain } from '../ui/mask.js';
import { failedAt } from './lane-health.js';
import { WAITS_RULE, playWaits, changeIn } from './waits.js';
import { hasTaskChat, taskActions, codingOnly, asideTranscript } from './conversation.js';
import { recordedOrder } from './recorded-order.js';
import { screenFocusAt, SCREEN_HOLD_MS } from './screen-steps.js';
import { automaticScreen, frozenAt, hasScreenFrame, walkthroughScreens } from './screen-model.js';

const TITLE_MS = 800;
const NOTE_MS = 2500;
const NOTE_MAX_MS = 6000;
const NOTE_CARD_CHARS = 280;
const LEAD_MS = 700;
const TAIL_MS = 1500;
const IDLE_MS = 2500;
const NOTE_TAIL_MS = 1000;
const HOLD_MS = 3000;
// Waits in the walkthrough (time between moments) follow the one rule in core/waits.js: a wait where a page in the
// video changes plays fast-forward, a wait where nothing changes on any lane in the video is left out; the dialog and
// an agent's result say how much.
const CHANGE_MS = WAITS_RULE.changeMs, NEWS_LETTERS = 3;
const VIDEO_STEPS = new Set(['open', 'focus', 'nav', 'spa', 'click', 'type', 'key', 'select', 'toggle']);
const VIDEO_GESTURES = new Set([MI.Click, MI.DblClick, MI.ContextMenu, MI.TouchEnd]);
const activityKey = (tabId, ts) => `${tabId}:${Math.floor(ts / 500)}`;

export function addVideoEventActivity(buckets, tabId, events, from, to, plain) {
  for (const e of events) {
    if (e?.type !== EV.Incremental || !Number.isFinite(e.timestamp) || e.timestamp < from || e.timestamp > to) continue;
    const src = e.data?.source;
    if (src !== SRC.Scroll && src !== SRC.Input && !(src === SRC.MouseInteraction && VIDEO_GESTURES.has(e.data.type))) continue;
    const key = activityKey(tabId, e.timestamp);
    const prev = buckets.get(key);
    if (!prev || e.timestamp < prev.ts) buckets.set(key, { ts: e.timestamp, tabId, w: ACT_STEP });
    if (plain) {
      const frame = `${tabId}:${Math.floor(e.timestamp * 30 / 1000)}`;
      if (!plain.has(frame) || e.timestamp < plain.get(frame).ts) plain.set(frame, { tabId, ts: e.timestamp });
    }
  }
}

// Visible change (DOM mutations, a new snapshot) per lane in CHANGE_MS buckets: what shows a page is busy while
// nobody acts. Not activity: it never starts a moment, picks a lane or makes a lane active. A mutation that only
// touches what the page does not draw (inside display: none, visibility: hidden or hidden, a script or a style) is
// not a change: a wait shown for it would be a still picture. Each lane's node tree is kept per buckets map, so a tab's events may
// arrive in several calls.
const trees = new WeakMap();
const UNDRAWN = new Set(['script', 'style', 'head', 'meta', 'link', 'title', 'noscript', 'template', 'base']);
const HIDING = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i;
const hidingStyle = (v) => HIDING.test(String(v || ''));
const undrawn = (n) => n?.type === 2 && (UNDRAWN.has(String(n.tagName).toLowerCase()) || n.attributes?.hidden != null || hidingStyle(n.attributes?.style));
function treeOf(buckets, tabId) {
  let byTab = trees.get(buckets);
  if (!byTab) trees.set(buckets, byTab = new Map());
  let tree = byTab.get(tabId);
  if (!tree) byTab.set(tabId, tree = new Map());
  return tree;
}
// The letters of a text without its numbers: a clock or a counter that moves on says nothing new.
const letters = (s) => String(s ?? '').replace(/[^\p{L}]+/gu, ' ').trim().slice(0, 400);
const words = (n) => (undrawn(n) ? '' : n?.type === 3 ? letters(n.textContent) : [n?.tagName === 'img' ? letters(n.attributes?.alt) : '', ...(n?.childNodes || []).map(words)].join(' ').trim());
function addNode(tree, node, parent) {
  if (!node || !Number.isFinite(node.id)) return;
  tree.set(node.id, { p: parent, tag: node.type === 2 && UNDRAWN.has(String(node.tagName).toLowerCase()), hidden: node.type === 2 && node.attributes?.hidden != null, style: node.type === 2 && hidingStyle(node.attributes?.style), ...(node.type === 3 && { text: letters(node.textContent) }) });
  for (const c of node.childNodes || []) addNode(tree, c, node.id);
}
// whether a node is drawn: no undrawn node above it (a node never seen counts as drawn)
function drawn(tree, id) {
  for (let n = tree.get(id), k = 0; n && k < 400; n = tree.get(n.p), k++) if (n.tag || n.hidden || n.style) return false;
  return true;
}
// The words that came to be seen under a node that was hidden until now.
function shownWords(tree, id) {
  // a page that shows and hides something all the time is not walked through for ever
  if ((tree.walked = (tree.walked || 0) + tree.size) > 5e6) return '';
  let out = '';
  for (const [at, n] of tree) if (n.text && out.length < 400) { for (let p = n.p, k = 0; p != null && k < 400; p = tree.get(p)?.p, k++) if (p === id) { if (drawn(tree, at)) out += ' ' + n.text; break; } }
  return out.trim();
}
// news: a Map that gets the letters of words that were not there before, by the node of the page they came into.
function visibleMutation(tree, d, news) {
  let seen = false, reveals = 0;
  const fresh = new Set(), came = (n, id) => { while (fresh.has(id)) id = tree.get(id)?.p; if (n) news.set(id, (news.get(id) || 0) + n); };
  for (const r of d.removes || []) { if (!seen && drawn(tree, r.id) && drawn(tree, r.parentId)) seen = true; tree.delete(r.id); }
  for (const a of d.adds || []) {
    if (drawn(tree, a.parentId) && !undrawn(a.node)) { seen = true; came(words(a.node).length, a.parentId); }
    addNode(tree, a.node, a.parentId);
    if (a.node) fresh.add(a.node.id);
  }
  for (const t of d.texts || []) {
    const n = tree.get(t.id), text = letters(t.value), shown = drawn(tree, t.id);
    if (shown) { seen = true; if (text !== n?.text) came(text.length, t.id); }
    if (n) n.text = text;
  }
  for (const a of d.attributes || []) {
    const attrs = a.attributes || {}, n = tree.get(a.id), was = drawn(tree, a.id);
    if (n && 'hidden' in attrs) n.hidden = attrs.hidden != null;
    // a style is its text, or (an incremental style change) an object of changed properties
    if (n && 'style' in attrs) {
      const st = attrs.style;
      if (st && typeof st === 'object') { if ('display' in st || 'visibility' in st) n.style = /^none$/i.test(String(st.display || '')) || /^hidden$/i.test(String(st.visibility || '')); }
      else n.style = hidingStyle(st);
    }
    const now = drawn(tree, a.id);
    if (!seen && Object.keys(attrs).length && (was || now)) seen = true;
    if (n && !was && now && reveals++ < 3) came(shownWords(tree, a.id).length, a.id);
  }
  return seen;
}
// A bucket also says when the most words of it came and at which node: news { ts, n, by }.
export function addVideoChanges(buckets, tabId, events, from, to) {
  const tree = treeOf(buckets, tabId);
  for (const e of events) {
    if (!Number.isFinite(e?.timestamp)) continue;
    let change = false;
    const news = new Map();
    if (e.type === EV.FullSnapshot) {
      tree.clear();
      addNode(tree, e.data?.node, null);
      change = true;
    } else if (e.type === EV.Incremental && e.data?.source === SRC.Mutation) change = visibleMutation(tree, e.data, news);
    if (!change || e.timestamp < from || e.timestamp > to) continue;
    const key = `${tabId}:${Math.floor(e.timestamp / CHANGE_MS)}`;
    if (!buckets.has(key)) buckets.set(key, { ts: e.timestamp, tabId });
    const b = buckets.get(key);
    for (const [by, n] of news) if (n >= NEWS_LETTERS && !(n <= b.news?.n)) b.news = { ts: e.timestamp, n, by };
  }
}

// Change times of the model's lanes, sorted. An indexed model carries them (videoChanges, scanned with the activity);
// a model with its events in memory is scanned here. A screen lane's changed frames count as change.
// (pageChanges: the same with the tab of each, of page tabs alone.)
export function pageChanges(model) {
  if (model.videoChanges) return [...model.videoChanges].sort((a, b) => a.ts - b.ts);
  const buckets = new Map();
  for (const t of model.tabs) if (t.events) addVideoChanges(buckets, t.tabId, t.events, model.start, model.end);
  return [...buckets.values()].sort((a, b) => a.ts - b.ts);
}
export function videoChanges(model) {
  let list = model.videoChanges;
  if (!list) {
    const buckets = new Map();
    for (const t of model.tabs) if (t.events) addVideoChanges(buckets, t.tabId, t.events, model.start, model.end);
    list = [...buckets.values()];
  }
  const screens = new Set(model.tabs.filter((t) => t.kind === 'screen').map((t) => t.tabId));
  const shot = screens.size ? model.act.filter((a) => screens.has(a.tabId)).map((a) => a.ts) : [];
  return [...list.map((c) => c.ts), ...shot].sort((a, b) => a - b);
}

export function videoActivity(model) {
  const fromEvents = new Map();
  if (!model.videoEventActivity) {
    for (const t of model.tabs) if (t.events) addVideoEventActivity(fromEvents, t.tabId, t.events, model.start, model.end);
  }
  return [
    ...(model.videoEventActivity || fromEvents.values()),
    ...model.steps.filter(s => VIDEO_STEPS.has(s.kind)).map(s => ({ ts: s.ts, tabId: s.tabId, w: ACT_STEP })),
  ];
}

// The lanes of the default cut: the tabs something happened in. When nothing happened in any of them (an agent that
// only read a page, a recording left open and stopped by its idle timer), the pages that were captured are the
// video: a recording with a captured page always has a default cut.
export function actedTabIds(model, hidden = [], activity = videoActivity(model)) {
  const excluded = new Set(hidden);
  const active = new Set(activity.map(a => a.tabId));
  const shown = model.tabs.filter(t => !t.emptyReplay && !t.errorOnly && !excluded.has(t.tabId));
  const acted = shown.filter(t => !t.idle || active.has(t.tabId));
  return (acted.length ? acted : shown).map(t => t.tabId);
}

export function excludeVideoLanes(model, excluded) {
  return model && excluded?.size ? selectVideoModel(model, model.tabs.filter(t => !excluded.has(t.tabId)).map(t => t.tabId)) : model;
}

// The default SOP: no lane that only failed to load, and no step taken on a page that failed to load. Notes stay.
export function withoutFailedPages(model) {
  const byId = new Map(model.tabs.map((t) => [t.tabId, t]));
  const lanes = new Set(model.tabs.filter((t) => t.errorOnly).map((t) => t.tabId));
  const failedStep = (s) => s.kind !== 'note' && !!byId.get(s.tabId) && !!failedAt(byId.get(s.tabId), s.ts);
  if (!lanes.size && !model.steps.some(failedStep)) return model;
  const m = excludeVideoLanes(model, lanes);
  return { ...m, steps: m.steps.filter((s) => !failedStep(s)) };
}

export function videoRangeStart(model, selected, activity) {
  if (model.tabs.some(t => selected.has(t.tabId) && automaticScreen(t))) return model.start;
  let start = model.playStart;
  for (const a of activity) if (selected.has(a.tabId)) start = Math.min(start, a.ts - LEAD_IN_MS);
  return Math.max(start, model.start);
}

export function screenDirector(model) {
  const screens = model.tabs.filter(automaticScreen);
  if (!screens.length) return null;
  const spans = screens.flatMap(t => {
    const base = { tabId: t.tabId, foreground: t.screen.foreground || [],
      priority: t.screen.source === 'agent-app' ? 2 : t.screen.surface === 'window' ? 1 : 0 };
    const out = [];
    let from = Math.max(t.start, t.screen.firstFrameAt);
    const to = t.held ? t.end : Math.min(t.end, t.screen.endedAt || t.end);
    for (const gap of t.screen.gaps || []) {
      if (gap.from > from && from < to) out.push({ ...base, from, to: Math.min(to, gap.from) });
      from = Math.max(from, gap.to ?? to);
    }
    if (from < to) out.push({ ...base, from, to });
    return out;
  }).sort((a, b) => b.priority - a.priority || b.from - a.from);
  const fallback = excludeVideoLanes(model, new Set(screens.map(t => t.tabId)));
  const pages = new Map(fallback.tabs.filter(t => t.kind !== 'screen' && !t.emptyReplay && !t.errorOnly).map(t => [t.tabId, t]));
  const actions = taskActions(fallback).filter(a => {
    const page = pages.get(a.tabId);
    return page && !(a.kind === 'nav' && a.ts < page.start + 500) && !failedAt(page, a.ts);
  });
  const decisions = spans.flatMap(s => [{ ts: s.from }, { ts: s.to }, ...s.foreground]);
  for (const a of actions) decisions.push(a, { ts: a.ts + TAIL_MS });
  const live = ts => spans.find(s => ts >= s.from && ts < s.to);
  function at(ts) {
    const lane = live(ts);
    if (!lane) return null;
    if (lane.priority === 2) return lane.tabId;
    const action = actions[upperBound(actions, ts) - 1];
    if (action && ts < action.ts + TAIL_MS && live(action.ts) === lane) {
      const focus = lane.foreground[upperBound(lane.foreground, action.ts) - 1];
      if (focus && focus.tabId !== action.tabId && lane.foreground[upperBound(lane.foreground, ts) - 1] === focus &&
          !failedAt(pages.get(action.tabId), ts)) return action.tabId;
    }
    return lane.tabId;
  }
  return { at, spans, decisions, fallback };
}

function screenMoments(spans, tabs) {
  const keep = [];
  for (const { from, to, tabId } of spans) {
    const { act, startedAt } = tabs.get(tabId).screen;
    if (!act) { keep.push({ from, to }); continue; }
    keep.push({ from, to: Math.min(from + TAIL_MS, to) }, { from: Math.max(from, to - TAIL_MS), to });
    for (let i = 0; i < act.length; i++) {
      if (!act[i]) continue;
      const t = startedAt + i * 1000;
      if (t < to && t + 1000 > from) keep.push({ from: Math.max(from, t - LEAD_MS), to: Math.min(to, t + 1000 + TAIL_MS) });
    }
  }
  return keep;
}

export function selectVideoModel(model, tabIds) {
  if (tabIds == null) return model;
  const allowed = new Set(tabIds);
  return {
    ...model,
    tabs: model.tabs.filter((t) => allowed.has(t.tabId)),
    act: model.act.filter((a) => allowed.has(a.tabId)),
    steps: model.steps.filter((s) => allowed.has(s.tabId) || s.kind === 'note'),
    ...(model.videoEventActivity && { videoEventActivity: model.videoEventActivity.filter(a => allowed.has(a.tabId)) }),
    ...(model.videoChanges && { videoChanges: model.videoChanges.filter(c => allowed.has(c.tabId)) }),
    ...(model.screenSteps && { screenSteps: model.screenSteps.filter(s => allowed.has(s.tabId)) }),
  };
}

// noteTs: when the notes to show were written. A note is narration, not activity, so idle skipping would jump over
// one written while nothing happened (the task note before the first click, the result note after the last);
// its moment is kept, with a short stretch of the page after it.
// changes: sorted change times of the lanes in the video. A wait between moments with a change in it is returned too,
// with its rate (recording ms per output ms at the chosen speed).
function playbackRanges(range, act, speed, skip, noteTs = [], changes = [], keep = [], recorded = false) {
  if (!skip || range.to - range.from <= IDLE_MS) return [range];
  const ranges = [];
  const gap = IDLE_MS / Math.min(speed, 2);
  const add = (from, to) => {
    const last = ranges.at(-1);
    if (last && from - last.to <= gap) last.to = Math.max(last.to, to);
    else ranges.push({ from, to });
  };
  add(range.from, Math.min(range.to, range.from + TAIL_MS));
  const moments = [
    ...keep.filter(s => s.from < range.to && s.to > range.from).map(s => ({ from: Math.max(range.from, s.from), to: Math.min(range.to, s.to) })),
    ...act.filter((a) => a.w >= 2 && a.ts >= range.from && a.ts <= range.to).map((a) => ({ from: Math.max(range.from, a.ts - LEAD_MS), to: Math.min(range.to, a.ts + TAIL_MS) })),
    ...noteTs.filter((ts) => ts >= range.from && ts <= range.to).map((ts) => ({ from: Math.max(range.from, Math.min(ts, range.to - NOTE_TAIL_MS * speed)), to: Math.min(range.to, ts + NOTE_TAIL_MS * speed) })),
  ].sort((a, b) => a.from - b.from);
  for (const m of moments) add(m.from, m.to);
  if (range.to - ranges.at(-1).to <= gap) ranges.at(-1).to = range.to;
  // the waits between the moments, and after the last, by the walkthrough's one rule (core/waits.js)
  const gaps = [...ranges.slice(1).map((r, i) => ({ from: ranges[i].to, to: r.from })), { from: ranges.at(-1).to, to: range.to }];
  const played = playWaits(gaps, changeIn(changes), recorded ? Infinity : undefined);
  const out = [];
  for (const [i, r] of ranges.entries()) {
    out.push(r);
    if (played[i]) out.push(played[i]);
  }
  return out;
}

const frameCeil = (frames) => Math.ceil(frames - 1e-8);

// Idle skipping keeps moments, not lanes: a lane whose moments add up to less than HOLD_MS of video (a page that
// was only read, one click just before the stop) would flash by, and a lane nothing was done in would not be shown
// at all. Each such lane of a whole-recording cut gets the rest of its hold from the recording's own skipped time:
// its last shot runs on into the skipped time after it, then starts earlier in the skipped time before it; a lane
// never shown gets one shot from where its page first stands. The cut made so far is not decided again: its shots
// keep their lanes and lengths, and only skipped time is added, no more than the hold needs. A long idle recording
// stays short, and a recording with less skipped time than the holds need gives what it has.
// A page that failed to load stays out of a hold as it stays out of the cut.
// need: the hold in frames. siteOf(tabId, ts): the scene name of a lane at a time. failed(tabId): the spans
// [{ t0, t1 }] the cut leaves out for that lane (for the grid, null: every lane's).
function holdLanes(plan, tabs, range, need, siteOf, failed) {
  const { dt } = plan;
  // the frames from `from` up to `to` before the lane's first failed moment; back: from `to` down to `from`
  const room = (from, to, tabId, back = false) => {
    for (const s of failed(tabId)) {
      if (s.t1 > from && s.t0 < to) { if (back) from = Math.max(from, s.t1); else to = Math.min(to, s.t0); }
    }
    return Math.max(0, Math.floor((to - from) / dt + 1e-6));
  };
  const end = (p) => Math.max(p.span.to, p.span.from + p.span.frames * dt);
  const shown = (tabId) => plan.scenes.reduce((n, s) => n + (s.tabId === tabId ? s.frames - s.cardFrames : 0), 0);
  let added = 0;
  for (const tab of plan.scenes.some((s) => s.tabId == null) ? [{ tabId: null }] : tabs) {
    const all = plan.scenes.flatMap((scene) => scene.spans.map((span) => ({ scene, span })));
    const mine = all.filter((p) => p.scene.tabId === tab.tabId);
    let rest = need - shown(tab.tabId);
    if (rest <= 0) continue;
    const first = Math.max(range.from, Number.isFinite(tab.start) ? tab.start : range.from);
    if (!mine.length) {
      // never shown: the first skipped time from its page's start that holds it whole, else the longest there is
      let best = null;
      for (let i = 0, from = first; i <= all.length; i++) {
        const frames = Math.min(rest, room(from, i < all.length ? all[i].span.from : range.to, tab.tabId));
        if (frames > (best ? best.frames : 0)) best = { i, from, frames };
        if (frames === rest || i === all.length) break;
        from = Math.max(from, end(all[i]));
      }
      if (!best || best.frames * 3 < need) continue;
      const visit = { tabId: tab.tabId, site: siteOf(tab.tabId, best.from), outputFrame: 0, cardFrames: 0, frames: best.frames,
        spans: [{ from: best.from, to: best.from + best.frames * dt, frames: best.frames }] };
      const before = all[best.i - 1]?.scene, after = all[best.i]?.scene;
      let at = after ? plan.scenes.indexOf(after) : plan.scenes.length;
      if (after && before === after) {
        // between two shots of one scene: the scene is cut in two around the visit
        const k = after.spans.indexOf(all[best.i].span);
        const tail = { ...after, cardFrames: 0, spans: after.spans.splice(k) };
        delete tail.notes;
        tail.frames = tail.spans.reduce((n, x) => n + x.frames, 0);
        after.frames -= tail.frames;
        plan.scenes.splice(++at, 0, tail);
      }
      plan.scenes.splice(at, 0, visit);
      added += best.frames;
      continue;
    }
    const last = mine.at(-1), li = all.indexOf(last);
    const more = last.span.rate ? 0 : Math.min(rest, room(end(last), Math.min(range.to, all[li + 1] ? all[li + 1].span.from : Infinity), tab.tabId));
    if (more) {
      last.span.frames += more;
      last.span.to = Math.min(range.to, last.span.from + last.span.frames * dt);
      last.scene.frames += more;
      added += more;
      rest -= more;
    }
    if (rest <= 0) continue;
    let si = li;
    while (si > 0 && all[si - 1].scene.tabId === tab.tabId && Math.abs(end(all[si - 1]) - all[si].span.from) < dt) si--;
    const shot = all[si];
    let prev = all[si - 1];
    const joined = (a, b) => !!a && Math.abs(end(a) - b.span.from) < 1e-3;
    // its moment opens with the lead-in to its action, shown on the lane the cut came from: that is its own time
    if (joined(prev, shot) && !prev.span.rate && !shot.span.rate && !joined(all[si - 2], prev) && prev.span.frames * dt <= LEAD_MS + 1e-6
      && !(prev.scene.cardFrames && prev.scene.spans[0] === prev.span) && shown(prev.scene.tabId) - prev.span.frames >= need
      && room(prev.span.from, shot.span.from, tab.tabId, true) === prev.span.frames) {
      const n = prev.span.frames;
      Object.assign(shot.span, { from: prev.span.from, frames: shot.span.frames + n });
      shot.scene.frames += n;
      prev.scene.frames -= n;
      prev.scene.spans.splice(prev.scene.spans.indexOf(prev.span), 1);
      if (!prev.scene.spans.length) plan.scenes.splice(plan.scenes.indexOf(prev.scene), 1);
      rest -= n;
      prev = all[si - 2];
    }
    const lead = joined(prev, shot) || shot.span.rate ? 0 : Math.min(rest, room(Math.max(first, prev ? end(prev) : first), shot.span.from, tab.tabId, true));
    if (lead > 0) {
      Object.assign(shot.span, { from: shot.span.from - lead * dt, frames: shot.span.frames + lead });
      shot.scene.frames += lead;
      added += lead;
    }
  }
  plan.frames = 0;
  for (const scene of plan.scenes) { scene.outputFrame = plan.frames; plan.frames += scene.frames; }
  plan.skippedMs = Math.max(0, plan.skippedMs - added * dt);
  return plan;
}

// A note card: the note's headline and, when it has a title, the start of its text. Shown longer for longer text.
export function noteCard(step) {
  const title = String(step.title || step.label || '').trim();
  const text = title ? String(step.text || '').replace(/\s+/g, ' ').trim() : '';
  const body = text.length > NOTE_CARD_CHARS ? text.slice(0, NOTE_CARD_CHARS - 1).trimEnd() + '…' : text;
  const headline = noteHeadline(step);
  return { title: headline, text: body, ms: Math.min(NOTE_MAX_MS, NOTE_MS + 25 * (headline.length + body.length)) };
}

export function buildScenePlan(model, { range, tabIds, fps = 30, speed = 1, skip = false, titleCard = false, layout = 'director', notes = false, includeFailed = true, recorded = false, settle = false }) {
  const selected = selectVideoModel(model, tabIds);
  const m = skip ? walkthroughScreens(selected) : selected;
  const frozen = m !== selected;
  const dt = 1000 / fps * speed;
  // fastMs: recording time played faster than the chosen speed (the walkthrough's waits); fastFrames: its frames
  const plan = { dt, frames: 0, skippedMs: 0, failedMs: 0, fastMs: 0, fastFrames: 0, scenes: [] };
  if (codingOnly(model) && range.from < range.to) {
    const chat = asideTranscript(model.chat).map(m => ({ ...m, t: m.ts - model.start }));
    const spans = [], notes = [];
    if (skip) {
      for (const { card } of recordedOrder({ durationMs: model.end - model.start, lanes: [] }, chat)) {
        const at = model.start + card.asideAt;
        if (at < range.from || at > range.to) continue;
        const frames = Math.ceil(card.ms / dt);
        notes.push({ ...card, asideAt: at, frames });
        plan.frames += frames;
      }
    } else {
      plan.frames = Math.ceil((range.to - range.from) / dt);
      spans.push({ from: range.from, to: range.to, frames: plan.frames });
    }
    if (plan.frames) plan.scenes.push({ at: range.from, tabId: null, site: 'Conversation', outputFrame: 0, cardFrames: skip ? plan.frames : 0, frames: plan.frames, spans, notes });
    return plan;
  }
  if (!m.tabs.length || !(range.from < range.to)) return plan;
  const activity = [...m.act];
  const strong = new Set(activity.filter(a => a.w >= ACT_STEP).map(a => activityKey(a.tabId, a.ts)));
  for (const a of videoActivity(m).sort((a, b) => a.ts - b.ts)) {
    const key = activityKey(a.tabId, a.ts);
    if (strong.has(key)) continue;
    activity.push(a);
    strong.add(key);
  }
  activity.sort((a, b) => a.ts - b.ts);
  // The whole recording (as every default cut asks for it: from the trimmed video start to the end) shows every
  // note, also one written before the first activity, which sits before that start: its card opens the video.
  // A range the person selected shows the notes inside it.
  const whole = Number.isFinite(model.playStart) && Number.isFinite(model.end) && range.from <= model.playStart + 1 && range.to >= model.end - 1;
  const task = hasTaskChat(m.chat);
  const linked = task && m.chat.some(c => c.task);
  const nativeAsk = linked && m.chat.some(c => c.task && c.role === 'person');
  const coverage = layout === 'director' || frozen ? screenDirector(m) : null;
  const monitor = layout === 'director' ? coverage : null;
  const noteSteps = notes ? m.steps.filter((s) => s.kind === 'note' && monitor?.at(s.ts) == null && (whole || s.ts >= range.from) && s.ts <= range.to &&
    !(linked && /^result$/i.test(noteHeadline(s))) && !(nativeAsk && /^task$/i.test(noteHeadline(s)))) : [];
  const moments = noteSteps.map(s => s.ts);
  if (task) moments.push(...m.chat.map(c => c.ts));
  const byTab = new Map(m.tabs.map((t) => [t.tabId, t]));
  const keep = skip && coverage ? screenMoments(coverage.spans, byTab) : [];
  const ranges = playbackRanges(range, activity, speed, skip, moments, skip ? videoChanges(m) : [], keep, recorded);
  const scale = Math.max(1, speed / 4);
  const cutFailed = !includeFailed && m.tabs.some((t) => t.failed?.length);
  const failedNow = (tabId, ts) => (cutFailed ? failedAt(byTab.get(tabId) || {}, ts) : null);
  const act = activity.filter((a) => a.w >= ACT_STEP && a.ts <= range.to && !failedNow(a.tabId, a.ts));
  const decisions = act.flatMap((a) => [{ ts: a.ts - 500 * scale }, { ts: a.ts + 2500 * scale }]);
  if (coverage) for (const d of coverage.decisions) decisions.push(d);
  const actions = task ? taskActions(m).filter(a => m.tabs.some(t => t.tabId === a.tabId)) : [];
  for (const a of actions) decisions.push({ ts: a.ts });
  for (const s of m.screenSteps || []) {
    decisions.push({ ts: s.ts });
    if (task && s.kind === 'marker') decisions.push({ ts: s.ts + SCREEN_HOLD_MS + 1 });
  }
  for (const t of m.tabs) {
    if (frozen) {
      decisions.push({ ts: t.start }, { ts: t.closedAt ?? t.end });
      for (const s of t.frozen || []) decisions.push({ ts: s.t0 }, { ts: s.t1 });
    }
    let last = hostOf(t.firstUrl || t.url);
    for (const nav of t.navs) {
      const site = hostOf(nav.url);
      if (site !== last) decisions.push({ ts: nav.ts });
      last = site;
    }
  }
  if (cutFailed || frozen) for (const t of m.tabs) for (const s of t.failed || []) decisions.push({ ts: s.t0 }, { ts: s.t1 });
  decisions.sort((a, b) => a.ts - b.ts);
  const director = createDirector();
  const base = monitor?.fallback.tabs.length ? monitor.fallback : m;
  const directorModel = { tabs: base.tabs, act: monitor ? act.filter(a => !automaticScreen(byTab.get(a.tabId))) : act, screenSteps: base.screenSteps };
  const byId = new Map(m.tabs.map((t) => [t.tabId, t]));
  const siteOf = (tabId, ts) => {
    const tab = byId.get(tabId);
    return tabId == null ? 'Grid' : tab.kind === 'screen' ? (tab.screen.surface === 'monitor' ? 'Screen' : 'App window') : hostOf(urlAt(tab, ts)) || 'Unknown site';
  };
  let ni = 0;
  // covered: output time so far, in recording ms at the chosen speed; shownMs: the recording time it shows
  let covered = 0, shownMs = 0, lastTo = null, lastEnd = null;
  for (const r of ranges) {
    // a wait plays rate times faster: each of its frames steps rdt of recording time
    const rate = r.rate || 1, rdt = dt * rate;
    const startFrame = frameCeil(covered / dt);
    // a range that follows the previous one with no time between starts where that one's last frame ended
    const joined = lastTo != null && Math.abs(r.from - lastTo) < 1e-6;
    const origin = joined ? Math.min(r.to, lastEnd) : r.from + Math.max(0, startFrame * dt - covered) * rate;
    covered = joined ? startFrame * dt + (r.to - origin) / rate : covered + (r.to - r.from) / rate;
    shownMs += r.to - r.from;
    // a wait ends on a whole frame at or before its end, so the moment after it starts no later than its own start
    const n = rate > 1 ? Math.max(1, Math.floor(covered / dt + 1e-8) - startFrame) : frameCeil(covered / dt) - startFrame;
    if (rate > 1) covered = (startFrame + n) * dt;
    lastTo = r.to;
    lastEnd = origin + n * rdt;
    if (rate > 1) { plan.fastMs += r.to - r.from; plan.fastFrames += n; }
    let frame = 0;
    let j = upperBound(decisions, origin);
    director.lastCut = -Infinity;
    while (frame < n) {
      const from = origin + frame * rdt;
      const current = actions[upperBound(actions, from) - 1];
      const screen = task && base.screenSteps?.length ? screenFocusAt(base.screenSteps, from) : null;
      let tabId = layout === 'director' ? monitor?.at(from) ?? screen?.laneId ?? current?.tabId ?? decideTab(director, directorModel, from, { speed: speed * rate }) : null;
      const coveredNow = frozen && m.tabs.some(t => frozenAt(t, from));
      let omit = false;
      if (coveredNow) {
        const usable = t => t && (t.kind === 'screen' ? hasScreenFrame(t, from)
          : !t.emptyReplay && !t.errorOnly && t.start <= from && from < (t.closedAt ?? range.to) && !failedAt(t, from));
        if (!usable(byTab.get(tabId))) {
          const other = m.tabs.find(usable);
          if (!other) omit = true;
          else if (layout === 'director') tabId = other.tabId;
        }
      }
      if (cutFailed || omit) {
        const spans = omit ? [] : tabId != null ? [failedNow(tabId, from)] : m.tabs.map((t) => failedNow(t.tabId, from));
        if (omit || spans.every(Boolean)) {
          while (j < decisions.length && decisions[j].ts <= from) j++;
          const until = Math.min(...spans.map((s) => s.t1), decisions[j]?.ts ?? Infinity);
          const skip = Math.min(n, Math.max(frame + 1, frameCeil((until - origin) / rdt))) - frame;
          if (!omit) plan.failedMs += skip * rdt;
          shownMs -= skip * rdt;
          covered -= skip * dt;
          if (rate > 1) { plan.fastMs -= skip * rdt; plan.fastFrames -= skip; }
          frame += skip;
          continue;
        }
      }
      // a note is due at the first frame at or after it; one in the last frame's own interval is due on that frame,
      // because no later frame of this stretch exists to carry it
      const due = [];
      const dueBy = frame === n - 1 ? Math.max(from, r.to) : from;
      while (ni < noteSteps.length && noteSteps[ni].ts <= dueBy + 1e-6) due.push(noteCard(noteSteps[ni++]));
      let scene = plan.scenes.at(-1);
      const site = siteOf(tabId, from);
      if (!scene || scene.tabId !== tabId || scene.site !== site || due.length) {
        const cards = due.map((n) => ({ title: n.title, text: n.text, frames: Math.max(1, Math.round(n.ms * fps / 1000)) }));
        const cardFrames = cards.length ? cards.reduce((sum, c) => sum + c.frames, 0)
          : tabId != null && titleCard ? Math.max(1, Math.round(TITLE_MS * fps / 1000)) : 0;
        scene = { tabId, site, outputFrame: plan.frames, cardFrames, frames: cardFrames, spans: [], ...(cards.length && { notes: cards }) };
        plan.scenes.push(scene);
        plan.frames += cardFrames;
      }
      let next = n;
      if (tabId != null) {
        while (j < decisions.length && decisions[j].ts <= from) j++;
        for (const ts of [decisions[j]?.ts, director.lastCut + quietShotMs(speed * rate), director.lastCut + minShotMs(speed * rate)]) {
          if (ts > from) next = Math.min(next, Math.max(frame + 1, frameCeil((ts - origin) / rdt)));
        }
      } else if (cutFailed || frozen) {
        while (j < decisions.length && decisions[j].ts <= from) j++;
        if (decisions[j]?.ts > from) next = Math.min(next, Math.max(frame + 1, frameCeil((decisions[j].ts - origin) / rdt)));
      }
      const noteAt = noteSteps[ni]?.ts;
      if (noteAt > from && noteAt <= r.to + 1e-6) next = Math.min(next, Math.max(frame + 1, Math.min(n - 1, frameCeil((noteAt - origin) / rdt))));
      const frames = next - frame;
      const previous = scene.spans.at(-1);
      const to = Math.min(r.to, origin + next * rdt);
      if (frame > 0 && previous && (previous.rate || 1) === rate && Math.abs(previous.to - from) < 1e-5) {
        previous.to = to;
        previous.frames += frames;
      } else scene.spans.push(rate > 1 ? { from, to, frames, rate } : { from, to, frames });
      plan.frames += frames;
      scene.frames += frames;
      frame = next;
    }
  }
  plan.skippedMs = Math.max(0, range.to - range.from - shownMs);
  if (settle && !skip && range.to === m.end && m.heldTo == null && m.browserEnd?.tabId != null) {
    const tab = byTab.get(m.browserEnd.tabId);
    const scene = plan.scenes.at(-1), span = scene?.spans.at(-1);
    const page = tab && !tab.emptyReplay && (scene?.tabId === tab.tabId || scene?.tabId == null);
    const post = m.chat?.findLast(c => c.src === 'post');
    const end = m.browserEnd.to;
    if (span?.to === m.end && span.from <= end && (page || post?.ts > span.from + (span.frames - 1) * dt)) {
      const held = end < span.to ? span.frames - frameCeil((end - span.from) / dt) : 0;
      const frames = Math.max(0, Math.ceil(TAIL_MS * fps / 1000) - held);
      span.to = end;
      span.settle = true;
      span.frames += frames;
      scene.frames += frames;
      plan.frames += frames;
    }
  }
  const failedOf = (tabId) => (!cutFailed ? [] : tabId == null ? m.tabs.flatMap((t) => t.failed || []) : byTab.get(tabId)?.failed || []);
  return skip && whole && !coverage ? holdLanes(plan, m.tabs, range, Math.round(HOLD_MS * fps / 1000), siteOf, failedOf) : plan;
}

// How many frames at the end of a plan only hold the last picture after the recording itself has ended (recordedTo).
export function heldFrames(scene, recordedTo) {
  let held = 0;
  for (const { from, to, frames } of scene?.spans.toReversed() || []) {
    if (!(to > recordedTo)) break;
    held += Math.min(frames, Math.round(frames * (to - recordedTo) / (to - from)));
  }
  return held;
}

function timestamp(frame, fps) {
  const ms = Math.round(frame * 1000 / fps);
  const p = (v, n = 2) => String(v).padStart(n, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`;
}

export function chapterList(scenes, fps, formatSite = redactPlain) {
  return scenes.map((s) => `${timestamp(s.outputFrame, fps)}\t${formatSite(s.site)}\n`).join('');
}
