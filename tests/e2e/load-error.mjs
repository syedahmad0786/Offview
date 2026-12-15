// A page that failed to load: a tab whose document answered 404 is recorded like any page, and flagged:
// on the tab row (loadError for the current document, errorOnly while every document the tab loaded failed), as a
// 'loaderror' step per failed document, and in health as load_failed (degraded, never failing; ids only).
// Usage: node tests/e2e/load-error.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-load-error-'));
const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const server = http.createServer((req, res) => {
  const missing = req.url.startsWith('/missing');
  res.writeHead(missing ? 404 : 200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>' + (missing ? 'Not found' : 'Fixture') + '</title><button id="go">Open report</button><p id="note">' + (missing ? 'NOT-FOUND-BODY ' : 'loaded ') + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  await sleep(600);
  const tabOf = (page) => settings.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url || t.pendingUrl === url), page.url());
  const newest = () => settings.evaluate(async () => (await chrome.tabs.query({})).sort((x, y) => y.id - x.id)[0]);
  const group = (tabIds, groupId) => settings.evaluate((a) => chrome.tabs.group(a.groupId == null ? { tabIds: a.tabIds } : { tabIds: a.tabIds, groupId: a.groupId }), { tabIds, groupId });
  async function open(route, groupId) {
    const page = await browser.newPage();
    if (groupId != null) await group([(await newest()).id], groupId);
    await page.goto(base + route);
    return { page, tab: await tabOf(page) };
  }
  async function agent(query, groupId) {
    const page = await browser.newPage();
    if (groupId != null) await group([(await newest()).id], groupId);
    await page.goto(E('agent.html?' + query));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    const out = await page.evaluate(() => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
    await page.close();
    return out;
  }
  async function claim(key, route, groupId, extra = '') {
    const page = await browser.newPage();
    const id = (await newest()).id;
    if (groupId != null) await group([id], groupId);
    await page.goto(E('agent.html?cmd=open&sessionKey=' + key + extra + '&url=' + encodeURIComponent(base + route)));
    await page.waitForURL(base + route, { timeout: 10000 });
    await page.waitForLoadState('load');
    return { page, tab: { id } };
  }
  const stored = (id) => settings.evaluate(async (sid) => {
    const { openDB, getAllBySession, loadSession, get } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, sid);
      return { text: JSON.stringify(dump.chunks), session: await get(db, 'sessions', sid), steps: await getAllBySession(db, 'steps', sid), tabs: await getAllBySession(db, 'tabs', sid) };
    } finally { db.close(); }
  }, id);

  const seed = await open('/seed');
  const groupId = await group([seed.tab.id]);
  const good = await claim('task-l', '/ok', groupId, '&start=true&agent=aside');
  const idL = (await agent('cmd=status&sessionKey=task-l&agent=aside', groupId)).result.sessionId;
  const bad = await claim('task-l', '/missing', groupId, '&agent=aside');
  const only = await claim('task-l', '/missing-only', groupId, '&agent=aside');
  await sleep(1500);
  const rows = async () => new Map((await stored(idL)).tabs.map((t) => [t.tabId, t]));
  let r = await rows();
  check('a page that loaded is not flagged', !r.get(good.tab.id)?.loadError && !r.get(good.tab.id)?.errorOnly, r.get(good.tab.id));
  check('a 404 page is flagged on its tab, with the status', r.get(bad.tab.id)?.loadError?.status === 404 && Number.isFinite(r.get(bad.tab.id).loadError.at) && r.get(bad.tab.id).errorOnly === true, r.get(bad.tab.id));
  const h = await agent('cmd=health&sessionKey=task-l&agent=aside', groupId);
  const hrow = (id) => (h.result?.tabs || []).find((t) => t.tabId === id);
  check('health: the tab is load_failed, the recording degraded, not failing', h.ok && hrow(bad.tab.id)?.state === 'load_failed' && hrow(good.tab.id)?.state === 'ok' && h.result.state === 'degraded', h.result || h);
  check('health names the problem by tab id and says to check the address', h.ok && h.result.problems.some((p) => p.code === 'load_failed' && p.tabId === bad.tab.id && /address/.test(p.action)) && !/localhost|missing|NOT-FOUND|http/.test(JSON.stringify(h.result)), h.result?.problems);

  // the same tab goes to a page that loads, then to another that does not
  await bad.page.goto(base + '/fine');
  await sleep(1500);
  r = await rows();
  check('a later document that loads clears the flag', !r.get(bad.tab.id)?.loadError && r.get(bad.tab.id)?.errorOnly === false, r.get(bad.tab.id));
  await bad.page.goto(base + '/missing-again');
  await sleep(1500);
  r = await rows();
  check('a failed load after a good one is flagged, but the tab is not error-only', r.get(bad.tab.id)?.loadError?.status === 404 && r.get(bad.tab.id).errorOnly === false, r.get(bad.tab.id));
  check('a tab that only ever failed to load stays error-only', r.get(only.tab.id)?.loadError?.status === 404 && r.get(only.tab.id).errorOnly === true, r.get(only.tab.id));
  await agent('cmd=stop&sessionKey=task-l&agent=aside', groupId);
  await sleep(1200);
  const L = await stored(idL);
  const errs = L.steps.filter((s) => s.kind === 'loaderror');
  check('one loaderror step per failed document, with status and fixed wording', errs.length === 3 && errs.every((s) => s.status === 404 && s.label === 'Page failed to load (404)') && errs.filter((s) => s.tabId === bad.tab.id).length === 2 && errs.filter((s) => s.tabId === only.tab.id).length === 1, errs.map((s) => [s.tabId, s.status, s.label]));
  check('the error page itself is recorded', L.text.includes('NOT-FOUND-BODY'));
  const model = await settings.evaluate(async (sid) => {
    const { openDB, loadSession } = await import('/db.js');
    const { buildSession, isMinorStep } = await import('/core/session.js');
    const db = await openDB();
    try { const m = buildSession(await loadSession(db, sid)); return { minor: m.steps.filter((s) => s.kind === 'loaderror').every(isMinorStep), interactions: m.tabs.map((t) => [t.tabId, t.interactions]) }; } finally { db.close(); }
  }, idL);
  check('a load error is a minor step, never an interaction', model.minor && model.interactions.every(([, n]) => n === 0), model);
  let exp = null;
  for (let i = 0; i < 40 && !(exp && exp.ok); i++) { exp = await agent('cmd=recording.get&sessionKey=task-l&agent=aside&id=' + idL, groupId); if (!exp.ok) await sleep(500); }
  check('the caller can read its recording afterwards', exp.ok, exp);
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'load errors: all checks passed');
process.exit(failed ? 1 : 0);
