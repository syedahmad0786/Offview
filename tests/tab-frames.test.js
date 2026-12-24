import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tabFrames } from '../extension/screen/tab-frames.js';

const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// One tab with frames; each has a guard that allows pictures. The redraw can be held or fail.
async function tab() {
  const answer = (documentId) => ({ at: 1, reason: w.blocked === documentId ? 'password' : null, clearAt: 1, seen: !w.unseen.has(documentId), ...(documentId === 'top' && { pageId: 'P', documentId, tabId: 7, sessionId: 's', readyAt: 1 }) });
  const w = { frames: [{ frameId: 0, documentId: 'top' }, { frameId: 1, documentId: 'a' }], silent: new Set(), unseen: new Set(), guarded: [], redraws: 0, redraw: async () => {} };
  globalThis.chrome = {
    webNavigation: { getAllFrames: async () => w.frames.map((f) => ({ documentLifecycle: 'active', ...f })) },
    scripting: { executeScript: async ({ args, target }) => {
      if (target.documentIds) throw new Error(w.frames[1].broken ? 'Frame with ID 1 is showing error page' : 'Cannot access contents of the page.');
      if (!args.length) { w.redraws++; return w.redraw(); }
      const list = w.frames.filter((f) => !f.closed).map((f) => ({ frameId: f.frameId, documentId: f.documentId, result: w.silent.has(f.documentId) ? null : answer(f.documentId) }));
      await w.during?.();
      return list;
    } },
  };
  let listener;
  const pipe = { on: (type, fn) => { listener = fn; }, off() {}, send: async (method) => method === 'Target.attachToTarget' ? { sessionId: '7' } : {} };
  const pages = tabFrames(pipe, { recording: 's', silentMs: 0, guard: (tabId, id) => { w.guarded.push(id); } });
  listener({ method: 'Target.targetCreated', params: { targetInfo: { targetId: '7' } } });
  await settle();
  w.event = (method, params = {}) => listener({ method, params, sessionId: '7' });
  w.reason = async () => (await pages.check('7')).reason;
  // Would a picture taken now, or a moment ago, be kept?
  w.keeps = async (ts = Date.now()) => { const { reason, clearAt } = await pages.check('7'); return !reason && clearAt <= ts; };
  w.pages = pages;
  return w;
}

test('every frame must answer', async () => {
  const w = await tab();
  assert.equal(await w.reason(), null);
  w.silent.add('a');
  assert.equal(await w.reason(), 'unconfirmed', 'a frame without a guard');
  for (let i = 0; i < 4; i++) await w.reason();
  assert.deepEqual(w.guarded, ['a', 'a', 'a'], 'gets one, at most three times');
  w.silent.clear();
  w.frames[1].closed = true;
  assert.equal(await w.reason(), 'unconfirmed', 'a frame that takes no script');
  w.frames[1].errorOccurred = true;
  assert.equal(await w.reason(), 'unconfirmed', 'a navigation that did not finish says nothing of what the frame shows');
  w.frames[1].broken = true;
  assert.equal(await w.reason(), null, 'Chrome says that it shows only its error page');
});

test('a page with a frame that never answers is left alone after a few tries, until it is another page', async () => {
  const w = await tab();
  w.silent.add('a');
  let asked = 0;
  const { getAllFrames } = chrome.webNavigation;
  chrome.webNavigation.getAllFrames = (o) => { asked++; return getAllFrames(o); };
  for (let i = 0; i < 20; i++) assert.equal(await w.reason(), 'unconfirmed');
  assert.equal(asked, 8);
  assert.equal((await w.pages.check('7')).resting, true);
  w.silent.clear();
  w.event('Page.frameNavigated');
  await settle(60);
  assert.equal(await w.reason(), null);
});

test('after a frame has gone no picture is confirmed until every frame was told to draw again', async () => {
  const w = await tab();
  assert.equal(await w.reason(), null);
  let told;
  w.redraw = () => new Promise((resolve) => { told = resolve; });
  w.frames.pop();
  w.event('Page.frameDetached');
  assert.equal(await w.reason(), 'page-change', 'at once');
  await settle(60);
  assert.equal(w.redraws, 1);
  assert.equal(await w.reason(), 'page-change', 'while it is being told');
  told();
  await settle(5);
  assert.equal(await w.reason(), null);
});

