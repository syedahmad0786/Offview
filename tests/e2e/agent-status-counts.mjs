import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { holdIn } from './held-tabs.mjs';

const parser = Promise.withResolvers();
const site = createServer(async (req, res) => {
  if (req.url === '/wait.js') {
    await parser.promise;
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<title>Task</title><h1>Work</h1>${req.url === '/second' ? '<script src="/wait.js"></script>' : ''}`);
});
const b = await mediaBrowser({ name: 'live-counts', dumps: [], bridge: false, allowLoopback: true });
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}/`;
  const owner = await b.ctx.page(pageUrl('agent.html'));
  await poll(() => owner.evaluate(() => !!window.offview), 'agent page');
  const call = async (cmd, args = {}) => {
    const reply = await owner.evaluate(([cmd, args]) => window.offview.call(cmd, { ...args, sessionKey: 'live-counts' }, 'aside'), [cmd, args]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const open = url => owner.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, url);
  const parent = await open(base + 'parent');
  await b.ctx.target(base + 'parent');
  const { sessionId } = await call('start');
  await holdIn(b.ctx, 'live-counts', parent);
  const evidence = () => b.settings.evaluate(async id => {
    const { openDB, get, getAllBySession } = await import('/db.js');
    const db = await openDB();
    try {
      const tabs = await getAllBySession(db, 'tabs', id);
      const pages = await getAllBySession(db, 'replayPages', id);
      return {
        cached: (await get(db, 'sessions', id)).capturedTabs,
        tabs: tabs.length, closed: tabs.filter(t => t.closedAt).length,
        full: pages.filter(p => Number.isFinite(p.firstFull)).length,
      };
    } finally { db.close(); }
  }, sessionId);
  await poll(async () => (await evidence()).cached === 1, 'initial library summary', 15000);
  for (const name of ['first', 'second']) {
    const { openPrefix } = await call('delegate');
    await open(openPrefix + encodeURIComponent(base + name));
  }
  await poll(async () => {
    const saved = await evidence();
    return saved.tabs === 3 && saved.full === 2;
  }, 'three observed tabs but only two snapshots');
  const rawStatus = () => owner.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent', via: 'page',
    req: { cmd: 'status', v: 1, id: 'counts', agent: 'aside', args: { sessionKey: 'live-counts' } } })).result);
  const pending = await rawStatus();
  assert.deepEqual([pending.last.tabs, pending.last.capturedTabs], [3, 2]);
  assert.equal((await call('delegations')).pendingPages, 1);
  console.log('PASS a claimed helper without a saved snapshot does not count as captured');

  const checked = owner.evaluate(async () => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (...args) => {
      if (args[0]?.req?.cmd === 'health') window.checking = true;
      return send(...args);
    };
    try { return (await window.offview.call('status', { sessionKey: 'live-counts' }, 'aside')).result; }
    finally { chrome.runtime.sendMessage = send; }
  });
  await poll(() => owner.evaluate(() => window.checking), 'existing status health check');
  parser.resolve();
  const live = await checked;
  assert.equal(live.recordingAlert, undefined);
  assert.deepEqual([live.last.tabs, live.last.capturedTabs, live.last.closedTabs], [3, 3, 0]);
  assert.equal((await call('delegations')).captured, 2);
  assert.equal((await call('health')).tabs.filter(t => t.pageReady).length, 3);
  assert.equal((await rawStatus()).last.capturedTabs, 3);
  console.log('PASS both helpers are counted as soon as saved, including during the existing readiness check');

  await owner.evaluate(([id, url]) => chrome.tabs.update(id, { url }), [parent, base + 'next']);
  await poll(async () => (await evidence()).full === 4, 'second document in one tab');
  await owner.evaluate(id => chrome.tabs.remove(id), parent);
  await poll(async () => (await evidence()).closed === 1, 'one closed page');
  const closed = await call('status');
  assert.deepEqual([closed.last.tabs, closed.last.capturedTabs, closed.last.closedTabs], [3, 3, 1]);
  assert.deepEqual([closed.last.readyTabs, closed.last.unreadyTabs], [2, 0]);
  assert.equal(closed.recordingAlert, undefined);
  assert.equal((await call('health')).tabs.filter(t => t.pageReady).length, 2);
  assert.equal((await call('stop')).recordingSummary.capturedTabs, 3);
  console.log('PASS navigation does not double count and closing a tab preserves saved work');
} finally {
  parser.resolve();
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
