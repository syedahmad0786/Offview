// "Capture page styles": a stylesheet the capture library could not inline (another origin without CORS, a sheet
// that loaded late, an @import of another origin) is stored with the recording and replayed from the stored copy.
// A page on one origin, its assets on another; both servers log every request, so the suite can say who asked for
// what, with which headers. Checked: what is stored, what the model and the viewer show offline (computed colours,
// zero requests), the caps, a non-stylesheet answer, the setting, excluded and blur-all-text pages, Strict, a second
// recording joining, two loads of one page, and "styles missing" on the tab row, in health and in the model.
// Usage: node tests/e2e/styles.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-styles-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hits = []; // { server, path, dest, cookie, referer, origin, headers }
let version = 1;
let flips = 0;
const log = (server, req) => hits.push({ server, path: new URL(req.url, 'http://x').pathname, query: new URL(req.url, 'http://x').search, dest: req.headers['sec-fetch-dest'] || '',
  cookie: req.headers.cookie || '', referer: req.headers.referer || '', origin: req.headers.origin || '', headers: Object.keys(req.headers) });
const css = (res, text, extra = {}) => { res.writeHead(200, { 'Content-Type': 'text/css', ...extra }); res.end(text); };

const BIG_CSS = '.big{color:rgb(16,17,118)}\n' + '/* padding padding padding padding */\n'.repeat(460000); // 17 MB
// 17 MB as rule text too (a page reads a same-origin sheet through its rules, where comments are gone)
const BIG_SAME_CSS = '.bigsame{color:rgb(64,165,66)}\n' + Array.from({ length: 9000 }, (_, i) => '.r' + i + '{--v:' + 'b'.repeat(1900) + '}').join('\n');

