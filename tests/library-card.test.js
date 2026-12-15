import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardSummary, posterMoments, scrubMoments, isBlankFrame, scrubIndex, posterKey, SETTLE_MS, SCRUB_FRAMES } from '../extension/core/library-card.js';
import { openFailureKind, openFailureCopy, RecordingNotFound } from '../extension/core/open-failure.js';

const T0 = 1_700_000_000_000;
const tab = (tabId, start, end, kind) => ({ tabId, start, end, ...(kind ? { kind } : {}) });
const model = (tabs, steps, start = T0, end = T0 + 75_000) => ({ tabs, steps, start, end });

test('card summary: an imported recording with steps but no activity timeline does not say "No activity recorded"', () => {
  const s = { id: 'demo', startedAt: T0, endedAt: T0 + 75_000, stepCount: 28, tabCount: 3, bytesStored: 2 * 1048576 };
  const sum = cardSummary(s);
  assert.equal(sum.duration, '1:15');
  assert.equal(sum.counts, '28 steps · 3 tabs');
  assert.equal(sum.activity.kind, 'untimed');
  assert.equal(sum.activity.label, '28 steps · no activity timeline');
  assert.doesNotMatch(JSON.stringify(sum), /No activity recorded/);
  assert.equal(sum.description, '1:15, 28 steps, 3 tabs');
});

test('card summary: busiest moment from the activity bins; nothing at all says so plainly', () => {
  const bins = Array.from({ length: 48 }, (_, i) => (i === 24 ? 9 : 0));
  const busy = cardSummary({ startedAt: T0, endedAt: T0 + 96_000, stepCount: 1, tabCount: 1, activity: bins });
  assert.equal(busy.activity.kind, 'peak');
  assert.equal(busy.activity.label, 'Busiest at 0:49');
  assert.equal(busy.counts, '1 step · 1 tab');
  const quiet = cardSummary({ startedAt: T0, endedAt: T0 + 4000, stepCount: 0, tabCount: 1 });
  assert.equal(quiet.activity.label, 'No clicks or typing recorded');
  assert.equal(quiet.counts, '1 tab');
  const perTab = cardSummary({ startedAt: T0, endedAt: T0 + 10_000, tabCount: 2, activity: [[0, 1], [0, 3]] });
  assert.equal(perTab.activity.kind, 'peak');
});

test('poster: the first painted frame after the first step, then later steps; minor steps and screens are skipped', () => {
  const m = model([tab(1, T0, T0 + 60_000), tab(2, T0 + 5000, T0 + 70_000), tab(9, T0, T0 + 70_000, 'screen')], [
    { tabId: 1, ts: T0, kind: 'open' },
    { tabId: 9, ts: T0 + 1000, kind: 'click' },
    { tabId: 1, ts: T0 + 100, kind: 'nav', url: 'https://example.com/' },
    { tabId: 2, ts: T0 + 20_000, kind: 'click' },
    { tabId: 1, ts: T0 + 59_900, kind: 'type' },
  ]);
  const p = posterMoments(m);
  assert.deepEqual(p[0], { tabId: 1, t: T0 + 100 + SETTLE_MS });
  assert.deepEqual(p[1], { tabId: 2, t: T0 + 20_000 + SETTLE_MS });
  assert.deepEqual(p[2], { tabId: 1, t: T0 + 60_000 - 1 }, 'clamped to the end of its tab');
  assert.ok(p.every((x) => x.tabId !== 9));
});

test('poster: only minor steps, or none, still give a moment on a recorded page', () => {
  const minorOnly = posterMoments(model([tab(4, T0 + 2000, T0 + 9000)], [{ tabId: 4, ts: T0 + 2000, kind: 'open' }]));
  assert.deepEqual(minorOnly, [{ tabId: 4, t: T0 + 2000 + SETTLE_MS }]);
  const none = posterMoments(model([tab(4, T0 + 2000, T0 + 9000)], []));
  assert.deepEqual(none, [{ tabId: 4, t: T0 + 2000 + SETTLE_MS }]);
  assert.deepEqual(posterMoments(model([], [])), []);
  const many = posterMoments(model([tab(1, T0, T0 + 99_000)], Array.from({ length: 20 }, (_, i) => ({ tabId: 1, ts: T0 + i * 3000, kind: 'click' }))), { tries: 4 });
  assert.equal(many.length, 4);
});

