// Studio in a tab that is not shown (opened in the background, as an agent or a middle click does) loads every tab of
// a recording, not only the tab of its first step. A hidden page gets no frames, and the other tabs used to wait for
// the first frame: the tab then stayed at "loading tabs…" and said the other tabs had captured nothing.
// Both layouts are covered: a recording whose bytes are in its file (made here), and one whose bytes are in its
// IndexedDB rows as builds before the file layout wrote them (an imported copy is still written that way).
// A real browser window on its own display: a page under Playwright always counts as shown.
//   node tests/e2e/viewer-hidden-tab.mjs      ABX_EXT=<dir>/extension for another tree
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { root } from './export-lib.mjs';
import { nativeBrowser, poll } from './agent-video-browser.mjs';

if (process.platform === 'win32') process.exit(0);
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-viewer-hidden-tab-'));
const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Page ' + req.url.slice(1) + '</title><h1>Page ' + req.url.slice(1) + '</h1><button id="go">Go</button><ol id="log"></ol>' +
    '<script>let n = 0; setInterval(() => { const li = document.createElement("li"); li.textContent = "tick " + (++n); log.append(li); if (log.children.length > 30) log.firstChild.remove(); }, 200);</script>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port + '/';
let ctx;
try {
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  await mkdir(profile);
  ctx = await nativeBrowser(profile, extension, dir, { allowLoopback: true });
  const worker = await poll(async () => (await ctx.targets()).find((t) => t.type === 'service_worker' && t.url === workerURL), 'the extension service worker', 30000);
  const origin = 'chrome-extension://' + new URL(worker.url).host;
  const control = await ctx.page(origin + '/settings.html');
  await poll(() => control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'safe.report' }).then((r) => !!r, () => false)), 'the worker to start', 30000);
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);

  // three tabs recorded together, a click in each: the first real step is on a recorded tab
  const pages = [];
  for (const k of ['one', 'two', 'three']) pages.push(await ctx.page(base + k));
  const tabIds = await poll(async () => { const ids = await control.evaluate(async (b) => (await chrome.tabs.query({ status: 'complete' })).filter((t) => t.url.startsWith(b)).map((t) => t.id), base); return ids.length === 3 && ids; }, 'the three pages');
  const started = await send({ cmd: 'start', scope: { mode: 'tabs', tabIds } });
  assert.equal(started.recording, true, JSON.stringify(started));
  for (const p of pages) { await p.activate(); await sleep(700); await p.evaluate(() => document.querySelector('#go').click()); await sleep(1500); }
  await send({ cmd: 'stop' });
  await poll(() => control.evaluate(async (id) => !!((await chrome.storage.local.get('abxSafeCatalog')).abxSafeCatalog || {})[id]?.file, started.sessionId), 'the recording to be sealed', 60000);
  await control.activate();
  const older = await control.evaluate(async (id) => {
    const { openDB, dumpSession, importDump } = await import('/db.js');
    const db = await openDB();
    try { return await importDump(db, await dumpSession(db, id)); } finally { db.close(); }
  }, started.sessionId);

  // what the stores hold of a recording, read whole
  const stored = (id) => control.evaluate(async (sid) => {
    const { openDB, loadSession, getAllBySession } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, sid);
      const rows = {};
      for (const store of ['chunks2', 'blobs', 'steps', 'tabs']) {
        const list = await getAllBySession(db, store, sid);
        rows[store] = { rows: list.length, inRow: list.reduce((a, r) => a + (r.z ? r.z.byteLength : 0), 0), inFile: list.reduce((a, r) => a + (Array.isArray(r.f) ? r.f[2] : 0), 0) };
      }
      const first = dump.steps.filter((s) => !['focus', 'open', 'close', 'scope'].includes(s.kind)).sort((a, b) => a.ts - b.ts)[0];
      return {
        tabs: [...new Set(dump.chunks.map((c) => c.tabId))].sort(), chunks: dump.chunks.length, events: dump.chunks.reduce((a, c) => a + c.events.length, 0),
        steps: dump.steps.length, firstStep: first && { kind: first.kind, tabId: first.tabId }, rows,
      };
    } finally { db.close(); }
  }, id);
  // The first tab is there a moment before the page is built and marked as loading; until then only its line says so.
  const shown = (studio) => studio.evaluate(() => {
    const m = window.__abx?.model;
    return m ? {
      hidden: document.hidden, loading: document.body.classList.contains('loading-tabs') || /loading tabs/.test(document.querySelector('#meta').textContent), meta: document.querySelector('#meta').textContent,
      tabs: m.tabs.map((t) => t.tabId).sort(), accounting: m.accounting, steps: m.steps.length,
      chunks: m.raw ? m.raw.chunks.length : null, events: m.raw ? m.raw.chunks.reduce((a, c) => a + c.events.length, 0) : null,
    } : null;
  });

  for (const [label, id] of [['bytes in its file', started.sessionId], ['bytes in IndexedDB rows', older]]) {
    const before = await stored(id);
    assert.equal(before.tabs.length, 3, JSON.stringify(before));
    assert.ok(before.tabs.includes(before.firstStep?.tabId), 'the first step is on a recorded tab, so Studio opens that tab first: ' + JSON.stringify(before.firstStep));
    if (id === older) assert.ok(before.rows.chunks2.inRow > 0 && !before.rows.chunks2.inFile, 'the copy keeps its bytes in its rows: ' + JSON.stringify(before.rows));
    else assert.ok(before.rows.chunks2.inFile > 0 && !before.rows.chunks2.inRow, 'the recording keeps its bytes in its file: ' + JSON.stringify(before.rows));
    const url = origin + '/viewer.html?session=' + encodeURIComponent(id);
    await control.evaluate((u) => chrome.tabs.create({ active: false, url: u }), url);
    const studio = await ctx.target(url);
    await poll(() => shown(studio), 'Studio to open the recording', 20000);
    let seen = await shown(studio);
    const end = Date.now() + 10000;
    while (seen.loading && Date.now() < end) { await sleep(200); seen = await shown(studio); }
    assert.equal(seen.hidden, true, 'the Studio tab was never shown');
    assert.equal(seen.loading, false, label + ': the hidden tab is still loading the other tabs after 10 s: ' + JSON.stringify({ meta: seen.meta, tabs: seen.tabs.length, accounting: seen.accounting }));
    assert.deepEqual(seen.tabs, before.tabs);
    assert.equal(seen.accounting.captured, 3);
    assert.equal(seen.accounting.empty, 0);
    assert.deepEqual({ chunks: seen.chunks, events: seen.events }, { chunks: before.chunks, events: before.events });
    assert.doesNotMatch(seen.meta, /loading tabs/);
    // shown afterwards, it is the same recording
    await studio.activate();
    await poll(() => studio.evaluate(() => !document.hidden), 'the Studio tab to be shown');
    await sleep(1000);
    const front = await shown(studio);
    assert.deepEqual({ tabs: front.tabs, chunks: front.chunks, events: front.events, steps: front.steps, loading: front.loading },
      { tabs: before.tabs, chunks: before.chunks, events: before.events, steps: seen.steps, loading: false });
    await control.activate();
    await control.evaluate(async (u) => { for (const t of await chrome.tabs.query({})) if (t.url === u) await chrome.tabs.remove(t.id); }, url);
    // and opening it changed nothing that is stored
    assert.deepEqual(await stored(id), before);
    console.log(label + ': hidden Studio tab loaded ' + seen.tabs.length + ' of ' + before.tabs.length + ' tabs, ' + seen.chunks + ' chunks, ' + seen.events + ' events (stored: ' +
      before.chunks + ' chunks, ' + before.events + ' events, ' + before.rows.chunks2.rows + ' chunk rows, ' + (before.rows.chunks2.inRow || before.rows.chunks2.inFile) + ' B); accounting ' + JSON.stringify(seen.accounting) + '; rows unchanged after');
  }
  console.log('viewer-hidden-tab: passed');
} finally {
  try { await ctx?.close(); }
  finally { server.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
