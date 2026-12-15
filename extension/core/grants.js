// Joint capture grants. An owner's grant names another keyed task by its public handle (never its key):
// { to, tabIds } for those tabs, or { to, tabIds: null, except } for every tab the owner holds but the ones taken back.

export const grantCovers = (g, tabId) => (g.tabIds ? g.tabIds.includes(tabId) : !(g.except || []).includes(tabId));

// The owner lets handle record tabId: the person's Share, or a grant to that handle covering the tab.
export const grantedTo = (owner, handle, tabId) => owner.personGrant === true ||
  (!!handle && (owner.grants || []).some((g) => g.to === handle && grantCovers(g, tabId)));

// The owner's grants after granting (ids, or null for all tabs) to handle, or revoking it. Taking some tabs back
// from an all-tabs grant keeps it for every other tab.
export function editGrants(grants = [], handle, ids, revoke, at = Date.now()) {
  const others = grants.filter((g) => g.to !== handle);
  const had = grants.find((g) => g.to === handle);
  if (!revoke) {
    if (!ids) return [...others, { to: handle, tabIds: null, at }];
    if (had && !had.tabIds) return [...others, { ...had, except: (had.except || []).filter((x) => !ids.includes(x)), at }];
    return [...others, { to: handle, tabIds: [...new Set([...(had?.tabIds || []), ...ids])], at }];
  }
  if (!had) return grants;
  if (!ids) return others;
  if (!had.tabIds) return [...others, { ...had, except: [...new Set([...(had.except || []), ...ids])] }];
  const left = had.tabIds.filter((x) => !ids.includes(x));
  return left.length ? [...others, { ...had, tabIds: left }] : others;
}

// Where a joined tab came from. Beside a keyed owner, the recording an agent started without a key holds the tab only
// by that owner's leave, so it is no source of its own: when the leave ends, the join ends with it.
export const joinSources = (ownerIds, unkeyed) => (ownerIds.length ? ownerIds : unkeyed ? ['unkeyed'] : []);

// A tab the browser replaced keeps where its joins came from and the grants that name it, under its new id.
// The changed fields of a registry entry, or null when nothing names the old id.
export function movedGrants(s, from, to) {
  const swap = (list) => (Array.isArray(list) && list.includes(from) ? list.map((x) => (x === from ? to : x)) : list);
  const joined = s.joined?.[from] ? { ...s.joined, [to]: s.joined[from] } : null;
  if (joined) delete joined[from];
  const touched = (s.grants || []).some((g) => g.tabIds?.includes(from) || g.except?.includes(from));
  const grants = touched ? s.grants.map((g) => ({ ...g, ...(g.tabIds ? { tabIds: swap(g.tabIds) } : {}), ...(g.except ? { except: swap(g.except) } : {}) })) : null;
  return joined || grants ? { ...(joined ? { joined } : {}), ...(grants ? { grants } : {}) } : null;
}
