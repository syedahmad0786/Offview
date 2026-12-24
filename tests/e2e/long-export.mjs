import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { root, startExport, exportWindow, frontAfterInstall, ffprobe, lumaScan, memSampler } from './export-lib.mjs';
import { HOUR, START, makeLongFixture } from '../../perf/long-fixture.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-long-export-'));
const background = !!process.env.BACKGROUND_EXPORT;
const walkthrough = !!process.env.ABX_WALKTHROUGH;
const profile = path.join(dir, 'profile');
const launch = () => chromium.launchPersistentContext(profile, { channel: 'chromium', headless: !background, viewport: null,
  ignoreDefaultArgs: background ? ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] : [],
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext],
});
let ctx = await launch();
let sampler;
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  let p = await ctx.newPage();
  await p.goto(origin + 'settings.html');
  await frontAfterInstall(p);
  const tabs = walkthrough ? 8 : 3;
  const fixture = makeLongFixture({ tabs });
  const actions = walkthrough ? Array.from({ length: 480 }, (_, n) => [1 + Math.floor(n / 3) % tabs, n * 60000 + 300])
    : [[1, 300], [2, 4 * HOUR], [1, 7 * HOUR + 120_250], [2, 8 * HOUR - 300]];
  fixture.steps = actions.map(([tabId, t]) => ({
    tabId, ts: START + t, kind: 'click', verb: 'Clicked', target: 'Next', url: fixture.tabs[tabId - 1].url,
  }));
  const id = await p.evaluate(async dump => {
    const store = await import('/db.js'), db = await store.openDB();
    try { return await store.importDump(db, dump); } finally { db.close(); }
  }, fixture);
  if (!walkthrough) await p.evaluate(async id => {
    const store = await import('/db.js'), db = await store.openDB();
    try {
      await store.editSessionRecord(db, id, 'sessions', id, s => {
        const { sourceRevision, ...sealed } = s;
        return sealed;
      });
    } finally { db.close(); }
  }, id);
  const viewerUrl = origin + 'viewer.html?session=' + encodeURIComponent(id);
  await p.goto(viewerUrl);
  await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await p.evaluate(() => { window.__abxExportInStudio = true; });
  assert.equal(await p.evaluate(() => !!window.__abx.replay), true);
  const memory = memSampler(profile);
  if (walkthrough) { memory.take(); sampler = setInterval(memory.take, 5000); }
  const options = { kind: 'video', format: '16x9', skip: true, windowMs: 120000 };
  p.setDefaultTimeout(120000); // Studio reads all eight hours before the Export pane opens, and again before the export window
  const start = await startExport(p, options);
  // Studio reads all eight hours first: it says so at once, and a second Export does nothing meanwhile
  await p.waitForFunction(() => /Preparing the video/.test(document.querySelector('.xbar-status')?.textContent), null, { timeout: 5000 });
  await p.evaluate(() => document.querySelector('#export').click());
  assert.deepEqual(await p.evaluate(() => [document.querySelectorAll('.xbar').length, document.querySelectorAll('#insExport[data-open]').length]), [1, 0]);
  let pop = await exportWindow(p);
  await pop.waitForFunction(() => window.__abxExportDiag?.verified, null, { timeout: 30000 });
  if (!walkthrough) assert.equal(await p.evaluate(() => typeof window.__abx.exportHost?.recordingRevision), 'string');
  if (process.env.ABX_RESTART) {
    await pop.waitForFunction(() => window.__abxExportDiag?.checkpointFrame > 0, null, { polling: 50, timeout: 20000 });
    const checkpoint = await pop.evaluate(() => window.__abxExportDiag.checkpointFrame);
    await ctx.close();
    ctx = await launch();
    p = await ctx.newPage();
    await p.goto(viewerUrl);
    await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    await p.evaluate(() => { window.__abxExportInStudio = true; });
    await startExport(p, options);
    pop = await exportWindow(p);
    await pop.waitForFunction(() => window.__abxExportDiag?.resumedFrames > 0, null, { timeout: 30000 });
    assert.ok(await pop.evaluate(() => window.__abxExportDiag.resumedFrames) >= checkpoint);
  }
  const file = pop.waitForEvent('download', { timeout: walkthrough ? 1800000 : 90000 });
  file.catch(() => {});
  let focus;
  if (background) {
    const captureCtl = await ctx.newCDPSession(pop);
    await captureCtl.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const ctl = await ctx.newCDPSession(p);
    const { targetId } = await ctl.send('Target.createTarget', { url: 'about:blank', newWindow: true });
    await ctl.send('Target.activateTarget', { targetId });
    await pop.waitForFunction(() => !document.hasFocus(), null, { polling: 50, timeout: 1500 });
    focus = await pop.evaluate(() => ({ focused: document.hasFocus(), visibility: document.visibilityState }));
    assert.equal(focus.focused, false);
    if (process.env.MINIMIZE_EXPORT) {
      const { windowId } = await captureCtl.send('Browser.getWindowForTarget');
      await captureCtl.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await pop.waitForFunction(() => document.hidden, null, { polling: 50, timeout: 2000 });
      await new Promise(r => setTimeout(r, 2500));
      await captureCtl.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    }
  }
  await p.goto(origin + 'settings.html');
  const output = path.join(dir, 'eight-hours.mp4');
  await (await file).saveAs(output);
  await pop.waitForFunction(() => document.getElementById('xwStatus')?.textContent.includes('The download was requested.'));
  const renderMs = Date.now() - start;
  clearInterval(sampler);
  const bytes = (await stat(output)).size;
  const diag = await pop.evaluate(() => window.__abxExportDiag);
  const probe = ffprobe(output), luma = lumaScan(output);
  assert.equal(diag.restrict, 'dom-subtree');
  // the hours between actions are not read: the reads stay under a tenth of the recording, also with the last two
  // minutes of each wait (where the pages change) read for the fast-forward
  assert.ok(diag.rangeReads >= 3 && (walkthrough || diag.chunksRead < fixture.chunks.length / 10), JSON.stringify(diag));
  // the hours with no action are not played in real time: left out, or (the last minutes before an action, where the
  // pages change) fast-forward
  assert.ok(diag.skippedMs + diag.fastMs > (walkthrough ? 7.6 : 7.9) * HOUR, JSON.stringify(diag));
  assert.equal(probe.fps, 15); assert.equal(probe.nb_frames, diag.frames);
  assert.equal(luma.blacks.length, 0);
  console.log(JSON.stringify({ renderMs, bytes, inputHours: 8, chunks: fixture.chunks.length, actions: actions.length, focus, diag, probe,
    black: luma.blacks.length, memory: walkthrough ? memory.summary() : undefined }));
} finally { clearInterval(sampler); await ctx.close(); await rm(dir, { recursive: true, force: true }); }
