import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, idleTabIds } from '../extension/core/summary.js';
import { excludeMatchesFor, tabStatus } from '../extension/core/inject.js';

test('indexed capture counts only tabs with a full checkpoint while keeping step-only chunks', () => {
  const tabs = [{ tabId: 1, status: 'closed' }, { tabId: 2, status: 'live' }, { tabId: 3, status: 'live' }];
  const input = { session: { startedAt: 100, endedAt: 500 }, tabs, chunkCounts: new Map([[1, 3], [2, 1]]),
    steps: [{ tabId: 2, ts: 300, kind: 'click' }] };
  assert.equal(summarize({ ...input, fullTabs: new Set() }).capturedTabs, 0);
  const s = summarize({ ...input, fullTabs: new Set([1]) });
  assert.deepEqual([s.tabCount, s.capturedTabs, s.chunkCount, s.stepCount], [3, 1, 4, 1]);
});

test('summary: tab accounting, hosts by interactions, activity buckets', () => {
  const session = { startedAt: 0, endedAt: 48000 };
  const tabs = [
    { tabId: 1, url: 'https://mail.google.com/mail/u/0/#inbox', status: 'live', favicon: 'data:x', wasFrozen: true },
    { tabId: 2, url: 'https://mail.google.com/mail/u/0/#sent', status: 'frozen' },
    { tabId: 3, url: 'https://app.gohighlevel.com/v2/location/x/contacts', status: 'discarded' },
    { tabId: 4, url: '', status: 'excluded' },
    { tabId: 5, url: 'chrome://newtab/', status: 'unsupported' },
  ];
  const steps = [
    { tabId: 1, ts: 500, kind: 'click', url: 'https://mail.google.com/mail/u/0/#inbox' },
    { tabId: 1, ts: 1500, kind: 'type', url: 'https://mail.google.com/mail/u/0/#inbox' },
    { tabId: 3, ts: 47999, kind: 'click', url: '' },
    { tabId: 1, ts: 3000, kind: 'nav', url: 'https://mail.google.com/' },
    { tabId: 4, ts: 100, kind: 'excluded', url: '' },
  ];
  const s = summarize({ session, tabs, steps, chunkCounts: new Map([[1, 4], [2, 0], [3, 2]]) });
  assert.equal(s.tabCount, 5);
  assert.equal(s.capturedTabs, 2);
  assert.deepEqual([s.liveTabs, s.frozenNow, s.discardedNow, s.excludedTabs, s.unsupportedTabs], [1, 1, 1, 1, 1]);
  assert.deepEqual([s.frozenTabs, s.discardedTabs], [2, 1]); // ever frozen: tab 1 resumed, tab 2 still frozen
  assert.equal(s.stepCount, 5);
  assert.equal(s.chunkCount, 6);
  assert.equal(s.interactions, 3);
  assert.deepEqual(s.hosts.map((h) => [h.host, h.name, h.interactions, h.tabs]), [
    ['mail.google.com', 'Gmail', 2, 2], ['app.gohighlevel.com', 'GoHighLevel', 1, 1],
  ]);
  assert.equal(s.hosts[0].favicon, 'data:x');
  assert.equal(s.activity.length, 48);
  assert.deepEqual([s.activity[0], s.activity[1], s.activity[47]], [1, 1, 1]);
  assert.equal(s.activity.reduce((a, b) => a + b, 0), 3);
  assert.deepEqual(idleTabIds(tabs, steps), [2, 4, 5]);
});

test('only safe host exclusions become registration match patterns', () => {
  assert.deepEqual(excludeMatchesFor(['chase.com']), ['*://chase.com/*', '*://*.chase.com/*']);
  assert.deepEqual(excludeMatchesFor(['*.bank.com']), ['*://bank.com/*', '*://*.bank.com/*']);
  assert.deepEqual(excludeMatchesFor(['example.com/billing']), []);
  assert.deepEqual(excludeMatchesFor(['*bank*', '']), []);
});

test('initial tab status', () => {
  const ex = (u) => u.includes('chase.com');
  assert.equal(tabStatus({ url: 'chrome://newtab/' }, ex), 'unsupported');
  assert.equal(tabStatus({ url: 'https://chase.com/' }, ex), 'excluded');
  assert.equal(tabStatus({ url: 'https://a.com/', discarded: true }, ex), 'discarded');
  assert.equal(tabStatus({ url: 'https://a.com/', frozen: true }, ex), 'frozen');
  assert.equal(tabStatus({ url: 'https://a.com/' }, ex), 'live');
});
