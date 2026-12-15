export const REPLAY_WINDOW_MS = 2 * 60000;
export const LONG_REPLAY_MS = 30 * 60000;

export function replayWindow(start, end, time) {
  const from = start + Math.floor((Math.max(start, Math.min(end - 1, time)) - start) / REPLAY_WINDOW_MS) * REPLAY_WINDOW_MS;
  return { from, to: Math.min(end, from + REPLAY_WINDOW_MS) };
}

export function replayPagesAt(pages, from, to) {
  const current = new Map(), next = [];
  for (const p of pages) {
    if (p.firstFull > to) continue;
    if (p.firstFull > from) next.push(p);
    else {
      const prev = current.get(p.tabId);
      if (!prev || p.firstFull >= prev.firstFull) current.set(p.tabId, p);
    }
  }
  return [...current.values(), ...next];
}

export function fromCheckpoint(events, ts) {
  const full = events.findIndex((e) => e.type === 2 && e.timestamp >= ts);
  if (full < 0) return [];
  let meta = full - 1;
  while (meta >= 0 && events[meta].type !== 4 && events[meta].type !== 2) meta--;
  return meta >= 0 && events[meta].type === 4 ? [events[meta], ...events.slice(full)] : events.slice(full);
}
