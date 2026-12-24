import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STREAM_CHANNEL } from '../extension/screen/tab-stream-channel.js';
import { installPictures } from '../extension/screen/tab-pictures.js';
import { pickLive } from '../extension/screen/live-tabs.js';

Object.defineProperty(navigator, 'hardwareConcurrency', { value: 8, configurable: true });
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
// Waits for what happened, not for a time: how long it takes depends on the computer.
const until = async (fn) => { for (let i = 0; i < 3000 && !fn(); i++) await settle(10); assert.ok(fn(), String(fn)); };
// Everything that follows from one answer has run: it needs no clock, only its turn.
const handled = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
// Chrome never runs a timer before its time by the clock a page reads; Node does, by up to a millisecond. What tells a
// question without an answer by that clock would miss it here, so in this test Node's timers wait out the rest.
function timersAsInChrome(t) {
  const early = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms = 0, ...args) => { const began = performance.now(); return early(() => { while (performance.now() - began < ms); fn(...args); }, ms); };
  t.after(() => { globalThis.setTimeout = early; });
}

// The browser and the encoder page, as far as the worker sees them. get() and attach() can be held.
// answer: what the guard in the page says of a picture.
function world({ tabIds = [1], permission = true } = {}) {
  const did = [], saved = [], events = {}, held = {};
  const listen = (name) => ({ addListener: (fn) => { events[name] = fn; } });
  const state = { sessionId: 's1', pictures: true, scope: { tabIds, descendants: [], removed: [] } };
  const guard = { clearAt: null, answer: () => ({ at: Date.now(), reason: null, clearAt: guard.clearAt, pageId: 'P', documentId: 'D', tabId: 101, sessionId: 's1', readyAt: 1 }) };
  const holds = (name) => until(() => typeof held[name] === 'function'); // it has come to the held call
  const hold = (name) => held[name] && new Promise((resolve) => { held[name] = resolve; });
  globalThis.chrome = {
    tabs: { get: async (id) => { await hold('get'); return { id, url: 'https://example.com/' + id }; } },
    scripting: { executeScript: async ({ files, args }) => { if (files) did.push('inject'); else if (args) return [{ frameId: 0, documentId: 'D', result: guard.answer() }]; } },
    webNavigation: { onCommitted: listen('committed'), getAllFrames: async () => [{ frameId: 0, documentId: 'D', documentLifecycle: 'active' }] },
    ...(permission && { debugger: {
      attach: async ({ tabId }) => { did.push('attach ' + tabId); await hold('attach'); }, detach: async ({ tabId }) => { did.push('detach ' + tabId); },
      sendCommand: async () => ({}),
      onEvent: listen('event'), onDetach: listen('detach'),
    } }),
  };
  const page = new BroadcastChannel(STREAM_CHANNEL);
  page.onmessage = async ({ data: { from, n, method, values } }) => { if (from) { await hold('answer ' + method); saved.push([method, ...values]); page.postMessage({ to: from, n, value: true }); } };
  const yes = { is: true }, lost = [], told = [], ended = [], active = [state], encoder = { open: async () => true };
  const pictures = installPictures({ pauseMs: 1500, awayMs: 1000, away: async (id, said) => { aways.push(said); }, allowed: async () => { await hold('allowed'); return yes.is; }, active: () => active, aliasOf: (id, tabId) => tabId + 100, tell: async (id, reason) => { told.push(reason); }, lost: async (id, reason) => { lost.push(reason); }, openEncoder: async () => { await hold('encoder'); return encoder.open(); }, endVideo: async (id, at, reason) => { ended.push([id, reason]); }, log() {} });
  const aways = [];
  const attached = (n = 1) => until(() => did.filter((d) => d.startsWith('attach')).length >= n);
  return { holds, attached, guard, did, saved, events, held, state, active, pictures, yes, lost, told, ended, aways, page, encoder, close: async () => { for (const s of active) await pictures.stop(s.sessionId); page.close(); } };
}

