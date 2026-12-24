import { EV, LEAD_IN_MS, upperBound } from './session.js';
import { minShotMs } from './director.js';
import { addVideoEventActivity } from './export-scenes.js';
import { firstFrameAt, sourceTime } from './edit-list.js';

const actions = new Set(['click', 'type', 'key', 'select', 'toggle', 'scroll', 'nav', 'spa']);
const firstPage = t => t.spans?.[0]?.firstFull ?? t.events?.find(e => e.type === EV.FullSnapshot)?.timestamp ?? t.start;

function finishBeforeLoad(clips, work, byLane, fps, at, nav, ready, i) {
  const first = upperBound(clips, nav.t, 'from') - 1;
  if (first >= i) return;
  const until = work.find(s => s.lane === nav.lane && s.kind === 'nav' && s.t > nav.t)?.t ?? byLane.get(nav.lane).openToMs;
  const shown = clips.find(c => c.lane === nav.lane && c.to > ready && firstFrameAt(c, fps, ready) < c.frames);
  if (!shown || sourceTime(shown, firstFrameAt(shown, fps, ready), fps) >= until) return;
  for (let j = first; j < i; j++) {
    const outgoing = clips[j], next = clips[j + 1];
    if (outgoing?.lane !== nav.lane) continue;
    const k = firstFrameAt(outgoing, fps, nav.t);
    if (!k || k === outgoing.frames) continue;
    const from = at(outgoing.outFrame + k);
    const incoming = byLane.get(next.lane);
    if (from < incoming.firstPageMs || incoming.flags?.includes('gaps')) continue;
    const pending = work.findLast(s => s.lane === next.lane && s.kind === 'nav' && s.t < next.from);
    if (pending && pending.t >= incoming.firstPageMs &&
        !incoming.snapshots?.some(t => Number.isFinite(t) && t >= pending.t && t <= from)) continue;
    if (work.some(s => s.lane === nav.lane && s.kind !== 'nav' && s.t >= from && s.t < outgoing.to)) continue;
    const count = outgoing.frames - k;
    outgoing.to = next.from = from;
    outgoing.frames = k;
    next.outFrame -= count;
    next.frames += count;
    next.samples = Object.fromEntries(Object.entries(next.samples).map(([n, t]) => [Number(n) + count, t]));
  }
}

function deferLoadingCuts(clips, work, byLane, fps, at) {
  for (const nav of work) {
    if (nav.kind !== 'nav') continue;
    const page = byLane.get(nav.lane);
    const ready = page.snapshots?.find(t => Number.isFinite(t) && t >= nav.t);
    if (ready == null || ready >= page.openToMs || page.flags?.includes('gaps')) continue;
    const i = upperBound(clips, ready, 'from') - 1;
    finishBeforeLoad(clips, work, byLane, fps, at, nav, ready, i);
    const clip = clips[i], prev = clips[i - 1];
    if (!prev || clip.lane !== nav.lane || ready >= clip.to || ready >= byLane.get(prev.lane).openToMs) continue;
    const k = firstFrameAt(clip, fps, nav.t);
    const landing = firstFrameAt(clip, fps, ready);
    if (landing <= k || landing === clip.frames || sourceTime(clip, landing, fps) !== ready) continue;
    const between = work.slice(upperBound(work, clip.from - 1, 't'), upperBound(work, ready - 1, 't'));
    if (k && !between.some(s => s.lane === clip.lane && s.kind === 'spa' && s.t >= nav.t)) continue;
    if (k) {
      const prior = clips.findLast(c => c.lane === clip.lane && c.to <= clip.from);
      const previousPage = page.snapshots.findLast(t => Number.isFinite(t) && t < nav.t) ?? page.firstPageMs;
      if (!prior || sourceTime(prior, prior.frames - 1, fps) < previousPage) continue;
    }
    if (between.some(s => s.lane === clip.lane && s.kind !== 'nav' && s.kind !== 'spa' ||
        s.lane === prev.lane && s.kind === 'nav')) continue;
    prev.to = clip.from = at(clip.outFrame + landing);
    prev.frames += landing;
    clip.frames -= landing;
    clip.outFrame += landing;
    clip.samples = Object.fromEntries(Object.entries(clip.samples).filter(([n]) => n >= landing).map(([n, t]) => [n - landing, t]));
  }
}

