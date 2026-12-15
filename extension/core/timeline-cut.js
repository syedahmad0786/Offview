import { EDIT_LIMITS } from './edit-list.js';

const MIN_CLIP = 100;

export function initialClips(duration, actions) {
  const clips = [];
  let from = 0, last = null;
  for (const at of actions.length ? [...actions, duration] : []) {
    if (at - (last ?? 0) >= 8000 && clips.length + 3 <= EDIT_LIMITS.maxSegments) {
      const left = last == null ? 0 : last + 1500, right = at === duration ? at : at - 700;
      if (left > from) clips.push({ from, to: left });
      clips.push({ from: left, to: right, idle: true });
      from = right;
    }
    last = at;
  }
  if (from < duration) clips.push({ from, to: duration });
  return clips;
}

export function splitClip(clips, at) {
  if (clips.length >= EDIT_LIMITS.maxSegments) return clips;
  const i = clips.findIndex(c => c.from + MIN_CLIP <= at && at <= c.to - MIN_CLIP);
  if (i < 0) return clips;
  return [...clips.slice(0, i), { ...clips[i], to: at }, { ...clips[i], from: at }, ...clips.slice(i + 1)];
}

export function removeRange(clips, from, to) {
  if (to <= from) return clips;
  const kept = clips.flatMap(c => {
    if (to <= c.from || from >= c.to) return [c];
    const parts = [];
    if (from > c.from) parts.push({ ...c, to: from });
    if (to < c.to) parts.push({ ...c, from: to });
    return parts;
  });
  if (!kept.length || kept.length > EDIT_LIMITS.maxSegments || (kept.length === clips.length && kept.every((c, i) => c === clips[i]))) return clips;
  return kept;
}

export function trimEdge(clips, i, edge, at, duration) {
  const c = clips[i];
  const min = Math.min(MIN_CLIP, c.to - c.from);
  const t = edge === 'from' ? Math.max(clips[i - 1]?.to ?? 0, Math.min(at, c.to - min))
    : Math.min(clips[i + 1]?.from ?? duration, Math.max(at, c.from + min));
  return t === c[edge] ? clips : clips.map((clip, n) => n === i ? { ...clip, [edge]: t } : clip);
}

export function nextKept(clips, t) {
  const clip = clips.find(c => t < c.to);
  return clip ? Math.max(clip.from, t) : null;
}

export function zoomLimit(clips, zooms, from) {
  const i = clips.findIndex(c => c.from <= from && from < c.to);
  if (i < 0) return 0;
  let end = clips[i].to;
  for (let n = i + 1; clips[n]?.from === end; n++) end = clips[n].to;
  return Math.min(end, zooms.find(z => z.from > from)?.from ?? end) - from;
}

export function keptZooms(clips, zooms) {
  const kept = [];
  for (const zoom of zooms) {
    let last;
    for (const clip of clips) {
      const from = Math.max(clip.from, zoom.from), to = Math.min(clip.to, zoom.to);
      if (to <= from) continue;
      if (last?.to === from) last.to = to;
      else kept.push(last = { ...zoom, from, to });
    }
  }
  return kept;
}
