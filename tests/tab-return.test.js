import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discardReturn, cacheReturn, CACHE_GAP_MS, RECENT_GAP_MS } from '../extension/core/tab-return.js';

const NOW = 1_800_000_000_000;

test('discard return: only a document that says it was discarded, and only its first message', () => {
  assert.equal(discardReturn({ wasDiscarded: false, now: NOW }), null);
  assert.equal(discardReturn({ now: NOW }), null);
  assert.equal(discardReturn({ wasDiscarded: 'true', now: NOW }), null);
  assert.equal(discardReturn({ wasDiscarded: true, first: false, openGap: { from: NOW - 5000, reason: 'discarded' }, now: NOW }), null, 'a later message of the same document is not a second return');
  assert.equal(discardReturn({ wasDiscarded: true }), null, 'no clock, no decision');
});

test('discard return: the worker saw the tab go, so its open gap ends now', () => {
  assert.deepEqual(discardReturn({ wasDiscarded: true, openGap: { from: NOW - 9000, reason: 'discarded' }, lastStoredAt: NOW - 20000, now: NOW }), { step: true, close: true, gap: null });
});

test('discard return: the browser\'s own events already closed the gap', () => {
  assert.equal(discardReturn({ wasDiscarded: true, recentGap: { from: NOW - 9000, to: NOW - 300, reason: 'discarded' }, lastStoredAt: NOW - 9000, now: NOW }), null);
  const old = discardReturn({ wasDiscarded: true, recentGap: { to: NOW - RECENT_GAP_MS, reason: 'discarded' }, lastStoredAt: NOW - 4000, now: NOW });
  assert.deepEqual(old.gap, { from: NOW - 4000, to: NOW, reason: 'discarded' }, 'an old gap is another discard');
  const other = discardReturn({ wasDiscarded: true, recentGap: { to: NOW - 300, reason: 'stale' }, lastStoredAt: NOW - 4000, now: NOW });
  assert.equal(other.gap.from, NOW - 4000, 'a gap for another reason does not cover a discard');
});

test('discard return: the worker missed the discard, so the gap runs from the last stored chunk', () => {
  assert.deepEqual(discardReturn({ wasDiscarded: true, lastStoredAt: NOW - 7000, predecessorClosedAt: NOW - 1000, now: NOW }),
    { step: true, close: false, gap: { from: NOW - 7000, to: NOW, reason: 'discarded' } });
  // an open gap for another reason (the watchdog's) is not the discard's: a discard gap is still written
  assert.deepEqual(discardReturn({ wasDiscarded: true, openGap: { from: NOW - 3000, reason: 'not_attached' }, lastStoredAt: NOW - 7000, now: NOW }).gap, { from: NOW - 7000, to: NOW, reason: 'discarded' });
});

test('discard return: a new tab in place of the discarded one counts from when that one closed; with nothing to count from, only the step', () => {
  assert.deepEqual(discardReturn({ wasDiscarded: true, predecessorClosedAt: NOW - 2500, now: NOW }), { step: true, close: false, gap: { from: NOW - 2500, to: NOW, reason: 'discarded' } });
  assert.deepEqual(discardReturn({ wasDiscarded: true, now: NOW }), { step: true, close: false, gap: null });
  assert.deepEqual(discardReturn({ wasDiscarded: true, lastStoredAt: NOW + 50, now: NOW }), { step: true, close: false, gap: null }, 'never a gap that ends before it starts');
});

test('back/forward cache return: a gap only when the recorder was back late', () => {
  assert.equal(cacheReturn({ now: NOW }), null);
  assert.equal(cacheReturn({ restored: 'reload', shownAt: NOW - 5000, now: NOW }), null);
  assert.deepEqual(cacheReturn({ restored: 'bfcache', shownAt: NOW - 40, now: NOW }), { gap: null });
  assert.deepEqual(cacheReturn({ restored: 'bfcache', shownAt: NOW - CACHE_GAP_MS, now: NOW }), { gap: { from: NOW - CACHE_GAP_MS, to: NOW, reason: 'bfcache' } });
  assert.deepEqual(cacheReturn({ restored: 'bfcache', now: NOW }), { gap: null }, 'no time from the page: nothing claimed');
  assert.deepEqual(cacheReturn({ restored: 'bfcache', shownAt: NOW + 5000, now: NOW }), { gap: null }, 'a page clock ahead of ours makes no gap');
});