test('a tab that leaves the recording while the open tabs are read is never attached', async (t) => {
  const w = world();
  t.after(w.close);
  w.held.get = true;
  await w.pictures.start('s1');
  await w.holds('get');
  w.state.scope = { ...w.state.scope, removed: [1] };
  w.held.get();
  await handled();
  assert.deepEqual(w.did, []);
  await w.pictures.stop('s1');
});

test('a tab that leaves while Chrome attaches is let go at once', async (t) => {
  const w = world();
  t.after(w.close);
  w.held.attach = true;
  await w.pictures.start('s1');
  await w.holds('attach');
  assert.ok(w.did.includes('attach 1') && !w.did.includes('attach 2'));
  w.state.scope = { ...w.state.scope, removed: [1] };
  w.held.attach();
  await handled();
  assert.equal(w.did.at(-1), 'detach 1');
  await w.pictures.stop('s1');
});

test('a stop while the first tabs are read leaves nothing running', async (t) => {
  const w = world();
  t.after(w.close);
  let asked = 0;
  const { get } = chrome.tabs;
  chrome.tabs.get = (id) => { asked++; return get(id); };
  w.held.get = true;
  await w.pictures.start('s1');
  await w.holds('get');
  await w.pictures.last('s1');
  await w.pictures.stop('s1');
  w.held.get();
  w.held.get = false;
  await settle(1200);
  assert.equal(asked, 1);
  assert.ok(!w.did.some((d) => d.startsWith('attach')));
});

test('a no that comes while a yes is on its way wins', async (t) => {
  for (const late of [true, false]) {               // the yes had been read before the no was saved, or not
    const w = world();
    w.held.allowed = true;
    const started = w.pictures.start('s1');
    await w.holds('allowed');
    w.yes.is = late;
    w.pictures.off();
    w.held.allowed();
    await started;
    await handled();
    assert.deepEqual([w.did, w.saved, w.lost], [[], [], ['off']]);
    assert.equal(w.pictures.of(1), undefined);
    await w.close();
  }
});

test('a tab two recordings share is filmed for the first one, and for the other after it', async (t) => {
  const w = world();
  t.after(w.close);
  w.active.push({ ...w.state, sessionId: 's2' });
  await w.pictures.start('s2');
  await until(() => w.saved.some(([m, id]) => m === 'open' && id === 's2'));
  await settle(100);
  await handled();
  assert.deepEqual(w.did, [], 's1 is the first, although s2 films already');
  await w.pictures.start('s1');
  await until(() => w.pictures.of(1));
  assert.equal(w.pictures.of(1), 's1');
  await w.pictures.stop('s1');
  w.active.shift();
  await until(() => w.pictures.of(1));
  assert.equal(w.pictures.of(1), 's2');
  await w.pictures.stop('s2');
});

test('a stop while the encoder page opens asks it for nothing', async (t) => {
  const w = world();
  t.after(w.close);
  w.held.encoder = true;
  await w.pictures.start('s1');
  await w.holds('encoder');
  await w.pictures.stop('s1');
  w.held.encoder();
  await settle(100);
  assert.deepEqual(w.saved, []);
});

test('a stop while the encoder page answers closes what it opened', async (t) => {
  const w = world();
  t.after(w.close);
  w.held['answer open'] = true;
  await w.pictures.start('s1');
  await w.holds('answer open');
  const stopped = w.pictures.stop('s1');
  await handled();
  w.held['answer open']();
  await stopped;
  assert.deepEqual(w.saved.map(([m]) => m), ['open', 'close']);
});

