// Privacy in a real extension: echoed typed text, IP addresses, labelled short phones, private
// sites ("Blur all text on this site") and over-blur.
// - An httpbin-like form: a name, a 7-digit phone, an email and a password are typed and submitted; the echo page
//   shows them back with the visitor's IPv4 and IPv6 address. With Blur on (default) the viewer's replay, the
//   step log, Copy SOP and the SOP zip must not show them. The session stores only keyed tags of the typed words.
// - A mail-like site added to "Blur all text on these sites": the replay is detector-based (readable body text),
//   the SOP zip is fully blurred by default (red heading pixels gone, generic step text), and readable with
//   "Show text on private sites".
// - An HN-like page whose titles and URL contain "black box recorder", "job" and "Gen", while the mail page teaches
//   the names "LinkedIn Job Alerts", "Black Box Recorder" and "Gen": those words stay visible and the DOM unchanged.
//   Profile links (LinkedIn, GitHub) and @handles are blurred.
// Usage: node tests/e2e/privacy-echo.mjs [outDir]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { coverageInPage } from './blur-lib.mjs';
import { finishExport } from './export-lib.mjs';
import { safeFilesInPage } from './safe-files-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-privacy-echo'));
fs.mkdirSync(out, { recursive: true });

const NAME = 'Round Two Tester', PHONE = '5550100', MAIL = 'rt.tester@example.com', PASS = 'Hunter2Secret!', IP4 = '203.0.113.42', IP6 = '2001:db8::8a2e:370:7334';
const COMMENT = 'Deliver to Round Two Tester at the back door';

