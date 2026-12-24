// The background export draws its pictures in a hidden frame that is replaced again and again. On a busy computer one of them
// can be late: the film goes on with another. Only when none starts does the export end, and it says why.
//   node tests/e2e/export-late-decoder.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { browserEnding } from '../fixtures/browser-ending.mjs';
import { ffprobe, finishBackgroundExport, installExportWindowHook, root, startExport } from './export-lib.mjs';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'late-decoder-')), ext = path.join(out, 'extension');
fs.cpSync(path.join(root, 'extension'), ext, { recursive: true });
installExportWindowHook(ext, () => {
  // One that is dead never gets its page, and so never answers.
  const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
  Object.defineProperty(HTMLIFrameElement.prototype, 'src', { ...src, set(url) {
    if (String(url).endsWith('/decoder.html')) {
      const n = Number(localStorage.decodersAsked || 0) + 1;
      localStorage.decodersAsked = n;
      if (JSON.parse(localStorage.decodersDead || '[]').includes(n)) return;
      if (JSON.parse(localStorage.decodersSlow || '[]').includes(n)) { setTimeout(() => src.set.call(this, url), 12000); return; }
    }
    src.set.call(this, url);
  } });
});
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, acceptDownloads: true,
  viewport: null, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1600,950'] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const page = await ctx.newPage();
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, browserEnding());
  async function film({ dead = [], slow = [] } = {}) {
    await page.goto(`${origin}viewer.html?session=${id}`);
    await page.waitForFunction(() => window.__abx?.stage);
    await page.bringToFront();
    await page.evaluate(([d, s]) => { localStorage.decodersDead = JSON.stringify(d); localStorage.decodersSlow = JSON.stringify(s); localStorage.decodersAsked = 0; }, [dead, slow]);
    const started = Date.now();
    await startExport(page, { kind: 'video', format: '16x9', cut: 'full', fps: 15, captions: false, camera: false, trail: false });
    const { file, info } = await finishBackgroundExport(page, worker, out, { timeoutMs: 240000 });
    return { file, info, ms: Date.now() - started, asked: await page.evaluate(() => Number(localStorage.decodersAsked)) };
  }
  const good = await film();
  assert.equal(good.info?.status, 'done', JSON.stringify(good.info));
  assert.ok(good.asked >= 3, 'the frame was replaced: ' + good.asked);
  const slow = await film({ slow: [2, 4] });
  console.log({ slow: [slow.ms, slow.asked] });
  assert.equal(slow.info?.status, 'done', JSON.stringify(slow.info));
  assert.ok(slow.ms > good.ms + 20000, 'it waited for both');
  assert.equal(slow.asked, good.asked, 'a slow one is waited for, not replaced');
  assert.equal(ffprobe(slow.file).nb_frames, ffprobe(good.file).nb_frames, 'the whole film');
  const late = await film({ dead: [2, 3] });
  console.log({ good: [good.ms, good.asked], late: [late.ms, late.asked] });
  assert.equal(late.info?.status, 'done', JSON.stringify(late.info));
  assert.equal(late.asked, good.asked + 2);
  assert.equal(ffprobe(late.file).nb_frames, ffprobe(good.file).nb_frames, 'the whole film');
  const none = await film({ dead: Array.from({ length: 50 }, (_, i) => i + 2) });
  assert.match(await page.evaluate(() => document.querySelector('.xbar-head b')?.textContent || ''), /Video export failed/, 'and Studio says so');
  console.log({ none: [none.ms, none.asked, JSON.stringify(none.info).slice(0, 600)] });
  assert.notEqual(none.info?.status, 'done');
  assert.match(JSON.stringify(none.info), /picture decoder could not start/);
  assert.equal(none.asked, 4, 'three tries for the second one');
  console.log('ok');
} finally { await ctx.close(); fs.rmSync(out, { recursive: true, force: true }); }