export function plainRange(model) {
  const { session, tabs } = model;
  const first = tabs.length > 1 ? Math.min(...tabs.map(firstPage)) : tabs[0]?.spans?.[0]?.firstFull ?? tabs[0]?.start;
  const from = Math.max(model.start, session.trim?.from ?? 0, first);
  const stop = Math.min(Math.max(session.endedAt, model.heldTo ?? 0), session.trim?.to ?? Infinity);
  const to = Math.min(stop, Math.max(...tabs.map(t => t.closedAt || stop)));
  return { from, to };
}

export function plainClips(pages, steps, end, fps, gestures = []) {
  if (pages.length < 2) return null;
  const byLane = new Map(pages.map(p => [p.lane, p]));
  const work = [...steps.filter(s => actions.has(s.kind)), ...gestures].filter(s => {
    const page = byLane.get(s.lane);
    return page && s.t >= page.firstPageMs && s.t < (page.openToMs ?? end) && s.t < end;
  }).sort((a, b) => a.t - b.t);
  const earliest = pages.reduce((a, b) => a.firstPageMs <= b.firstPageMs ? a : b);
  const openings = new Set(steps.filter(s => s.kind === 'nav' && s.t <= byLane.get(s.lane)?.firstPageMs).map(s => s.lane));
  const lastAction = new Map(work.map(s => [s.lane, s.t]));
  for (const lane of openings) {
    const page = byLane.get(lane);
    const frame = Math.ceil((page.firstPageMs - earliest.firstPageMs) * fps / 1000);
    const t = earliest.firstPageMs + Math.ceil(frame * 1000 / fps);
    if (t >= (page.openToMs ?? end) || t >= end || lastAction.get(lane) >= t) continue;
    work.push({ lane, t });
  }
  if (new Set(work.map(s => s.lane)).size < 2) return null;
  work.sort((a, b) => a.t - b.t);
  const acted = byLane.get(work[0].lane);
  const first = (acted.firstPageMs - earliest.firstPageMs) * fps < 1000 ? acted : earliest;
  const start = first.firstPageMs;
  const at = frame => start + Math.round(frame * 1000 / fps);
  const frameOf = t => Math.floor((t - start) * fps / 1000);
  const frames = Math.max(1, Math.round((end - start) * fps / 1000));
  const raw = new Map(gestures.map(g => [`${g.lane}:${g.t}`, g]));
  const paired = new Set();
  for (const s of work) {
    if (s.kind !== 'scroll') continue;
    for (const t of [s.t, s.t + 1, s.t - 1]) {
      const event = raw.get(`${s.lane}:${t}`);
      if (event && frameOf(t) === frameOf(s.t) && !paired.has(event)) {
        paired.add(event);
        break;
      }
    }
  }
  const cues = work.filter(s => !paired.has(s));
  const clicks = new Map(work.filter(s => s.kind === 'click').map(s => [frameOf(s.t), s.lane]));
  const cuts = [{ lane: first.lane, frame: 0 }];
  const reading = Math.ceil(minShotMs(1) * fps / 1000);
  const brief = new Set();
  const deferred = new Map();
  const motion = s => !s.kind || s.kind === 'scroll';
  let last = null, clickFrame = -1, afterMotion = 0;
  for (const [i, s] of cues.entries()) {
    const page = byLane.get(s.lane);
    const current = cuts.at(-1);
    if (!s.kind && clicks.has(frameOf(s.t)) && clicks.get(frameOf(s.t)) !== s.lane) continue;
    if (current.lane !== s.lane) {
      const lead = Math.max(s.t - LEAD_IN_MS, last ? (s.t + last.t) / 2 : start);
      const ready = Math.max(deferred.get(s) ?? 0, Math.ceil((page.firstPageMs - start) * fps / 1000));
      const close = Math.ceil(((byLane.get(current.lane).openToMs ?? end) - start) * fps / 1000);
      const wanted = Math.min(frameOf(s.t), close, Math.round((lead - start) * fps / 1000));
      let frame = Math.max(ready, wanted, last ? Math.max(current.frame, frameOf(last.t)) + 1 : 0);
      let latest = frameOf(s.t);
      if (last?.kind === 'nav' && s.kind === 'nav') {
        const landing = byLane.get(current.lane).snapshots?.find(t => Number.isFinite(t) && t >= last.t);
        const arrival = page.snapshots?.find(t => Number.isFinite(t) && t >= s.t);
        const following = cues[i + 1];
        const next = following ? frameOf(following.t) : frames;
        const landed = Math.max(clickFrame + 1, frameOf(landing));
        const handoff = Math.max(landed + 1, frameOf(arrival));
        const loading = at(frame - 1) >= last.t && landed >= frame;
        if (landing != null && arrival != null && landing <= following?.t && frameOf(arrival) >= next && lastAction.get(s.lane) > arrival &&
            (following?.lane === current.lane || loading && following?.kind === 'nav' ||
             following?.kind === 'scroll' && frameOf(arrival) === next)) {
          const later = cues.find((a, j) => j > i && a.lane === s.lane);
          if (later?.t >= arrival && later.kind !== 'nav') {
            deferred.set(later, frameOf(arrival));
            continue;
          }
        }
        if (landing != null && arrival != null && landed >= frame && handoff < Math.min(frames, close, next) &&
            Math.max(arrival, at(handoff)) < (page.openToMs ?? end)) {
          frame = latest = handoff;
          if (frame - landed < reading) brief.add(current.lane);
        }
      }
      if (frame > latest && motion(s) && last && frameOf(last.t) === latest &&
          (last.t < s.t || motion(last)) && frame < close && at(frame) < (page.openToMs ?? end)) {
        if (afterMotion <= i) {
          afterMotion = i + 1;
          while (afterMotion < cues.length && motion(cues[afterMotion]) && frameOf(cues[afterMotion].t) === latest) afterMotion++;
        }
        if (frame < frameOf(cues[afterMotion]?.t ?? end)) latest = frame;
      }
      if (frame >= frames || frame > latest) continue;
      if (frame === current.frame) current.lane = s.lane;
      else cuts.push({ lane: s.lane, frame });
      brief.delete(s.lane);
      clickFrame = -1;
    }
    if (s.kind === 'click') clickFrame = frameOf(s.t);
    last = s;
  }
  if (brief.size) {
    const final = cuts.at(-1).lane;
    let quiet = work.at(-1).t;
    for (const page of pages) for (const t of page.snapshots || []) if (Number.isFinite(t)) quiet = Math.max(quiet, t);
    let frame = frameOf(quiet) + 1 + reading;
    for (const lane of brief) {
      if (frame + 2 * reading > frames || at(frame + reading) > (byLane.get(lane).openToMs ?? end)) continue;
      cuts.push({ lane, frame }, { lane: final, frame: frame + reading });
      frame += 2 * reading;
    }
  }
  const clips = cuts.map(({ lane, frame }, i) => {
    const next = cuts[i + 1]?.frame ?? frames;
    const from = at(frame), to = next === frames ? end : at(next);
    return { lane, from, to, outFrame: frame, frames: Math.max(1, Math.round((to - from) * fps / 1000)), samples: {} };
  });
  const sample = (lane, t) => {
    if (!Number.isFinite(t) || t < start || t >= end) return;
    const clip = clips[upperBound(clips, t, 'from') - 1];
    if (clip.lane !== lane) return;
    const k = Math.max(0, Math.min(clip.frames - 1, frameOf(t) - clip.outFrame));
    clip.samples[k] ??= t;
  };
  for (const s of work) if (s.kind === 'click') sample(s.lane, s.t);
  for (const p of pages) for (const t of p.snapshots || []) sample(p.lane, t);
  for (const g of gestures) sample(g.lane, g.t);
  closingSample(clips.at(-1), byLane.get(clips.at(-1).lane), end, fps);
  deferLoadingCuts(clips, work, byLane, fps, at);
  return clips;
}

