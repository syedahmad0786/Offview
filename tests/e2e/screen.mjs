// End-to-end: screen and app lanes in real Chromium with the unpacked extension.
// The browser's sharing dialog is answered by Chromium's test flags (--use-fake-ui-for-media-stream and
// --auto-select-desktop-capture-source), so no person is needed. Real desktop capture needs an X display: the test
// starts its own Xvfb (1600x900) when it can, else it uses $DISPLAY.
// It records a tab (tests/fixtures/screen-clock.html, which shows the time as black/white squares) and the whole
// screen together, adds a marker, stops, then checks the stored lane, reads the time back out of the screen video
// at several points with screen/player.js and compares it with the session clock.
// Run: node tests/e2e/screen.mjs
import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')); };
const outDir = process.env.ABX_SHOTS || '';

// ---------- display ----------
let xvfb = null, display = process.env.DISPLAY || '';
const haveXvfb = (() => { try { execFileSync('which', ['Xvfb']); return true; } catch (e) { return false; } })();
if (haveXvfb && !process.env.ABX_USE_DISPLAY) {
  const n = 40 + Math.floor(Math.random() * 40);
  xvfb = spawn('Xvfb', [':' + n, '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  display = ':' + n;
  await sleep(800);
}
if (!display) { console.log('SKIP screen e2e: no X display and no Xvfb'); process.exit(0); }

// ---------- local page ----------
const server = http.createServer((req, res) => {
  const f = path.join(root, 'tests/fixtures/screen-clock.html');
  res.writeHead(200, { 'content-type': 'text/html' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://localhost:' + server.address().port;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-screen-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: false, viewport: null, env: Object.assign({}, process.env, { DISPLAY: display }),
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen',
    '--window-position=0,0', '--window-size=1100,860', '--no-first-run', '--disable-features=Translate'],
});
const errors = [];
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = sw.url().split('/')[2];
const E = (p) => 'chrome-extension://' + extId + '/' + p;

try {
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('pageerror', (e) => errors.push('page: ' + e.message));
  await page.goto(BASE + '/clock');
  await page.bringToFront();
  // an extension page to send commands from (the service worker accepts commands from extension pages only)
  const ctl = await ctx.newPage();
  await ctl.goto(E('library.html'));
  const cmd = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  await page.bringToFront();

  // ---------- control panel: "Also record a screen or app", then Record ----------
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 380, height: 600 });
  pop.on('pageerror', (e) => errors.push('popup: ' + e.message));
  await pop.goto(E('popup.html'));
  await pop.waitForSelector('body.is-ready');
  await pop.waitForSelector('#screen-opt');
  const opt = await pop.evaluate(() => { const b = document.getElementById('screen-opt'); return { text: b.textContent, label: b.getAttribute('aria-label'), tip: b.dataset.tip }; });
  check('the panel offers "Also record a screen or app" with its cost', /Screen or app/.test(opt.text) && /Also record a screen or app/.test(opt.label) && /MB a minute/.test(opt.tip) && /not blurred automatically/.test(opt.tip), opt.tip);
  await pop.click('#screen-opt');
  await pop.waitForFunction(() => document.getElementById('screen-opt').getAttribute('aria-checked') === 'true');
  check('once on, the chip shows the cost per minute', /MB\/min/.test(await pop.textContent('#screen-opt')), await pop.textContent('#screen-opt'));
  const saved = await pop.evaluate(() => chrome.storage.local.get('abxSettings').then((g) => g.abxSettings.recordScreen));
  check('the choice is saved', saved === true);
  if (outDir) { fs.mkdirSync(outDir, { recursive: true }); await pop.screenshot({ path: path.join(outDir, 'popup-idle-screen-option.png') }); }
  const capP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('capture.html'), timeout: 15000 });
  await pop.click('#toggle');
  const cap = await capP;
  const st = await cmd({ cmd: 'stats' }).then((x) => x.state);
  check('Record starts the recording and opens the capture window', st && st.recording, JSON.stringify(st && { recording: st.recording }));
  const sessionId = st.sessionId;
  cap.on('pageerror', (e) => errors.push('capture: ' + e.message));
  cap.on('console', (m) => { if (m.type() === 'error') errors.push('capture console: ' + m.text()); });
  await cap.locator('#add-screen:enabled').waitFor();
  check('Record opens the panel without starting a picker or a lane', await cap.locator('#cancel-pick').isHidden() && await cap.evaluate(() => window.__abxCapture.sources.size === 0));
  await cap.click('#add-screen');
  await cap.waitForFunction(() => window.__abxCapture && [...window.__abxCapture.sources.values()].some((s) => s.state === 'live' && s.surface === 'monitor'), null, { timeout: 20000 });
  check('choosing Entire screen starts a verified monitor lane', true);
  await page.bringToFront();
  const bits = await page.evaluate(() => window.bitsOnScreen());

  // second source at the same time (several lanes at once)
  await cap.click('#add-screen');
  await cap.waitForFunction(() => [...window.__abxCapture.sources.values()].filter((s) => s.state === 'live').length === 2, null, { timeout: 20000 });
  check('two screen sources record at once', true);
  await page.bringToFront();
  await page.click('#b');
  await sleep(4000);
  const mk = await cmd({ cmd: 'screen.mark', label: 'checkpoint' });
  check('marker command lands on a screen lane', mk && mk.ok && mk.laneId < 0, JSON.stringify(mk));
  await sleep(5000);
  await pop.bringToFront();
  await pop.waitForFunction(() => /Entire screen/.test((document.getElementById('screen-show') || {}).textContent || ''), null, { timeout: 5000 }).catch(() => {});
  const live = await pop.evaluate(() => { const b = document.getElementById('screen-show'); return b ? b.textContent + ' | ' + b.dataset.tip : ''; });
  check('the panel shows both live monitor sources and their type', /Entire screen/.test(live) && /Screen 2/.test(live), live);
  if (outDir) await pop.screenshot({ path: path.join(outDir, 'popup-recording-screens.png') });
  const opened = await cmd({ cmd: 'screen.open', add: false });
  check('screen.open on a running capture window focuses it instead of opening another', opened && opened.ok && opened.opened === false, JSON.stringify(opened));
  const list = await cmd({ cmd: 'screen.list' });
  check('screen.list reports two live lanes', list && list.lanes && list.lanes.filter((l) => l.state === 'live').length === 2, JSON.stringify(list && list.lanes.map((l) => ({ id: l.laneId, state: l.state, bytes: l.bytes }))));
  if (outDir) await cap.screenshot({ path: path.join(outDir, 'capture-window.png') });

  const renamedId = list.lanes.find((l) => l.state === 'live').laneId;
  const renamedLabel = 'Renamed screen lane';
  await cap.bringToFront();
  const laneName = cap.locator(`[data-lane="${renamedId}"]`).getByRole('textbox', { name: 'Lane name' });
  await laneName.fill(renamedLabel);
  await laneName.press('Enter');
  await ctl.waitForFunction(async ({ laneId, label }) => {
    const { lanes } = await chrome.runtime.sendMessage({ cmd: 'screen.list' });
    return lanes.some((l) => l.laneId === laneId && l.state === 'live' && l.label === label);
  }, { laneId: renamedId, label: renamedLabel }, { timeout: 5000, polling: 100 });
  check('the new name is persisted while the lane is live', true);

  const capClosed = cap.waitForEvent('close', { timeout: 20000 }).then(() => true, () => false);
  const stopAt = Date.now();
  await cmd({ cmd: 'stop' });
  check('the capture window closes itself after Stop', await capClosed);

  // ---------- stored data ----------
  const v = await ctx.newPage();
  await v.goto(E('library.html'));
  const stored = await v.evaluate(async (sid) => {
    const { openScreenDB, getLanes, gopTimes, getGop } = await import('./screen/store.js');
    const db = await openScreenDB();
    const lanes = await getLanes(db, sid);
    const out = [];
    for (const l of lanes) {
      const t0s = await gopTimes(db, sid, l.laneId);
      const g = t0s.length ? await getGop(db, sid, l.laneId, t0s[0]) : null;
      out.push({ laneId: l.laneId, label: l.label, state: l.state, endReason: l.endReason, bytes: l.bytes, frames: l.frames, w: l.w, h: l.h, codec: l.codec, startedAt: l.startedAt, endedAt: l.endedAt, gops: t0s.length, firstKey: g ? g.keys[0] : null, surface: l.surface });
    }
    const steps = await new Promise((res) => {
      const r = indexedDB.open('afr');
      r.onsuccess = () => { const q = r.result.transaction('steps').objectStore('steps').index('session').getAll(sid); q.onsuccess = () => res(q.result.filter((s) => s.tabId <= 0).map((s) => ({ kind: s.kind, tabId: s.tabId, label: s.label }))); };
    });
    return { lanes: out, steps };
  }, sessionId);
  console.log(JSON.stringify(stored));
  await sleep(1500);
  const rec = await v.evaluate(async (sid) => new Promise((res) => { const r = indexedDB.open('afr'); r.onsuccess = () => { const q = r.result.transaction('sessions').objectStore('sessions').get(sid); q.onsuccess = () => res(q.result && { screenBytes: q.result.screenBytes, screenLanes: q.result.screenLanes }); }; }), sessionId);
  const laneBytes = stored.lanes.reduce((a, l) => a + l.bytes, 0);
  check('the recording counts its screen video (size, cleanup) and names its lanes', rec && rec.screenBytes === laneBytes && rec.screenLanes.length === 2, JSON.stringify(rec) + ' vs ' + laneBytes);
  const lanes = stored.lanes;
  check('two lanes stored, both ended by the recording stop', lanes.length === 2 && lanes.every((l) => l.state === 'ended' && l.endReason === 'recording stopped'));
  const persistedLabel = lanes.find((l) => l.laneId === renamedId)?.label;
  check('Stop preserves the renamed screen lane in IndexedDB', persistedLabel === renamedLabel, persistedLabel);
  check('lanes are the whole screen at 1600x900, H.264 or VP8', lanes.every((l) => l.w === 1600 && l.h === 900 && /^(avc1|vp8|vp09)/.test(l.codec || '')), lanes.map((l) => l.w + 'x' + l.h + ' ' + l.codec).join(', '));
  check('every GOP starts with a key frame', lanes.every((l) => l.gops >= 1 && l.firstKey === 1));
  check('frames were only stored when the screen changed', lanes.every((l) => l.frames > 5 && l.frames < 160), lanes.map((l) => l.frames + ' frames, ' + (l.bytes / 1e6).toFixed(2) + ' MB').join('; '));
  check('lane steps: started, marker, ended', ['screen', 'marker', 'screen-end'].every((k) => stored.steps.some((s) => s.kind === k)), JSON.stringify(stored.steps.map((s) => s.kind)));
  check('the marker keeps its label', stored.steps.some((s) => s.kind === 'marker' && /checkpoint/.test(s.label)));

  // ---------- read the clock back out of the screen video ----------
  const lane = lanes[lanes.length - 1];
  const reads = await v.evaluate(async ({ sid, laneId, bits }) => {
    const { openScreenDB, getLane } = await import('./screen/store.js');
    const { ScreenLanePlayer } = await import('./screen/player.js');
    const db = await openScreenDB();
    const lane = await getLane(db, sid, laneId);
    const p = new ScreenLanePlayer({ db, sessionId: sid, lane, root: document.body, boxes: () => [] });
    await p.ready;
    const read = () => {
      const px = (i) => p.readPixel(bits.x + i * bits.cell + bits.cell / 2, bits.y + bits.cell / 2);
      const a = px(0), z = px(19);
      if (!(a[0] > 180 && a[1] < 80 && z[2] > 180 && z[0] < 80)) return null; // frame markers not where expected
      let v = 0;
      for (let i = 1; i <= 18; i++) { const d = px(i); v = (v << 1) | (d[0] + d[1] + d[2] < 384 ? 1 : 0); }
      return v;
    };
    const out = [];
    const span = lane.endedAt - lane.startedAt;
    const order = [0.85, 0.2, 0.55, 0.3, 0.95, 0.6, 0.1]; // forward and backward seeks
    for (const f of order) {
      const T = lane.startedAt + 1500 + (span - 2000) * f;
      const t = performance.now();
      p.show(T);
      while (!p.readyFor(T)) await new Promise((r) => setTimeout(r, 10));
      const ms = performance.now() - t;
      const v = read();
      out.push({ T, v, want: Math.floor(T / 100) % (1 << 18), ms: Math.round(ms) });
    }
    // play forward for 1.5 s at 2x and check the picture keeps up with the clock
    p.setConfig({ speed: 2 });
    p.play(2000);
    await new Promise((r) => setTimeout(r, 1500));
    p.pause();
    const T = p.start + p.getCurrentTime();
    while (!p.readyFor(T)) await new Promise((r) => setTimeout(r, 10));
    out.push({ T, v: read(), want: Math.floor(T / 100) % (1 << 18), play: true, stats: p.stats });
    p.destroy();
    return out;
  }, { sid: sessionId, laneId: lane.laneId, bits });
  console.log(JSON.stringify(reads));
  const okReads = reads.filter((r) => r.v != null);
  const drift = okReads.map((r) => Math.abs(r.v - r.want) * 100);
  check('the time squares are found in the decoded frames', okReads.length === reads.length, okReads.length + '/' + reads.length);
  // a frame is stored only when the picture changed (every 100 ms here) at up to 10 fps, so the frame on screen at T
  // shows a time at most ~250 ms before T (frame interval + capture latency), never after it
  check('screen video matches the session clock within 300 ms at every seek', drift.length && drift.every((d) => d <= 300), drift.join(', ') + ' ms');
  check('seeks are under 1.5 s each', reads.filter((r) => !r.play).every((r) => r.ms < 1500), reads.map((r) => r.ms).join(', ') + ' ms');

  const studio = await ctx.newPage();
  studio.on('pageerror', (e) => errors.push('Studio: ' + e.message));
  await studio.goto(E('viewer.html?session=' + encodeURIComponent(sessionId)));
  await studio.waitForFunction(() => window.__abx?.model && window.__abx.stage, null, { timeout: 15000 });
  const studioLabel = await studio.evaluate((id) => window.__abx.model.tabs.find((t) => t.kind === 'screen' && t.tabId === id)?.name, renamedId);
  check('reopened Studio loads the renamed screen lane', studioLabel === renamedLabel, studioLabel);
  void stopAt;
} catch (e) {
  check('screen e2e ran', false, String(e && e.stack || e));
} finally {
  check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  await ctx.close().catch(() => {});
  server.close();
  if (xvfb) xvfb.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log('\n' + (results.length - failed) + '/' + results.length + ' checks passed');
process.exit(failed ? 1 : 0);
