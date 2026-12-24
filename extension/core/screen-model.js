// Screen lanes in the replay model (pure, used by core/session.js buildSession). A lane becomes a "tab" with
// kind 'screen', no DOM events, its lane record on .screen, and the same fields the stage, timeline and Director
// read for page tabs (start, end, sizes, navs, clicks...), so every view handles it without special cases
// except drawing (the stage gives it a video player instead of a page replayer).
import { laneSpan } from './screen-lane.js';
import { frozenSpans } from './window-coverage.js';
import { urlAt } from './session.js';
import { isTabVideo, steadyVideo, tabVideo, withoutPages } from './tab-video.js';

export const SCREEN_ACT_MIN = 3;   // changed frames in a second before the second counts as activity (a cursor blink is 1-2)
export const SCREEN_ACT_W = 0.4;   // below a step's weight: a changing screen never takes the stage on its own

export function automaticScreen(t) {
  const lane = t?.screen;
  return t?.kind === 'screen' && !!lane && (lane.source === 'session-share' && ['window', 'monitor'].includes(lane.surface) ||
    lane.source === 'agent-app' && lane.surface === 'window') &&
    Number.isSafeInteger(lane.laneId) && lane.laneId < 0 && lane.laneId === t.tabId &&
    !t.emptyReplay && lane.frames !== 0 && Number.isFinite(lane.firstFrameAt) && lane.firstFrameAt > 0 &&
    Math.max(t.start, lane.firstFrameAt) < t.end;
}

export function hasScreenFrame(t, ts) {
  return ts >= Math.max(t.start, t.screen.firstFrameAt) && ts < t.end &&
    !t.screen.gaps?.some(g => ts >= g.from && ts < (g.to ?? Infinity));
}

export function frozenAt(t, ts) {
  return !!t.frozen?.some(s => s.t0 <= ts && ts < s.t1);
}

export function walkthroughScreens(model) {
  const affected = new Map();
  for (const t of model.tabs) {
    if (!automaticScreen(t)) continue;
    const frozen = t.life?.filter(s => s.kind === 'covered');
    if (!frozen?.length) continue;
    const gaps = [...(t.screen.gaps || []), ...frozen.map(s => ({ from: s.t0, to: s.t1 }))].sort((a, b) => a.from - b.from);
    affected.set(t.tabId, { ...t, frozen, screen: { ...t.screen, gaps } });
  }
  if (!affected.size) return model;
  const usable = a => !affected.has(a.tabId) || !frozenAt(affected.get(a.tabId), a.ts);
  return { ...model, tabs: model.tabs.map(t => affected.get(t.tabId) || t), act: model.act.filter(usable),
    ...(model.videoChanges && { videoChanges: model.videoChanges.filter(usable) }) };
}

export function screenLaneTab(lane, steps, keep, chat) {
  if (!lane || typeof lane.laneId !== 'number' || lane.laneId >= 0 || isTabVideo(lane)) return null;
  if (keep) {
    const saved = laneSpan(lane, []);
    lane = { ...lane, trimmed: { from: Math.max(saved.start, keep.from), to: Math.min(saved.end, keep.to) } };
  }
  const { start, end } = laneSpan(lane, []);
  if (!(start > 0) || (lane.trimmed && end <= start)) return null;
  const own = (steps || []).filter((s) => s.tabId === lane.laneId && (!lane.trimmed || (s.ts >= start && s.ts <= end)));
  const name = String(lane.label || (lane.surface === 'monitor' ? 'Screen' : 'App window'));
  const life = (lane.gaps || []).map(g => ({
    t0: Math.max(start, g.from), t1: Math.min(end, g.to ?? end), kind: 'gap', reason: g.reason,
  })).filter(g => g.t1 > g.t0);
  // the picture is held, not missing, where a covered window stopped painting while the work went on
  for (const f of frozenSpans(lane, [...(steps || []), ...(chat || []).map(c => ({ ts: c.ts, kind: 'chat' }))], end)) {
    const span = { t0: Math.max(start, f.from), t1: Math.min(end, f.to), kind: 'covered' };
    if (span.t1 > span.t0) life.push(span);
  }
  return {
    tabId: lane.laneId, kind: 'screen', screen: lane, events: [], start, end, spans: [{ t0: start, t1: end }],
    emptyReplay: !!lane.endedAt && lane.frames === 0,
    title: name, firstUrl: '', url: '', name, host: '', favicon: '', status: 'live', navs: [],
    sizes: [{ ts: start, w: lane.w || 1280, h: lane.h || 720 }], clicks: [], inputs: [], rois: [], changes: [],
    interactions: own.filter((s) => s.kind === 'marker' || s.kind === 'away').length,
    closedAt: null, life,
  };
}

