import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { START, makeLongFixture } from '../../perf/long-fixture.mjs';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-durability-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Recorder fixture</title><p id="note">Fixture loaded</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://localhost:${server.address().port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const launch = () => chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1920,1080', '--screen-info={0,0 1920x1080}', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let browser, worker, control;
async function boot() {
  browser = await launch();
  worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  control = await browser.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
}
await boot();
const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const sw = (fn, arg) => worker.evaluate(fn, arg);
const state = () => control.evaluate(async () => (await chrome.storage.local.get('afrState')).afrState);
const settings = (opts) => control.evaluate(async (overrides) => {
  await chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {}, ...overrides } });
}, opts);
const data = (id) => control.evaluate(async (sid) => {
  const { openDB, get, getAllBySession, loadSession } = await import('/db.js');
  const db = await openDB();
  try {
    const session = await get(db, 'sessions', sid);
    const rows = {};
    for (const store of ['chunks', 'chunks2', 'steps', 'tabs', 'blobs', 'replayPages']) rows[store] = await getAllBySession(db, store, sid);
    return { session, rows, dump: session ? await loadSession(db, sid) : null };
  } finally { db.close(); }
}, id);
async function waitFor(fn, label, ms = 6500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await sleep(75);
  }
  throw new Error('Timed out waiting for ' + label);
}
async function open(route) {
  const page = await browser.newPage();
  await page.goto(base + route);
  const tab = await control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url), page.url());
  return { page, tab };
}
async function start(scope) {
  const response = await send({ cmd: 'start', scope });
  assert.equal(response.recording, true, JSON.stringify(response));
  return response.sessionId;
}
async function startOne(route, opts) {
  await settings(opts);
  const { page, tab } = await open(route);
  const id = await start({ mode: 'tab', tabIds: [tab.id] });
  await waitFor(async () => (await data(id)).rows.chunks2.length, 'initial snapshot');
  return { page, tab, id };
}
const contains = async (id, text) => JSON.stringify((await data(id)).dump?.chunks).includes(text);
const change = (page, value) => page.locator('#note').evaluate((el, text) => { el.textContent = text; }, value);
const synthetic = (tabId, id, messages, timeout = 650) => control.evaluate(async (args) => {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: args.tabId },
    args: [args],
    func: ({ id, messages, timeout }) => new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: 'abx' });
      const received = [];
      port.onMessage.addListener((message) => received.push(message.type));
      for (const msg of messages) {
        const now = Date.now();
        port.postMessage({
          type: 'batch', sessionId: id, pageId: 'synthetic', url: location.href, title: document.title,
          t0: now, t1: now + 100, n: 1, json: JSON.stringify([{ type: 5, timestamp: now, data: {} }]),
          ...msg,
        });
      }
      setTimeout(() => { port.disconnect(); resolve(received); }, timeout);
    }),
  });
  return result.result;
}, { tabId, id, messages, timeout });

