// Real-extension check of privacy in Offview's own chrome: a tab whose title
// carries the account email ("Inbox (3,380) - jane.doe@example.com - Example Mail") and whose URL carries the
// handle and a token is recorded, then every surface that shows a title, URL or step text is read with Blur on
// (viewer filmstrip, header, cards, lanes, grid, hover preview, step log, Copy SOP; library; popup) and must not
// hold the address, the handle or the token. Reveal (B) must show them. The page's "password: …" text must be
// blurred in the replay itself.
// Usage: node tests/e2e/privacy-chrome.mjs [outDir]
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-privacy'));
fs.mkdirSync(out, { recursive: true });

const EMAIL = 'jane.doe@example.com';
const HANDLE = 'janedoe';
const TITLE = `Inbox (3,380) - ${EMAIL} - Example Mail`;
// a JWT-shaped token, assembled so no literal token sits in the repository
const TOKEN = ['ey' + 'JhbGciOiJIUzI1NiJ9', 'ey' + 'JzdWIiOiJqYW5lZG9lIn0', 'Qm9ndXNTaWduYXR1cmUxMjM0NTY'].join('.');
const SECRET = 'Hunter2Secret!';

const mail = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${TITLE}</title>
<style>body{margin:0;font:14px/1.5 system-ui,sans-serif;color:#1f1d1a}main{padding:28px 36px}h1{font-size:22px}
pre{background:#f3f1ec;padding:12px;border-radius:6px}button{padding:7px 14px;border-radius:6px;border:1px solid #ccc;background:#fff;font:inherit}</style>
</head><body><main><h1>Inbox</h1><p>Three new messages about the quarterly plan.</p>
<pre id="echo">{"comments": "password: ${SECRET}", "custname": "x"}</pre>
<p><button id="archive">Archive</button> <button id="likes">Open likes</button></p></main>
<script>
document.getElementById('likes').addEventListener('click',()=>{history.pushState({},'','/${HANDLE}/likes');document.querySelector('h1').textContent='Likes';});
</script></body></html>`;
const other = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Reports · Acme</title></head>
<body style="font:14px system-ui;padding:28px"><h1>Reports</h1><p>Last 30 days</p><button id="go">Refresh</button></body></html>`;

const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p.startsWith('/' + HANDLE)) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(mail); }
  if (p === '/reports') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(other); }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };
