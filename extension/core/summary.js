// Session summary (pure): counts, hosts and the 48-bucket activity strip, computed from records.
import { siteOfHost } from './naming.js';

// Shared with core/session.js: a tab the viewer treats as active is never removed as idle.
export const INTERACTION_KINDS = new Set(['click', 'type', 'key', 'select', 'spa']);
export const ACTIVITY_BUCKETS = 48;

export function hostOf(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return '';
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch (e) { return ''; }
}

// session: { startedAt, endedAt }; tabs: tab records; steps: step records;
// chunkCounts: Map tabId -> number of stored chunks; favicons: Map host -> data URL.
export function summarize({ session, tabs = [], steps = [], chunkCounts = new Map(), fullTabs = null, favicons = new Map(), now = Date.now() }) {
  const start = session.startedAt ?? now;
  const end = Math.max(start + 1, session.endedAt ?? now);
  const activity = new Array(ACTIVITY_BUCKETS).fill(0);
  const tabHost = new Map();
  const hosts = new Map();
  const counts = { live: 0, frozen: 0, discarded: 0, excluded: 0, unsupported: 0, closed: 0 };
  let captured = 0;
  let everFrozen = 0;
  let everDiscarded = 0;
  for (const t of tabs) {
    if (counts[t.status] != null) counts[t.status]++;
    if (t.status === 'frozen' || t.wasFrozen) everFrozen++;
    if (t.status === 'discarded' || t.wasDiscarded) everDiscarded++;
    if (fullTabs ? fullTabs.has(t.tabId) : chunkCounts.get(t.tabId) > 0) captured++;
    if (t.status === 'excluded' || t.status === 'unsupported') continue;
    const h = hostOf(t.url);
    if (!h) continue;
    tabHost.set(t.tabId, h);
    if (!hosts.has(h)) hosts.set(h, { host: h, name: siteOfHost(h), favicon: '', interactions: 0, tabs: 0 });
    const rec = hosts.get(h);
    rec.tabs++;
    if (!rec.favicon && t.favicon) rec.favicon = t.favicon;
  }
  let interactions = 0;
  for (const s of steps) {
    if (!INTERACTION_KINDS.has(s.kind)) continue;
    interactions++;
    const b = Math.min(ACTIVITY_BUCKETS - 1, Math.max(0, Math.floor(((s.ts - start) / (end - start)) * ACTIVITY_BUCKETS)));
    activity[b]++;
    const h = hostOf(s.url) || tabHost.get(s.tabId);
    if (!h) continue;
    if (!hosts.has(h)) hosts.set(h, { host: h, name: siteOfHost(h), favicon: '', interactions: 0, tabs: 0 });
    hosts.get(h).interactions++;
  }
  for (const [h, f] of favicons) if (hosts.has(h) && !hosts.get(h).favicon && f) hosts.get(h).favicon = f;
  const hostList = [...hosts.values()].sort((a, b) => b.interactions - a.interactions || b.tabs - a.tabs || a.host.localeCompare(b.host));
  let chunkCount = 0;
  for (const n of chunkCounts.values()) chunkCount += n;
  return {
    stepCount: steps.length,
    chunkCount,
    interactions,
    tabCount: tabs.length,
    capturedTabs: captured,
    liveTabs: counts.live,
    frozenTabs: everFrozen,          // frozen at any point (memory saver), for accounting
    discardedTabs: everDiscarded,    // discarded at any point
    frozenNow: counts.frozen,
    discardedNow: counts.discarded,
    excludedTabs: counts.excluded,
    unsupportedTabs: counts.unsupported,
    closedTabs: counts.closed,
    hosts: hostList,
    activity,
  };
}

// Tabs with no interaction steps (for "Remove idle tabs").
export function idleTabIds(tabs, steps) {
  const active = new Set();
  for (const s of steps || []) if (INTERACTION_KINDS.has(s.kind)) active.add(s.tabId);
  return (tabs || []).map((t) => t.tabId).filter((id) => !active.has(id));
}
