// What a recorder's first message means when its page came back (pure): after the browser discarded the tab and
// loaded it again (`document.wasDiscarded`), or when the same document was restored from the back/forward cache.
// The service worker normally hears of a discard from the browser's own events; this is for when it did not
// (it was not running, or the browser replaced the tab by closing it and opening a new one).

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Longer than this between a cached page being shown again and its recorder being back is a gap worth a row.
export const CACHE_GAP_MS = 1000;
// A discard gap the browser's events closed this recently already tells this return's story.
export const RECENT_GAP_MS = 60000;

// hello.wasDiscarded. first: this is the first message the worker has had from this document (a document says
// wasDiscarded for as long as it lives, and its own count of connections does not tell: its first attempt can be
// lost while the worker starts). openGap: the tab's open gap, if any ({ from, reason }); recentGap: its last closed gap
// ({ to, reason }); lastStoredAt: when the last chunk of this logical tab was stored; predecessorClosedAt: when the
// tab this one replaces closed (a tab of the same recording that was asleep when it closed), if the worker found
// one by the recording's own membership, never by address alone. Returns null (nothing to do) or
// { step, close, gap }: write the 'restored' step, close the open gap, and/or write this gap row.
export function discardReturn({ wasDiscarded, first = true, openGap = null, recentGap = null, lastStoredAt = null, predecessorClosedAt = null, now }) {
  if (wasDiscarded !== true || first !== true || num(now) == null) return null;
  if (openGap && openGap.reason === 'discarded') return { step: true, close: true, gap: null };
  if (recentGap && recentGap.reason === 'discarded' && num(recentGap.to) != null && now - recentGap.to < RECENT_GAP_MS) return null;
  const from = num(lastStoredAt) ?? num(predecessorClosedAt);
  return { step: true, close: false, gap: from != null && from < now ? { from, to: now, reason: 'discarded' } : null };
}

// hello.restored === 'bfcache'. shownAt: the page's pageshow. The tab itself was recorded meanwhile (another
// document was showing), so only the time from being shown again to the recorder being back can be missing.
export function cacheReturn({ restored, shownAt, now }) {
  if (restored !== 'bfcache' || num(now) == null) return null;
  const from = Math.min(num(shownAt) ?? now, now);
  return { gap: now - from >= CACHE_GAP_MS ? { from, to: now, reason: 'bfcache' } : null };
}