// The pictures of a tab belong to that tab: they are never a lane of their own in Studio.
export function attachTabVideo(tabs, lanes, trim) {
  for (const lane of lanes || []) {
    if (!isTabVideo(lane)) continue;
    const t = tabs.find((x) => x.tabId === lane.tabId);
    const video = t && tabVideo(lane, trim?.from ?? 0, trim?.to ?? Infinity);
    // a tab that cannot be rebuilt has nothing else to show
    if (video) t.video = steadyVideo(video, { short: !t.emptyReplay && !t.errorOnly });
  }
}

// The same model with every tab's pictures as a video lane right after the tab, for an export that makes a file of each.
// excluded(url): a page the person does not want in a film. It is cut out of the video.
export function withTabVideoLanes(model, excluded = () => false) {
  if (!model.tabs.some((t) => t.video)) return model;
  const lane = ({ tabId, name, host, firstUrl, url, video }) => {
    const start = video.parts[0].from, end = video.parts.at(-1).to;
    return {
      tabId: video.laneId, of: tabId, kind: 'screen', screen: video, events: [], start, end, spans: [{ t0: start, t1: end }],
      emptyReplay: !video.frames, title: '', firstUrl, url, name: (host || name || 'Tab') + ' (tab video)', host, favicon: '', status: 'live', navs: [],
      sizes: [{ ts: start, w: video.w || 1280, h: video.h || 720 }], clicks: [], inputs: [], rois: [], changes: [], interactions: 0, closedAt: null, life: [],
    };
  };
  return { ...model, tabs: model.tabs.flatMap((t) => {
    if (!t.video) return [t];
    const tab = { ...t, video: withoutPages(t.video, (t.navs || []).map((n) => n.ts), (T) => (t.navs ? urlAt(t, T) : t.firstUrl || t.url), excluded) };
    return tab.video.parts.some((p) => p.kind !== 'gap') ? [tab, lane(tab)] : [tab];
  }) };
}

// Activity entries from the lane's changed-frames-per-second record: only sustained change counts.
export function screenActivity(lane) {
  const out = [];
  const act = (lane && lane.act) || [];
  for (let sec = 0; sec < act.length; sec++) {
    const ts = lane.startedAt + sec * 1000 + 500;
    if (act[sec] >= SCREEN_ACT_MIN && (!lane.trimmed || (ts >= lane.trimmed.from && ts <= lane.trimmed.to))) {
      out.push({ ts, tabId: lane.laneId, w: SCREEN_ACT_W });
    }
  }
  return out;
}

// A marker made with no screen source running is stored on lane 0 (the session). It is shown on the tab or lane
// that was recording at that moment, preferring a screen lane, so a shortcut press is never lost.
// An agent's note belongs to the recording as a whole too (tab 0, no tab, or a tab that has nothing to replay): it
// is shown on a page tab that was recording then, else on the one nearest in time, and never on a lane that
// replays as blank, so narration is never dropped.
export function attachSessionMarkers(steps, tabs) {
  const known = new Set(tabs.map((t) => t.tabId));
  const loose = (s) => (s.kind === 'marker' && s.tabId === 0) || (s.kind === 'note' && !known.has(s.tabId));
  if (!steps.some(loose)) return steps;
  const distance = (t, ts) => (ts < t.start ? t.start - ts : ts > t.end ? ts - t.end : 0);
  return steps.map((s) => {
    if (!loose(s)) return s;
    const live = tabs.filter((t) => s.ts >= t.start - 1000 && s.ts <= t.end + 1000);
    let pick = live.find((t) => t.kind === 'screen') || live.find((t) => !t.emptyReplay) || live[0] || tabs[0];
    if (s.kind === 'note') {
      const pages = tabs.filter((t) => t.kind !== 'screen' && !t.emptyReplay);
      pick = (pages.length ? pages : tabs).slice().sort((a, b) => distance(a, s.ts) - distance(b, s.ts))[0];
    }
    // whole: the step belongs to the recording as a whole; the tab is only where it is shown
    return pick ? Object.assign({}, s, { tabId: pick.tabId, whole: true }) : s;
  });
}

// The model without its screen lanes (an export that leaves screen video out): no lane, no lane step, no lane
// activity, so the Director, the captions and the SOP never refer to one. The model given is not changed.
export function withoutScreens(model) {
  if (!model.tabs.some((t) => t.kind === 'screen')) return model;
  const lane = (id) => typeof id === 'number' && id < 0;
  return Object.assign({}, model, {
    tabs: model.tabs.filter((t) => t.kind !== 'screen'),
    steps: model.steps.filter((s) => !lane(s.tabId)),
    act: (model.act || []).filter((a) => !lane(a.tabId)),
    screenSteps: [],
  });
}