test('a browser that stops answering holds Stop up for less than a second', async (t) => {
  const w = world();
  t.after(w.close);
  const { sendCommand } = chrome.debugger;
  chrome.debugger.sendCommand = (target, method) => /creencast/.test(method) ? new Promise(() => {}) : sendCommand(target, method);
  await w.pictures.start('s1');
  await w.attached();
  await settle(600);
  const at = Date.now();
  await w.pictures.last('s1');
  const pagesEnd = Date.now() - at;
  await w.pictures.stop('s1');
  assert.ok(pagesEnd < 900, 'the pages end after ' + pagesEnd);
  assert.ok(Date.now() - at < 1200, 'and all of it after ' + (Date.now() - at));
  assert.deepEqual(w.saved.at(-1).slice(0, 1), ['close']);
});

test('closing the browser\'s notice ends the video of every tab with a named gap, for good', async (t) => {
  const w = world({ tabIds: [1, 2] });
  t.after(w.close);
  await w.pictures.start('s1');
  await w.attached(2);
  w.events.detach({ tabId: 1 }, 'canceled_by_user');
  await until(() => w.saved.filter(([m]) => m === 'gap').length === 2);
  await settle(1200);
  assert.deepEqual(w.lost, ['cancelled']);
  assert.deepEqual(w.saved.filter(([m]) => m === 'gap').map(([, g, id]) => [g.tabId, g.reason, id]), [[101, 'cancelled', 's1'], [102, 'cancelled', 's1']]);
  assert.equal(w.did.filter((d) => d.startsWith('attach')).length, 2, 'and is not attached again');
  await w.pictures.stop('s1');
  assert.equal(w.saved.at(-1)[0], 'close');
});

test('a tab Chrome stops debugging by itself has a named gap, and is not asked for at once again', async (t) => {
  const w = world();
  t.after(w.close);
  await w.pictures.start('s1');
  await w.attached();
  w.events.detach({ tabId: 1 }, 'target_closed');
  await until(() => w.saved.some(([m]) => m === 'gap'));
  await settle(1300);
  assert.deepEqual(w.saved.filter(([m]) => m === 'gap').map(([, g]) => g.reason), ['refused']);
  assert.equal(w.did.filter((d) => d.startsWith('attach')).length, 1);
  assert.deepEqual(w.lost, []);
});

test('a page the browser never draws gets a named gap, and its video once it is drawn', async (t) => {
  const w = world();
  t.after(w.close);
  let drawing = false;
  const picture = () => w.events.event({ tabId: 1 }, 'Page.screencastFrame', { data: 'p' + Date.now(), sessionId: 1, metadata: { timestamp: Date.now() / 1000 } });
  chrome.debugger.sendCommand = async (target, method) => { if (method === 'Page.startScreencast' && drawing) setImmediate(picture); return {}; };
  await w.pictures.start('s1');
  await until(() => w.told.length && w.saved.some(([m]) => m === 'gap'));
  assert.deepEqual(w.told, ['hidden']);
  assert.deepEqual(w.saved.filter(([m]) => m === 'gap').map(([, g]) => g.reason), ['hidden']);
  drawing = true;
  w.guard.clearAt = Date.now();
  await until(() => w.told.length > 1 && w.saved.some(([m]) => m === 'picture'));
  assert.deepEqual(w.told, ['hidden', null]);
  assert.ok(w.saved.some(([m]) => m === 'picture'));
  await w.pictures.stop('s1');
});

test('how long a minimized window drew nothing is said while it lasts and added up at the end; not where pictures come', async (t) => {
  const w = world();
  t.after(w.close);
  let state = 'minimized', drawing = false;
  chrome.windows = { get: async () => ({ state }) };
  chrome.debugger.sendCommand = async ({ tabId }, method) => {
    if (method === 'Page.startScreencast' && drawing) w.events.event({ tabId }, 'Page.screencastFrame', { data: 'p' + Date.now(), sessionId: 1, metadata: { timestamp: Date.now() / 1000 } });
    return {};
  };
  await w.pictures.start('s1');
  await until(() => w.aways.length);
  assert.ok(w.aways[0].since > Date.now() - 6000 && w.aways[0].ms === 0);
  drawing = true;
  state = 'normal';
  w.guard.clearAt = 1;
  await until(() => w.aways.length > 1);
  assert.equal(w.aways[1].since, null);
  assert.ok(w.aways[1].ms >= 1000 && w.aways[1].ms < 8000);
  await until(() => w.saved.some(([m]) => m === 'picture'));
  state = 'minimized';
  await settle(3000);
  assert.equal(w.aways.length, 2, 'a minimized window that is drawn is not named');
  await w.pictures.stop('s1');
});

