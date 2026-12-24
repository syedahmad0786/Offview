// Studio's inspector: Steps | Style | Export in the right-hand column replace the Export dialog.
// On the sample recording (3 tabs), in Chromium:
// - at 1366x705 and 1280x800 neither the Export tab nor the Style tab scrolls, in Video and SOP, 16:9 and 9:16
//   (scrollHeight <= clientHeight + 1; the measured numbers are printed);
// - every choice the dialog had is reachable, and choices change the job the export runs;
// - the length line is exactly what core/export-length.js produces;
// - Escape closes the Export tab and the stage goes back to the full-size page; ] and a hidden column;
// - the Style switches drive the preview;
// - Export from the summary card downloads an MP4 (export-lib.mjs, as export.mjs does).
//   node tests/e2e/studio-inspector.mjs [outDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { serve, launch, openViewer, finishExport, exportWindow, ffprobe, blockedReplayAsset, root, unfoldExport } from './export-lib.mjs';

const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-studio-inspector'));
fs.mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); };
const { server, base } = await serve(path.join(root, 'samples/sample-session.json'));
const url = `${base}/extension/viewer.html?demo=/session.json`;
const errors = [];
const watch = (p) => {
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::|favicon/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
};
const ready = (p) => p.waitForFunction(() => window.__abx?.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
const OPEN = '#insExport[data-open]';
const framed = (p) => p.evaluate(() => document.querySelector('#stage').classList.contains('st-framed'));
const tab = (p) => p.evaluate(() => document.querySelector('#inspector').dataset.tab);
const measure = (p, sel) => p.evaluate((sel) => { const e = document.querySelector(sel); return { scrollHeight: e.scrollHeight, clientHeight: e.clientHeight }; }, sel);
const fits = (m) => m.scrollHeight <= m.clientHeight + 1;

// ---------- 1. no scrolling at laptop sizes ----------
const b = await chromium.launch({ channel: 'chromium' });
for (const [w, h] of [[1366, 705], [1280, 800]]) {
  const p = await b.newPage({ viewport: { width: w, height: h } });
  watch(p);
  await p.goto(url); await ready(p); await p.waitForTimeout(500);
  await p.evaluate(() => document.activeElement?.blur());
  await p.keyboard.press('e');
  await p.waitForSelector(OPEN);
  for (const kind of ['video', 'sop']) for (const fmt of ['16x9', '9x16']) {
    await p.click('#insExport [data-kind="video"]');
    await p.click(`#insExport [data-fmt="${fmt}"]`);
    if (kind === 'sop') await p.click('#insExport [data-kind="sop"]');
    await p.waitForTimeout(250);
    const body = await measure(p, '#insExport .ipx-body'), pane = await measure(p, '#insExport');
    const go = await p.evaluate(() => { const r = document.querySelector('#insExport [data-go]').getBoundingClientRect(); return { bottom: Math.round(r.bottom), visible: r.height > 0 && r.bottom <= innerHeight }; });
    check(`${w}x${h} ${kind} ${fmt}: the Export tab does not scroll and its button shows`, fits(body) && fits(pane) && go.visible, { body, pane, go });
    await p.click('#insTabStyle');
    await p.waitForTimeout(150);
    const style = await measure(p, '#insStyle');
    check(`${w}x${h} ${kind} ${fmt}: the Style tab does not scroll`, fits(style), style);
    await p.screenshot({ path: path.join(out, `style-${kind}-${fmt}-${w}x${h}.png`) });
    await p.click('#insTabExport');
    await p.waitForTimeout(150);
    await p.screenshot({ path: path.join(out, `export-${kind}-${fmt}-${w}x${h}.png`) });
  }
  await p.click('#insExport [data-kind="video"]');
  await p.click('#insExport [data-fmt="16x9"]');
  await p.close();
}

// ---------- 2. opening, closing, the frame, Style, reachability and the length line (1366x705) ----------
const p = await b.newPage({ viewport: { width: 1366, height: 705 } });
watch(p);
await p.goto(url); await ready(p); await p.waitForTimeout(500);
const pageShare = () => p.evaluate(() => document.querySelector('.tile.is-main').getBoundingClientRect().height / innerHeight);
const watching = await pageShare();
check('watching: Steps tab, no export frame', await tab(p) === 'steps' && !(await framed(p)), { share: +watching.toFixed(3) });
check('the header Export button opens the Export tab, not a dialog', await p.evaluate(() => !document.querySelector('#export').hasAttribute('aria-haspopup')));
await p.click('#export');
await p.waitForSelector(OPEN);
await p.waitForTimeout(300);
check('header Export: the Export tab opens and the stage shows the export frame', await tab(p) === 'export' && await framed(p) && !(await p.evaluate(() => !!document.querySelector('dialog[open]'))));
await p.keyboard.press('Escape');
await p.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
await p.waitForTimeout(400);
const share = await pageShare();
check('Escape closes the Export tab; the frame goes and the page is back to its watching size', await tab(p) === 'steps' && !(await framed(p)) && Math.abs(share - watching) * 705 <= 1, { share: +share.toFixed(3), watching: +watching.toFixed(3) });
await p.keyboard.press('Control+k');
await p.keyboard.type('Export video or SOP');
await p.keyboard.press('Enter');
await p.waitForSelector(OPEN);
check("the command menu's Export opens the Export tab", await tab(p) === 'export');
await p.click('#insTabSteps');
await p.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
check('choosing the Steps tab closes Export', await tab(p) === 'steps' && !(await framed(p)));
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press(']');
await p.waitForTimeout(200);
const hiddenCol = await p.evaluate(() => document.body.classList.contains('panes-hidden'));
await p.keyboard.press('e');
await p.waitForSelector(OPEN);
const shownForExport = await p.evaluate(() => !document.body.classList.contains('panes-hidden') && document.querySelector('#inspector').getBoundingClientRect().width > 0);
await p.keyboard.press('Escape');
await p.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
check('] hides the column; E shows it with Export; Escape hides it again', hiddenCol && shownForExport && await p.evaluate(() => document.body.classList.contains('panes-hidden') && window.__abx.layout.panes === false));
await p.keyboard.press(']');
await p.waitForTimeout(200);
await p.keyboard.press('e');
await p.waitForSelector(OPEN);
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press(']');
await p.waitForTimeout(300);
check('] while Export is open hides the column and closes Export', await p.evaluate(() => document.body.classList.contains('panes-hidden') && !document.querySelector('#insExport[data-open]')) && !(await framed(p)));
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press(']');
await p.waitForTimeout(200);

// Style: the switches drive the preview
await p.click('#insTabStyle');
await p.waitForTimeout(300);
check('the Style tab shows the export frame', await tab(p) === 'style' && await framed(p));
await p.locator('#insStyle input[data-opt="camera"]').evaluate((i) => i.click());
await p.locator('#insStyle input[data-opt="trail"]').evaluate((i) => i.click());
await p.waitForTimeout(200);
check('Style: Camera zoom and Cursor trail off change the preview and the transport switches', await p.evaluate(() => window.__abx.stage.o.camera === false && window.__abx.stage.o.trail === false && !document.querySelector('#camera').checked && !document.querySelector('#trail').checked));
await p.locator('#insStyle input[data-opt="captions"]').evaluate((i) => i.click());
await p.waitForTimeout(300);
check('Style: Captions bar off takes the captions bar off the preview (saved)', await p.evaluate(() => !window.__abx.stage.cap && window.__abx.prefs.export.captions === false));
for (const k of ['captions', 'camera', 'trail']) await p.locator(`#insStyle input[data-opt="${k}"]`).evaluate((i) => i.click());
await p.waitForTimeout(300);
check('Style: switched back on, the preview has captions, camera and trail again', await p.evaluate(() => !!window.__abx.stage.cap && window.__abx.stage.o.camera === true && window.__abx.stage.o.trail === true));
await p.keyboard.press('Escape');
await p.waitForTimeout(200);
check('Escape on the Style tab goes back to Steps', await tab(p) === 'steps' && !(await framed(p)));

// every choice the dialog had
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press('e');
await p.waitForSelector(OPEN);
const visible = async (sel) => { const l = p.locator(sel); if (!(await l.count())) return false; await l.first().scrollIntoViewIfNeeded(); return l.first().isVisible(); };
const summary = await p.locator('#insExport .xd-tabs summary').innerText();
check('folded, the tabs list reads as one line ("Tabs to include 3 of 3")', /Tabs to include\s+3 of 3/.test(summary), summary);
await unfoldExport(p);
const video = ['[data-kind="video"]', '[data-kind="sop"]', '[data-fmt="16x9"]', '[data-fmt="9x16"]', '[data-length="walkthrough"]', '[data-length="full"]', '[data-length="sel"]', '[data-speed="1"]', '[data-speed="2"]', '[data-speed="4"]', '[data-fps="15"]', '[data-fps="30"]', '[data-layout="director"]', '[data-layout="grid"]',
  '[data-scene-tab="0"]', '[data-scene-tab="1"]', '[data-scene-tab="2"]', '[data-hide-tab="0"]', '[data-hide-tab="1"]', '[data-hide-tab="2"]', '[data-acted-tabs]', '[data-opt="separate"]', '#xdBlur', '#xdPrivate', '[data-go]', '[data-close]'];
const missing = [];
for (const s of video) if (!(await visible('#insExport ' + s))) missing.push(s);
const texts = await p.locator('#insExport').innerText();
for (const t of ['Names, emails and amounts are visible', 'Show text on private sites', 'Hidden tabs stay excluded from this recording’s videos until you unhide them.', 'Select active tabs', 'Export scenes as separate clips']) if (!texts.includes(t)) missing.push(t);
await p.click('#insExport [data-kind="sop"]');
for (const s of ['[data-range="all"]', '[data-range="sel"]', '[data-opt="shots"]', '[data-copy]', '[data-go]', '#xdBlur', '#xdPrivate']) if (!(await visible('#insExport ' + s))) missing.push('sop ' + s);
await p.click('#insTabStyle');
for (const s of ['captions', 'camera', 'trail', 'titleCard']) if (!(await visible(`#insStyle [data-opt="${s}"]`))) missing.push('style ' + s);
await p.click('#insTabExport');
await p.click('#insExport [data-kind="video"]');
check('every choice the dialog had is reachable (Export, SOP and Style tabs)', !missing.length, missing);

// the length line is core/export-length.js's, character for character
const expected = (choice) => p.evaluate(async (choice) => {
  const s = window.__abx;
  const { chooseLength, lengthEstimator, lengthLine, videoJob } = await import('/extension/core/export-length.js');
  const { cutFromPrefs } = await import('/extension/core/export-cut.js');
  const { actedTabIds, excludeVideoLanes, videoActivity } = await import('/extension/core/export-scenes.js');
  const { withoutScreens } = await import('/extension/core/screen-model.js');
  const m = excludeVideoLanes(s.model, s.removedLanes), pages = withoutScreens(m), activity = videoActivity(pages);
  const selected = new Set(actedTabIds(pages, [], activity));
  const x = s.prefs.export || {};
  const prefs = { kind: 'video', format: '16x9', range: 'all', speed: 1, fps: 15, captions: true, camera: true, trail: true, cut: 'walkthrough', skip: true, layout: 'director', shots: true, notes: true, includeFailed: false, ...x, cut: cutFromPrefs(x), separate: false, titleCard: false };
  const job = videoJob(m, chooseLength(prefs, choice), { sel: null, selected, activity }, { includeFailed: false, director: true });
  const len = lengthEstimator(m)(job);
  const line = lengthLine(len, choice);
  return { text: `${line.arrow} · ${line.detail}. Set a selection on the timeline with I and O, or Shift-drag.`, ms: len.videoMs };
}, choice);
const shown = async () => ({ text: (await p.textContent('#insExport .xd-length')).replace(/\s+/g, ' ').trim(), ms: Number(await p.getAttribute('#insExport .xd-length', 'data-video-length')), est: await p.textContent('#insExport .xd-est') });
const fmt = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
await p.click('#insExport [data-length="walkthrough"]');
const walk = await shown(), walkWant = await expected('walkthrough');
check("Walkthrough: the length line is core/export-length.js's, character for character", walk.text === walkWant.text && walk.ms === walkWant.ms, { shown: walk.text, want: walkWant.text });
check('the summary card reads "Export will be m:ss · MP4 · 1920 × 1080"', walk.est.replace(/\s+/g, ' ').trim() === `Export will be ${fmt(walk.ms)} · MP4 · 1920 × 1080`, walk.est);
await p.click('#insExport [data-length="full"]');
const full = await shown(), fullWant = await expected('full');
check("Full recording: the line's figure changes, and equals core/export-length.js", full.text === fullWant.text && full.ms === fullWant.ms && full.ms > walk.ms && full.est.includes(fmt(full.ms)), { shown: full.text, want: fullWant.text });
await p.click('#insTabStyle');
await p.locator('#insStyle input[data-opt="titleCard"]').evaluate((i) => i.click());
await p.click('#insTabExport');
const carded = await shown();
check("Style's Short title card per scene lengthens the Export tab's video", carded.ms > full.ms, { before: full.ms, after: carded.ms });
await p.click('#insTabStyle');
await p.locator('#insStyle input[data-opt="titleCard"]').evaluate((i) => i.click());
await p.click('#insTabExport');
await p.click('#insExport [data-fmt="9x16"]');
check("Vertical in the Export tab is the header's 9:16 too, and the summary says 1080 × 1920", await p.evaluate(() => document.querySelector('#aspect [data-f="9x16"]').getAttribute('aria-pressed') === 'true' && window.__abx.prefs.export.format === '9x16') && /1080 × 1920/.test(await p.textContent('#insExport .xd-est')));
await p.click('#aspect [data-f="16x9"]');
await p.waitForTimeout(200);
check('16:9 in the header is Landscape in the Export tab', await p.evaluate(() => document.querySelector('#insExport [data-fmt="16x9"]').getAttribute('aria-checked') === 'true'));
// ---------- review: the open Export tab follows the timeline, the transport and / ----------
await p.click('#insExport [data-length="walkthrough"]');
const selBtn = () => p.evaluate(() => { const b = document.querySelector('#insExport [data-length="sel"]'); return { disabled: b.disabled, pressed: b.getAttribute('aria-pressed') }; });
const before = await selBtn();
await p.evaluate(() => { const m = window.__abx.model; window.__abx.tl.setSelection({ from: m.start + 5000, to: m.start + 15000 }); });
await p.waitForTimeout(200);
const enabled = await selBtn();
check('a selection made while Export is open enables Selection in the open tab', before.disabled && !enabled.disabled && enabled.pressed === 'false', { before, enabled });
await p.click('#exportSel');
await p.waitForTimeout(200);
const picked = await selBtn();
const lenText = (await p.textContent('#insExport .xd-length')).replace(/\s+/g, ' ');
check('"Export range" on the timeline picks the selection in the open Export tab (0:10)', picked.pressed === 'true' && /0:10/.test(lenText), { picked, lenText });
await p.evaluate(() => window.__abx.tl.setSelection(null));
await p.waitForTimeout(200);
check('clearing the selection goes back to a whole-recording length', (await selBtn()).disabled && await p.evaluate(() => document.querySelector('#insExport [data-length][aria-pressed="true"]')?.dataset.length !== 'sel'));
await p.locator('#camera').evaluate((i) => i.click());
await p.waitForTimeout(150);
const styleCam = await p.evaluate(() => document.querySelector('#insStyle input[data-opt="camera"]').checked);
check('the transport\'s Camera switch updates the Style tab while Export is open', styleCam === false && await p.evaluate(() => window.__abx.prefs.export.camera === false));
await p.locator('#camera').evaluate((i) => i.click());
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press('/');
await p.waitForTimeout(200);
check('/ goes to the Steps tab and focuses its search', await tab(p) === 'steps' && await p.evaluate(() => document.activeElement?.id === 'stepSearch'));
// The column hidden with ], E opens it for Export, then / : the column stays, its search has focus, and
// the column is remembered as open (a reload keeps it)
await p.keyboard.press('Escape');
await p.evaluate(() => document.activeElement?.blur());
if (!(await p.evaluate(() => document.body.classList.contains('panes-hidden')))) await p.keyboard.press(']');
await p.waitForTimeout(150);
await p.keyboard.press('e');
await p.waitForSelector(OPEN);
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press('/');
await p.waitForTimeout(200);
const afterSearch = await p.evaluate(() => ({ hidden: document.body.classList.contains('panes-hidden'), focus: document.activeElement?.id, saved: window.__abx.layout.panes }));
await p.reload(); await ready(p); await p.waitForTimeout(300);
const afterReload = await p.evaluate(() => document.body.classList.contains('panes-hidden'));
check('/ after E on a hidden column: the column stays, the search has focus, and it is remembered as open', !afterSearch.hidden && afterSearch.focus === 'stepSearch' && afterSearch.saved === true && !afterReload, { afterSearch, afterReload });
await p.evaluate(() => window.__abx.layout.frame && 0);
await p.close();
await b.close();

// ---------- 3. the job and a real export (export-lib.mjs, as export.mjs) ----------
const { ctx } = await launch();
const v = await openViewer(ctx, base, errors);
const jobOf = async () => {
  await v.evaluate(() => { window.__abxLastExport = null; });
  v.__abxPopup = ctx.waitForEvent('page', { predicate: (w) => /export.html/.test(w.url()), timeout: 20000 }).catch(() => null);
  await v.click('#insExport [data-go]');
  await v.waitForFunction(() => window.__abx.exportHost?.job, null, { timeout: 20000 });
  const job = await v.evaluate(() => window.__abx.exportHost.job);
  const closed = await v.evaluate(() => !document.querySelector('#insExport[data-open]') && document.querySelector('#inspector').dataset.tab === 'steps');
  const w = await exportWindow(v);
  if (w && !w.isClosed()) await w.close();
  await v.waitForFunction(() => !window.__abx.exporting, null, { timeout: 30000 });
  await v.waitForTimeout(500);
  return { job, closed };
};
await v.click('#export'); await unfoldExport(v);
await v.click('#insExport [data-fmt="9x16"]');
await v.click('#insExport [data-length="full"]');
await v.click('#insExport [data-speed="2"]');
await v.click('#insExport [data-fps="30"]');
await v.click('#insExport [data-hide-tab="2"]');
await v.click('#insTabStyle');
await v.locator('#insStyle input[data-opt="captions"]').evaluate((i) => i.click());
await v.click('#insTabExport');
const tabIds = await v.evaluate(() => window.__abx.model.tabs.map((t) => t.tabId));
const a = await jobOf();
check('the choices are the job: Vertical, Full recording, 2x, 30 fps, captions off, the hidden tab left out; Export closes', a.closed && a.job.kind === 'video' && a.job.format === '9x16' && a.job.cut === 'full' && a.job.speed === 2 && a.job.fps === 30 && a.job.captions === false && !a.job.tabIds.includes(tabIds[2]) && a.job.tabIds.length === 2, { closed: a.closed, format: a.job.format, cut: a.job.cut, speed: a.job.speed, fps: a.job.fps, captions: a.job.captions, tabIds: a.job.tabIds });
await v.click('#export'); await unfoldExport(v);
await v.click('#insExport [data-hide-tab="2"]');
await v.click('#insExport [data-fmt="16x9"]');
await v.click('#insExport [data-layout="grid"]');
await v.click('#insExport #xdBlur');
const g = await jobOf();
check('Grid, Landscape, the tab unhidden and blur for this export are the job', g.job.layout === 'grid' && g.job.format === '16x9' && g.job.tabIds.length === 3 && g.job.unblurred === false, { layout: g.job.layout, format: g.job.format, tabIds: g.job.tabIds, unblurred: g.job.unblurred });
await v.click('#export');
await v.click('#insExport [data-kind="sop"]');
await v.locator('#insExport [data-opt="shots"]').uncheck();
const s = await jobOf();
check('SOP without screenshots is the job', s.job.kind === 'sop' && s.job.shots === false, { kind: s.job.kind, shots: s.job.shots });
await v.click('#insTabStyle');
await v.locator('#insStyle input[data-opt="captions"]').evaluate((i) => i.click());
await v.keyboard.press('Escape');
// the transport's Camera and Trail turned off while the Export tab is open: the job has them off, as the preview
await v.click('#export'); await v.waitForSelector(OPEN);
await v.click('#insExport [data-kind="video"]');
await v.locator('#camera').evaluate((i) => i.click());
await v.locator('#trail').evaluate((i) => i.click());
const t = await jobOf();
check('Camera and Trail turned off in the transport while Export is open are off in the job', t.job.camera === false && t.job.trail === false, { camera: t.job.camera, trail: t.job.trail });
await v.locator('#camera').evaluate((i) => i.click());
await v.locator('#trail').evaluate((i) => i.click());

// Export from the summary card: Walkthrough, Landscape, 15 fps
await v.click('#export'); await v.waitForSelector(OPEN);
await v.click('#insExport [data-kind="video"]');
await v.click('#insExport [data-fmt="16x9"]');
await v.click('#insExport [data-length="walkthrough"]');
await v.click('#insExport [data-speed="1"]');
await v.click('#insExport [data-fps="15"]');
await v.click('#insExport [data-layout="director"]');
const est = (await v.textContent('#insExport .xd-est')).replace(/\s+/g, ' ').trim();
v.__abxDownload = null;
v.once('download', (d) => { v.__abxDownload = d; });
const t0 = Date.now();
v.__abxPopup = ctx.waitForEvent('page', { predicate: (w) => /export.html/.test(w.url()), timeout: 20000 }).catch(() => null);
await v.click('#insExport .ipx-sum [data-go]');
const res = await finishExport(v, out, t0, { timeoutMs: 600000 });
const probe = res.file ? ffprobe(res.file) : {};
const wantS = Number(est.match(/Export will be (\d+):(\d\d)/)?.slice(1).reduce((m, x, i) => m + Number(x) * (i ? 1 : 60), 0));
check('Export video in the summary card downloads an MP4 at 1920 x 1080 of the length it said', res.info?.status === 'done' && /.mp4$/.test(res.file || '') && probe.codec === 'h264' && probe.width === 1920 && probe.height === 1080 && Math.abs(probe.duration - wantS) <= 1.5, { est, file: res.file && path.basename(res.file), probe, ms: res.ms });
await ctx.close();
server.close();

const task = makeAgentTask({ seconds: 8, plan: { 1: { start: 0, clicks: [1, 5], every: 3 }, 2: { start: 0, clicks: [3], every: 3 } } });
for (const chunk of task.chunks) {
  const body = chunk.events.find(e => e.type === 2).data.node.childNodes[0].childNodes.find(n => n.tagName === 'body');
  body.attributes.style += `;background:${chunk.tabId === 1 ? '#fa00dc' : '#00c853'}`;
}
task.steps.push({ tabId: 1, ts: task.session.startedAt + 6000, kind: 'loaderror', status: 404, label: 'Page failed to load (404)' });
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const real = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
  acceptDownloads: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
// Covers Studio's own renderers (Save as, no WebCodecs); background exports are tests/e2e/background-export.mjs.
await real.addInitScript(() => { window.__abxExportInStudio = true; });
try {
  const worker = real.serviceWorkers()[0] || await real.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const page = await real.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, task);
  await page.goto(origin + 'viewer.html?session=' + encodeURIComponent(id) + '&t=7000');
  await page.waitForSelector('#removeLane');
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.asks = [];
    chrome.runtime.sendMessage = (...args) => {
      const answer = send(...args);
      if (args[0]?.op !== 'walkthrough') return answer;
      window.asks.push(args[0].hidden);
      return window.hold ? window.hold.then(() => answer) : answer;
    };
  });
  for (const cut of ['control', 'walkthrough', 'full', 'pending']) {
    if (cut === 'walkthrough') {
      await page.click('#removeLane');
      await page.keyboard.press('Control+z');
    }
    if (cut === 'pending') {
      await page.keyboard.press('Control+z');
      await page.evaluate(() => { window.hold = new Promise(resolve => { window.release = resolve; }); });
    }
    await page.click('#export');
    await page.click(`[data-length="${cut === 'full' ? 'full' : 'walkthrough'}"]`);
    if (cut === 'full') {
      await page.keyboard.press('Control+z');
      check('restoring while Export is open brings back both tabs', await page.locator('.xd-tab-name').count() === 2);
    }
    if (cut !== 'pending') await page.waitForSelector('[data-length="walkthrough"][data-ms]');
    if (cut === 'walkthrough' || cut === 'full') {
      const before = await page.evaluate(() => window.asks.length);
      await page.keyboard.press('Control+Shift+z');
      const rows = await page.locator('.xd-tab-name').allTextContents();
      const asks = await page.evaluate(() => window.asks);
      check(`${cut}: redoing removal updates the open pane and requests a new walkthrough`, rows.length === 1 && rows[0].includes('task-2') && asks.length === before + 1 && !asks.at(-2).includes(1) && asks.at(-1).includes(1), { rows, asks });
    }
    const downloading = page.waitForEvent('download', { timeout: 120000 }).catch(() => null);
    await page.click('#insExport [data-go]');
    if (cut === 'pending') {
      await page.keyboard.press('Control+Shift+z');
      await page.evaluate(() => window.release());
    }
    await page.waitForFunction(() => window.__abx.exportHost?.job);
    const job = await page.evaluate(() => window.__abx.exportHost.job);
    check(`${cut}: export uses the expected cut and tabs`, job.cut === (cut === 'full' ? 'full' : 'walkthrough') && !!job.story === (cut === 'control' || cut === 'walkthrough') &&
      job.tabIds.includes(2) && job.tabIds.includes(1) === (cut === 'control'), { tabIds: job.tabIds, story: !!job.story });
    const movie = path.join(out, `lane-${cut}.mp4`);
    const result = await (await page.waitForFunction(() => window.__abxLastExport, null, { timeout: 120000 })).jsonValue();
    check(`${cut}: export finishes`, result.status === 'done', result.reason);
    if (result.status !== 'done') continue;
    await (await downloading).saveAs(movie);
    const frames = ffprobe(movie).nb_frames;
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', movie, '-vf', 'scale=64:36:flags=neighbor,format=rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
    let pink = 0, green = 0;
    for (let j = 0; j < rgb.length; j += 3) {
      if (rgb[j] > 220 && rgb[j + 1] < 30 && rgb[j + 2] > 190) pink++;
      if (rgb[j] < 30 && rgb[j + 1] > 170 && rgb[j + 2] > 50 && rgb[j + 2] < 120) green++;
    }
    check(`${cut}: every frame decoded, only the control shows the removed page`, rgb.length === frames * 64 * 36 * 3 &&
      green > 1000 && (cut === 'control' ? pink > 1000 : pink === 0), { frames, pink, green });
  }
} finally { await real.close(); }
check('no page errors', errors.length === 0, errors);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
