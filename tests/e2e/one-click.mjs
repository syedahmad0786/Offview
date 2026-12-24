// One-click export from the Library card and the control panel's recent list: record a short session, then one
// click gives a downloaded MP4 (Studio opens with export=video, runs the default export once, and the address forgets
// it) and one click puts Studio's own redacted SOP on the clipboard.
//   node tests/e2e/one-click.mjs [outDir]          ABX_SHOTS_ONLY=1 takes screenshots only (for a before/after)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { root, ffprobe } from './export-lib.mjs';

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'abx-one-click-'));
fs.mkdirSync(out, { recursive: true });
const shotsOnly = !!process.env.ABX_SHOTS_ONLY;
const tag = process.env.ABX_SHOT_TAG || (shotsOnly ? 'before' : 'after');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-one-click-prof-'));
const ext = path.join(profile, 'extension');
fs.cpSync(process.env.ABX_EXT || path.join(root, 'extension'), ext, { recursive: true });
const server = http.createServer((req, res) => {
  const f = path.join(root, 'tests/fixtures/marker.html');
  res.writeHead(200, { 'content-type': 'text/html' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const ctx = await chromium.launchPersistentContext(path.join(profile, 'browser'), {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
});
// Covers Studio's own renderers (Save as, no WebCodecs); background exports are tests/e2e/background-export.mjs.
await ctx.addInitScript(() => { window.__abxExportInStudio = true; });
const errors = [];
const watch = (p, name) => p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];
const ok = (name, detail = '') => { log.push(name); console.log('ok  ' + name + (detail ? ' · ' + detail : '')); };
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await pause(800);
  for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();
  const ctl = await ctx.newPage();
  await ctl.goto(origin + 'settings.html');
  const send = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);

  // A short real recording: two tabs, a few clicks.
  const tabs = [];
  for (const t of 'AB') { const p = await ctx.newPage(); watch(p, t); await p.goto(`${BASE}/marker.html?tab=${t}`); tabs.push(p); }
  await send({ cmd: 'start' });
  await pause(1500);
  for (const [i, p] of [tabs[0], tabs[1], tabs[0], tabs[1]].entries()) { await p.bringToFront(); await pause(200); await p.mouse.move(300 + i * 30, 300); await p.click('#go'); await pause(900); }
  const opened = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 }).catch(() => null);
  await send({ cmd: 'stop' });
  await (await opened)?.close();
  for (const p of tabs) await p.close();
  let session;
  for (let i = 0; i < 120 && !(session?.endedAt && (session.sourceRevision || !session.indexedReplay)); i++) {
    await pause(500);
    session = (await send({ cmd: 'sessions' })).find((s) => s.endedAt);
  }
  assert.ok(session?.endedAt, 'the recording finished');
  const id = session.id;
  ok('recorded a short session', `${session.stepCount ?? '?'} steps`);

  // Library: screenshot, then one click each.
  const lib = await ctx.newPage();
  watch(lib, 'library');
  await lib.setViewportSize({ width: 1280, height: 800 });
  await lib.goto(origin + 'library.html');
  const card = lib.locator(`.sc[data-id="${id}"]`);
  await card.waitFor();
  await lib.waitForTimeout(400);
  await card.screenshot({ path: path.join(out, `library-card-${tag}.png`) });
  await lib.screenshot({ path: path.join(out, `library-${tag}.png`) });
  const pop = await ctx.newPage();
  watch(pop, 'popup');
  await pop.setViewportSize({ width: 360, height: 600 });
  await pop.goto(origin + 'popup.html');
  await pop.waitForSelector('#recent-block:not(.hidden) .pp-ri');
  await pop.waitForTimeout(600);
  await pop.screenshot({ path: path.join(out, `popup-${tag}.png`) });
  if (shotsOnly) { console.log(JSON.stringify({ shots: out })); process.exit(0); }

  // Studio's own Copy SOP is the reference text.
  const studio = await ctx.newPage();
  watch(studio, 'studio');
  await studio.goto(origin + 'viewer.html?session=' + encodeURIComponent(id));
  await studio.waitForFunction(() => window.__abx?.model && window.__abx.stage && !document.body.classList.contains('loading-tabs'));
  await studio.evaluate(() => navigator.clipboard.writeText(''));
  await studio.locator('#copySop').click();
  await studio.waitForFunction(async () => (await navigator.clipboard.readText()).length > 0);
  const reference = await studio.evaluate(() => navigator.clipboard.readText());
  assert.match(reference, /^# /m);
  assert.ok(/\n1\. /.test(reference), 'the SOP lists steps');
  await studio.close();

  // Library: Copy SOP.
  await lib.bringToFront();
  await lib.evaluate(() => navigator.clipboard.writeText(''));
  // Copy SOP is in the card's ⋯ menu (Export video stays one click on the card)
  await card.locator('.sc-more').click();
  const libSop = lib.locator('.lb-menu [data-mact="sop"]');
  assert.equal(await libSop.getAttribute('aria-disabled'), null, 'enabled once the recording is saved');
  await libSop.click();
  await lib.waitForFunction(() => /SOP copied|SOP could not|Clipboard/.test([...document.querySelectorAll('.toast')].at(-1)?.textContent || ''), null, { timeout: 60000 });
  const fromLibrary = await lib.evaluate(() => navigator.clipboard.readText());
  assert.equal(fromLibrary, reference, 'the Library card copies exactly what Studio copies');
  await lib.waitForFunction(() => /SOP copied · \d+ steps/.test([...document.querySelectorAll('.toast')].at(-1)?.textContent || ''));
  assert.match(await lib.locator('.toast').last().innerText(), /SOP copied · \d+ steps/);
  await card.screenshot({ path: path.join(out, 'library-card-copied.png') });
  ok('Library: the card menu put Studio’s SOP on the clipboard', `${fromLibrary.length} chars`);

  // Library: Export video, one click to a downloaded MP4; the address forgets the intent.
  const libDownload = lib.waitForEvent('download', { timeout: 240000 });
  await card.hover(); // Export video shows on hover (or focus) over the card's poster
  await card.locator('[data-act="quick-video"]').click();
  await lib.waitForURL(/viewer\.html/);
  await lib.waitForFunction(() => !location.search.includes('export='));
  const d1 = await libDownload;
  const mp4 = path.join(out, 'library-one-click.' + (d1.suggestedFilename().split('.').pop()));
  await d1.saveAs(mp4);
  const info = ffprobe(mp4);
  assert.ok(info.nb_frames > 10 && info.width === 1920 && info.height === 1080, JSON.stringify(info));
  await lib.waitForFunction(() => window.__abxLastExport?.status === 'done', null, { timeout: 60000 });
  assert.ok(!(await lib.evaluate(() => location.search)).includes('export'));
  ok('Library: one click downloaded a landscape video', `${d1.suggestedFilename()} · ${info.nb_frames} frames ${info.width}x${info.height}`);
  let repeated = false;
  lib.on('download', () => { repeated = true; });
  await lib.reload();
  await lib.waitForFunction(() => window.__abx?.model && window.__abx.stage);
  await lib.waitForTimeout(4000);
  assert.equal(repeated, false);
  assert.equal(await lib.evaluate(() => !!(window.__abx.exporting || document.querySelector('#insExport[data-open]') || window.__abxLastExport)), false);
  ok('Library: a reload never repeats the export');

  // Control panel: the recent list, at 360 px.
  await pop.bringToFront();
  await pop.reload();
  await pop.waitForSelector('#recent-block:not(.hidden) .pp-quick');
  const overflow = await pop.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(overflow, 0, 'no horizontal overflow at 360 px');
  const row = pop.locator(`[data-rid="${id}"]`);
  const order = await row.evaluate((li) => [...li.querySelectorAll('button')].map((b) => b.textContent.trim() || b.getAttribute('aria-label')));
  assert.deepEqual(order.slice(1), ['Export video', 'Copy SOP'], 'focus order: the recording, then Export video, then Copy SOP');
  await pop.evaluate(() => navigator.clipboard.writeText(''));
  await row.locator('[data-act="quick-sop"]').click();
  await pop.waitForFunction((rid) => document.querySelector(`[data-rid="${rid}"] .qa-label`)?.textContent === 'Copied', id);
  assert.equal(await pop.evaluate(() => navigator.clipboard.readText()), reference, 'the panel copies exactly what Studio copies');
  assert.match(await row.locator('.qa-status').innerText(), /SOP copied · \d+ steps/);
  await pop.screenshot({ path: path.join(out, 'popup-copied.png') });
  ok('Panel: one click put Studio’s SOP on the clipboard');
  const studioTab = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 });
  await row.locator('[data-act="quick-video"]').click();
  const viewer = await studioTab;
  watch(viewer, 'viewer');
  const d2 = await viewer.waitForEvent('download', { timeout: 240000 });
  const mp4b = path.join(out, 'popup-one-click.' + (d2.suggestedFilename().split('.').pop()));
  await d2.saveAs(mp4b);
  const info2 = ffprobe(mp4b);
  assert.ok(info2.nb_frames > 10 && info2.width === 1920, JSON.stringify(info2));
  assert.ok(!viewer.url().includes('export='));
  ok('Panel: one click downloaded a landscape video', `${info2.nb_frames} frames`);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, checks: log.length, out }));
} finally {
  server.close();
  await ctx.close();
}
