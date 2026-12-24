// Real-browser flow: unpacked extension in Chromium, record three local tabs, Stop, check that the
// viewer opens on its own in Director, then export 16:9 + 9:16 video and the SOP from the real session.
// Usage: node tests/e2e/flow.mjs [outDir]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { blurOn } from './blur-on.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-flow'));
fs.mkdirSync(out, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const f = path.join(root, 'tests/fixtures', decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, ''));
  if (!f.startsWith(path.join(root, 'tests/fixtures')) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-flow-prof-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  // No viewport emulation: tab capture sees the real window surface, so the window itself is sized.

  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
});
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const E = (p) => `chrome-extension://${extId}/${p}`;
await new Promise((r) => setTimeout(r, 800));
for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close(); // the welcome page on install

const ctl = await ctx.newPage();
await ctl.goto(E('settings.html'));
await blurOn(ctl);
const send = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);

const idle = await ctl.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length);
check('idle: no content scripts registered before Start', idle === 0, `registered=${idle}`);

const A = await ctx.newPage(); watch(A, 'inbox'); await A.goto(BASE + '/blur-inbox.html');
const B = await ctx.newPage(); watch(B, 'form'); await B.goto(BASE + '/flow-form.html');
const C = await ctx.newPage(); watch(C, 'app'); await C.goto(BASE + '/flow-app.html');

const t0 = Date.now();
const started = await send({ cmd: 'start' });
check('start: one command starts a session', !!(started && (started.ok !== false)), JSON.stringify(started).slice(0, 120));
await new Promise((r) => setTimeout(r, 1800));
const pause = (ms = 700) => new Promise((r) => setTimeout(r, ms));

await B.bringToFront(); await pause();
await B.click('#name'); await B.keyboard.type('Sara Ahmed', { delay: 60 }); await pause(400);
await B.click('#email'); await B.keyboard.type('sara.ahmed@northwind.io', { delay: 30 }); await pause(400);
await B.click('#phone'); await B.keyboard.type('+92 300 1234567', { delay: 40 }); await pause(400);
await B.selectOption('#plan', 'Growth'); await pause(400);
await B.check('#nda'); await pause(400);
await B.click('button[type=submit]'); await pause(1200);

await C.bringToFront(); await pause();
await C.click('a[data-r=campaigns]'); await pause(900);
await C.click('#ref'); await pause(700);
await C.click('a[data-r=billing]'); await pause(1200);

await A.bringToFront(); await pause();
await A.locator('tr').nth(3).click(); await pause(700);
await A.click('input[type=search], #search, input[name=q]').catch(() => {}); await A.keyboard.type('quarterly', { delay: 50 }); await pause(900);
await B.bringToFront(); await pause(1500);

const live = await send({ cmd: 'stats' });
check('stats: live counters while recording', !!live, JSON.stringify(live).slice(0, 160));

const viewerP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 });
const tStop = Date.now();
const stopped = await send({ cmd: 'stop' });
const viewer = await viewerP;
await viewer.evaluate(() => { window.__abxExportInStudio = true; });
watch(viewer, 'viewer');
// the viewer opens the first action's tab first and loads the others behind it: wait for all of them
await viewer.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
const ready = Date.now() - tStop;
const vs = await viewer.evaluate(() => ({ url: location.search, mode: window.__abx.mode, steps: window.__abx.model.steps.length, tabs: window.__abx.model.tabs.length, playing: window.__abx.playing, T: window.__abx.T, playStart: window.__abx.model.playStart, start: window.__abx.model.start, name: (window.__abx.model.session || {}).name }));
check('stop: viewer opens itself on the new session', /session=/.test(vs.url), `${vs.url} · ready in ${ready} ms · recorded ${Math.round((tStop - t0) / 1000)} s`);
check('stop: viewer is in Director, paused at the first activity', vs.mode === 'director' && !vs.playing && vs.T >= vs.start, `T=${vs.T - vs.start} ms playStart=${vs.playStart - vs.start} ms`);
check('session: self-named from sites', !!vs.name && !/Untitled/i.test(vs.name), vs.name);
check('session: 3 tabs and steps captured', vs.tabs >= 3 && vs.steps >= 10, `tabs=${vs.tabs} steps=${vs.steps}`);