test('scrub: frames spread from the first step to the end, each on the tab the last step was on', () => {
  const m = model([tab(1, T0, T0 + 75_000), tab(2, T0, T0 + 75_000)], [
    { tabId: 1, ts: T0 + 1000, kind: 'click' },
    { tabId: 2, ts: T0 + 40_000, kind: 'click' },
    { tabId: 1, ts: T0 + 41_000, kind: 'focus' },
  ]);
  const f = scrubMoments(m, SCRUB_FRAMES);
  assert.deepEqual(f[0], posterMoments(m)[0], 'the first frame is the poster');
  assert.equal(f.length, SCRUB_FRAMES);
  assert.equal(f[0].t, T0 + 1000 + SETTLE_MS);
  assert.equal(f.at(-1).t, T0 + 75_000 - 1);
  assert.ok(f.every((x, i) => !i || x.t > f[i - 1].t), 'in time order');
  assert.deepEqual(f.map((x) => x.tabId), f.map((x) => (x.t < T0 + 40_000 || x.t >= T0 + 41_000 ? 1 : 2)), 'a tab switch counts');
  assert.deepEqual(scrubMoments(model([], []), 6), []);
});

test('blank frames: one flat colour is not a poster; a page with ink on it is', () => {
  const flat = new Uint8ClampedArray(64 * 64 * 4).fill(250);
  assert.equal(isBlankFrame(flat), true);
  const page = flat.slice();
  for (let i = 0; i < page.length; i += 4 * 7) { page[i] = 30; page[i + 1] = 30; page[i + 2] = 30; }
  assert.equal(isBlankFrame(page), false);
  assert.equal(isBlankFrame(null), true);
});

test('scrub index follows the pointer across the poster', () => {
  assert.equal(scrubIndex(0, 6), 0);
  assert.equal(scrubIndex(0.5, 6), 3);
  assert.equal(scrubIndex(0.999, 6), 5);
  assert.equal(scrubIndex(1.4, 6), 5);
  assert.equal(scrubIndex(-1, 6), 0);
  assert.equal(scrubIndex(0.5, 0), 0);
});

test('poster cache key changes with the recording, not with its name or Keep', () => {
  const s = { id: 'a', sourceRevision: 'r1', endedAt: 5, chunkCount: 3, name: 'x', keep: false };
  assert.equal(posterKey(s), posterKey({ ...s, name: 'y', keep: true }));
  assert.notEqual(posterKey(s), posterKey({ ...s, sourceRevision: 'r2' }));
  assert.notEqual(posterKey(s), posterKey({ ...s, chunkCount: 2 }));
});

test('open failure: a missing recording is "not found", a read failure is "damaged"', () => {
  assert.equal(openFailureKind(new RecordingNotFound('nope')), 'not-found');
  assert.equal(openFailureKind(new Error('Session not found: nope')), 'not-found');
  assert.equal(openFailureKind(new Error('Missing recording data.')), 'damaged');
  assert.equal(openFailureKind(Object.assign(new Error('x'), { name: 'NotReadableError' })), 'damaged');
  assert.equal(openFailureKind(null), 'none');
  assert.equal(openFailureCopy('not-found').title, 'Recording not found');
  assert.doesNotMatch(openFailureCopy('not-found').text, /damaged|incomplete/);
  assert.match(openFailureCopy('damaged').text, /incomplete or damaged/);
  assert.equal(openFailureCopy('anything').title, 'Could not open this recording');
  for (const k of ['none', 'not-found', 'damaged']) assert.doesNotMatch(openFailureCopy(k).text, / \.$|Set a shortcut/);
});