// A page's last change can fall after the last frame's own time (the end of a recording is one): that frame shows it.
export function closingSample(clip, page, end, fps) {
  const k = clip.frames - 1, last = Math.min(page.toMs ?? 0, end);
  if (clip.to === end && (page.openToMs || end) >= end && last > sourceTime(clip, k, fps)) (clip.samples ||= {})[k] = last;
}

function studioClips(model, range, fps) {
  if (model.tabs.length === 1) {
    const [tab] = model.tabs;
    const { from, to } = range;
    if (tab.failed?.length || !model.steps.some(s => s.kind === 'nav' && s.tabId === tab.tabId && s.ts > from && s.ts < to)) return null;
    const frames = Math.ceil((to - from) * fps / 1000);
    const samples = {};
    const click = t => {
      if (t < from || t >= to) return;
      const k = Math.floor((t - from) * fps / 1000);
      samples[k] = Math.max(samples[k] ?? t, t);
    };
    for (const s of model.steps) if (s.tabId === tab.tabId && s.kind === 'click') click(s.ts);
    for (const c of tab.clicks || []) click(c.ts);
    const clip = { lane: tab.tabId, from, to, frames, outFrame: 0, samples };
    closingSample(clip, { toMs: tab.end, openToMs: tab.closedAt }, to, fps);
    return [clip];
  }
  const pages = model.tabs.map(t => ({ lane: t.tabId, firstPageMs: Math.max(range.from, firstPage(t)), openToMs: t.closedAt || range.to, toMs: t.end,
    flags: t.life?.length ? ['gaps'] : [],
    snapshots: t.events?.length ? t.events.filter(e => e.type === EV.FullSnapshot).map(e => e.timestamp) : t.spans?.map(p => p.firstFull) }));
  const steps = model.steps.map(s => ({ t: s.ts, lane: s.tabId, kind: s.kind }));
  const activity = new Map();
  if (!model.videoEventActivity) {
    for (const tab of model.tabs) if (tab.events) addVideoEventActivity(activity, tab.tabId, tab.events, range.from, range.to);
  }
  const gestures = [...(model.videoEventActivity || activity.values())].map(a => ({ lane: a.tabId, t: a.ts }));
  return plainClips(pages, steps, range.to, fps, gestures);
}