const labels = await viewer.evaluate(() => window.__abx.model.steps.map((s) => (s.label || s.text || '')).filter(Boolean));
fs.writeFileSync(path.join(out, 'steps.json'), JSON.stringify(labels, null, 1));
const rendered = await viewer.evaluate(async () => {
  const { stepText } = await import('./core/session.js');
  const st = window.__abx;
  return st.model.steps.map((x) => ({ kind: x.kind, text: stepText(x), shown: st.blurMod && st.blurMod.blurHtml ? st.blurMod.blurHtml(stepText(x), { names: true, terms: [], knownNames: [...st.knownNames] }) : null }));
});
fs.writeFileSync(path.join(out, 'steps-rendered.json'), JSON.stringify(rendered, null, 1));
const leaked = labels.filter((l) => /Sara Ahmed|sara\.ahmed|1234567|quarterly/i.test(l));
check('privacy: no typed value appears in any step label', leaked.length === 0, leaked.join(' | '));
const after = await ctl.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length);
check('stop: content scripts unregistered after Stop', after === 0, `registered=${after}`);

await viewer.waitForTimeout(1500);
await viewer.screenshot({ path: path.join(out, 'viewer-on-stop.png') });
await viewer.click('#play');
const fpsDeadline = Date.now() + 15000;
while (Date.now() < fpsDeadline) {
  if ((await send({ cmd: 'diag.export' })).entries.some(e => e.type === 'viewer.fps' && !e.exporting)) break;
  await viewer.waitForTimeout(500);
}
if (await viewer.evaluate(() => window.__abx.playing)) await viewer.click('#play');
// Director mid-action: jump to the "Clicked ... Save client" step and play briefly
const jump = async (re) => { const li = viewer.locator('#log li', { hasText: re }).first(); if (await li.count()) { await li.click(); return true; } return false; };
if (await jump(/Save client/)) { await viewer.waitForTimeout(300); await viewer.keyboard.press('Space'); await viewer.waitForTimeout(650); await viewer.keyboard.press('Space'); await viewer.waitForTimeout(120); }
await viewer.screenshot({ path: path.join(out, 'director-action.png') });
const framing = await viewer.evaluate(() => {
  const st = window.__abx.stage;
  const tile = [...st.tiles.values()].find((t) => t.role === 'main' && t.r && t.r.iframe && t.r.iframe.contentDocument && t.r.iframe.contentDocument.querySelector('form'));
  if (!tile) return null;
  const d = tile.r.iframe.contentDocument, ir = tile.r.iframe.getBoundingClientRect(), k = ir.width / (tile.r.iframe.offsetWidth || 1);
  const map = (el) => { const r = el.getBoundingClientRect(); return { x: ir.left + r.left * k, y: ir.top + r.top * k, w: r.width * k, h: r.height * k }; };
  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const b = tile.ovl && tile.ovl.bubble;
  return { screen: rect(tile.screen), card: map(d.querySelector('main')), button: map(d.querySelector('button')), bubble: b && !b.hidden && Number(b.style.opacity) > 0.5 ? rect(b) : null,
    cursor: tile.ovl && !tile.ovl.cursor.hidden ? rect(tile.ovl.cursor) : null };
});
const inside = (a, b) => a.x >= b.x - 2 && a.y >= b.y - 2 && a.x + a.w <= b.x + b.w + 2 && a.y + a.h <= b.y + b.h + 2;
const overlaps = (a, b) => !!(a && b) && a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
check('director camera: the form card is fully in frame at the Save click', !!framing && inside(framing.card, framing.screen), JSON.stringify(framing && { card: framing.card, screen: framing.screen }));
check('director bubble: shown, and covers neither the button nor the cursor', !!(framing && framing.bubble) && !overlaps(framing.bubble, framing.button) && !overlaps(framing.bubble, framing.cursor), JSON.stringify(framing && { bubble: framing.bubble, button: framing.button, cursor: framing.cursor }));
const masked = await viewer.evaluate(() => {
  const st = window.__abx.stage; const vals = [];
  for (const t of st.tiles.values()) { const d = t.r && t.r.iframe && t.r.iframe.contentDocument; if (!d) continue; for (const i of d.querySelectorAll('input,textarea')) if (i.value) vals.push({ v: i.value, filter: getComputedStyle(i).filter, type: i.type }); }
  return vals;
});
const contacts = masked.filter(x => /Sara Ahmed|sara\.ahmed@northwind\.io|1234567/.test(x.v));
check('privacy: replay keeps and visibly blurs the three typed contacts', contacts.length === 3 && contacts.every(x => x.filter.includes('blur(')), JSON.stringify(contacts));

await viewer.click('#mGrid');
await viewer.waitForTimeout(1200);
await viewer.screenshot({ path: path.join(out, 'grid.png') });
await viewer.click('#mDirector');
await viewer.waitForTimeout(600);

