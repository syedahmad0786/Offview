// Autopilot idle stop: a recording started with autopilot.idleMinutes stops by itself after that
// long with no activity in any of its tabs, or that long with no open tab left; never because the tab count touched
// zero for a moment. Each recording has its own clock; the person's own recording never stops this way. The agent
// commands take whole minutes, so the test starts the recordings through the worker's own API with a few seconds.
// Usage: node tests/e2e/auto-stop.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-autostop-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><button id="go">Open report</button><p id="note">loaded ' + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const control = await browser.newPage();
  await control.goto(E('settings.html'));
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await sleep(300);
  const sw = (fn, arg) => (browser.serviceWorkers()[0] || worker).evaluate(fn, arg);
  async function open(route) {
    const page = await browser.newPage();
    await page.goto(base + route);
    const tab = await control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url), page.url());
    return { page, tab };
  }
  const IDLE_S = 6;
  const keyed = (key, tabIds, seconds = IDLE_S) => sw(([k, ids, s]) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: ids, startedBy: { agent: 'aside', via: 'page', callerKey: k }, autopilot: { idleMinutes: s / 60 } }), [key, tabIds, seconds]);
  const status = (key) => sw((k) => globalThis.ABX.sessions.status({ callerKey: k }), key);
  const session = (id) => control.evaluate(async (sid) => { const { openDB, get } = await import('/db.js'); const db = await openDB(); try { return await get(db, 'sessions', sid); } finally { db.close(); } }, id);
  const live = async (key) => (await status(key)).recording === true;
  async function until(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(300); } return false; }

  // --- no activity for N: stops; activity keeps it going; each recording has its own clock ---
  const a = await open('/a'), b = await open('/b'), mine = await open('/mine');
  const person = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] } }), mine.tab.id);
  const A = await keyed('task-a', [a.tab.id]), B = await keyed('task-b', [b.tab.id]);
  check('two recordings start with an idle clock, beside the person\'s own', A.recording && B.recording && person.recording && A.autopilot?.idleMinutes > 0, [A, B, person]);
  const t0 = Date.now();
  // A keeps working for about twice the idle time; B does nothing
  let aliveWhileWorking = true;
  while (Date.now() - t0 < IDLE_S * 2000) {
    await a.page.click('#go');
    await sleep(1500);
    if (Date.now() - t0 > IDLE_S * 1000 + 3000 && !(await live('task-a'))) aliveWhileWorking = false;
  }
  check('a recording with activity is still running after twice the idle time', aliveWhileWorking && await live('task-a'));
  check('the recording with no activity stopped by itself meanwhile', !(await live('task-b')));
  const sB = await session(B.sessionId);
  check('its record says it stopped for being idle, and it ended about one idle time after start', sB.stopReason === 'idle' && !!sB.endedAt && sB.endedAt - sB.startedAt >= IDLE_S * 1000 - 500 && sB.endedAt - sB.startedAt < IDLE_S * 1000 + 9000, { reason: sB.stopReason, ms: sB.endedAt - sB.startedAt });
  check('the autopilot settings are kept on the record', sB.autopilot?.idleMinutes > 0 && sB.autopilot.exportVideo === false && sB.autopilot.exportSop === false, sB.autopilot);
  const stoppedA = await until(async () => !(await live('task-a')), IDLE_S * 1000 + 10000);
  await until(async () => (await session(A.sessionId)).stopReason, 5000); // the record is written after the recording left the list
  const sA = await session(A.sessionId);
  check('once its activity ends, the working recording stops too', stoppedA && sA.stopReason === 'idle', sA.stopReason);
  const st = (await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stats' }))).state;
  check('the person\'s own recording never stops by itself', st.recording === true && st.sessionId === person.sessionId, st);

  // --- no open tab left for N: stops; a moment with no tab does not ---
  const c1 = await open('/c1'), d1 = await open('/d1');
  const C = await keyed('task-c', [c1.tab.id], 8), D = await keyed('task-d', [d1.tab.id], 8);
  await sleep(1000);
  const closedAt = Date.now();
  await c1.page.close(); await d1.page.close();
  await sleep(1500);
  // C gets a new tab right away (one tab closed, the next opened); D is left with none
  const c2 = await open('/c2');
  const add = await sw(([k, id]) => globalThis.ABX.sessions.addTabs({ callerKey: k, tabIds: [id] }), ['task-c', c2.tab.id]);
  check('the recording that lost its tab takes a new one', add?.tabs?.[0]?.outcome === 'added', add);
  let cAlive = true;
  while (Date.now() - closedAt < 8000 + 5000) { await c2.page.click('#go'); await sleep(1500); if (!(await live('task-c'))) cAlive = false; }
  check('a moment with no open tab does not stop a recording', cAlive);
  check('a recording with no open tab left for the idle time stopped', !(await live('task-d')));
  const sD = await session(D.sessionId);
  check('it is a complete recording that says why it stopped', sD.stopReason === 'idle' && !!sD.endedAt, sD.stopReason);
  // stop may say what to export; it is on the record before the recording is finalized
  await sw((k) => globalThis.ABX.sessions.stop({ callerKey: k, export: { video: false, sop: true } }), 'task-c');
  const sC = await session(C.sessionId);
  check('stop\'s export option is written on the record, over what start asked for', sC.autopilot?.exportSop === true && sC.autopilot.exportVideo === false && sC.autopilot.idleMinutes > 0 && sC.stopReason === 'agent', sC.autopilot);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop' }));
  await sleep(1500);

  // --- the recording an agent starts without a key has the same clock ---
  const u = await open('/u');
  const U = await sw((id) => globalThis.ABX.recorder.start({ scope: { mode: 'tabs', tabIds: [id] }, startedBy: { agent: 'aside', via: 'page' }, autopilot: { idleMinutes: 5 / 60 } }), u.tab.id);
  check('an unkeyed agent recording starts with autopilot', U.recording === true && U.autopilot?.idleMinutes > 0, U);
  await u.page.click('#go');
  const stoppedU = await until(async () => (await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stats' }))).state.recording === false, 5000 + 12000);
  await sleep(3500);
  const sU = await session(U.sessionId);
  check('it stops by itself when idle, as a complete recording', stoppedU && sU.stopReason === 'idle' && !!sU.endedAt && sU.autopilot?.idleMinutes > 0 && !sU.discardedAt, { stoppedU, reason: sU.stopReason, discarded: sU.discardedAt });

  // --- the clocks are timestamps on disk and the check is an alarm: a worker that dies mid-wait changes nothing ---
  const KILL_S = 14;
  const cdp = await browser.newCDPSession(control);
  await cdp.send('ServiceWorker.enable');
  const kill = async () => {
    await sw(() => { globalThis.__abxOldWorker = true; });
    await cdp.send('ServiceWorker.stopAllWorkers');
  };
  // (1) no page of the recording is left to bring the worker back: its only tab is closed, no extension page is open
  const f = await open('/f');
  const F = await keyed('task-f', [f.tab.id], KILL_S);
  await sleep(1000);
  await f.page.close();
  const fClosedAt = Date.now();
  await sleep(1500);
  await control.goto(base + '/parked');
  await kill();
  await sleep(1500);
  await sleep(Math.max(0, fClosedAt + KILL_S * 1000 + 12000 - Date.now()));
  await control.goto(E('settings.html'));
  const sF = await session(F.sessionId);
  check('with its worker killed and no page left, the recording still stopped one idle time after its last tab closed', sF.stopReason === 'idle' && !!sF.endedAt && sF.endedAt - fClosedAt >= KILL_S * 1000 - 1500 && sF.endedAt - fClosedAt < KILL_S * 1000 + 8000, { reason: sF.stopReason, ms: sF.endedAt && sF.endedAt - fClosedAt });
  check('a new worker did it', await sw(() => globalThis.__abxOldWorker !== true));
  // (2) the activity clock is not restarted by the new worker: keyed and unkeyed
  const g = await open('/g'), w = await open('/w');
  const G = await keyed('task-g', [g.tab.id], KILL_S);
  const W = await sw(([id, s]) => globalThis.ABX.recorder.start({ scope: { mode: 'tabs', tabIds: [id] }, startedBy: { agent: 'aside', via: 'page' }, autopilot: { idleMinutes: s / 60 } }), [w.tab.id, KILL_S]);
  await sleep(1000);
  await g.page.click('#go'); await w.page.click('#go');
  const lastInputAt = Date.now();
  await sleep(8000);
  await kill();
  await sleep(1500);
  check('both recordings are still running after the kill, before their time is up', await live('task-g') && (await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stats' }))).state.recording === true && await sw(() => globalThis.__abxOldWorker !== true));
  await until(async () => !(await live('task-g')) && (await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stats' }))).state.recording === false, KILL_S * 1000 + 6000);
  await sleep(3500);
  const sG = await session(G.sessionId), sW = await session(W.sessionId);
  const within = (x) => x.stopReason === 'idle' && !!x.endedAt && x.endedAt - lastInputAt >= KILL_S * 1000 - 1500 && x.endedAt - lastInputAt < KILL_S * 1000 + 6000;
  check('the keyed recording stopped one idle time after its last input, not after the worker restart', within(sG), { reason: sG.stopReason, ms: sG.endedAt && sG.endedAt - lastInputAt });
  check('so did the recording started without a key', within(sW) && !sW.discardedAt, { reason: sW.stopReason, ms: sW.endedAt && sW.endedAt - lastInputAt });
  // exactly once: nothing stops them a second time, and the worker's log has one idle stop per recording
  await sleep(KILL_S * 1000 + 2000);
  const again = [await session(F.sessionId), await session(G.sessionId), await session(W.sessionId)];
  check('none of them is stopped a second time', again[0].endedAt === sF.endedAt && again[1].endedAt === sG.endedAt && again[2].endedAt === sW.endedAt && again.every((x) => x.stopReason === 'idle' && !x.discardedAt), again.map((x) => [x.endedAt, x.stopReason]));
  const log = (await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'diag.export' }))).entries;
  const idleStops = log.filter((e) => e.type === 'recording.idle').length;
  check('the log has one idle stop for each of the seven recordings that stopped by themselves', idleStops === 7 && log.some((e) => e.type === 'ext.installed'), idleStops);
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'auto-stop: all checks passed');
process.exit(failed ? 1 : 0);
