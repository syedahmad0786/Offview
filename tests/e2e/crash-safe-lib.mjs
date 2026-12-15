// Shared by the crash-safe suites: a persistent Chromium profile with the extension, hard kills, and views of the
// IndexedDB rows, the Origin Private File System copies and chrome.storage.local.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function waitFor(fn, label, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const result = await fn();
    if (result) return result;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await sleep(100);
  }
}

// screen: a real display (Xvfb) and a headed browser that picks the whole screen without asking, for screen capture.
export async function createRig({ backend = process.env.ABX_IDB || 'default', screen = false } = {}) {
  const display = ':' + (80 + Math.floor(Math.random() * 100));
  const xvfb = screen ? spawn('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' }) : null;
  if (xvfb) await sleep(700);
  const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-crash-safe-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    // a page on which nothing happens: no page data after its first snapshot
    if (req.url.startsWith('/still')) return res.end('<!doctype html><title>Still fixture</title><p id="note">Nothing moves here</p>');
    res.end('<!doctype html><title>Crash fixture</title><p id="note">Fixture loaded</p><input id="field"><button id="go">Go</button><ol id="log"></ol>' +
      '<script>let n = 0; setInterval(() => { const li = document.createElement("li"); li.textContent = "tick " + (++n) + " " + "x".repeat(200); log.append(li); if (log.children.length > 40) log.firstChild.remove(); }, 100);</script>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://localhost:' + server.address().port;
  const rig = { profile, base, display: xvfb ? display : null, browser: null, worker: null, control: null };
  const launch = () => chromium.launchPersistentContext(profile, {
    ...(screen ? { channel: 'chromium', headless: false, env: { ...process.env, DISPLAY: display } } : { executablePath: chromium.executablePath(), headless: true }), viewport: null,
    args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext, ...(backend === 'leveldb' ? ['--disable-features=IdbSqliteOnDiskRollout'] : []),
      ...(screen ? ['--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--disable-background-timer-throttling'] : [])],
  });
  rig.boot = async () => {
    for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) await fs.rm(path.join(profile, lock), { force: true });
    rig.browser = await launch();
    rig.worker = rig.browser.serviceWorkers()[0] || await rig.browser.waitForEvent('serviceworker');
    rig.control = await rig.browser.newPage();
    await rig.control.goto(new URL('/settings.html', rig.worker.url()).href);
    // a command is answered only once the worker has finished starting, restore included
    await waitFor(() => rig.control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'safe.report' }).then((r) => !!r, () => false)), 'the worker to start', 30000);
  };
  // SIGKILL to every process of this profile: nothing gets to flush or close.
  rig.hardKill = async () => {
    try { execFileSync('pkill', ['-9', '-f', profile]); } catch (e) { /* none left */ }
    await sleep(400);
  };
  // What an operating system shutdown does to a browser that is still writing: asked to end, then killed.
  rig.endSession = async (graceMs) => {
    let pids = [];
    try { pids = execFileSync('pgrep', ['-f', profile]).toString().split('\n').filter(Boolean); } catch (e) { /* gone */ }
    for (const pid of pids) {
      const cmd = await fs.readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '');
      // the browser process itself: its children carry --type=
      if (cmd && !cmd.includes('--type=')) { try { process.kill(Number(pid), 'SIGTERM'); } catch (e) { /* gone */ } }
    }
    await sleep(graceMs);
    await rig.hardKill();
  };
  rig.restart = async () => { await rig.browser.close().catch(() => {}); await rig.hardKill(); await rig.boot(); };
  rig.dropIndexedDB = async () => {
    const idb = path.join(profile, 'Default', 'IndexedDB');
    const had = await fs.readdir(idb);
    assert.ok(had.some((n) => n.startsWith('chrome-extension_')), 'the extension had an IndexedDB folder: ' + had.join(','));
    await fs.rm(idb, { recursive: true, force: true });
  };
  rig.send = (msg) => rig.control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  rig.local = (key) => rig.control.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
  rig.catalog = async (id) => ((await rig.local('abxSafeCatalog')) || {})[id] || null;
  rig.data = (id) => rig.control.evaluate(async (sid) => {
    const { openDB, get, getAll, getAllBySession, loadSession, auditPayloads } = await import('/db.js');
    const db = await openDB();
    try {
      const session = await get(db, 'sessions', sid);
      const rows = {};
      for (const store of ['chunks2', 'steps', 'tabs', 'blobs', 'replayPages']) rows[store] = (await getAllBySession(db, store, sid)).map(({ z, ...r }) => ({ ...r, z: z ? z.byteLength : 0 }));
      let dump = null, error = null;
      try { dump = session ? await loadSession(db, sid) : null; } catch (e) { error = String(e.message); }
      const events = dump ? dump.chunks.flatMap((c) => c.events) : [];
      return {
        session, rows, error, events: events.length, last: events.reduce((a, e) => Math.max(a, e.timestamp || 0), 0), text: JSON.stringify(dump?.chunks || ''),
        inDb: rows.chunks2.concat(rows.blobs).reduce((a, r) => a + r.z, 0), sessions: (await getAll(db, 'sessions')).length, audit: await auditPayloads(db),
      };
    } finally { db.close(); }
  }, id);
  // { 'r-<hash>': { fileName: size } }
  rig.files = () => rig.control.evaluate(async () => {
    const out = {};
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('recordings-v1').catch(() => null);
    if (dir) for await (const [name, handle] of dir.entries()) {
      out[name] = {};
      // (a file being written has a swap file beside it that may be gone before its size is read)
      for await (const [f, h] of handle.entries()) { const size = (await h.getFile().catch(() => null))?.size; if (size != null && !f.endsWith('.crswap')) out[name][f] = size; }
    }
    return out;
  });
  rig.dirOf = (id) => rig.control.evaluate(async (sid) => 'r-' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sid))), (n) => n.toString(16).padStart(2, '0')).join(''), id);
  // every byte of every copy of a recording in the Origin Private File System, as latin-1 text (headers are JSON)
  rig.rawText = (id) => rig.control.evaluate(async (sid) => {
    const name = 'r-' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sid))), (n) => n.toString(16).padStart(2, '0')).join('');
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle('recordings-v1')).getDirectoryHandle(name);
    let text = '';
    for await (const [, h] of dir.entries()) text += new TextDecoder('latin1').decode(await (await h.getFile()).arrayBuffer());
    return text;
  }, id);
  rig.record = async (route) => {
    const page = await rig.browser.newPage();
    await page.goto(base + route);
    const tab = await rig.control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url), page.url());
    const r = await rig.send({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } });
    assert.equal(r.recording, true, JSON.stringify(r));
    await waitFor(async () => (await rig.data(r.sessionId)).rows.chunks2.length, 'first snapshot');
    return { page, id: r.sessionId };
  };
  // a short finished recording, sealed into its file
  rig.finished = async (route, marker, { then = [] } = {}) => {
    const a = await rig.record(route);
    await a.page.click('#go');
    await a.page.fill('#field', 'typed-secret-value');
    await a.page.locator('#note').evaluate((el, text) => { el.textContent = text; }, marker);
    await sleep(2500);
    // further pages in the same tab: each is its own page in the recording, so its own rows
    for (const next of then) { await a.page.goto(base + next); await a.page.click('#go'); await sleep(2000); }
    await rig.send({ cmd: 'stop' });
    await a.page.close();
    const entry = await waitFor(async () => { const e = await rig.catalog(a.id); return e?.file ? e : null; }, 'the finished recording to be sealed', 60000);
    return { id: a.id, entry };
  };
  rig.close = async () => {
    await rig.browser?.close().catch(() => {});
    await rig.hardKill();
    xvfb?.kill();
    server.close();
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  };
  await rig.boot();
  await rig.control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  return rig;
}