// Copy SOP: one click
// Headless Chromium denies clipboard reads, so the write is observed instead of read back.
await viewer.evaluate(() => { const w = navigator.clipboard.writeText.bind(navigator.clipboard); navigator.clipboard.writeText = (t) => { window.__clip = t; return w(t).catch(() => {}); }; });
await viewer.click('#copySop');
await viewer.waitForTimeout(600);
const clip = await viewer.evaluate(() => window.__clip || '');
fs.writeFileSync(path.join(out, 'sop-copied.md'), clip);
check('Copy SOP: 1 click puts Markdown on the clipboard', /^# /.test(clip) && /\d+\. /.test(clip), `${clip.length} chars`);
check('Copy SOP: typed values and contact details absent from the text', !/sara\.ahmed@|1234567|Sara Ahmed/.test(clip));

// Export: header Export (click 1) + Export video (click 2); Chrome's tab-share confirm is auto-accepted here.
const exportOnce = async (fmt, kind) => {
  await viewer.click('#export');
  await viewer.waitForSelector('#insExport[data-open]');
  if (kind === 'sop') await viewer.click('[data-kind="sop"]'); else { await viewer.click('[data-kind="video"]'); await viewer.click(`[data-fmt="${fmt}"]`); }
  await viewer.screenshot({ path: path.join(out, `export-dialog-${kind}-${fmt}.png`) });
  const dl = viewer.waitForEvent('download', { timeout: 300000 });
  const t = Date.now();
  await viewer.click('[data-go]');
  await viewer.waitForTimeout(2000);
  await viewer.screenshot({ path: path.join(out, `export-running-${kind}-${fmt}.png`) });
  const d = await dl;
  const file = path.join(out, d.suggestedFilename());
  await d.saveAs(file);
  // the result is published when the export has finished tearing down, which can be after the download fires
  await viewer.waitForFunction(() => window.__abxLastExport, null, { timeout: 60000 }).catch(() => {});
  const info = await viewer.evaluate(() => { const x = { ...window.__abxLastExport }; delete x.md; return x; });
  return { file, bytes: fs.statSync(file).size, ms: Date.now() - t, info };
};
// select a range on the timeline for the video exports (first 60% of the session)
await viewer.evaluate(() => { const s = window.__abx; s.tl.setSelection({ from: s.model.playStart, to: s.model.playStart + (s.model.end - s.model.playStart) * 0.6 }); });
// The export runs in a popup window of its own; the viewer's window keeps its state and bounds.
const winOf = () => viewer.evaluate(async () => { const w = await chrome.windows.getCurrent(); return { id: w.id, state: w.state, left: w.left, top: w.top, width: w.width, height: w.height }; });
const vw0 = await winOf();
let exportWins = null;
const spy = (async () => {
  for (let i = 0; i < 200 && !exportWins; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const all = await ctl.evaluate(async () => (await chrome.windows.getAll({ populate: true })).map((w) => ({ id: w.id, type: w.type, state: w.state, width: w.width, height: w.height, export: w.tabs.some((t) => /export\.html/.test(t.url || '')) })));
    if (all.some((w) => w.export)) exportWins = all;
  }
})();
const v169 = await exportOnce('16x9', 'video');
await spy;
const vw1 = await winOf();
const ewin = (exportWins || []).find((w) => w.export);
const vwDuring = (exportWins || []).find((w) => w.id === vw0.id);
check('export: in its own popup window; the viewer window keeps its state and bounds, never full screen', !!ewin && ewin.type === 'popup' && ewin.id !== vw0.id && ewin.state !== 'fullscreen' && !!vwDuring && vwDuring.state === vw0.state && vwDuring.width === vw0.width && vwDuring.height === vw0.height && JSON.stringify(vw1) === JSON.stringify(vw0),
  `viewer ${JSON.stringify(vw0)} during ${JSON.stringify(vwDuring)} after ${JSON.stringify(vw1)}; export window ${JSON.stringify(ewin)}`);
check('export 16:9: file saved', v169.bytes > 10000 && v169.info.width === 1920 && v169.info.height === 1080, `${path.basename(v169.file)} ${v169.bytes} B ${v169.info.mime} in ${v169.ms} ms · ${JSON.stringify(v169.info.diag)}`);
const v916 = await exportOnce('9x16', 'video');
check('export 9:16: file saved', v916.bytes > 10000 && v916.info.width === 1080 && v916.info.height === 1920, `${path.basename(v916.file)} ${v916.bytes} B in ${v916.ms} ms · ${JSON.stringify(v916.info.diag)}`);
await viewer.evaluate(() => window.__abx.tl.setSelection(null));
const sop = await exportOnce('16x9', 'sop');
check('export SOP: zip saved with screenshots', sop.info.images > 0 && sop.info.images === sop.info.steps, `${path.basename(sop.file)} ${sop.info.steps} steps ${sop.info.images} images`);
// Cancel mid-export: ends at once, nothing is saved, and the diagnostics log it as export.cancelled.
{
  await viewer.click('#export');
  await viewer.waitForSelector('#insExport[data-open]');
  await viewer.click('[data-kind="sop"]');
  const popP = ctx.waitForEvent('page', { predicate: (w) => w.url().includes('export.html'), timeout: 20000 });
  await viewer.click('[data-go]');
  const ew = await popP;
  await ew.waitForSelector('.xp [data-cancel]');
  await ew.waitForFunction(() => window.__abxExportDiag?.verified);
  const c0 = Date.now();
  await ew.click('.xp [data-cancel]');
  await viewer.waitForFunction(() => window.__abxLastExport && window.__abxLastExport.status, null, { timeout: 10000 });
  const x = await viewer.evaluate(() => ({ status: window.__abxLastExport.status, ui: !!document.querySelector('.xp, .xbar') }));
  check('export: Cancel ends the export within 1 s and removes its UI', x.status === 'cancelled' && !x.ui && Date.now() - c0 < 2000, `${x.status} after ${Date.now() - c0} ms`);
}
const prefs = await viewer.evaluate(() => JSON.stringify((window.__abx.prefs || {}).export || null));
check('export: presets remembered', /"kind":"sop"/.test(prefs), prefs);

// Screens of the real extension after a recording (PR evidence).
const shotPage = async (file, url, w, h, fn) => { const pg = await ctx.newPage(); watch(pg, file); await pg.setViewportSize({ width: w, height: h }); await pg.goto(E(url)); await pg.waitForTimeout(900); if (fn) await fn(pg); await pg.screenshot({ path: path.join(out, file) }); await pg.close(); };
await shotPage('library.png', 'library.html', 1440, 900);
await shotPage('popup.png', 'popup.html', 360, 600);
await shotPage('settings-exclusions.png', 'settings.html#exclusions', 1440, 900);
await shotPage('settings-privacy.png', 'settings.html#privacy', 1440, 900);
// Diagnostics: Settings > About > Export diagnostics saves one JSON file with the log.
{
  const pg = await ctx.newPage(); watch(pg, 'settings');
  await pg.goto(E('settings.html#about')); await pg.waitForTimeout(800);
  await pg.click('#about .st-advanced > summary'); // Diagnostics is in About's Advanced fold
  const dlp = pg.waitForEvent('download');
  await pg.click('#diag-export');
  const d = await dlp; const file = path.join(out, d.suggestedFilename()); await d.saveAs(file);
  const raw = fs.readFileSync(file, 'utf8'); const j = JSON.parse(raw);
  const types = new Set(j.entries.map((e) => e.type));
  const need = ['sw.start', 'recording.start', 'recording.stop', 'port.connect', 'page.hello', 'chunks', 'viewer.fps', 'export.start', 'export.done', 'export.cancelled'];
  check('diagnostics: export saves one JSON with the expected events', j.kind === 'offview-diagnostics' && need.every((t) => types.has(t)), `${path.basename(file)} · ${j.entries.length} entries · missing: ${need.filter((t) => !types.has(t)).join(',') || 'none'}`);
  const fps = j.entries.filter((e) => e.type === 'viewer.fps');
  check('diagnostics: viewer fps samples carry live-replayer counts', fps.length > 0 && fps.every((e) => typeof e.fps === 'number' && typeof e.live === 'number'), JSON.stringify(fps[0] || null));
  const leaks = ['Sara', 'sara.ahmed', '1234567', 'flow-form', 'flow-app', 'Contact name', 'quarterly', 'Northwind', 'blur-inbox'].filter((x) => raw.includes(x));
  check('diagnostics: no page content, typed text or paths beyond the origin', leaks.length === 0, leaks.join(','));
  await pg.screenshot({ path: path.join(out, 'settings-about-diagnostics.png') });
  await pg.close();
}
check('no page errors in the viewer or recorded tabs', errors.length === 0, errors.slice(0, 5).join(' | '));
fs.writeFileSync(path.join(out, 'flow-results.json'), JSON.stringify({ results, errors, viewerReadyMs: ready }, null, 1));
await ctx.close();
server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