test('a browser that gets slow is left alone for a while, and for good the second time', async (t) => {
  const w = world();
  t.after(w.close);
  const { get } = chrome.tabs, picture = () => w.events.event({ tabId: 1 }, 'Page.screencastFrame', { data: 'p' + Date.now(), sessionId: 1, metadata: { timestamp: Date.now() / 1000 } });
  let slow = true;
  chrome.tabs.get = async (id) => { if (slow) await settle(500); return get(id); };   // the browser's own answer, not a page's
  const attached = () => w.did.filter((d) => d.startsWith('attach')).length;
  w.guard.clearAt = 1;
  await w.pictures.start('s1');
  const run = setInterval(picture, 100);
  t.after(() => clearInterval(run));
  await until(() => w.did.at(-1) === 'detach 1');
  assert.equal(attached(), 1);
  await until(() => w.saved.some(([m]) => m === 'gap'));
  assert.equal(w.saved.findLast(([m]) => m === 'gap')[1].reason, 'slow');
  assert.deepEqual(w.lost, [], 'the first time it comes back');
  await until(() => w.lost.length);
  assert.equal(attached(), 2);
  assert.deepEqual(w.lost, ['slow']);
  await settle(2500);
  assert.equal(attached(), 2, 'and then it stays away');
  await w.pictures.stop('s1');
});

