import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { walkFixture } from '../tests/e2e/agent-media-lib.mjs';
import { ffprobe, root, startExport } from '../tests/e2e/export-lib.mjs';
import { localWorker } from './local.mjs';

const w = await localWorker();
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(w.dir, 'agent'), OFFVIEW_MEDIA_DIR: path.join(w.dir, 'media') };
const ext = path.join(root, 'extension'), profile = path.join(w.dir, 'profile');
const shot = async (page, name) => {
  if (process.env.ABX_SHOTS) await page.screenshot({ path: path.join(process.env.ABX_SHOTS, name + '.png') });
};
let ctx;
try {
  mkdirSync(profile);
  execFileSync(process.execPath, [path.join(root, 'agent/install.mjs'), '--profile-dir', profile], { env });
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, env, viewport: { width: 1366, height: 810 }, acceptDownloads: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const base = new URL('/', sw.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(base + 'settings.html');
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
  await settings.click('#cloud-settings');
  await settings.fill('#cloud-endpoint', w.endpoint);
  await shot(settings, 'pair');
  await settings.fill('#cloud-code', w.code);
  await settings.click('#cloud-pair button');
  await settings.waitForSelector('#cloud-open');
  const { token } = JSON.parse(readFileSync(path.join(env.OFFVIEW_AGENT_DIR, 'cloud.json')));
  const list = async () => (await (await fetch(w.endpoint + '/videos', { headers: { authorization: 'Bearer ' + token } })).json()).videos;
  const local = await settings.evaluate(async () => JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.session.get(null)]));
  const log = readFileSync(path.join(env.OFFVIEW_AGENT_DIR, 'host.log'), 'utf8');
  for (const secret of [w.code, token]) assert.ok(!local.includes(secret) && !log.includes(secret));
  const id = await settings.evaluate(async dump => {
    const store = await import('./db.js'), db = await store.openDB();
    try { return await store.importDump(db, dump); } finally { db.close(); }
  }, walkFixture({ id: 'cloud-synthetic' }));
  const page = await ctx.newPage();
  await page.goto(base + 'viewer.html?session=' + id);
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const download = page.waitForEvent('download', { timeout: 180000 });
  const start = Date.now();
  await startExport(page, { kind: 'video', fps: 15, skip: false, speed: 1 });
  const saved = await (await download).path();
  const elapsed = Date.now() - start;
  const video = readFileSync(saved);
  const probe = ffprobe(saved);
  console.log({ elapsed, bytes: video.length, frames: probe.nb_frames, fps: probe.fps, size: [probe.width, probe.height] });
  assert.ok(probe.nb_frames > 0);
  const upload = page.getByText('Upload to Offview Cloud', { exact: true });
  await upload.click();
  await page.waitForFunction(() => document.querySelector('.cloud-review video')?.readyState > 0);
  await page.evaluate(async () => {
    const video = document.querySelector('.cloud-review video');
    window.syntheticExport = await (await fetch(video.src)).blob();
  });
  await shot(page, 'review');
  await page.click('.cloud-review button:first-of-type');
  assert.deepEqual(await list(), []);
  await upload.click();
  await page.click('.cloud-review .btn-primary');
  await page.getByText('Uploaded. Cloud ID:', { exact: false }).waitFor();
  const [cloud] = await list();
  assert.equal(cloud.bytes, video.length);
  await settings.bringToFront();
  const opened = ctx.waitForEvent('page');
  await settings.click('#cloud-open');
  const library = await opened;
  await library.getByText('Timing JSON').waitFor();
  await shot(library, 'library');
  const href = await library.locator('a').first().evaluate(a => a.href);
  assert.ok(Buffer.from(await (await fetch(href)).arrayBuffer()).equals(video));
  await library.setViewportSize({ width: 380, height: 720 });
  assert.ok(await library.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    document.links[0].offsetTop === document.links[1].offsetTop));
  await shot(library, 'library-mobile');
  await page.bringToFront();
  await page.click('.cloud-review button');
  await page.evaluate(async () => {
    const { offerCloudUpload } = await import('./core/cloud-upload.js');
    const padding = new Uint8Array(8 * 1024 ** 2);
    new DataView(padding.buffer).setUint32(0, padding.length);
    padding.set(new TextEncoder().encode('free'), 4);
    const blob = new Blob([window.syntheticExport, padding], { type: 'video/mp4' });
    const timing = { format: 'offview-video', frames: 300, fps: 15, durationMs: 20000 };
    await offerCloudUpload(document.querySelector('.xdelivery'), { blob, timing, unblurred: true, includeScreens: true });
  });
  await upload.click();
  await page.getByText(/Page blur off.*Window pixels may be unblurred/).waitFor();
  await page.click('.cloud-review .btn-primary');
  await page.getByText('Uploaded. Cloud ID:', { exact: false }).waitFor();
  assert.equal((await list())[0].bytes, video.length + 8 * 1024 ** 2);
  await settings.click('#cloud-disconnect');
  await settings.waitForSelector('#cloud-pair');
  console.log('PASS private pairing, headless render, review and cancel, upload, library, byte comparison, disconnect');
} finally {
  await ctx?.close();
  await w.close();
}
