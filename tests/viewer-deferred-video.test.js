import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForDeferredVideo } from '../extension/core/viewer-deferred-video.js';

function channel() {
  const listeners = new Set();
  return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    emit: value => Promise.all([...listeners].map(fn => fn(value))) };
}

async function until(read) {
  const end = Date.now() + 2000;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Studio did not reach the expected state');
}

function fixture(t, { minimized, active = false, renderer, rafDelay = 0 }) {
  const state = { minimized, active, focused: false, hidden: true, selections: [], paints: 0, reads: 0 };
  const sent = [], onMessage = channel(), onFocusChanged = channel(), onBoundsChanged = channel(), onActivated = channel();
  const signal = new AbortController().signal;
  const document = new EventTarget();
  Object.assign(document, {
    body: { append: node => { node.isConnected = true; } },
    createElement: () => ({ isConnected: false, setAttribute() {},
      remove() { this.isConnected = false; }, querySelector: () => new EventTarget() }),
  });
  Object.defineProperties(document, {
    hidden: { get: () => state.hidden },
    visibilityState: { get: () => state.hidden ? 'hidden' : 'visible' },
  });
  const globals = {
    document,
    window: new EventTarget(),
    chrome: {
      tabs: {
        onActivated, getCurrent: async () => {
          state.reads++;
          return { id: 5, windowId: 9, active: state.active };
        },
        update: async (id, options) => state.selections.push({ id, ...options }),
      },
      windows: { onFocusChanged, onBoundsChanged,
        get: async () => ({ id: 9, state: state.minimized ? 'minimized' : 'normal', focused: state.focused }) },
      storage: { onChanged: channel() },
    },
    requestAnimationFrame: fn => (rafDelay ? setTimeout : setImmediate)(() => { state.paints++; fn(); }, rafDelay),
    cancelAnimationFrame: rafDelay ? clearTimeout : clearImmediate,
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
  }
  const wait = waitForDeferredVideo({
    port: { onMessage, postMessage: message => sent.push(message), disconnect() {} },
    signal, owner: { tabId: 5, windowId: 9, minimized }, offer: { type: 'defer' },
    render: renderer, accepted() {}, offlineSettings: () => true,
  });
  t.after(wait.cancel);
  const visible = value => {
    state.hidden = !value;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const ack = () => onMessage.emit({ type: 'deferred', expiresAt: Date.now() + 3600000 });
  return { state, sent, onFocusChanged, onBoundsChanged, onMessage, visible, ack, wait };
}

test('a minimized inactive Studio is selected after restore and must still become visible and paint', async t => {
  const { state, sent, onBoundsChanged, visible, ack, wait } = fixture(t, { minimized: true });
  await ack();
  assert.deepEqual(state.selections, []);
  state.minimized = false;
  await onBoundsChanged.emit({ id: 9 });
  await until(() => state.selections.length);
  assert.deepEqual(state.selections, [{ id: 5, active: true }]);
  assert.deepEqual(sent, [{ type: 'defer' }]);
  state.active = true;
  visible(true);
  await until(() => sent.find(m => m.type === 'resume'));
  assert.ok(state.paints >= 1);
  assert.deepEqual(sent.at(-1), { type: 'resume', attempt: 1 });
  wait.cancel();
});

test('an occluded inactive Studio must not steal the tab selection until the person returns to its owner', async t => {
  const { state, onFocusChanged, onBoundsChanged, ack, wait } = fixture(t, { minimized: false });
  await ack();
  await onBoundsChanged.emit({ id: 9 });
  await delay(30);
  assert.deepEqual(state.selections, []);
  state.focused = true;
  await onFocusChanged.emit(9);
  await until(() => state.selections.length);
  assert.deepEqual(state.selections, [{ id: 5, active: true }]);
  wait.cancel();
});

test('a slow visible RAF can authorize an already active Studio even while its owner is unfocused', async t => {
  const { state, sent, visible, ack, wait } = fixture(t, { minimized: false, active: true, rafDelay: 900 });
  await ack();
  visible(true);
  await until(() => sent.find(m => m.type === 'resume'));
  assert.equal(state.paints, 1);
  assert.deepEqual(state.selections, []);
  wait.cancel();
});

test('unchanged occlusion backs off while an owner event wakes the viewer immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { state, onBoundsChanged, ack, wait } = fixture(t, { minimized: true });
  const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
  await ack();
  await flush();
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(250);
    await flush();
  }
  assert.ok(state.reads < 8, `read owner ${state.reads} times while idle`);
  assert.deepEqual(state.selections, []);
  state.minimized = false;
  await onBoundsChanged.emit({ id: 9 });
  await flush();
  assert.deepEqual(state.selections, [{ id: 5, active: true }]);
  wait.cancel();
});

test('a hidden grant and a hidden renderer preflight re-arm without duplicate rendering or delivery', async t => {
  let launches = 0;
  const renderer = async () => ++launches === 1 ? { status: 'failed', reason: 'window-hidden' } :
    { status: 'done', delivery: 'viewer-requested', frames: 3, bytes: 10, mime: 'video/mp4' };
  const { sent, onMessage, visible, ack, wait } = fixture(t, { minimized: false, active: true, renderer });
  const sentAttempt = (type, attempt) => sent.find(m => m.type === type && m.attempt === attempt);
  await ack();
  visible(true);
  await until(() => sentAttempt('resume', 1));
  visible(false);
  await onMessage.emit({ type: 'resume', attempt: 1 });
  assert.equal(launches, 0);
  assert.ok(sentAttempt('wait', 1));
  await onMessage.emit({ type: 'wait', attempt: 1 });
  visible(true);
  await until(() => sentAttempt('resume', 2));
  await onMessage.emit({ type: 'resume', attempt: 1 });
  assert.equal(launches, 0);
  await onMessage.emit({ type: 'resume', attempt: 2 });
  assert.equal(launches, 1);
  assert.ok(sentAttempt('wait', 2));
  await onMessage.emit({ type: 'wait', attempt: 2 });
  await until(() => sentAttempt('resume', 3));
  await Promise.all([onMessage.emit({ type: 'resume', attempt: 3 }), onMessage.emit({ type: 'resume', attempt: 3 })]);
  await wait.done;
  assert.equal(launches, 2);
  assert.equal(sent.filter(m => m.status === 'done').length, 1);
});
