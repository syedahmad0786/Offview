// Library poster cards and Studio's empty, loading and error states, in the real extension (Chromium, unpacked).
// Imports samples/sample-session.json, then checks: the poster is a real painted frame (non-blank pixels), hover
// scrubs to other frames, the whole card opens the recording, sites kept private are never drawn (the card keeps
// its activity strip), 50 recordings stay responsive with posters painted lazily one at a time, and the empty,
// not-found and loading states say the right thing. Usage: node tests/e2e/library-cards.mjs [outDir]
import { workerURL } from './worker-url.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-library-cards'));
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')); };

const port = 9300 + Math.floor(Math.random() * 600);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-cards-'));
const proc = spawn(chromium.executablePath(), ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + dir,
  '--disable-extensions-except=' + ext, '--load-extension=' + ext, '--enable-unsafe-extension-debugging',
  '--window-size=1440,900', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let browser;
for (let i = 0; i < 60 && !browser; i++) { await sleep(250); browser = await chromium.connectOverCDP('http://127.0.0.1:' + port).catch(() => null); }
const ctx = browser.contexts()[0];
const sw = ctx.serviceWorkers().find((w) => w.url() === workerURL) || await ctx.waitForEvent('serviceworker', { predicate: (w) => w.url() === workerURL });
const EXT = 'chrome-extension://' + new URL(sw.url()).host + '/';
// The welcome tab of a new install comes a moment after the start, on a slow machine much later. Left open it takes the
// front, and the page behind it hardly draws.
const welcomeTab = () => ctx.pages().find((p) => p.url().includes('library.html?welcome=1'));
for (let i = 0; i < 60 && !welcomeTab(); i++) await sleep(250);
await welcomeTab().close();

const page = await ctx.newPage();
await page.setViewportSize({ width: 1440, height: 900 });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const net = [];
const blocked = [];
// The replayed page asks for its images; the replay policy (stage/replay-policy.js) blocks them in the browser, so a
// request may be seen here but must never get a response.
page.on('response', (r) => { if (/^https?:/.test(r.url())) net.push(r.url()); });
page.on('requestfailed', (r) => { if (/^https?:/.test(r.url())) blocked.push(r.failure()?.errorText || ''); });

// pixels of the card's poster image: spread of colour and a small hash
const posterPixels = (card) => card.locator('.sc-poster').evaluate(async (img) => {
  await img.decode().catch(() => {});
  const c = document.createElement('canvas');
  c.width = 160; c.height = 90;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0, 160, 90);
  const d = g.getImageData(0, 0, 160, 90).data;
  let lo = 255, hi = 0, hash = 0, dark = 0;
  for (let i = 0; i < d.length; i += 4) {
    const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
    lo = Math.min(lo, v); hi = Math.max(hi, v); if (v < 160) dark++;
    hash = (hash * 31 + (v >> 3)) >>> 0;
  }
  return { w: img.naturalWidth, h: img.naturalHeight, spread: Math.round(hi - lo), dark, hash, src: img.getAttribute('src') };
});
const setSettings = (o) => page.evaluate(async (o) => { const k = 'abxSettings'; const cur = (await chrome.storage.local.get(k))[k] || {}; await chrome.storage.local.set({ [k]: Object.assign(cur, o) }); }, o);

