// regression (browser regression): The test operator closed Aside's window with its X while the Aside process and Offview's
// worker stayed up. The recording's only tab and its window were gone, but no tabs.onRemoved reached the worker: no
// close step, the tab stayed "live", the empty-tab clock never started. Here the worker is made to miss that event for
// one window, which is then removed. The health watchdog, on its own alarm, must find the tab gone, record the close
// as the event would have, and start the empty-tab clock; a tab that is still open is left as it is.
// Usage: node tests/e2e/missed-close.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-missed-close-'));
const ext = path.join(root, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
const swPath = path.join(ext, 'sw.js');
const swText = await fs.readFile(swPath, 'utf8');
const LISTEN = 'chrome.tabs.onRemoved.addListener(onRemoved);';
if (!swText.includes(LISTEN)) throw new Error('sw.js: the tabs.onRemoved listener line was not found');
// the worker does not hear tabs.onRemoved for the tabs named in globalThis.__abxMissRemoved
await fs.writeFile(swPath, swText.replace(LISTEN, 'chrome.tabs.onRemoved.addListener((id, info) => { if (!(globalThis.__abxMissRemoved || []).includes(id)) onRemoved(id, info); });'));

const profile = path.join(root, 'profile');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><button id="go">Go</button><p id="note">loaded ' + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1200) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  await sleep(600);
  const msg = (m) => settings.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const sw = async (fn, arg) => { await msg({ cmd: 'stats' }); return (browser.serviceWorkers()[0] || worker).evaluate(fn, arg); };
  const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(300); } return false; };
  const stored = (id) => settings.evaluate(async (sid) => {
    const { openDB, get, getAllBySession } = await import('/db.js');
    const db = await openDB();
    try { return { session: await get(db, 'sessions', sid), tabs: await getAllBySession(db, 'tabs', sid), steps: await getAllBySession(db, 'steps', sid) }; } finally { db.close(); }
  }, id);
  const registry = async (sid) => ((await settings.evaluate(() => chrome.storage.local.get('abxActiveSessions'))).abxActiveSessions || []).find((a) => a.sessionId === sid);
  const tabByUrl = (url) => settings.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u), url);
  const closes = (rec, tabId) => rec.steps.filter((s) => s.kind === 'close' && s.tabId === tabId).length;

  // the person's tab, in the main window: it stays open throughout
  const stay = await browser.newPage();
  await stay.goto(base + '/stay');
  const stayTab = await tabByUrl(base + '/stay');
  // the task's window with its one tab, as Aside opens it
  const win = await settings.evaluate((url) => chrome.windows.create({ url }), base + '/task');
  await until(async () => (await tabByUrl(base + '/task'))?.status === 'complete', 10000);
  const task = await tabByUrl(base + '/task');
  check('the task window has its tab', !!task && task.windowId === win.id, task);

  // an agent's recording of the task tab (no idle stop, as in the live pass), and the person's own of both tabs
  const agent = await sw((id) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [id], startedBy: { agent: 'aside', via: 'page', callerKey: 'task' } }), task.id);
  const own = await msg({ cmd: 'start', scope: { mode: 'tabs', tabIds: [stayTab.id, task.id] }, via: 'popup' });
  check('both recordings start', !!agent?.sessionId && own?.recording === true, { agent, own });
  await sleep(3000);
  const before = await stored(agent.sessionId);
  check('the task tab is live in the agent\'s recording, its empty-tab clock off', before.tabs.some((t) => t.tabId === task.id && t.status !== 'closed' && !t.closedAt) && !(await registry(agent.sessionId))?.emptySince, before.tabs.map((t) => [t.tabId, t.status]));

  // the window closes and the worker hears nothing of it
  await sw((id) => { globalThis.__abxMissRemoved = [id]; }, task.id);
  await settings.evaluate((id) => chrome.windows.remove(id), win.id);
  const removedAt = Date.now();
  await sleep(1500);
  const missed = await stored(agent.sessionId);
  check('(the worker did miss it: no close step yet, the row still open)', closes(missed, task.id) === 0 && missed.tabs.some((t) => t.tabId === task.id && t.status !== 'closed' && !t.closedAt), { steps: missed.steps.map((s) => s.kind), tabs: missed.tabs.map((t) => [t.tabId, t.status]) });

  // the health alarm runs every 30 s: within one interval (and its ping wait) the tab is closed
  const found = await until(async () => closes(await stored(agent.sessionId), task.id) > 0, 40000);
  const seenMs = Date.now() - removedAt;
  await sleep(1000);
  const after = await stored(agent.sessionId);
  const row = after.tabs.find((t) => t.tabId === task.id);
  check('the watchdog finds the tab gone within its interval and records one close step', found && closes(after, task.id) === 1 && seenMs < 40000, { seenMs, steps: after.steps.map((s) => s.kind) });
  check('the row says closed, as a heard close would', !!row && row.status === 'closed' && Number.isFinite(row.closedAt), row);
  const reg = await registry(agent.sessionId);
  check('the agent\'s empty-tab clock started at the close', !!reg && Number.isFinite(reg.emptySince) && Math.abs(reg.emptySince - row.closedAt) < 5000, reg);
  const pAfter = await stored(own.sessionId);
  check('the person\'s own recording records the close too', closes(pAfter, task.id) === 1 && pAfter.tabs.find((t) => t.tabId === task.id)?.status === 'closed', { steps: pAfter.steps.map((s) => [s.kind, s.tabId]), tabs: pAfter.tabs.map((t) => [t.tabId, t.status]) });
  check('and leaves its open tab as it was', closes(pAfter, stayTab.id) === 0 && pAfter.tabs.find((t) => t.tabId === stayTab.id)?.status !== 'closed', pAfter.tabs.map((t) => [t.tabId, t.status]));
  const h = await msg({ cmd: 'health', sessionId: own.sessionId });
  check('its health lists the open tab and not the gone one', Array.isArray(h?.tabs) && h.tabs.some((t) => t.tabId === stayTab.id) && !h.tabs.some((t) => t.tabId === task.id), h);
  // a later health run finds nothing more to close
  await sw(() => globalThis.ABX.sessions.checkHealth({ repair: false }).then(() => true));
  const again = await stored(agent.sessionId);
  check('a later run of the watchdog adds nothing', closes(again, task.id) === 1 && closes(await stored(own.sessionId), task.id) === 1, again.steps.map((s) => s.kind));
  await msg({ cmd: 'stop', via: 'popup' });
  await sw(() => globalThis.ABX.sessions.stop({ callerKey: 'task' }));
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close().catch(() => {});
  server.close();
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? '\nmissed-close: ' + failed + ' check(s) failed' : '\nmissed-close: all checks passed');
process.exit(failed ? 1 : 0);
