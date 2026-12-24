// What a recording covers (pure). The popup, the service worker and the agent API share these rules.
//   mode 'all'    every tab in every normal window, including tabs opened later
//   mode 'window' the tabs of one window (windowId), including tabs opened there later
//   mode 'tab'    one tab (tabIds, one id at start); tabs opened later stay out unless added
//   mode 'tabs'   the chosen tabs (tabIds); tabs opened later stay out unless added
//   mode 'group'  the tabs of one tab group (groupId), including tabs that join it later; a tab that leaves the
//                 group leaves the recording. Agents ask for it (an agent task's tabs share one group); the
//                 popup does not offer it, so it is not in SCOPE_MODES.
// While recording, a tab can be added (tabIds) or removed (removed) whatever the mode.
// A recording an agent started also has `baseline`: the tabs that were open when it started. They are somebody's
// own tabs, so no mode covers them; only a tab added by its id (tabIds) is recorded. The person's own recording
// has no baseline.
export const SCOPE_MODES = ['all', 'window', 'tab', 'tabs'];

const ids = (a) => [...new Set((Array.isArray(a) ? a : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0))];

// Chrome's id for "no group" is -1; real group ids are positive integers.
export const validGroupId = (g) => g != null && g !== '' && Number.isInteger(Number(g)) && Number(g) >= 0;

export function normalizeScope(s, fallbackWindowId = null) {
  const o = s && typeof s === 'object' ? s : {};
  const mode = o.mode === 'group' || SCOPE_MODES.includes(o.mode) ? o.mode : (o.windowId != null || fallbackWindowId != null ? 'window' : 'all');
  const w = o.windowId != null ? Number(o.windowId) : fallbackWindowId != null ? Number(fallbackWindowId) : null;
  const out = { mode, windowId: mode === 'window' && Number.isInteger(w) ? w : null, tabIds: ids(o.tabIds), removed: ids(o.removed) };
  if (mode === 'group') out.groupId = validGroupId(o.groupId) ? Number(o.groupId) : null;
  if (Array.isArray(o.baseline)) out.baseline = ids(o.baseline);
  return out;
}

// tab: { id, windowId }; logicalId: the id the recording knows the tab by (after a tab replacement).
export function inScope(scope, tab, logicalId) {
  if (!tab) return false;
  const s = normalizeScope(scope);
  const keys = [tab.id, logicalId].filter((x) => x != null).map(Number);
  if (keys.some((k) => s.removed.includes(k))) return false;
  if (keys.some((k) => s.tabIds.includes(k))) return true;
  if (s.baseline && keys.some((k) => s.baseline.includes(k))) return false;
  if (s.mode === 'all') return true;
  if (s.mode === 'window') return s.windowId != null && tab.windowId === s.windowId;
  if (s.mode === 'group') return s.groupId != null && tab.groupId === s.groupId;
  return false;
}

// Content scripts are registered for every page only when the recording covers every tab; any narrower
// scope injects into in-scope tabs on their own navigations instead, so out-of-scope pages never run them.
export function registersForAllPages(scope) {
  const s = normalizeScope(scope);
  return s.mode === 'all' && !s.removed.length && !s.baseline;
}

export function withTab(scope, tab, logicalId) {
  const s = normalizeScope(scope);
  const id = Number(logicalId != null ? logicalId : tab.id);
  const removed = s.removed.filter((x) => x !== id && x !== tab.id);
  const next = Object.assign({}, s, { removed });
  if (!inScope(next, tab, id)) next.tabIds = s.tabIds.concat(id);
  return next;
}

export function withoutTab(scope, tab, logicalId) {
  const s = normalizeScope(scope);
  const id = Number(logicalId != null ? logicalId : tab.id);
  const next = Object.assign({}, s, { tabIds: s.tabIds.filter((x) => x !== id && x !== tab.id) });
  if (inScope(next, tab, id)) next.removed = s.removed.concat(id);
  return next;
}

// A recorded tab that was open before an agent's recording started (it was added by its id).
export function preexistingTab(scope, tab, logicalId) {
  const s = normalizeScope(scope);
  const keys = [tab && tab.id, logicalId].filter((x) => x != null).map(Number);
  return !!s.baseline && keys.some((k) => s.baseline.includes(k)) && inScope(s, tab, logicalId);
}

export function scopeLabel(scope, n) {
  const s = normalizeScope(scope);
  const tabs = (k) => k + (k === 1 ? ' tab' : ' tabs');
  if (s.mode === 'all') return 'All tabs';
  if (s.mode === 'window') return 'This window';
  if (s.mode === 'tab') return 'This tab';
  if (s.mode === 'group') return 'Tab group';
  return 'Chosen tabs' + (n != null ? ' (' + tabs(n) + ')' : '');
}

// What a personal recording collects besides the chosen tabs, from the person's Settings grants (agent/consent.js):
// the Aside task log covers every active Aside task in the interval; window video films the whole Aside window.
export function scopeAlso(consent, windowHelper) {
  const parts = [];
  if (consent?.asideChat === true) parts.push('all active Aside tasks, with their commands and output');
  if (consent?.windowVideo === true && windowHelper) parts.push('the whole Aside window as unblurred video');
  return parts.length ? parts.join('; and ') + '. Change this in Settings → Agent control.' : null;
}
