// A tab's own video, ready to be copied into the tab's file (core/avc-copy.js): which recorded groups of pictures can
// go in as they are, and where. The rest of the file is drawn. null where nothing can be copied.
import { avcGroup, avcStream, sameStream } from '../core/avc-copy.js';
import { copyPlan } from '../core/tab-video.js';
import { getGop, gopTimes } from './store.js';

export async function realCopy({ db, sessionId, video, from, frames, fps, check }) {
  if (!String(video.codec).startsWith('avc1')) return null;
  const groups = [];
  let stream = null, size = null;
  for (const t0 of await gopTimes(db, sessionId, video.laneId)) {
    await check();
    const g = await getGop(db, sessionId, video.laneId, t0);
    if (!g?.n) continue;
    let ok = false;
    try {
      const own = avcStream(pictureOf(g, 0));
      if (own && !stream) { stream = own; size = { width: g.w, height: g.h }; }
      if (sameStream(own, stream) && size.width === g.w && size.height === g.h) {
        const group = avcGroup(stream);
        for (const data of pictures(g)) group.add(data);
        ok = true;
      }
    } catch { /* this group is drawn */ }
    groups.push({ t0, ts: [...g.ts], ok });
  }
  if (!stream) return null;
  const plan = copyPlan(video, groups, { from, frames, fps });
  if (!plan.length) return null;
  return {
    ...size, stream, codec: video.codec, starts: new Map(plan.map((p) => [p.at[0], p])),
    drawn: frames - plan.reduce((n, p) => n + p.end - p.at[0], 0),
    async read({ t0, at }) {
      const g = await getGop(db, sessionId, video.laneId, t0);
      return [...pictures(g)].slice(0, at.length).map((data, i) => ({ data, frame: at[i] }));
    },
  };
}

const pictureOf = (g, i) => { for (const data of pictures(g)) if (!i--) return data; };

function* pictures(g) {
  let at = g.data.byteOffset;
  for (const size of g.sizes) { yield new Uint8Array(g.data.buffer, at, size); at += size; }
}
