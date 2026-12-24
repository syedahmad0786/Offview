// The media timeline: one plain description of a recording that the timeline command, the edit compiler
// and the media renderer share. Pure: no DOM and no chrome APIs. Built from the replay overview (core/session.js)
// plus, for a sealed recording, the event activity and verified-empty lanes the media page scans once.
// Times are whole milliseconds from the start of the recording; lanes are numbered from 1 in overview order.
import { buildScenePlan, actedTabIds, videoActivity } from './export-scenes.js';
import { blankMs, gapLabel, failedAt } from './lane-health.js';
import { isMinorStep, stepText, upperBound } from './session.js';
import { studioOnly } from './conversation.js';
import { withoutScreens } from './screen-model.js';
import { CLOSING_HOLD_MS } from './recording-end.js';

const QUIET = new Set(['note', 'marker']);
export const BUSY_LEAD_MS = 700, BUSY_TAIL_MS = 1500;
const LOAD_MAX_MS = 120000;
const CHANGE_GAP_MS = 1500;
const BUSY_STEPS = new Set(['click', 'type', 'key', 'select', 'toggle']);
const pageKey = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin + u.pathname + u.search : ''; } catch { return ''; } };
const ms = (x) => Math.max(0, Math.round(x));

export function pageOnlyModel(model) {
  const pages = withoutScreens(model);
  const end = Math.min(pages.end + BUSY_TAIL_MS, pages.session.endedAt, pages.session.trim?.to ?? Infinity);
  return end > pages.end ? { ...pages, end } : pages;
}

