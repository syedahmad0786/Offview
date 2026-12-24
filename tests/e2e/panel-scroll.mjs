// Every panel's final scroll position is in the recording, also when several panels and the page scroll at nearly the
// same moment, and a page where many panels scroll without pause adds few events (synthetic fixture).
// Usage: node tests/e2e/panel-scroll.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-panels-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PANELS = 12;
const PAGE = '<!doctype html><meta charset="utf-8"><title>Synthetic panels</title><style>.p{width:180px;height:90px;overflow:auto;display:inline-block}.p>div{width:900px;height:20000px}body{height:9000px}</style>' +
  Array.from({ length: PANELS }, (_, i) => '<div class="p" id="p' + i + '"><div>Panel ' + i + '</div></div>').join('') + '<div id="host"></div>' +
  '<script>const r=document.getElementById("host").attachShadow({mode:"open"});r.innerHTML="<style>.p{width:180px;height:90px;overflow:auto}.p>div{height:20000px}</style><div class=p id=s0><div>Shadow A</div></div><div class=p id=s1><div>Shadow B</div></div>";' +
  'window.at=(id)=>id==="page"?document.scrollingElement:document.getElementById(id)||r.getElementById(id);</script>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== '' ? '  ' + JSON.stringify(detail).slice(0, 700) : '')); if (!ok) failed++; };
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,900', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await sleep(2000);
  for (const quality of ['balanced', 'full', 'lite']) {
    await control.evaluate((q) => chrome.storage.local.set({ abxSettings: { quality: q, openViewerOnStop: false, cleanup: {} } }), quality);
    const page = await ctx.newPage();
    await page.goto('http://localhost:' + server.address().port + '/' + quality);
    await page.bringToFront();
    const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
    const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
    if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
    await sleep(1500);
    const marks = [];
    const ids = ['page', 's0', 's1', ...Array.from({ length: PANELS }, (_, i) => 'p' + i)];
    async function mark(name) { await sleep(1200); marks.push({ name, t: Date.now(), live: await page.evaluate((all) => Object.fromEntries(all.map((i) => [i, Math.round(at(i).scrollTop)])), ids) }); await sleep(50); }
    await page.evaluate(() => { for (const [i, y] of [['p0', 300], ['p1', 400], ['p2', 500]]) at(i).scrollTop = y; });
    await mark('three panels in one turn');
    for (const gap of [50, 150, 300]) {
      await page.evaluate(async (ms) => { at('p3').scrollTop += 100 + ms; await new Promise((r) => setTimeout(r, ms)); at('p4').scrollTop += 200 + ms; }, gap);
      await mark('two panels ' + gap + ' ms apart');
    }
    await page.evaluate(() => { at('p5').scrollTop = 250; window.scrollTo(0, 120); at('s0').scrollTop = 350; at('s1').scrollTop = 450; });
    await mark('a panel, the page and two panels in a shadow root in one turn');
    const from = Date.now();
    await page.evaluate(async (n) => { const end = performance.now() + 4000; while (performance.now() < end) { for (let i = 0; i < n; i++) at('p' + i).scrollTop += 3 + i; await new Promise((r) => requestAnimationFrame(r)); } }, PANELS);
    const to = Date.now();
    await mark(PANELS + ' panels scrolled without pause');
    // the last scroll comes right before Stop, sooner than the limit lets it through, with nearly a full batch waiting
    await page.evaluate(async () => { for (let i = 0; i < 197; i++) { document.getElementById('host').dataset.n = i; await null; await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); }); } });
    await page.evaluate(() => { for (const [i, y] of [['p0', 7000], ['p1', 7100], ['p2', 7200]]) at(i).scrollTop = y; return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
    const last = await page.evaluate((all) => Object.fromEntries(all.map((i) => [i, Math.round(at(i).scrollTop)])), ids);
    await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
    marks.push({ name: 'three panels right before Stop', t: Number.MAX_SAFE_INTEGER, live: last });
    await sleep(2000);
    const events = await control.evaluate(async (sid) => {
      const { openDB, loadSession } = await import('/db.js');
      const db = await openDB();
      try { return (await loadSession(db, sid)).chunks.flatMap((c) => c.events).sort((a, b) => a.timestamp - b.timestamp); } finally { db.close(); }
    }, started.sessionId);
    const names = new Map();
    let doc = 0;
    const walk = (n) => { if (n.type === 0 && !doc) doc = n.id; if (n.attributes?.id) names.set(n.id, n.attributes.id); for (const c of n.childNodes || []) walk(c); };
    for (const e of events) { if (e.type === 2) walk(e.data.node); else if (e.type === 3 && e.data.source === 0) for (const a of e.data.adds || []) walk(a.node); }
    names.set(doc, 'page');
    const scrolls = events.filter((e) => e.type === 3 && e.data.source === 3);
    for (const m of marks) {
      const seen = Object.fromEntries(ids.map((i) => [i, 0]));
      for (const e of scrolls) if (e.timestamp <= m.t && names.has(e.data.id)) seen[names.get(e.data.id)] = Math.round(e.data.y);
      const wrong = ids.filter((i) => seen[i] !== m.live[i]).map((i) => [i, 'page ' + m.live[i], 'recorded ' + seen[i]]);
      check(quality + ': ' + m.name, !wrong.length, wrong);
    }
    const busy = scrolls.filter((e) => e.timestamp >= from && e.timestamp <= to + 1200).length;
    const wait = { balanced: 200, full: 100, lite: 300 }[quality];
    console.log('INFO ' + quality + ': ' + busy + ' scroll events for ' + PANELS + ' panels in ' + ((to - from) / 1000).toFixed(1) + ' s');
    check(quality + ': a busy page keeps to the limit, and one final position a panel', busy <= Math.ceil((to - from) / wait) + 2 + PANELS, busy);
    await page.close();
  }
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'panel scroll: all checks passed');
process.exit(failed ? 1 : 0);