export function plainScenePlan(model, { range, fps }) {
  const clips = studioClips(model, range, fps);
  if (!clips) return null;
  const scenes = clips.map(clip => ({ tabId: clip.lane, outputFrame: clip.outFrame, frames: clip.frames, cardFrames: 0, spans: [clip] }));
  const frames = clips.at(-1).outFrame + clips.at(-1).frames;
  return { dt: 1000 / fps, frames, scenes, skippedMs: 0, failedMs: 0, fastMs: 0, fastFrames: 0 };
}

export function plainUnavailable(model) {
  if (model.tabs.some(t => t.kind === 'screen')) return 'Plain is for page recordings only. This recording includes screen or app footage.';
  if (!model.tabs.length || model.tabs.some(t => t.emptyReplay || t.errorOnly || t.loadError) || model.uncaptured?.some(u => !u.reason?.startsWith('task_')) ||
      model.steps?.some(s => s.kind === 'excluded')) {
    return 'Plain needs a captured page in every tab. Check the recording in Studio.';
  }
  const { from, to } = plainRange(model);
  if (model.tabs.length > 1 && model.tabs.some(t => t.failed?.some(s => s.t0 < to && s.t1 > from))) {
    return 'Plain cannot show a failed page. Review the recorded tabs in Studio.';
  }
  if (!(to > from)) return 'No recorded page time is available.';
  return null;
}
