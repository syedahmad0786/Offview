// Storage policy (pure): which sessions auto-cleanup deletes.
// Order: sessions older than maxAgeDays first, then the oldest until the total is <= maxTotalMB.
// Never deletes kept sessions, the active recording, or a session opened in the last minute.

export const MB = 1024 * 1024;
export const DAY = 86400000;

// On-disk estimate. Chromium keeps IndexedDB in SQLite, so a recording costs its compressed payload plus a
// per-record overhead (row, key and index entries). Fitted over 15 settled runs:
// used bytes ≈ bytesStored + 908 × chunk records + 861 × (steps + tab records). v0.1 JSON: 7.09 MB used for 24.4 MB.
export const DISK = Object.freeze({ perChunk: 908, perStep: 861, perTab: 861, v01Ratio: 0.29 });

export function diskBytes(s) {
  if (!s) return 0;
  if (typeof s.bytesStored === 'number') {
    // screen lanes (video) are stored as large binary records: their bytes count as they are
    return Math.round(s.bytesStored + (s.chunkCount || 0) * DISK.perChunk + (s.stepCount || 0) * DISK.perStep + (s.tabCount || 0) * DISK.perTab + (s.screenBytes || 0));
  }
  // v0.1 sessions store raw JSON, which Chromium compresses with Snappy on disk
  if (typeof s.bytes === 'number') return Math.round(s.bytes * DISK.v01Ratio);
  return 0;
}

// the same estimate for the live recording, from the service worker's stats message
export function liveDiskBytes(stats) {
  if (!stats) return 0;
  const tabs = stats.tabs && typeof stats.tabs.total === 'number' ? stats.tabs.total : 0;
  return diskBytes({ bytesStored: stats.bytesStored || 0, chunkCount: stats.chunkCount || 0, stepCount: stats.steps || 0, tabCount: tabs });
}

// what auto-cleanup counts against the size cap: the on-disk estimate
export const sessionBytes = diskBytes;

// Backend-agnostic sizes: the model above was fitted on Chromium's SQLite backend; Aside keeps IndexedDB in
// LevelDB plus blob files, where the same data takes about a third more. navigator.storage.estimate() measures
// the real backend, so the real usage is apportioned across recordings in proportion to the model.
export function diskScale(usage, modelTotal) {
  if (!(usage > 0) || !(modelTotal > 0)) return 1;
  return Math.min(3, Math.max(0.5, usage / modelTotal));
}

export function isProtected(s, { activeId = null, openIds, now = Date.now(), recentMs = 60000 } = {}) {
  if (!s) return true;
  if (s.keep) return true;
  if (activeId && s.id === activeId) return true;
  if (openIds?.has(s.id)) return true;
  if (s.openedAt && now - s.openedAt < recentMs) return true;
  return false;
}

// sessions: [{ id, startedAt, endedAt, keep, bytesStored, openedAt? }]
// policy: { maxAgeDays, maxTotalMB } (0 or missing = off)
// returns { ids: [...], freedBytes, totalBefore, totalAfter }
export function planCleanup(sessions, policy, opts = {}) {
  const now = opts.now ?? Date.now();
  const ctx = { activeId: opts.activeId ?? null, openIds: opts.openIds, now, recentMs: opts.recentMs ?? 60000 };
  const k = opts.scale > 0 ? opts.scale : 1;
  const sessionBytes = (s) => diskBytes(s) * k;
  const p = policy || {};
  const maxAgeDays = Math.max(0, Number(p.maxAgeDays) || 0);
  const maxBytes = Math.max(0, Number(p.maxTotalMB) || 0) * MB;
  const list = (sessions || []).filter(Boolean);
  const totalBefore = list.reduce((a, s) => a + sessionBytes(s), 0);
  const del = new Set();
  if (maxAgeDays > 0) {
    const cutoff = now - maxAgeDays * DAY;
    for (const s of list) {
      if (isProtected(s, ctx)) continue;
      // an import ages from the day it was imported, not from when it was recorded
      const t = Math.max(s.importedAt || 0, s.endedAt || s.startedAt || 0);
      if (t < cutoff) del.add(s.id);
    }
  }
  let total = list.filter((s) => !del.has(s.id)).reduce((a, s) => a + sessionBytes(s), 0);
  if (maxBytes > 0 && total > maxBytes) {
    const candidates = list
      .filter((s) => !del.has(s.id) && !isProtected(s, ctx))
      .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    for (const s of candidates) {
      if (total <= maxBytes) break;
      del.add(s.id);
      total -= sessionBytes(s);
    }
  }
  const ids = list.filter((s) => del.has(s.id)).map((s) => s.id);
  const freedBytes = list.filter((s) => del.has(s.id)).reduce((a, s) => a + sessionBytes(s), 0);
  return { ids, freedBytes, totalBefore, totalAfter: totalBefore - freedBytes };
}

// Trim by range (REVIEW 8.3.6), per page: keep from the last chunk with a full snapshot at or before
// 'from' through the last chunk that starts at or before 'to'. Returns the keys to delete.
export function planRangeTrim(chunks, from, to) {
  const byPage = new Map();
  for (const c of chunks || []) {
    if (!byPage.has(c.pageId)) byPage.set(c.pageId, []);
    byPage.get(c.pageId).push(c);
  }
  const drop = [];
  const checkpoint = c => c.checkpoint ?? (c.full > 0 ? c.t0 : Infinity);
  for (const list of byPage.values()) {
    list.sort((a, b) => a.seq - b.seq);
    let start = -1;
    for (let i = 0; i < list.length; i++) if (checkpoint(list[i]) <= from) start = i;
    if (start < 0) start = list.findIndex(c => checkpoint(c) <= to);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const keep = start >= 0 && i >= start && c.t0 <= to;
      if (!keep) drop.push(c.key);
    }
  }
  return drop;
}

// Crash-safe recordings keep their bytes in files outside the database (safe/files.js). When the database keeps
// only the rows (file.moved: every recording made since, and an older one once its bytes have moved into its
// file), the payload counts once, from the files; an older recording's file is until then a second copy that
// really takes space on disk too. file: { bytes, moved } or none.
export function recordingBytes(s, file) {
  const model = diskBytes(s);
  if (!file || !(file.bytes > 0)) return model;
  return Math.max(0, model - (file.moved ? (s.bytesStored || 0) : 0)) + file.bytes;
}
