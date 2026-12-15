import '../shared/blank.js';

const EMPTY_MS = 2000;

// Stored snapshots are judged by the same helper the recorder uses on live pages (shared/blank.js), so old
// recordings and new ones read alike. Only a verdict of 'blank' counts; 'unknown' is never treated as blank.
export function emptySnapshot(event) {
  const blank = globalThis.ABX?.blank;
  return !!blank && blank.classify(blank.statsOfSnapshot(event)) === 'blank';
}

const pageChange = event => event.type === 3 && ![1, 2, 3, 4, 6].includes(event.data?.source);

export function addLaneEvidence(evidence, events) {
  for (const event of events) {
    if (!Number.isFinite(event?.timestamp)) continue;
    evidence.first = Math.min(evidence.first ?? Infinity, event.timestamp);
    evidence.last = Math.max(evidence.last ?? -Infinity, event.timestamp);
    if (event.type === 2) {
      evidence.snapshots = (evidence.snapshots || 0) + 1;
      if (!emptySnapshot(event)) evidence.uncertain = true;
    } else if (pageChange(event)) evidence.uncertain = true;
  }
  return evidence;
}

export const verifiedEmptyLane = evidence => !!evidence?.snapshots && !evidence.uncertain && evidence.last - evidence.first >= EMPTY_MS;

const pageSignals = new WeakMap();
export function pageLooksEmptyAt(events, time) {
  if (!events?.length) return false;
  let signals = pageSignals.get(events);
  if (!signals) {
    signals = events.filter(e => e.type === 2 || e.type === 4 || pageChange(e))
      .map(e => ({ at: e.timestamp, empty: e.type === 2 && emptySnapshot(e) }));
    pageSignals.set(events, signals);
  }
  let lo = 0, hi = signals.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (signals[mid].at <= time) lo = mid + 1;
    else hi = mid;
  }
  const last = signals[lo - 1];
  return !!last?.empty && time - last.at >= EMPTY_MS;
}

export function isBlackFrame(rgba) {
  if (!rgba?.length || rgba.length % 4) return false;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] > 2 || rgba[i + 1] > 2 || rgba[i + 2] > 2 || rgba[i + 3] !== 255) return false;
  }
  return true;
}

export function observeBlackFrame(health, at, black) {
  if (!black || !Number.isFinite(at)) {
    health.first = health.last = null;
    health.count = 0;
    return false;
  }
  if (health.last != null && at === health.last) return health.count >= 3 && at - health.first >= EMPTY_MS;
  if (health.last == null || at < health.last || at - health.last > 1000) {
    health.first = at;
    health.count = 0;
  }
  health.last = at;
  return ++health.count >= 3 && at - health.first >= EMPTY_MS;
}

export function tileReplayIssue(tile, time, veil, privatePage) {
  if (privatePage) return null;
  if (veil) return veil.kind === 'gap' && veil.reason === 'blank' ? 'blank-gap' : null;
  const { tab, r } = tile;
  if (tab.errorOnly) return 'failed-lane';
  if (failedAt(tab, time)) return 'failed-scene';
  if (tab.emptyReplay) return 'empty-lane';
  if (!r || tile.tier === 'card') return null;
  if (r.isScreen) {
    // before the lane's first picture nothing was lost: the source had not delivered a frame yet
    if (!r.settled() || time !== r.drawnFor || time < Math.max(tab.start, tab.screen?.firstFrameAt || 0) || time > tab.end || r.boxesDrawn) return null;
    return r.drawnT == null ? 'missing-frame' : r.blackScene ? 'black-scene' : null;
  }
  if (time < tab.start || time > tab.end) return null;
  if (pageLooksEmptyAt(tab.events, time)) return 'empty-scene';
  return stylesMissingAt(tab, time) ? 'styles-missing' : null;
}

// A page some of whose stylesheets the recording does not have (tab row stylesMissing, from the first one missed):
// it replays, only plainer than it looked. Said, never treated as a failed or empty lane.
export const stylesMissingAt = (tab, time) => !!tab && tab.kind !== 'screen' && tab.stylesMissing > 0 && time >= (Number(tab.stylesMissingAt) || tab.start);
export const STYLES_MISSING_TEXT = 'Some of this page’s styles could not be captured, so it can look plainer here than it did.';

// Pages that failed to load (the recorder's tab row errorOnly / loadError and its minor 'loaderror' steps). A failed
// document runs from its loaderror step to the tab's next navigation; an errorOnly lane failed for its whole life.
// Navigations within NAV_SETTLE_MS after the step belong to the failed document itself (clocks of page and worker).
const NAV_SETTLE_MS = 250;
const httpError = status => Number.isInteger(status) && status >= 400 && status <= 599;
export function failedSpans(tab, steps = []) {
  const start = tab.liveStart ?? tab.start, end = tab.liveEnd ?? tab.end;
  const own = steps.filter(s => s.tabId === tab.tabId);
  const errors = own.filter(s => s.kind === 'loaderror' && httpError(Number(s.status)));
  if (tab.errorOnly) {
    const status = Number(tab.loadError?.status ?? errors.at(-1)?.status);
    return [{ t0: start, t1: end, ...(httpError(status) && { status }) }];
  }
  if (!errors.length) return [];
  const navs = [...own.filter(s => s.kind === 'nav' || s.kind === 'spa').map(s => s.ts), ...(tab.navs || []).map(n => n.ts)].sort((a, b) => a - b);
  const spans = [];
  for (const e of errors) {
    const t1 = Math.min(end, navs.find(ts => ts > e.ts + NAV_SETTLE_MS) ?? end);
    if (!(t1 > e.ts)) continue;
    const last = spans.at(-1);
    if (last && e.ts <= last.t1) { last.t1 = Math.max(last.t1, t1); last.status = Number(e.status); }
    else spans.push({ t0: e.ts, t1, status: Number(e.status) });
  }
  return spans;
}
export const failedAt = (tab, time) => tab.failed?.find(s => time >= s.t0 && time < s.t1) || null;
export function failedMs(tab, range) {
  let ms = 0;
  for (const s of tab.failed || []) ms += Math.max(0, Math.min(range.to, s.t1) - Math.max(range.from, s.t0));
  return ms;
}
export const failedText = span => `This page failed to load${span?.status ? ` (${span.status})` : ''}.`;

