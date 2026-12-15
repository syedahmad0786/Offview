import assert from 'node:assert/strict';
import test from 'node:test';
import { exportTabs } from '../extension/agent/export-tabs.js';

const url = 'viewer.html?session=s1';

function fakeBrowser(store = {}) {
  const tabs = new Map(), removed = [], listeners = { activated: [], removed: [] };
  const browser = {
    storage: { session: { get: async k => ({ [k]: structuredClone(store[k]) }), set: async o => Object.assign(store, structuredClone(o)) } },
    tabs: {
      get: async id => { if (!tabs.has(id)) throw new Error('No tab'); return { ...tabs.get(id) }; },
      remove: async id => { tabs.delete(id); removed.push(id); listeners.removed.forEach(f => f(id)); },
      onActivated: { addListener: f => listeners.activated.push(f) },
      onRemoved: { addListener: f => listeners.removed.push(f) },
    },
  };
  const activate = id => listeners.activated.forEach(f => f({ tabId: id }));
  return { browser, tabs, removed, store, activate };
}

test('a tab opened for a job closes when the last job using it ends, and never while selected or navigated', async () => {
  const b = fakeBrowser();
  const owned = exportTabs(b.browser);
  b.tabs.set(5, { id: 5, url, active: false });
  owned.opened(5, url, 'a');
  owned.use(5, 'b');
  await owned.settled();
  assert.deepEqual(b.store.abxExportTabs, { 5: { url, jobs: ['a', 'b'] } });
  await owned.release('a', Promise.resolve()).then(() => owned.settled());
  assert.deepEqual(b.removed, [], 'still used by the second job');
  await owned.release('b', Promise.resolve()).then(() => owned.settled());
  assert.deepEqual(b.removed, [5]);
  assert.deepEqual(b.store.abxExportTabs, {});

  b.tabs.set(6, { id: 6, url, active: false });
  owned.opened(6, url, 'c');
  b.activate(6);
  await owned.release('c', Promise.resolve());
  await owned.settled();
  assert.ok(b.tabs.has(6), 'a tab the person selected stays open');

  b.tabs.set(7, { id: 7, url, active: false });
  owned.opened(7, url, 'd');
  owned.selecting(7, true);
  b.activate(7);
  owned.selecting(7, false);
  await owned.release('d', Promise.resolve());
  await owned.settled();
  assert.deepEqual(b.removed, [5, 7], 'the worker\'s own selection is not a takeover');

  b.tabs.set(11, { id: 11, url, active: false });
  owned.opened(11, url, 'f');
  await owned.settled();
  b.tabs.set(11, { id: 11, url: 'https://example.invalid/', active: false });
  await owned.release('f', Promise.resolve());
  await owned.settled();
  assert.ok(b.tabs.has(11), 'a tab navigated elsewhere stays open');
  assert.deepEqual(b.store.abxExportTabs, {});

  b.tabs.set(8, { id: 8, url, active: true });
  owned.opened(8, url, 'e');
  await owned.release('e', Promise.resolve());
  await owned.settled();
  assert.ok(b.tabs.has(8), 'a selected tab is never closed');
});

test('after the worker selected the tab for a continuation, a selection by the person takes it over', async () => {
  const b = fakeBrowser();
  const owned = exportTabs(b.browser);
  b.tabs.set(14, { id: 14, url, active: false });
  owned.opened(14, url, 'g');
  owned.selecting(14, true);
  b.activate(14);
  // the continuation is still running: the person looks at another tab and comes back to Studio
  b.activate(99);
  b.activate(14);
  // the job ends: the earlier tab is selected again, then the worker lets go of its selection
  b.activate(99);
  owned.selecting(14, false);
  await owned.release('g', Promise.resolve());
  await owned.settled();
  assert.deepEqual(b.removed, []);
  assert.ok(b.tabs.has(14), 'selected by the person during the continuation: theirs');
  assert.deepEqual(b.store.abxExportTabs, {});
});

test('a worker start closes the tabs an earlier worker opened for jobs that died with it', async () => {
  const b = fakeBrowser({ abxExportTabs: { 9: { url, jobs: ['gone'] }, 10: { url, jobs: ['gone'] } } });
  b.tabs.set(9, { id: 9, url, active: false });
  b.tabs.set(10, { id: 10, url, active: true });
  const owned = exportTabs(b.browser);
  await owned.settled();
  assert.deepEqual(b.removed, [9]);
  assert.ok(b.tabs.has(10));
  assert.deepEqual(b.store.abxExportTabs, {});
});

test('a tab the person selected and left again as the worker woke is not closed by the new worker', async () => {
  const b = fakeBrowser({ abxExportTabs: { 12: { url, jobs: ['gone'] }, 13: { url, jobs: ['gone'] } } });
  b.tabs.set(12, { id: 12, url, active: false });
  b.tabs.set(13, { id: 13, url, active: false });
  const owned = exportTabs(b.browser);
  // the events that woke the worker arrive before its stored entries are read
  b.activate(12);
  b.activate(99);
  await owned.settled();
  assert.deepEqual(b.removed, [13]);
  assert.ok(b.tabs.has(12), 'selected once by the person: theirs');
  assert.deepEqual(b.store.abxExportTabs, {});
});
