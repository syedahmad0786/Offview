import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeConsent, cleanConsent, mediaConsent } from '../extension/agent/consent.js';

// The stored record goes through mergeConsent on every Settings change, exactly as setConsent does.
const apply = (...patches) => patches.reduce((stored, p) => mergeConsent(stored, p), null);

test('media switches are off while Agent control is off and on by default once it is on', () => {
  assert.deepEqual(mediaConsent(null), { allowFrames: false, allowEdit: false });
  assert.deepEqual(mediaConsent(undefined), { allowFrames: false, allowEdit: false });
  assert.deepEqual(mediaConsent({}), { allowFrames: false, allowEdit: false });
  assert.deepEqual(mediaConsent(apply({ enabled: false })), { allowFrames: false, allowEdit: false });
  assert.deepEqual(mediaConsent(apply({ enabled: true })), { allowFrames: true, allowEdit: true });
  assert.deepEqual(mediaConsent({ enabled: 'true' }), { allowFrames: false, allowEdit: false }, 'only a real true enables');
  assert.deepEqual(mediaConsent(apply({ enabled: true }, { enabled: false })), { allowFrames: false, allowEdit: false });
  assert.deepEqual(mediaConsent(apply({ allowFrames: true, allowEdit: true })), { allowFrames: false, allowEdit: false }, 'a yes while disabled does not enable anything');
});

test('a person\'s "off" for frames or edits survives Agent control going off and on', () => {
  let s = apply({ enabled: true }, { allowFrames: false });
  assert.deepEqual(mediaConsent(s), { allowFrames: false, allowEdit: true });
  s = mergeConsent(s, { enabled: false });
  assert.deepEqual(mediaConsent(s), { allowFrames: false, allowEdit: false });
  s = mergeConsent(s, { enabled: true });
  assert.deepEqual(mediaConsent(s), { allowFrames: false, allowEdit: true }, 'frames stay off');

  s = mergeConsent(s, { allowEdit: false });
  s = mergeConsent(mergeConsent(s, { enabled: false }), { enabled: true });
  assert.deepEqual(mediaConsent(s), { allowFrames: false, allowEdit: false });
  s = mergeConsent(s, { allowFrames: true, allowEdit: true });
  assert.deepEqual(mediaConsent(s), { allowFrames: true, allowEdit: true });

  const offWhileDisabled = apply({ enabled: false }, { allowEdit: false }, { enabled: true });
  assert.deepEqual(mediaConsent(offWhileDisabled), { allowFrames: true, allowEdit: false }, 'a choice made while disabled is kept');
  const unrelated = apply({ enabled: true, allowFrames: false }, { autoStopMinutes: 30 }, { allowRaw: true });
  assert.equal(mediaConsent(unrelated).allowFrames, false, 'unrelated patches keep the choice');
  assert.equal(mediaConsent(mergeConsent(unrelated, { allowFrames: 'no' })).allowFrames, false, 'a non-boolean patch keeps the stored choice');
});

test('the stored record keeps the choices as framesChoice and editChoice, only once chosen', () => {
  assert.deepEqual(Object.keys(apply({ enabled: true })).filter((k) => /Choice$/.test(k)), []);
  const s = apply({ enabled: true, allowFrames: false, allowEdit: true });
  assert.equal(s.framesChoice, false);
  assert.equal(s.editChoice, true);
  assert.ok(!('allowFrames' in s) && !('allowEdit' in s));
});

test('cleanConsent (the view every reader gets) has no allowFrames or allowEdit keys', () => {
  for (const stored of [null, apply({ enabled: true }), apply({ enabled: true, allowFrames: false, allowEdit: false }), { enabled: true, framesChoice: true, editChoice: true, allowFrames: true, allowEdit: true }]) {
    const view = cleanConsent(stored);
    assert.deepEqual(Object.keys(view), ['enabled', 'allowRaw', 'allowLoosen', 'allowExport', 'autoExportVideo', 'autoExportSop', 'autoStopMinutes']);
    assert.ok(!('allowFrames' in view) && !('allowEdit' in view) && !('framesChoice' in view) && !('editChoice' in view));
  }
});

test('existing fields behave as before when the media keys are patched alongside them', () => {
  const base = apply({ enabled: true, allowExport: false, autoExportVideo: true, autoExportSop: true, autoStopMinutes: 15 });
  const before = cleanConsent(base);
  assert.deepEqual(before, { enabled: true, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: true, autoExportSop: true, autoStopMinutes: 15 });
  for (const patch of [{ allowFrames: false }, { allowEdit: false }, { allowFrames: true, allowEdit: true }, { allowFrames: false, allowEdit: false }]) {
    assert.deepEqual(cleanConsent(mergeConsent(base, patch)), before, JSON.stringify(patch));
  }

  const mixed = mergeConsent(base, { allowFrames: false, allowExport: true, autoExportVideo: false, autoStopMinutes: 240 });
  assert.deepEqual(cleanConsent(mixed), { enabled: true, allowRaw: false, allowLoosen: false, allowExport: true, autoExportVideo: false, autoExportSop: true, autoStopMinutes: 240 });
  assert.deepEqual(mediaConsent(mixed), { allowFrames: false, allowEdit: true });

  const bad = mergeConsent(base, { allowEdit: false, autoStopMinutes: 241 });
  assert.equal(cleanConsent(bad).autoStopMinutes, 15, 'an out-of-range value keeps the stored minutes');

  const off = mergeConsent(mixed, { enabled: false, allowFrames: true });
  assert.deepEqual(cleanConsent(off), { enabled: false, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });
  assert.deepEqual(mediaConsent(off), { allowFrames: false, allowEdit: false });
  const back = mergeConsent(off, { enabled: true });
  assert.deepEqual(cleanConsent(back), { enabled: true, allowRaw: false, allowLoosen: false, allowExport: true, autoExportVideo: false, autoExportSop: true, autoStopMinutes: 240 }, 'exports, autopilot and minutes survive the toggle');
  assert.deepEqual(mediaConsent(back), { allowFrames: true, allowEdit: true }, 'the yes given while disabled is kept');

  const raw = apply({ enabled: true, allowRaw: true, allowLoosen: true, allowFrames: false });
  assert.equal(cleanConsent(raw).allowRaw, true);
  const toggled = mergeConsent(mergeConsent(raw, { enabled: false }), { enabled: true });
  assert.equal(cleanConsent(toggled).allowRaw, false, 'raw is still dropped when Agent control goes off');
  assert.equal(cleanConsent(toggled).allowLoosen, false);
  assert.equal(mediaConsent(toggled).allowFrames, false, 'while the media choice is kept');
});