// model: buildReplayOverview(...) result. empty: tab ids whose recorded pages are verified blank. activity: event
// activity items ({ ts, tabId, w }) or null when the recording has not been scanned (a live recording). changes:
// when a lane's page visibly changed ({ ts, tabId }, core/export-scenes.js addVideoChanges), or null when not scanned.
export function buildMediaTimeline(model, { empty = [], activity = null, changes = null, snapshots = null } = {}) {
  const start = model.start, end = Math.max(model.start, model.end);
  const blank = new Set(empty);
  const tabs = model.tabs.map((t) => (blank.has(t.tabId) && !t.emptyReplay ? { ...t, emptyReplay: true } : t));
  const scanned = { ...model, tabs, ...(activity ? { videoEventActivity: activity } : {}) };
  const laneOf = new Map(tabs.map((t, i) => [t.tabId, i + 1]));
  const seen = videoActivity(scanned);
  // The default cut. When nothing happened in any lane it is every captured page (export-scenes.js), so "in the
  // cut" and "something happened here" are told apart.
  const acted = new Set(actedTabIds(scanned, [], seen));
  const active = new Set(seen.map((a) => a.tabId));
  const range = { from: start, to: end };
  // The first moment a lane has a page to draw: its first full snapshot (a tab's steps and the director's cut to it
  // can come up to a second earlier).
  const firstPage = (t) => {
    const first = (t.spans || []).reduce((a, p) => (!a || p.t0 < a.t0 ? p : a), null);
    return ms((Number.isFinite(first?.firstFull) ? Math.max(t.start, first.firstFull) : t.start) - start);
  };
  const lanes = tabs.map((t, i) => {
    const screen = t.kind === 'screen';
    // a tab whose last page failed after others had loaded is left out only for that page's time
    const failed = !!(t.errorOnly || t.loadError && !t.failed?.length);
    const flags = [];
    if (screen) flags.push('screen');
    if (t.emptyReplay) flags.push('blank');
    if (failed) flags.push('load_error');
    if (!screen && !t.emptyReplay && t.idle && !active.has(t.tabId)) flags.push('no_activity');
    if (!screen && t.stylesMissing > 0) flags.push('styles_missing');
    if (!screen && t.assetsMissing > 0) flags.push('pictures_missing');
    for (const s of t.life || []) if ((s.kind === 'gap' || s.kind === 'interrupted') && !flags.includes('gaps')) flags.push('gaps');
    return {
      lane: i + 1, tabId: t.tabId, kind: screen ? 'screen' : 'page', url: t.firstUrl || t.url || '', title: t.title || '',
      fromMs: ms(t.start - start), toMs: ms(Math.min(end, t.end) - start), firstPageMs: screen ? ms(t.start - start) : firstPage(t),
      // toMs is the lane's last recorded event; its page stays on screen until the tab closes or the recording ends
      openToMs: ms(Math.min(end, Number.isFinite(t.closedAt) && t.closedAt > t.start ? Math.max(t.closedAt, t.end) : end) - start),
      steps: model.steps.filter((s) => s.tabId === t.tabId && !isMinorStep(s) && !QUIET.has(s.kind)).length,
      idle: !!t.idle, viewable: !screen && !t.emptyReplay && !failed, inCut: acted.has(t.tabId) && !screen && !failed,
      blankMs: screen ? 0 : ms(blankMs(t, range)), flags,
      // where a page that is shown otherwise had failed to load
      ...(!failed && t.failed?.length && { failed: t.failed.map((s) => ({ fromMs: ms(s.t0 - start), toMs: ms(s.t1 - start) })) }),
    };
  });
  const cut = lanes.filter((l) => l.inCut).map((l) => l.tabId);
  // Scenes: the director's cuts at normal speed over the lanes of the default cut (all viewable lanes when none acted).
  const sceneTabs = cut.length ? cut : lanes.filter((l) => l.viewable).map((l) => l.tabId);
  const scenes = [];
  if (sceneTabs.length && end > start) {
    const plan = buildScenePlan(scanned, { range, tabIds: sceneTabs, fps: 10, speed: 1, skip: false, titleCard: false, layout: 'director', notes: false });
    for (const s of plan.scenes) {
      if (!s.spans.length) continue;
      const fromMs = ms(s.spans[0].from - start), toMs = ms(s.spans.at(-1).to - start);
      const last = scenes.at(-1);
      if (last && last.tabId === s.tabId && last.toMs >= fromMs) { last.toMs = Math.max(last.toMs, toMs); continue; }
      if (toMs > fromMs) scenes.push({ scene: scenes.length + 1, lane: laneOf.get(s.tabId), tabId: s.tabId, fromMs, toMs });
    }
    if (scenes.length) { scenes[0].fromMs = 0; scenes.at(-1).toMs = ms(end - start); }
    // A scene starts where the one before ends, but not before its own lane has a first page to show (the director
    // may cut to a new tab up to a second before that): the page before stays up until then.
    for (let i = 1; i < scenes.length; i++) {
      const s = scenes[i];
      s.fromMs = Math.max(scenes[i - 1].toMs, Math.min(lanes[s.lane - 1]?.firstPageMs ?? 0, s.toMs - 1));
      scenes[i - 1].toMs = s.fromMs;
    }
  }
  const steps = [], notes = [], marks = [];
  for (const s of model.steps) {
    const laneNo = laneOf.get(s.tabId) ?? null, t = ms(s.ts - start);
    if (s.kind === 'note') notes.push({ t, lane: laneNo, step: s });
    else if (s.kind === 'marker') marks.push({ t, lane: laneNo, step: s });
    if (!isMinorStep(s) && s.kind !== 'gap') steps.push({ t, lane: laneNo, kind: s.kind, step: s });
  }
  for (const sc of scenes) sc.steps = steps.filter((x) => x.lane === sc.lane && x.t >= sc.fromMs && x.t < sc.toMs && !QUIET.has(x.kind)).length;
  const gaps = [];
  for (const t of tabs) for (const s of t.life || []) {
    if (s.kind !== 'gap' && s.kind !== 'interrupted') continue;
    const fromMs = ms(Math.max(start, s.t0) - start), toMs = ms(Math.min(end, s.t1) - start);
    if (toMs > fromMs) gaps.push({ lane: laneOf.get(t.tabId), fromMs, toMs, reason: s.kind === 'interrupted' ? 'Recording was interrupted' : gapLabel(s.reason) });
  }
  gaps.sort((a, b) => a.fromMs - b.fromMs);
  // The conversation between the person and the agent (core/conversation.js): one lane after every tab lane, so a
  // recording's lane numbers stay the same whether it has a conversation or not. It has no page of its own to draw.
  // (a message said after the last recorded page change, such as the agent's final answer, is at the end)
  const chat = (model.chat || []).filter(m => !studioOnly(m));
  const conversation = [];
  if (chat.length) {
    const laneNo = lanes.length + 1;
    const at = (c) => ms(Math.min(end, c.ts) - start);
    lanes.push({ lane: laneNo, tabId: null, kind: 'conversation', url: '', title: '', fromMs: at(chat[0]), toMs: ms(end - start), firstPageMs: at(chat[0]),
      steps: 0, idle: false, viewable: false, inCut: false, blankMs: 0, flags: ['conversation'], messages: chat.length });
    for (const c of chat) conversation.push({ t: at(c), lane: laneNo, message: c });
  }
  // For the director (core/story.js). loads: a navigation was committed and its page is not drawn yet (the lane's
  // first page included). busy: where something visibly happened in a lane: its interaction steps, scrolling and
  // typing, and navigations made after its first page; each moment padded by BUSY_LEAD_MS and BUSY_TAIL_MS.
  // copyOf: an earlier lane that shows the same address.
  const loads = [], busy = [];
  const firstAt = new Map();
  for (const l of lanes) {
    if (l.kind !== 'page') continue;
    const key = pageKey(l.url);
    if (key && firstAt.has(key)) l.copyOf = firstAt.get(key); else if (key) firstAt.set(key, l.lane);
  }
  for (const [i, t] of tabs.entries()) {
    const l = lanes[i];
    if (l.kind !== 'page') continue;
    const fulls = (t.spans || []).map((p) => p.firstFull).filter(Number.isFinite).sort((a, b) => a - b);
    const mine = model.steps.filter((s) => s.tabId === t.tabId);
    const pages = [];
    const ready = snapshots?.filter(p => p.tabId === t.tabId).sort((a, b) => a.ts - b.ts);
    for (const s of mine) {
      const returning = s.kind === 'spa' && s.url && pages.at(-1)?.excluded;
      if (s.kind !== 'nav' && s.kind !== 'excluded' && !returning) continue;
      const fromMs = ms(s.ts - start);
      if (s.kind === 'excluded') pages.push({ fromMs, excluded: true });
      else {
        if (!pages.length && s.url === l.url && fromMs <= l.firstPageMs + 50) continue;
        const full = ready ? ready[upperBound(ready, s.ts - 1)]?.ts : fulls.find(f => f >= s.ts);
        pages.push({ fromMs, url: s.url, readyMs: full == null ? null : ms(full - start) });
      }
    }
    if (pages.length) l.pages = pages;
    const commits = [t.start, ...mine.filter((s) => s.kind === 'nav').map((s) => s.ts)].sort((a, b) => a - b);
    let since = null;   // a navigation replaced by the next before its page was drawn: one load from the first
    for (const [k, at] of commits.entries()) {
      const drawn = fulls.find((f) => f >= at - 50);
      const next = commits[k + 1] ?? Infinity;
      if (drawn != null && drawn > next) { since ??= at; continue; }
      const from = since ?? at;
      since = null;
      if (drawn == null || drawn - from > LOAD_MAX_MS) continue;
      const fromMs = ms(from - start), toMs = ms(Math.min(end, drawn) - start);
      const last = loads.at(-1);
      if (last && last.lane === l.lane && fromMs <= last.toMs) last.toMs = Math.max(last.toMs, toMs);
      else if (toMs > fromMs) loads.push({ lane: l.lane, fromMs, toMs });
    }
    const moments = [
      ...mine.filter((s) => BUSY_STEPS.has(s.kind) || ((s.kind === 'nav' || s.kind === 'spa') && s.ts - start > l.firstPageMs + 50)).map((s) => s.ts),
      ...(activity || []).filter((a) => a.tabId === t.tabId).map((a) => a.ts),
    ].filter((ts) => !failedAt(t, ts)).sort((a, b) => a - b);
    for (const ts of moments) {
      const fromMs = Math.max(l.firstPageMs, ms(ts - BUSY_LEAD_MS - start)), toMs = Math.min(l.openToMs, ms(ts + BUSY_TAIL_MS - start));
      const last = busy.at(-1);
      if (last && last.lane === l.lane && fromMs <= last.toMs) last.toMs = Math.max(last.toMs, toMs);
      else if (toMs > fromMs) busy.push({ lane: l.lane, fromMs, toMs });
    }
  }
  // changing: where a lane's page visibly changed while nobody acted on it or not (a page loading, a list filling):
  // change times no more than CHANGE_GAP_MS apart are one span. The walkthrough's wait rule (core/waits.js) reads it.
  let changing = null;
  if (changes) {
    changing = [];
    const byLane = new Map();
    for (const c of changes) if (laneOf.has(c.tabId) && c.ts >= start && c.ts <= end) byLane.set(laneOf.get(c.tabId), [...(byLane.get(laneOf.get(c.tabId)) || []), ms(c.ts - start)]);
    for (const lane of [...byLane.keys()].sort((a, b) => a - b)) {
      for (const t of byLane.get(lane).sort((a, b) => a - b)) {
        const last = changing.at(-1);
        if (last && last.lane === lane && t - last.toMs <= CHANGE_GAP_MS) last.toMs = Math.max(last.toMs, t);
        else changing.push({ lane, fromMs: t, toMs: t });
      }
    }
  }
  const gestures = (activity || []).filter(a => laneOf.has(a.tabId)).map(a => ({ t: ms(a.ts - start), lane: laneOf.get(a.tabId) }));
  const last = model.browserEnd && tabs.find(t => t.tabId === model.browserEnd.tabId && !t.emptyReplay);
  return { start, end, durationMs: ms(end - start), scanned: !!activity, lanes, scenes, steps, notes, marks, gaps, conversation, loads, busy, gestures,
    ...(last && { ending: { lane: laneOf.get(last.tabId), t: ms(model.browserEnd.ts - start), holdMs: CLOSING_HOLD_MS } }), ...(changing ? { changing } : {}) };
}

