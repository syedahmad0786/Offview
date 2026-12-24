import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extension/agent/router.js';
import { recordingResult } from '../extension/agent/recording-alert.js';
import { stopDeadline } from '../extension/core/active-sessions.js';
import { isBlank } from '../extension/core/inject.js';
import { ownerExports } from '../extension/agent/owner-render.js';
import { fakeDeps } from './agent-fakes.mjs';

function browser() {
  const area = () => {
    const data = {};
    return { data, get: async key => key in data ? { [key]: data[key] } : {}, set: async patch => { Object.assign(data, patch); } };
  };
  const storage = { local: area(), session: area() };
  globalThis.chrome = { storage };
  const rows = new Map();
  globalThis.indexedDB = { open() {
    const request = { result: { createObjectStore() {}, transaction: () => {
      const tx = { objectStore: () => ({
        get(key) { const r = { result: rows.get(key) }; setImmediate(() => r.onsuccess()); return r; },
        put(value, key) { rows.set(key, structuredClone(value)); setImmediate(() => tx.oncomplete()); },
        delete(key) { rows.delete(key); setImmediate(() => tx.oncomplete()); },
      }) };
      return tx;
    } } };
    setImmediate(() => request.onsuccess());
    return request;
  } };
  return { storage, rows, restart: () => { storage.session = area(); } };
}
const consent = () => import('../extension/agent/consent.js');

test('the yes at install covers recording, both chat logs and local exports, for one browser session, and nothing else', async () => {
  const { storage, restart, rows } = browser();
  const c = await consent();
  await c.takeProfile({ permitted: true, used: async () => false });
  assert.equal(await c.agentBrowser(), true);
  const view = await c.getConsent();
  assert.deepEqual([view.enabled, view.allowExport, view.allowRaw, view.allowLoosen, view.autoExportVideo], [true, true, false, false, false]);
  assert.deepEqual(await c.getMediaConsent(), { allowFrames: true, allowEdit: true });
  assert.deepEqual([await c.codingConsent('claude'), await c.codingConsent('codex')], [true, true]);
  assert.deepEqual([await c.windowConsent(), await c.asideConsent()], [false, null]);
  assert.equal(rows.size, 0, 'accepting it writes no switch');

  await c.setConsent({ autoStopMinutes: 5 });
  assert.equal((await c.getConsent()).enabled, true, 'another setting does not turn it off');
  await c.setConsent({ enabled: false });
  assert.equal((await c.getConsent()).enabled, false, 'a person’s off in that browser is obeyed');
  await c.setConsent({ enabled: true, allowRaw: true });

  restart();
  assert.equal((await c.getConsent()).enabled, false, 'the next launch without the yes allows nothing, whatever was stored');
  assert.equal((await c.getConsent()).allowRaw, false);
  assert.equal(await c.codingConsent('claude'), false);
  await c.takeProfile({ permitted: false, used: async () => true });
  assert.equal((await c.getConsent()).enabled, false);
  await c.takeProfile({ permitted: true, used: async () => true });
  assert.equal((await c.getConsent()).enabled, true, 'a profile Offview marked earlier is still its own');
  assert.equal(storage.local.data.offviewManagedProfile, true);
});

test('the permission is refused in a profile Offview did not make, and a person’s switches stay as they were', async () => {
  const c = await consent();
  for (const prepare of [() => ({ used: async () => true }), async () => { await c.setConsent({ enabled: false }); return { used: async () => false }; },
    async () => { await c.setConsent({ enabled: true, allowExport: false }); return { used: async () => false }; }]) {
    const { storage } = browser();
    const { used } = await prepare();
    const before = await c.getConsent();
    await assert.rejects(c.takeProfile({ permitted: true, used }), /not made by Offview/);
    assert.deepEqual([storage.local.data, storage.session.data], [{}, {}]);
    assert.deepEqual(await c.getConsent(), before);
    assert.equal(await c.agentBrowser(), false);
  }
});