test('Settings: "Agents can export" off ends render jobs only; Agent control off stops all media work', async (t) => {
  // the worker glue keeps the switches in IndexedDB (one key-value store) and its bridge state in session storage
  const kv = new Map(), store = {};
  const request = (run) => { const r = {}; queueMicrotask(() => { r.result = run(); r.onsuccess?.(); }); return r; };
  const before = { chrome: globalThis.chrome, indexedDB: globalThis.indexedDB };
  t.after(() => { for (const k of ['chrome', 'indexedDB']) { if (before[k] === undefined) delete globalThis[k]; else globalThis[k] = before[k]; } });
  globalThis.indexedDB = { open: () => request(() => ({ transaction() {
    const tx = { objectStore: () => ({ get: (k) => request(() => kv.get(k)), put: (v, k) => request(() => { kv.set(k, structuredClone(v)); queueMicrotask(() => tx.oncomplete?.()); }) }) };
    return tx;
  } })) };
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p, connectNative() { throw new Error('no host'); } },
    alarms: { onAlarm: { addListener() {} }, create() {}, clear: async () => {} },
    storage: { session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) }, local: { remove: async () => {} } },
  };
  const { installAgent } = await import('../extension/agent/sw-agent.js');
  const { fakeDeps } = await import('./agent-fakes.mjs');
  const calls = [];
  const { deps } = fakeDeps();
  const agent = installAgent(Object.assign(deps, { media: { revoke: () => calls.push('all'), revokeRenders: () => calls.push('renders') } }));
  const settings = { id: 'ext', url: 'chrome-extension://ext/settings.html' };
  await agent.onConsent({ set: { enabled: true } }, settings);
  await agent.onConsent({ set: { allowFrames: false, allowEdit: false, autoStopMinutes: 5 } }, settings);
  assert.deepEqual(calls, [], 'other switches end nothing');
  await agent.onConsent({ set: { allowExport: false } }, settings);
  assert.deepEqual(calls, ['renders']);
  await agent.onConsent({ set: { allowExport: true } }, settings);
  assert.deepEqual(calls, ['renders']);
  await agent.onConsent({ set: { enabled: false } }, settings);
  assert.deepEqual(calls, ['renders', 'all']);
});

test('one native host: switches sent one after another start the bridge once, not once per switch', async (t) => {
  const kv = new Map(), store = {};
  const request = (run) => { const r = {}; queueMicrotask(() => { r.result = run(); r.onsuccess?.(); }); return r; };
  const before = { chrome: globalThis.chrome, indexedDB: globalThis.indexedDB };
  t.after(() => { for (const k of ['chrome', 'indexedDB']) { if (before[k] === undefined) delete globalThis[k]; else globalThis[k] = before[k]; } });
  globalThis.indexedDB = { open: () => request(() => ({ transaction() {
    const tx = { objectStore: () => ({ get: (k) => request(() => kv.get(k)), put: (v, k) => request(() => { kv.set(k, structuredClone(v)); queueMicrotask(() => tx.oncomplete?.()); }) }) };
    return tx;
  } })) };
  const hosts = [];
  const event = () => ({ addListener() {} });
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p, connectNative() { const p = { onMessage: event(), onDisconnect: event(), postMessage() {}, disconnect() {} }; hosts.push(p); return p; } },
    alarms: { onAlarm: { addListener() {} }, create() {}, clear: async () => {} },
    storage: { session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) }, local: { remove: async () => {} } },
  };
  const { installAgent } = await import('../extension/agent/sw-agent.js?one-host');
  const { fakeDeps } = await import('./agent-fakes.mjs');
  const { deps } = fakeDeps();
  const agent = installAgent(Object.assign(deps, { media: { revoke() {}, revokeRenders() {} } }));
  const settings = { id: 'ext', url: 'chrome-extension://ext/settings.html' };
  await Promise.all([agent.init(), agent.onConsent({ set: { enabled: true } }, settings), agent.onConsent({ set: { allowFrames: true } }, settings), agent.onConsent({ set: { allowEdit: true } }, settings)]);
  for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(hosts.length, 1, 'one host started, not ' + hosts.length);
});