try {
  // ---------- empty states ----------
  await page.goto(EXT + 'library.html');
  await page.waitForSelector('.lb-empty');
  const empty = await page.locator('.lb-empty').evaluate((el) => ({ text: el.innerText, buttons: el.querySelectorAll('button, a').length, icons: el.querySelectorAll(':scope > .brand-mark, :scope > svg.ic').length, paras: el.querySelectorAll('h2, p').length }));
  check('library empty: one icon, one line, one button', /No recordings yet/.test(empty.text) && /control panel/.test(empty.text) && empty.buttons === 1 && empty.icons === 1 && /Import a recording/.test(empty.text), JSON.stringify(empty));
  await page.goto(EXT + 'library.html?welcome=1');
  await page.waitForSelector('.lb-welcome');
  await sleep(300);
  const welcome = await page.locator('.lb-welcome').innerText();
  check('welcome: no detached period after the shortcut', !/Set a shortcut\s*\./.test(welcome) && !/\n\s*\.\s*(\n|$)/.test(welcome), JSON.stringify(welcome));
  await page.screenshot({ path: path.join(out, 'library-empty.png') });

  await page.goto(EXT + 'viewer.html?session=does-not-exist');
  await page.waitForSelector('[data-open-failure]');
  const nf = await page.evaluate(() => ({
    kind: document.querySelector('[data-open-failure]').dataset.openFailure,
    h: document.querySelector('#loading h2')?.textContent, text: document.querySelector('#loading').innerText,
    tl: getComputedStyle(document.getElementById('tl')).display, steps: getComputedStyle(document.querySelector('.steps')).display,
  }));
  check('viewer: an unknown id says "Recording not found", not "damaged", and hides transport, timeline and steps',
    nf.kind === 'not-found' && nf.h === 'Recording not found' && !/damaged|incomplete/i.test(nf.text) && nf.tl === 'none' && nf.steps === 'none', JSON.stringify(nf));
  await page.screenshot({ path: path.join(out, 'viewer-not-found.png') });
  await page.goto(EXT + 'viewer.html');
  await page.waitForSelector('[data-open-failure]');
  const none = await page.evaluate(() => ({ kind: document.querySelector('[data-open-failure]').dataset.openFailure, text: document.querySelector('#loading').innerText, tl: getComputedStyle(document.getElementById('tl')).display }));
  check('viewer: no recordings at all is its own empty state without a transport', none.kind === 'none' && /No recordings yet/.test(none.text) && !/Set a shortcut\s*\./.test(none.text) && none.tl === 'none', JSON.stringify(none));

  // ---------- one imported recording ----------
  const dump = fs.readFileSync(path.join(root, 'samples/sample-session.json'), 'utf8');
  await page.goto(EXT + 'library.html');
  const id = await page.evaluate(async (txt) => { const db = await import('./db.js'); return db.importDump(await db.openDB(), JSON.parse(txt)); }, dump);

  // Every site of the sample kept private: nothing may be drawn, and the card keeps its activity strip.
  await setSettings({ privateSites: ['trails.test', 'forecast.test', 'plan.test'] });
  await page.reload();
  await page.waitForSelector('.sc-media[data-poster="none"], .sc-media[data-poster="ready"]', { timeout: 60000 });
  const priv = await page.locator('.sc').first().evaluate((el) => ({ state: el.querySelector('.sc-media').dataset.poster, src: el.querySelector('.sc-poster').getAttribute('src'), strip: getComputedStyle(el.querySelector('.sc-act')).visibility }));
  check('privacy: a recording whose sites are all private gets no poster and keeps the strip (no error)', priv.state === 'none' && !priv.src && priv.strip === 'visible', JSON.stringify(priv));
  await setSettings({ privateSites: [] });

  await page.reload();
  const t0 = Date.now();
  await page.waitForSelector('.sc-media[data-poster="ready"]', { timeout: 60000 });
  const card = page.locator('.sc').first();
  const poster = await posterPixels(card);
  check('poster: a painted frame with real (non-blank) pixels', poster.w === 640 && poster.h === 360 && poster.spread > 60 && poster.dark > 20, JSON.stringify({ ...poster, src: undefined, ms: Date.now() - t0 }));
  const text = await card.innerText();
  const desc = await card.locator('.sc-link').evaluate((a) => document.getElementById(a.getAttribute('aria-describedby'))?.textContent || '');
  check('card: duration, step count and tabs; no "No activity recorded" beside its size', /1:15/.test(text) && /20 steps · 3 tabs/.test(text) && !/No activity recorded/.test(text), JSON.stringify(text));
  check('card: one link named for the recording, described by duration, steps and tabs', (await card.locator('a').count()) === 1 && /^1:15, 20 steps, 3 tabs/.test(desc), desc);
  await card.screenshot({ path: path.join(out, 'card-poster.png') });

  // hover scrub: painted on the first hover, then the pointer picks the frame
  const media = card.locator('.sc-media');
  const box = await media.boundingBox();
  await page.mouse.move(box.x + box.width * 0.05, box.y + box.height * 0.5);
  await sleep(400);
  check('hover: Export video appears on hover', await card.locator('.sc-xv').evaluate((b) => getComputedStyle(b).opacity === '1'));
  await page.waitForSelector('.sc-media[data-scrub="ready"]', { timeout: 60000 });
  const seen = new Map();
  for (const x of [0.05, 0.3, 0.55, 0.95]) {
    await page.mouse.move(box.x + box.width * x, box.y + box.height * 0.5);
    await sleep(150);
    const p = await posterPixels(card);
    seen.set(p.src, p.hash);
  }
  const hashes = new Set(seen.values());
  check('hover scrub: moving across the poster shows different frames', seen.size >= 3 && hashes.size >= 2 && await media.evaluate((m) => m.classList.contains('is-scrubbing')), JSON.stringify({ frames: seen.size, distinct: hashes.size }));
  await card.screenshot({ path: path.join(out, 'card-scrub.png') });
  await page.mouse.move(5, 5);
  await sleep(150);
  check('hover scrub: leaving the card shows the poster again', (await posterPixels(card)).src === poster.src);

  // keyboard: the link, then Export video (visible while focused), then ⋯ with Copy SOP inside
  await card.locator('.sc-link').focus();
  await page.keyboard.press('Tab');
  await sleep(300);
  const xv = await page.evaluate(() => ({ act: document.activeElement.dataset.act, op: getComputedStyle(document.activeElement).opacity }));
  await page.keyboard.press('Tab');
  const more = await page.evaluate(() => document.activeElement.classList.contains('sc-more'));
  await page.keyboard.press('Enter');
  await sleep(150);
  const items = await page.locator('.lb-menu [role="menuitem"]').allInnerTexts();
  await page.keyboard.press('Escape');
  check('keyboard: link → Export video (shown on focus) → ⋯ menu with Copy SOP', xv.act === 'quick-video' && xv.op === '1' && more && items.some((t) => /Copy SOP/.test(t)) && items.some((t) => /Keep/.test(t)), JSON.stringify({ xv, more, items }));

  // a privacy change after the pictures were painted: they are given back at once and painted under the new rules
  const firstSrc = (await posterPixels(card)).src;
  await setSettings({ privateSites: ['trails.test', 'forecast.test', 'plan.test'] });
  await page.waitForFunction(() => [...document.querySelectorAll('.sc-media')].every((m) => m.dataset.poster === 'none'), null, { timeout: 60000 });
  const gone = await page.evaluate((u) => ({ src: [...document.querySelectorAll('.sc-poster')].map((i) => i.getAttribute('src')).filter(Boolean), }), firstSrc);
  check('privacy: making the sites private after posters were painted takes every poster away (no reload) and gives the old picture back', gone.src.length === 0 && await page.evaluate((u) => fetch(u).then(() => false, () => true), firstSrc), JSON.stringify({ src: gone.src.length }));
  await setSettings({ privateSites: [] });
  await page.waitForSelector('.sc-media[data-poster="ready"]', { timeout: 60000 });
  check('privacy: clearing them paints the posters again', (await posterPixels(card)).w === 640);

  // a recording that is not sealed yet (no revision: Stop's last batches may still arrive) gets no picture
  const unseal = () => page.evaluate(async ({ id }) => {
    const { openDB, get, put } = await import('./db.js');
    const db = await openDB();
    const s = await get(db, 'sessions', id);
    const rev = s.sourceRevision;
    delete s.sourceRevision;
    await put(db, 'sessions', s); db.close();
    return rev;
  }, { id });
  const keptRev = await unseal();
  await page.reload();
  const cardMedia = `.sc[data-id="${id}"] .sc-media`;
  await page.waitForSelector(`${cardMedia}[data-poster="waiting"], ${cardMedia}[data-poster="ready"]`, { timeout: 60000 }).catch(() => {});
  const unsealed = await page.evaluate((s) => document.querySelector(s)?.dataset.poster, cardMedia);
  check('a recording that is not sealed (no revision yet) is not drawn; its card waits for the seal', unsealed === 'waiting', unsealed);
  await page.evaluate(async ({ id, rev }) => { const { openDB, get, put } = await import('./db.js'); const db = await openDB(); const s = await get(db, 'sessions', id); s.sourceRevision = rev; await put(db, 'sessions', s); db.close(); }, { id, rev: keptRev });
  const sealedAt = Date.now();
  const late = await page.waitForSelector(`${cardMedia}[data-poster="ready"]`, { timeout: 60000 }).then(() => true, () => false);
  check('once it is sealed, its poster paints without a reload', late, JSON.stringify({ ms: Date.now() - sealedAt }));

  // a range trim in flight: no picture while it runs (bounded backoff), and the poster paints once it completes
  const setTrim = (on) => page.evaluate(async ({ id, on }) => { const { openDB, get, put } = await import('./db.js'); const db = await openDB(); const s = await get(db, 'sessions', id); if (on) s.pendingScreenTrim = { from: 0, to: 1 }; else delete s.pendingScreenTrim; await put(db, 'sessions', s); db.close(); }, { id, on });
  await setTrim(true);
  await page.reload();
  await page.waitForSelector(`${cardMedia}[data-poster="waiting"], ${cardMedia}[data-poster="ready"]`, { timeout: 60000 }).catch(() => {});
  const trimState = await page.evaluate((s) => document.querySelector(s)?.dataset.poster, cardMedia);
  check('a recording whose trim is in flight is not drawn; its card waits', trimState === 'waiting', trimState);
  await setTrim(false);
  const trimDone = await page.waitForSelector(`${cardMedia}[data-poster="ready"]`, { timeout: 60000 }).then(() => true, () => false);
  check('once the trim completes, its poster paints without a reload', trimDone);

  // the whole card opens: a click on the picture (not on a button) opens the recording
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.6);
  await page.waitForURL(/viewer\.html\?session=/, { timeout: 10000 });
  check('whole card opens the recording', page.url().endsWith('viewer.html?session=' + encodeURIComponent(id)), page.url());
  await page.waitForFunction(() => window.__abx?.model, null, { timeout: 30000 });
  check('viewer: a real recording keeps its transport and timeline', await page.evaluate(() => getComputedStyle(document.getElementById('tl')).display !== 'none' && !document.querySelector('[data-open-failure]')));

  // ---------- loading ----------
  const lp = await ctx.newPage();
  await lp.setViewportSize({ width: 1440, height: 900 });
  await lp.addInitScript(() => { if (location.pathname.endsWith('viewer.html')) IDBObjectStore.prototype.get = function () { return {}; }; });
  await lp.goto(EXT + 'viewer.html?session=' + encodeURIComponent(id));
  await sleep(1200);
  const loading = await lp.evaluate(() => ({
    text: document.getElementById('loading').innerText, bar: !!document.querySelector('#loading.show > .progress'),
    stage: getComputedStyle(document.getElementById('loading'), '::before').content,
    lanes: getComputedStyle(document.getElementById('tlLanes'), '::before').content, log: getComputedStyle(document.getElementById('log'), '::before').content,
  }));
  check('viewer loading: lanes, steps and stage show skeletons', /Opening recording/.test(loading.text) && loading.bar && loading.stage !== 'none' && loading.lanes !== 'none' && loading.log !== 'none', JSON.stringify(loading));
  await lp.screenshot({ path: path.join(out, 'viewer-loading.png') });
  await lp.close();

  // ---------- 50 recordings: responsive, posters painted lazily, one at a time ----------
  await page.goto(EXT + 'library.html');
  await page.evaluate(async (txt) => {
    const db = await import('./db.js'); const d = await db.openDB();
    for (let i = 0; i < 52; i++) { const x = JSON.parse(txt); x.session.id = 'bulk' + i; x.session.name = i === 40 ? 'Needle in the stack' : 'Bulk run ' + i; await db.importDump(d, x); }
  }, dump);
  await page.reload();
  const tl = Date.now();
  await page.waitForSelector('.sc');
  const firstCards = Date.now() - tl;
  let frames = 0, maxFrames = 0;
  const watchFrames = setInterval(async () => { try { frames = await page.locator('iframe.lb-poster-frame').count(); maxFrames = Math.max(maxFrames, frames); } catch { /* navigating */ } }, 100);
  await sleep(1500);
  const q0 = Date.now();
  await page.keyboard.press('/');
  await page.keyboard.type('needle');
  await page.waitForFunction(() => document.querySelectorAll('.sc').length === 1, null, { timeout: 5000 });
  const searchMs = Date.now() - q0;
  await page.keyboard.press('Escape');
  await sleep(6000);
  clearInterval(watchFrames);
  const counts = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.sc-media')];
    const by = (s) => all.filter((m) => m.dataset.poster === s).length;
    const below = all.filter((m) => m.getBoundingClientRect().top > innerHeight + 600);
    return { cards: all.length, ready: by('ready'), idle: by('idle'), painting: by('painting'), belowReady: below.filter((m) => m.dataset.poster === 'ready').length, below: below.length };
  });
  check('50+ recordings: cards render at once and search answers quickly while posters paint', counts.cards >= 53 && firstCards < 3000 && searchMs < 1500, JSON.stringify({ firstCards, searchMs }));
  check('50+ recordings: posters only near the viewport, never more than one painter frame', counts.ready >= 3 && counts.belowReady === 0 && counts.below > 20 && maxFrames <= 1, JSON.stringify({ ...counts, maxFrames }));
  await page.screenshot({ path: path.join(out, 'library-many.png') });

  check('no page errors', errors.length === 0, errors.join(' | '));
  check('no network response to the Library or its poster painter (asset requests are blocked in the browser)', net.length === 0 && blocked.every((e) => /^csp$|BLOCKED_BY_CSP/i.test(e)), JSON.stringify({ responses: net.slice(0, 3), blocked: blocked.length, why: [...new Set(blocked)] }));
} catch (e) {
  check('suite ran to the end', false, String(e && e.stack || e));
} finally {
  await browser.close().catch(() => {});
  proc.kill();
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* profile in use */ }
}
fs.writeFileSync(path.join(out, 'library-cards.json'), JSON.stringify(results, null, 1));
const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
process.exit(failed.length ? 1 : 0);
