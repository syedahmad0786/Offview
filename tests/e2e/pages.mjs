// Screenshots every state of the popup, library and settings pages.
//   node tests/e2e/pages.mjs [--out dir] [--only name,name] [--real]
//   node tests/e2e/pages.mjs --serve 8787   (keeps serving; open /library.html?mock=idle in any browser or scanner)
// Mock mode serves extension/ over HTTP and injects tests/e2e/pages-mock.js (a fake chrome.*) before page scripts.
// --real also loads the unpacked extension in Chromium (no data) and shoots the empty states with the real service worker.
// Exits non-zero when a page throws or logs a console error.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), 'offview-pages')));
const ONLY = (arg('--only', '') || '').split(',').filter(Boolean);
const REAL = argv.includes('--real');
const SERVE = arg('--serve', '');
const MOCK = path.join(root, 'tests/e2e/pages-mock.js');
fs.mkdirSync(OUT, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const FAV = { 'mail.google.com': ['M', '#C5221F'], 'chase.com': ['C', '#117ACA'], 'www.chase.com': ['C', '#117ACA'] };
function favicon(pageUrl) {
  let host = ''; try { host = new URL(pageUrl).hostname; } catch (e) { /* ignore */ }
  const f = FAV[host];
  if (!f) return null;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="' + f[1] + '"/><text x="16" y="21.5" text-anchor="middle" font-family="Arial" font-size="16" font-weight="700" fill="#fff">' + f[0] + '</text></svg>';
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/_favicon/') {
    const svg = favicon(u.searchParams.get('pageUrl'));
    if (!svg) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(svg);
  }
  if (u.pathname === '/__abx-mock.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return fs.createReadStream(MOCK).pipe(res); }
  const p = path.join(ext, decodeURIComponent(u.pathname));
  if (SERVE && p.endsWith('.html') && u.searchParams.get('mock') && fs.existsSync(p)) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(fs.readFileSync(p, 'utf8').replace('<head>', '<head><script src="/__abx-mock.js"></script>'));
  }
  if (!p.startsWith(ext) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(SERVE ? +SERVE : 0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port + '/';
if (SERVE) { console.log('serving ' + BASE + ' (add ?mock=<scenario> to an .html page)'); await new Promise(() => {}); }

const W = { s1280: { width: 1280, height: 800 }, s1440: { width: 1440, height: 900 }, s1680: { width: 1680, height: 1000 }, popup: { width: 360, height: 600 } };
const both = (name, def) => [{ ...def, name: name + '-1280', viewport: W.s1280 }, { ...def, name: name + '-1440', viewport: W.s1440 }];

const SHOTS = [
  // popup
  { name: 'popup-recording', page: 'popup.html', mock: 'recording', viewport: W.popup, full: true },
  { name: 'popup-idle', page: 'popup.html', mock: 'idle', viewport: W.popup, full: true },
  { name: 'popup-fresh', page: 'popup.html', mock: 'fresh', viewport: W.popup, full: true },
  { name: 'popup-storagefull', page: 'popup.html', mock: 'storagefull', viewport: W.popup, full: true },
  { name: 'popup-excluded', page: 'popup.html', mock: 'excluded', viewport: W.popup, full: true },
  { name: 'popup-nopage', page: 'popup.html', mock: 'nopage', viewport: W.popup, full: true },
  { name: 'popup-choose', page: 'popup.html', mock: 'idle', viewport: W.popup, full: true, act: async (p) => { await p.locator('[data-scope="tabs"]').click(); await p.waitForTimeout(150); } },
  { name: 'popup-discarded', page: 'popup.html', mock: 'discarded', viewport: W.popup, full: true },
  { name: 'popup-tooltip', page: 'popup.html', mock: 'recording', viewport: W.popup, act: async (p) => { await p.locator('.pp-cell').nth(1).hover(); await p.waitForTimeout(700); } },
  // library
  ...both('library-recording', { page: 'library.html', mock: 'recording' }),
  ...both('library-idle', { page: 'library.html', mock: 'idle', full: true }),
  { name: 'library-recording-1680', page: 'library.html', mock: 'recording', viewport: W.s1680 },
  ...both('library-welcome', { page: 'library.html', query: 'welcome=1', mock: 'fresh' }),
  ...both('library-empty', { page: 'library.html', mock: 'empty' }),
  { name: 'library-loading-1280', page: 'library.html', mock: 'loading', viewport: W.s1280 },
  { name: 'library-error-1280', page: 'library.html', mock: 'error', viewport: W.s1280 },
  { name: 'library-search-1280', page: 'library.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.keyboard.press('/'); await p.keyboard.type('linkedin'); await p.waitForTimeout(250); } },
  { name: 'library-menu-1280', page: 'library.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.locator('.sc-more').first().click(); await p.waitForTimeout(250); } },
  { name: 'library-rename-1280', page: 'library.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.locator('.sc-link').first().focus(); await p.keyboard.press('F2'); await p.waitForTimeout(150); } },
  { name: 'library-focus-1280', page: 'library.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.locator('.sc-link').first().focus(); await p.keyboard.press('ArrowRight'); await p.waitForTimeout(150); } },
  { name: 'library-delete-1280', page: 'library.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.locator('.sc-link').nth(2).focus(); await p.keyboard.press('Delete'); await p.waitForTimeout(300); } },
  { name: 'library-trim-1280', page: 'library.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.locator('.sc-more').nth(2).click(); await p.getByRole('menuitem', { name: /Trim/ }).click(); await p.waitForTimeout(300); } },
  { name: 'library-cheatsheet-1280', page: 'library.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.keyboard.press('Shift+?'); await p.waitForTimeout(300); } },
  // settings
  ...both('settings-top', { page: 'settings.html', mock: 'idle' }),
  { name: 'settings-full-1440', page: 'settings.html', mock: 'idle', viewport: W.s1440, full: true },
  { name: 'settings-privacy-1280', page: 'settings.html', hash: 'privacy', mock: 'idle', viewport: W.s1280 },
  { name: 'settings-exclusions-1280', page: 'settings.html', hash: 'exclusions', mock: 'idle', viewport: W.s1280 },
  { name: 'settings-storage-1280', page: 'settings.html', hash: 'storage', mock: 'idle', viewport: W.s1280 },
  { name: 'settings-storage-1440', page: 'settings.html', hash: 'storage', mock: 'idle', viewport: W.s1440 },
  { name: 'settings-about-1280', page: 'settings.html', hash: 'about', mock: 'idle', viewport: W.s1280 },
  { name: 'settings-saved-1280', page: 'settings.html', mock: 'idle', viewport: W.s1280, act: async (p) => { await p.locator('[data-q="lite"]').first().click(); await p.waitForTimeout(250); } },
  { name: 'settings-invalid-1280', page: 'settings.html', hash: 'exclusions', mock: 'idle', viewport: W.s1280, act: async (p) => { const i = p.locator('#excl-input'); await i.fill('not a site'); await i.press('Enter'); await p.waitForTimeout(150); } },
];

const failures = [];
async function shoot(browser, def) {
  const ctx = await browser.newContext({ viewport: def.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  await ctx.addInitScript({ path: MOCK });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/_favicon|404/.test(m.text())) errors.push('console: ' + m.text()); });
  const q = new URLSearchParams(def.query || ''); q.set('mock', def.mock);
  await page.goto(BASE + def.page + '?' + q + (def.hash ? '#' + def.hash : ''));
  await page.waitForTimeout(500);
  if (def.act) await def.act(page);
  await page.screenshot({ path: path.join(OUT, def.name + '.png'), fullPage: !!def.full });
  if (errors.length) failures.push(def.name + ': ' + errors.join(' | '));
  await ctx.close();
  console.log('shot', def.name, errors.length ? 'ERRORS ' + errors.length : 'ok');
}

async function real() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-profile-'));
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: W.s1280,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  for (const [name, file, vp] of [['real-library-empty-1280', 'library.html', W.s1280], ['real-settings-1280', 'settings.html', W.s1280], ['real-popup', 'popup.html', W.popup]]) {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await page.setViewportSize(vp);
    await page.goto('chrome-extension://' + id + '/' + file);
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: vp === W.popup });
    if (errors.length) failures.push(name + ': ' + errors.join(' | '));
    console.log('shot', name, errors.length ? 'ERRORS ' + errors.join(' | ') : 'ok');
    await page.close();
  }
  await ctx.close();
}

const browser = await chromium.launch({ channel: 'chromium', headless: true });
for (const def of SHOTS) {
  if (ONLY.length && !ONLY.some((o) => def.name.startsWith(o))) continue;
  try { await shoot(browser, def); } catch (e) { failures.push(def.name + ': ' + e.message.split('\n')[0]); console.log('shot', def.name, 'FAILED', e.message.split('\n')[0]); }
}
await browser.close();
if (REAL) await real();
server.close();
console.log('\n' + (failures.length ? failures.length + ' problem(s):\n' + failures.join('\n') : 'all shots clean') + '\nout: ' + OUT);
process.exit(failures.length ? 1 : 0);