const errors = [];
const watch = (p, tag) => {
  p.on('pageerror', (e) => errors.push(`${tag} pageerror: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|favicon/.test(m.text())) errors.push(`${tag}: ${m.text()}`); });
};
// Every place the private strings could hide in a page's own DOM: text, attributes, input values.
const LEAK_RE = new RegExp([EMAIL.replace(/\./g, '\\.'), 'jane\\.doe', HANDLE, TOKEN.split('.')[1], 'Hunter2'].join('|'), 'i');
const leaksIn = (page) => page.evaluate((src) => {
  const re = new RegExp(src, 'i');
  const hits = [];
  const html = document.documentElement.outerHTML;
  const m = html.match(new RegExp('.{0,60}(?:' + src + ').{0,30}', 'i'));
  if (m) hits.push(m[0]);
  for (const el of document.querySelectorAll('input,textarea')) if (re.test(el.value)) hits.push('value: ' + el.value);
  if (re.test(document.title)) hits.push('title: ' + document.title);
  return hits;
}, LEAK_RE.source);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-privacy-prof-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
});
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const E = (p) => `chrome-extension://${extId}/${p}`;
await new Promise((r) => setTimeout(r, 800));
for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();

const ctl = await ctx.newPage();
await ctl.goto(E('settings.html'));
const send = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const pause = (ms = 700) => new Promise((r) => setTimeout(r, ms));

const A = await ctx.newPage(); watch(A, 'mail'); await A.goto(`${BASE}/${HANDLE}/status/${TOKEN}?view=inbox`);
const B = await ctx.newPage(); watch(B, 'reports'); await B.goto(`${BASE}/reports`);
await send({ cmd: 'start' });
await pause(1800);
await A.bringToFront(); await pause();
await A.click('#archive'); await pause(600);
await A.click('#likes'); await pause(900);
await B.bringToFront(); await pause();
await B.click('#go'); await pause(900);
await A.bringToFront(); await pause(1200);

const viewerP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 });
await send({ cmd: 'stop' });
const viewer = await viewerP;
watch(viewer, 'viewer');
await viewer.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && window.__abx.blurMod && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
await viewer.waitForTimeout(1500);
const info = await viewer.evaluate(() => {
  const m = window.__abx.model;
  return { tabs: m.tabs.map((t) => ({ id: t.tabId, title: t.title, url: t.url, firstUrl: t.firstUrl || '' })), steps: m.steps.map((s) => s.label || ''), blurOn: window.__abx.blurOn, self: [...window.__abx.selfTerms] };
});
const tabA = info.tabs.find((t) => t.title === TITLE);
const tabB = info.tabs.find((t) => /reports/.test(t.url));
check('setup: the Gmail-style tab and a second tab were recorded with their raw title and URL', !!tabA && !!tabB && tabA.firstUrl.includes(HANDLE) && tabA.firstUrl.includes(TOKEN.split('.')[0]), JSON.stringify(info.tabs.map((t) => t.title)));
check('setup: blur is off at the start, and the Blur button turns it on', info.blurOn === false && await viewer.evaluate(() => { document.querySelector('#blur').click(); return window.__abx.blurOn; }) === true);
check('self identifiers: learned from the title for this session', info.self.includes('jane.doe') && info.self.includes(HANDLE), JSON.stringify(info.self));
check('setup: a step names the handle path', info.steps.some((l) => l.toLowerCase().includes(HANDLE)), JSON.stringify(info.steps));

const pin = (id) => viewer.evaluate((x) => { window.__abx.pinned = x; window.__abx.stage.setPinned(x); }, id);
const settle = (ms = 900) => viewer.waitForTimeout(ms);

// Director, mail tab on stage: header shows its URL (handle + token)
await viewer.evaluate(() => window.__abx.mode === 'director' || document.querySelector('#mDirector').click());
await pin(tabA.id); await settle();
const head = await viewer.evaluate(() => document.querySelector('.st-head').innerHTML);
check('director header: URL rendered with the handle and token hidden', !LEAK_RE.test(head) && /abx-redact/.test(head), head.replace(/<svg.*?<\/svg>/g, '').slice(0, 240));
let leaks = await leaksIn(viewer);
check('viewer (Director, mail tab on stage): no email, handle, token or secret in the DOM', leaks.length === 0, leaks.slice(0, 3).join(' | '));
await viewer.screenshot({ path: path.join(out, 'director-mail-main-blurred.png') });

// Director, other tab on stage: the mail tab is a filmstrip thumb labelled with its title
await viewer.click('.st-strip-toggle[aria-expanded="false"]');
await pin(tabB.id); await settle();
const strip = await viewer.evaluate((id) => { const t = window.__abx.stage.tileFor(id); return { role: t.role, html: t.urlEl.innerHTML }; }, tabA.id);
check('filmstrip: the mail tab label is its title, with the address hidden', strip.role === 'thumb' && /^Inbox \(3,380\) - <span class="abx-redact"/.test(strip.html) && !LEAK_RE.test(strip.html), JSON.stringify(strip).slice(0, 220));
leaks = await leaksIn(viewer);
check('viewer (Director, mail tab in the filmstrip): nothing private in the DOM', leaks.length === 0, leaks.slice(0, 3).join(' | '));
await viewer.screenshot({ path: path.join(out, 'director-strip-blurred.png') });

// Hover preview over the mail tab's lane
// the timeline opens collapsed to one lane: show the per-tab lanes first
await viewer.evaluate(() => { if (window.__abx.tl.collapsed) document.getElementById('tlToggle').click(); });
await settle(300);
const lane = viewer.locator(`.tl-lane[data-tab="${tabA.id}"]`).first();
if (await lane.count()) { const bb = await lane.boundingBox(); await viewer.mouse.move(bb.x + bb.width * 0.6, bb.y + bb.height / 2); await viewer.waitForTimeout(400); }
const pvShown = await viewer.evaluate(() => !document.querySelector('#tlPreview').hidden);
leaks = await leaksIn(viewer);
check('timeline lanes and hover preview: nothing private in the DOM', pvShown && leaks.length === 0, `preview shown=${pvShown} ${leaks.slice(0, 3).join(' | ')}`);
await viewer.mouse.move(5, 5);

// Grid: tile captions show URLs
await viewer.click('#mGrid'); await settle(1200);
const caps = await viewer.evaluate(() => [...document.querySelectorAll('.tile.is-grid .tile-cap .url')].map((e) => e.innerHTML));
leaks = await leaksIn(viewer);
check('grid: tile captions rendered, nothing private in the DOM', caps.length >= 2 && leaks.length === 0, `${caps.length} captions ${leaks.slice(0, 3).join(' | ')}`);
await viewer.screenshot({ path: path.join(out, 'grid-blurred.png') });
await viewer.click('#mDirector'); await settle();

// The page's own "password: …" text is blurred in the replay (layer A)
const pageSecret = await viewer.evaluate((secret) => {
  for (const t of window.__abx.stage.tiles.values()) {
    const d = t.r && t.r.iframe && t.r.iframe.contentDocument;
    if (!d) continue;
    const w = d.createTreeWalker(d.body || d, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const i = n.data.indexOf(secret);
      if (i < 0) continue;
      const hl = d.defaultView.CSS.highlights.get('abx-blur');
      const covered = hl ? [...hl].some((r) => r.startContainer === n && r.startOffset <= i && r.endOffset >= i + secret.length) : false;
      const marked = !!(n.parentElement && n.parentElement.closest('[data-abx-blur]'));
      return { found: true, covered, marked };
    }
  }
  return { found: false };
}, SECRET);
check('replay blur: "password: Hunter2Secret!" on the page is blurred', pageSecret.found && (pageSecret.covered || pageSecret.marked), JSON.stringify(pageSecret));

// Copy SOP text
await viewer.evaluate(() => { navigator.clipboard.writeText = (t) => { window.__clip = t; return Promise.resolve(); }; });
await viewer.click('#copySop'); await viewer.waitForTimeout(600);
const clip = await viewer.evaluate(() => window.__clip || '');
fs.writeFileSync(path.join(out, 'sop-blurred.md'), clip);
check('Copy SOP: no email, handle or token; placeholders instead', /^# /.test(clip) && !LEAK_RE.test(clip) && /^\d+\. Went to .*\\?\[handle\\?\]/m.test(clip), clip.split('\n').filter((l) => /^\d+\. .*\[(handle|email|secret|id)/.test(l)).slice(0, 3).join(' | '));

// Reveal (B) shows them, everywhere at once
await viewer.locator('#copySop').blur();
await viewer.keyboard.press('b'); await settle();
await pin(tabB.id); await settle();
const revStrip = await viewer.evaluate((id) => window.__abx.stage.tileFor(id).urlEl.textContent, tabA.id);
const revLog = await viewer.evaluate(() => document.querySelector('#log').textContent);
check('Reveal: the filmstrip title shows the address', revStrip.includes(EMAIL), revStrip);
check('Reveal: the step log shows the handle', revLog.toLowerCase().includes(HANDLE));
await pin(tabA.id); await settle();
const revHead = await viewer.evaluate(() => document.querySelector('.st-head').textContent);
check('Reveal: the header shows the handle and token', revHead.includes(HANDLE) && revHead.includes(TOKEN.split('.')[0]), revHead);
await viewer.screenshot({ path: path.join(out, 'director-revealed.png') });
await viewer.keyboard.press('b'); await settle();
leaks = await leaksIn(viewer);
check('Blur again: everything hidden again', leaks.length === 0, leaks.slice(0, 3).join(' | '));

// Library and popup: a recording name holding the address is masked (they have no Reveal)
const sid = await viewer.evaluate(() => window.__abx.sessionId);
await send({ cmd: 'session.rename', id: sid, name: `Follow-up for ${EMAIL}` });
const lib = await ctx.newPage(); watch(lib, 'library'); await lib.setViewportSize({ width: 1440, height: 900 });
await lib.goto(E('library.html')); await lib.waitForTimeout(1200);
const libName = await lib.evaluate(() => (document.querySelector('.sc-link') || {}).innerHTML || '');
leaks = await leaksIn(lib);
check('library: the renamed card shows a bar for the address, nothing private in the DOM', /^Follow-up for <span class="abx-mask"/.test(libName) && leaks.length === 0, `${libName.slice(0, 120)} ${leaks.slice(0, 3).join(' | ')}`);
await lib.screenshot({ path: path.join(out, 'library-masked.png') });
const pop = await ctx.newPage(); watch(pop, 'popup'); await pop.setViewportSize({ width: 360, height: 600 });
await pop.goto(E('popup.html')); await pop.waitForTimeout(1000);
const popLast = await pop.evaluate(() => (document.querySelector('#recent') || {}).innerHTML || ''); // the three recent recordings replaced the single last-recording row
leaks = await leaksIn(pop);
check('popup: the recent recording shows a bar for the address, nothing private in the DOM', /abx-mask/.test(popLast) && leaks.length === 0, leaks.slice(0, 3).join(' | '));
await pop.screenshot({ path: path.join(out, 'popup-masked.png') });

// Diagnostics (Settings > About > Export diagnostics) never hold the title, the self identifiers or the secret
{
  const pg = await ctx.newPage(); watch(pg, 'settings');
  await pg.goto(E('settings.html#about')); await pg.waitForTimeout(800);
  await pg.click('#about .st-advanced > summary'); // Diagnostics is in About's Advanced fold
  const dlp = pg.waitForEvent('download');
  await pg.click('#diag-export');
  const d = await dlp; const file = path.join(out, 'diagnostics.json'); await d.saveAs(file);
  const raw = fs.readFileSync(file, 'utf8');
  const diagLeaks = ['jane.doe', HANDLE, 'Hunter2', 'Inbox (3,380)', TOKEN.split('.')[0]].filter((x) => raw.toLowerCase().includes(x.toLowerCase()));
  check('diagnostics: no self identifier, address, title, token or secret', diagLeaks.length === 0 && JSON.parse(raw).entries.length > 0, diagLeaks.join(','));
  await pg.close();
}

// Strict privacy (layer B): a second recording with Strict on stores the title, URL and page secret redacted.
{
  await ctl.evaluate(async () => { const k = 'abxSettings'; const cur = (await chrome.storage.local.get(k))[k] || {}; await chrome.storage.local.set({ [k]: { ...cur, strictPrivacy: true } }); });
  await pause(400);
  const A2 = await ctx.newPage(); watch(A2, 'mail-strict'); await A2.goto(`${BASE}/${HANDLE}/status/${TOKEN}?view=strict`);
  await send({ cmd: 'start' });
  await pause(1800);
  await A2.bringToFront(); await pause();
  await A2.click('#archive'); await pause(600);
  await A2.click('#likes'); await pause(1200);
  const vP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html') && p !== viewer, timeout: 20000 });
  await send({ cmd: 'stop' });
  const v2 = await vP; watch(v2, 'viewer-strict');
  await v2.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  const stored = await v2.evaluate(() => {
    const m = window.__abx.model;
    const t = m.tabs.find((x) => /Example Mail/.test(x.title));
    let events = '';
    if (t) for (const e of t.events) if (e.type === 2 || e.type === 3) events += JSON.stringify(e.data);
    return { title: t ? t.title : null, urls: t ? [t.firstUrl, t.url, ...t.navs.map((n) => n.url)] : [], steps: m.steps.map((s) => s.label || ''), secretInEvents: events.includes('Hunter2'), labelInEvents: events.includes('password:') };
  });
  fs.writeFileSync(path.join(out, 'strict-stored.json'), JSON.stringify(stored, null, 1));
  check('strict: the title is stored with the address redacted', !!stored.title && !stored.title.includes(EMAIL) && stored.title.startsWith('Inbox (3,380) - '), stored.title);
  check('strict: stored URLs and step labels hold neither the handle nor the token', stored.urls.length > 0 && !stored.urls.concat(stored.steps).some((u) => LEAK_RE.test(u || '')), JSON.stringify(stored.urls.concat(stored.steps)).slice(0, 300));
  check('strict: the page\'s "password: …" value is redacted in the stored events, the label kept', !stored.secretInEvents && stored.labelInEvents);
  await v2.close();
  await ctl.evaluate(async () => { const k = 'abxSettings'; const cur = (await chrome.storage.local.get(k))[k] || {}; await chrome.storage.local.set({ [k]: { ...cur, strictPrivacy: false } }); });
}

check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
fs.writeFileSync(path.join(out, 'privacy-results.json'), JSON.stringify({ results, errors }, null, 1));
await ctx.close();
server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