// The same timeline as plain data an agent may read. R: text redactor (agent/redact.js); isPrivate(url): the
// person's "blur all text on this site"; summarize(step): a redacted step row.
export function publicTimeline(tl, { R, isPrivate = () => false, text = stepText } = {}) {
  const host = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
  const site = (l) => (l.kind === 'screen' ? 'Screen or app window' : l.kind === 'conversation' ? 'Conversation' : R.text(host(l.url)) || 'Recorded site');
  const priv = new Map(tl.lanes.map((l) => [l.lane, l.kind === 'page' && isPrivate(l.url)]));
  const sites = new Map(tl.lanes.map((l) => [l.lane, site(l)]));
  const changes = new Map();
  for (const l of tl.lanes) {
    const pages = [];
    let current = sites.get(l.lane);
    for (const [i, p] of (l.pages || []).entries()) {
      const shown = p.readyMs != null && p.readyMs < (l.pages[i + 1]?.fromMs ?? Infinity);
      const next = shown ? R.text(host(p.url)) || 'Recorded site' : null;
      if (next === current) continue;
      pages.push({ t: shown ? p.readyMs : p.fromMs, site: next });
      current = next;
    }
    if (pages.length) changes.set(l.lane, pages);
  }
  const sceneSite = s => {
    const pages = changes.get(s.lane);
    const i = pages ? upperBound(pages, s.fromMs, 't') - 1 : -1;
    return i < 0 ? sites.get(s.lane) : pages[i].site;
  };
  const words = (x) => {
    const s = x.step;
    if (s.kind === 'note') return R.text(String(s.text || ''));
    if (s.kind !== 'marker' && (priv.get(x.lane) || isPrivate(s.url))) return GENERIC[s.kind] || 'Did something on a private site';
    return R.text(text(s));
  };
  return {
    durationMs: tl.durationMs, scanned: tl.scanned,
    lanes: tl.lanes.map((l) => ({ lane: l.lane, kind: l.kind, site: sites.get(l.lane), fromMs: l.fromMs, toMs: l.toMs, ...(l.openToMs != null ? { openToMs: l.openToMs } : {}), firstPageMs: l.firstPageMs, steps: l.steps,
      ...(changes.has(l.lane) ? { sites: changes.get(l.lane) } : {}),
      idle: l.idle, viewable: l.viewable, inCut: l.inCut, private: !!priv.get(l.lane), blankMs: l.blankMs, flags: l.flags, ...(l.failed ? { failed: l.failed } : {}), ...(l.copyOf ? { copyOf: l.copyOf } : {}), ...(l.kind === 'conversation' ? { messages: l.messages } : {}) })),
    scenes: tl.scenes.map((s) => ({ scene: s.scene, lane: s.lane, site: sceneSite(s), fromMs: s.fromMs, toMs: s.toMs, steps: s.steps })),
    steps: tl.steps.filter((x) => x.kind !== 'note' && x.kind !== 'marker').map((x, i) => ({ i, t: x.t, lane: x.lane, kind: x.kind, text: words(x) })),
    // (a note's headline as Studio reads it, session.js noteHeadline: its title, else its label)
    notes: tl.notes.map((x) => ({ t: x.t, lane: x.lane, ...(x.step.title || x.step.target || x.step.label ? { title: R.text(String(x.step.title || x.step.target || x.step.label)) } : {}), text: words(x) })),
    marks: tl.marks.map((x) => ({ t: x.t, lane: x.lane, label: R.text(String(x.step.target || x.step.label || '')) })),
    // only when there is one: role person|agent; kind instruction|plan|action|result (inferred: true when Offview guessed it)
    ...(tl.conversation?.length ? { conversation: tl.conversation.map(({ t, lane, message: m }) => ({
      t, lane, role: m.role, ...(m.intent ? { kind: m.intent, inferred: !!m.inferred } : {}),
      ...(m.task && (m.src === 'claude' || m.src === 'codex') ? { src: m.src } : m.src === 'aside' || (!m.task && m.agent === 'aside') ? { src: 'aside' } : {}),
      ...(m.task ? { task: m.task } : {}), ...(m.actor && { actor: { id: m.actor.id, parentId: m.actor.parentId, kind: m.actor.kind } }), text: R.text(String(m.text || '')),
    })) } : {}),
    gaps: tl.gaps,
    loads: tl.loads || [], busy: tl.busy || [],
    ...(tl.changing ? { changing: tl.changing } : {}),
  };
}

