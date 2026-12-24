import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { taskBrowser } from '../../agent/task-browser.mjs';
import { mediaBrowser } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { holdIn } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const b = await mediaBrowser({ name: 'task-group', dumps: [], allowLoopback: true });
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<title>Board</title><button onclick="this.textContent='Checked'">${req.url}</button>`);
});
let cdp;
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}/`;
  const [port] = (await readFile(path.join(b.dir, 'profile/DevToolsActivePort'), 'utf8')).split('\n');
  cdp = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const [context] = cdp.contexts();
  const { anchor, neighbor, groupId } = await b.settings.evaluate(async base => {
    const anchor = await chrome.tabs.create({ active: false, url: base + 'Anchor' });
    const neighbor = await chrome.tabs.create({ active: false, url: base + 'Neighbor' });
    const groupId = await chrome.tabs.group({ tabIds: [anchor.id, neighbor.id] });
    return { anchor, neighbor, groupId };
  }, base);
  const front = await b.ctx.page(base + 'Personal', { newWindow: true });
  await poll(() => front.evaluate(() => document.hasFocus()), 'personal window in front');
  const other = await b.settings.evaluate(async url => {
    window.changes = [];
    chrome.tabs.onActivated.addListener(info => changes.push(info.tabId));
    chrome.windows.onFocusChanged.addListener(id => changes.push(id));
    const { id: windowId } = await chrome.windows.getLastFocused();
    return chrome.tabs.create({ windowId, url, active: false });
  }, base + 'OtherTaskPage');
  assert.notEqual(other.windowId, anchor.windowId);
  const sessionKey = randomUUID();
  const cli = (...args) => b.cli(...args, { env: { OFFVIEW_SESSION_KEY: sessionKey } });
  const { sessionId, screen } = await cli('record', 'Agent group');
  await holdIn(b.ctx, sessionKey, [anchor.id, other.id]);
  assert.equal(screen, 'off');
  const binding = { dir: b.env.OFFVIEW_AGENT_DIR, sessionId, sessionKey };
  await assert.rejects(taskBrowser(context, binding), /one task window/);
  const opts = { ...binding, anchorTabId: anchor.id };
  const task = await taskBrowser(context, opts);
  const page = await task.newPage();
  const placed = await b.settings.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), page.url());
  assert.deepEqual([placed.windowId, placed.groupId, placed.active], [anchor.windowId, groupId, false]);
  assert.equal(task.tabId(page), placed.id);
  assert.equal(task.tabId(context.pages().find(p => p.url() === base + 'Neighbor')), undefined);
  const expected = [anchor.id, other.id, placed.id].sort();
  assert.deepEqual((await cli('status')).scope.tabIds.sort(), expected);
  await page.goto(base + 'Agent');
  await poll(async () => (await task.coverage()).tabCounts?.capturedTabs === 3, 'three pages recorded');
  await page.click('button');
  await front.evaluate(() => document.querySelector('button').textContent = 'Personal edit');
  assert.ok(await front.evaluate(() => document.hasFocus()));
  assert.deepEqual(await b.settings.evaluate(() => changes), []);
  console.log('PASS CDP placed and claimed only the inactive task page in the anchored group without changing focus');

  for (const anchorTabId of [neighbor.id, -1, null, String(anchor.id)]) {
    await assert.rejects(taskBrowser(context, { ...opts, anchorTabId }), { code: 'conflict' });
  }
  const count = () => b.settings.evaluate(async () => (await chrome.tabs.query({})).length);
  const before = await count();
  const worker = context.serviceWorkers().find(w => w.url() === workerURL);
  await worker.evaluate(() => {
    const get = chrome.tabGroups.get.bind(chrome.tabGroups);
    chrome.tabGroups.get = async id => ({ ...await get(id), shared: true });
    self.restore = () => { chrome.tabGroups.get = get; };
  });
  await assert.rejects(task.newPage(), { code: 'conflict' });
  await worker.evaluate(() => self.restore());
  await b.settings.evaluate(id => chrome.tabs.ungroup(id), anchor.id);
  await assert.rejects(task.newPage(), { code: 'conflict' });
  assert.equal(await count(), before);
  const loose = await taskBrowser(context, opts);
  await b.settings.evaluate(id => chrome.tabs.remove(id), anchor.id);
  await assert.rejects(loose.newPage(), { code: 'conflict' });
  await assert.rejects(taskBrowser(context, opts), { code: 'conflict' });
  assert.equal(await count(), before - 1);
  loose.dispose();
  task.dispose();
  const receipt = await cli('save', sessionId);
  assert.equal(receipt.saved, true);
  const saved = await b.settings.evaluate(async id => {
    const { loadSession, openDB } = await import('/db.js');
    const { tabs, chunks } = await loadSession(await openDB(), id);
    return { ids: tabs.map(t => t.tabId).sort(), text: JSON.stringify(chunks) };
  }, sessionId);
  assert.deepEqual(saved.ids, expected);
  assert.match(saved.text, /Checked/);
  assert.doesNotMatch(saved.text, /Personal|Neighbor/);
  console.log('PASS invalid, unclaimed, shared, regrouped and closed anchors refuse; saved only three task pages and the work result');
} finally {
  await cdp?.close();
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