function exporter(permitted) {
  const rows = { s1: 'mine', s2: 'other' };
  const session = id => ({ id, startedBy: { callerKey: rows[id] }, endedAt: 1000, sourceRevision: 'r' });
  let prompts = 0;
  const done = [];
  const api = ownerExports({ settings: async () => ({ enabled: true, allowExport: true }), agentBrowser: async () => permitted,
    owns: async (s, key) => !!key && s?.startedBy.callerKey === key, media: { stops: () => 0 },
    getSession: async id => rows[id] ? session(id) : null, render: async s => { done.push(s.id); },
    browser: { runtime: { id: 'x', getURL: p => p }, tabs: { create: async () => { prompts++; return { id: 1 }; } } } });
  return { done, prompts: () => prompts, api, send: (args, client) => api.handle({ cmd: 'owner.render', args, client }) };
}

test('a browser Offview opened exports the caller’s own recordings without a prompt; an id or a wrong key is not enough', async () => {
  const { send, prompts, done } = exporter(true);
  for (const args of [{ ids: ['s1'] }, { ids: ['s1'], sessionKey: 'wrong' }, { ids: ['s1', 's2'], sessionKey: 'mine' }, { ids: ['s9'], sessionKey: 'mine' }]) {
    assert.equal((await send(args)).error.code, 'not_found');
  }
  const { batch } = (await send({ ids: ['s1'], sessionKey: 'mine' })).result;
  assert.ok(batch);
  await new Promise(setImmediate);
  assert.deepEqual([prompts(), done], [0, ['s1']]);
});

test('the same export in a person’s browser still asks, refuses a key and refuses other callers', async () => {
  const { send, prompts, done, api } = exporter(false);
  assert.equal((await send({ ids: ['s1'] })).error.code, 'forbidden');
  assert.equal((await send({ ids: ['s1'], sessionKey: 'mine' }, 'cli')).error.code, 'bad_request');
  const answer = send({ ids: ['s1'] }, 'cli');
  await new Promise(setImmediate);
  assert.equal(prompts(), 1);
  api.cancel();
  assert.equal((await answer).error.code, 'forbidden');
  assert.deepEqual(done, []);
});

test('a recording in a browser Offview opened has no clock of its own; a person’s browser keeps the two minutes', () => {
  const state = { startedAt: 1000, hadTab: false };
  assert.deepEqual(stopDeadline(state), { at: 121000, reason: 'no_tabs' });
  assert.equal(stopDeadline({ ...state, keeper: true }), null);
});

test('status and Stop list the tabs an agent added by number, with the site the person’s privacy rules allow', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  const run = async (cmd, args = {}) => (await router.handle({ cmd, args: { sessionKey: 'owner', ...args } }, { via: 'native' })).result;
  const { sessionId } = await run('start');
  db.tabs.set(sessionId, [{ tabId: 1, url: 'https://example.org/a?q=words', title: 'A private title', status: 'live', byNumber: true }, { tabId: 2, url: 'https://own.example/', status: 'live' }, { tabId: 3, url: '', status: 'excluded', byNumber: true }]);
  const listed = [{ tabId: 1, site: 'example.org' }, { tabId: 3 }];
  assert.deepEqual((await run('status')).last.addedByNumber, listed);
  const stopped = await run('stop');
  assert.deepEqual(stopped.recordingSummary.addedByNumber, listed);
  assert.doesNotMatch(JSON.stringify(stopped), /private title|words/);
});

test('Stop while a helper works says the recording goes on, and status says until when', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  const run = (cmd, args = {}) => router.handle({ cmd, args: { sessionKey: 'owner', ...args } }, { via: 'page', callerTab: { id: 5 } });
  const { sessionId } = (await run('start')).result;
  const waitingForHelpers = { helpers: 2, until: Date.now() + 600000 };
  deps.stop = async () => ({ recording: true, sessionId, waitingForHelpers });
  const { result } = await run('stop');
  assert.deepEqual([result.recording, result.saved, result.waitingForHelpers], [true, false, waitingForHelpers]);
  assert.match(result.hint, /do not repeat it/);
  assert.match(recordingResult('stop', {}, result).recordingAlert, /^Not saved yet: 2 helpers are still working, so the recording goes on\. It saves itself/);
  const status = deps.status;
  assert.match(recordingResult('stop', {}, { ...result, waitingForHelpers: { helpers: 0, unsure: true, until: Date.now() } }).recordingAlert, /^Not saved yet: Offview could not tell yet whether a helper is still working, so the recording goes on\./);

  deps.status = async o => ({ ...await status(o), waitingForHelpers });
  assert.deepEqual((await run('status')).result.waitingForHelpers, waitingForHelpers);
  assert.equal(db.sessions.get(sessionId).endedAt ?? null, null);
});

