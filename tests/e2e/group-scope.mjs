// Tab group scope (regression slice 1): a recording that covers one tab group. Tabs that join the group are captured
// from then on, a tab that leaves stops, other tabs in the same window are never touched, closed tabs stay
// replayable and the recording survives having no open tab.
// Usage: node tests/e2e/group-scope.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-group-scope-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><p id="note">loaded ' + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const control = await browser.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const state = () => control.evaluate(async () => (await chrome.storage.local.get('afrState')).afrState);
  const data = (id) => control.evaluate(async (sid) => {
    const { openDB, get, getAllBySession, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const session = await get(db, 'sessions', sid);
      const tabs = await getAllBySession(db, 'tabs', sid);
      const dump = await loadSession(db, sid);
      return { session, tabs, text: JSON.stringify(dump.chunks), byTab: Object.fromEntries([...new Set(dump.chunks.map((c) => c.tabId))].map((t) => [t, dump.chunks.filter((c) => c.tabId === t).length])), fulls: dump.chunks.filter((c) => c.events.some((e) => e.type === 2)).map((c) => c.tabId) };
    } finally { db.close(); }
  }, id);
  async function waitFor(fn, label, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(100); }
    throw new Error('Timed out waiting for ' + label);
  }
  async function open(route) {
    const page = await browser.newPage();
    await page.goto(base + route);
    const tab = await control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url), page.url());
    return { page, tab };
  }
  const say = (p, text) => p.page.locator('#note').evaluate((el, t) => { el.textContent = t; }, text);
  const group = (tabIds, groupId) => control.evaluate((a) => chrome.tabs.group(a.groupId == null ? { tabIds: a.tabIds } : { tabIds: a.tabIds, groupId: a.groupId }), { tabIds, groupId });
  const ungroup = (tabIds) => control.evaluate((ids) => chrome.tabs.ungroup(ids), tabIds);
  const has = async (id, text) => (await data(id)).text.includes(text);

  const perms = await control.evaluate(() => chrome.runtime.getManifest().permissions);
  check('the manifest asks for tabGroups', perms.includes('tabGroups'));

  const noGroup = await send({ cmd: 'start', scope: { mode: 'group' } });
  check('group scope without a group is refused in plain words', noGroup && noGroup.ok === false && noGroup.code === 'no-group' && /tab group/.test(noGroup.error) && !(await state())?.recording, JSON.stringify(noGroup));

  const a = await open('/a'), b = await open('/b'), other = await open('/other');
  const self = await control.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  // like an agent task: its own extension page sits in the same group as its work tabs
  const groupId = await group([self, a.tab.id, b.tab.id]);
  const started = await send({ cmd: 'start', scope: { mode: 'group', groupId } });
  assert.equal(started.recording, true, JSON.stringify(started));
  const id = started.sessionId;
  check('start reports the group scope', started.scope.mode === 'group' && started.scope.groupId === groupId, JSON.stringify(started.scope));
  await say(a, 'A-IN-GROUP'); await say(b, 'B-IN-GROUP'); await say(other, 'OTHER-NEVER');
  await waitFor(async () => (await has(id, 'A-IN-GROUP')) && (await has(id, 'B-IN-GROUP')), 'both group tabs recorded');
  check('the tabs of the group are recorded', true);

  // a tab that joins later: nothing from before it joined
  const c = await open('/c');
  await say(c, 'C-BEFORE-JOIN');
  await sleep(400);
  await say(c, 'C-AT-JOIN');
  await group([c.tab.id], groupId);
  await waitFor(async () => (await data(id)).byTab[c.tab.id] > 0, 'joined tab recorded');
  await say(c, 'C-AFTER-JOIN');
  await waitFor(() => has(id, 'C-AFTER-JOIN'), 'joined tab edits');
  check('a tab that joins the group is recorded from then on', !(await has(id, 'C-BEFORE-JOIN')));

  // a tab that leaves: nothing after it left
  await say(b, 'B-LAST-IN-GROUP');
  await waitFor(() => has(id, 'B-LAST-IN-GROUP'), 'b last edit');
  await ungroup([b.tab.id]);
  await sleep(500);
  await say(b, 'B-AFTER-LEAVE');
  await b.page.goto(base + '/b2');
  await say(b, 'B-AFTER-LEAVE-NAV');
  await sleep(1500);
  check('a tab that leaves the group stops being recorded', !(await has(id, 'B-AFTER-LEAVE')));

  // closed tabs: the recording goes on, and with no open tab left it still goes on
  await say(a, 'A-BEFORE-CLOSE');
  await waitFor(() => has(id, 'A-BEFORE-CLOSE'), 'a last edit');
  await a.page.close(); await c.page.close();
  await sleep(1500);
  const afterClose = await state();
  check('the recording survives every group tab closing', afterClose.recording === true && afterClose.sessionId === id && !afterClose.error, JSON.stringify({ recording: afterClose.recording, error: afterClose.error }));
  const d = await open('/d');
  await group([d.tab.id], groupId);
  await say(d, 'D-JOINED-EMPTY-GROUP');
  await waitFor(() => has(id, 'D-JOINED-EMPTY-GROUP'), 'tab joining an emptied group', 10000);
  check('a tab that joins after the others closed is recorded', true);

  // a new tab opened straight into the group and loaded there
  const e = await browser.newPage();
  const eTab = await control.evaluate(async () => (await chrome.tabs.query({})).sort((x, y) => y.id - x.id)[0]);
  await group([eTab.id], groupId);
  await e.goto(base + '/e');
  await e.locator('#note').evaluate((el) => { el.textContent = 'E-OPENED-IN-GROUP'; });
  await waitFor(() => has(id, 'E-OPENED-IN-GROUP'), 'tab opened in the group');
  check('a tab opened inside the group is recorded when it loads', true);

  const stopped = await send({ cmd: 'stop', openViewer: false });
  assert.equal(stopped.recording, false);
  await sleep(800);
  const end = await data(id);
  const row = (t) => end.tabs.find((x) => x.tabId === t);
  check('other tabs in the same window were never recorded', !end.text.includes('OTHER-NEVER') && !row(other.tab.id) && !end.byTab[other.tab.id], JSON.stringify(end.byTab));
  check('nothing from outside membership was stored', !end.text.includes('B-AFTER-LEAVE') && !end.text.includes('C-BEFORE-JOIN'));
  check('closed tabs stay replayable', ['A-IN-GROUP', 'A-BEFORE-CLOSE', 'C-AFTER-JOIN'].every((t) => end.text.includes(t)) && end.fulls.includes(a.tab.id) && end.fulls.includes(c.tab.id) && row(a.tab.id)?.status === 'closed', JSON.stringify({ a: row(a.tab.id)?.status, fulls: [...new Set(end.fulls)] }));
  check('the stored recording keeps its group scope', end.session.scope.mode === 'group' && end.session.scope.groupId === groupId);

  // Studio opens the recording and shows the closed tab's lane
  const viewer = await browser.newPage();
  const errors = [];
  viewer.on('pageerror', (err) => errors.push(String(err)));
  await viewer.goto(new URL('/viewer.html?session=' + encodeURIComponent(id), worker.url()).href);
  await viewer.waitForFunction(() => document.querySelectorAll('iframe').length > 0 || document.querySelector('[data-tab-id], .tile, .lane'), null, { timeout: 15000 }).catch(() => {});
  await sleep(1500);
  check('Studio opens the group recording without errors', !errors.length, errors.join(' | '));
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'group scope: all checks passed');
process.exit(failed ? 1 : 0);
