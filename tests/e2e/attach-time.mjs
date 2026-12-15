// How long a tab of an agent recording has nothing stored: from the start or claim to the first chunk of the tab
// committed for that recording. Three ways a tab joins: (a) open when the recording starts, (b) claimed with open,
// (c) opened from a recorded tab by a link. Ten of each; prints median and worst. For (b) and (c) the time from the
// page's navigation commit is given too (the part the recorder can do anything about). A measurement with a loose
// bound: it fails only if a tab takes over 5 s or is never stored.
// Usage: node tests/e2e/attach-time.mjs            (ABX_EXT=<dir>/extension measures another tree)
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const RUNS = Number(process.env.RUNS) || 10;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-attach-time-'));
const ext = path.join(root, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
// the worker's own clock: when a tab's first chunk row was committed, and when its page committed
const swPath = path.join(ext, 'sw.js');
await fs.writeFile(swPath, `
globalThis.__abxT = { chunk: {}, commit: {} };
for (const name of ['add', 'put']) {
  const orig = IDBObjectStore.prototype[name];
  IDBObjectStore.prototype[name] = function (value, ...rest) {
    if (this.name === 'chunks2' && value && Number.isInteger(value.tabId)) {
      const k = value.sessionId + ':' + value.tabId, T = globalThis.__abxT.chunk;
      if (!(k in T)) {
        T[k] = 0;
        this.transaction.addEventListener('complete', () => { if (!T[k]) T[k] = Date.now(); });
        this.transaction.addEventListener('abort', () => { if (!T[k]) delete T[k]; });
      }
    }
    return orig.call(this, value, ...rest);
  };
}
chrome.webNavigation.onCommitted.addListener((d) => { if (d.frameId === 0 && /^http/.test(d.url) && !globalThis.__abxT.commit[d.tabId]) globalThis.__abxT.commit[d.tabId] = Date.now(); });
` + await fs.readFile(swPath, 'utf8'));
const filler = Array.from({ length: 300 }, (_, i) => '<p>Row ' + i + ' of an ordinary page with some text in it.</p>').join('');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture</title><a id="pop" target="_blank" href="/linked-' + Date.now() + '">Open in a new tab</a><p id="note">loaded ' + req.url + '</p>' + filler);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
const stats = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return { n: s.length, median: s.length ? Math.round((s[Math.floor((s.length - 1) / 2)] + s[Math.ceil((s.length - 1) / 2)]) / 2) : null, worst: s.length ? Math.round(s.at(-1)) : null }; };
let failed = 0;
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  await sleep(600);
  const newest = () => settings.evaluate(async () => (await chrome.tabs.query({})).sort((x, y) => y.id - x.id)[0].id);
  const times = () => worker.evaluate(() => globalThis.__abxT);
  async function firstChunk(sessionId, tabId, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const t = await times();
      if (t.chunk[sessionId + ':' + tabId]) return { chunk: t.chunk[sessionId + ':' + tabId], commit: t.commit[tabId] };
      await sleep(25);
    }
    return { chunk: NaN, commit: (await times()).commit[tabId] };
  }
  const out = { a: [], b: [], bCommit: [], c: [], cCommit: [] };

  // (a) the tab is open when the recording starts
  for (let i = 0; i < RUNS; i++) {
    const page = await browser.newPage();
    await page.goto(base + '/open-' + i);
    const tabId = await newest();
    const r = await worker.evaluate(async ([id, k]) => { const t0 = Date.now(); const s = await globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [id], startedBy: { agent: 'aside', via: 'page', callerKey: k } }); return { t0, sessionId: s.sessionId }; }, [tabId, 'a-' + i]);
    const t = await firstChunk(r.sessionId, tabId);
    out.a.push(t.chunk - r.t0);
    await worker.evaluate((k) => globalThis.ABX.sessions.stop({ callerKey: k }), 'a-' + i);
    await page.close();
  }

  // (b) the tab is claimed with open: agent.html?cmd=open&url=... in the tab itself
  const seedB = await browser.newPage();
  await seedB.goto(E('agent.html?cmd=open&sessionKey=task-b&start=true&agent=aside&url=' + encodeURIComponent(base + '/seed-b')));
  await seedB.waitForURL(base + '/seed-b');
  const idB = (await worker.evaluate(() => globalThis.ABX.sessions.status({ callerKey: 'task-b' }))).sessionId;
  await sleep(1500);
  for (let i = 0; i < RUNS; i++) {
    const page = await browser.newPage();
    const tabId = await newest();
    const t0 = Date.now();
    await page.goto(E('agent.html?cmd=open&sessionKey=task-b&agent=aside&url=' + encodeURIComponent(base + '/claimed-' + i)));
    const t = await firstChunk(idB, tabId);
    out.b.push(t.chunk - t0); out.bCommit.push(t.chunk - t.commit);
    await page.close();
    await sleep(200);
  }

  // (c) a link in a recorded tab opens a new tab
  for (let i = 0; i < RUNS; i++) {
    const t0 = Date.now();
    const [page] = await Promise.all([browser.waitForEvent('page'), seedB.click('#pop')]);
    await page.waitForLoadState('commit').catch(() => {});
    const tabId = await newest();
    const t = await firstChunk(idB, tabId);
    out.c.push(t.chunk - t0); out.cCommit.push(t.chunk - t.commit);
    await page.close();
    await sleep(200);
  }
  await worker.evaluate(() => globalThis.ABX.sessions.stop({ callerKey: 'task-b' }));

  const report = {
    'a: open at start, start call -> first stored chunk': stats(out.a),
    'b: claimed with open, open call -> first stored chunk': stats(out.b),
    'b: page commit -> first stored chunk': stats(out.bCommit),
    'c: link from a recorded tab, click -> first stored chunk': stats(out.c),
    'c: page commit -> first stored chunk': stats(out.cCommit),
  };
  for (const [k, v] of Object.entries(report)) {
    console.log('ATTACH ' + k + ': median ' + v.median + ' ms, worst ' + v.worst + ' ms (n=' + v.n + ')');
    if (v.n !== RUNS || v.worst > 5000) { failed++; console.log('FAIL ' + k + ': ' + JSON.stringify(v)); }
  }
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'attach time: measured');
process.exit(failed ? 1 : 0);