test('every missed tab is named with its site and reason, and an empty tab is not a missed one', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  const run = async (cmd, args = {}) => {
    const { result } = await router.handle({ cmd, args: { sessionKey: 'owner', ...args } }, { via: 'native' });
    return recordingResult(cmd, args, result);
  };
  const { sessionId } = await run('start');
  db.sessions.get(sessionId).indexedReplay = true;
  const saved = [{ tabId: 1, url: 'https://example.org/a', status: 'live' }, { tabId: 2, url: '', blank: true, status: 'unsupported' }];
  db.tabs.set(sessionId, saved);
  deps.getReplayPages = async () => [{ tabId: 1, firstFull: 5100 }];
  assert.equal((await run('status')).recordingAlert, undefined, 'an empty tab leaves a clean run clean');
  db.tabs.set(sessionId, [...saved,
    { tabId: 3, url: 'https://shop.example/', status: 'live', isolated: true },
    { tabId: 4, url: '', status: 'excluded' },
    { tabId: 5, url: '', blank: false, status: 'closed', closedFrom: 'unsupported', closedAt: 6000 },
    { tabId: 7, url: '', site: 'https://left.example/', blank: false, status: 'unsupported' },
    { tabId: 6, url: 'https://late.example/', status: 'uncaptured', uncapturedReason: 'stopped_early' }]);
  const stopped = await run('stop');
  assert.deepEqual(stopped.recordingSummary.missedTabs, [
    { tabId: 3, site: 'shop.example', reason: 'isolated_context' }, { tabId: 4, reason: 'excluded' },
    { tabId: 5, reason: 'unsupported' }, { tabId: 7, site: 'left.example', reason: 'no_snapshot' }, { tabId: 6, site: 'late.example', reason: 'stopped_early' }]);
  assert.match(stopped.recordingAlert, /1 of 6 observed tabs\..*tab 3 on shop\.example \(in an isolated browser context.*tab 4 \(excluded site\).*tab 5 .*tab 6 on late\.example/);
  assert.deepEqual([isBlank('about:blank'), isBlank('chrome://newtab/'), isBlank('chrome://settings/'), isBlank('')], [true, true, false, false]);
});

test('an agent browser follows the strictest of the person’s choices, keeps what was tightened there and drops what the person took back', async () => {
  const { choicesOf, cleanChoices, followChoices, strictest } = await import('../extension/core/privacy-choices.js');
  const P = globalThis.ABX.privacy, defaults = choicesOf(P.withDefaults());
  const chrome1 = choicesOf(P.withDefaults({ exclusions: ['bank.com'], blur: { enabled: false } }));
  const aside = choicesOf(P.withDefaults({ exclusions: ['mail.com'], presets: ['banking'], strictPrivacy: true, saveImages: false, blur: { enabled: true, chosen: true } }));
  const person = strictest([chrome1, null, aside]);
  assert.deepEqual([person.exclusions, person.presets, person.strictPrivacy, person.saveImages, person['blur.enabled']], [['bank.com', 'mail.com'], ['banking'], true, false, true]);
  assert.equal(strictest([null]), null);
  assert.deepEqual(cleanChoices({ exclusions: ['a', 5], presets: 'x', strictPrivacy: 'no', other: 1 }), { exclusions: ['a'] });

  let settings = followChoices(P.withDefaults(), defaults, person);
  assert.deepEqual(choicesOf(settings), person);
  settings = { ...settings, exclusions: [...settings.exclusions, 'here.com'], recordIframes: false };
  settings = followChoices(settings, person, chrome1);
  assert.deepEqual(settings.exclusions, ['here.com', 'bank.com']);
  assert.deepEqual([settings.strictPrivacy, settings.recordIframes, settings.blur.enabled], [false, false, false]);
});

