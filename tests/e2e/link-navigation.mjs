import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { poll } from './agent-video-browser.mjs';

const server = http.createServer((req, res) => {
  const route = new URL(req.url, catalog).pathname.slice(1);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (req.headers.host.startsWith('shelf.test')) return res.end(`<!doctype html><title>Shelf</title><h1>Shelf: ${route}</h1>`);
  res.end(`<!doctype html><title>Catalog</title>
    <script>
      const seen = [];
      addEventListener('click', e => seen.push([e.isTrusted, e.detail]), true);
      addEventListener('pagehide', e => localStorage.setItem(location.pathname, JSON.stringify({ seen, cached: e.persisted })));
      ${route === 'maps' ? "document.addEventListener('click', e => e.stopImmediatePropagation(), true);" : ''}
    </script>
    <main><h1>Catalog</h1>
      <form role="search" action="${shelf}/${route}" onsubmit="event.preventDefault(); location.assign(this.action)">
        <input type="search" aria-label="Search" value="input-canary">
      </form>
      <a href="${shelf}/${route}" ${route === 'maps' ? 'aria-label="attribute-canary"' : ''}>
        <h3>Browse ${route}</h3><span hidden>hidden-canary</span>
        <span>The complete catalog and reading list</span>
      </a>
    </main>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const catalog = `http://catalog.test:${server.address().port}`;
const shelf = `http://shelf.test:${server.address().port}`;
const ext = path.resolve(process.env.ABX_EXT || 'extension');
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, viewport: { width: 1440, height: 1200 },
  ignoreDefaultArgs: ['--disable-back-forward-cache'],
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
    '--host-resolver-rules=MAP catalog.test 127.0.0.1, MAP shelf.test 127.0.0.1, MAP * ~NOTFOUND'],
});
try {
  const isRecorder = w => w.url() === workerURL;
  const sw = ctx.serviceWorkers().find(isRecorder) || await ctx.waitForEvent('serviceworker', isRecorder);
  const url = name => new URL(name, sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(url('settings.html#agent'));
  await control.click('label[for="agent-on"]');
  await control.waitForFunction(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).enabled);
  await control.goto(url('agent.html'));
  const command = async cmd => {
    const reply = await control.evaluate(c => window.offview.call(c, { sessionKey: 'catalog-task' }, 'aside'), cmd);
    assert.ok(reply.ok, JSON.stringify(reply.error));
    return reply.result;
  };
  const observer = await ctx.newPage();
  await observer.goto(catalog + '/observer');
  await control.bringToFront();
  await sw.evaluate(() => {
    self.batches = [];
    chrome.runtime.onConnect.addListener(port => {
      if (port.name !== 'abx') return;
      const { tab, documentId, url } = port.sender;
      port.onMessage.addListener(m => {
        if (m.type === 'batch') self.batches.push({
          tabId: tab.id, documentId, url, pageId: m.pageId, full: m.full, steps: m.steps,
        });
      });
    });
  });
  const ready = u => poll(() => sw.evaluate(href => self.batches.some(b => b.url === href && b.full), u), 'recorded ' + u);
  async function open(route, start = false) {
    const href = `${catalog}/${route}`;
    const opened = ctx.waitForEvent('page');
    const action = url(`agent.html?agent=aside&key=catalog-task&cmd=open&start=${start}&url=${encodeURIComponent(href)}`);
    const tabId = await control.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, action);
    const page = await opened;
    await page.waitForURL(href);
    await ready(href);
    return { page, tabId };
  }
  const cases = [];
  async function visit(tab, route, action, kind, detail) {
    const { page, tabId } = tab;
    const from = `${catalog}/${route}`, to = `${shelf}/${route}`;
    if (page.url() !== from) { await page.goto(from); await ready(from); }
    const active = () => control.evaluate(async id => (await chrome.tabs.get(id)).active, tabId);
    assert.equal(await active(), false);
    await action(page, to);
    await page.waitForURL(to);
    await ready(to);
    assert.equal(await active(), false);
    const proof = await poll(() => observer.evaluate(r => JSON.parse(localStorage.getItem('/' + r)), route), 'source pagehide');
    assert.deepEqual(proof.seen, kind === 'click' ? [[true, detail]] : []);
    if (kind === 'click') assert.equal(proof.cached, true, 'source entered the back/forward cache');
    cases.push({ from, to, tabId, kind, route });
  }
  const click = p => p.locator('a h3').click();
  const first = await open('books', true);
  await visit(first, 'books', click, 'click', 1);
  const second = await open('maps');
  await visit(second, 'maps', click, 'click', 1);
  await visit(first, 'music', p => p.locator('a').press('Enter'), 'click', 0);
  await visit(second, 'search', p => p.locator('input').press('Enter'), 'key');
  await visit(first, 'direct', (p, to) => p.goto(to));
  const { sessionId } = await command('stop');
  const batches = await sw.evaluate(() => self.batches);
  const stored = await control.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const { session, steps, chunks } = await loadSession(db, id);
      const pointers = chunks.flatMap(c => c.events.filter(e => e.type === 3 && e.data.source === 2 && e.data.type === 2).map(() => c.pageId));
      return { ended: !!session.endedAt, steps, pointers };
    } finally { db.close(); }
  }, sessionId);
  const { steps, tabs } = await command('recording.get');
  const { markdown } = await command('recording.sop');
  const studio = await ctx.newPage();
  await studio.goto(url('viewer.html?session=' + sessionId));
  await studio.waitForSelector('body:not(.loading-tabs) #log li[data-i] .l');
  const rows = await studio.locator('#log li[data-i] .l').allInnerTexts();
  const emitted = batches.flatMap(b => b.steps.map(step => ({ ...step, pageId: b.pageId, tabId: b.tabId, url: b.url })));
  const log = rows.filter(r => /^(Clicked|Pressed)/.test(r));
  const guide = markdown.split('\n').filter(r => /^\d+\. /.test(r));
  const recorded = stored.steps.filter(s => ['nav', 'key', 'click'].includes(s.kind));
  console.log('Source → worker:', emitted.map(s => s.label));
  console.log('Stopped:', recorded.map(s => s.label));
  console.log('Studio:', log, 'Guide:', guide);
  if (process.env.ABX_SHOTS) {
    await mkdir(process.env.ABX_SHOTS, { recursive: true });
    await studio.locator('#insSteps').screenshot({ path: path.join(process.env.ABX_SHOTS, 'steps.png') });
    await writeFile(path.join(process.env.ABX_SHOTS, 'guide.md'), markdown);
  }
  assert.ok(stored.ended);
  assert.equal(tabs.length, 2);
  const expected = cases.flatMap(({ kind }) => kind ? ['nav', kind, 'nav'] : ['nav', 'nav']);
  assert.deepEqual(recorded.map(s => s.kind), expected);
  const exported = steps.filter(s => ['nav', 'key', 'click'].includes(s.kind));
  const identity = s => [s.kind, s.tabId, s.ts];
  assert.deepEqual(exported.map(identity), recorded.map(identity));
  assert.deepEqual(guide.map(r => r.includes('Clicked') ? 'click' : r.includes('Pressed') ? 'key' : 'nav'), expected);
  assert.deepEqual(emitted.map(s => s.kind), ['click', 'click', 'click', 'key']);
  assert.deepEqual(log, ['Clicked Browse books', 'Clicked Browse maps', 'Clicked Browse music', 'Pressed Enter']);
  assert.deepEqual(exported.filter(s => s.kind !== 'nav').map(s => s.text), log);
  assert.doesNotMatch(JSON.stringify([emitted, stored.steps, steps, rows, markdown]), /canary/);
  for (const { from, to, tabId, kind, route } of cases) {
    const source = batches.find(b => b.url === from && b.full);
    const destination = batches.find(b => b.url === to && b.full);
    assert.notEqual(source.documentId, destination.documentId);
    assert.notEqual(source.pageId, destination.pageId);
    const nav = recorded.find(s => s.documentId === source.documentId);
    const next = recorded.find(s => s.documentId === destination.documentId);
    assert.ok(nav.tabId === tabId && next.tabId === tabId && nav.ts < next.ts);
    if (!kind) continue;
    const sent = emitted.find(s => s.pageId === source.pageId);
    const saved = recorded.find(s => s.pageId === source.pageId);
    assert.equal(saved.tabId, tabId);
    assert.equal(saved.url, from);
    assert.ok(nav.ts <= saved.ts && saved.ts < next.ts);
    assert.equal(saved.ts, sent.ts);
    if (kind === 'click') assert.ok(guide.some(r => r.includes(`Clicked **Browse ${route}**`)));
    if (route === 'books') assert.equal(stored.pointers.filter(p => p === source.pageId).length, 1);
  }
  console.log('5/5 background routes: two locator clicks, Enter on link, Enter on search and direct navigation');
} finally {
  await ctx.close();
  server.close();
}
