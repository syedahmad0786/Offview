import assert from 'node:assert/strict';
import { test } from 'node:test';
import manifest from '../extension/manifest.json' with { type: 'json' };

const tabs = [
  { id: 1, windowId: 12, active: true, url: 'https://example.com/allowed' },
  { id: 2, windowId: 12, url: 'about:blank' },
  { id: 3, windowId: 13, pendingUrl: 'https://example.org/loading' },
  { id: 4, windowId: 13, url: 'https://example.com/excluded' },
];
const events = (methods = {}) => new Proxy(methods, {
  get: (target, key) => key.startsWith('on') ? { addListener() {} } : target[key],
});

globalThis.self = new EventTarget();
globalThis.chrome = {
  action: events({
    setPopup: async () => {}, setIcon: async () => {}, setBadgeBackgroundColor: async () => {},
    setBadgeText: async () => {}, setTitle: async () => {},
  }),
  alarms: events(),
  commands: events(),
  contextMenus: events(),
  runtime: events({ getManifest: () => manifest }),
  scripting: { getRegisteredContentScripts: async () => [] },
  storage: events({
    local: {
      setAccessLevel: async ({ accessLevel }) => { localAccess = accessLevel; },
      get: async () => ({ abxLastVersion: manifest.version, abxSettings: { recordScope: 'tabs', exclusions: ['example.com/excluded'] } }),
    },
    session: { get: async () => ({ abxScopeTabs: [2, 3, 4, 9, 1] }) },
  }),
  tabs: events({ query: async () => tabs }),
  webNavigation: events(),
  windows: events({ getLastFocused: async () => ({ id: 12, tabs: tabs.slice(0, 2) }) }),
};

let localAccess;
await import('../extension/sw.js');
const { resolveScope } = globalThis.ABX.recorder;
const scope = (mode, windowId = null, tabIds = []) => ({ mode, windowId, tabIds, removed: [] });

test('startup restricts the existing local store to trusted extension contexts', () => {
  assert.equal(localAccess, 'TRUSTED_CONTEXTS');
});

test('recorder snapshots contain only capture options and same-host privacy rules', () => {
  const P = globalThis.ABX.privacy;
  const saved = P.withDefaults({ cleanup: { maxAgeDays: 30 }, screenQuality: 'light', other: 'not-for-pages',
    exclusions: ['*.example.com/pay', 'private.test'], privateSites: ['private.test', 'example.com/mail'],
    strictSites: ['work.test'], blur: { names: false, terms: ['custom'], extra: 'not-for-pages' } });
  const url = 'https://sub.example.com/home';
  const live = P.capturePolicy(saved, url, false);
  assert.deepEqual(live, { exclusions: ['*.example.com/pay'], privateSites: ['example.com/mail'], privateSuggested: true,
    strictPrivacy: false, strictSites: [], recordCanvas: false, saveImages: true, blur: { names: false, terms: [] } });
  assert.deepEqual(P.capturePolicy(saved, url, true).blur, { names: false, terms: ['custom'] });
  assert.deepEqual(P.capturePolicy(saved, 'https://work.test/', false).blur.terms, ['custom']);
  assert.equal(saved.exclusions.length, 2);
});

test('recorder.resolveScope supplies settings and open tabs for the implicit saved selection', async () => {
  assert.deepEqual(await resolveScope(), scope('tabs', null, [3, 1]));
});

test('recorder.resolveScope resolves All and a focused or explicit window', async () => {
  assert.deepEqual(await resolveScope({ mode: 'all' }), scope('all'));
  assert.deepEqual(await resolveScope({ mode: 'window' }), scope('window', 12));
  assert.deepEqual(await resolveScope({ mode: 'window', windowId: 13 }), scope('window', 13));
});

test('agent window starts refuse a missing caller, a moved caller and a closed window instead of following focus', async () => {
  for (const api of [globalThis.ABX.recorder, globalThis.ABX.sessions]) {
    const start = opts => api.start({ startedBy: { agent: 'aside', via: 'page', callerKey: 'window-test' }, scope: { mode: 'window' }, ...opts });
    await assert.rejects(start({}), { code: 'bad_request' });
    await assert.rejects(start({ callerTab: { id: 1, windowId: 13 } }), { code: 'not_found' });
    await assert.rejects(start({ scope: { mode: 'window', windowId: 99 }, callerTab: { id: 1, windowId: 12 } }), { code: 'not_found' });
  }
});

test('recorder.resolveScope validates focused and explicit single-tab requests', async () => {
  assert.deepEqual(await resolveScope({ mode: 'tab' }), scope('tab', null, [1]));
  assert.deepEqual(await resolveScope({ mode: 'tab', tabIds: [3] }), scope('tab', null, [3]));
  assert.deepEqual(await resolveScope({ mode: 'tab', tabIds: [2] }), scope('tab'));
});

test('recorder.resolveScope filters unsupported, excluded and closed tabs from explicit selections', async () => {
  assert.deepEqual(await resolveScope({ mode: 'tabs', tabIds: [2, 4, 9, 1, 3, 1] }), scope('tabs', null, [1, 3]));
});
