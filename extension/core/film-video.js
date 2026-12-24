// A walkthrough shows a click for about two seconds. A tab's own video can still hold the picture of a moment before
// (the recorder films the tabs in turn, or the machine was busy), and then what the click did is never seen. Such a
// clip shows the rebuilt page, all of it, so that no clip changes between the two; every other clip has the video. Pure.
import { failedAt } from './lane-health.js';
import { tabVideo, withoutPages } from './tab-video.js';

const OLD_MS = 400;
// The picture of a video or a window in a drawn page (core/dom-snapshot.js windowFrame), as text. It has this room of its
// own: the pictures of the page under it cannot use it up.
export const FRAME_CHARS = 4_000_000;

// For how long of [from, to] the video stands on a picture that the page had already left. changes: when it changed.
export function oldPictureMs(video, changes, from, to) {
  let ms = 0;
  for (const p of video.parts) {
    if (p.kind !== 'still' || p.to <= from || p.from >= to) continue;
    const left = changes.find(ts => ts > p.from && ts < Math.min(to, p.to));
    if (left != null) ms += Math.max(0, Math.min(to, p.to) - Math.max(from, left));
  }
  return ms;
}

const without = (parts, from, to) => parts.flatMap(p => (p.to <= from || p.from >= to ? [p]
  : [{ ...p, to: Math.min(p.to, from) }, { ...p, from: Math.max(p.from, to) }].filter(x => x.to > x.from)));
const covered = (parts, from, to) => parts.reduce((ms, p) => ms + (p.kind === 'gap' ? 0 : Math.max(0, Math.min(to, p.to) - Math.max(from, p.from))), 0);

// The video without the pages that failed to load, from the navigation that led to one until a picture of the next page:
// the cut leaves such a page out, and its last picture must not stand at the start of the clip after it.
function withoutFailed(tab) {
  if (!tab.failed?.length) return tab.video;
  const navs = (tab.navs || []).map(n => n.ts);
  const spans = tab.failed.map(f => ({ ...f, t0: Math.min(f.t0, navs.findLast(ts => ts <= f.t0) ?? tab.start ?? f.t0) }));
  return withoutPages(tab.video, spans.flatMap(s => [s.t0, s.t1]).sort((a, b) => a - b), T => T, T => !!failedAt({ failed: spans }, T));
}

// clips: [{ tabId, from, to }]. changes: [{ ts, tabId }] in order (core/export-scenes.js videoChanges).
// -> { tabs, real, clips }: the tabs with the video that is right for these clips, and how many of them show it.
export function videoForClips(tabs, clips, changes, shown = () => true) {
  let real = 0;
  const out = tabs.map(tab => {
    if (!tab.video?.parts?.length || !shown(tab.tabId)) return tab;
    const mine = clips.filter(c => c.tabId === tab.tabId), own = changes.filter(c => c.tabId === tab.tabId).map(c => c.ts);
    let { parts } = tab.video;
    const loaded = withoutFailed(tab).parts;
    for (const c of mine) {
      if (covered(loaded, c.from, c.to) < covered(tab.video.parts, c.from, c.to) || oldPictureMs(tab.video, own, c.from, c.to) >= OLD_MS) parts = without(parts, c.from, c.to);
      else if (covered(tab.video.parts, c.from, c.to) >= (c.to - c.from) / 2) real++;
    }
    return parts === tab.video.parts ? tab : { ...tab, video: tabVideo({ ...tab.video, parts }, -Infinity, Infinity) || undefined };
  });
  return { tabs: out, real, clips: clips.length };
}

// What a film showed while it was drawn, picture by picture, in its own time: real video, a held picture, nothing of the
// page, or the rebuilt page where real video was meant. The plan alone does not know it: a picture can fail to come, and a page can fail to be drawn.
export function filmLog(ms) {
  const log = { filmed: [], held: [], omitted: [], gaveWay: [] };
  return { log, add(kind, frame, frames = 1, at = null) {
    const list = log[kind], last = list.at(-1), from = ms(frame), to = ms(frame + frames);
    if (last?.[1] === from) last[1] = to; else list.push([from, to, ...(at == null ? [] : [Math.round(at)])]);
  } };
}
