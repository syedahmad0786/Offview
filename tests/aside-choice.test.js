import assert from 'node:assert/strict';
import test from 'node:test';
import { asideChoices } from '../extension/agent/aside-choice.js';

function fixture(t, windowVideo = false) {
  const store = {};
  const starts = [];
  const url = page => 'chrome-extension://test/' + page;
  const owner = { id: 'test', url: url('popup.html') };
  const tab = { id: 4, windowId: 7 };
  let current = true;
  globalThis.chrome = {
    runtime: { id: 'test', getURL: url, getContexts: async q =>
      q.contextTypes[0] === 'POPUP' || current && q.documentIds[0] === 'doc' && q.windowIds[0] === 7 ? [{}] : [] },
    storage: { session: { get: async () => store, set: async value => Object.assign(store, value) } },
    windows: { get: async () => ({ type: 'normal' }) },
  };
  const choices = asideChoices({
    settings: async () => ({ enabled: true }), status: async () => ({ recording: false }), windowVideo: async () => windowVideo,
    start: async (req, caller) => {
      starts.push({ req, caller });
      return { ok: true, result: { sessionId: 'test-session' } };
    },
  });
  t.after(() => { choices.cancel(); delete globalThis.chrome; });
  function request(args = {}) {
    const first = Promise.withResolvers();
    const messages = [];
    const port = {
      name: 'aside-choice', sender: { id: 'test', url: url('agent.html'), tab, documentId: 'doc', frameId: 0 },
      onMessage: { addListener(fn) { port.receive = fn; } }, onDisconnect: { addListener(fn) { port.close = fn; } },
      postMessage(m) { first.resolve(m); messages.push(m); },
    };
    choices.connect(port);
    port.receive({ cmd: 'choose-task', agent: 'aside', args: { sessionKey: 'owner', screen: 'off', ...args } });
    return { messages, close: port.close, first: first.promise };
  }
  const list = async () => (await choices.popup({ action: 'list', windowId: 7 }, owner)).result.choices;
  const decide = (token, sender = owner, windowId = 7) => choices.popup({ action: 'record', token, windowId }, sender);
  return { request, list, decide, starts, tab, owner, choices, move: () => { current = false; } };
}

test('only the popup can consume the matching request, once, without an implicit page or video grant', async t => {
  const { request, list, decide, starts, tab, owner } = fixture(t);
  const { first } = request({ workspace: 'true' });
  assert.equal((await first).result.waiting, true);
  const [{ number, token }] = await list();
  assert.equal((await decide(number)).ok, false);
  assert.equal((await decide(token, { ...owner, tab })).ok, false);
  assert.equal((await decide(token, owner, 8)).ok, false);
  assert.equal(starts.length, 0);
  const replies = await Promise.all([decide(token), decide(token)]);
  assert.equal(replies.filter(r => r.ok).length, 1);
  assert.equal((await decide(token)).ok, false);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].caller, tab);
  assert.deepEqual(starts[0].req.args, { sessionKey: 'owner', name: 'Aside task 1', screen: 'off', workspace: true });
});

test('stale, moved, disconnected and revoked choices cannot start', async t => {
  const { request, list, decide, starts, choices, move } = fixture(t);
  for (const action of ['close', 'revoke', 'move']) {
    const p = request();
    await p.first;
    const [{ token }] = await list();
    if (action === 'move') move();
    else if (action === 'revoke') choices.cancel();
    else p.close();
    assert.equal((await decide(token)).ok, false);
    assert.deepEqual(await list(), []);
  }
  assert.equal(starts.length, 0);
});

test('only a current matching popup can consume the pending lane, without starting another task', async t => {
  const { choices, starts, owner, list } = fixture(t, true);
  let documentId = 'popup-A', received;
  chrome.runtime.getContexts = async () => [{ documentId }];
  const offer = await choices.offerWindow(7, () => true, async binding => { received = binding; binding.finish(true); return true; });
  const [item] = await list();
  assert.equal(item.number, offer.number);
  assert.equal(item.windowOnly, true);
  assert.equal(received, undefined);
  const msg = { action: 'record', token: item.token, windowId: 7, proof: 'a'.repeat(32) };
  assert.equal((await choices.popup({ ...msg, windowId: 8 }, owner)).ok, false);
  assert.equal((await choices.popup(msg, { ...owner, tab: {} })).ok, false);
  assert.equal((await choices.popup(msg, { ...owner, documentId: 'old' })).ok, false);
  assert.equal((await choices.popup(msg, owner)).result.verified, true);
  assert.equal(received.proof, msg.proof);
  assert.equal(await received.valid(), true);
  documentId = 'popup-B';
  assert.equal(await received.valid(), false);
  assert.equal((await choices.popup(msg, owner)).ok, false);
  assert.deepEqual(await list(), []);
  assert.deepEqual(starts, []);
});

test('a waiting controller expires without a start or fallback', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const { request, list, decide, starts } = fixture(t);
  const p = request();
  const { result } = await p.first;
  const [{ token }] = await list();
  assert.equal(result.expiresAt - Date.now(), 120000);
  t.mock.timers.tick(120000);
  assert.equal((await decide(token)).ok, false);
  assert.equal(p.messages.at(-1).ok, false);
  assert.equal(starts.length, 0);
});

test('the selection route never accepts a broader scope, raw capture or a caller-supplied number', async t => {
  const { request, list } = fixture(t);
  for (const args of [{ scope: 'all' }, { tabIds: [2] }, { screen: 'app' }, { screen: 'monitor' }, { windowId: 7 }, { number: 1 }, { sessionKey: '' }]) {
    assert.equal((await request(args).first).ok, false);
  }
  assert.deepEqual(await list(), []);
});

test('a window request reaches Start unchanged for the requesting page, and the toolbar names video only with the setting on', async t => {
  for (const enabled of [false, true]) {
    const { request, list, decide, starts, tab } = fixture(t, enabled);
    await request({ screen: 'window', workspace: 'true' }).first;
    const [choice] = await list();
    assert.equal(choice.video, enabled || undefined);
    assert.equal((await decide(choice.token)).ok, true);
    assert.deepEqual(starts[0].caller, tab);
    assert.deepEqual(starts[0].req.args, { sessionKey: 'owner', name: 'Aside task 1', screen: 'window', workspace: true });
  }
});
