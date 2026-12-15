import { chromium } from 'playwright';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { root, startExport, finishExport, ffprobe, lumaScan, installExportWindowHook } from './export-lib.mjs';

const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-native-'));
const ext = path.join(dir, 'extension');
await cp(process.env.ABX_EXT || path.join(root, 'extension'), ext, { recursive: true });
const session = path.join(ext, 'fixture.json');
execFileSync(process.execPath, [path.join(root, 'perf/static-export-fixture.mjs'), session]);
const dump = JSON.parse(await readFile(session, 'utf8'));
if (!process.env.FULL_CLIP) {
  dump.steps.at(-1).ts = dump.chunks[0].events[0].timestamp + 1000;
  await writeFile(session, JSON.stringify(dump));
}
installExportWindowHook(ext, owner => {
  const fault = owner?.__abxTestFault;
  const popup = window.top === window;
  if (fault === 'bad-canary-both' || (fault === 'bad-canary-popup' && popup)) {
    const read = CanvasRenderingContext2D.prototype.getImageData;
    let corrupted = false;
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
      const img = read.apply(this, args);
      if (this.canvas.width === 100 && this.canvas.height === 32) {
        if (!corrupted) owner.__abxBadCanary.push(popup ? 'popup' : 'studio-tab');
        corrupted = true;
        img.data.fill(0);
      }
      return img;
    };
  }
  navigator.mediaDevices.getDisplayMedia = () => {
    if (owner) owner.__abxPickerCalls = (owner.__abxPickerCalls || 0) + 1;
    throw new Error('Unexpected display capture request');
  };
  if (fault) {
    window.__abxExportTest = true;
    window.__abxExportFault = fault;
  }
});
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: null,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, `--force-device-scale-factor=${Number(process.env.DPR || 1)}`],
});
const closeExportWindows = () => Promise.all(ctx.pages().filter(page => /\/export\.html\?/.test(page.url())).map(page => page.close()));
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  if (process.env.DEBUG_PAINT) {
    ctx.on('console', msg => console.error(msg.type(), msg.text().slice(0, 220)));
    await ctx.addInitScript(() => {
      const draw = CanvasRenderingContext2D.prototype.drawElementImage;
      CanvasRenderingContext2D.prototype.drawElementImage = function (...args) {
        try { return draw.apply(this, args); } catch (e) { console.warn('draw failed:', e.message); throw e; }
      };
    });
  }
  const p = await ctx.newPage();
  await p.goto(new URL('viewer.html?demo=fixture.json', sw.url()).href);
  await p.waitForFunction(() => window.__abx?.stage);
  await p.bringToFront();
  const t0 = await startExport(p, { kind: 'video', format: '16x9', fps: 30, skip: false });
  const result = await finishExport(p, dir, t0, { timeoutMs: 120000 });
  assert.equal(result.info?.status, 'done', JSON.stringify(result.info));
  assert.equal(result.info.diag.restrict, 'dom-subtree');
  if (process.env.FULL_CLIP) assert.ok(result.info.diag.reused > 700, JSON.stringify(result.info.diag));
  const probe = ffprobe(result.file), luma = lumaScan(result.file);
  assert.equal(probe.fps, 30);
  assert.equal(probe.nb_frames, process.env.FULL_CLIP ? 900 : 30);
  assert.equal(luma.blacks.length, 0);
  console.log(JSON.stringify({ ms: result.ms, info: result.info, probe, black: luma.blacks.length }));
  if (!process.env.FULL_CLIP) for (const fault of ['source-marker', 'privacy-scanner', 'privacy-module']) {
    await p.evaluate(f => { window.__abxTestFault = f; }, fault);
    const started = await startExport(p, { kind: 'video', format: '16x9', skip: false });
    const failed = await finishExport(p, dir, started, { timeoutMs: 15000 });
    assert.equal(failed.info?.reason, fault, JSON.stringify(failed.info));
    assert.equal(failed.info?.delivery, undefined);
    assert.equal(failed.file, null);
    console.log(`${fault}: no delivery`);
    await closeExportWindows();
  }
  if (!process.env.FULL_CLIP) {
    await p.evaluate(() => {
      window.__abxTestFault = null;
      window.__abx.model.session.typed = { h: ['synthetic-fingerprint'] };
    });
    const missingKey = await startExport(p, { kind: 'video', format: '16x9' });
    const refused = await finishExport(p, dir, missingKey, { timeoutMs: 10000 });
    assert.equal(refused.info?.reason, 'privacy-key');
    assert.equal(refused.file, null);
    await closeExportWindows();
    await p.evaluate(() => { window.__abx.model.session.typed = { h: [], overflow: true }; });
    const overflow = await startExport(p, { kind: 'video', format: '16x9' });
    const incomplete = await finishExport(p, dir, overflow, { timeoutMs: 10000 });
    assert.equal(incomplete.info?.reason, 'privacy-capacity', JSON.stringify(incomplete.info));
    assert.equal(incomplete.file, null);
    await closeExportWindows();
    await p.evaluate(() => { delete window.__abx.model.session.typed; });
    await p.evaluate(() => { window.__abxTestFault = 'visibility'; });
    const rendering = await startExport(p, { kind: 'video', format: '16x9', skip: false });
    const windowPage = await p.__abxPopup;
    await windowPage.waitForFunction(() => !!window.__abxExportDiag);
    await windowPage.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await windowPage.waitForFunction(() => document.querySelector('.xp-status')?.textContent.startsWith('Paused while hidden'));
    const count = () => windowPage.evaluate(() => window.__abxExportDiag.recv || 0);
    const held = await count();
    await windowPage.waitForTimeout(1200);
    assert.equal(await count(), held);
    await windowPage.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    const completed = await finishExport(p, dir, rendering, { timeoutMs: 20000 });
    assert.equal(completed.info?.status, 'done');
    assert.equal(ffprobe(completed.file).nb_frames, 30);
    console.log('Simulated hidden renderer: paused, resumed and completed all 30 frames');
    await p.bringToFront();
    assert.ok(await p.evaluate(async () => (await chrome.tabs.getCurrent()).active), 'Studio must be the selected tab for native fallback');
    await p.evaluate(() => { window.__abxTestFault = 'bad-canary-popup'; window.__abxBadCanary = []; });
    const started = await startExport(p, { kind: 'video', format: '16x9', fps: 30, skip: false });
    const fallback = await finishExport(p, dir, started, { timeoutMs: 20000 });
    assert.equal(fallback.info?.status, 'done', JSON.stringify(fallback.info));
    assert.equal(fallback.info.diag.restrict, 'dom-subtree');
    assert.equal(fallback.info.diag.window, 'studio-tab');
    assert.equal(fallback.info.diag.verified, true);
    assert.equal(ffprobe(fallback.file).nb_frames, 30);
    assert.equal(lumaScan(fallback.file).blacks.length, 0);
    assert.deepEqual(await p.evaluate(() => window.__abxBadCanary), ['popup']);
    assert.equal(await p.evaluate(() => window.__abxPickerCalls || 0), 0);
    console.log('Incorrect popup mask checksum: in-tab native fallback rendered all 30 frames without a picker');

    await p.evaluate(() => {
      localStorage.removeItem('abx.export.studio-tab');
      window.__abxTestFault = 'bad-canary-both';
      window.__abxBadCanary = [];
    });
    const bothStarted = await startExport(p, { kind: 'video', format: '16x9', fps: 30, skip: false });
    const both = await finishExport(p, dir, bothStarted, { timeoutMs: 20000 });
    assert.equal(both.info?.status, 'failed', JSON.stringify(both.info));
    assert.equal(both.info?.reason, 'window-paint-timeout');
    assert.ok(!both.info?.bytes && !both.info?.delivery, JSON.stringify(both.info));
    assert.equal(both.file, null);
    assert.deepEqual(await p.evaluate(() => window.__abxBadCanary), ['popup', 'studio-tab']);
    assert.equal(await p.evaluate(() => window.__abxPickerCalls || 0), 0);
    console.log('Incorrect mask checksum in both renderers: failed closed without video or picker');
  }
} finally {
  await ctx.close(); await rm(dir, { recursive: true, force: true });
}