test('a redraw that fails, or a change during it, keeps the pictures away', async () => {
  const w = await tab();
  w.redraw = async () => { throw new Error('No frame'); };
  w.event('Page.frameNavigated');
  await settle(100);
  assert.equal(await w.reason(), 'page-change', 'after a failure');
  let told;
  w.redraw = () => new Promise((resolve) => { told = resolve; });
  await settle(600);
  w.event('Page.frameAttached', { frameId: 'x' });
  w.event('Page.frameDetached', { frameId: 'x', reason: 'remove' });
  w.redraw = async () => {};
  told();
  assert.equal(await w.reason(), 'page-change', 'the change during it needs one of its own');
  await settle(100);
  assert.equal(await w.reason(), null);
  assert.equal(w.redraws, 3);
});

test('advertising that loads out of sight does not stop the pictures, one that was seen does', async () => {
  const w = await tab();
  assert.equal(await w.reason(), null);
  w.event('Page.frameAttached', { frameId: 'n' });
  w.pages.committed('7', 5);                              // the first document of a new frame: nothing was in it before
  w.frames.push({ frameId: 5, documentId: 'n' });
  w.unseen.add('n');
  assert.equal(await w.reason(), null);
  w.pages.committed('7', 5);
  w.frames[2].documentId = 'n2';
  w.unseen.add('n2');
  assert.equal(await w.reason(), null, 'another document in it');
  w.frames.pop();
  w.event('Page.frameDetached', { frameId: 'n', reason: 'remove' });
  assert.equal(await w.reason(), null, 'and it goes');
  assert.equal(w.redraws, 0);
  w.pages.committed('7', 1);
  assert.equal(await w.reason(), 'page-change', 'the frame that can be seen changes');
  await settle(60);
  w.frames[1].documentId = 'a2';
  assert.equal(await w.reason(), 'page-change', 'its earlier document is gone');
  await settle(60);
  assert.equal(await w.reason(), null);
  w.event('Page.frameAttached', { frameId: 'y' });
  w.event('Page.frameDetached', { frameId: 'y', reason: 'remove' });
  assert.equal(await w.reason(), 'page-change', 'one that came and went without being asked');
});

test('a frame that is not in the list must answer too, twice before its answer counts', async () => {
  const w = await tab();
  chrome.webNavigation.getAllFrames = async () => [{ ...w.frames[0], documentLifecycle: 'active' }];
  assert.equal(await w.reason(), 'page-change');
  assert.equal(await w.reason(), null);
  w.silent.add('a');
  assert.equal(await w.reason(), 'unconfirmed', 'without a guard');
  w.silent.clear();
  w.blocked = 'a';
  assert.equal(await w.reason(), 'password', 'what it says counts');
  w.blocked = null;
  w.frames.pop();
  assert.equal(await w.reason(), 'page-change', 'and that it is gone');
});

// A payment frame can load out of sight, show itself for a moment and go. What it showed is in no later answer.
test('a frame shown for a moment between two questions refuses the pictures of that moment', async () => {
  const cases = {
    'added while a question runs, gone before the next': async (w) => {
      w.during = () => { w.during = null; w.event('Page.frameAttached', { frameId: 'n' }); };
      await w.keeps();
      const ts = Date.now();
      w.event('Page.frameDetached', { frameId: 'n', reason: 'remove' });
      return ts;
    },
    'out of sight before, shown and removed': async (w) => {
      const ts = Date.now();
      w.frames.pop();
      w.event('Page.frameDetached', { frameId: 'a', reason: 'remove' });
      return ts;
    },
    'out of sight before, shown, then another page in it': async (w) => {
      const ts = Date.now();
      w.frames[1].documentId = 'a2';
      w.unseen.add('a2');
      w.pages.committed('7', 1);
      return ts;
    },
    'new, showed one page and holds another out of sight': async (w) => {
      w.event('Page.frameAttached', { frameId: 'n' });
      w.pages.committed('7', 5);
      const ts = Date.now();
      w.pages.committed('7', 5);
      w.frames.push({ frameId: 5, documentId: 'n2' });
      w.unseen.add('n2');
      return ts;
    },
    'removed, and Chrome did not say so': async (w) => {
      const ts = Date.now();
      w.frames.pop();
      return ts;
    },
  };
  for (const [name, run] of Object.entries(cases)) {
    const w = await tab();
    w.unseen.add('a');
    assert.ok(await w.keeps(), name + ': before');
    const ts = await run(w);
    assert.equal(await w.keeps(ts), false, name);
    await settle(250);
    assert.ok(await w.keeps(), name + ': pictures go on after it');
  }
});

test('frames that changed without a word are noticed by their documents', async () => {
  const w = await tab();
  assert.equal(await w.reason(), null);
  w.frames[1].documentId = 'b';
  assert.equal(await w.reason(), 'page-change');
  await settle(60);
  assert.equal(await w.reason(), null);
});
