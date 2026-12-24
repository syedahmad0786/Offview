// Physical capture epochs (pure). One recorder runs per tab document however many recordings cover the tab.
// The service worker freezes the recordings (members) that receive a recorder's batches per epoch: a batch
// carries the epoch it was built in and reaches only that epoch's members, so a recording that joins later is
// never back-filled and one that left receives nothing built after it left. The record is kept per tab in
// chrome.storage.session, so a restarted worker can neither widen an epoch nor guess one.
//   record = { pages: [{ pageId, documentId, epochs: [{ n, members: [{ id, tabId, fresh? }], to }] }] }
//   member.tabId is the id the recording knows the tab by; fresh marks a member that joined a recorder already
//   running: its first batch must hold a full snapshot taken after it joined.
const MAX_PAGES = 3;
const MAX_EPOCHS = 16;
const QUALITY = ['lite', 'balanced', 'full'];

// The capture options of a shared document: the most private of its members. Strict if any member is strict,
// canvas, iframes, saved images and captured page styles only if every member allows them. Quality is the highest any member asked
// for (not a privacy option). One member: its own settings, unchanged.
export function sharedSettings(list) {
  const all = (list || []).filter((s) => s && typeof s === 'object');
  if (all.length < 2) return all[0] || null;
  const rank = Math.max(...all.map((s) => Math.max(0, QUALITY.indexOf(s.quality || 'balanced'))));
  return {
    ...all[0],
    quality: QUALITY[rank],
    strictPrivacy: all.some((s) => s.strictPrivacy === true),
    strictSites: [...new Set(all.flatMap((s) => (Array.isArray(s.strictSites) ? s.strictSites : [])))],
    recordCanvas: all.every((s) => s.recordCanvas === true),
    recordIframes: all.every((s) => s.recordIframes !== false),
    saveImages: all.every((s) => s.saveImages === true),
    captureStyles: all.every((s) => s.captureStyles !== false),
  };
}

const pair = (m) => m.id + '\u0000' + m.tabId;
export function sameMembers(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  const have = new Set(a.map(pair));
  return b.every((m) => have.has(pair(m)));
}

export const emptyRecord = () => ({ pages: [] });
export const pageOf = (record, pageId) => (record?.pages || []).find((p) => p.pageId === pageId) || null;

// The open epoch of a page, or null.
export function openEpoch(record, pageId) {
  const last = pageOf(record, pageId)?.epochs.at(-1);
  return last && last.to == null ? last : null;
}

// A batch's epoch: open or closed, never invented.
export function epochOf(record, pageId, n) {
  return pageOf(record, pageId)?.epochs.find((e) => e.n === n) || null;
}

// Starts the next epoch of a page (closing the open one at `at`). floor: the highest epoch the page reports, so
// a page that outlived its record never reuses a number. running: the recorder was already capturing, so members
// that were not (admitted) in the previous open epoch are fresh. Returns { record, epoch, joined }.
export function startEpoch(record, { pageId, documentId, members, at, floor = 0, running = false, force = false }) {
  const page = pageOf(record, pageId);
  const prev = page && page.documentId === documentId ? page : null;
  const last = prev?.epochs.at(-1);
  const open = last && last.to == null ? last : null;
  // a member still waiting for its snapshot joins again; force: every member does (the stream's past is unknown)
  const before = new Set(force ? [] : (open?.members || []).filter((m) => !m.fresh).map(pair));
  const joined = members.filter((m) => !before.has(pair(m))).map((m) => m.id);
  const fresh = new Set(running ? joined : []);
  const n = Math.max(Number(floor) || 0, ...(prev?.epochs || []).map((e) => e.n), 0) + 1;
  const epoch = { n, members: members.map((m) => ({ id: m.id, tabId: m.tabId, ...(fresh.has(m.id) ? { fresh: true } : {}) })), to: null };
  const epochs = (prev?.epochs || []).map((e) => (e.to == null ? { ...e, to: at } : e)).concat(epoch).slice(-MAX_EPOCHS);
  const pages = (record?.pages || []).filter((p) => p.pageId !== pageId).map((p) => closed(p, at)).concat({ pageId, documentId, epochs }).slice(-MAX_PAGES);
  return { record: { pages }, epoch, joined };
}

function closed(page, at) {
  return page.epochs.some((e) => e.to == null) ? { ...page, epochs: page.epochs.map((e) => (e.to == null ? { ...e, to: at } : e)) } : page;
}

// Ends every open epoch of the tab (nobody records it now). Closed epochs stay: their tail batches still route.
export function closeEpochs(record, at) {
  return { pages: (record?.pages || []).map((p) => closed(p, at)) };
}

// A fresh member is admitted by the first batch that holds a full snapshot; until then it receives nothing.
export function admits(epoch, sessionId, batch) {
  const m = epoch.members.find((x) => x.id === sessionId);
  if (!m) return false;
  return !m.fresh || Number(batch.full) > 0;
}
export function admitted(record, pageId, n, ids) {
  const drop = new Set(ids);
  return { pages: (record?.pages || []).map((p) => (p.pageId !== pageId ? p : {
    ...p, epochs: p.epochs.map((e) => (e.n !== n ? e : { ...e, members: e.members.map((m) => (drop.has(m.id) && m.fresh ? { id: m.id, tabId: m.tabId } : m)) })),
  })) };
}

// '<member>:<tag>' entries of a batch, per member. A tag is only ever returned for the member named with it. '<member>:!<tag>'
// is one that must not be stored (held), '<member>:~<tag>' one of an ordinary word (plain): when the list is full, only those
// are left out. What may be a secret is always returned.
const TAG = /^[A-Za-z0-9_-]{11}$/;
export function typedByMember(list, max) {
  const out = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    if (typeof entry !== 'string') continue;
    const cut = entry.lastIndexOf(':');
    const hold = entry[cut + 1] === '!', plain = entry[cut + 1] === '~', tag = entry.slice(cut + (hold || plain ? 2 : 1));
    if (cut < 1 || !TAG.test(tag)) continue;
    const id = entry.slice(0, cut);
    let slot = out.get(id);
    if (!slot) out.set(id, slot = { tags: new Set(), overflow: false });
    if (!hold) slot.held?.delete(tag);
    if (!plain) slot.plain?.delete(tag);
    if (slot.tags.has(tag)) continue;
    if (slot.tags.size >= max) { slot.overflow = true; if (plain) continue; }
    slot.tags.add(tag);
    if (plain) (slot.plain ||= new Set()).add(tag);
    if (hold) (slot.held ||= new Set()).add(tag);
  }
  return out;
}
