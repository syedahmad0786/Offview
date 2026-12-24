// Click budget, measured in a real Chromium with the unpacked extension. The toolbar icon is clicked
// through CDP Extensions.triggerAction, which runs the same path as a user's click on the icon; the icon opens
// the control panel (popup), whose buttons are clicked over the popup's own CDP target (popup-lib.mjs).
// Start = icon + Record (2) or the shortcut (0); Stop likewise; Open Studio = icon + Open Studio (2).
// Usage: node tests/e2e/clicks.mjs [outDir]
import { workerURL } from './worker-url.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { openPopup } from './popup-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-clicks'));
fs.mkdirSync(out, { recursive: true });
const server = http.createServer((req, res) => {
  const f = path.join(root, 'tests/fixtures', new URL(req.url, 'http://x').pathname.replace(/^\/+/, ''));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'text/html' }); fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const port = 9300 + Math.floor(Math.random() * 400);
const proc = spawn(chromium.executablePath(), ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'abx-clicks-'))}`,
  `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--enable-unsafe-extension-debugging', '--auto-accept-this-tab-capture',
  '--window-size=1920,1080', '--screen-info={0,0 1920x1080}', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let browser;
for (let i = 0; i < 40 && !browser; i++) { await new Promise((r) => setTimeout(r, 250)); browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null); }
const ctx = browser.contexts()[0];
const sw = ctx.serviceWorkers().find((w) => w.url() === workerURL) || await ctx.waitForEvent('serviceworker', { predicate: (w) => w.url() === workerURL });
const extId = new URL(sw.url()).host;
const bc = await browser.newBrowserCDPSession();
await bc.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: out, eventsEnabled: true });
const state = () => sw.evaluate(async () => (await chrome.storage.local.get('afrState')).afrState || {});
const results = [];
const row = (flow, clicks, budget, ok, detail) => { results.push({ flow, clicks, budget, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${flow}: ${clicks} (budget ${budget})${detail ? ' · ' + detail : ''}`); };

const settingsBefore = await sw.evaluate(async () => Object.keys(await chrome.storage.local.get(null)));
const form = await ctx.newPage(); await form.goto(BASE + '/flow-form.html');
const app = await ctx.newPage(); await app.goto(BASE + '/flow-app.html');

const B = { port, extId, bc };
// 0. Open Studio: icon, then Open Studio. Starts nothing.
await app.bringToFront();
let pop = await openPopup(B, BASE + '/flow-app.html', out);
await pop.ev(() => document.querySelector('#studio').click());
await app.waitForTimeout(1200);
const studio = ctx.pages().some((p) => p.url().endsWith('/library.html'));
row('Open Studio (icon, Open Studio)', 2, 2, studio && !(await state()).recording, 'library open: ' + studio);

// 1. Start: icon, then Record (All tabs by default), no settings touched first. A click on the icon alone starts nothing.
await app.bringToFront();
pop = await openPopup(B, BASE + '/flow-app.html', out);
const idleAfterIcon = !(await state()).recording;
await pop.ev(() => document.querySelector('#toggle').click());
await app.waitForTimeout(1500);
await pop.close();
row('Start recording (fresh profile, no settings)', 2, 2, idleAfterIcon && (await state()).recording === true, `icon alone started nothing: ${idleAfterIcon}; stored keys before: ${JSON.stringify(settingsBefore)}`);
await app.click('a[data-r=campaigns]'); await app.waitForTimeout(600);
await form.bringToFront(); await form.click('#name'); await form.keyboard.type('Test', { delay: 40 }); await form.check('#nda'); await form.click('button[type=submit]');
await form.waitForTimeout(1200);

// 2. Stop: icon, then Stop; the viewer opens on that session in Director, ready to play.
const vp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 });
pop = await openPopup(B, BASE + '/flow-form.html', out);
await pop.ev(() => document.querySelector('#toggle').click());
const viewer = await vp;
await pop.close();
await viewer.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage, null, { timeout: 30000 });
const v = await viewer.evaluate(() => ({ mode: window.__abx.mode, playing: window.__abx.playing, url: location.search }));
row('Stop and open the replay in Director', 2, 2, (await state()).recording === false && v.mode === 'director' && /session=/.test(v.url), JSON.stringify(v));

// 3. Copy SOP: one click.
await viewer.evaluate(() => { navigator.clipboard.writeText = (t) => { window.__clip = t; return Promise.resolve(); }; });
await viewer.click('#copySop');
await viewer.waitForTimeout(400);
const clip = await viewer.evaluate(() => window.__clip || '');
row('Copy SOP', 1, 1, /^# /.test(clip), `${clip.split('\n').length} lines`);

// 4. Export video: Export, then Export video (presets remembered); Chrome's share-this-tab prompt is auto-accepted here.
await viewer.evaluate(() => { window.__abxExportInStudio = true; });
const dl = new Promise((r) => bc.on('Browser.downloadProgress', (e) => { if (e.state === 'completed') r(e); }));
await viewer.click('#export');
await viewer.waitForSelector('#insExport[data-open]');
await viewer.screenshot({ path: path.join(out, 'export-dialog.png') });
await viewer.click('[data-go]');
await Promise.race([dl, new Promise((r) => setTimeout(r, 240000))]);
await viewer.waitForFunction(() => window.__abxLastExport, null, { timeout: 60000 }).catch(() => {});
const ex = await viewer.evaluate(() => window.__abxLastExport || null);
if (!ex) await viewer.screenshot({ path: path.join(out, 'export-video-missing.png') });
row('Export video (+ Chrome share-tab confirm)', 2, 2, !!ex && ex.kind === 'video' && ex.bytes > 10000, ex ? `${ex.width}x${ex.height} ${ex.mime} ${ex.bytes} B` : 'no export');

// 5. Export SOP zip: Export, SOP tab, Export SOP. The next export starts on SOP because the last choice is remembered.
await viewer.click('#export'); await viewer.waitForSelector('#insExport[data-open]');
await viewer.click('[data-kind="sop"]');
const dl2 = new Promise((r) => bc.on('Browser.downloadProgress', (e) => { if (e.state === 'completed') r(e); }));
await viewer.click('[data-go]');
await Promise.race([dl2, new Promise((r) => setTimeout(r, 240000))]);
await viewer.waitForFunction(() => window.__abxLastExport, null, { timeout: 60000 }).catch(() => {});
const ex2 = await viewer.evaluate(() => window.__abxLastExport || null);
row('Export SOP with screenshots (first time; video was last)', 3, 3, !!ex2 && ex2.kind === 'sop' && ex2.images > 0, ex2 ? `${ex2.steps} steps ${ex2.images} images` : 'no export');
await viewer.click('#export'); await viewer.waitForSelector('#insExport[data-open]');
const remembered = await viewer.evaluate(() => document.querySelector('[data-kind="sop"]').getAttribute('aria-selected'));
row('Export SOP again (remembered)', 2, 2, remembered === 'true', `SOP tab selected on open: ${remembered}`);
await viewer.keyboard.press('Escape');

// 6. Shortcut cheat sheet: one key.
await viewer.locator('#export').blur();
await viewer.keyboard.press('?');
const cheat = await viewer.locator('#cheat[open]').count();
row('Keyboard cheat sheet', '1 key (?)', '1', cheat === 1, '');
await viewer.screenshot({ path: path.join(out, 'cheatsheet.png') });

fs.writeFileSync(path.join(out, 'clicks.json'), JSON.stringify(results, null, 1));
await browser.close().catch(() => {}); proc.kill(); server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