// The tab that has live video: the others are asked for a single picture now and then, which takes a moment.
function liveTab(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const on = new Set(), { sendCommand } = chrome.debugger;
  chrome.debugger.sendCommand = async ({ tabId }, method) => {
    if (method === 'Page.startScreencast') on.add(tabId);
    if (method === 'Page.stopScreencast') on.delete(tabId);
    return sendCommand();
  };
  let idle = 0, ready = null;
  chrome.system = { cpu: { getInfo: async () => ({ processors: [{ usage: { idle: ++idle, total: idle } }] }) } };
  return async (ms) => {
    await (ready ||= settle(2200));                  // the clock below jumps: only a machine at rest makes nothing of it
    for (let left = ms; left > 0; left -= 5000) { t.mock.timers.tick(Math.min(left, 5000)); await settle(1100); } // the worker looks once a second
    const seen = new Map();
    for (let i = 0; i < 40; i++) { await settle(50); for (const id of on) seen.set(id, (seen.get(id) || 0) + 1); }
    return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
}

test('the live place follows work without input, after input elsewhere and not for a page that moves by itself', async (t) => {
  const w = world({ tabIds: [1, 2, 3] });
  t.after(w.close);
  const live = liveTab(t);
  const opened = (tabId, more) => w.events.committed({ tabId, frameId: 0, documentId: 'D', documentLifecycle: 'active', transitionType: 'link', ...more });
  await w.pictures.start('s1');
  await w.attached(1);
  w.pictures.acted(1);
  assert.equal(await live(20000), 1, 'a click');
  w.pictures.moved(2);
  assert.equal(await live(12500), 2, 'a script that scrolls');
  opened(3);
  assert.equal(await live(12500), 3, 'a page that opens');
  for (let i = 0; i < 5; i++) { w.pictures.moved(1); if (!i) w.pictures.acted(3); t.mock.timers.tick(1000); }
  w.pictures.acted(3);
  opened(1, { transitionQualifiers: ['client_redirect'] });
  opened(1, { transitionType: 'reload' });
  opened(1, { frameId: 7 });
  w.pictures.moved(1, Date.now() - 60000);
  assert.equal(await live(15000), 3, 'input came after it, and none of the others is work done now');
  w.pictures.acted(3);
  w.pictures.moved(2);
  assert.equal(await live(2500), 3, 'not at once after input in another tab');
  assert.equal(await live(12500), 2, 'but once that is over');
  await w.pictures.stop('s1');
});

test('a tab that joins the recording after a click elsewhere takes the live place only if it was opened after it', async (t) => {
  const w = world({ tabIds: [1] });
  t.after(w.close);
  const live = liveTab(t);
  const opened = (tabId) => w.events.committed({ tabId, frameId: 0, documentId: 'D', documentLifecycle: 'active', transitionType: 'link' });
  await w.pictures.start('s1');
  await w.attached(1);
  await settle(1100);
  opened(2);
  t.mock.timers.tick(500);
  w.pictures.acted(1);
  w.state.scope.tabIds.push(2);
  await w.attached(2);
  assert.equal(await live(25000), 1, 'opened before the click');
  opened(3);
  w.state.scope.tabIds.push(3);
  await w.attached(3);
  assert.equal(await live(12500), 3, 'opened after it');
  await w.pictures.stop('s1');
});

test('a build without the permission says so for every tab', async (t) => {
  const w = world({ permission: false });
  t.after(w.close);
  await w.pictures.start('s1');
  await until(() => w.saved.some(([m]) => m === 'gap'));
  assert.deepEqual(w.lost, ['permission']);
  assert.deepEqual(w.saved.filter(([m]) => m === 'gap').map(([, g]) => [g.tabId, g.reason]), [[101, 'permission']]);
  await w.pictures.stop('s1');
});

test('a page that stops answering ends the filming, and Stop does not wait for it', async (t) => {
  timersAsInChrome(t);
  const w = world();
  t.after(w.close);
  await w.pictures.start('s1');
  await w.attached();
  await until(() => w.saved.some(([m]) => m === 'gap'));       // a page that is not drawn yet
  const { onmessage } = w.page;
  w.page.onmessage = () => {};
  w.guard.clearAt = Date.now();
  const began = Date.now();
  for (const [n, says] of [[1, undefined], [2, 'encoder']]) {
    const before = w.did.filter((d) => d === 'detach 1').length;
    await w.attached(n);
    await until(() => { w.events.event?.({ tabId: 1 }, 'Page.screencastFrame', { sessionId: 1, data: 'AAAA' + Math.random(), metadata: { timestamp: Date.now() / 1000 } }); return w.did.filter((d) => d === 'detach 1').length > before; });
    assert.equal(w.lost.at(-1), says, 'a pause first, then for good');
  }
  assert.ok(Date.now() - began < 20000);
  const asked = Date.now();
  await w.pictures.last('s1');
  await w.pictures.stop('s1');
  assert.ok(Date.now() - asked < 300, 'Stop answers at once: ' + (Date.now() - asked));
  w.page.onmessage = onmessage;
});

test('filming waits while another page has the place of the encoder page', async (t) => {
  const w = world();
  t.after(w.close);
  let asked = 0;
  w.encoder.open = async () => ++asked > 4;                   // an export runs for some seconds
  await w.pictures.start('s1');
  await w.attached();
  assert.deepEqual([asked, w.lost], [5, []]);
  await w.pictures.stop('s1');
});

test('a live place that no other tab wants stays with its tab', () => {
  const alone = [{ id: 'c', tabId: 1, turned: true }, { id: 'd', tabId: 2, turned: true }], had = new Map([['c', { at: 0, turn: true }]]);
  assert.deepEqual(pickLive(alone, had, 1, 60000), ['c']);
  assert.deepEqual(pickLive(alone, had, 2, 60000), ['c', 'd'], 'and a free one goes to any other');
  assert.deepEqual(pickLive([...alone, { id: 'e', actedAt: 59000 }], had, 1, 60000), ['e']);
});
