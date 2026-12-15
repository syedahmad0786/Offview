import { EV, SRC } from '../core/session.js';

export function pointerReplayEvents(events) {
  let out = null;
  let floor = events[0]?.timestamp;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.type === EV.FullSnapshot || e.type === EV.Meta) floor = e.timestamp;
    const positions = e.type === EV.Incremental && e.data?.source === SRC.MouseMove ? e.data.positions : null;
    if (!Array.isArray(positions) || positions.every((s) => !s.timeOffset)) {
      if (out) out.push(e);
      continue;
    }
    if (!out) out = events.slice(0, i);
    for (const s of positions) {
      const at = Number.isFinite(s.timeOffset) ? e.timestamp + s.timeOffset : e.timestamp;
      out.push({ ...e, timestamp: Math.max(floor, at), data: { ...e.data, positions: [{ ...s, timeOffset: 0 }] } });
    }
  }
  return out ? out.sort((a, b) => a.timestamp - b.timestamp) : events;
}
