// What an agent recording owns (pure). A keyed agent recording records the tabs it OWNS, by tab id. Nothing about
// a tab (its window, its group, its address) makes it a member by itself: those are only admission rules, applied
// when a tab is not owned yet. Once admitted, a tab stays owned until it closes, is removed, or the recording
// stops; navigating or leaving a group changes nothing. (Aside puts every task's tabs in one shared tab group and
// recreates that group under a new id, so neither a group nor a window can tell two tasks apart.)
//   scope = { mode, tabIds, descendants, removed, shared, baseline, groupId, windowId, follow, followOpeners }
//   tabIds        tabs claimed for the recording (at start, by add, by open, or admitted by a rule below)
//   baseline      the tabs that were open when the recording started. They are somebody's own tabs: no rule below
//                 ever admits one and none becomes a descendant, and an agent's command cannot claim one by id.
//   descendants   tabs opened from an owned tab (followOpeners)
//   removed       tabs taken out by hand; no rule admits them again
//   shared        owned tabs the caller asked to share with whichever recording already had them
// Admission rules, for tabs created after the start that nobody owns yet:
//   mode 'group'  tabs in the tab group `groupId`
//   mode 'window' tabs in the window `windowId`; never a default: a window also holds the person's own tabs
//   mode 'all'    every tab
//   follow        URL patterns: a tab that opens at or navigates to one joins
// Tab, group and window ids mean something only within one browser session (see orphaned()).
export const MEMBERSHIP_MODES = ['group', 'tabs', 'tab', 'window', 'all'];

const isId = (value) => Number.isSafeInteger(value) && value >= 0;
const ids = (values) => [...new Set((Array.isArray(values) ? values : []).filter((v) => v != null && v !== '').map(Number).filter(isId))];
const idOrNull = (value) => (value != null && value !== '' && isId(Number(value)) ? Number(value) : null);

export function normalizeMembership(scope, normalizePattern) {
  const o = scope && typeof scope === 'object' ? scope : {};
  const patterns = [...(Array.isArray(o.follow) ? o.follow : []), ...(o.mode === 'urls' && Array.isArray(o.urls) ? o.urls : [])];
  const mode = MEMBERSHIP_MODES.includes(o.mode) ? o.mode : idOrNull(o.groupId) != null ? 'group' : 'tabs';
  const tabIds = ids(o.tabIds);
  return {
    mode,
    tabIds: mode === 'tab' ? tabIds.slice(0, 1) : tabIds,
    descendants: ids(o.descendants),
    removed: ids(o.removed),
    shared: ids(o.shared),
    baseline: ids(o.baseline),
    windowId: mode === 'window' ? idOrNull(o.windowId) : null,
    groupId: mode === 'group' ? idOrNull(o.groupId) : null,
    follow: [...new Set(patterns.map((u) => normalizePattern(u)).filter(Boolean))],
    followOpeners: o.followOpeners != null ? o.followOpeners === true : mode !== 'all' && mode !== 'window',
  };
}

// Is this tab the recording's? Ownership only: no rule is consulted.
export function owns(scope, tabId) {
  return !!scope && isId(tabId) && !scope.removed.includes(tabId) && (scope.tabIds.includes(tabId) || scope.descendants.includes(tabId));
}
export const memberOf = (scope, tab) => !!tab && owns(scope, tab.id);
// Was this tab open before the recording started?
export const inBaseline = (scope, tabId) => !!scope && (scope.baseline || []).includes(tabId);
// An owned tab that was open before the recording started: the caller claimed it by its id.
export const preexisting = (scope, tabId) => owns(scope, tabId) && inBaseline(scope, tabId);
// A tab that turns out to be an old one (the browser brought it back already discarded) joins the baseline.
export function withBaseline(scope, tabId) {
  return !isId(tabId) || inBaseline(scope, tabId) ? scope : { ...scope, baseline: [...(scope.baseline || []), tabId] };
}

// Would a rule admit this (unowned) tab? tab: { id, windowId, groupId, url }. matches(pattern, url) -> boolean.
export function admitsTab(scope, tab, matches) {
  if (!scope || !tab || !isId(tab.id) || scope.removed.includes(tab.id) || inBaseline(scope, tab.id)) return false;
  if (scope.mode === 'all') return true;
  if (scope.mode === 'window' && scope.windowId != null && tab.windowId === scope.windowId) return true;
  if (scope.mode === 'group' && scope.groupId != null && tab.groupId === scope.groupId) return true;
  const url = tab.url || tab.pendingUrl || '';
  return !!url && scope.follow.some((rule) => matches(rule, url));
}

// A tab opened from an owned tab is owned too (where the recording follows openers). Never a tab from the baseline:
// it was there before, so it was not opened from anything of this recording.
export function followOpener(scope, tab, openerId) {
  if (!scope?.followOpeners || !isId(tab?.id) || !owns(scope, openerId) || scope.removed.includes(tab.id) || owns(scope, tab.id) || inBaseline(scope, tab.id)) return scope;
  return { ...scope, descendants: [...scope.descendants, tab.id] };
}

export function pinMember(scope, tabId, shared = false) {
  if (!isId(tabId)) return scope;
  const removed = scope.removed.filter((x) => x !== tabId);
  const had = scope.shared || [];
  const sharing = shared && !had.includes(tabId) ? [...had, tabId] : had;
  if (owns(scope, tabId) && removed.length === scope.removed.length && sharing === had) return scope;
  return { ...scope, removed, shared: sharing, tabIds: scope.tabIds.includes(tabId) || scope.descendants.includes(tabId) ? scope.tabIds : [...scope.tabIds, tabId] };
}
export const sharesTab = (scope, tabId) => !!scope && (scope.shared || []).includes(tabId);

// Taken out by hand: it is not admitted again by any rule (pinMember brings it back).
export function forgetMember(scope, tabId) {
  if (!isId(tabId) || scope.removed.includes(tabId)) return scope;
  return { ...scope, tabIds: scope.tabIds.filter((x) => x !== tabId), descendants: scope.descendants.filter((x) => x !== tabId), shared: (scope.shared || []).filter((x) => x !== tabId), removed: [...scope.removed, tabId] };
}

// Chrome replaced a tab (a prerendered page took its place, or it was discarded): the new id stands where the old
// one stood, in every list. A tab of the baseline stays in the baseline; one that was not owned is not owned now.
export function replaceMember(scope, removedId, addedId) {
  const swap = (list) => (list.includes(removedId) ? [...new Set(list.map((x) => (x === removedId ? addedId : x)))] : list);
  const had = scope.baseline || [];
  const next = { ...scope, tabIds: swap(scope.tabIds), descendants: swap(scope.descendants), removed: swap(scope.removed), shared: swap(scope.shared || []), baseline: swap(had) };
  return next.tabIds === scope.tabIds && next.descendants === scope.descendants && next.removed === scope.removed && next.baseline === had ? scope : next;
}

// After a browser restart every id is stale and may name somebody else's tab, and the tabs the browser brings back
// are old tabs under new ids. The recording owns nothing and has no rule left: it gets tabs only by claim (and the
// tabs opened from those), and the caller puts the tabs that came back in the baseline.
export function orphaned(scope) {
  return { ...scope, mode: 'tabs', tabIds: [], descendants: [], removed: [], shared: [], baseline: [], follow: [], groupId: null, windowId: null, orphaned: true };
}
