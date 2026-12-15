import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ext = fileURLToPath(new URL('../../extension', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const display = ':' + (80 + Math.floor(Math.random() * 100));
const xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-durability-'));
let ctx, failed = 0, passed = 0;
function check(name, ok, detail) {
  if (ok) passed++; else failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + JSON.stringify(detail) : ''));
}

try {
  await sleep(700);
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: false, viewport: null, env: { ...process.env, DISPLAY: display },
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--use-fake-ui-for-media-stream',
      '--auto-select-desktop-capture-source=Entire screen', '--disable-background-timer-throttling'],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const base = 'chrome-extension://' + new URL(sw.url()).host;
  const ctl = await ctx.newPage();
  await ctl.goto(base + '/library.html');
  const cmd = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  await ctx.addInitScript(() => {
    if (location.pathname !== '/capture.html') return;
    const event = chrome.storage.onChanged;
    const add = event.addListener.bind(event);
    event.addListener = (fn) => add((changes, area) => {
      if (!window.holdCapture || !changes.afrState) fn(changes, area);
    });
  });
  const stored = (id) => ctl.evaluate(async (id) => {
    const { openScreenDB } = await import('./screen/store.js');
    const db = await openScreenDB();
    const tx = db.transaction(['lanes', 'gops']);
    const get = (k) => new Promise((resolve, reject) => {
      const req = tx.objectStore(k).index('session').getAll(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const [lanes, gops] = await Promise.all([get('lanes'), get('gops')]);
    db.close();
    return { lanes, gops: gops.map((g) => ({ laneId: g.laneId, n: g.n, bytes: g.data.byteLength })) };
  }, id);
  async function start() {
    const st = await cmd({ cmd: 'start' });
    if (!st.sessionId) throw new Error(JSON.stringify(st));
    const opening = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('capture.html') });
    await cmd({ cmd: 'screen.open', add: false });
    const cap = await opening;
    await cap.locator('#add-screen:enabled').waitFor();
    return { cap, sid: st.sessionId };
  }
  async function add(cap, hook = {}) {
    await cap.bringToFront();
    const worker = cap.waitForEvent('worker', { timeout: 10000 }).catch(() => null);
    const laneId = await cap.evaluate(async (hook) => {
      window.__abxTestHooks = hook;
      await window.__abxCapture.addSource('monitor');
      return [...window.__abxCapture.sources.keys()].at(-1);
    }, hook);
    const encoder = await worker;
    if (!encoder) throw new Error('No encoder started: ' + await cap.locator('#msg').textContent());
    await cap.waitForFunction((id) => window.__abxCapture.sources.get(id)?.state === 'live', laneId, { timeout: 10000 });
    return { laneId, worker: encoder };
  }
  async function stopLane(cap, laneId) {
    await cap.locator(`[data-lane="${laneId}"] [data-stop]`).click();
    await cap.waitForFunction((id) => window.__abxCapture.sources.get(id)?.state === 'ended', laneId);
    return [await cap.locator(`[data-lane="${laneId}"] .cp-meta`).textContent(), await cap.locator('#msg').textContent()];
  }
  async function stop(cap) {
    const close = cap.waitForEvent('close');
    await cmd({ cmd: 'stop' });
    await close;
  }

  const migration = await ctl.evaluate(async () => {
    const { openScreenDB, getLane, getGop } = await import('./screen/store.js');
    const name = 'abxScreen-v1-check';
    const v1 = await new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        const lanes = db.createObjectStore('lanes', { keyPath: ['sessionId', 'laneId'] });
        const gops = db.createObjectStore('gops', { keyPath: ['sessionId', 'laneId', 't0'] });
        for (const store of [lanes, gops]) store.createIndex('session', 'sessionId');
        lanes.put({ sessionId: 'old', laneId: -1, frames: 1, bytes: 1 });
        gops.put({ sessionId: 'old', laneId: -1, t0: 10, n: 1, data: new Uint8Array([42]) });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    v1.close();
    const open = indexedDB.open;
    indexedDB.open = (dbName, version) => open.call(indexedDB, dbName === 'abxScreen' ? name : dbName, version);
    try {
      const db = await openScreenDB();
      const lane = await getLane(db, 'old', -1), gop = await getGop(db, 'old', -1, 10);
      const result = { version: db.version, gone: db.objectStoreNames.contains('gone'), frames: lane.frames, data: gop.data[0] };
      db.close();
      return result;
    } finally {
      indexedDB.open = open;
      indexedDB.deleteDatabase(name);
    }
  });
  check('the v1 screen database upgrades without losing its lane or GOP', migration.version === 2 && migration.gone && migration.frames === 1 && migration.data === 42, migration);

  {
    const { cap, sid } = await start();
    const { laneId } = await add(cap, { failWrites: true });
    await sleep(1200);
    const messages = await stopLane(cap, laneId);
    const { lanes, gops } = await stored(sid);
    const lane = lanes.find((l) => l.laneId === laneId);
    const diag = await cmd({ cmd: 'diag.export' });
    const saved = diag.entries.some((e) => e.type === 'screen.save_failed' && e.laneId === laneId);
    check('failed GOP writes keep committed totals and report failure in the row, window and diagnostics',
      lane && (lane.partial || (!lane.frames && !lane.bytes)) && lane.endReason === 'save failed' &&
      lane.frames === gops.reduce((n, g) => n + g.n, 0) && lane.bytes === gops.reduce((n, g) => n + g.bytes, 0) &&
      messages.every((m) => /could not be saved|partly saved/.test(m)) && saved,
      { frames: lane?.frames, bytes: lane?.bytes, endReason: lane?.endReason, gops, messages, diag: saved });

    const clean = await add(cap);
    await sleep(1200);
    const normal = await stopLane(cap, clean.laneId);
    const data = await stored(sid);
    const l = data.lanes.find((l) => l.laneId === clean.laneId);
    const gs = data.gops.filter((g) => g.laneId === clean.laneId);
    check('normal stop reports saved and lane totals match committed GOP records',
      l?.frames > 0 && l.gops === gs.length && l.frames === gs.reduce((n, g) => n + g.n, 0) &&
      l.bytes === gs.reduce((n, g) => n + g.bytes, 0) && normal.every((m) => /Screen video saved/.test(m)),
      { frames: l?.frames, bytes: l?.bytes, gops: gs.length, messages: normal });

    const partial = await add(cap);
    await cap.waitForFunction((id) => window.__abxCapture.sources.get(id)?.stats.frames > 0, partial.laneId);
    await partial.worker.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const req = put.apply(this, args);
        if (this.name === 'gops') req.addEventListener('success', () => this.transaction.abort());
        return req;
      };
    });
    const partialMessages = await stopLane(cap, partial.laneId);
    const partialData = await stored(sid);
    const partialLane = partialData.lanes.find((l) => l.laneId === partial.laneId);
    const partialGops = partialData.gops.filter((g) => g.laneId === partial.laneId);
    check('aborting a GOP transaction after its put succeeds preserves only the previously committed video',
      partialLane?.partial && partialLane.endReason === 'save failed' && partialLane.frames > 0 && partialLane.gops === partialGops.length &&
      partialLane.frames === partialGops.reduce((n, g) => n + g.n, 0) && partialLane.bytes === partialGops.reduce((n, g) => n + g.bytes, 0) &&
      partialMessages.every((m) => /partly saved/.test(m)), { frames: partialLane?.frames, failures: partialLane?.saveFailures, messages: partialMessages });

    const metadata = await add(cap, { failLane: true });
    const metadataMessages = await stopLane(cap, metadata.laneId);
    const metadataLane = (await stored(sid)).lanes.find((l) => l.laneId === metadata.laneId);
    const metadataDiag = (await cmd({ cmd: 'diag.export' })).entries;
    check('a final lane write failure is recorded and never shows an unqualified saved message',
      metadataLane?.state === 'ended' && metadataLane.endReason === 'save failed' && metadataLane.saveFailures > 0 &&
      metadataMessages.every((m) => /could not be saved|partly saved/.test(m)) &&
      metadataDiag.some((e) => e.type === 'screen.save_failed' && e.laneId === metadata.laneId),
      { state: metadataLane?.state, failures: metadataLane?.saveFailures, messages: metadataMessages });

    const read = await add(cap);
    await read.worker.evaluate(() => {
      ReadableStreamDefaultReader.prototype.read = () => Promise.reject(new Error('test read failure'));
    });
    await cap.waitForFunction((id) => window.__abxCapture.sources.get(id)?.state === 'ended', read.laneId);
    const cleanup = await cap.evaluate((id) => ({
      track: window.__abxCapture.sources.get(id).track.readyState,
      starting: document.querySelector('#list').textContent.includes('Starting…'),
    }), read.laneId);
    check('encoder read failure releases its media track and leaves no Starting row', cleanup.track === 'ended' && !cleanup.starting, cleanup);

    const setup = await cap.evaluate(async () => {
      const original = window.MediaStreamTrackProcessor;
      window.MediaStreamTrackProcessor = class { constructor() { throw new Error('test setup failure'); } };
      await window.__abxCapture.addSource('monitor');
      window.MediaStreamTrackProcessor = original;
      return { row: document.querySelector('#list').textContent, message: document.querySelector('#msg').textContent };
    });
    check('synchronous setup failure removes the Starting row', !setup.row.includes('Starting…') && /test setup failure/.test(setup.message));
    await stop(cap);
    await sw.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (stores, mode) {
        if (this.name === 'abxScreen' && mode === 'readwrite') throw new Error('test screen purge failure');
        return transaction.apply(this, arguments);
      };
      self.restoreTransactions = () => { IDBDatabase.prototype.transaction = transaction; };
    });
    const rejected = await cmd({ cmd: 'session.delete', id: sid });
    await sw.evaluate(() => self.restoreTransactions());
    const listed = (await cmd({ cmd: 'sessions' })).some((s) => s.id === sid);
    check('a rejected screen purge fails Delete and leaves the recording listed', /test screen purge failure/.test(rejected.error) && listed, { rejected, listed });
  }

  {
    const { cap, sid } = await start();
    const { laneId } = await add(cap);
    await cap.evaluate(() => { window.holdCapture = true; });
    await cmd({ cmd: 'stop' });
    const trackBefore = await cap.evaluate((id) => window.__abxCapture.sources.get(id).track.readyState, laneId);
    const result = await cmd({ cmd: 'session.delete', id: sid });
    const immediate = await stored(sid);
    const fenced = await ctl.evaluate(async ({ sid, laneId }) => {
      const { openScreenDB, putLane, putGop } = await import('./screen/store.js');
      const db = await openScreenDB();
      try {
        const lane = { sessionId: sid, laneId, state: 'live' };
        const writes = await Promise.all([putLane(db, lane), putGop(db, { ...lane, t0: Date.now(), data: new Uint8Array([1]) }, lane)]);
        return writes.every((r) => r?.gone);
      } finally { db.close(); }
    }, { sid, laneId });
    await sleep(5200);
    const late = await stored(sid);
    const row = await cap.evaluate((id) => ({
      state: window.__abxCapture.sources.get(id).state,
      track: window.__abxCapture.sources.get(id).track.readyState,
      text: document.querySelector(`[data-lane="${id}"] .cp-meta`).textContent,
    }), laneId);
    check('Delete purges a still-capturing session and fences late writes',
      !result.error && trackBefore === 'live' && fenced && !immediate.lanes.length && !immediate.gops.length &&
      !late.lanes.length && !late.gops.length && row.state === 'ended' && row.track === 'ended' && /recording deleted/.test(row.text),
      { result, trackBefore, fenced, immediate: immediate.gops.length, late: late.gops.length, row });
    await cap.close({ runBeforeUnload: false });
  }

  {
    const { cap, sid } = await start();
    await add(cap);
    await cap.evaluate(() => {
      for (const s of window.__abxCapture.sources.values()) s.worker.postMessage = () => {};
    });
    const before = (await stored(sid)).lanes[0];
    await cap.close({ runBeforeUnload: false });
    const mark = await cmd({ cmd: 'screen.mark' });
    const list = await cmd({ cmd: 'screen.list', sessionId: sid });
    const endings = await ctl.evaluate(async (sid) => {
      const { openDB, getAllBySession } = await import('./db.js');
      const db = await openDB();
      const steps = await getAllBySession(db, 'steps', sid);
      db.close();
      return steps.filter((s) => s.kind === 'screen-end');
    }, sid);
    const lane = list.lanes[0];
    check('abrupt capture close reconciles the lane and routes markers to lane zero',
      // the window can still end the lane itself as it closes ('sharing stopped'); either way it is ended once, with one end step
      before.state === 'live' && lane?.state === 'ended' &&
      (lane.endReason === 'interrupted' ? lane.endedAt === (lane.lastFrameAt || lane.startedAt) : lane.endReason === 'sharing stopped') && mark.laneId === 0 &&
      endings.length === 1 && endings[0].ts === lane.endedAt && endings[0].tabId === lane.laneId,
      { state: lane?.state, endReason: lane?.endReason, laneId: mark.laneId, endingSteps: endings.length });
    await cmd({ cmd: 'stop' });
  }
} catch (e) {
  check('screen durability e2e completed', false, String(e.stack || e));
} finally {
  if (ctx) await ctx.close();
  xvfb.kill();
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log(`\n${passed}/${passed + failed} checks passed`);
process.exitCode = failed ? 1 : 0;
