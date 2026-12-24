// Recording lists and the accidental-recording rule (pure).

// Newest first by start time. A session id starts with 's' + its start time, the fallback for records without one.
const startOf = (s) => Number(s && s.startedAt) || Number(/^s(\d{1,13})/.exec(String((s && s.id) || ''))?.[1]) || 0;

// The popup's recent list: the newest `limit` recordings, never the one still recording and never one
// being discarded. The session id kept in afrState after Stop is the newest recording and stays in.
export function recentRecordings(list, { limit = 3, activeId = null } = {}) {
  return (Array.isArray(list) ? list : [])
    .filter((s) => s && s.id && s.id !== activeId && !s.discardedAt)
    .sort((a, b) => startOf(b) - startOf(a))
    .slice(0, Math.max(0, limit));
}

export const ACCIDENTAL_MS = 3000;
const MINOR = new Set(['focus', 'open', 'close', 'frozen', 'resumed', 'discarded', 'restored', 'excluded', 'gap', 'scope', 'loaderror', 'uncaptured', 'term']);

// A recording stopped within about 3 s in which nothing was done (no clicks, typing or navigation) is a
// stray start: it is discarded (with Undo) instead of costing every tab's first snapshot on disk.
export function isAccidental({ startedAt, endedAt, steps }) {
  if (!startedAt || !endedAt || endedAt - startedAt > ACCIDENTAL_MS) return false;
  return !(Array.isArray(steps) ? steps : []).some((s) => s && !MINOR.has(s.kind));
}

// Slim record for lists outside the library (popup, agent API): no activity arrays or settings.
export function recordingSummary(s, activeId = null) {
  return {
    id: s.id, name: s.name || '', autoName: s.autoName !== false, startedAt: s.startedAt || 0, endedAt: s.endedAt || null,
    recording: s.id === activeId, tabCount: s.tabCount || 0, stepCount: s.stepCount || 0, bytesStored: s.bytesStored || 0, keep: !!s.keep,
    hosts: (s.hosts || []).slice(0, 3).map((h) => ({ host: h.host, name: h.name, favicon: h.favicon })),
    scope: s.scope ? s.scope.mode : 'all',
    saving: !!s.endedAt && (!!s.pendingScreenTrim || (!!s.indexedReplay && !s.sourceRevision)),
  };
}
