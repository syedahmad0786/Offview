// End-to-end: a tab and a screen lane recorded together, replayed in sync in the viewer, blurred by hand, and
// exported to one video that shows both.
// Phase 1 records tests/fixtures/screen-clock.html (the time as black/white squares, framed by a red and a blue
// square) in a tab and the whole screen (Chromium's test flags answer the sharing dialog). Phase 2 opens the
// recording in the viewer: at several times the clock read out of the screen video and the clock text in the
// replayed tab both match the timeline's clock; Director leads with the screen lane after a marker; a blur box drawn
// in blur-pick mode (X) is saved on the session and hides the pixels under it. Phase 3 restarts the browser on the
// same profile with tab capture accepted, exports a Grid video of a range, and checks the file with ffprobe and the
// pixels of a decoded frame: the replayed tab (red and blue squares) and the screen video (the blue square; the red
// one is under the blur box) are both in it.
// Run: node tests/e2e/screen-replay.mjs   (ABX_SHOTS=dir saves screenshots and the checked frame)
import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ffprobe, memSampler, frontAfterInstall } from './export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')); };
const outDir = process.env.ABX_SHOTS || '';
if (outDir) fs.mkdirSync(outDir, { recursive: true });

const SW = 1920, SH = 1080;
let xvfb = null, display = process.env.DISPLAY || '';
const haveXvfb = (() => { try { execFileSync('which', ['Xvfb']); return true; } catch (e) { return false; } })();
if (haveXvfb && !process.env.ABX_USE_DISPLAY) {
  const n = 40 + Math.floor(Math.random() * 40);
  xvfb = spawn('Xvfb', [':' + n, '-screen', '0', `${SW}x${SH}x24`, '-nolisten', 'tcp'], { stdio: 'ignore' });
  display = ':' + n;
  await sleep(800);
}
if (!display) { console.log('SKIP screen replay e2e: no X display and no Xvfb'); process.exit(0); }

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  fs.createReadStream(path.join(root, 'tests/fixtures/screen-clock.html')).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://localhost:' + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-screen-replay-'));
const outFiles = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-screen-replay-out-'));
const launch = (extra) => chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: false, viewport: null, acceptDownloads: true, env: Object.assign({}, process.env, { DISPLAY: display }),
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-position=0,0', '--window-size=1500,1000', '--no-first-run', '--disable-features=Translate', ...extra],
});
const errors = [];
const watch = (p, tag) => {
  p.on('pageerror', (e) => errors.push(tag + ': ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|favicon/.test(m.text())) errors.push(tag + ' console: ' + m.text()); });
};

// The page's 18-bit clock read out of an RGBA pixel source px(x, y); null when the framing squares are not there.
const READ = `(px, b) => {
  const c = (i) => px(Math.round(b.x + i * b.cell + b.cell / 2), Math.round(b.y + b.cell / 2));
  const r0 = c(0), b19 = c(19);
  if (!(r0[0] > 150 && r0[1] < 100 && r0[2] < 100) || !(b19[2] > 150 && b19[0] < 100 && b19[1] < 100)) return null;
  let v = 0;
  for (let i = 0; i < 18; i++) { const p = c(i + 1); v = v * 2 + ((p[0] + p[1] + p[2]) / 3 < 128 ? 1 : 0); }
  return v;
}`;

let ctx = null, sessionId = null, bits = null;
try {
  // ---------- phase 1: record a tab and the whole screen ----------
  ctx = await launch(['--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen']);
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];
  const E = (p) => 'chrome-extension://' + extId + '/' + p;
  const page = ctx.pages()[0] || await ctx.newPage();
  watch(page, 'page');
  await page.goto(BASE + '/clock');
  const ctl = await ctx.newPage();
  await ctl.goto(E('library.html'));
  const cmd = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 380, height: 600 });
  watch(pop, 'popup');
  await pop.goto(E('popup.html'));
  await pop.waitForSelector('body.is-ready');
  await pop.click('#screen-opt');
  const capP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('capture.html'), timeout: 15000 });
  await pop.click('#toggle');
  const cap = await capP;
  watch(cap, 'capture');
  sessionId = (await cmd({ cmd: 'stats' })).state.sessionId;
  await cap.click('#add-screen');
  await cap.waitForFunction(() => window.__abxCapture && [...window.__abxCapture.sources.values()].some((s) => s.state === 'live'), null, { timeout: 20000 });
  await pop.close();
  await ctl.bringToFront(); await page.bringToFront();
  await sleep(600);
  bits = await page.evaluate(() => window.bitsOnScreen());
  await page.click('#b');
  await sleep(2500);
  const mk = await cmd({ cmd: 'screen.mark', label: 'look here' });
  await sleep(2500);
  await page.click('#b');
  await sleep(3000);
  const capClosed = cap.waitForEvent('close', { timeout: 20000 }).then(() => true, () => false);
  await cmd({ cmd: 'stop' });
  check('recorded a tab and a screen lane together (marker on the lane)', (await capClosed) && mk && mk.ok && mk.laneId < 0, JSON.stringify(mk));
  await sleep(1500);

  // ---------- phase 2: replay in the viewer ----------
  const v = await ctx.newPage();
  watch(v, 'viewer');
  await v.setViewportSize({ width: 1480, height: 900 });
  await v.goto(E('viewer.html?session=' + encodeURIComponent(sessionId)));
  await v.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  const info = await v.evaluate(() => { const m = window.__abx.model; return { tabs: m.tabs.map((t) => ({ id: t.tabId, kind: t.kind || 'page', start: t.start, end: t.end, name: t.name })), marker: (m.steps.find((s) => s.kind === 'marker') || {}).ts, start: m.start }; });
  const scr = info.tabs.find((t) => t.kind === 'screen'), tab = info.tabs.find((t) => t.kind === 'page' && /clock/i.test(t.name + ''));
  const pageTab = tab || info.tabs.find((t) => t.kind === 'page');
  check('the viewer model has the page tab and the screen lane', scr && pageTab, JSON.stringify(info.tabs));
  // the offline-replay policy (stage/replay-policy.js on v1-r4-offline) on the viewer page itself: lane playback
  // must load nothing from anywhere (IndexedDB, WebCodecs and a canvas only)
  await v.evaluate((policy) => {
    window.__abxViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__abxViolations.push(e.violatedDirective + ' ' + e.blockedURI));
    const m = document.createElement('meta'); m.httpEquiv = 'Content-Security-Policy'; m.content = policy; document.head.prepend(m);
  }, "default-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline' data: blob:; object-src 'none'; frame-src about:; base-uri 'none'; form-action 'none'");
  await v.click('#mGrid');
  await sleep(300);
  // seek, wait for the screen picture and the replayed page, read both clocks
  const readBoth = (T) => v.evaluate(async ({ T, b, sid, pid, READ }) => {
    const read = eval(READ); // eslint-disable-line no-eval
    const s = window.__abx;
    s.T = T; s.stage.seek(T);
    const tiles = s.stage.tiles;
    const t0 = performance.now();
    for (;;) {
      const st = tiles.get(sid);
      if (st && st.r && st.r.settled && st.r.settled() && st.r.drawnFor === T) break;
      if (performance.now() - t0 > 5000) return { T, timeout: true, tier: st && st.tier };
      await new Promise((r) => requestAnimationFrame(r));
    }
    await new Promise((r) => setTimeout(r, 300));
    const st = tiles.get(sid), pt = tiles.get(pid);
    const vScreen = read((x, y) => st.r.readPixel(x, y), b);
    let text = null;
    try { text = pt.r.iframe.contentDocument.getElementById('clock').textContent; } catch (e) { /* */ }
    return { T, vScreen, vTab: text == null ? null : Number(text), want: Math.floor(T / 100) % (1 << 18), screenVisible: st.visible, pageVisible: pt.visible };
  }, { T, b: bits, sid: scr.id, pid: pageTab.id, READ });
  const span = Math.min(scr.end, pageTab.end) - Math.max(scr.start, pageTab.start);
  const reads = [];
  for (const f of [0.2, 0.5, 0.8, 0.35]) reads.push(await readBoth(Math.round(Math.max(scr.start, pageTab.start) + span * f)));
  console.log(JSON.stringify(reads));
  check('Grid shows the page tab and the screen lane at once', reads.every((r) => r.screenVisible && r.pageVisible));
  const viol = await v.evaluate(() => window.__abxViolations);
  check('screen lane playback under the offline-replay content security policy: no violation', viol.length === 0, viol.slice(0, 3).join(' | '));
  const dS = reads.map((r) => (r.vScreen == null ? null : Math.abs(r.vScreen - r.want) * 100));
  const dT = reads.map((r) => (r.vTab == null ? null : Math.abs(r.vTab - r.want) * 100));
  check('screen video in the viewer matches the timeline clock within 300 ms at every seek', dS.every((d) => d != null && d <= 300), dS.join(', ') + ' ms');
  check('the replayed tab matches the same clock within 300 ms (tab and screen in sync)', dT.every((d) => d != null && d <= 300), dT.join(', ') + ' ms');
  // play for 2 s and pause: the screen lane kept up
  const played = await v.evaluate(async ({ sid, b, READ }) => {
    const read = eval(READ); // eslint-disable-line no-eval
    const s = window.__abx;
    document.getElementById('play').click();
    await new Promise((r) => setTimeout(r, 2000));
    document.getElementById('play').click();
    const T = s.T;
    const st = s.stage.tiles.get(sid);
    const t0 = performance.now();
    while (!(st.r.settled() && Math.abs(st.r.drawnFor - T) < 1) && performance.now() - t0 < 3000) await new Promise((r) => requestAnimationFrame(r));
    const vScreen = read((x, y) => st.r.readPixel(x, y), b);
    return { T, vScreen, want: Math.floor(T / 100) % (1 << 18), playing: s.playing };
  }, { sid: scr.id, b: bits, READ });
  check('after 2 s of playback the screen lane shows the clock time (within 300 ms)', played.vScreen != null && Math.abs(played.vScreen - played.want) * 100 <= 300 && !played.playing, JSON.stringify(played));

  // memory: the extension process (viewer, its replayers and decoders, the service worker) while Grid plays both
  const mem = memSampler(profile);
  await v.evaluate(() => { const s = window.__abx; s.T = s.model.playStart; s.stage.seek(s.T); document.getElementById('play').click(); });
  for (let i = 0; i < 12; i++) { mem.take(); await sleep(500); }
  await v.evaluate(() => { if (window.__abx.playing) document.getElementById('play').click(); });
  const ext = mem.samples.map((x) => Math.round((x.by['renderer-ext'] || {}).max || 0));
  const extMed = ext.slice().sort((a, b) => a - b)[ext.length >> 1], extPeak = Math.max(...ext);
  console.log('memory while playing Grid (extension process PSS MB):', JSON.stringify({ ext, total: mem.summary() }));
  check('extension process while playing a tab and a 1080p screen lane: median within the 600 MB playing budget, peak under 1 GB', extMed <= 600 && extPeak <= 1000, `median ${extMed} MB, peak ${extPeak} MB`);

  // Director: after the marker the screen lane leads
  await v.click('#mDirector');
  const cut = await v.evaluate(async ({ T }) => {
    const s = window.__abx;
    s.T = T; s.stage.seek(T);
    await new Promise((r) => setTimeout(r, 600));
    return s.stage.mainId;
  }, { T: info.marker + 1500 });
  check('Director leads with the screen lane after a marker', cut === scr.id, `main ${cut}, screen ${scr.id}`);
  await v.waitForFunction((sid) => { const t = window.__abx.stage.tiles.get(sid); return t && t.r && t.r.settled(); }, scr.id, { timeout: 5000 }).catch(() => {});
  const head = await v.textContent('.st-head');
  check('the stage header says the screen video is not blurred automatically', /not auto-blurred/.test(head), head);
  if (outDir) await v.screenshot({ path: path.join(outDir, 'viewer-director-screen-lane.png') });

  // sharp 1-pixel colour jumps along the row through the squares, inside (cells 0-9) and outside (cells 11-19) the box
  const edges = () => v.evaluate(({ sid, b }) => {
    const st = window.__abx.stage.tiles.get(sid), y = Math.round(b.y + b.cell / 2);
    const row = (x0, x1) => { let n = 0, prev = null; for (let xx = Math.round(x0); xx < x1; xx++) { const p = st.r.readPixel(xx, y); const l = p[0] + p[1] + p[2]; if (prev != null && Math.abs(l - prev) > 300) n++; prev = l; } return n; };
    return { inside: row(b.x - 4, b.x + 10 * b.cell - 4), outside: row(b.x + 11 * b.cell, b.x + 20 * b.cell - 2) };
  }, { sid: scr.id, b: bits });
  const before = await edges();
  // blur box: X, drag over the left half of the squares (the red one included) on the screen lane
  await v.evaluate(() => document.activeElement && document.activeElement.blur()); // shortcuts are ignored on a focused control
  await v.keyboard.press('x');
  await v.waitForSelector('.tile.is-screen .blur-editor:not([hidden])', { timeout: 5000 });
  const r = await v.evaluate(({ sid, b }) => {
    const c = window.__abx.stage.tiles.get(sid).r.canvas, rc = c.getBoundingClientRect();
    const k = rc.width / c.width;
    return { x0: rc.left + (b.x - 6) * k, y0: rc.top + (b.y - 6) * k, x1: rc.left + (b.x + 10 * b.cell) * k, y1: rc.top + (b.y + b.cell + 6) * k };
  }, { sid: scr.id, b: bits });
  await v.mouse.move(r.x0, r.y0); await v.mouse.down();
  await v.mouse.move((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, { steps: 4 });
  await v.mouse.move(r.x1, r.y1, { steps: 4 }); await v.mouse.up();
  await sleep(500);
  const blurred = await v.evaluate(async ({ sessionId }) => {
    const s = window.__abx;
    const rec = await new Promise((res) => { const q = indexedDB.open('afr'); q.onsuccess = () => { const g = q.result.transaction('sessions').objectStore('sessions').get(sessionId); g.onsuccess = () => res(g.result); }; });
    return { boxes: s.model.session.screenBlur || [], stored: (rec && rec.screenBlur) || [] };
  }, { sessionId });
  check('a blur box drawn on the screen lane is saved on the session', blurred.boxes.length === 1 && blurred.stored.length === 1 && blurred.stored[0].laneId === scr.id, JSON.stringify(blurred.stored));
  const after = await edges();
  // the box is drawn through 18 cells and smoothed: no sharp edge (a text stroke) is left under it
  check('the pixels under the box are hidden (no sharp edges left), the rest of the screen is not', before.inside >= 1 && after.inside === 0 && after.outside === before.outside && after.outside >= 1, `sharp edges under the box ${before.inside} -> ${after.inside}, outside ${before.outside} -> ${after.outside}`);
  if (outDir) await v.screenshot({ path: path.join(outDir, 'viewer-blur-box.png') });
  await v.keyboard.press('Escape');
  await ctx.close();
  ctx = null;

  // ---------- phase 3: export a Grid video with both ----------
  ctx = await launch(['--auto-accept-this-tab-capture']);
  const sw2 = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const E2 = (p) => 'chrome-extension://' + sw2.url().split('/')[2] + '/' + p;
  const x = ctx.pages()[0] || await ctx.newPage();
  watch(x, 'viewer2');
  await x.goto(E2('viewer.html?session=' + encodeURIComponent(sessionId)));
  await x.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  await frontAfterInstall(x);
  const from = Math.max(scr.start, pageTab.start) + 1000, to = from + 3000;
  await x.evaluate(({ from, to }) => window.__abx.tl.setSelection({ from, to }), { from, to });
  await x.click('#export');
  await x.waitForSelector('#insExport[data-open]'); await x.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
  await x.click('[data-kind="video"]');
  await x.click('[data-fmt="16x9"]');
  await x.click('[data-layout="grid"]');
  await x.click('[data-length="sel"]');
  const dlgText = await x.textContent('#insExport');
  const screenBox = x.locator('#xdScreen');
  check('the export dialog leaves screen video out unless ticked, and says it is not blurred automatically', await screenBox.count() === 1 && !(await screenBox.isChecked()) && /left out\. Screen video is not blurred automatically/.test(dlgText) && /1 box/.test(dlgText), (dlgText.match(/The screen video[^)]*\)/) || [''])[0]);
  await screenBox.check();
  for (const k of ['captions', 'camera', 'skip']) {
    const el = await x.$(`[data-opt="${k}"]`);
    if (el && await el.isChecked()) await el.evaluate((i) => { i.checked = false; i.dispatchEvent(new Event('change')); });
  }
  await x.evaluate(() => { window.__abxExportInStudio = true; window.__abxLastExport = null; });
  const dlP = x.waitForEvent('download', { timeout: 180000 });
  const winP = ctx.waitForEvent('page', { predicate: (w) => /export\.html/.test(w.url()), timeout: 20000 });
  await x.click('[data-go]');
  const win = await winP;
  watch(win, 'export');
  const dl = await dlP;
  const file = path.join(outFiles, dl.suggestedFilename());
  await dl.saveAs(file);
  await x.waitForFunction(() => window.__abxLastExport && window.__abxLastExport.status, null, { timeout: 30000 }).catch(() => {});
  const xr = await x.evaluate(() => window.__abxLastExport && (({ md, ...o }) => o)(window.__abxLastExport));
  const pr = ffprobe(file);
  check('the export finished and the file plays (ffprobe)', xr && xr.status === 'done' && pr.nb_frames > 30 && Math.abs(pr.duration - 3) < 0.4, `${xr && xr.status} ${xr && xr.diag ? JSON.stringify({ notReady: xr.diag.notReady, late: xr.diag.late }) : ''} · ${pr.codec} ${pr.width}x${pr.height} ${pr.nb_frames} frames ${pr.duration}s`);
  // a frame from the middle: the left/right halves of the 2-up grid
  const png = path.join(outFiles, 'mid.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '1.5', '-i', file, '-frames:v', '1', png]);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', png, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 });
  const W = pr.width, H = pr.height;
  const count = (x0, x1, f) => { let n = 0; for (let y = 0; y < H; y += 1) for (let xx = x0; xx < x1; xx += 1) { const i = (y * W + xx) * 3; if (f([raw[i], raw[i + 1], raw[i + 2]])) n++; } return n; };
  const halves = await x.evaluate(({ sid }) => {
    const s = window.__abx; const order = s.model.tabs.filter((t) => !t.idle).map((t) => t.tabId);
    return { screenLeft: order.indexOf(sid) === 0 };
  }, { sid: scr.id });
  const L = [0, W / 2], R = [W / 2, W];
  const [sx, px] = halves.screenLeft ? [L, R] : [R, L];
  const red = (p) => p[0] > 180 && p[1] < 70 && p[2] < 70, blue = (p) => p[2] > 180 && p[0] < 70 && p[1] < 70;
  const got = { pageRed: count(px[0], px[1], red), pageBlue: count(px[0], px[1], blue), screenBlue: count(sx[0], sx[1], blue), screenDark: count(sx[0], sx[1], (p) => p[0] + p[1] + p[2] < 60) };
  check('the exported frame has the replayed tab (red and blue squares)', got.pageRed >= 20 && got.pageBlue >= 20, JSON.stringify(got));
  check('the exported frame has the screen video (its blue square)', got.screenBlue >= 4, JSON.stringify(got));
  if (outDir) fs.copyFileSync(png, path.join(outDir, 'export-grid-frame.png'));
} catch (e) {
  check('screen replay e2e ran', false, String(e && e.stack || e));
} finally {
  check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  if (ctx) await ctx.close().catch(() => {});
  server.close();
  if (xvfb) xvfb.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log('\n' + (results.length - failed) + '/' + results.length + ' checks passed');
process.exit(failed ? 1 : 0);
