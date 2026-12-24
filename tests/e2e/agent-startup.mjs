import assert from 'node:assert/strict';
import { workerURL } from './worker-url.mjs';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

const parse = Promise.withResolvers(), held = Promise.withResolvers();
const server = createServer(async (req, res) => {
  if (req.url === '/sitemap.xml') {
    res.writeHead(200, { 'content-type': 'application/xml' });
    return res.end('<?xml version="1.0"?><urlset><url><loc>https://example.invalid/visible-map</loc></url></urlset>');
  }
  if (req.url.endsWith('.js')) {
    await (req.url === '/parse.js' ? parse : held).promise;
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url === '/frame') return res.end('<p>Nested fixture</p>');
  if (req.url === '/empty') return res.end('<body><script src="/wait.js"></script>');
  res.end(`<!doctype html><title>Workspace</title><h1>Board</h1>
    <button onclick="this.textContent='Work saved'">Update</button>
    <iframe src="/frame"></iframe><iframe src="http://frames.test:${server.address().port}/frame"></iframe>
    <script>window.addEventListener('DOMContentLoaded', e => e.stopImmediatePropagation(), true)</script>
    <script src="${req.url === '/board' ? '/parse.js' : '/wait.js'}"></script>`);
});
const b = await mediaBrowser({ name: 'startup', dumps: [], bridge: false, hosts: ['task.test', 'frames.test'] });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://task.test:${server.address().port}/`;
  const ctl = b.settings;
  await ctl.evaluate(() => chrome.storage.local.set({ abxSettings: { recordCanvas: true, saveImages: true, recordIframes: true } }));
  const owner = await b.ctx.page(pageUrl('agent.html'));
  await poll(() => owner.evaluate(() => !!window.offview), 'owner');
  const call = async (cmd, args = {}) => {
    const reply = await owner.evaluate(([cmd, args]) => window.offview.call(cmd, { ...args, sessionKey: 'startup' }, 'aside'), [cmd, args]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const { sessionId } = await call('start');
  const { openPrefix } = await call('delegate');
  const open = async name => {
    const url = base + name;
    const id = await ctl.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, openPrefix + encodeURIComponent(url));
    return { id, page: await b.ctx.target(url) };
  };
  const board = await open('board'), loading = await open('stream'), xml = await open('sitemap.xml'), empty = await open('empty');
  const read = () => ctl.evaluate(async sid => {
    const { openDB, getAllBySession, get } = await import('/db.js');
    const db = await openDB();
    try {
      const pages = await getAllBySession(db, 'replayPages', sid);
      const chunks = await getAllBySession(db, 'chunks2', sid);
      const steps = await getAllBySession(db, 'steps', sid);
      const session = await get(db, 'sessions', sid);
      return {
        captured: session.capturedTabs, saved: pages.filter(p => Number.isFinite(p.firstFull)).map(p => p.tabId),
        stepOnly: chunks.filter(c => !c.n && !c.full).map(c => c.tabId),
        clicks: steps.filter(s => s.kind === 'click').map(s => s.tabId),
      };
    } finally { db.close(); }
  }, sessionId);
  await poll(async () => (await call('health')).tabs.length === 4, 'four observed tabs');
  for (const { page } of [board, loading]) {
    assert.equal(await page.evaluate(() => {
      history.replaceState({}, '', '/new-route');
      return document.readyState;
    }), 'loading');
  }
  parse.resolve();
  const intended = [board.id, loading.id, xml.id].sort();
  const ready = await poll(async () => {
    const tabs = (await call('health')).tabs;
    return tabs.filter(t => t.pageReady).length === 3 && tabs;
  }, 'three real snapshots, without a fourth for the empty shell', 18000);
  assert.deepEqual(ready.filter(t => t.pageReady).map(t => t.tabId).sort(), intended);
  assert.equal(await loading.page.evaluate(() => document.readyState), 'loading');
  assert.equal(await xml.page.evaluate(() => document.body.innerText.includes('visible-map')), true);
  console.log('PASS hidden framed SPAs and native XML viewer saved; empty shell is not ready');
  for (const { page } of [board, loading]) await page.evaluate(() => document.querySelector('button').click());
  await empty.page.evaluate(() => document.body.click());
  await poll(async () => {
    const data = await read();
    return data.captured === 3 && data.stepOnly.includes(empty.id) && data.clicks.length === 3;
  }, 'summary after the click-only write', 18000);
  assert.deepEqual((await read()).saved.sort(), intended);
  const worker = await b.ctx.target(workerURL);
  const stats = () => worker.evaluate(async id => (await globalThis.ABX.sessions.stats({ sessionId: id, callerKey: 'startup' })).tabs.captured, sessionId);
  assert.equal(await stats(), 3);
  const end = await call('stop');
  assert.deepEqual([end.recordingSummary.tabs, end.recordingSummary.capturedTabs], [4, 3]);
  assert.equal((await read()).captured, 3);
  assert.equal(await stats(), 3);
  console.log('PASS step-only evidence kept but not counted in live stats, Stop or persisted summary');
  const changes = await ctl.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const { chunks } = await loadSession(db, id);
      return chunks.filter(c => c.events.some(e => e.type === 3 && e.data.source === 0 && JSON.stringify(e).includes('Work saved'))).map(c => c.tabId);
    } finally { db.close(); }
  }, sessionId);
  assert.deepEqual(changes.sort(), [board.id, loading.id].sort());
  const studio = await b.ctx.page(pageUrl('viewer.html?session=' + sessionId));
  await poll(() => studio.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'Studio');
  for (const { id } of [xml, board, loading]) {
    await studio.evaluate(id => {
      const state = window.__abx;
      state.stage.setPinned(id);
      state.T = state.model.end - 100;
      state.stage.seek(state.T, { exact: true });
    }, id);
    await poll(() => studio.evaluate(id => window.__abx.stage.mainId === id && !!window.__abx.stage.tiles.get(id)?.r, id), 'selected replay');
    await studio.evaluate(() => window.__abx.stage.seek(window.__abx.T, { exact: true }));
    await poll(() => studio.evaluate(([id, expected]) => {
      const stage = window.__abx.stage;
      const body = stage.tiles.get(id)?.r?.iframe.contentDocument?.body;
      return stage.mainId === id && body?.innerText.includes(expected);
    }, [id, id === xml.id ? 'visible-map' : 'Work saved']), 'visible replay of ' + (id === xml.id ? 'XML' : id === board.id ? 'board' : 'stream'));
  }
  console.log('PASS Studio displays the actual XML location and both changed HTML buttons');
} finally {
  parse.resolve();
  held.resolve();
  await b.close();
  server.close();
  await rm(b.dir, { recursive: true, force: true });
}