test('unreadable privacy choices stop a start instead of being ignored', async t => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { choicesDir, readChoices, saveChoices } = await import('../agent/privacy-choices.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'choices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readChoices(dir), null);
  assert.equal(saveChoices(dir, '../../x', { exclusions: [] }), false);
  assert.equal(saveChoices(dir, crypto.randomUUID(), { exclusions: ['bank.com'] }), true);
  assert.deepEqual(readChoices(dir).exclusions, ['bank.com']);
  fs.writeFileSync(path.join(choicesDir(dir), crypto.randomUUID() + '.json'), '{');
  assert.throws(() => readChoices(dir), /cannot read your privacy choices/);
});

test('uninstall on Windows removes only the settings checksums Chrome kept under Offview’s own profile name', async () => {
  const { PROFILE_NAME, removeProfileEntries } = await import('../agent/install-registry.mjs');
  assert.equal(PROFILE_NAME, 'Offview');
  const root = 'HKCU\\Software\\Google\\Chrome\\PreferenceMACs\\';
  const keys = new Set([root + 'Default', root + 'Profile 1', root + 'Offview']);
  removeProfileEntries(([verb, key]) => {
    if (!keys.has(key)) throw new Error('missing');
    if (verb === 'delete') keys.delete(key);
  });
  assert.deepEqual([...keys], [root + 'Default', root + 'Profile 1']);
});

// The worker with Agent control on; answer(port message handler) plays the native host of each connection.
async function bridgeWorker(answer, more = {}) {
  const { storage } = browser();
  await (await consent()).setConsent({ enabled: true });
  storage.local.remove = async () => {};
  const event = { addListener() {} }, ports = [];
  Object.assign(globalThis.chrome, {
    alarms: { onAlarm: event, create() {}, clear: async () => {} },
    runtime: { id: 'x', getURL: p => p, onMessage: event, onConnect: event, connectNative() {
      const port = { onDisconnect: event, postMessage() {}, disconnect() { port.closed = true; }, onMessage: { addListener(fn) { answer(fn, ports.length); } } };
      ports.push(port);
      return port;
    } },
  });
  const { installAgent } = await import('../extension/agent/sw-agent.js');
  const states = [], save = storage.session.set;
  storage.session.set = async patch => { if (patch.abxAgentBridge?.state) states.push(patch.abxAgentBridge.state); return save(patch); };
  return { storage, states, ports, worker: installAgent({ ...fakeDeps().deps, ...more }), state: () => storage.session.data.abxAgentBridge };
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a slow save of "connecting" never hides that the bridge is connected', async () => {
  const { storage, states, worker, state } = await bridgeWorker(fn => setTimeout(() => fn({ type: 'hello', version: '1' }), 5));
  const save = storage.session.set;
  storage.session.set = async patch => {
    if (patch.abxAgentBridge?.state === 'connecting') await pause(60);
    return save(patch);
  };
  await worker.init();
  await pause(150);
  assert.equal(state().state, 'connected', states.join(', '));
});

test('a command noted while the bridge connects does not put "connecting" back', async () => {
  const { storage, states, worker, state } = await bridgeWorker(fn => setTimeout(() => fn({ type: 'hello', version: '1' }), 20));
  await worker.init();
  const read = storage.session.get;
  storage.session.get = async key => {
    const value = await read(key);
    if (value.abxAgentBridge?.state === 'connecting') await pause(60);
    return value;
  };
  await worker.onMessage({ via: 'message', req: { v: 1, id: 1, cmd: 'help', args: {} } }, { id: 'x', url: 'popup.html' });
  await pause(200);
  assert.equal(state().last.cmd, 'help');
  assert.equal(state().state, 'connected', states.join(', '));
});

test('a bridge that starts and never answers is named, closed and started again until it answers', async () => {
  const { worker, state, ports } = await bridgeWorker((fn, n) => { if (n > 1) setTimeout(() => fn({ type: 'hello', version: '1' }), 5); }, { helloMs: 40 });
  await worker.init();
  assert.equal(state().state, 'connecting');
  await pause(120);
  assert.deepEqual([state().state, ports.length, ports[0].closed], ['error', 1, true]);
  assert.match(state().error, /did not answer/);
  await pause(2200);
  assert.deepEqual([state().state, ports.length], ['connected', 2]);
});
