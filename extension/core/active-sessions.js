// The registry of live agent recordings (pure; storage is injected). One serialized writer: every change reads the
// stored list once, applies in order and is written before the next starts, so two starts cannot lose each other.
// A restarted worker reads the same list back. snapshot() is the in-memory copy for synchronous checks.
import { videoChoices } from './export-cut.js';

export function createActiveSessions({ read, write }) {
  let loading;
  let records = new Map();
  let chain = Promise.resolve();
  const ready = () => loading ||= Promise.resolve().then(read).then((values) => {
    records = new Map((Array.isArray(values) ? values : []).filter((s) => typeof s?.sessionId === 'string')
      .map((s) => [s.sessionId, s]));
  }).catch((error) => {
    loading = null;
    throw error;
  });

  function mutate(update) {
    const op = chain.then(async () => {
      await ready();
      const next = new Map(records);
      const result = update(next);
      if (next.size !== records.size || [...next].some(([k, v]) => records.get(k) !== v)) {
        await write([...next.values()]);
        records = next;
      }
      return result;
    });
    chain = op.catch(() => {});
    return op;
  }
  return {
    ready,
    snapshot() { return [...records.values()]; },
    async get(id) { await ready(); return records.get(id); },
    async list() { await ready(); return [...records.values()]; },
    set(state) { return mutate((next) => (next.set(state.sessionId, state), state)); },
    // change(state) -> the new state, the same object for no change, or null to remove it
    edit(id, change) {
      return mutate((next) => {
        const old = next.get(id);
        if (!old) return;
        const state = change(old);
        if (state) next.set(id, state);
        else next.delete(id);
        return state;
      });
    },
    remove(id) { return mutate((next) => next.delete(id)); },
  };
}

// When an agent recording with autopilot.idleMinutes stops by itself: that long after its last activity, or that
// long after the last open tab of its scope went away, whichever comes first. null: it never stops by itself.
export function idleDeadline(state) {
  const ms = Number(state?.autopilot?.idleMinutes) * 60000;
  if (!(ms > 0)) return null;
  const quiet = (state.lastActivityAt || state.startedAt || 0) + ms;
  return state.emptySince ? Math.min(quiet, state.emptySince + ms) : quiet;
}

// What an agent recording may do by itself (pure). Every agent recording has one: the maximum duration is a
// backstop that needs no option.
//   idleMinutes  stop after that long with no activity in its own tabs, or with none of them open; null: off
//   maxMinutes   stop that long after the start, whatever happens (1..1440, 480 unless asked)
export const MAX_MINUTES_DEFAULT = 480, MAX_MINUTES_LIMIT = 1440;
export function normalizeAutopilot(o) {
  const a = o && typeof o === 'object' ? o : {};
  const idle = Number(a.idleMinutes);
  const max = Number(a.maxMinutes);
  return {
    idleMinutes: Number.isFinite(idle) && idle > 0 ? Math.min(idle, 24 * 60) : null,
    exportVideo: a.exportVideo === true, exportSop: a.exportSop === true,
    maxMinutes: Number.isFinite(max) && max > 0 ? Math.min(Math.max(max, 1), MAX_MINUTES_LIMIT) : MAX_MINUTES_DEFAULT,
    ...videoChoiceFields(a),
  };
}

// The cut and zoom the autopilot video is exported with, kept only when given and valid (core/export-cut.js).
export function videoChoiceFields(a) {
  const c = videoChoices({ cut: a?.videoCut ?? a?.cut, zoom: a?.videoZoom ?? a?.zoom, presentation: a?.videoPresentation ?? a?.presentation });
  return { ...(c.cut && { videoCut: c.cut }), ...(c.zoom !== undefined && { videoZoom: c.zoom }), ...(c.presentation && { videoPresentation: c.presentation }) };
}

// When an agent recording ends by itself, and why: { at, reason } for the earliest of
//   'max_duration'  maxMinutes after the start (480 when the record has none)
//   'no_tabs'       noTabsMs after the start, while it never had a tab (hadTab === false)
//   'idle'          idleDeadline above, once it has had a tab
//   'interrupted'   noTabsMs after a browser restart, while it holds no open tab (restartedAt and emptySince)
// minuteMs is one minute of the maximum duration (a test shortens it).
// A recording that never had a tab has nothing to be idle in: until its first tab only 'no_tabs' and
// 'max_duration' can end it, however short idleMinutes is.
export const NO_TABS_MS = 120000;
export function stopDeadline(state, { noTabsMs = NO_TABS_MS, minuteMs = 60000 } = {}) {
  if (!state || !Number.isFinite(state.startedAt)) return null;
  const max = Number(state.autopilot?.maxMinutes);
  const out = [{ at: state.startedAt + (max > 0 ? Math.min(max, MAX_MINUTES_LIMIT) : MAX_MINUTES_DEFAULT) * minuteMs, reason: 'max_duration' }];
  if (state.hadTab === false) out.push({ at: state.startedAt + noTabsMs, reason: 'no_tabs' });
  if (state.restartedAt > 0 && state.emptySince) out.push({ at: state.restartedAt + noTabsMs, reason: 'interrupted' });
  const idle = state.hadTab === false ? null : idleDeadline(state);
  if (idle != null) out.push({ at: idle, reason: 'idle' });
  return out.reduce((a, b) => (b.at < a.at ? b : a));
}

// The recording has a tab now (claimed, added, or admitted by its rule). Its first tab turns the 'no_tabs' clock
// off and starts the idle clock: the time it waited for that tab was not idle time in it.
export function withFirstTab(state, now) {
  if (!state || state.hadTab !== false) return state;
  return { ...state, hadTab: true, emptySince: null, lastActivityAt: Math.max(state.lastActivityAt || 0, now) };
}

// The browser restarted under a live recording. Tab ids die with the browser session, so it holds no tab until its
// agent claims one again with its key; a restored tab is never taken back by itself. Without a claim within noTabsMs
// it ends as interrupted. A tab that closes in normal use starts no such clock.
export function afterRestart(state, now) {
  return state ? { ...state, restartedAt: now } : state;
}

// Whether the recording's scope has an open tab now: an open tab turns the restart clock off and starts the idle
// clock if it is the first one; none open starts the empty-scope time.
export function withOccupancy(state, open, now) {
  if (!state) return state;
  if (open) return state.emptySince || state.hadTab === false || state.restartedAt ? { ...withFirstTab(state, now), emptySince: null, hadTab: true, restartedAt: null } : state;
  return state.emptySince ? state : { ...state, emptySince: now };
}
