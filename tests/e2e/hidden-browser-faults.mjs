// A hidden browser that cannot save: what was lost is said, a full disk is named, and what Stop confirmed survives.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { extensionURL, openBrowser, workerURL } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { activeTasks, lockProfile, profileFolder, taskRoot } from '../../agent/tasks.mjs';
import { endLibrary, libraryRoot, lockLibrary, savedRecord } from '../../agent/library.mjs';
import { poll } from './agent-video-browser.mjs';
import { useDoor } from './inside-door.mjs';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[key];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
if (process.platform === 'win32') restrictToUser(dir, { folder: true });
process.env.OFFVIEW_AGENT_DIR = dir;
const root = taskRoot(dir);
fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
const door = useDoor(dir);
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<button style="width:120px;height:80px" onclick="this.textContent=\'confirmed\'">Test</button>');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;
const cli = async (args, token) => JSON.parse((await promisify(execFile)(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser'],
  { timeout: 70000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } })).stdout);

async function run(browser, name, fault) {
  const folder = profileFolder(root, name);
  const first = await openBrowser({ root, folder, browser });
  try {
    await connectWorker(first, dir);
    const settings = await extensionPage(first, 'settings.html');
    await settings.evaluate("chrome.runtime.sendMessage({cmd:'agent.consent',set:{enabled:true}})");
  } finally { await first.close(); }
  const start = await cli(['start', name, '--profile', name]);
  const driver = await chromium.connectOverCDP(start.address);
  const own = await chromium.connectOverCDP(await door(activeTasks(root)[0].task.pid));
  const worker = own.contexts()[0].serviceWorkers().find(w => w.url() === workerURL);
  try {
    const page = driver.contexts()[0].pages()[0];
    await page.goto(site + '/first');
    await delay(1500);
    await fault({ start, page, worker, own: own.contexts()[0] });
    console.log(name + ':', first.browser.version);
  } finally {
    await own.close().catch(() => {});
    await driver.close().catch(() => {});
    if (activeTasks(root).length) await cli(['stop', start.id], start.token).catch(() => {});
    await poll(() => { lockProfile(folder)(); return true; }, 'keeper exit', 40000);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}
// Every save of page events fails with this error until it is lifted.
const failSaves = (worker, name) => worker.evaluate(name => {
  const put = IDBObjectStore.prototype.put, add = IDBObjectStore.prototype.add;
  const fail = original => function (...args) {
    if (this.name === 'chunks2') throw new DOMException('made-up failure', name);
    return original.apply(this, args);
  };
  IDBObjectStore.prototype.put = fail(put);
  IDBObjectStore.prototype.add = fail(add);
  globalThis.liftFault = () => Object.assign(IDBObjectStore.prototype, { put, add });
}, name);

async function lostSave({ start, page, worker }) {
  await failSaves(worker, 'UnknownError');
  await page.click('button');
  await delay(1500);
  await page.goto(site + '/second');
  await delay(500);
  await worker.evaluate(() => globalThis.liftFault());
  await page.reload();
  await delay(1500);
  const stopped = await cli(['stop', start.id], start.token);
  assert.equal(stopped.state, 'saved', 'the library confirmed the recording');
  assert.equal(stopped.gap?.reason, 'write_failed', 'the events lost with the page are named');
  assert.match(stopped.gap.note, /could not be saved/);
}

async function savedLater({ start, page, worker }) {
  await failSaves(worker, 'UnknownError');
  await page.click('button');
  await delay(1500);
  await worker.evaluate(() => globalThis.liftFault());
  await delay(6000);
  const stopped = await cli(['stop', start.id], start.token);
  assert.equal(stopped.state, 'saved', 'the library confirmed the recording');
  assert.equal(stopped.gap, undefined, 'a save that worked on a later try is no gap');
}

async function fullDisk({ start, page, worker }) {
  await failSaves(worker, 'QuotaExceededError');
  await page.click('button');
  await poll(() => activeTasks(root)[0]?.task.state !== 'recording', 'the recording ends', 40000);
  await poll(() => { lockProfile(activeTasks(root)[0].folder)(); return true; }, 'keeper exit', 40000);
  const status = await cli(['status']);
  const [report] = status.recovered;
  assert.equal(report.id, start.id);
  assert.equal(report.gap.reason, 'storage_full');
  assert.match(report.gap.note, /Storage is full/);
}

// The recording ended and was confirmed, and then its result could not be written down.
async function blockedResult({ start, page }) {
  await page.click('button');
  const { folder, task } = activeTasks(root)[0];
  const result = path.join(folder, task.instance + '.json');
  fs.mkdirSync(path.join(result, 'x'), { recursive: true });
  const stopping = cli(['stop', start.id], start.token).catch(error => error);
  await poll(() => { lockProfile(folder)(); return true; }, 'keeper exit', 40000);
  fs.rmSync(result, { recursive: true });
  await stopping;
  const status = await cli(['status']);
  assert.ok(![status, status.recovered].some(s => JSON.stringify(s)?.includes('interrupted')), 'a recording that ended well is not called interrupted');
  assert.equal(activeTasks(root).length, 0);
}

// What the crash journal holds when Stop has answered, before the browser gets to close.
async function journal({ start, page, worker, own }) {
  // the journal's own timer comes too late, as it does when the browser is killed within two seconds
  await worker.evaluate(() => {
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 2000 ? 60000 : ms, ...args);
  });
  await delay(2500);
  await page.click('button');
  await delay(1500);
  const stopped = await cli(['stop', start.id, '--keep-open'], start.token);
  assert.equal(stopped.state, 'saved', 'the library confirmed the recording');
  const kept = savedRecord(dir, start.id);
  assert.ok(kept, 'the library has the recording when Stop answers');
  assert.ok(kept.endedAt || kept.saved, 'the end is kept before the browser can be closed');
}

try {
  for (const browser of [process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable', process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath()]) {
    if (!fs.existsSync(browser)) {
      console.log('Not run: browser not installed at', browser);
      continue;
    }
    const failed = [], only = process.argv[2];
    for (const [name, fault] of Object.entries({ 'Lost save': lostSave, 'Saved later': savedLater, 'Full disk': fullDisk, 'Blocked result': blockedResult, 'Crash journal': journal })) {
      if (only && name !== only) continue;
      try { await run(browser, name, fault); } catch (error) { failed.push(name + ': ' + error.message.split('\n')[0]); }
    }
    assert.deepEqual(failed, []);
  }
  // Stop's recordings are kept by the library, which stays ready for 20 seconds after its last work and then closes.
  // Its lock is free only once its browser has closed; until then Windows does not let this folder be removed.
  await poll(() => { lockLibrary(libraryRoot(dir))(); return true; }, 'the library to leave by itself after the last recording', 40000);
} finally {
  server.close();
  server.closeAllConnections();
  await endLibrary(dir).catch(error => console.error('The library did not end:', error.message));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
