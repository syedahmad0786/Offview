import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

const image = Promise.withResolvers();
const parser = Promise.withResolvers();
const site = createServer(async (req, res) => {
  if (req.url === '/parser.js') {
    await parser.promise;
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return res.end();
  }
  if (req.url === '/image') {
    await image.promise;
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<title>Task</title><button onclick="this.textContent='Verified'">Check</button>${req.url === '/first' ? '<img src="/image"><script src="/parser.js"></script>' : ''}`);
});
const b = await mediaBrowser({ name: 'page-ready', dumps: [], bridge: false, hosts: ['task.test', 'another.test', 'excluded.test'], patch: async ext => {
  const worker = join(ext, 'sw.js');
  const source = await readFile(worker, 'utf8');
  await writeFile(worker, `
const blocked = Promise.withResolvers();
let waiting = false;
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.releaseCheckpoint) blocked.resolve();
  if (m.probeCheckpoint || m.releaseCheckpoint) reply(waiting);
});
` + source.replace('results = await writeSharedChunk', `
    if (url.endsWith('/second') && chunk.full) { waiting = true; await blocked.promise; }
    results = await writeSharedChunk`));
} });
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const url = (host, name) => `http://${host}.test:${site.address().port}/${name}`;
  const owner = await b.ctx.page(pageUrl('agent.html'));
  await poll(() => owner.evaluate(() => !!window.offview), 'owner');
  const call = async (cmd, args = {}) => {
    const reply = await owner.evaluate(([cmd, args]) => window.offview.call(cmd, { ...args, sessionKey: 'page-ready' }, 'aside'), [cmd, args]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const open = url => b.settings.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, url);
  await b.settings.evaluate(() => chrome.storage.local.set({ abxSettings: { exclusions: ['excluded.test'] } }));
  const { sessionId } = await call('start');
  const unrelated = await open(url('task', 'unclaimed'));
  const { openPrefix } = await call('delegate');
  const claimed = async address => {
    const id = await open(openPrefix + encodeURIComponent(address));
    const page = await b.ctx.target(address);
    return { id, page };
  };
  const row = async id => (await call('health')).tabs.find(t => t.tabId === id);
  const click = async ({ id, page }) => {
    await poll(async () => {
      const tab = await row(id);
      return tab?.state === 'ok' && tab.pageReady === true;
    }, 'owner full snapshot');
    assert.ok(await page.evaluate(() => {
      const button = document.querySelector('button');
      button.click();
      return button.textContent === 'Verified';
    }));
  };
  const first = await claimed(url('task', 'first'));
  await poll(async () => (await row(first.id))?.state === 'ok', 'attached before parsing finishes');
  assert.equal(await first.page.evaluate(() => document.readyState), 'loading');
  assert.equal((await row(first.id)).pageReady, false);
  parser.resolve();
  await click(first);
  assert.equal(await first.page.evaluate(() => document.readyState), 'interactive');
  image.resolve();
  console.log('PASS claimed page ready before a slow resource finishes, with the button action verified');

  const second = url('another', 'second');
  await b.settings.evaluate(([id, url]) => chrome.tabs.update(id, { url }), [first.id, second]);
  const moved = await b.ctx.target(second);
  await poll(() => b.settings.evaluate(() => chrome.runtime.sendMessage({ probeCheckpoint: true })), 'uncommitted full');
  assert.equal((await row(first.id)).pageReady, false);
  await b.settings.evaluate(() => chrome.runtime.sendMessage({ releaseCheckpoint: true }));
  await click({ ...first, page: moved });
  const next = await claimed(url('task', 'third'));
  await click(next);
  console.log('PASS a new document cannot reuse the old page receipt; both same-label helper buttons work');
  const excluded = url('excluded', 'private');
  await b.settings.evaluate(([id, url]) => chrome.tabs.update(id, { url }), [first.id, excluded]);
  await b.ctx.target(excluded);
  assert.equal((await row(first.id)).pageReady, false);
  assert.equal(await row(unrelated), undefined);
  assert.equal((await row(next.id)).pageReady, true);
  console.log('PASS a cached healthy tab loses readiness on excluded navigation; unrelated pages stay out');
  await call('stop');
  const evidence = await b.settings.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const { steps, chunks } = await loadSession(db, id);
      return [...new Set(chunks.map(c => c.pageId))].map(pageId => {
        const events = chunks.filter(c => c.pageId === pageId).flatMap(c => c.events);
        const full = events.find(e => e.type === 2)?.timestamp;
        const raw = events.filter(e => e.type === 3 && e.data.source === 2 && e.data.type === 2);
        const clicks = steps.filter(s => s.pageId === pageId && s.kind === 'click');
        return [raw.length, clicks.length, raw[0]?.timestamp >= full, clicks[0]?.ts >= full];
      });
    } finally { db.close(); }
  }, sessionId);
  assert.deepEqual(evidence, Array.from({ length: 3 }, () => [1, 1, true, true]));
  console.log('PASS each document stored one actual raw click and one matching step after its snapshot');
} finally {
  parser.resolve();
  image.resolve();
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
