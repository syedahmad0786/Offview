// The order in which an agent's commands reach a page while Offview still confirms that the page is recorded
// (agent/page-targets.mjs). The browser side runs in tests/e2e/agent-pipe.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { pageTargets } from '../agent/page-targets.mjs';
import { EXTENSION_ID } from '../extension/agent/protocol.js';

async function page(t, { ready = true } = {}) {
  const origin = 'chrome-extension://' + EXTENSION_ID;
  const pipe = new EventEmitter();
  const emit = (method, params, sessionId) => pipe.emit('event', { method, params, sessionId });
  const gaps = [];
  let asked = 0;
  pipe.send = async (method, params, session) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'S' };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.test/', loaderId: 'L' } } };
    if (method === 'Runtime.enable') emit('Runtime.executionContextCreated', { context: { origin, uniqueId: 'top', auxData: { type: 'isolated', frameId: 'main' } } }, session);
    if (method === 'Runtime.evaluate' && params.expression.includes('__offviewPage')) {
      asked++;
      return { result: { value: ready ? { pageId: 'p', documentId: 'd', tabId: 3, sessionId: 's1', readyAt: 1 } : {} } };
    }
    return {};
  };
  const pages = await pageTargets(pipe, reason => gaps.push(reason), {});
  t.after(pages.close);
  emit('Target.targetCreated', { targetInfo: { type: 'page', targetId: 'T' } });
  await new Promise(resolve => setImmediate(resolve));
  return { pages, gaps, asked: () => asked };
}
const soon = () => new Promise(resolve => setTimeout(resolve, 50));

test('a command that follows the first input is sent once that input is answered, so it sees what the input did', async t => {
  const { pages, gaps } = await page(t);
  const seen = [];
  let clicked = false;
  // Chrome takes a moment to bring a click to the page; a script sent right behind it would read the page as it was
  const press = pages.dispatch('T', 'Input.dispatchMouseEvent', 'C', async () => { await new Promise(resolve => setTimeout(resolve, 60)); seen.push('pressed'); });
  const release = pages.dispatch('T', 'Input.dispatchMouseEvent', 'C', async () => { await new Promise(resolve => setTimeout(resolve, 60)); clicked = true; seen.push('released'); });
  const read = pages.dispatch('T', 'Runtime.evaluate', 'C', async () => { seen.push('read'); return clicked ? 'confirmed' : 'Test'; });
  assert.equal(await read, 'confirmed');
  await Promise.all([press, release]);
  assert.deepEqual(seen, ['pressed', 'released', 'read']);
  assert.deepEqual(gaps, []);
});

test('an input that is never answered holds what follows for half a second, not for ever', async t => {
  const { pages, gaps } = await page(t);
  const sent = [];
  // the first click on a new page opens a dialog: Chrome answers that click only when the dialog is closed
  let answerClick;
  const click = pages.dispatch('T', 'Input.dispatchMouseEvent', 'C', () => { sent.push('click'); return new Promise(resolve => { answerClick = resolve; }); });
  const close = pages.dispatch('T', 'Page.handleJavaScriptDialog', 'C', async () => { sent.push('close the dialog'); answerClick('clicked'); return 'closed'; });
  const key = pages.dispatch('T', 'Input.dispatchKeyEvent', 'C', async () => { sent.push('key'); return 'typed'; });
  assert.deepEqual(sent, [], 'nothing reaches the page before Offview knows it is recorded');
  const began = Date.now();
  const never = new Promise(resolve => setTimeout(resolve, 3000, 'the dialog was never closed'));
  assert.deepEqual(await Promise.race([Promise.all([click, close, key]), never]), ['clicked', 'closed', 'typed']);
  assert.ok(Date.now() - began >= 450 && Date.now() - began < 1500, 'waited ' + (Date.now() - began) + ' ms for the click before the dialog was closed');
  assert.deepEqual(sent, ['click', 'close the dialog', 'key'], 'in the order they came');
  assert.deepEqual(gaps, []);
  // the page is known now: what comes later is sent at once
  await pages.dispatch('T', 'Input.dispatchMouseEvent', 'C', async () => { sent.push('second click'); });
  assert.equal(sent.at(-1), 'second click');
});

test('input that arrives before the page is confirmed still waits for that, and a page that never answers is named', async t => {
  const { pages, gaps, asked } = await page(t, { ready: false });
  const sent = [];
  const started = Date.now();
  const click = pages.dispatch('T', 'Input.dispatchMouseEvent', 'C', async () => { sent.push('click'); });
  const read = pages.dispatch('T', 'Runtime.evaluate', 'C', async () => { sent.push('read'); });
  await soon();
  assert.deepEqual(sent, [], 'both wait while the page is asked');
  await Promise.all([click, read]);
  assert.ok(Date.now() - started >= 900 && asked() > 1, 'asked for a second');
  assert.deepEqual(sent, ['click', 'read']);
  assert.deepEqual(gaps, ['capture_timeout']);
});
