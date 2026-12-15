// Deletions still owed. A recording's delete is noted here before its first row goes, and each internal
// store it touches is crossed off once that store has acknowledged the removal: 'primary' (the recording database,
// its screen video and its crash-safe files, see db.js deleteSession), 'safe' (the crash-safe journal's own note) and
// 'media' (edits, scan cache, share grant and version counter in abxMedia, core/media-db.js). An entry with stores
// left is a delete that has not finished: the worker retries it at every start and cleanup, says it is pending
// until then, and no recording may take that id meanwhile (db.js importDump).
//   abxPurges: { [id]: { at, left: ['primary', 'safe', 'media'] } }
// storage: a chrome.storage.local-like area { get(key), set(obj) }.
export const PURGE_KEY = 'abxPurges';
export const PURGE_STORES = Object.freeze(['primary', 'safe', 'media']);

const areaOf = (storage) => storage || globalThis.chrome?.storage?.local || null;
async function read(storage) {
  const area = areaOf(storage);
  if (!area) return {};
  const v = (await area.get(PURGE_KEY))[PURGE_KEY];
  return v && typeof v === 'object' ? v : {};
}

// Is a delete of id still owed? Unreadable counts as owed: an id is never reused on a guess.
export async function purgeOwed(id, storage) {
  try { return Object.hasOwn(await read(storage), String(id)); } catch { return true; }
}

export function createPurges(storage, { now = () => Date.now() } = {}) {
  let chain = Promise.resolve();
  // one read-modify-write at a time: two deletes finishing together must not drop each other's entry
  const edit = (fn) => {
    const run = chain.then(async () => {
      const all = await read(storage);
      const next = fn(all);
      if (next) await areaOf(storage).set({ [PURGE_KEY]: next });
      return next || all;
    });
    chain = run.catch(() => {});
    return run;
  };
  return {
    // before anything is removed; resolves once the intent is stored (rejects when it cannot be: nothing is deleted then)
    begin: (id) => edit((all) => ({ ...all, [id]: { at: all[id]?.at || now(), left: [...PURGE_STORES] } })),
    // store has removed what it held for id; the entry goes once nothing is left
    ack: (id, store) => edit((all) => {
      const e = all[id];
      if (!e) return null;
      const left = e.left.filter((s) => s !== store);
      const next = { ...all };
      if (left.length) next[id] = { ...e, left }; else delete next[id];
      return next;
    }),
    left: async (id) => (await read(storage))[id]?.left || [],
    // [{ id, at, left }] oldest first
    pending: async () => Object.entries(await read(storage)).map(([id, e]) => ({ id, at: e.at, left: e.left || [] })).sort((a, b) => a.at - b.at),
    owed: (id) => purgeOwed(id, storage),
  };
}

// Removes what each store the owed delete of id still names holds, in order, crossing each off as it finishes.
// stores: { primary() -> { freedBytes }, safe(), media() }. The recording's own rows failing throws (the delete
// stays owed and is made again); once they are gone, a store that fails is left owed and named in
// { pending: [stores] } instead of failing the delete.
export async function runPurge(purges, id, stores, warn = () => {}) {
  const left = await purges.left(id);
  let result = { freedBytes: 0 };
  if (left.includes('primary')) {
    result = (await stores.primary()) || result;
    await purges.ack(id, 'primary');
  }
  for (const store of ['safe', 'media']) {
    if (!left.includes(store)) continue;
    try { await stores[store](); await purges.ack(id, store); } catch (e) { warn(e); }
  }
  const pending = await purges.left(id);
  return pending.length ? { ...result, pending } : result;
}