// Which times a contact sheet shows. tl: the public timeline. With clips (a compiled edit's clip items) the sheet
// samples the edit's output evenly; otherwise it shows scene starts first, then steps, then evenly spaced times.
// -> { from, to, tiles: [{ t, lane?, scene? }] } in time order. Throws an Error with a plain message for a bad range.
export function sheetTimes(tl, { from, to, lane, scene, tiles = 12, clips = null } = {}) {
  let a = from ?? 0, b = Math.min(to ?? tl.durationMs, tl.durationMs), laneNo = lane ?? null;
  if (scene != null) {
    const s = tl.scenes.find((x) => x.scene === scene);
    if (!s) throw new Error('No scene ' + scene + ' in this recording.');
    a = Math.max(a, s.fromMs);
    b = Math.min(b, s.toMs);
    laneNo ??= s.lane;
  }
  if (laneNo != null && !tl.lanes[laneNo - 1]) throw new Error('No lane ' + laneNo + ' in this recording.');
  if (!(b > a)) throw new Error('The range is empty: from must be before to and inside the recording (' + tl.durationMs + ' ms).');
  const n = Math.max(1, Math.min(Math.round(tiles) || 12, 24));
  const picked = [];
  const gap = (b - a) / (n * 3);
  const firstOf = (lane) => tl.lanes[lane - 1]?.firstPageMs ?? tl.lanes[lane - 1]?.fromMs ?? 0;
  const add = (t, extra = {}) => {
    let at = Math.min(b - 1, Math.max(a, Math.round(t)));
    const row = { ...(laneNo != null ? { lane: laneNo } : {}), ...extra };
    // a tile on a lane is never before that lane's first page (a tab's first step can be: the tile shows the page it led to)
    const first = row.lane != null ? firstOf(row.lane) : null;
    if (first != null && at < first) { if (first > b - 1) return; at = first; }
    row.t = at;
    // a tile without a lane shows whatever lane the director shows then, so it repeats any tile near that time
    if (picked.length < n && !picked.some((x) => Math.abs(x.t - at) < gap && (x.lane == null || row.lane == null || x.lane === row.lane))) picked.push(row);
  };
  const thin = (list, count) => (list.length <= count ? list : Array.from({ length: count }, (_, i) => list[Math.round(i * (list.length - 1) / Math.max(1, count - 1))]));
  if (clips) {
    // each clip is sampled only where its lane has a page: a tile never leaves its clip to find one
    const parts = clips.filter((c) => (laneNo == null || c.lane === laneNo) && c.to > a && c.from < b)
      .map((c) => ({ lane: c.lane, from: Math.max(c.from, a, firstOf(c.lane)), to: Math.min(c.to, b) })).filter((p) => p.to > p.from);
    const total = parts.reduce((sum, p) => sum + p.to - p.from, 0);
    if (!total) throw new Error('The edit shows nothing in that range.');
    for (let i = 0; i < n; i++) {
      let left = (i + 0.5) / n * total;
      const part = parts.find((p) => { if (left < p.to - p.from) return true; left -= p.to - p.from; return false; }) || parts.at(-1);
      add(part.from + Math.min(left, part.to - part.from - 1), { lane: part.lane });
    }
  } else {
    const scenes = tl.scenes.filter((s) => (laneNo == null || s.lane === laneNo) && s.toMs > a && s.fromMs < b);
    for (const s of thin(scenes, n)) {
      const start = Math.max(s.fromMs, a), end = Math.min(s.toMs, b);
      add(start + Math.min(1000, (end - start) / 2), { lane: s.lane, scene: s.scene });
    }
    const steps = tl.steps.filter((x) => x.t >= a && x.t < b && x.lane != null && (laneNo == null ? tl.lanes[x.lane - 1]?.viewable : x.lane === laneNo));
    for (const x of thin(steps, n - picked.length)) add(x.t, { lane: x.lane });
    // then evenly spaced times, on a finer grid each pass until the sheet is full
    for (let slots = n - picked.length; picked.length < n && slots <= n * 8; slots *= 2) {
      for (let i = 0; i < slots; i++) add(a + (i + 0.5) / slots * (b - a));
    }
  }
  return { from: a, to: b, tiles: picked.sort((x, y) => x.t - y.t) };
}

const GENERIC = { click: 'Clicked an item', type: 'Typed in a field', select: 'Chose an option', toggle: 'Changed a setting', key: 'Pressed a key', nav: 'Went to a page', spa: 'Went to a page' };
