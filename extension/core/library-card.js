// Library card logic (pure: no DOM, no chrome APIs). What a card says about a recording, and which moments of it
// the poster and the hover scrub show. The pictures themselves come from the agent picture renderer
// (media/snapshot-source.js) through ui/poster-frame.js; nothing here reads recorded content.
import { fmtTime } from './format.js';
import { isMinorStep } from './session.js';
import { recordingTime } from './summary.js';

// How long after a step its page usually shows the result (a click's navigation, a typed search).
export const SETTLE_MS = 1200;
export const POSTER_TRIES = 6;
export const SCRUB_FRAMES = 6;

const plural = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);

export function activityBins(s) {
  let a = Array.isArray(s?.activity) ? s.activity : [];
  if (a.length && Array.isArray(a[0])) {
    const n = Math.max(...a.map((r) => r.length));
    a = Array.from({ length: n }, (_, i) => a.reduce((sum, r) => sum + (+r[i] || 0), 0));
  }
  return a.map((v) => Math.max(0, +v || 0));
}

// The words a card shows. The counts come from the session record; a recording without an activity
// timeline (an import, an older recording) is not "no activity" when it has steps. stepsShown is the number Studio
// shows for the recording (core/session.js countSteps); stepCount, every stored row, stands in for a recording that
// was saved before that number was kept.
export function cardSummary(s) {
  const steps = Math.max(0, Math.floor(+(s?.stepsShown ?? s?.stepCount) || 0));
  const hosts = Array.isArray(s?.hosts) ? s.hosts : [];
  const tabs = Math.max(0, Math.floor(+(s?.tabCount || s?.capturedTabs || hosts.length) || 0));
  const { durationMs: dur } = recordingTime(s);
  const duration = dur == null ? 'Duration unknown' : fmtTime(dur);
  const bins = activityBins(s);
  const busy = bins.some((v) => v > 0);
  let activity;
  if (busy && dur != null) {
    const max = Math.max(...bins);
    const peak = bins.indexOf(max);
    activity = { kind: 'peak', at: fmtTime((dur * (peak + 0.5)) / bins.length) };
    activity.label = 'Busiest at ' + activity.at;
  } else if (steps > 0) activity = { kind: 'untimed', label: plural(steps, 'step') + ' · no activity timeline' };
  else activity = { kind: 'none', label: 'No clicks or typing recorded' };
  const counts = !tabs && s?.codingMessages ? plural(s.codingMessages, 'message')
    : [steps ? plural(steps, 'step') : '', tabs ? plural(tabs, 'tab') : ''].filter(Boolean).join(' · ');
  return { duration, steps, tabs, counts, activity, description: [duration, counts].filter(Boolean).join(', ').replace(/ · /g, ', ') };
}

// A recorded tab the renderer can draw (screen and app lanes are video, not pages).
const pageTabs = (model) => new Map((model?.tabs || []).filter((t) => t && t.kind !== 'screen').map((t) => [t.tabId, t]));
const clampTo = (tab, t) => Math.max(tab.start, Math.min(t, Math.max(tab.start, tab.end - 1)));

// The poster is the first painted frame after the first step: one moment per step, in order, each a little after
// its step so the page shows what the step did. The caller paints them one at a time and keeps the first that is a
// real picture (not masked, not omitted, not a blank page). A recording without steps tries its first page.
export function posterMoments(model, { tries = POSTER_TRIES, settleMs = SETTLE_MS } = {}) {
  const tabs = pageTabs(model);
  const out = [];
  const seen = new Set();
  const add = (tabId, t) => {
    const tab = tabs.get(tabId);
    if (!tab || !Number.isFinite(t)) return;
    const at = Math.round(clampTo(tab, t));
    const key = tabId + ':' + at;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ tabId, t: at });
  };
  const steps = (model?.steps || []).filter((s) => s && tabs.has(s.tabId) && Number.isFinite(s.ts) && s.kind !== 'note').sort((a, b) => a.ts - b.ts);
  const major = steps.filter((s) => !isMinorStep(s));
  for (const s of (major.length ? major : steps)) {
    if (out.length >= tries) break;
    add(s.tabId, s.ts + settleMs);
  }
  if (!out.length) for (const tab of tabs.values()) { if (out.length >= tries) break; add(tab.tabId, tab.start + settleMs); }
  return out;
}

// Hover scrub: n moments spread from the first step to the end, each on the tab the last step (or tab switch)
// before it was on.
export function scrubMoments(model, n = SCRUB_FRAMES, { settleMs = SETTLE_MS } = {}) {
  const tabs = pageTabs(model);
  if (!tabs.size || !(n > 0)) return [];
  // the person's tab: where the last action was, or the tab they switched to ("focus") since
  const steps = (model.steps || []).filter((s) => s && tabs.has(s.tabId) && Number.isFinite(s.ts) && (!isMinorStep(s) || s.kind === 'focus') && s.kind !== 'note').sort((a, b) => a.ts - b.ts);
  const first = steps.find((s) => !isMinorStep(s)) || steps[0] || null;
  const from = first ? first.ts + settleMs : model.start;
  const to = Math.max(from, model.end - 1);
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? from : from + ((to - from) * i) / (n - 1);
    let tabId = first ? first.tabId : tabs.keys().next().value;
    // the first frame is the poster's moment; later ones follow the person's tab
    if (i > 0) for (const s of steps) { if (s.ts > t) break; tabId = s.tabId; }
    const tab = tabs.get(tabId);
    out.push({ tabId, t: Math.round(clampTo(tab, t)) });
  }
  return out;
}

// A frame that is one flat colour (a page that has not drawn yet) is not a poster. data: RGBA bytes.
export function isBlankFrame(data, { step = 16, spread = 10 } = {}) {
  if (!data || data.length < 4) return true;
  let lo = [255, 255, 255], hi = [0, 0, 0];
  for (let i = 0; i + 3 < data.length; i += 4 * step) {
    for (let c = 0; c < 3; c++) { const v = data[i + c]; if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; }
  }
  return hi.every((v, c) => v - lo[c] <= spread);
}

// Which picture a hover position shows: x in [0, 1) across the poster, n frames.
export function scrubIndex(x, n) {
  if (!(n > 0) || !Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(n - 1, Math.floor(x * n)));
}

// Where a recording is in the poster cache: a new revision (a trim, a rename does not count) repaints it.
export function posterKey(s) {
  return s ? [s.id, s.sourceRevision || '', s.endedAt || '', s.trimmedAt || '', s.chunkCount || 0].join('|') : '';
}
