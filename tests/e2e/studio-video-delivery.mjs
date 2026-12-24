import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { exportWindow, ffprobe, root, startExport } from './export-lib.mjs';

const ext = path.join(root, 'extension');
const dir = await mkdtemp(path.join(os.tmpdir(), 'studio-delivery-'));
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1366,800'],
});
// Covers Studio's own renderers (Save as, no WebCodecs); background exports are tests/e2e/background-export.mjs.
await ctx.addInitScript(() => { window.__abxExportInStudio = true; });
const long = !!process.env.LONG;
const start = 1765000000000, duration = long ? 1650600 : 14000;
const url = 'https://example.test/orders';
const tabs = Array.from({ length: long ? 6 : 1 }, (_, i) => ({ tabId: i + 1, url }));
const steps = [];
const pages = long ? 118 : 1;
const chunks = Array.from({ length: pages }, (_, i) => {
  const tabId = i % tabs.length + 1;
  const t0 = start + Math.floor(duration * i / pages), t1 = start + Math.floor(duration * (i + 1) / pages);
  steps.push({ tabId, ts: t0 + 200, kind: 'click', verb: 'Clicked', target: 'Next', url });
  const node = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
    { type: 2, id: 3, tagName: 'body', attributes: { style: 'background:#e02020' }, childNodes: [
      { type: 3, id: 4, textContent: `Domain settings ${i}` },
      { type: 2, id: 5, tagName: 'div', attributes: { role: 'dialog', style: 'width:200px;background:white' }, childNodes: [
        { type: 3, id: 6, textContent: 'Synthetic chat' },
      ] },
    ] },
  ] }] };
  const events = [
    { type: 4, timestamp: t0, data: { href: url, width: 1280, height: 720 } },
    { type: 2, timestamp: t0 + 1, data: { node, initialOffset: { left: 0, top: 0 } } },
    { type: 3, timestamp: t1 - 2000, data: { source: 0, texts: [], adds: [], removes: [],
      attributes: [{ id: 3, attributes: { style: `background:${i === pages - 1 ? '#20e020' : '#2020e0'}` } }] } },
  ];
  return { tabId, pageId: 'doc-' + i, t0, t1, events };
});
steps.push({ tabId: chunks.at(-1).tabId, ts: start + duration, kind: 'close', verb: 'Closed' });
const dump = { format: 'afr-session', version: 2, session: { id: 'test-video', name: 'Synthetic',
  startedAt: start, endedAt: start + duration, settings: { recordCanvas: true } }, tabs, steps, chunks };

