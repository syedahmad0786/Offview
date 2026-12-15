// Back/forward cache: a page the browser keeps when the tab navigates away, and shows again on Back, comes back as
// the same document with its recorder intact but its port closed (Chrome closes extension ports when a page enters
// the cache, and tells the page nothing). No new document loads, so nothing injects again: the page itself has to
// reconnect. It says it was restored, the worker starts a new epoch for it, and its first batch is a fresh full
// snapshot for every recording of the tab. Playwright turns the cache off by default; this suite turns it back on.
// Usage: node tests/e2e/bfcache.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-bfcache-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Fixture ${req.url}</title><a id="next" href="/b">next</a><p id="note">loaded ${req.url}</p><script>
    window.__log = [];
    addEventListener('pageshow', (e) => { window.__log.push('pageshow ' + e.persisted); });
    addEventListener('pagehide', (e) => { window.__log.push('pagehide ' + e.persisted); });
  </script>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  ignoreDefaultArgs: ['--disable-back-forward-cache'],
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await sleep(300);
  const stored = (id) => settings.evaluate(async (sid) => {
    const { openDB, getAllBySession, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, sid);
      const rows = (await getAllBySession(db, 'chunks2', sid)).sort((a, b) => a.t0 - b.t0 || a.seq - b.seq);
      return { text: JSON.stringify(dump.chunks), rows: rows.map((c) => ({ pageId: c.pageId, seq: c.seq, full: c.full || 0, t0: c.t0, tabId: c.tabId })), steps: (await getAllBySession(db, 'steps', sid)).map((s) => ({ kind: s.kind, reason: s.reason || '', ts: s.ts })), tabs: (await getAllBySession(db, 'tabs', sid)).map((t) => [t.tabId, t.status]) };
    } finally { db.close(); }
  }, id);
  const hellos = async () => (await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'diag.export' }))).entries.filter((e) => e.type === 'page.hello');
  const say = (page, text) => page.locator('#note').evaluate((el, t) => { el.textContent = t; }, text);
  const go = async (page, fn, url) => { await page.evaluate(fn); await page.waitForURL(url, { waitUntil: 'commit' }); };
  async function until(fn, ms = 8000, every = 300) { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(every); } return last; }

  const page = await browser.newPage();
  await page.goto(base + '/a');
  const tabId = await settings.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, base + '/a');
  // an agent's recording and the person's own on the same tab: one recorder, two recordings
  const K = await worker.evaluate((id) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [id], startedBy: { agent: 'aside', via: 'page', callerKey: 'task-k' } }), tabId);
  const P = await settings.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] } }), tabId);
  await sleep(1200);
  await say(page, 'A-BEFORE-LEAVING');
  await page.evaluate(() => { window.__mark = 'A-ALIVE'; });
  await sleep(1300);
  await go(page, () => document.getElementById('next').click(), base + '/b');
  await sleep(600);
  await say(page, 'B-WHILE-A-IS-CACHED');
  await sleep(1500);
  const helloBefore = (await hellos()).length;
  const backAt = Date.now();
  await go(page, () => { setTimeout(() => history.back(), 0); }, base + '/a');
  const life = await until(() => page.evaluate(() => (window.__log.includes('pageshow true') ? { mark: window.__mark, log: window.__log } : null)));
  console.log('INFO the page on Back: ' + JSON.stringify(life));
  check('with its recorder attached the page is kept in the back/forward cache and restored (the same document)', life?.mark === 'A-ALIVE' && life.log.join() === 'pageshow false,pagehide true,pageshow true', life);
  const health = () => worker.evaluate(() => globalThis.ABX.sessions.health({ callerKey: 'task-k' }));
  const ok = await until(async () => { const h = await health(); return h.tabs?.[0]?.state === 'ok' ? h : null; });
  check('the restored page is recorded again: health says ok, no problem', !!ok && ok.problems.length === 0, ok || await health());
  const said = (await hellos()).slice(helloBefore);
  check('its first message says it was restored from the cache', said.length === 1 && said[0].restored === true && said[0].wasDiscarded === false, said);
  // an idle page hands over its changes on a slower beat (every few seconds), so wait for the text itself
  const has = (id, text) => until(async () => ((await stored(id)).text.includes(text) ? true : null), 10000, 500);
  await say(page, 'A-AFTER-RESTORE');
  await has(K.sessionId, 'A-AFTER-RESTORE'); await has(P.sessionId, 'A-AFTER-RESTORE');
  for (const [name, id] of [['the agent\'s recording', K.sessionId], ['the person\'s recording', P.sessionId]]) {
    const d = await stored(id);
    const pagesA = [...new Set(d.rows.filter((r) => r.t0 < backAt - 3000).map((r) => r.pageId))];
    const after = d.rows.filter((r) => r.t0 >= backAt - 200);
    check(name + ' has what happened before, during and after the time in the cache', ['A-BEFORE-LEAVING', 'B-WHILE-A-IS-CACHED', 'A-AFTER-RESTORE'].every((t) => d.text.includes(t)), d.rows);
    check(name + ': the restored page goes on as the same page, starting with a fresh full snapshot', after.length > 0 && after[0].full > 0 && after[0].pageId === pagesA[0] && after[0].seq > 0 && after.every((r) => r.tabId === tabId) && d.tabs.length === 1, { after, pagesA });
    check(name + ': a navigation through the cache is not a frozen tab and leaves no gap row', !d.steps.some((s) => ['frozen', 'resumed', 'gap'].includes(s.kind)), d.steps.filter((s) => ['frozen', 'resumed', 'gap'].includes(s.kind)));
  }
  // forward: the other page comes out of the cache the same way
  const beforeForward = (await hellos()).length;
  await go(page, () => { setTimeout(() => history.forward(), 0); }, base + '/b');
  await until(async () => ((await health()).tabs?.[0]?.state === 'ok' && (await hellos()).length > beforeForward ? true : null));
  await say(page, 'B-AFTER-FORWARD');
  const fwdK = await has(K.sessionId, 'B-AFTER-FORWARD'), fwdP = await has(P.sessionId, 'B-AFTER-FORWARD');
  const fwd = (await hellos()).slice(beforeForward);
  check('Forward restores the other page the same way', fwd.length === 1 && fwd[0].restored === true && fwdK === true && fwdP === true, { fwd, fwdK, fwdP, rows: (await stored(K.sessionId)).rows.slice(-6) });
  // a recording that stopped while a page was in the cache gets nothing from it when it comes back
  await worker.evaluate(() => globalThis.ABX.sessions.stop({ callerKey: 'task-k' }));
  await sleep(1500);
  const rowsAtStop = (await stored(K.sessionId)).rows.length;
  await go(page, () => { setTimeout(() => history.back(), 0); }, base + '/a');
  await sleep(1200);
  await say(page, 'A-AFTER-THE-AGENT-STOPPED');
  await has(P.sessionId, 'A-AFTER-THE-AGENT-STOPPED');
  const kEnd = await stored(K.sessionId), pEnd = await stored(P.sessionId);
  check('a recording that stopped meanwhile gets nothing from the page that comes back; the one still running does', !kEnd.text.includes('A-AFTER-THE-AGENT-STOPPED') && kEnd.rows.length === rowsAtStop && pEnd.text.includes('A-AFTER-THE-AGENT-STOPPED'), [kEnd.rows.length, rowsAtStop]);
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', openViewer: false }));
  await sleep(1200);
  // with nothing recording, a restored page stays quiet
  await go(page, () => { setTimeout(() => history.forward(), 0); }, base + '/b');
  await sleep(1500);
  const quiet = (await hellos()).at(-1);
  check('the page still works after all recordings stopped', await page.evaluate(() => document.getElementById('note').textContent.length > 0) && !!quiet);
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'bfcache: all checks passed');
process.exit(failed ? 1 : 0);
