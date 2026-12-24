// The app is dark; a recorded page must keep the look it had. A frame takes its preferred colour scheme from the
// element that holds it, so on a dark shell a page with a dark style of its own (prefers-color-scheme) would switch
// to it. This test runs on a system that asks for nothing (colorScheme: null, as a real browser) and checks:
// 1. Offview's pages stay dark while a frame in them stays light, by a probe frame on each page.
// 2. A recording whose pages note the scheme they were shown in (the recorder's 'abx-scheme' note) is replayed that
//    way: shown dark stays dark, shown light stays light, a change during the recording is followed, and a page
//    without the note (an older recording) is light. In Studio (Grid, Director, 9:16, Task view), the Library's
//    poster painter, the export window and the offline file.
// The recorder's side, a real page recorded on a dark system, is tests/e2e/plain-text.mjs.
//   node tests/e2e/recorded-page-scheme.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.OFFVIEW_EXT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const failures = [];
const check = (ok, message, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + message + (ok ? '' : ' :: ' + JSON.stringify(detail))); if (!ok) failures.push(message); };

// ---------- 1. every Offview page: the shell's scheme, and the scheme a frame inside it gets ----------
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png' };
// The offline file is written by handoff/export.js: the tokens from ":root {" on, in a page whose header holds the
// "offline" mark. This probe has the same skeleton; the two lines after it keep it honest.
const tokens = fs.readFileSync(path.join(ext, 'ui/tokens.css'), 'utf8');
const OFFLINE = '<!doctype html><html lang="en" class="studio"><meta charset="utf-8"><style>' + tokens.slice(tokens.indexOf(':root {')) + '</style><body><header><span class="offline">Offline replay</span></header><main></main></body></html>';
const handoff = fs.readFileSync(path.join(ext, 'handoff/export.js'), 'utf8');
assert.ok(handoff.includes('<html lang="en" class="studio">') && handoff.includes('<span class="offline">'), 'the offline file still has the skeleton this test probes');
const server = http.createServer((req, res) => {
  if (req.url === '/__offline.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(OFFLINE); }
  const file = path.join(ext, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(ext) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  if (file.endsWith('.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(''); } // styles only: no page script runs
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = 'http://127.0.0.1:' + server.address().port + '/';
// the app's pages are dark; the pages that draw pictures people keep are light
const APP = ['viewer.html', 'library.html', 'settings.html', 'popup.html', 'live.html', 'compare.html', 'capture.html', 'clean-review.html', 'owner-export.html', 'agent.html', 'aside-permission.html', 'screen/app.html'];
const PAPER = ['export.html', 'media.html', 'ui/poster-frame.html', '__offline.html'];
const probe = async () => {
  const frame = document.createElement('iframe');
  frame.srcdoc = '<!doctype html><style>body{background:#fff}@media (prefers-color-scheme: dark){body{background:#000}}</style><body>recorded</body>';
  document.body.append(frame);
  await new Promise((done) => frame.addEventListener('load', done, { once: true }));
  const win = frame.contentWindow;
  const out = { shell: getComputedStyle(document.documentElement).colorScheme, shellDark: matchMedia('(prefers-color-scheme: dark)').matches,
    frameDark: win.matchMedia('(prefers-color-scheme: dark)').matches, page: win.getComputedStyle(win.document.body).backgroundColor };
  frame.remove();
  return out;
};
const plain = await chromium.launch({ channel: 'chromium' });
try {
  const ctx = await plain.newContext({ colorScheme: null });
  const page = await ctx.newPage();
  for (const doc of APP) {
    await page.goto(base + doc);
    const m = await page.evaluate(probe);
    check(m.shell === 'dark', doc + ': Offview\'s own page is dark', m);
    check(m.frameDark === false && m.page === 'rgb(255, 255, 255)', doc + ': a frame in it stays light, so a page with a dark style keeps its light look', m);
  }
  for (const doc of PAPER) {
    await page.goto(base + doc);
    const m = await page.evaluate(probe);
    check(m.shell !== 'dark' && m.frameDark === false && m.page === 'rgb(255, 255, 255)', doc + ': a page that draws kept pictures is light, and so is a frame in it', m);
  }
} finally { await plain.close(); server.close(); }

// ---------- 2. a recording replayed in the real extension ----------
const start = 1765000000000, duration = 9000, change = 5000;
const pageNode = (css, text) => ({ type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
  { type: 2, id: 3, tagName: 'head', attributes: {}, childNodes: [{ type: 2, id: 4, tagName: 'style', attributes: {}, childNodes: [{ type: 3, id: 5, textContent: css, isStyle: true }] }] },
  { type: 2, id: 6, tagName: 'body', attributes: {}, childNodes: [{ type: 2, id: 7, tagName: 'h1', attributes: {}, childNodes: [{ type: 3, id: 8, textContent: text }] }] },
] }] });
// a site with a light and a dark style, and one that is dark by its own design
const BOTH = 'body{background:rgb(255,255,255);color:rgb(17,17,17)}@media (prefers-color-scheme: dark){body{background:rgb(0,0,0);color:rgb(255,255,255)}}';
const OWN = 'body{background:rgb(16,16,16);color:rgb(238,238,238)}';
const WHITE = 'rgb(255, 255, 255)', BLACK = 'rgb(0, 0, 0)';
// notes: [ms into the recording, dark]; want: the page's ground before and after the change at 5 s
const PAGES = [
  { tabId: 1, url: 'https://shown-dark.test/', css: BOTH, text: 'Shown dark', notes: [[1, true]], want: [BLACK, BLACK] },
  { tabId: 2, url: 'https://shown-light.test/', css: BOTH, text: 'Shown light', notes: [[1, false]], want: [WHITE, WHITE] },
  { tabId: 3, url: 'https://no-note.test/', css: BOTH, text: 'No note', notes: [], want: [WHITE, WHITE] },
  { tabId: 4, url: 'https://own-dark.test/', css: OWN, text: 'Dark by design', notes: [[1, false]], want: ['rgb(16, 16, 16)', 'rgb(16, 16, 16)'] },
  { tabId: 5, url: 'https://changed.test/', css: BOTH, text: 'Changed', notes: [[1, false], [change, true]], want: [WHITE, BLACK] },
];
const note = (t, dark) => ({ type: 5, timestamp: start + t, data: { tag: 'abx-scheme', payload: { dark } } });
const dump = { format: 'afr-session', version: 2, session: { id: 'page-scheme', name: 'Five pages', startedAt: start, endedAt: start + duration },
  tabs: PAGES.map((p) => ({ tabId: p.tabId, url: p.url, title: p.text })),
  steps: PAGES.flatMap((p) => [2000, 7000].map((t) => ({ tabId: p.tabId, ts: start + t + p.tabId * 100, kind: 'click', verb: 'Clicked', target: p.text, url: p.url }))),
  chunks: PAGES.map((p) => ({ tabId: p.tabId, pageId: 'doc-' + p.tabId, t0: start, t1: start + duration, events: [
    { type: 4, timestamp: start, data: { href: p.url, width: 1280, height: 720 } },
    { type: 2, timestamp: start + 1, data: { node: pageNode(p.css, p.text), initialOffset: { left: 0, top: 0 } } },
    ...p.notes.map(([t, dark]) => note(t, dark)),
  ] })) };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-scheme-'));
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
  channel: 'chromium', headless: true, viewport: null, colorScheme: null, acceptDownloads: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1440,900'],
});
// every replay frame in a document, by the page's heading: the scheme the frame was given and the page's ground
const frames = () => Object.fromEntries([...document.querySelectorAll('iframe')].map((f) => { try { const w = f.contentWindow, body = w.document.body, text = body?.querySelector('h1')?.textContent;
  return text ? [text, { dark: w.matchMedia('(prefers-color-scheme: dark)').matches, ground: w.getComputedStyle(body).backgroundColor }] : null; } catch (e) { return null; } }).filter(Boolean));
// which pages are shown wrongly at this moment (0 before the change, 1 after); a page with no frame right now is not judged
const wrong = (seen, when) => PAGES.filter((p) => seen[p.text] && (seen[p.text].ground !== p.want[when] || seen[p.text].dark !== (p.want[when] === BLACK))).map((p) => [p.text, seen[p.text]]);
const judge = (label, seen, when, need = 1) => { const n = Object.keys(seen).length, bad = wrong(seen, when); check(n >= need && !bad.length, label + ' (' + n + ' pages shown)', bad.length ? bad : seen); };
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const page = await ctx.newPage();
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async (d) => { const store = await import('./db.js'), db = await store.openDB(); try { return await store.importDump(db, d); } finally { db.close(); } }, dump);
  await page.goto(origin + 'viewer.html?session=' + id);
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  check(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches) === false, 'the test system asks for no dark pages, like a light desktop');
  // a jump, and every tile brought to that time at once (a paused Grid refreshes its smaller tiles in turns)
  const at = async (ms) => { await page.evaluate((t) => { const a = window.__abx; a.T = a.model.start + t; a.stage.seek(a.T); a.stage.syncAll(true); }, ms); await page.waitForTimeout(700); return page.evaluate(frames); };

  await page.click('#mGrid');
  await page.waitForFunction((n) => [...document.querySelectorAll('.replayer-wrapper iframe')].filter((f) => f.contentDocument?.querySelector('h1')).length >= n, PAGES.length, { timeout: 30000 });
  judge('Studio, Grid, before the change: shown dark is dark, shown light and no note are light, dark by design is dark', await at(2500), 0, PAGES.length);
  judge('Studio, Grid, after the change: the page whose scheme changed is now dark, the others as before', await at(7000), 1, PAGES.length);
  judge('Studio, Grid, back before the change: it is light again', await at(2500), 0, PAGES.length);
  await page.click('#mDirector');
  judge('Studio, Director', await at(2500), 0);
  await page.click('[data-f="9x16"]');
  judge('Studio, 9:16', await at(2500), 0);
  await page.click('[data-f="16x9"]');
  if (await page.locator('#mTask').count()) { await page.click('#mTask'); await page.waitForTimeout(1500); judge('Studio, Task view, before the change', await at(2500), 0); judge('Studio, Task view, after the change', await at(7000), 1); await page.click('#mDirector'); }
  else check(false, 'Studio has a Task view to test');

  // the export window draws its own frames
  await page.evaluate(() => { window.__abxExportInStudio = true; });
  await page.click('#export');
  await page.waitForSelector('#insExport[data-open]');
  await page.click('[data-kind="video"]');
  await page.click('[data-length="full"]').catch(() => {});
  await page.click('#insExport [data-go]');
  // wherever the export is drawn (a window of its own or a frame in Studio), look into every export.html document
  const exported = {};
  for (let i = 0; i < 160 && !(await page.evaluate(() => !!window.__abxLastExport?.status)); i++) {
    for (const p of ctx.pages()) for (const f of p.frames()) if (/export\.html/.test(f.url())) Object.assign(exported, await f.evaluate(frames).catch(() => ({})));
    await page.waitForTimeout(150);
  }
  const badExport = PAGES.filter((p) => exported[p.text] && (!p.want.includes(exported[p.text].ground) || exported[p.text].dark !== (exported[p.text].ground === BLACK))).map((p) => [p.text, exported[p.text]]);
  check(Object.keys(exported).length >= 1 && !badExport.length, 'video export: each page drawn for it has the scheme it was shown in (' + Object.keys(exported).join(', ') + ')', { exported, badExport });
  await page.waitForFunction(() => window.__abxLastExport?.status, null, { timeout: 120000 }).catch(() => {});

  // the offline file plays the pages with the same notes
  const download = ctx.waitForEvent('download', { timeout: 120000 }).catch(() => null);
  await page.click('#export');
  await page.waitForSelector('#insExport[data-open]');
  await page.click('[data-kind="handoff"]');
  await page.click('#insExport [data-go]');
  const file = await download;
  let offline = null;
  if (file) {
    const saved = path.join(dir, 'offline.html'); await file.saveAs(saved);
    const off = await ctx.newPage(); await off.goto('file://' + saved);
    offline = await off.waitForFunction(() => { const f = document.querySelector('iframe'); const w = f?.contentWindow; const b = w?.document?.body; const h = b?.querySelector('h1')?.textContent;
      return h ? { text: h, dark: w.matchMedia('(prefers-color-scheme: dark)').matches, ground: w.getComputedStyle(b).backgroundColor, shell: getComputedStyle(document.documentElement).colorScheme } : null; }, null, { timeout: 30000 }).then((h) => h.jsonValue()).catch(() => null);
    await off.close();
  }
  const offPage = offline && PAGES.find((p) => p.text === offline.text);
  check(!!offPage && offPage.want.includes(offline.ground) && offline.dark === (offline.ground === BLACK), 'offline file: the page it opens on has the scheme it was shown in', offline);

  await page.goto(origin + 'library.html');
  await page.waitForSelector('.sc');
  const posters = await page.waitForFunction(() => { const f = document.querySelector('iframe.lb-poster-frame'); if (!f?.contentWindow) return null;
    return { painter: f.contentWindow.matchMedia('(prefers-color-scheme: dark)').matches }; }, null, { timeout: 20000 }).then((h) => h.jsonValue()).catch(() => null);
  check(!!posters && posters.painter === false, 'Library: the poster painter itself is light', posters);
  check(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme) === 'dark', 'Library: Offview\'s own page is still dark');
} finally {
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
assert.deepEqual(failures, []);
console.log('recorded page scheme: all checks passed');