async function verify(file, result) {
  const bytes = (await stat(file)).size;
  assert.ok(bytes > 0);
  assert.equal(bytes, result.bytes);
  const probe = ffprobe(file);
  assert.equal(probe.nb_frames, result.frames);
  assert.equal(probe.fps, 15);
  const tail = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-sseof', '-0.2', '-i', file, '-vf',
    'crop=100:100,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.ok(tail.length >= 6);
  for (let i = 0; i < tail.length; i += 3) {
    const contrast = tail[i + 1] - tail[i];
    assert.ok(result.partial ? contrast < -60 : contrast > 60, tail.toString('hex'));
  }
  console.log({ bytes, frames: probe.nb_frames, ms: result.ms, partial: result.partial, tail: tail.toString('hex'),
    fps: (result.frames * 1000 / result.ms).toFixed(1), backgroundFrom: result.diag.backgroundFrom, reused: result.diag.reused });
}

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const page = await ctx.newPage();
  const downloads = [];
  page.on('download', file => downloads.push(file));
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async dump => {
    const store = await import('./db.js'), db = await store.openDB();
    try { return await store.importDump(db, dump); } finally { db.close(); }
  }, dump);
  await page.goto(origin + 'viewer.html?session=' + id);
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await page.bringToFront();
  const result = async () => {
    await page.waitForFunction(() => window.__abxLastExport?.status, null, { polling: 100, timeout: 300000 });
    const r = await page.evaluate(() => window.__abxLastExport);
    assert.equal(r.status, 'done', JSON.stringify(r));
    return r;
  };
  const options = { kind: 'video', fps: 15, skip: false, speed: long ? 4 : 1 };
  if (long) {
    await startExport(page, options);
    const popup = await exportWindow(page);
    await popup.waitForFunction(() => window.__abxExportDiag?.checkpointFrame >= 3600, null, { timeout: 240000 });
    const cdp = await ctx.newCDPSession(popup);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await page.bringToFront();
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    const r = await result();
    assert.ok(r.frames > 5182 && r.diag.backgroundFrom >= 3600);
    assert.equal(downloads.length, 1);
    await verify(await downloads[0].path(), r);
  } else {
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg, ...args) => msg.op === 'walkthrough' && msg.fps === 30 ?
        new Promise(resolve => { window.answer = () => resolve({ ok: false }); }) : send(msg, ...args);
    });
    await page.click('#export');
    await page.click('[data-fps="30"]');
    await page.waitForFunction(() => window.answer);
    await page.locator('[data-fps="15"]').hover();
    await page.mouse.down();
    await page.evaluate(() => window.answer());
    await page.waitForTimeout(100);
    await page.mouse.up();
    assert.equal(await page.getAttribute('[data-fps="15"]', 'aria-pressed'), 'true');
    await page.click('[data-length="full"]');
    await page.evaluate(() => {
      window.showSaveFilePicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
    });
    await page.click('[data-save-as]');
    assert.equal(await page.evaluate(() => !!window.__abx.exportHost), false);
    await page.evaluate(() => {
      window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('verified.mp4', { create: true });
    });
    await page.click('[data-save-as]');
    const r = await result();
    await page.getByText(/Saved verified.mp4/).waitFor();
    assert.equal(await page.evaluate(() => window.__abxLastExport.delivery), 'file-verified');
    assert.equal(downloads.length, 0);
    const read = async () => {
      const data = await page.evaluate(async () => {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle('verified.mp4');
        return [...new Uint8Array(await (await handle.getFile()).arrayBuffer())];
      });
      const file = path.join(dir, 'verified.mp4');
      await writeFile(file, Buffer.from(data));
      return file;
    };
    await verify(await read(), r);
    await page.locator('.xdelivery').getByText('Dismiss').click();
    await page.evaluate(() => {
      HTMLAnchorElement.prototype.click = () => { window.blocked = (window.blocked || 0) + 1; };
      window.choose = window.showSaveFilePicker;
      window.showSaveFilePicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
    });
    await startExport(page, options);
    const pop = await exportWindow(page);
    await pop.waitForFunction(() => window.__abxExportDiag?.checkpointFrame > 0);
    await page.evaluate(() => {
      const stop = document.querySelector('.xbar [data-finish]');
      stop.click(); stop.click();
    });
    const partial = await result();
    assert.ok(partial.partial && partial.unconfirmed && partial.frames < r.frames);
    assert.equal(await page.evaluate(() => window.blocked), 1);
    const receipt = page.locator('.xdelivery');
    await receipt.getByText(/Download unconfirmed/).waitFor();
    await receipt.getByText(/Save as/).click();
    await receipt.getByText(/Save cancelled/).waitFor();
    await page.evaluate(() => { window.showSaveFilePicker = window.choose; });
    await receipt.getByText(/Save as/).click();
    await receipt.getByText(/Saved verified.mp4/).waitFor();
    assert.equal(await page.evaluate(() => window.__abxLastExport.delivery), 'file-verified');
    await verify(await read(), partial);
    assert.equal(downloads.length, 0);
    await receipt.getByText('Dismiss').click();
    await page.evaluate(async () => { (await import('./viewer-export.js')).LIMITS.finishMs = 500; });
    await startExport(page, options);
    const stalled = await exportWindow(page);
    await stalled.evaluate(() => { VideoEncoder.prototype.flush = () => new Promise(() => {}); });
    await page.locator('.xbar').getByText('Video export failed').waitFor({ timeout: 10000 });
    assert.match(await page.locator('.xbar-status').textContent(), /encoder did not finish/);
    assert.equal(await page.evaluate(() => window.blocked), 1);
    console.log('Stalled encoder reported; no partial download.');
  }
} finally {
  await ctx.close();
  await rm(dir, { recursive: true, force: true });
}