// Recorder gap reasons (persisted gap steps, health contract). Content-free wording for veils and the timeline.
export const GAP_REASONS = {
  blank: 'Recorder saw a blank page',
  not_attached: 'Recorder not attached',
  stale: 'No capture received',
  discarded: 'Discarded by browser',
  frozen: 'Frozen by browser',
  unsupported: 'Page cannot be recorded',
  bfcache: 'Recorder was late after Back or Forward',
  write_failed: 'Could not save this part',
  interrupted: 'Recording interrupted: the browser or the computer stopped without warning',
  damaged: 'This part could not be read from disk',
  minimized: 'Window minimized: no video frames were available',
};
export const gapLabel = reason => GAP_REASONS[reason] || 'Recording gap';

// Milliseconds of a lane inside range that are known blank: the whole lane when its stored snapshots prove it
// empty, else the recorder's blank gaps. Never inferred from darkness.
export function blankMs(tab, range) {
  const from = Math.max(range.from, tab.liveStart ?? tab.start), to = Math.min(range.to, tab.liveEnd ?? tab.end);
  if (tab.emptyReplay) return Math.max(0, to - from);
  let ms = 0;
  for (const s of tab.life || []) {
    if (s.kind === 'gap' && s.reason === 'blank') ms += Math.max(0, Math.min(range.to, s.t1) - Math.max(range.from, s.t0));
  }
  return ms;
}

// The panel's live warning from the worker health contract ({state, tabs:[{state}], problems}) or the persisted
// session.health ({state, problems:[codes]}). Loading and excluded tabs are expected, never a warning; a blank tab
// is a caution, not proof of failure. Content-free: counts and fixed wording only.
const TAB_WORDS = {
  not_attached: ['tab not attached', 'tabs not attached'],
  stale: ['tab with no recent capture', 'tabs with no recent capture'],
  write_failed: ['tab not saving', 'tabs not saving'],
  discarded: ['tab discarded by the browser', 'tabs discarded by the browser'],
  blank: ['tab looks blank', 'tabs look blank'],
  load_failed: ['tab’s page failed to load', 'tabs’ pages failed to load'],
  unsupported: ['tab on a page that cannot be recorded', 'tabs on pages that cannot be recorded'],
  // not a tab state: the tab is gone. Counted from the health problem `tab_closed_uncaptured` (one per tab id).
  closed_uncaptured: ['tab closed before recording could start', 'tabs closed before recording could start'],
  // not a tab state either: the page is recorded, without some of its stylesheets (health problem `styles_missing`)
  styles_missing: ['tab without some of its page styles', 'tabs without some of their page styles'],
  pictures_missing: ['tab without some of its pictures or fonts', 'tabs without some of their pictures or fonts'],
};
export function healthWarning(health) {
  if (!health || typeof health !== 'object' || (health.state !== 'degraded' && health.state !== 'failing')) return null;
  const counts = new Map();
  const tabs = Array.isArray(health.tabs) ? health.tabs : [];
  for (const t of tabs) if (TAB_WORDS[t?.state]) counts.set(t.state, (counts.get(t.state) || 0) + 1);
  for (const p of Array.isArray(health.problems) ? health.problems : []) {
    if (p === 'tab_closed_uncaptured') { if (!counts.has('closed_uncaptured')) counts.set('closed_uncaptured', 0); }
    else if (p?.code === 'tab_closed_uncaptured') counts.set('closed_uncaptured', (counts.get('closed_uncaptured') || 0) + 1);
    else if (p?.code === 'styles_missing' || p?.code === 'pictures_missing') counts.set(p.code, (counts.get(p.code) || 0) + 1);
  }
  if (!tabs.length && Array.isArray(health.problems)) {
    for (const p of health.problems) {
      const code = typeof p === 'string' ? p : p?.code;
      if (TAB_WORDS[code] && !counts.has(code)) counts.set(code, 0);
    }
  }
  const parts = Object.keys(TAB_WORDS).filter(k => counts.has(k)).map(k => {
    const n = counts.get(k);
    return n ? `${n} ${TAB_WORDS[k][n === 1 ? 0 : 1]}` : `some ${TAB_WORDS[k][1]}`;
  });
  const failing = health.state === 'failing';
  const text = parts.length ? parts.join(' · ') : failing ? 'Recording is not capturing' : 'Some tabs are not capturing fully';
  return { level: failing ? 'failing' : 'degraded', text: text.charAt(0).toUpperCase() + text.slice(1) };
}