const form = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>httpbin form</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:28px 40px;color:#1f1d1a}label{display:block;margin:10px 0}input,textarea{font:inherit;padding:5px 8px;width:320px}button{font:inherit;padding:7px 16px}</style></head>
<body><h1>Pizza order</h1><form method="post" action="/post">
<label>Customer name <input name="custname" id="custname"></label>
<label>Telephone <input type="tel" name="custtel" id="custtel"></label>
<label>E-mail address <input type="email" name="custemail" id="custemail"></label>
<label>Account password <input type="password" name="pw" id="pw"></label>
<label>Delivery instructions <textarea name="comments" id="comments"></textarea></label>
<button id="submit">Submit order</button></form></body></html>`;
const echo = (f) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>httpbin echo</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:28px 40px;color:#1f1d1a}pre{background:#f3f1ec;padding:14px;border-radius:6px;font-size:14px}</style></head>
<body><p><b id="hello">Hello ${f.custname}</b> — we will call you on ${f.custtel}.</p>
<pre id="json">{
  "form": {
    "comments": "${f.comments}",
    "custemail": "${f.custemail}",
    "custname": "${f.custname}",
    "custtel": "${f.custtel}"
  },
  "origin": "${IP4}",
  "origin6": "${IP6}",
  "url": "http://httpbin.localhost/post"
}</pre></body></html>`;
const mail = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Inbox (3) - Mail</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:28px 40px;color:#1f1d1a}h1{font-size:56px;line-height:1.1;color:#ff0000;margin:0 0 16px}.row{padding:6px 0;border-bottom:1px solid #eee}</style></head>
<body><h1 id="subject">Quarterly numbers for Northwind</h1>
<div class="row"><span email="jobs-noreply@linkedin.com" name="LinkedIn Job Alerts">LinkedIn Job Alerts</span> · Your job alert for Gen AI engineer</div>
<div class="row"><span data-hovercard-id="bbr@example.com">Black Box Recorder</span> · Weekly digest</div>
<div class="row"><span email="gen@example.com">Gen</span> · Lunch?</div>
<p id="body">Hi team, the Northwind renewal closes Friday. Revenue is up and the pilot went well.</p>
<button id="archive">Archive</button></body></html>`;
const hn = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hacker News</title>
<style>body{font:15px/1.6 Verdana,sans-serif;margin:0;padding:24px 40px;color:#1f1d1a}a{color:#000}.sub{color:#828282;font-size:12px}</style></head>
<body><ol>
<li><a id="t1" href="/item/how-black-boxes-changed-air-travel">How black boxes changed air travel</a> <span class="sub">(news.ycombinator.localhost/item/how-black-boxes-changed-air-travel)</span></li>
<li><a id="t2" href="/item/show-hn-black-box-recorder">Show HN: Black Box Recorder for browser agents</a> <span class="sub">by <a href="https://github.com/octocat">octocat</a></span></li>
<li><a id="t3" href="/item/gen-ai-job-market">The Gen AI job market in 2026</a> <span class="sub">on mail.google.com and gemini.google.com</span></li>
<li><span>Posted by <a href="https://www.linkedin.com/in/jane-roe-4711/">Jane Roe</a>, reply to @zainab_q on Threads</span></li>
</ol>
<script>for (const a of document.querySelectorAll('ol > li > a[id]')) a.addEventListener('click', (e) => { e.preventDefault(); history.pushState({}, '', a.getAttribute('href')); });</script>
</body></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const host = (req.headers.host || '').split(':')[0];
  const html = (s) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(s); };
  if (host.startsWith('httpbin.') && u.pathname === '/forms/post') return html(form);
  if (host.startsWith('httpbin.') && u.pathname === '/post' && req.method === 'POST') {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => html(echo(Object.fromEntries(new URLSearchParams(body)))));
    return;
  }
  if (host.startsWith('mail.')) return html(mail);
  if (host.startsWith('news.')) return html(hn);
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const at = (h, p) => `http://${h}.localhost:${PORT}${p}`;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' · ' + String(detail).slice(0, 400) : ''}`); };
const errors = [];
const watch = (p, tag) => {
  p.on('pageerror', (e) => errors.push(`${tag} pageerror: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|favicon|ERR_/.test(m.text())) errors.push(`${tag}: ${m.text()}`); });
};
const TYPED_RE = new RegExp([NAME, PHONE, MAIL.replace(/\./g, '\\.'), 'Hunter2', 'back door'].join('|'), 'i');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-echo-prof-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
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
// the mail-like host joins "Blur all text on these sites" (the suggested list holds the real mail sites)
await ctl.evaluate(async () => { const k = 'abxSettings'; const cur = (await chrome.storage.local.get(k))[k] || {}; await chrome.storage.local.set({ [k]: { ...cur, blur: { ...cur.blur, enabled: true, chosen: true }, privateSites: ['mail.google.localhost'] } }); });
await pause(300);

const F = await ctx.newPage(); watch(F, 'form'); await F.goto(at('httpbin', '/forms/post'));
const H = await ctx.newPage(); watch(H, 'hn'); await H.goto(at('news.ycombinator', '/news'));
const M = await ctx.newPage(); watch(M, 'mail'); await M.goto(at('mail.google', '/mail/u/0/'));
await send({ cmd: 'start' });
await pause(1800);
await F.bringToFront(); await pause();
await F.click('#custname'); await F.keyboard.type(NAME, { delay: 25 });
await F.click('#custtel'); await F.keyboard.type(PHONE, { delay: 25 });
await F.click('#custemail'); await F.keyboard.type(MAIL, { delay: 15 });
await F.click('#pw'); await F.keyboard.type(PASS, { delay: 15 });
await F.click('#comments'); await F.keyboard.type(COMMENT, { delay: 10 });
await pause(400);
await Promise.all([F.waitForNavigation(), F.click('#submit')]);
await pause(1500);
await F.click('#hello'); await pause(900);
await H.bringToFront(); await pause();
await H.click('#t1'); await pause(700);
await H.click('#t3'); await pause(900);
await M.bringToFront(); await pause();
await M.click('#body'); await pause(900);
await M.click('#subject'); await pause(900);
await M.click('#archive'); await pause(1500);

const viewerP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 });
await send({ cmd: 'stop' });
const viewer = await viewerP;
watch(viewer, 'viewer');
await viewer.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && window.__abx.blurMod, null, { timeout: 30000 });
await viewer.waitForTimeout(1500);

// ---------- what is stored ----------
const stored = await viewer.evaluate(async () => {
  const s = window.__abx;
  const m = s.model;
  const db = s.db;
  const all = (store) => new Promise((res) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => res([]); });
  const sessions = (await all('sessions')).filter((x) => x.id === s.sessionId);
  const tabs = (await all('tabs')).filter((x) => x.sessionId === s.sessionId);
  // typing steps name the field only; a click on the echo page names what the page shows (that is page text)
  const steps = (await all('steps')).filter((x) => x.sessionId === s.sessionId && x.kind === 'type');
  let inputs = '';
  for (const t of m.tabs) for (const e of t.events) if (e.type === 3 && e.data && e.data.source === 5) inputs += JSON.stringify(e.data);
  const { get } = await import('./db.js');
  const hasKey = !!(await get(db, 'abxEchoKeys', s.sessionId));
  return { session: JSON.stringify(sessions), tabs: JSON.stringify(tabs), steps: JSON.stringify(steps), inputs, typed: sessions[0] && sessions[0].typed, hasKey,
    tabsInfo: m.tabs.map((t) => ({ id: t.tabId, url: t.url, firstUrl: t.firstUrl, navs: t.navs.map((n) => n.url) })), labels: m.steps.map((x) => x.label) };
});
fs.writeFileSync(path.join(out, 'stored-session.json'), stored.session);
const tags = (stored.typed && stored.typed.h) || [];
check('stored: the session keeps 11-character tags; the key is only in the separate store', stored.hasKey && !Object.hasOwn(stored.typed || {}, 'key') && tags.length >= 6 && tags.every((t) => /^[A-Za-z0-9_-]{11}$/.test(t)), `${tags.length} tags`);
const originals = text => [NAME, PHONE, MAIL, COMMENT].every(value => text.includes(value)) && !text.includes('Hunter2');
check('stored: original values only in input events, except password',
  !TYPED_RE.test(stored.session) && !TYPED_RE.test(stored.tabs) && !TYPED_RE.test(stored.steps) && originals(stored.inputs),
  ['session', 'tabs', 'steps'].filter((k) => TYPED_RE.test(stored[k])).join(','));
// the same for the recording's files outside IndexedDB (journal, data segments, a sealed file): every record read
{
  const files = await viewer.evaluate(safeFilesInPage);
  const records = files.flatMap((f) => f.records);
  const rows = JSON.stringify(records.filter((x) => ['session', 'tab'].includes(x.header.t) || (x.header.t === 'step' && x.header.v.kind === 'type')).map((x) => x.header));
  let fileInputs = '';
  for (const x of records) {
    if (x.header.t !== 'chunk' || !x.text) continue;
    for (const e of JSON.parse(x.text)) if (e.type === 3 && e.data && e.data.source === 5) fileInputs += JSON.stringify(e.data);
  }
  const key = await viewer.evaluate(async () => { const { get } = await import('./db.js'); const k = await get(window.__abx.db, 'abxEchoKeys', window.__abx.sessionId); return typeof k === 'string' ? k : JSON.stringify(k); });
  const whole = JSON.stringify(files);
  check('files: the recording is in its files, and every record reads back', records.some((x) => x.header.t === 'chunk' && x.text) && records.some((x) => x.header.t === 'session') && files.every((f) => !f.damaged), files.length + ' files, ' + records.length + ' records');
  check('files: original values only in input events, except password', !TYPED_RE.test(rows) && originals(fileInputs));
  check('files: the typed-text key and tags are in no file', !!key && key.length > 8 && !whole.includes(key) && !whole.includes('"typed":') && tags.every((t) => !whole.includes(t)), key ? '' : 'no key read');
}
// the password's tags were never made: a tag for any of its tokens with this key would show up. Every set of tags
// also carries one marker of the tag format, the same for any value: only the tags a value has of its own count.
const pwTags = await viewer.evaluate((pw) => { const t = window.__abx.typed; if (!t || !ABX.detect.typedHashes) return -1; const marker = new Set(ABX.detect.typedHashes(t.key, 'some other value')); const all = (v) => ['', 'n:', 'r:'].flatMap((only) => ABX.detect.typedHashes(t.key, v, { only })), other = new Set(all('some other value')); return all(pw).filter((x) => t.h.has(x) && !marker.has(x) && !other.has(x)).length; }, PASS);
check('stored: the password field was never hashed', pwTags === 0, `${pwTags} password tags present`);

const library = await ctx.newPage();
await library.goto(E('library.html'));
await library.locator('.sc-more').click();
await library.locator('[data-mact="export"]').click();
const exportDialog = library.getByRole('dialog', { name: 'Export recording JSON?' });
check('Library warns the JSON is unblurred and loses typed-echo blur', /without replay blur/.test(await exportDialog.innerText()) &&
  /Typed-echo blur will not work after import/.test(await exportDialog.innerText()));
const download = library.waitForEvent('download');
await exportDialog.getByRole('button', { name: 'Export JSON' }).click();
const json = fs.readFileSync(await (await download).path(), 'utf8');
const parsed = JSON.parse(json);
const exportsKey = await library.evaluate(async ({ id, json }) => {
  const { openDB, get } = await import('./db.js');
  const key = await get(await openDB(), 'abxEchoKeys', id);
  return !key || json.includes(key);
}, { id: parsed.session.id, json });
check('Library JSON has recorded events but no echo key, tags or private sites',
  parsed.chunks.length > 0 && !Object.hasOwn(parsed.session, 'typed') && !exportsKey && !json.includes('privateSites') && tags.every((tag) => !json.includes(tag)));
const importAndDelete = await library.evaluate(async (dump) => {
  const { openDB, get, importDump, createSession, deleteSession } = await import('./db.js');
  const db = await openDB();
  const imported = await importDump(db, dump);
  const session = await get(db, 'sessions', imported);
  const key = await get(db, 'abxEchoKeys', imported);
  await deleteSession(db, imported);
  const id = 'deletion-test';
  await createSession(db, { id }, 'test-key');
  await deleteSession(db, id);
  return !Object.hasOwn(session, 'typed') && !key && !(await get(db, 'abxEchoKeys', id));
}, { ...parsed, session: { ...parsed.session, typed: { key: 'legacy-key', h: tags } } });
check('legacy import discards echo data and delete removes a local key', importAndDelete);
const migrated = await library.evaluate(async () => {
  const { openDB, get } = await import('./db.js');
  const name = 'abxEchoMigrationFixture';
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = () => {
      const sessions = req.result.createObjectStore('sessions', { keyPath: 'id' });
      sessions.add({ id: 'local', typed: { key: 'local-key', v: 1, h: ['tag'] } });
      sessions.add({ id: 'imported', imported: true, typed: { key: 'imported-key', v: 1, h: ['tag'] } });
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  const open = indexedDB.open;
  indexedDB.open = function (_name, version) { return open.call(this, name, version); };
  try {
    const db = await openDB();
    const local = await get(db, 'sessions', 'local');
    const imported = await get(db, 'sessions', 'imported');
    const localKey = await get(db, 'abxEchoKeys', 'local');
    const importedKey = await get(db, 'abxEchoKeys', 'imported');
    db.close();
    return localKey === 'local-key' && local.typed.h[0] === 'tag' && !Object.hasOwn(local.typed, 'key') &&
      !Object.hasOwn(imported, 'typed') && !importedKey;
  } finally {
    indexedDB.open = open;
    indexedDB.deleteDatabase(name);
  }
});
check('upgrading v2 moves a local key and removes imported echo metadata', migrated);
await library.close();

const tabF = stored.tabsInfo.find((t) => /httpbin/.test(t.firstUrl || t.url));
const tabH = stored.tabsInfo.find((t) => /news\.ycombinator/.test(t.firstUrl || t.url));
const tabM = stored.tabsInfo.find((t) => /mail\.google/.test(t.firstUrl || t.url));
check('setup: the three tabs were recorded', !!(tabF && tabH && tabM), JSON.stringify(stored.tabsInfo.map((t) => t.url)));

const pin = (id) => viewer.evaluate((x) => { window.__abx.pinned = x; window.__abx.stage.setPinned(x); }, id);
const seekTo = (T) => viewer.evaluate((T) => { const s = window.__abx; s.T = T; s.stage.seek(T); }, T);
const stepTs = (re) => viewer.evaluate((src) => { const s = window.__abx.model.steps.find((x) => new RegExp(src).test(x.label || '')); return s ? s.ts : null; }, re.source);
const docOf = (id) => `window.__abx.stage.tileFor(${id}).r.iframe.contentDocument`;

// ---------- echo page in the replay ----------
const helloTs = await stepTs(/^Clicked Hello/);
await viewer.evaluate(() => window.__abx.mode === 'director' || document.querySelector('#mDirector').click());
await pin(tabF.id); await seekTo(helloTs + 600); await viewer.waitForTimeout(1800);
const echoCov = await viewer.evaluate(coverageInPage, { docExpr: docOf(tabF.id), sensitive: [NAME, PHONE, IP4, IP6, MAIL], clear: ['Hello', 'we will call you on', '"origin"', '"custname"', '"comments"', '"url"', 'back door'], uncaught: [] });
check('replay: the echo page blurs the typed name, phone, email and both IPs, but not ordinary typing', echoCov.sensitiveFound >= 8 && echoCov.sensitiveMissed.length === 0, JSON.stringify(echoCov.sensitiveMissed) + ` found ${echoCov.sensitiveFound}`);
check('replay: labels around them stay readable', echoCov.clearHit.length === 0 && echoCov.clearOk >= 5, JSON.stringify(echoCov.clearHit));
const echoText = await viewer.evaluate((d) => eval(d).body.textContent, docOf(tabF.id));
check('replay: the echo page DOM text is unchanged (blur is visual only)', echoText.includes(`Hello ${NAME}`) && echoText.includes(`"custtel": "${PHONE}"`), echoText.slice(0, 120));
await viewer.screenshot({ path: path.join(out, 'echo-replay-blurred.png') });

// ---------- viewer chrome text and Copy SOP ----------
const chrome = await viewer.evaluate(() => {
  const strip = (el) => { const c = el.cloneNode(true); c.querySelectorAll('.abx-redact').forEach((x) => x.remove()); return c.textContent; };
  return { log: strip(document.querySelector('.steps')), head: strip(document.querySelector('.st-head') || document.body), html: document.querySelector('.steps').innerHTML };
});
check('step log and header: the typed name never shows (the step "Clicked Hello …" is blurred there)', !TYPED_RE.test(chrome.log) && !TYPED_RE.test(chrome.head) && /Hello/.test(chrome.log), chrome.log.match(/.{0,40}Hello.{0,40}/) ? chrome.log.match(/.{0,40}Hello.{0,40}/)[0] : chrome.log.slice(0, 200));
// The echoed name leaves step labels at capture; the label says [typed]
check('stored: the step label of the greeting has the typed name as the page showed it', stored.labels.some((l) => l.startsWith('Clicked Hello ' + NAME)) && !stored.labels.some((l) => /^Clicked Hello \[typed\]/.test(l)), JSON.stringify(stored.labels.filter((l) => /Hello/.test(l))));
await viewer.evaluate(() => { navigator.clipboard.writeText = (t) => { window.__clip = t; return Promise.resolve(); }; });
await viewer.click('#copySop'); await viewer.waitForTimeout(600);
const clip = await viewer.evaluate(() => window.__clip || '');
fs.writeFileSync(path.join(out, 'copy-sop.md'), clip);
check('Copy SOP: no typed name, phone, email or comment; the name step says [typed]', /^# /.test(clip) && !TYPED_RE.test(clip) && /Hello \\?\[typed\\?\]/.test(clip), clip.split('\n').filter((l) => /Hello/.test(l)).join(' | '));
check('Copy SOP: steps on the private site say only what kind of action happened', /Clicked \*\*an item\*\*/.test(clip) && !/Archive/.test(clip), clip.split('\n').filter((l) => /^\d+\./.test(l)).slice(-3).join(' | '));

// ---------- over-blur and names on the HN-like page ----------
const t1 = await stepTs(/black boxes/);
await pin(tabM.id); await seekTo((await stepTs(/Archive/)) + 100);
await viewer.waitForFunction(() => window.__abx.knownNames.has('Black Box Recorder'));
await pin(tabH.id); await seekTo(t1 + 1500); await viewer.waitForTimeout(1800);
const learned = await viewer.evaluate(() => [...window.__abx.knownNames]);
check('setup: the mail page taught "LinkedIn Job Alerts", "Black Box Recorder" and "Gen" as names', learned.includes('LinkedIn Job Alerts') && learned.includes('Black Box Recorder') && learned.includes('Gen'), JSON.stringify(learned));
const hnCov = await viewer.evaluate(coverageInPage, { docExpr: docOf(tabH.id),
  sensitive: ['Jane Roe', 'octocat', 'zainab_q'],
  clear: ['How black boxes changed air travel', 'Black Box Recorder for browser agents', 'The Gen AI job market in 2026', 'how-black-boxes-changed-air-travel', 'mail.google.com', 'gemini.google.com', 'Show HN'], uncaught: [] });
check('over-blur: "black", "box", "recorder", "job", "Gen", "google" and "gemini" stay visible on the HN-like page', hnCov.clearHit.length === 0 && hnCov.clearOk >= 7, JSON.stringify(hnCov.clearHit) + ` ok ${hnCov.clearOk}`);
check('names: profile-link text (LinkedIn, GitHub) and the @handle are blurred', hnCov.sensitiveMissed.length === 0 && hnCov.sensitiveFound >= 3, JSON.stringify(hnCov.sensitiveMissed));
const hnDom = await viewer.evaluate((d) => { const doc = eval(d); return { t1: doc.querySelector('#t1').textContent, href: doc.querySelector('#t1').getAttribute('href'), gh: doc.querySelector('a[href*="github"]').getAttribute('href') }; }, docOf(tabH.id));
check('over-blur: link text and hrefs in the replay DOM are unchanged', hnDom.t1 === 'How black boxes changed air travel' && /how-black-boxes-changed-air-travel$/.test(hnDom.href) && hnDom.gh === 'https://github.com/octocat', JSON.stringify(hnDom));
const hnChrome = await viewer.evaluate(() => ({ log: document.querySelector('.steps').innerHTML, head: (document.querySelector('.st-head') || {}).innerHTML || '' }));
const hnLines = hnChrome.log.split('<li').filter((x) => /black boxes|Gen AI|ycombinator/.test(x));
check('over-blur: step log and header keep "black boxes", "Gen AI job" and the host readable', hnLines.length >= 2 && hnLines.every((x) => !/abx-redact/.test(x)) && /ycombinator/.test(hnChrome.head) && !/abx-redact/.test(hnChrome.head.split('class="url"')[1] || ''), hnLines.map((x) => x.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 90)).join(' | '));
await viewer.screenshot({ path: path.join(out, 'hn-overblur-replay.png') });

// ---------- private site: the viewer is detector-based by default ----------
const archTs = await stepTs(/Archive/);
await pin(tabM.id); await seekTo(archTs - 200); await viewer.waitForTimeout(1800);
const mv = await viewer.evaluate((d) => { const doc = eval(d); const b = window.__abx.blurs.get(window.__abx.pinned); const cs = doc.defaultView.getComputedStyle(doc.querySelector('#body')); return { full: b && b.full, color: cs.color, fill: cs.webkitTextFillColor }; }, docOf(tabM.id));
check('private site in the viewer: detector blur only by default (body text readable)', mv.full === false && mv.fill !== 'rgba(0, 0, 0, 0)', JSON.stringify(mv));
await viewer.screenshot({ path: path.join(out, 'private-viewer-default.png') });
// the Blur menu turns full blur on for private sites in the viewer
await viewer.click('#blurMenu'); await viewer.waitForTimeout(300);
const popText = await viewer.evaluate(() => document.querySelector('#blurPop').textContent);
check('Blur menu: says plainly what is not caught', /Not caught:/.test(popText) && /names in plain text/.test(popText), popText.slice(0, 160));
await viewer.screenshot({ path: path.join(out, 'blur-popover.png') });
await viewer.click('#privateView'); await viewer.waitForTimeout(900);
const mv2 = await viewer.evaluate((d) => { const doc = eval(d); const b = window.__abx.blurs.get(window.__abx.pinned); const cs = doc.defaultView.getComputedStyle(doc.querySelector('#body')); return { full: b && b.full, fill: cs.webkitTextFillColor }; }, docOf(tabM.id));
check('Blur menu: "Blur all text on private sites" blurs the whole mail page in the viewer', mv2.full === true && mv2.fill === 'rgba(0, 0, 0, 0)', JSON.stringify(mv2));
await viewer.screenshot({ path: path.join(out, 'private-viewer-full.png') });
await viewer.click('#privateView'); await viewer.keyboard.press('Escape'); await viewer.waitForTimeout(500);

// ---------- SOP zip: private site fully blurred by default, readable with the opt-out ----------
const redCount = (file) => viewer.evaluate(async (b64) => {
  const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
  const c = new OffscreenCanvas(img.width, img.height); const g = c.getContext('2d'); g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, img.width, img.height).data; let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60) n++;
  return n;
}, fs.readFileSync(file).toString('base64'));
async function sop(showPrivate, tag) {
  const p = viewer;
  await p.evaluate(() => window.__abx.tl.setSelection(null));
  await p.click('#export'); await p.waitForSelector('#insExport[data-open]'); await p.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
  await p.click('[data-kind="sop"]');
  if (showPrivate) await p.check('#xdPrivate');
  await p.evaluate(() => { window.__abxLastExport = null; });
  p.__abxDownload = null; p.once('download', (d) => { p.__abxDownload = d; });
  const t0 = Date.now();
  // watch the export composition (in the export window, extension/export.html): the mail tile's page text is
  // transparent (full blur) or not
  const popP = p.context().waitForEvent('page', { predicate: (w) => /export\.html/.test(w.url()), timeout: 20000 }).catch(() => null);
  const sample = () => {
    const r = { full: 0, plain: 0 };
    for (const f of document.querySelectorAll('.xp iframe')) {
      const d = f.contentDocument; const el = d && d.querySelector('#subject');
      if (!el) continue;
      const cs = d.defaultView.getComputedStyle(el);
      if (cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)' && cs.textDecorationLine.includes('line-through')) r.full++; else r.plain++;
    }
    return r;
  };
  let settled = false;
  const probe = (async () => {
    const seen = { full: 0, plain: 0 };
    const pop = await popP;
    while (pop && !settled && !pop.isClosed()) {
      try { const r = await pop.evaluate(sample); seen.full += r.full; seen.plain += r.plain; } catch (e) { break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    return seen;
  })();
  await p.click('[data-go]');
  const res = await finishExport(p, out, t0, { timeoutMs: 240000 });
  settled = true;
  const seen = await probe;
  const x = res.info || {};
  let md = '', names = [];
  if (res.file) {
    const f = path.join(out, `sop-${tag}.zip`); fs.renameSync(res.file, f); res.file = f;
    names = execFileSync('unzip', ['-Z1', f], { encoding: 'utf8' }).split('\n').filter(Boolean);
    md = execFileSync('unzip', ['-p', f, 'sop.md'], { encoding: 'utf8' });
  }
  check(`SOP zip (${tag}): saved with screenshots`, x.status === 'done' && names.some((n) => /step-\d+\.png$/.test(n)), `${x.status} ${x.images}/${x.steps} ${x.message || ''} ${JSON.stringify(x.diag || {})}`);
  // the screenshot of the last step: "Clicked Archive" on the mail tab (shown as "Clicked an item" by default)
  const shots = [...md.matchAll(/\((images\/step-\d+\.png)\)/g)].map((m) => m[1]);
  const img = shots[shots.length - 1] || null;
  let red = -1;
  if (img) { const pf = path.join(out, `sop-${tag}-mail.png`); fs.writeFileSync(pf, execFileSync('unzip', ['-p', res.file, img])); red = await redCount(pf); }
  return { md, red, seen, img };
}
const def = await sop(false, 'default');
fs.writeFileSync(path.join(out, 'sop-default.md'), def.md);
check('SOP zip (default): the private site\'s red heading is gone from its screenshot (full blur, bars)', def.img && def.red >= 0 && def.red < 200, `${def.img} red px ${def.red}`);
check('SOP zip (default): the export composition showed the mail page fully blurred', def.seen.full > 0 && def.seen.plain === 0, JSON.stringify(def.seen));
check('SOP zip (default): mail steps say only "Clicked an item"; no typed values anywhere', /Clicked \*\*an item\*\*/.test(def.md) && !/Archive/.test(def.md) && !TYPED_RE.test(def.md), def.md.split('\n').filter((l) => /^\d+\./.test(l)).slice(-3).join(' | '));
const opt = await sop(true, 'show-private');
fs.writeFileSync(path.join(out, 'sop-show-private.md'), opt.md);
check('SOP zip ("Show text on private sites"): the red heading is readable in its screenshot', opt.img && opt.red > 2000, `${opt.img} red px ${opt.red}`);
check('SOP zip ("Show text on private sites"): the mail step keeps its label; typed values still hidden', /Archive/.test(opt.md) && !TYPED_RE.test(opt.md), opt.md.split('\n').filter((l) => /Archive/.test(l)).join(' | '));

check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
fs.writeFileSync(path.join(out, 'privacy-echo-results.json'), JSON.stringify({ results, errors }, null, 1));
await ctx.close();
server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
