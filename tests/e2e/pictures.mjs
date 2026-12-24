// "Save pictures and fonts": the pictures and web fonts a recorded page loaded are stored with the recording and
// replayed from the stored copy (synthetic fixture). A page on one origin, its pictures, stylesheet and font on
// another without CORS; both servers log every request. Checked: what the worker asks for and with which headers,
// what is stored, the count of what could not be had (tab row, health, model), what Studio shows offline after the
// browser was restarted (every picture painted, the font loaded, the candidate the browser chose for a srcset and a
// <picture>, zero requests), a recording with more stylesheets than the old limit of 40, the setting off, and
// excluded and blur-all-text pages.
// Usage: node tests/e2e/pictures.mjs
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-pictures-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FONT = await fs.readFile(fileURLToPath(new URL('../../extension/ui/fonts/JetBrainsMono-Regular.woff2', import.meta.url)));

// a PNG of one colour, w by h
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0); return Buffer.concat([len, body, crc]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3])]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}
// name -> [width, height]: each picture has its own size, so a reader can tell which one is shown
const SIZES = { pic: [31, 11], bg: [32, 12], cors: [33, 13], inline: [34, 14], late: [35, 15], small: [36, 16], large: [72, 32], wide: [37, 17], narrow: [38, 18], secret: [39, 19], own: [40, 20], shadow: [41, 21],
  tile: [48, 28], refusal: [49, 29],
  adopted: [42, 22], shadowbg: [43, 23], ruled: [44, 24], lateadopted: [45, 25], poster: [46, 26], vector: [47, 27] };
const PNGS = Object.fromEntries(Object.entries(SIZES).map(([name, [w, h]], i) => [name, png(w, h, [40 + i * 15, 120, 200 - i * 10])]));

const hits = []; // { server, path, dest, cookie, referer, origin }
const log = (server, req) => hits.push({ server, path: new URL(req.url, 'http://x').pathname, dest: req.headers['sec-fetch-dest'] || '', cookie: req.headers.cookie || '', referer: req.headers.referer || '', origin: req.headers.origin || '', headers: Object.keys(req.headers) });
const send = (res, type, body, extra = {}) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=3600', ...extra }); res.end(body); };