// ---------- the assets, on another origin, without CORS ----------
const assets = http.createServer((req, res) => {
  log('assets', req);
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/cookie') { res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'assetsid=secret; Path=/' }); return res.end('<title>cookie set</title>'); }
  if (p === '/whoami') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<title>who</title>'); }
  if (p === '/nocors.css') return css(res, '.nocors{color:rgb(1,102,3)}\ninput[value="typed words"]{outline:0}\n.bg{background:url(img/bg.png)}\n@font-face{font-family:fx;src:url("font.woff2")}', { 'Cache-Control': 'max-age=3600' });
  if (p === '/cors.css') return css(res, '.cors{color:rgb(31,32,133)}', { 'Access-Control-Allow-Origin': '*' });
  if (p === '/foreign.css') return css(res, '.foreign{display:none}', { 'Access-Control-Allow-Origin': '*' });
  if (p === '/imported-nocors.css') return css(res, '.imported-x{color:rgb(4,5,106)}');
  // regression: sheets that are imported by an address without a scheme
  if (p === '/schemeless-link.css') return css(res, '.schemeless-link{color:rgb(70,71,172)}');
  if (p === '/schemeless-style.css') return css(res, '.schemeless-style{color:rgb(73,174,75)}');
  if (p === '/schemeless-late.css') return css(res, '.schemeless-late{color:rgb(176,77,78)}');
  if (p === '/with-import.css') return css(res, '@import url("deep.css") screen;\n.withimport{color:rgb(7,108,9)}');
  if (p === '/deep.css') return css(res, '.deep{color:rgb(10,11,112)}');
  if (p === '/late-nocors.css') return css(res, '.late-nocors{color:rgb(113,14,15)}');
  if (p === '/style-import.css') return css(res, '.style-import{color:rgb(19,120,21)}');
  if (p === '/async.css') return css(res, '.async{color:rgb(34,135,36)}');
  if (p === '/print.css') return css(res, '.print{color:rgb(37,38,139)}');
  if (p === '/disabled.css') return css(res, '.disabled{color:rgb(40,141,42)}');
  if (p === '/redirect.css') { res.writeHead(302, { Location: '/redirected.css' }); return res.end(); }
  if (p === '/redirected.css') return css(res, '.redirected{color:rgb(43,44,145)}');
  if (p === '/versioned.css') return css(res, '.versioned{color:rgb(' + (version === 1 ? '146,47,48' : '49,150,51') + ')}', { 'Cache-Control': 'no-store' });
  if (p === '/private-only.css') return css(res, '.private-only{color:rgb(52,53,154)}');
  // 16 MB is the most that is kept of one stylesheet
  if (p === '/big.css') return css(res, BIG_CSS);
  // a page served under a stylesheet's type (an error page, a sign-in page)
  if (p === '/page.css') return css(res, '<!doctype html><html><head><title>Sign in</title></head><body>.pagecss{color:rgb(55,156,57)}</body></html>');
  // a stylesheet for the page, something else for whoever asks next
  if (p === '/flip.css') {
    if (flips++ === 0) return css(res, '.flip{color:rgb(58,59,160)}', { 'Cache-Control': 'no-store' });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"flip":{"color":"none"}}');
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => assets.listen(0, '127.0.0.1', resolve));
const B = 'http://127.0.0.1:' + assets.address().port;

// ---------- the page ----------
const IDS = ['inline', 'same', 'imported', 'imported-x', 'nocors', 'cors', 'withimport', 'deep', 'style-import', 'async', 'redirected', 'versioned', 'slow', 'late-same', 'late-nocors', 'big', 'pagecss', 'flip', 'print', 'disabled', 'private-only'];
const fixture = (extraHead = '') => `<!doctype html><html><head><meta charset="utf-8"><title>Styles fixture</title>
<style>.inline{color:rgb(200,1,2)} p{color:rgb(0,0,0)}</style>
<link rel="stylesheet" href="/same.css">
<link rel="stylesheet" href="${B}/nocors.css">
<link rel="stylesheet" href="${B}/cors.css" crossorigin>
<link rel="stylesheet" href="${B}/with-import.css">
<link rel="stylesheet" href="${B}/async.css" media="print" onload="this.media='all'">
<link rel="stylesheet" href="${B}/redirect.css">
<link rel="stylesheet" href="${B}/versioned.css">
<link rel="stylesheet" href="${B}/print.css" media="print">
<link rel="stylesheet" href="${B}/disabled.css" disabled>
<link rel="stylesheet" href="${B}/big.css">
<link rel="stylesheet" href="${B}/page.css">
<link rel="stylesheet" href="${B}/flip.css">
<style>@import url("${B}/style-import.css");</style>${extraHead}
</head><body>
${IDS.map((id) => `<p id="${id}" class="${id}">${id}</p>`).join('\n')}
<button id="late">More styles</button><button id="slowly">Slow styles</button><button id="private">Private styles</button>
<script>
  const add = (href) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l); };
  document.getElementById('late').onclick = () => { add('/late-same.css'); add('${B}/late-nocors.css'); };
  document.getElementById('slowly').onclick = () => add('/slow.css');
  document.getElementById('private').onclick = () => add('${B}/private-only.css');
</script></body></html>`;
const site = http.createServer(async (req, res) => {
  log('site', req);
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/same.css') return css(res, `@import url("/imported.css");\n@import url("${B}/imported-nocors.css");\n.same{color:rgb(22,23,124)}`);
  if (p === '/imported.css') return css(res, '.imported{color:rgb(25,126,27)}');
  if (p === '/table') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(`<!doctype html><title>Late table</title><button>Load table</button><div style="width:400px"><table><tr><td>Stock</td><td>Min</td></tr></table></div>
      <script>document.querySelector('button').onclick=async()=>{
        const add=href=>new Promise(resolve=>{const link=document.createElement('link');link.rel='stylesheet';link.href=href;link.crossOrigin='anonymous';link.onload=resolve;document.head.append(link)});
        for(let i=0;i<40;i++)await add('/chunks/'+i+'.css');
        await add('${B}/foreign.css');
        await add('/chunks/import.css');
        await add('/chunks/large.css');
        for(let i=40;i<72;i++)await add('/chunks/'+i+'.css');
        document.querySelector('button').textContent='Ready';
      }</script>`);
  }
  if (p === '/chunks/import.css') return css(res, '@import url("/same-import.css");.late-import{display:none}');
  if (p === '/chunks/large.css') return css(res, `.large{--v:${'b'.repeat(65536)}}`);
  if (p === '/chunks/40.css') return css(res, 'table{width:50%;--background:url(icon.svg)}');
  if (p === '/chunks/41.css') return css(res, 'table{width:100%}');
  if (p.startsWith('/chunks/')) return css(res, '.part{display:block}');
  if (p === '/late-same.css') return css(res, '.late-same{color:rgb(125,26,27)}');
  if (p === '/slow.css') { await sleep(3000); return css(res, '.slow{color:rgb(28,29,130)}'); }
  // review of c3b174a: a readable sheet that imports a readable sheet above the 16 MB limit
  // (the page reads a same-origin sheet through its rules, where comments are gone: the imported sheet has real rules,
  // about 17 MB of them as rule text; the importing sheet is slow, so the recorder waits for the link's load event and
  // reads it with its import loaded)
  if (p === '/has-big-import.css') { await sleep(1500); return css(res, '@import url("/big-same.css");\n.hasbig{color:rgb(61,62,163)}'); }
  if (p === '/big-same.css') return css(res, BIG_SAME_CSS);
  if (p === '/bigimport') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><title>Big import</title><p class="hasbig">hasbig</p><p class="bigsame">bigsame</p>'); }
  // regression (browser regression: a NASA page): the page's own sheets and a <style> import a sheet of another
  // origin by an address without a scheme, "//host/a.css"
  const BARE = B.replace(/^http:/, '');
  if (p === '/schemeless.css') return css(res, `@import url('${BARE}/schemeless-link.css');\n.schemeless-own{color:rgb(67,68,169)}`);
  if (p === '/schemeless-late-own.css') { await sleep(1500); return css(res, `@import url("${BARE}/schemeless-late.css");\n.schemeless-late-own{color:rgb(79,180,81)}`); }
  if (p === '/schemeless') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(`<!doctype html><title>No scheme</title><link rel="stylesheet" href="/schemeless.css"><style>@import url("${BARE}/schemeless-style.css");</style><p>schemeless</p>`); }
  if (p === '/favicon.ico') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(fixture());
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const A = 'http://localhost:' + site.address().port;

const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1200) : '')); if (!ok) failed++; };
// requests for stylesheets that did not come from a page's own <link> or @import
const asked = (from = 0) => hits.slice(from).filter((h) => h.path.endsWith('.css') && h.dest !== 'style');
const byPage = (from = 0) => hits.slice(from).filter((h) => h.path.endsWith('.css') && h.dest === 'style');
const names = (list) => list.map((h) => h.path.slice(1, -4)).sort();