async function blockCompression() {
  await sw(() => {
    const original = globalThis.CompressionStream;
    const fault = globalThis.abxFault = { hit: false };
    const gate = new Promise((resolve) => { fault.release = resolve; });
    fault.reset = () => { globalThis.CompressionStream = original; fault.release(); };
    globalThis.CompressionStream = class extends TransformStream {
      constructor(format) {
        super({ async transform(bytes, controller) {
          fault.hit = true;
          await gate;
          const input = new Blob([bytes]).stream().pipeThrough(new original(format));
          controller.enqueue(new Uint8Array(await new Response(input).arrayBuffer()));
        } });
        globalThis.CompressionStream = original;
      }
    };
  });
  return () => sw(() => globalThis.abxFault.reset());
}
async function faultWrites(mode, sessionId = null) {
  await sw(([kind, sid]) => {
    const write = IDBObjectStore.prototype.put;
    const error = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'error');
    const quota = new WeakSet();
    const fault = globalThis.abxFault = { chunk: 0, end: 0 };
    fault.reset = () => {
      IDBObjectStore.prototype.put = write;
      Object.defineProperty(IDBTransaction.prototype, 'error', error);
    };
    Object.defineProperty(IDBTransaction.prototype, 'error', { ...error, get() {
      return quota.has(this) ? new DOMException('Synthetic quota fault', 'QuotaExceededError') : error.get.call(this);
    } });
    IDBObjectStore.prototype.put = function (value) {
      const req = write.call(this, value);
      if (this.name === 'chunks2' && kind !== 'end' && !fault.chunk++) {
        if (kind === 'retry') this.add(value);
        else { quota.add(this.transaction); this.transaction.abort(); }
      } else if (this.name === 'sessions' && value.endedAt && (!sid || value.id === sid) && kind !== 'retry' && !fault.end++) {
        quota.add(this.transaction);
        this.transaction.abort();
      }
      return req;
    };
  }, [mode, sessionId]);
  return () => sw(() => globalThis.abxFault.reset());
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('PASS', name); }
  catch (e) { failed++; console.error('FAIL', name, e.stack || e); }
  finally {
    await sw(() => { globalThis.abxFault?.reset(); delete globalThis.abxFault; }).catch(() => {});
    if ((await state())?.recording) await send({ cmd: 'stop' });
    const pages = browser.pages().filter((page) => page !== control && page.url().startsWith(base));
    await Promise.all(pages.map((page) => page.close()));
  }
}