// ---------- pictures, a stylesheet and a font on another origin, without CORS ----------
const assets = http.createServer((req, res) => {
  log('assets', req);
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/cookie') { res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'assetsid=secret; Path=/' }); return res.end('<title>cookie set</title>'); }
  if (p === '/redirect.png') {
    res.writeHead(302, { Location: req.headers['sec-fetch-dest'] === 'image' ? '/img/pic.png' : '/unused/redirect.png', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (p === '/chart') return send(res, 'image/png', PNGS[chart], { 'Cache-Control': 'no-store' });
  if (p === '/layer.css') return send(res, 'text/css', '#layer{width:80px;height:40px;background:linear-gradient(black,transparent),url(/layer.png)}');
  if (p === '/layer.png') return send(res, 'image/png', PNGS.bg);
  if (p === '/one' || p === '/two') return send(res, 'image/png', PNGS[p === '/one' ? 'small' : 'wide']);
  // the page's stylesheet: a background and a font it uses, and a background and a font nothing on the page uses
  if (p === '/theme.css') return send(res, 'text/css', '.banner{width:320px;height:120px;background:url(img/bg.png)}\n.unused{background:url(img/unused.png)}\n@font-face{font-family:Brand;src:url("font/brand.woff2") format("woff2")}\n@font-face{font-family:Never;src:url("font/never.woff2") format("woff2")}\n.brand{font-family:Brand,monospace}');
  if (p.startsWith('/chunk/')) return send(res, 'text/css', '.c' + p.slice(7, -4) + '{outline:1px solid rgb(1,2,' + p.slice(7, -4) + ')}');
  if (p === '/font/brand.woff2') return send(res, 'font/woff2', FONT, { 'Access-Control-Allow-Origin': '*' }); // a browser loads a font of another origin only with CORS
  // a picture the site hands only to its own page (stands for one that needs the site's sign-in)
  if (p === '/img/secret.png') { if (req.headers['sec-fetch-dest'] !== 'image') { res.writeHead(403); return res.end('sign in'); } return send(res, 'image/png', PNGS.secret, { 'Cache-Control': 'no-store' }); }
  // a page served under a picture's name and type
  if (p === '/img/fake.png') return send(res, 'image/png', '<!doctype html><html><body>not a picture</body></html>');
  // a map host: a request without the page's referrer gets a picture that says so, as a good answer. varied.png is kept
  // by the browser only for requests that name no origin, so a second read of it goes out
  if (p.startsWith('/tile/')) return req.headers.referer
    ? send(res, 'image/png', PNGS.tile, { 'Access-Control-Allow-Origin': '*', ...(p.endsWith('varied.png') && { Vary: 'Origin' }) })
    : send(res, 'image/png', PNGS.refusal, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache', 'X-Blocked': 'Access denied' });
  if (p === '/img/cors.png') return send(res, 'image/png', PNGS.cors, { 'Access-Control-Allow-Origin': '*' });
  const m = /^\/img\/(\w+)\.png$/.exec(p);
  if (m && PNGS[m[1]]) return send(res, 'image/png', PNGS[m[1]]);
  res.writeHead(404); res.end();
});
await new Promise((resolve) => assets.listen(0, '127.0.0.1', resolve));
const B = 'http://127.0.0.1:' + assets.address().port;
let chart = 'pic';
const evidence = `<!doctype html><style>
  #target { width: 60px; height: 40px; background: url(${B}/unused/overridden.png) }
  @media print { #target { background: url(${B}/unused/print.png) } }
  #target:hover { mask-image: url(${B}/unused/hover.png) }
  @font-face { font-family:Subset; src:url(${B}/font/brand.woff2); unicode-range:U+0041-005A }
  @font-face { font-family:Subset; src:url(${B}/unused/subset.woff2); unicode-range:U+4E00-9FFF }
  #target { font:20px Subset; }
</style>
<script>
  // before the element is there: otherwise the browser itself may load the picture this sheet replaces
  const sheet = new CSSStyleSheet();
  sheet.replaceSync('#target{background-image:url(${B}/one)}');
  document.adoptedStyleSheets = [sheet];
</script>
<link rel="stylesheet" href="${B}/layer.css"><div id="layer"></div>
<div id="target">ABC</div><div id="holder"></div>
<img id="current" src="${B}/chart"><img src="${B}/redirect.png">
<img srcset="${B}/img/wide.png 1x, ${B}/unused/unchosen.png 2x">
<div class="rr-block"><img src="${B}/img/large.png"><div style="background:url(${B}/img/narrow.png)">Hidden</div></div>
<input id="typed"><div id="result"></div>
<script>
  const shadow = document.getElementById('holder').attachShadow({mode:'open'});
  shadow.innerHTML = '<p>Inside</p>';
  const child = new CSSStyleSheet();
  child.replaceSync('p.missing{background-image:url(${B}/unused/shadow.png)}');
  shadow.adoptedStyleSheets = [child];
  window.replace = () => {
    document.querySelector('style').sheet.insertRule('@media print { #target { background: url(${B}/unused/inserted.png) } }', 0);
    sheet.replaceSync('#target{background-image:url(${B}/two)}');
  };
  window.result = () => {
    const image = document.createElement('img');
    image.srcset = '${B}/img/small.png?q=' + encodeURIComponent(document.getElementById('typed').value) + ' 1x';
    document.getElementById('result').append(image);
  };
</script>`;

// ---------- the page ----------
const CHUNKS = 60; // more stylesheets on one document than the old limit of 40
const fixture = `<!doctype html><html><head><meta charset="utf-8"><title>Pictures fixture</title>
<link rel="stylesheet" href="${B}/theme.css">
<style id="own-style">body{font:14px sans-serif} p{margin:4px 0} .box{width:50px;height:30px}</style>
</head><body>
<div id="banner" class="banner"></div>
<p id="brand" class="brand">Synthetic fixture store 0123456789</p>
<img id="pic" src="${B}/img/pic.png" alt="pic">
<img id="cors" src="${B}/img/cors.png" crossorigin="anonymous" alt="cors">
<img id="own" src="/img/own.png" alt="own">
<video id="video" width="46" height="26" poster="img/poster.png"></video>
<svg width="47" height="27"><image id="vector" width="47" height="27" href="img/vector.png"/></svg>
<img id="secret" src="${B}/img/secret.png" alt="secret">
<img id="fake" src="${B}/img/fake.png" alt="fake">
<img id="broken" src="${B}/img/broken.png" alt="broken">
<div id="inline" style="width:34px;height:14px;background-image:url(${B}/img/inline.png)"></div>
<img id="pick" srcset="${B}/img/small.png 1x, ${B}/img/large.png 2x" alt="pick">
<picture><source srcset="${B}/img/wide.png" media="(min-width: 600px)"><img id="art" src="${B}/img/narrow.png" alt="art"></picture>
<div id="host"></div>
<div id="adopted" class="box"></div><div id="ruled" class="box"></div><div id="lateadopted" class="box"></div><div id="host2"></div>
<div id="chunks">${Array.from({ length: CHUNKS }, (_, i) => '<span class="c' + i + '">' + i + '</span>').join('')}</div>
<button id="late">More</button>
<script>
  document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<img id="shadow" src="${B}/img/shadow.png" alt="shadow">';
  // stylesheets that are objects, not elements: one the document adopts (its picture written without a site, as a
  // script that builds a sheet writes it) and one a shadow root adopts (a picture of another origin)
  const sheet = (css) => { const s = new CSSStyleSheet(); s.replaceSync(css); return s; };
  document.adoptedStyleSheets = [sheet('#adopted{background-image:url(img/adopted.png)}')];
  const root2 = document.getElementById('host2').attachShadow({ mode: 'open' });
  root2.innerHTML = '<div id="inshadow" style="width:50px;height:30px"></div>';
  root2.adoptedStyleSheets = [sheet('#inshadow{background-image:url(${B}/img/shadowbg.png)}')];
  document.getElementById('late').onclick = () => {
    // later, by script: a rule put into a <style> and one more adopted sheet
    document.getElementById('own-style').sheet.insertRule('#ruled{background-image:url(img/ruled.png)}', 0);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet('#lateadopted{background-image:url(${B}/img/lateadopted.png)}')];
    const i = document.createElement('img'); i.id = 'latepic'; i.src = '${B}/img/late.png'; i.onload = () => { document.title = 'late loaded'; }; document.body.append(i);
    for (let n = 0; n < ${CHUNKS}; n++) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '${B}/chunk/' + n + '.css'; document.head.append(l); }
  };
</script></body></html>`;
const map = (...head) => `<!doctype html>${head.join('')}<title>Map</title><img id="tile" src="${B}/tile/kept.png"><img id="varied" src="${B}/tile/varied.png">`;
const site = http.createServer((req, res) => {
  log('site', req);
  const p = new URL(req.url, 'http://x').pathname;
  const own = /^\/img\/(own|adopted|ruled|poster|vector)\.png$/.exec(p);
  if (own) return send(res, 'image/png', PNGS[own[1]]);
  if (p === '/favicon.ico') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (p.endsWith('/map')) return res.end(map());
  if (p.endsWith('/map-silent')) return res.end(map('<meta name="referrer" content="no-referrer">'));
  res.end(p.startsWith('/proof') ? evidence : fixture);
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const A = 'http://localhost:' + site.address().port;

const launch = () => chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
let browser = await launch();
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1500) : '')); if (!ok) failed++; };
// requests that did not come from a page's own elements, stylesheets or fonts: the worker's
const asked = (from = 0) => hits.slice(from).filter((h) => h.dest === 'empty');
const names = (list) => list.map((h) => h.path.replace(/^\/(?:img|font|chunk)\//, '').replace(/^\//, '')).sort();

try {
  let worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  let control = await browser.newPage();
  await control.goto(E('settings.html'));
  for (const p of browser.pages()) if (p.url().includes('/library.html')) await p.close();
  const save = async (s = {}) => { await control.evaluate((x) => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {}, replayOffline: true, privateSuggested: false, ...x } }), s); await sleep(400); };
  const msg = (m) => control.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const tabOf = (page) => control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, page.url());
  const start = (tabId) => msg({ cmd: 'start', scope: { mode: 'tabs', tabIds: [tabId] }, via: 'popup' });
  const stop = () => msg({ cmd: 'stop', via: 'popup' });
  // what one recording holds: the stored pictures and fonts, the stored stylesheet text, the tab rows and the model
  const look = (sid) => control.evaluate(async (id) => {
    const { openDB, loadSession } = await import('/db.js');
    const { buildSession } = await import('/core/session.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, id);
      const stored = [], sheets = [];
      let picks = 0;
      for (const c of dump.chunks) for (const e of c.events || []) {
        if (e.type !== 5 || !e.data) continue;
        if (e.data.tag === 'abx-asset' && e.data.payload.url) stored.push({ url: e.data.payload.url, type: (/^data:([^;,]+)/.exec(e.data.payload._data) || [])[1] || '', length: e.data.payload._data.length });
        if (e.data.tag === 'abx-asset' && e.data.payload.picks) picks += e.data.payload.picks.length;
        if (e.data.tag === 'abx-style') sheets.push(e.data.payload.href);
      }
      const model = buildSession(dump);
      const t = model.tabs[0];
      return { stored, sheets, picks,
        rows: dump.tabs.map((r) => ({ assetsMissing: r.assetsMissing || 0, keys: (r.assetsMissingKeys || []).length, stylesMissing: r.stylesMissing || 0, row: JSON.stringify(r) })),
        tab: t && { assetsMissing: t.assetsMissing || 0, stylesMissing: t.stylesMissing || 0, leftover: t.events.filter((e) => e.type === 5 && e.data && e.data.tag === 'abx-asset').length } };
    } finally { db.close(); }
  }, sid);

  // a cookie of the asset host, so a request that carried credentials would show it
  const cookiePage = await browser.newPage();
  await cookiePage.goto(B + '/cookie');
  await cookiePage.close();

  // ---------- 1. the default: pictures and fonts are saved ----------
  await save();
  const defaults = await control.evaluate(async () => globalThis.ABX.privacy.withDefaults((await chrome.storage.local.get('abxSettings')).abxSettings));
  check('"Save pictures and fonts" is on by default', defaults.saveImages === true && defaults.captureStyles === true, { saveImages: defaults.saveImages });
  const page = await browser.newPage();
  await page.goto(A + '/page');
  await page.waitForLoadState('load');
  await page.evaluate(() => document.fonts.ready);
  const live = await page.evaluate(() => ({ pick: document.getElementById('pick').currentSrc, art: document.getElementById('art').currentSrc, font: document.fonts.check('14px Brand'),
    secret: document.getElementById('secret').naturalWidth, fake: document.getElementById('fake').naturalWidth }));
  check('the live page shows what the fixture means it to: the 1x candidate, the wide <picture> source, the web font, the sign-in picture, a broken one',
    live.pick.endsWith('/img/small.png') && live.art.endsWith('/img/wide.png') && live.font === true && live.secret === 39 && live.fake === 0, live);
  const tab = await tabOf(page);
  let mark = hits.length;
  const R1 = await start(tab);
  check('the recording starts', R1 && R1.ok !== false && !!R1.sessionId, R1);
  await sleep(3500);
  await page.click('#late');
  await page.waitForFunction(() => document.title === 'late loaded');
  await sleep(4000);
  const healthRaw = await msg({ cmd: 'health' });
  const health = healthRaw && (healthRaw.health || healthRaw);
  const one = asked(mark);
  const wanted = ['bg.png', 'brand.woff2', 'cors.png', 'inline.png', 'late.png', 'lateadopted.png', 'shadowbg.png', 'pic.png', 'secret.png', 'shadow.png', 'small.png', 'wide.png', 'theme.css', ...Array.from({ length: CHUNKS }, (_, i) => i + '.css')].sort();
  check('the worker asked once for each picture, font and unreadable stylesheet of another origin the page loaded, and for nothing else',
    JSON.stringify(names(one)) === JSON.stringify(wanted), { extra: names(one).filter((n, i, a) => !wanted.includes(n) || a.indexOf(n) !== i), absent: wanted.filter((n) => !names(one).includes(n)) });
  check('a picture of the page\'s own origin is read from the browser\'s cache: no request for it at all', !hits.slice(mark).some((h) => h.path === '/img/own.png'), hits.slice(mark).filter((h) => h.path === '/img/own.png').map((h) => h.dest));
  // (the page itself loads ruled.png after the recording started: only a request that is not the page's own counts)
  check('so are the pictures of its own origin that an adopted stylesheet and a rule put in by script name without a site',
    !asked(mark).some((h) => /\/img\/(adopted|ruled)\.png$/.test(h.path)), asked(mark).filter((h) => h.server === 'site').map((h) => h.path));
  check('never for a candidate the browser did not choose, nor for a picture or font in a stylesheet that nothing on the page uses',
    !hits.slice(mark).some((h) => /large\.png|narrow\.png|unused\.png|never\.woff2/.test(h.path)), hits.slice(mark).filter((h) => /large|narrow|unused|never/.test(h.path)).map((h) => h.path));
  check('those requests carry no cookie, no referrer, no Origin and no header of ours',
    one.length > 0 && one.every((h) => !h.cookie && !h.referer && !h.origin && h.headers.every((k) => /^(host|connection|user-agent|accept|accept-encoding|accept-language|cache-control|pragma|sec-fetch-(site|mode|dest|storage-access)|sec-ch-ua(-mobile|-platform)?|priority)$/.test(k))),
    one.filter((h) => h.cookie || h.referer || h.origin).slice(0, 3));
  check('health says pictures are missing for the tab: degraded, not failing, with a count and no address',
    health && health.state === 'degraded' && health.problems.some((p) => p.code === 'pictures_missing' && p.tabId === tab && p.count === 1) && !JSON.stringify(health.problems).includes('secret'), health && { state: health.state, problems: health.problems });
  await stop();
  await sleep(2000);
  const L1 = await look(R1.sessionId);
  const storedNames = L1.stored.map((s) => s.url.replace(/^.*\//, '')).sort();
  check('stored: one event per picture and font that could be had, as a data: URL of what its bytes are',
    JSON.stringify(storedNames) === JSON.stringify(['adopted.png', 'bg.png', 'brand.woff2', 'cors.png', 'inline.png', 'late.png', 'lateadopted.png', 'own.png', 'pic.png', 'poster.png', 'ruled.png', 'shadow.png', 'shadowbg.png', 'small.png', 'vector.png', 'wide.png']) &&
    L1.stored.every((s) => s.type === (s.url.endsWith('.woff2') ? 'font/woff2' : 'image/png')), L1.stored.map((s) => s.url.replace(/^.*\//, '') + ':' + s.type));
  check('the picture the site refused, the page that was served as a picture and the address that answers 404 are not stored', !L1.stored.some((s) => /secret|fake|broken/.test(s.url)), storedNames);
  check('the browser\'s choice for the srcset and the <picture> is written down', L1.picks >= 2, L1.picks);
  check('"pictures missing": the tab row counts the one picture the page showed and the recording lacks (not the ones broken in the page, not the missing favicon), with no address; the model says it too',
    L1.rows[0] && L1.rows[0].assetsMissing === 1 && L1.rows[0].keys === 1 && !/secret\.png/.test(L1.rows[0].row) && L1.tab.assetsMissing === 1 && L1.tab.leftover === 0, L1.rows[0] && { n: L1.rows[0].assetsMissing, keys: L1.rows[0].keys, tab: L1.tab });
  check('every stylesheet is in the recording: 61 on one document (the old limit was 40), none missing',
    new Set(L1.sheets).size === CHUNKS + 1 && L1.rows[0].stylesMissing === 0 && L1.tab.stylesMissing === 0, { sheets: new Set(L1.sheets).size, missing: L1.rows[0].stylesMissing });
  await page.close();

  // ---------- 2. Studio after a browser restart, offline ----------
  await browser.close();
  await sleep(800);
  browser = await launch();
  worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  control = await browser.newPage();
  await control.goto(E('settings.html'));
  mark = hits.length;
  const viewer = await browser.newPage();
  await viewer.goto(E('viewer.html?session=' + R1.sessionId + '&t=99999999'));
  await viewer.waitForFunction(() => window.__abx?.stage && document.querySelector('.tile iframe')?.contentDocument?.getElementById('latepic'), null, { timeout: 30000 });
  await sleep(2500);
  const seen = await viewer.evaluate(async (count) => {
    const frames = [...document.querySelectorAll('.tile iframe')];
    const doc = frames[frames.length - 1].contentDocument, win = doc.defaultView;
    await doc.fonts.ready;
    const img = (el) => (el ? { w: el.naturalWidth, h: el.naturalHeight, data: /^data:image\//.test(el.getAttribute('src') || ''), box: [el.offsetWidth, el.offsetHeight], srcset: el.hasAttribute('srcset') } : null);
    const out = { imgs: {}, at: Math.round(window.__abx.T - window.__abx.model.start), length: Math.round(window.__abx.model.end - window.__abx.model.start) };
    for (const id of ['pic', 'cors', 'own', 'secret', 'pick', 'art', 'latepic']) out.imgs[id] = img(doc.getElementById(id));
    out.imgs.shadow = img(doc.getElementById('host').shadowRoot && doc.getElementById('host').shadowRoot.getElementById('shadow'));
    out.banner = /^url\("data:image\/png/.test(win.getComputedStyle(doc.getElementById('banner')).backgroundImage);
    out.inline = /^url\("data:image\/png/.test(win.getComputedStyle(doc.getElementById('inline')).backgroundImage);
    out.poster = doc.getElementById('video')?.getAttribute('poster')?.slice(0, 32);
    out.vector = doc.getElementById('vector')?.getAttribute('href')?.slice(0, 32);
    const bg = (el) => (el ? win.getComputedStyle(el).backgroundImage.slice(0, 40) : 'no element');
    const root2 = doc.getElementById('host2').shadowRoot;
    out.sheets = { adopted: bg(doc.getElementById('adopted')), ruled: bg(doc.getElementById('ruled')), lateadopted: bg(doc.getElementById('lateadopted')), shadowbg: bg(root2 && root2.getElementById('inshadow')) };
    out.font = doc.fonts.check('14px Brand');
    out.faces = [...doc.fonts].filter((f) => f.family.replace(/["']/g, '') === 'Brand').map((f) => f.status);
    out.source = !!doc.querySelector('picture source') && doc.querySelector('picture source').hasAttribute('srcset');
    out.chunks = Array.from({ length: count }, (_, i) => win.getComputedStyle(doc.querySelector('.c' + i)).outlineColor === 'rgb(1, 2, ' + i + ')').filter(Boolean).length;
    out.left = doc.querySelectorAll('link[href]').length;
    return out;
  }, CHUNKS);
  const size = (id, name) => !!seen.imgs[id] && seen.imgs[id].data && seen.imgs[id].w === SIZES[name][0] && seen.imgs[id].h === SIZES[name][1];
  check('Studio after a restart: every saved picture is painted from the recording (its own size, a data: address), in a shadow root too',
    size('pic', 'pic') && size('cors', 'cors') && size('own', 'own') && size('latepic', 'late') && size('shadow', 'shadow'), seen.imgs);
  check('Studio: the srcset shows the candidate the browser chose and the <picture> its chosen source, at the size the page laid them out',
    size('pick', 'small') && !seen.imgs.pick.srcset && seen.imgs.pick.box[0] === SIZES.small[0] && size('art', 'wide') && seen.source === false, { pick: seen.imgs.pick, art: seen.imgs.art, source: seen.source });
  check('Studio: the stylesheet background and the inline-style background are painted from the recording', seen.banner && seen.inline, { banner: seen.banner, inline: seen.inline });
  check('Studio: relative video posters and SVG images have the stored PNGs after restart',
    [seen.poster, seen.vector].every(v => v?.startsWith('data:image/png;base64,')), { poster: seen.poster, vector: seen.vector });
  check('Studio: a picture named by an adopted stylesheet (of the document, of a shadow root, one adopted later) and by a rule a script put in is painted from the recording',
    Object.values(seen.sheets).every((v) => /^url\("data:image\/png/.test(v)), seen.sheets);
  check('Studio: the web font is loaded from the recording', seen.font === true && seen.faces.includes('loaded'), { font: seen.font, faces: seen.faces });
  check('Studio: all 60 late stylesheets apply and no <link> with an address is left', seen.chunks === CHUNKS && seen.left === 0, { chunks: seen.chunks, left: seen.left });
  check('Studio: the picture that could not be saved is a placeholder, not the picture, and is not asked for', !!seen.imgs.secret && seen.imgs.secret.w !== SIZES.secret[0], seen.imgs.secret);
  check('Studio: at the end of the recording, zero requests to the asset origin and to the page origin', hits.length === mark && seen.at >= seen.length - 300, { requests: hits.slice(mark).map((h) => h.server + h.path).slice(0, 8), at: seen.at, length: seen.length });
  await viewer.close();

  for (const current of ['pic', 'large']) {
    chart = current;
    const proof = await browser.newPage();
    const before = hits.length;
    await proof.goto(A + '/proof/' + current);
    await proof.evaluate(async () => { await document.fonts.ready; performance.clearResourceTimings(); });
    const captureAt = hits.length;
    const recording = await start(await tabOf(proof));
    await sleep(2200);
    await proof.fill('#typed', 'PrivateProbe0926');
    await proof.evaluate(() => { window.result(); window.replace(); });
    await sleep(3200);
    await proof.evaluate(() => document.dispatchEvent(new Event('resume')));
    await sleep(2400);
    await stop();
    await sleep(1500);
    const got = await control.evaluate(async (sid) => {
      const { openDB, loadSession } = await import('/db.js');
      const db = await openDB();
      try {
        const events = (await loadSession(db, sid)).chunks.flatMap(c => c.events).sort((x, y) => x.timestamp - y.timestamp);
        const full = events.findLastIndex(e => e.type === 2);
        const assets = events.filter(e => e.data?.tag === 'abx-asset').map(e => e.data.payload);
        const latest = events.slice(full).filter(e => e.data?.tag === 'abx-asset').map(e => e.data.payload);
        return { snapshots: events.filter(e => e.type === 2).length, urls: assets.map(a => a.url).filter(Boolean),
          chart: latest.find(a => a.url?.endsWith('/chart'))?._data, typed: JSON.stringify(assets).includes('PrivateProbe0926') };
      } finally { db.close(); }
    }, recording.sessionId);
    const requests = hits.slice(before);
    const extras = requests.filter(h => h.path.startsWith('/unused/'));
    check('zero requests for overridden, print, inactive, inserted, shadow, font-subset, unchosen or redirect-only addresses', !extras.length, names(extras));
    check('a part the page marks to be left out keeps its pictures',
      ['large', 'narrow'].every(n => got.urls.some(u => u.endsWith('/img/' + n + '.png'))), got.urls);
    check('a loaded image survives cleared timings and a later checkpoint, and a new document gets its own no-store bytes',
      got.snapshots >= 2 && got.chart === 'data:image/png;base64,' + PNGS[current].toString('base64'), got.snapshots);
    check('a same-count replacement saves the new extensionless background', got.urls.some(u => u.endsWith('/two')), got.urls);
    check('typed text is absent from stored picture keys and responsive choices', !got.typed && got.urls.some(u => u.includes('/img/small.png')), got.urls);
    const missing = (await look(recording.sessionId)).tab.assetsMissing;
    check('a redirected picture and an unconfirmed CSS layer both count on Stop, with no speculative download',
      missing === 2 && !asked(captureAt).some(h => h.path === '/layer.png'), { missing, requests: names(asked(captureAt)) });
    await proof.close();
  }

  // ---------- a host that answers the worker with a picture of a refusal ----------
  for (const [route, stored] of [['/map', true], ['/map-silent', false]]) {
    await save();
    const p = await browser.newPage();
    await p.goto(A + route + '?q=PrivateProbe0926');
    await p.waitForLoadState('load');
    const width = await p.evaluate(() => document.getElementById('tile').naturalWidth);
    mark = hits.length;
    const recording = await start(await tabOf(p));
    await sleep(3000);
    await stop();
    await sleep(1500);
    const got = await look(recording.sessionId), tiles = got.stored.filter(s => /\/tile\//.test(s.url));
    const all = asked(mark), own = all.filter(h => h.referer || h.origin);
    const refusal = 'data:image/png;base64,' + PNGS.refusal.toString('base64'), tile = 'data:image/png;base64,' + PNGS.tile.toString('base64');
    if (stored) {
      check('a refusal that looks like a picture is not stored: the pictures the page showed are', width === SIZES.tile[0] && tiles.length === 2 && tile.length !== refusal.length && tiles.every(s => s.length === tile.length) && got.tab.assetsMissing === 0, { width, tiles, missing: got.tab.assetsMissing });
      check('the kept one is read with no request; the other goes out as the page sent it: its site only, no cookie',
        own.length === 1 && own[0].path === '/tile/varied.png' && own[0].referer === A + '/' && own[0].origin === A && all.every(h => !h.cookie), all);
    } else {
      check('a page that asks for no referrer: nothing names its site, and the refusal is counted as missing, not stored',
        !tiles.length && !own.length && got.tab.assetsMissing === 2, { tiles, missing: got.tab.assetsMissing, own });
    }
    check('no request holds the page\'s full address', !hits.slice(mark).some(h => h.server === 'assets' && /PrivateProbe/.test(h.referer)), hits.slice(mark));
    await p.close();
  }

  // ---------- 3. the setting off: nothing is asked for, nothing is stored ----------
  await save({ saveImages: false, fidelity: 1 });
  const offPage = await browser.newPage();
  await offPage.goto(A + '/off');
  await offPage.waitForLoadState('load');
  mark = hits.length;
  const R3 = await start(await tabOf(offPage));
  await sleep(3000);
  await offPage.click('#late');
  await sleep(3000);
  await stop();
  await sleep(1500);
  const L3 = await look(R3.sessionId);
  check('setting off: the worker asks for no picture and no font, and none is stored',
    !asked(mark).some((h) => /\.(png|woff2)$/.test(h.path)) && L3.stored.length === 0 && L3.picks === 0, { asked: names(asked(mark)).filter((n) => !n.endsWith('.css')), stored: L3.stored.length });
  check('setting off: stylesheets are still captured (their own setting)', new Set(L3.sheets).size === CHUNKS + 1, new Set(L3.sheets).size);
  await offPage.close();

  // ---------- 4. excluded and blur-all-text pages: never fetched for ----------
  await save({ exclusions: ['localhost/excluded'], privateSites: ['localhost/private'] });
  for (const [kind, route] of [['blur-all-text', '/private/page'], ['excluded', '/excluded/page'], ['blur-all-text map', '/private/map'], ['excluded map', '/excluded/map']]) {
    const p = await browser.newPage();
    await p.goto(A + route);
    await p.waitForLoadState('load');
    mark = hits.length;
    const R = await start(await tabOf(p));
    await sleep(3000);
    if (route.endsWith('/page')) await p.click('#late');
    await sleep(2500);
    await stop();
    await sleep(1200);
    check(kind + ' page: the worker asks for nothing', asked(mark).length === 0, { start: R && R.ok, asked: names(asked(mark)).slice(0, 6) });
    await p.close();
  }
} catch (e) {
  failed++;
  console.log('FAIL the suite ran to its end  ' + (e && e.stack ? e.stack : e));
} finally {
  await browser.close().catch(() => {});
  site.close(); assets.close();
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? failed + ' check(s) failed' : 'pictures: all checks passed');
process.exit(failed ? 1 : 0);
