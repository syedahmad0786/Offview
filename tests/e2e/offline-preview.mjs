// regression: with offline replay on (the default), Studio reaches no recorded site, also from the timeline's hover
// preview and while seeking. The browser runs behind a logging proxy, so every connection it would make to a recorded
// host shows up there (a CONNECT for https, a request for http), whether or not the page's policy later blocks it.
// The recording, imported through the Library, holds what reaches out by itself: preconnect and dns-prefetch hints,
// a stylesheet link, images, a frame and a background image, on several recorded hosts.
// Usage: node tests/e2e/offline-preview.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const seen = [];
const proxy = http.createServer((req, res) => { seen.push('GET ' + req.url); res.writeHead(502); res.end(); });
proxy.on('connect', (req, socket) => { seen.push('CONNECT ' + req.url); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
const recorded = (s) => /recorded\.test/.test(s);

const t = Date.now() - 120000;
const node = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const page = (base, n) => ({ type: 2, timestamp: t + n * 20000, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: base, childNodes: [
  node(base + 1, 'html', {}, [node(base + 2, 'head', {}, [
    node(base + 3, 'link', { rel: 'preconnect', href: 'https://thumb.recorded.test' }),
    node(base + 4, 'link', { rel: 'dns-prefetch', href: 'https://dns.recorded.test' }),
    node(base + 5, 'link', { rel: 'stylesheet', href: 'https://css.recorded.test/site.css' }),
  ]), node(base + 6, 'body', { style: 'background-image:url(https://bg.recorded.test/b.png)' }, [
    node(base + 7, 'img', { src: 'https://img.recorded.test/a.png', srcset: 'https://img.recorded.test/a2.png 2x' }),
    node(base + 8, 'img', { src: 'http://plain.recorded.test/p.png' }),
    node(base + 9, 'iframe', { src: 'https://frame.recorded.test/' }),
    node(base + 10, 'p', {}, [{ type: 3, id: base + 11, textContent: 'page ' + n }]),
  ])]),
] } } });
const events = [];
for (let n = 0; n < 4; n++) {
  events.push({ type: 4, timestamp: t + n * 20000, data: { href: 'https://www.recorded.test/' + n, width: 1000, height: 700 } }, page(n * 100 + 1, n));
  for (let k = 1; k < 10; k++) events.push({ type: 3, timestamp: t + n * 20000 + k * 2000, data: { source: 2, type: 1, id: n * 100 + 7, x: 10 * k, y: 10 } });
}
const dump = {
  format: 'afr-session', version: 2,
  session: { id: 'offline-preview', name: 'Offline preview', startedAt: t, endedAt: t + 80000, version: 2 },
  tabs: [{ tabId: 1, url: 'https://www.recorded.test/', title: 'Recorded site', status: 'closed', firstSeen: t }],
  chunks: [{ tabId: 1, pageId: 'p1', seq: 0, t0: t, t1: t + 80000, events }],
  steps: [0, 1, 2, 3].map((n) => ({ tabId: 1, ts: t + n * 20000 + 100, kind: 'nav', verb: 'Opened', target: 'page ' + n, label: 'Opened page ' + n })),
};

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-offline-'));
const file = path.join(root, 'recorded.blackbox.json');
await fs.writeFile(file, JSON.stringify(dump));
const browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
  executablePath: chromium.executablePath(), headless: true, viewport: { width: 1400, height: 900 },
  proxy: { server: 'http://127.0.0.1:' + proxy.address().port, bypass: '<-loopback>' },
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  ' + JSON.stringify(detail).slice(0, 900))); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const lib = await browser.newPage();
  await lib.goto(E('library.html'));
  check('offline replay is on', await lib.evaluate(async () => (await chrome.storage.local.get('abxSettings')).abxSettings?.replayOffline !== false));
  await lib.setInputFiles('#import-file', file);
  let id = null;
  for (let i = 0; i < 80 && !id; i++) {
    id = await lib.evaluate(async () => { const { openDB, listSessions } = await import('/db.js'); const db = await openDB(); try { return (await listSessions(db)).find((s) => s.name === 'Offline preview')?.id || null; } finally { db.close(); } });
    if (!id) await sleep(100);
  }
  check('the recording is imported', !!id);

  const studio = await browser.newPage();
  await studio.goto(E('viewer.html?session=' + encodeURIComponent(id)));
  await studio.waitForSelector('.tl-lane', { timeout: 20000 });
  // a lane per tab (the timeline may start with one row for all tabs, or fold a quiet tab into Idle tabs)
  for (const row of ['.tl-lab.all-row', '.tl-lab.grp-row']) if (!(await studio.locator('.tl-lane[data-tab]').count()) && await studio.locator(row).count()) await studio.click(row);
  await studio.waitForSelector('.tl-lane[data-tab]', { timeout: 10000 });
  await sleep(1500);
  const opened = seen.filter(recorded).length;
  check('opening the recording reaches no recorded host', opened === 0, seen);

  // hover along the tab's lane: each rest shows the preview at that moment (a new page every 20 s)
  const lane = await studio.locator('.tl-lane[data-tab]').first().boundingBox();
  let previews = 0;
  for (let i = 1; i <= 12; i++) {
    await studio.mouse.move(lane.x + (lane.width * i) / 13, lane.y + lane.height / 2, { steps: 4 });
    await sleep(600);
    if (await studio.evaluate(() => !!document.querySelector('#tlPreview:not([hidden]) .pv-screen iframe'))) previews++;
  }
  check('the hover preview showed the recorded page', previews >= 6, { previews });
  // and back again, which rebuilds the page from an earlier snapshot
  for (let i = 12; i >= 1; i -= 3) { await studio.mouse.move(lane.x + (lane.width * i) / 13, lane.y + lane.height / 2, { steps: 3 }); await sleep(500); }
  // seek: click along the lane
  for (let i = 1; i <= 6; i++) { await studio.mouse.click(lane.x + (lane.width * i) / 7, lane.y + lane.height / 2); await sleep(400); }
  await studio.mouse.move(5, 5);
  await sleep(2000);
  const hits = seen.filter(recorded);
  check('hovering and seeking reach no recorded host: no CONNECT, no request', hits.length === 0, hits);
  console.log('proxy saw ' + seen.length + ' connection(s) in total: ' + JSON.stringify(seen.slice(0, 10)));
} catch (e) {
  console.log('FAIL ' + ((e && e.stack) || e));
  failed++;
} finally {
  await browser.close().catch(() => {});
  proxy.close();
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? failed + ' failed' : 'offline preview: all passed');
process.exit(failed ? 1 : 0);