try {
  await test('All tabs and This window arm with no eligible tab and capture the first web page', async () => {
    await settings();
    const windowId = await control.evaluate(async () => (await chrome.tabs.getCurrent()).windowId);
    for (const scope of [{ mode: 'all' }, { mode: 'window', windowId }]) {
      const id = await start(scope);
      assert.equal((await data(id)).rows.chunks2.length, 0);
      const { page, tab } = await open('/armed-' + scope.mode);
      await waitFor(async () => (await data(id)).rows.chunks2.some((c) => c.tabId === tab.id), 'newly opened web page');
      await send({ cmd: 'stop' });
      await page.close();
    }
  });

  await test('delete fences an admitted compressed batch and every child store', async () => {
    const { tab, id } = await startOne('/delete');
    const release = await blockCompression();
    const pending = synthetic(tab.id, id, [{
      seq: 0, title: 'Uncommitted changed tab title',
      steps: [{ kind: 'click', label: 'Uncommitted step', ts: Date.now() }],
      blobs: [{ hash: 'uncommitted-test-hash', text: 'Uncommitted blob' }],
    }], 4000);
    await waitFor(() => sw(() => globalThis.abxFault.hit), 'compression admission');
    await send({ cmd: 'stop' });
    const deleted = await send({ cmd: 'session.delete', id });
    assert.equal(deleted.error, undefined, JSON.stringify(deleted));
    await release();
    await pending;
    const after = await data(id);
    assert.equal(after.session, undefined);
    assert.deepEqual(Object.values(after.rows).map((rows) => rows.length), [0, 0, 0, 0, 0, 0]);
  });

  await test('Balanced Stop drains buffered mutations before disconnect', async () => {
    const { page, id } = await startOne('/balanced', { quality: 'balanced' });
    await page.bringToFront();
    await sleep(5600);
    await change(page, 'Balanced final DOM update');
    await send({ cmd: 'stop' });
    assert.equal(await contains(id, 'Balanced final DOM update'), true);
  });

  await test('Balanced pagehide drains mutations before a document navigates away', async () => {
    const { page, id } = await startOne('/pagehide', { quality: 'balanced' });
    await page.bringToFront();
    await sleep(5600);
    await change(page, 'Balanced pagehide DOM update');
    await page.goto(base + '/after-pagehide');
    await waitFor(() => contains(id, 'Balanced pagehide DOM update'), 'pagehide mutation');
  });

  await test('Full retries a transaction abort without a port disconnect', async () => {
    const { page, id } = await startOne('/retry');
    await faultWrites('retry');
    await change(page, 'Full transient DOM update');
    await waitFor(() => sw(() => globalThis.abxFault.chunk > 0), 'first put');
    await send({ cmd: 'stop' });
    assert.equal(await contains(id, 'Full transient DOM update'), true);
  });

  await test('concurrent duplicates are not ACKed on abort and are ACKed on commit', async () => {
    const { tab, id } = await startOne('/ack');
    const release = await faultWrites('retry');
    const batch = { seq: 0 };
    assert.equal((await synthetic(tab.id, id, [batch, batch])).includes('ack'), false);
    assert.equal((await data(id)).rows.chunks2.some((c) => c.pageId === 'synthetic'), false);
    await release();
    const received = await synthetic(tab.id, id, [batch, batch]);
    assert.equal(received.filter((type) => type === 'ack').length, 2);
    assert.equal((await data(id)).rows.chunks2.filter((c) => c.pageId === 'synthetic').length, 1);
  });

  await test('quota on a chunk and Stop metadata clears REC and leaves a recovery marker', async () => {
    const { page, id } = await startOne('/quota');
    const saved = (await data(id)).rows;
    const snapshot = saved.chunks2.find((c) => c.checkpoint != null);
    assert.ok(snapshot, 'the captured initial full snapshot has a real checkpoint');
    assert.equal((await data(id)).session.sourceRevision, undefined);
    assert.equal(saved.replayPages[0].firstFull, snapshot.checkpoint);
    // only this recording's end write fails (an open viewer of an earlier recording also updates its own row)
    const release = await faultWrites('quota', id);
    await change(page, 'Quota fixture change');
    await waitFor(() => sw(() => globalThis.abxFault.end > 0), 'quota during Stop');
    assert.equal((await state()).recording, false);
    assert.match((await state()).error, /storage is full/i);
    await waitFor(() => sw(async () => await chrome.action.getBadgeText({}) !== 'REC'), 'badge update');
    assert.equal((await data(id)).session.endedAt, null);
    const exists = await control.evaluate(async (sid) => !!(await chrome.storage.local.get(`abxEnd-${sid}`))[`abxEnd-${sid}`], id);
    assert.equal(exists, true);
    await release();
    await browser.close();
    await boot();
    await send({ cmd: 'stats' });
    const recovered = await data(id);
    assert.ok(recovered.session.endedAt);
    assert.match(recovered.session.sourceRevision, /^[\da-f-]{36}$/);
    assert.equal(recovered.rows.replayPages[0].firstFull, snapshot.checkpoint);
    assert.equal(recovered.rows.replayPages[0].t1, Math.max(...recovered.rows.chunks2.filter((c) => c.n > 0).map((c) => c.t1)));
    assert.equal((await state()).recording, false);
  });

  await test('failed registration rolls Start back; next Start injects the open document', async () => {
    await settings();
    const { tab } = await open('/register');
    const current = browser.serviceWorkers().find((w) => w.url() === worker.url());
    await current.evaluate(() => {
      const original = chrome.scripting.registerContentScripts;
      globalThis.abxFault = { reset: () => { chrome.scripting.registerContentScripts = original; } };
      chrome.scripting.registerContentScripts = () => Promise.reject(new Error('Synthetic registration failure'));
    });
    const before = (await send({ cmd: 'sessions' })).length;
    const failedStart = await send({ cmd: 'start', scope: { mode: 'all' } });
    assert.match(failedStart.error || '', /registration failure/i);
    assert.equal((await state()).recording, false);
    assert.equal(await current.evaluate(() => chrome.action.getBadgeText({})), '!');
    assert.equal((await send({ cmd: 'sessions' })).length, before);
    await current.evaluate(() => { globalThis.abxFault.reset(); delete globalThis.abxFault; });
    const id = await start({ mode: 'all' });
    await waitFor(async () => (await data(id)).rows.chunks2.some((c) => c.tabId === tab.id), 'existing tab injection');
  });

  await test('All tabs path exclusion blocks exact, child and query but not a sibling', async () => {
    await settings({ exclusions: ['localhost/projects'] });
    const id = await start({ mode: 'all' });
    const routes = ['/projects', '/projects/child', '/projects?filter=1', '/projects-old', '/allowed'];
    const tabs = [];
    for (const route of routes) tabs.push((await open(route)).tab.id);
    await waitFor(async () => (await data(id)).rows.chunks2.some((c) => c.tabId === tabs[4]), 'control tab snapshot');
    await send({ cmd: 'stop' });
    const { rows } = await data(id);
    const seen = new Set(rows.chunks2.map((c) => c.tabId));
    assert.deepEqual(tabs.map((id) => seen.has(id)), [false, false, false, true, true]);
  });

  await test('This window starts recording a loaded tab moved in and stops recording it when moved out', async () => {
    await settings();
    const { tab: anchor } = await open('/anchor');
    const url = base + '/moved';
    const source = await control.evaluate((url) => chrome.windows.create({ url, focused: true }), url);
    const moved = source.tabs[0].id;
    const move = (windowId) => control.evaluate(({ id, windowId }) => chrome.tabs.move(id, { windowId, index: -1 }), { id: moved, windowId });
    await control.evaluate(({ windowId, url }) => chrome.tabs.create({ windowId, url }), { windowId: source.id, url: base + '/anchor-two' });
    const page = await waitFor(() => browser.pages().find((p) => p.url() === url), 'loaded source document');
    await page.locator('#note').waitFor();
    const id = await start({ mode: 'window', windowId: anchor.windowId });
    assert.equal((await data(id)).rows.chunks2.some((c) => c.tabId === moved), false);
    await move(anchor.windowId);
    await waitFor(async () => (await data(id)).rows.chunks2.some((c) => c.tabId === moved), 'moved tab snapshot');
    await move(source.id);
    await change(page, 'Moved outside recording scope');
    await send({ cmd: 'stop' });
    assert.equal(await contains(id, 'Moved outside recording scope'), false);
  });

  await test('late gap has the same span as live, and compaction seals packed-away seqs', async () => {
    const { tab, id } = await startOne('/gap');
    const from = Date.now() - 200, to = from + 100;
    const batch = (seq) => ({ seq, steps: [{ kind: 'gap', ts: from, from, to, label: `Synthetic gap ${seq}` }] });
    await synthetic(tab.id, id, [batch(0)]);
    await send({ cmd: 'stop' });
    const other = await open('/new-current');
    await start({ mode: 'tab', tabIds: [other.tab.id] });
    assert.equal((await synthetic(other.tab.id, id, [batch(9)])).includes('ack'), false);
    assert.equal((await data(id)).rows.chunks2.some((c) => c.tabId === other.tab.id), false);
    await send({ cmd: 'compact', force: true });
    assert.equal((await data(id)).session.compactedAt, undefined, 'forced compaction must not seal a draining session');
    assert.equal(await control.evaluate(async (id) => {
      const { openDB, compactSession } = await import('/db.js');
      const db = await openDB();
      try { return await compactSession(db, id); }
      finally { db.close(); }
    }, id), null, 'direct compaction must honor the same fence');
    assert.ok((await synthetic(tab.id, id, [batch(1)])).includes('ack'));
    const gaps = await control.evaluate(async (sid) => {
      const { openDB, loadSession } = await import('/db.js');
      const { buildSession } = await import('/core/session.js');
      const db = await openDB();
      try { return buildSession(await loadSession(db, sid)).tabs.flatMap((t) => t.life).filter((s) => s.kind === 'gap'); }
      finally { db.close(); }
    }, id);
    assert.deepEqual(gaps, Array(2).fill({ t0: from, t1: to, kind: 'gap' }));
    await sw(() => {
      const now = Date.now;
      globalThis.abxFault = { reset: () => { Date.now = now; } };
      Date.now = () => now() + 26000;
    });
    try { await send({ cmd: 'compact', force: true }); }
    finally { await sw(() => globalThis.abxFault.reset()); }
    const before = (await data(id)).rows.chunks2.filter((c) => c.pageId === 'synthetic');
    assert.deepEqual(before.map((c) => c.seq), [0]);
    assert.equal((await synthetic(tab.id, id, [batch(1)])).includes('ack'), false);
    const after = await data(id);
    assert.equal(after.rows.chunks2.filter((c) => c.pageId === 'synthetic').length, 1);
    assert.equal(after.rows.steps.filter((s) => s.pageId === 'synthetic').length, 2);
  });

  await test('same-label SPA locations both persist, and a non-web navigation clears tab metadata', async () => {
    const { page, tab, id } = await startOne('/routes');
    await page.evaluate(() => {
      history.pushState({}, '', '/app/orders/123456');
      history.pushState({}, '', '/app/orders/234567');
    });
    await waitFor(async () => (await data(id)).rows.steps.filter((s) => s.kind === 'spa').length >= 2, 'distinct SPA steps');
    const steps = (await data(id)).rows.steps.filter((s) => s.kind === 'spa');
    assert.equal(steps[0].label, steps[1].label);
    await waitFor(async () => (await data(id)).rows.tabs.some((t) => t.tabId === tab.id && t.url.endsWith('/234567')), 'new SPA URL');
    await page.goto('about:blank');
    await waitFor(async () => (await data(id)).rows.tabs.some((t) => t.tabId === tab.id && t.status === 'unsupported' && !t.url && !t.title), 'non-web metadata reset');
    await page.close();
  });

  await test('a delayed pre-discard batch cannot set the tab back to live', async () => {
    const { page, tab, id } = await startOne('/discard');
    const release = await blockCompression();
    await change(page, 'Delayed pre-discard mutation');
    await waitFor(() => sw(() => globalThis.abxFault.hit), 'compression admission');
    await control.bringToFront();
    await control.evaluate((id) => chrome.tabs.discard(id), tab.id);
    await waitFor(async () => (await data(id)).rows.tabs.some((t) => t.tabId === tab.id && t.status === 'discarded'), 'discard status');
    await release();
    await waitFor(() => contains(id, 'Delayed pre-discard mutation'), 'pre-discard batch persistence');
    assert.equal((await data(id)).rows.tabs.find((t) => t.tabId === tab.id).status, 'discarded');
  });

  await test('older session finalizes while the next recording is active', async () => {
    const { tab, id } = await startOne('/old-summary');
    await synthetic(tab.id, id, [{ seq: 0, steps: [{ kind: 'click', label: 'Keep this recording', ts: Date.now() }] }]);
    await send({ cmd: 'stop' });
    const newer = await open('/new-summary');
    const nextId = await start({ mode: 'tab', tabIds: [newer.tab.id] });
    await synthetic(tab.id, id, [{ seq: 1, steps: [{ kind: 'click', label: 'Synthetic late step', ts: Date.now() }] }]);
    const before = await data(id);
    assert.equal(before.rows.steps.some((s) => s.label === 'Synthetic late step'), true);
    assert.ok(before.session.stepCount < before.rows.steps.length);
    assert.equal(before.session.sourceRevision, undefined, 'late batches can still change the unsealed source');
    await sw(async (sid) => {
      const alarms = await chrome.alarms.getAll();
      const alarm = alarms.find((a) => a.name.includes('finalize') && a.name.endsWith(sid)) ||
        alarms.find((a) => a.name === 'abx-finalize');
      if (!alarm) throw new Error('No finalization alarm');
      const now = Date.now;
      globalThis.abxFault = { reset: () => { Date.now = now; } };
      Date.now = () => now() + 26000;
      await chrome.alarms.create(alarm.name, { when: now() + 30 });
    }, id);
    await waitFor(async () => {
      const { session, rows } = await data(id);
      return session.sourceRevision && session.summarizedAt > before.session.summarizedAt && session.stepCount === rows.steps.length;
    }, 'old final summary', 8500);
    assert.equal((await state()).sessionId, nextId);
    assert.equal((await state()).recording, true);
  });

  await test('the draft four-field checkpoint index still opens a bounded replay range', async () => {
    const dump = makeLongFixture({ tabs: 1, hours: 0.01 });
    const result = await control.evaluate(async ({ chunks, start }) => {
      const { loadReplayWindow, txDone } = await import('/db.js');
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('draft-checkpoint-index-test', 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore('chunks2', { keyPath: ['sessionId', 'pageId', 'seq'] });
          store.createIndex('pageTime', ['sessionId', 'pageId', 't0', 'seq']);
          store.createIndex('checkpoint', ['sessionId', 'pageId', 'checkpoint', 'seq']);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const sessionId = 'draft-fixture', pageId = chunks[0].pageId;
        const tx = db.transaction('chunks2', 'readwrite'), store = tx.objectStore('chunks2');
        for (const c of chunks) {
          const checkpoint = c.events.find((e) => e.type === 2)?.timestamp;
          store.put({ sessionId, pageId, tabId: 1, seq: c.seq, t0: c.t0, t1: c.t1, n: c.events.length, checkpoint, json: JSON.stringify(c.events) });
        }
        await txDone(tx);
        const index = {
          session: { id: sessionId }, start, end: chunks.at(-1).t1,
          pages: [{ sessionId, pageId, tabId: 1, firstFull: start + 1, t0: start, t1: chunks.at(-1).t1 }],
        };
        const loaded = await Promise.race([
          loadReplayWindow(db, index, { from: start + 12000, to: start + 18000 }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Replay read hung on draft index')), 3000)),
        ]);
        return { reads: loaded.reads, events: loaded.chunks.flatMap((c) => c.events).map((e) => e.timestamp - start) };
      } finally { db.close(); }
    }, { chunks: dump.chunks, start: START });
    assert.deepEqual(result, { reads: 4, events: [0, 1, 6000, 12000, 18000] });
  });

  await test('source revisions are local, survive compaction, and rotate with recording edits', async () => {
    const untrusted = makeLongFixture({ tabs: 2, hours: 0.05 });
    untrusted.session.sourceRevision = 'not-a-local-revision';
    untrusted.steps = untrusted.steps.filter((s) => s.tabId === 1);
    const [first, second, portable] = await control.evaluate(async (dump) => {
      const { openDB, importDump, dumpSession } = await import('/db.js');
      const db = await openDB();
      try {
        const first = await importDump(db, dump), second = await importDump(db, dump);
        return [first, second, (await dumpSession(db, first)).session];
      } finally { db.close(); }
    }, untrusted);
    assert.notEqual(first, second);
    const rev = async (id = first) => (await data(id)).session.sourceRevision;
    const original = await rev();
    const reimported = await rev(second);
    assert.match(original, /^[\da-f-]{36}$/);
    assert.notEqual(original, reimported);
    assert.equal(portable.sourceRevision, undefined);
    const idle = await send({ cmd: 'session.trim', id: second, dropIdleTabs: true });
    assert.deepEqual(idle.droppedTabs, [2]);
    assert.notEqual(await rev(second), reimported);
    await send({ cmd: 'session.keep', id: first, keep: true });
    await send({ cmd: 'session.opened', id: first });
    assert.equal(await rev(), original);
    await send({ cmd: 'session.rename', id: first, name: 'Edited title' });
    const renamed = await rev();
    assert.notEqual(renamed, original);
    await send({ cmd: 'session.blurNodes', id: first, blurNodes: [{ tabId: 1, nodeId: 6, text: 'Synthetic' }] });
    const blurred = await rev();
    assert.notEqual(blurred, renamed);
    const trim = await send({ cmd: 'session.trim', id: first, range: { from: START + 6000, to: START + 60000 } });
    assert.ok(trim.droppedChunks > 0, JSON.stringify(trim));
    const trimmed = await rev();
    assert.notEqual(trimmed, blurred);
    const packed = await control.evaluate(async (id) => {
      const { openDB, compactSession } = await import('/db.js');
      const db = await openDB();
      try { return await compactSession(db, id); } finally { db.close(); }
    }, first);
    assert.ok(packed.recordsAfter < packed.recordsBefore);
    assert.equal(await rev(), trimmed);
    await send({ cmd: 'session.delete', id: first });
    await send({ cmd: 'session.delete', id: second });
  });

  await test('budget cleanup protects the session just stopped', async () => {
    const { id, tab } = await startOne('/retention', { cleanup: { maxTotalMB: 0.00001 } });
    const oldId = await control.evaluate(async () => {
      const { openDB, put } = await import('/db.js');
      const db = await openDB();
      const endedAt = Date.now() - 120000;
      const id = 's' + endedAt;
      try { await put(db, 'sessions', { id, startedAt: endedAt - 1000, endedAt, bytesStored: 100000 }); }
      finally { db.close(); }
      return id;
    });
    await synthetic(tab.id, id, [{ seq: 0, steps: [{ kind: 'click', label: 'Keep this recording', ts: Date.now() }] }]);
    await send({ cmd: 'stop' });
    await waitFor(async () => !(await data(oldId)).session, 'automatic cleanup of an older session');
    assert.ok((await data(id)).session);
    assert.ok((await data(id)).rows.chunks2.length);
  });

  await test('cleanup keeps an open viewer after finalization and after its opening stamp expires', async () => {
    const { id, tab } = await startOne('/retention-open', { cleanup: { maxTotalMB: 0.00001 } });
    await synthetic(tab.id, id, [{ seq: 0, steps: [{ kind: 'click', label: 'Keep this recording', ts: Date.now() }] }]);
    await send({ cmd: 'stop' });
    const viewer = await browser.newPage();
    await viewer.goto(new URL('/viewer.html?session=' + id, worker.url()).href);
    try {
      await sw(async (id) => {
        const now = Date.now;
        globalThis.abxFault = { reset: () => { Date.now = now; } };
        Date.now = () => now() + 26000;
        await chrome.alarms.create('abx-finalize:' + id, { when: now() + 50 });
      }, id);
      await waitFor(() => control.evaluate(async (id) => !(await chrome.storage.local.get('abxEnd-' + id))['abxEnd-' + id], id), 'finalization');
      await send({ cmd: 'cleanup.run' });
      assert.ok((await data(id)).session, 'an open viewer must survive over-budget cleanup');
      await waitFor(async () => (await data(id)).session.openedAt, 'viewer opening stamp');
      await control.evaluate(async (id) => {
        const { openDB, get, put } = await import('/db.js');
        const db = await openDB();
        try { await put(db, 'sessions', { ...(await get(db, 'sessions', id)), openedAt: Date.now() - 61000 }); }
        finally { db.close(); }
      }, id);
      await send({ cmd: 'cleanup.run' });
      assert.ok((await data(id)).session, 'open tabs stay protected without a recent stamp');
    } finally {
      await viewer.close();
    }
    assert.ok((await send({ cmd: 'cleanup.run' })).deleted.includes(id));
    assert.equal((await data(id)).session, undefined);
  });
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}

console.log(`${passed}/${passed + failed} durability checks passed`);
process.exitCode = failed ? 1 : 0;