try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const control = await browser.newPage();
  await control.goto(E('settings.html'));
  for (const p of browser.pages()) if (p.url().includes('/library.html')) await p.close();
  const save = async (s = {}) => { await control.evaluate((x) => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {}, replayOffline: true, privateSuggested: false, ...x } }), s); await sleep(400); };
  await save();
  const msg = (m) => control.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const sw = (fn, arg) => (browser.serviceWorkers()[0] || worker).evaluate(fn, arg);
  const tabOf = (page) => control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, page.url());
  const person = (tabId) => msg({ cmd: 'start', scope: { mode: 'tabs', tabIds: [tabId] }, via: 'popup' });
  const personStop = () => msg({ cmd: 'stop', via: 'popup' });
  // What one recording holds: the stored style events, the tab rows, and what the replay model has in place of
  // each stylesheet (per full snapshot, in order). Stylesheet text is reported by the class names found in it.
  const look = (sid) => control.evaluate(async ([id, ids]) => {
    const { openDB, loadSession } = await import('/db.js');
    const { buildSession } = await import('/core/session.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, id);
      const marks = (text) => ids.filter((c) => new RegExp('\\.' + c + '\\s*\\{').test(String(text)));
      const stored = [];
      let addresses = 0;
      for (const c of dump.chunks) for (const e of c.events || []) {
        if (e.type === 5 && e.data && e.data.tag === 'abx-style') stored.push({ pageId: c.pageId, id: e.data.payload.id ?? null, href: e.data.payload.href, length: e.data.payload._cssText.length, marks: marks(e.data.payload._cssText), text: e.data.payload._cssText.length < 600 ? e.data.payload._cssText : '' });
      }
      const model = buildSession(dump);
      const sheets = (node, out = []) => {
        const a = node.attributes || {};
        if (node.tagName === 'link' && (a._cssText != null || /stylesheet/.test(a.rel || ''))) out.push({ href: a.href || null, rel: a.rel || null, media: a.media || null, marks: a._cssText != null ? marks(a._cssText) : null, imports: a._cssText != null ? (a._cssText.match(/@import/g) || []).length : 0 });
        if (node.isStyle) out.push({ style: true, marks: marks(node.textContent), imports: (node.textContent.match(/@import/g) || []).length });
        for (const c of node.childNodes || []) sheets(c, out);
        return out;
      };
      const tabs = model.tabs.map((t) => ({
        tabId: t.tabId, stylesMissing: t.stylesMissing || 0, stylesMissingAt: t.stylesMissingAt || null,
        snapshots: t.events.filter((e) => e.type === 2).map((e) => sheets(e.data.node)),
        added: t.events.filter((e) => e.type === 3 && e.data.source === 0).flatMap((e) => (e.data.adds || []).flatMap((x) => sheets(x.node))),
        leftover: t.events.filter((e) => e.type === 5 && e.data.tag === 'abx-style').length,
      }));
      for (const t of tabs) for (const s of [...t.snapshots.flat(), ...t.added]) if (s.href) addresses++;
      return { stored, rows: dump.tabs.map((r) => ({ tabId: r.tabId, stylesMissing: r.stylesMissing || 0, stylesMissingAt: r.stylesMissingAt || null, keys: (r.stylesMissingKeys || []).length, row: JSON.stringify(r) })), tabs, addresses, bytes: dump.session.bytesStored };
    } finally { db.close(); }
  }, [sid, IDS]);
  // the product's own viewer, offline: the computed colour of each paragraph in the replayed page
  async function viewed(sid) {
    const p = await browser.newPage();
    await p.goto(E('viewer.html?session=' + sid + '&t=99999999')); // opens at the end of the recording
    await p.waitForFunction(() => window.__abx?.stage && document.querySelector('.tile iframe')?.contentDocument?.getElementById('inline'), null, { timeout: 30000 });
    await sleep(2000);
    const out = await p.evaluate((ids) => {
      const frames = [...document.querySelectorAll('.tile iframe')];
      const doc = frames[frames.length - 1].contentDocument;
      return { frames: frames.length, at: Math.round(window.__abx.T - window.__abx.model.start), length: Math.round(window.__abx.model.end - window.__abx.model.start), left: doc.querySelectorAll('link[href]').length,
        colours: Object.fromEntries(ids.map((id) => [id, doc.getElementById(id) ? doc.defaultView.getComputedStyle(doc.getElementById(id)).color : null])) };
    }, IDS);
    await p.close();
    return out;
  }
  const COLOURS = { inline: 'rgb(200, 1, 2)', same: 'rgb(22, 23, 124)', imported: 'rgb(25, 126, 27)', 'imported-x': 'rgb(4, 5, 106)', nocors: 'rgb(1, 102, 3)', cors: 'rgb(31, 32, 133)', withimport: 'rgb(7, 108, 9)', deep: 'rgb(10, 11, 112)',
    'style-import': 'rgb(19, 120, 21)', async: 'rgb(34, 135, 36)', redirected: 'rgb(43, 44, 145)', versioned: 'rgb(146, 47, 48)', slow: 'rgb(28, 29, 130)', 'late-same': 'rgb(125, 26, 27)', 'late-nocors': 'rgb(113, 14, 15)' };
  const PLAIN = 'rgb(0, 0, 0)';

  // a cookie of the asset host, so a request that carried credentials would show it
  const cookiePage = await browser.newPage();
  await cookiePage.goto(B + '/cookie');
  await cookiePage.goto(B + '/whoami');
  check('the asset host has a cookie that a request with credentials carries', hits.some((h) => h.path === '/whoami' && h.cookie.includes('assetsid=secret')), hits.filter((h) => h.path === '/whoami'));
  await cookiePage.close();

  // ---------- 1. the setting on (default): the person's recording ----------
  const page = await browser.newPage();
  await page.goto(A + '/page');
  await page.waitForLoadState('load');
  const tab = await tabOf(page);
  const before = await page.evaluate(() => ({ sheets: document.styleSheets.length, nodes: document.querySelectorAll('style,link').length }));
  await page.click('#slowly'); // a same-origin sheet that is still loading when the recording takes its first snapshot
  let mark = hits.length;
  const R1 = await person(tab);
  check('the recording starts', R1 && R1.ok !== false && !!R1.sessionId, R1);
  await sleep(5000);
  await page.click('#late');
  await sleep(3000);
  const health = await msg({ cmd: 'health' });
  const one = asked(mark);
  check('the worker asked once for each stylesheet the page could not read, and for nothing else',
    JSON.stringify(names(one)) === JSON.stringify(['async', 'big', 'deep', 'flip', 'imported-nocors', 'late-nocors', 'nocors', 'page', 'redirect', 'redirected', 'style-import', 'versioned', 'with-import'].sort()), names(one));
  check('never for a sheet the page can read (same origin, CORS, loaded late), a print sheet or a switched-off sheet',
    !one.some((h) => h.server === 'site' || ['/cors.css', '/print.css', '/disabled.css'].includes(h.path)), one.map((h) => h.server + h.path));
  check('those requests carry no cookie, no referrer, no Origin and no header of ours',
    one.length > 0 && one.every((h) => !h.cookie && !h.referer && !h.origin && h.dest === 'empty' && h.headers.every((k) => /^(host|connection|user-agent|accept|accept-encoding|accept-language|cache-control|pragma|sec-fetch-(site|mode|dest|storage-access)|sec-ch-ua(-mobile|-platform)?|priority)$/.test(k))),
    one.map((h) => ({ path: h.path, cookie: h.cookie, referer: h.referer, origin: h.origin, headers: h.headers })).slice(0, 3));
  check('nothing but stylesheets was asked for (no image, no font named in a stylesheet)', !hits.some((h) => /bg\.png|font\.woff2/.test(h.path)), hits.filter((h) => /png|woff/.test(h.path)));
  const after = await page.evaluate(() => ({ sheets: document.styleSheets.length, nodes: document.querySelectorAll('style,link').length }));
  check('the page itself is not touched: only its own three late links were added', after.nodes === before.nodes + 3 && after.sheets === before.sheets + 3, { before, after });
  const h1 = health && (health.health || health);
  check('health says styles are missing for the tab: degraded, not failing, and names no address',
    h1 && h1.state === 'degraded' && h1.problems.some((p) => p.code === 'styles_missing' && p.tabId === tab) && !/127\.0\.0\.1|localhost|\.css/.test(JSON.stringify(h1)), h1);

  // ---------- 2. an agent's recording joins the same document: its own copy, from the worker's memory ----------
  mark = hits.length;
  const R2 = await sw(([t]) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [t], share: true, startedBy: { agent: 'aside', via: 'page', callerKey: 'styles-join' } }), [tab]);
  check('an agent recording joins the tab', R2 && R2.ok !== false && !!R2.sessionId, R2);
  await sleep(4000);
  check('joining asks the network for nothing: neither the stored sheets again nor the refused ones', asked(mark).length === 0 && byPage(mark).length === 0, names(asked(mark)));
  await sw(() => globalThis.ABX.sessions.stop({ callerKey: 'styles-join' }));
  await personStop();
  await sleep(1500);

  const L1 = await look(R1.sessionId);
  const t1 = L1.tabs[0];
  const firstSnap = t1 ? t1.snapshots[0] : [];
  const has = (list, mark2) => list.some((s) => s.marks && s.marks.includes(mark2) && !s.href);
  check('stored: one style event per sheet the library left as an address, each with that sheet\'s rules',
    ['nocors', 'withimport', 'imported-x', 'style-import', 'async', 'redirected', 'versioned', 'slow', 'late-same', 'late-nocors'].every((m) => L1.stored.some((s) => s.marks.includes(m))) &&
    !L1.stored.some((s) => ['big', 'pagecss', 'flip', 'print', 'disabled'].some((m) => s.marks.includes(m))), L1.stored.map((s) => s.href.replace(/^.*\//, '') + ':' + s.marks));
  const nocors = L1.stored.find((s) => s.marks.includes('nocors'));
  check('stored text is the sheet as served (attribute selectors kept), its addresses made absolute',
    nocors && nocors.text.includes('input[value="typed words"]') && nocors.text.includes('url("' + B + '/img/bg.png")') && nocors.text.includes('url("' + B + '/font.woff2")'), nocors);
  const withImport = L1.stored.find((s) => s.marks.includes('withimport'));
  check('an @import inside a fetched sheet is fetched the same way and put in place', withImport && withImport.marks.includes('deep') && withImport.text.includes('@media screen {.deep') && !withImport.text.includes('@import'), withImport);
  check('the model: every such <link> has its rules and no address; the first snapshot is already styled',
    t1 && ['nocors', 'withimport', 'deep', 'async', 'redirected', 'versioned', 'slow'].every((m) => has(firstSnap, m)) && ['late-same', 'late-nocors'].every((m) => has(t1.added, m)), { firstSnap, added: t1 && t1.added });
  check('the model: the @import left in an inlined sheet and in a <style> is replaced by the stored rules',
    firstSnap.some((s) => s.marks && s.marks.includes('same') && s.marks.includes('imported') && s.marks.includes('imported-x') && s.imports === 0) && firstSnap.some((s) => s.style && s.marks.includes('style-import') && s.imports === 0), firstSnap);
  const stillAddress = [...firstSnap, ...(t1 ? t1.added : [])].filter((s) => s.href).map((s) => s.href.replace(/^.*\//, '')).sort();
  check('only the sheets that could not be had, the print sheet and the switched-off sheet are still an address', JSON.stringify([...new Set(stillAddress)]) === JSON.stringify(['big.css', 'disabled.css', 'flip.css', 'page.css', 'print.css']), stillAddress);
  const row1 = L1.rows.find((r) => r.tabId === tab);
  check('"styles missing": the tab row counts the three sheets that could not be had (too large, a page, not a stylesheet), with a time and no address',
    row1 && row1.stylesMissing === 3 && row1.keys === 3 && row1.stylesMissingAt > 0 && !/big\.css|page\.css|flip\.css/.test(row1.row.replace(/"url":"[^"]*"/, '')), row1);
  check('the model says it too, and hands on no event that only carried stylesheet text', t1 && t1.stylesMissing === 3 && t1.stylesMissingAt === row1.stylesMissingAt && t1.leftover === 0, t1 && { n: t1.stylesMissing, at: t1.stylesMissingAt, leftover: t1.leftover });
  const diag = (await msg({ cmd: 'diag.export' })).entries.filter((e) => /^style\./.test(e.type));
  const reasons = diag.filter((e) => e.type === 'style.fetch' && !e.ok).map((e) => e.reason).sort();
  // every request is listed by site and size (regression contract): the address cut to its origin, never a path
  const fetches = diag.filter((e) => e.type === 'style.fetch');
  check('the log has a reason word for each refusal (size, type, type), and each request by site and size, with no path or file name',
    JSON.stringify(reasons) === JSON.stringify(['size', 'type', 'type']) && fetches.filter((e) => e.ok).length === 9 &&
    fetches.every((e) => /^https?:\/\/[^/]+$/.test(e.origin || '') && (!e.ok || e.bytes > 0)) && !/\.css|[a-z0-9]\/[a-z]/i.test(JSON.stringify(diag).replace(/https?:\/\//g, '')),
    { reasons, ok: fetches.filter((e) => e.ok).length, sample: diag.slice(0, 3) });

  const L2 = await look(R2.sessionId);
  const t2 = L2.tabs[0];
  check('the joining recording has its own copy of every sheet and its own "styles missing"',
    t2 && ['nocors', 'withimport', 'deep', 'async', 'redirected', 'versioned', 'late-nocors', 'slow', 'late-same'].every((m) => has(t2.snapshots[0], m)) && t2.stylesMissing === 3 && L2.stored.length >= 7, { snap: t2 && t2.snapshots[0], missing: t2 && t2.stylesMissing, stored: L2.stored.length });

  // ---------- the viewer, offline ----------
  mark = hits.length;
  const v1 = await viewed(R1.sessionId);
  const wrong = Object.entries(COLOURS).filter(([id, c]) => v1.colours[id] !== c).map(([id, c]) => id + ' ' + v1.colours[id] + ' not ' + c);
  check('offline viewer: every captured stylesheet is applied (computed colour of each paragraph)', wrong.length === 0, wrong);
  check('offline viewer: the sheets that could not be had leave their paragraphs plain', ['big', 'pagecss', 'flip'].every((id) => v1.colours[id] === PLAIN), v1.colours);
  check('offline viewer: at the end of the recording, zero requests to the asset origin and to the page origin, no <link> with an address left', hits.length === mark && v1.at >= v1.length - 200 && v1.left === 0, { hits: hits.slice(mark).map((h) => h.server + h.path), at: v1.at, length: v1.length, left: v1.left, frames: v1.frames });

  // ---------- 3. two loads of one page: a sheet that changed is not applied to the other load ----------
  mark = hits.length;
  const R3 = await person(tab);
  await sleep(2500);
  version = 2;
  await page.reload();
  await page.waitForLoadState('load');
  await sleep(4000);
  await personStop();
  await sleep(1500);
  const L3 = await look(R3.sessionId);
  const versions = L3.stored.filter((s) => s.marks.includes('versioned')).map((s) => (/rgb\(([^)]*)\)/.exec(s.text) || [])[1]);
  check('each load of the page stored the sheet it had', L3.stored.filter((s) => s.marks.includes('versioned')).length === 2 && new Set(L3.stored.map((s) => s.pageId)).size === 2 && versions.includes('146,47,48') && versions.includes('49,150,51'), versions);
  const v3 = await viewed(R3.sessionId);
  check('replay ends on the second load with the second sheet', v3.colours.versioned === 'rgb(49, 150, 51)' && v3.colours.nocors === COLOURS.nocors, v3.colours);
  const perUrl = {};
  for (const h of asked(0)) perUrl[h.path] = (perUrl[h.path] || 0) + 1;
  check('no address was asked for more than once per load of the page', Object.values(perUrl).every((n) => n <= 3), perUrl);

  // ---------- 4. Strict: fetched too, stored as served ----------
  await save({ strictPrivacy: true });
  const strictPage = await browser.newPage();
  await strictPage.goto(A + '/strict');
  await strictPage.waitForLoadState('load');
  mark = hits.length;
  const R4 = await person(await tabOf(strictPage));
  await sleep(4000);
  await personStop();
  await sleep(1500);
  const L4 = await look(R4.sessionId);
  const strictNocors = L4.stored.find((s) => s.marks.includes('nocors'));
  // (the worker's own cache answers for the sheets it fetched before and may keep; the others are asked for again)
  check('Strict: the unreadable sheets are captured too, text as served, from the cache where the sheet allows it',
    !names(asked(mark)).includes('nocors') && names(asked(mark)).includes('versioned') && strictNocors && strictNocors.text === nocors.text && has(L4.tabs[0].snapshots[0], 'nocors') && has(L4.tabs[0].snapshots[0], 'versioned') && L4.tabs[0].stylesMissing === 3,
    { asked: names(asked(mark)), strictNocors, missing: L4.tabs[0].stylesMissing });
  check('Strict: a stored address is scrubbed, and the text still finds its <link> (matched by node)', strictNocors && !strictNocors.href.includes('127.0.0.1') && L4.stored.every((s) => !s.id || Number.isInteger(s.id)), strictNocors && strictNocors.href);
  await strictPage.close();

  // ---------- 5. the setting off: today's behaviour, and "styles missing" ----------
  await save({ captureStyles: false });
  const offPage = await browser.newPage();
  await offPage.goto(A + '/off');
  await offPage.waitForLoadState('load');
  mark = hits.length;
  const R5 = await person(await tabOf(offPage));
  await sleep(2500);
  await offPage.click('#late');
  await sleep(2500);
  const h5raw = await msg({ cmd: 'health' });
  const h5 = h5raw && (h5raw.health || h5raw);
  await personStop();
  await sleep(1500);
  const L5 = await look(R5.sessionId);
  check('setting off: the worker asks for nothing and nothing is stored', asked(mark).length === 0 && L5.stored.length === 0, { asked: names(asked(mark)), stored: L5.stored.length });
  const off = L5.tabs[0];
  check('setting off: the links stay addresses, as before', off && !has(off.snapshots[0], 'nocors') && off.snapshots[0].some((s) => s.href === B + '/nocors.css') && off.added.some((s) => s.href && s.href.endsWith('/late-same.css')), off && off.snapshots[0]);
  // nocors, with-import, async, redirect, versioned, big, page, flip; the two imports; the two late links. Not print, not disabled.
  check('setting off: every sheet the recording does not have is counted missing (12), not the print or switched-off sheet', off && off.stylesMissing === 12 && L5.rows[0].stylesMissing === 12, off && off.stylesMissing);
  check('setting off: health says styles are missing', h5 && h5.problems.some((p) => p.code === 'styles_missing'), h5);
  mark = hits.length;
  const v5 = await viewed(R5.sessionId);
  check('setting off: offline replay shows those paragraphs plain and still asks for nothing', v5.colours.nocors === PLAIN && v5.colours['late-same'] === PLAIN && v5.colours.same === COLOURS.same && hits.length === mark, v5.colours);
  await offPage.close();

  // ---------- 6. blur-all-text and excluded pages: never fetched for; checked in the worker ----------
  await save({ privateSites: ['localhost/private'], exclusions: ['localhost/excluded'] });
  const privatePage = await browser.newPage();
  await privatePage.goto(A + '/private/page');
  await privatePage.waitForLoadState('load');
  mark = hits.length;
  const R6 = await person(await tabOf(privatePage));
  await sleep(2500);
  await privatePage.click('#late');
  await sleep(2500);
  await personStop();
  await sleep(1500);
  const L6 = await look(R6.sessionId);
  const priv = L6.tabs[0];
  check('blur-all-text page: the worker asks for nothing', asked(mark).length === 0, names(asked(mark)));
  check('blur-all-text page: a late same-origin sheet is still read in the page; the others are counted missing',
    priv && has(priv.added, 'late-same') && !has(priv.snapshots[0], 'nocors') && priv.stylesMissing === 11, priv && { missing: priv.stylesMissing, added: priv.added });
  await privatePage.close();

  // a page that becomes a blur-all-text page without a new document (the address changes from script)
  await save({ privateSites: ['localhost/private'], exclusions: ['localhost/excluded'] });
  const movedPage = await browser.newPage();
  await movedPage.goto(A + '/moves');
  await movedPage.waitForLoadState('load');
  const R7 = await person(await tabOf(movedPage));
  await sleep(2500);
  await movedPage.evaluate(() => history.pushState({}, '', '/private/now'));
  await sleep(1200);
  mark = hits.length;
  await movedPage.click('#private');
  await sleep(2500);
  check('a document that now shows a blur-all-text address: its new sheet is loaded by the page and not asked for by the worker',
    byPage(mark).some((h) => h.path === '/private-only.css') && asked(mark).length === 0, { page: names(byPage(mark)), asked: names(asked(mark)) });
  await personStop();
  await sleep(1200);
  await movedPage.close();

  const excludedPage = await browser.newPage();
  await excludedPage.goto(A + '/excluded/page');
  await excludedPage.waitForLoadState('load');
  mark = hits.length;
  const R8 = await person(await tabOf(excludedPage));
  await sleep(2500);
  await excludedPage.click('#late');
  await sleep(2000);
  await personStop();
  await sleep(1200);
  check('excluded page: the worker asks for nothing', asked(mark).length === 0, { start: R8, asked: names(asked(mark)) });
  await excludedPage.close();
  void R7;

  // review of c3b174a: an imported sheet over the limit was dropped in silence (its rules replaced by nothing and
  // nothing counted). It must be counted as missing; the importing sheet's own rules are kept. The link is added
  // after the recording started, so the recorder reads it itself (a sheet present at the first snapshot is inlined
  // by the capture library, whole).
  await save({ privateSites: [], exclusions: [] });
  const bigPage = await browser.newPage();
  await bigPage.goto(A + '/bigimport');
  await bigPage.waitForLoadState('load');
  const bigTab = await tabOf(bigPage);
  const R9 = await person(bigTab);
  await sleep(2500);
  await bigPage.evaluate(() => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/has-big-import.css'; document.head.appendChild(l); });
  await sleep(6000);
  await personStop();
  await sleep(1500);
  const L9 = await look(R9.sessionId);
  const t9 = L9.tabs.find((t) => t.tabId === bigTab);
  const link9 = (t9?.added || []).find((s) => !s.style);
  const text9 = L9.stored.map((s) => s.text || '').join('\n');
  check('an imported stylesheet over the limit is counted as missing, and the sheet that imports it keeps its own rules',
    !!t9 && t9.stylesMissing === 1 && !!link9 && link9.marks !== null && /\.hasbig\s*\{/.test(text9) && !/\.bigsame\s*\{/.test(text9) &&
    // the import was read in the page and found too large there (its line was written by the recorder, with the space it puts before the semicolon)
    /@import url\("[^"]*\/big-same\.css"\) ;/.test(text9), t9 && { missing: t9.stylesMissing, link: link9, stored: L9.stored.map((s) => [s.href, s.length, (s.text || '').slice(0, 90)]) });
  await bigPage.close();

  // regression: an @import written without a scheme ("//host/a.css") was counted as missing ("address") and never
  // asked for. It has the scheme of its sheet, and is fetched like any other import: once, with no cookie.
  const bare = await browser.newPage();
  await bare.goto(A + '/schemeless');
  await bare.waitForLoadState('load');
  const bareTab = await tabOf(bare);
  mark = hits.length;
  const R10 = await person(bareTab);
  await sleep(2500);
  // a sheet added after the start is read by the recorder itself: the same rule there
  await bare.evaluate(() => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/schemeless-late-own.css'; document.head.appendChild(l); });
  await sleep(6000);
  await personStop();
  await sleep(1500);
  const L10 = await look(R10.sessionId);
  const t10 = L10.tabs.find((t) => t.tabId === bareTab);
  const text10 = L10.stored.map((s) => s.text || '').join('\n');
  const asked10 = asked(mark);
  check('imports without a scheme: each is asked for once by the worker, with no cookie and no referrer',
    JSON.stringify(names(asked10)) === JSON.stringify(['schemeless-late', 'schemeless-link', 'schemeless-style']) && asked10.every((h) => !h.cookie && !h.referer && !h.origin), asked10);
  check('imports without a scheme: their rules are stored and nothing is counted as missing',
    !!t10 && t10.stylesMissing === 0 && L10.rows.every((r) => r.stylesMissing === 0) && ['schemeless-link', 'schemeless-style', 'schemeless-late'].every((c) => new RegExp('\\.' + c + '\\s*\\{').test(text10)),
    t10 && { missing: t10.stylesMissing, rows: L10.rows.map((r) => r.stylesMissing), stored: L10.stored.map((s) => [s.href, s.length, (s.text || '').slice(0, 90)]) });
  check('imports without a scheme: the model has no @import left in those sheets',
    !!t10 && t10.snapshots[0].length === 2 && t10.snapshots[0].every((s) => s.imports === 0) && t10.added.filter((s) => !s.style).every((s) => s.imports === 0) && t10.leftover === 0,
    t10 && { first: t10.snapshots[0], added: t10.added });
  await bare.close();

  for (const captureStyles of [true, false]) {
    await save({ captureStyles });
    const table = await browser.newPage();
    await table.goto(A + '/table');
    const tabId = await tabOf(table);
    const recording = await person(tabId);
    await sleep(700);
    mark = hits.length;
    await table.click('button');
    await table.getByText('Ready').waitFor();
    await sleep(1100);
    await personStop();
    const model = await look(recording.sessionId);
    const seen = model.stored.map(s => s.href);
    if (captureStyles) {
      // 75 late sheets on one document, more than the 40 that used to be the most: every one is kept, each read in
      // the page (they are the page's own, or sent with CORS), so the worker asks for nothing.
      check('no extra request for late table styles with capture true', asked(mark).length === 0, names(asked(mark)));
      check('every one of the 75 late sheets is stored, with its link identity and relative URLs', new Set(seen).size === 75 &&
        model.stored.some(s => s.href === A + '/chunks/40.css' && s.text.includes(A + '/chunks/icon.svg')) &&
        ['/chunks/0.css', '/chunks/71.css', '/chunks/large.css', '/chunks/import.css'].every(p => seen.includes(A + p)) && seen.includes(B + '/foreign.css'), seen.slice(-5));
      check('no sheet is dropped for being one too many: none is counted as missing', model.tabs[0].stylesMissing === 0, { missing: model.tabs[0].stylesMissing });
      mark = hits.length;
      const replay = await browser.newPage();
      await replay.goto(E('viewer.html?session=' + recording.sessionId + '&t=99999999'));
      await replay.waitForFunction(() => document.querySelector('.tile iframe')?.contentDocument?.querySelector('button')?.textContent === 'Ready');
      const width = await replay.evaluate(() => document.querySelector('.tile iframe').contentDocument.querySelector('table').offsetWidth);
      check('offline replay applies late styles in cascade order without requests', width === 400 && hits.length === mark, width);
      await replay.close();
    } else {
      check('no extra request for late table styles with capture false', asked(mark).length === 0, names(asked(mark)));
      check('style opt-out skips even small local chunks', !seen.length && model.tabs[0].stylesMissing === 75, seen.length);
    }
    await table.close();
  }
} catch (e) {
  failed++;
  console.log('FAIL the suite ran to its end  ' + (e && e.stack ? e.stack : e));
} finally {
  await browser.close().catch(() => {});
  site.close(); assets.close();
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? failed + ' check(s) failed' : 'all checks passed');
process.exit(failed ? 1 : 0);
