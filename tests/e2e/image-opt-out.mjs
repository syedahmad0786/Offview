import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';

const profile = await mkdtemp(path.join(tmpdir(), 'offview-images-'));
const ext = path.resolve('extension');
const hits = [];
const assets = createServer((req, res) => {
  hits.push({ dest: req.headers['sec-fetch-dest'], cookie: !!req.headers.cookie, referer: !!req.headers.referer });
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
  res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
});
await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve));
const site = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Sample</title><h1>Public sample</h1><img src="http://127.0.0.1:${assets.address().port}/card.png">`);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
let context, settings;
async function launch() {
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  settings = await context.newPage();
  await settings.goto(new URL('/settings.html', worker.url()).href);
  await settings.waitForSelector('#opt-saveImages', { state: 'attached' });
}
async function record(label, enabled) {
  const page = await context.newPage();
  hits.length = 0;
  await page.goto(`http://localhost:${site.address().port}/${label}`);
  assert.equal(await page.evaluate(() => document.images[0].naturalWidth), 1);
  assert.deepEqual(hits.map(h => h.dest), ['image']);
  const session = await settings.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    return chrome.runtime.sendMessage({ cmd: 'start', via: 'popup', scope: { mode: 'tabs', tabIds: [tab.id] } });
  }, page.url());
  assert.ok(session.sessionId);
  await wait(2400);
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  const saved = await settings.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    const { chunks } = await loadSession(db, id);
    db.close();
    const events = chunks.flatMap(c => c.events);
    return { page: events.some(e => e.type === 2), picture: events.some(e => e.data?.tag === 'abx-asset' && e.data.payload?._data) };
  }, session.sessionId);
  const extra = hits.slice(1);
  console.log(label, { page: saved.page, picture: saved.picture, extra });
  assert.deepEqual(extra, enabled ? [{ dest: 'empty', cookie: false, referer: false }] : []);
  assert.deepEqual(saved, { page: true, picture: enabled });
  assert.equal(await settings.locator('#opt-saveImages').isChecked(), enabled);
  await page.close();
}
try {
  await launch();
  await record('fresh', true);
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { saveImages: false, openViewerOnStop: false } }));
  await settings.reload();
  await settings.waitForSelector('#opt-saveImages', { state: 'attached' });
  await record('legacy-off', false);
  await settings.locator('#recording .st-advanced > summary').click();
  await settings.locator('label[for="opt-recordIframes"]').click();
  await settings.waitForFunction(async () => (await chrome.storage.local.get('abxSettings')).abxSettings.recordIframes === false);
  assert.equal(await settings.evaluate(async () => (await chrome.storage.local.get('abxSettings')).abxSettings.saveImages), false);
  await context.close();
  await launch();
  await record('after-save-restart', false);
} finally {
  await context?.close();
  site.close();
  assets.close();
  await rm(profile, { recursive: true, force: true });
}
