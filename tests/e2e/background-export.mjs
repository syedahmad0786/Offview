// A person's video export renders in the worker's offscreen document: Studio starts it and is closed, and the
// export still finishes, with no window or tab opened or focused, and the file confirmed on disk at the rendered
// size. Also: Cancel and Retry from Library with Studio closed, and the progress the toolbar panel shows.
// Then, with the native bridge installed and connected, the file lands in the bridge's export folder instead.
// LONG=1 renders a 27.5-minute, six-tab, 118-page recording at 4x and prints the measurement.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ffprobe, root, startExport } from './export-lib.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-background-export-'));
const shots = process.env.SHOTS || null;
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1366,800'],
});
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
const dump = { format: 'afr-session', version: 2, session: { id: 'bg-video', name: 'Synthetic background',
  startedAt: start, endedAt: start + duration, settings: {} }, tabs, steps, chunks };

const jobs = sw => sw.evaluate(async () => (await chrome.storage.local.get('abxExportJobs')).abxExportJobs || []);
async function settle(sw, id, ms = 1800000) {
  const end = Date.now() + ms;
  let seen = { running: 0, delivering: 0 }, j;
  while (Date.now() < end) {
    j = (await jobs(sw)).find(x => x.id === id);
    if (j && seen[j.status] != null) seen[j.status]++;
    if (j && !['queued', 'running', 'delivering'].includes(j.status)) return { ...j, seen };
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('Background export did not settle: ' + JSON.stringify(j));
}
// The file the browser reports for this job's download, copied out before the browser removes it.
async function downloaded(sw, name) {
  const items = await sw.evaluate(() => chrome.downloads.search({ orderBy: ['-startTime'] }));
  const item = items[0];
  assert.ok(item && item.state === 'complete' && item.exists, JSON.stringify(item));
  const out = path.join(dir, name);
  await copyFile(item.filename, out);
  return { item, file: out };
}
function tail(file) {
  return execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-sseof', '-0.2', '-i', file, '-vf',
    'crop=100:100,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
}

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const opened = [];
  ctx.on('page', p => opened.push(p.url()));
  const page = await ctx.newPage();
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async dump => {
    const store = await import('./db.js'), db = await store.openDB();
    try { return await store.importDump(db, dump); } finally { db.close(); }
  }, dump);
  const windowsBefore = await sw.evaluate(() => chrome.windows.getAll().then(w => w.length));

  // 1. Studio starts the export and is closed at once: the export finishes without it.
  await page.goto(origin + 'viewer.html?session=' + id);
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const t0 = await startExport(page, { kind: 'video', format: '16x9', skip: false, ...(long && { speed: 4 }) });
  await page.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
  const job = await page.evaluate(() => window.__abxLastExport.job);
  const keep = await page.evaluate(() => [...document.querySelectorAll('.xp-keep, .xbar')].map(e => e.textContent).join(' | '));
  assert.doesNotMatch(keep, /Keep this Studio tab visible|Leave this export window open/);
  if (shots) await page.screenshot({ path: path.join(shots, 'studio-started.png') });
  await page.close();
  const offscreen = await sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).then(c => c.map(x => x.documentUrl)));
  assert.ok(offscreen.some(u => u.endsWith('/export-host.html')), JSON.stringify(offscreen));
  // the toolbar panel shows the running job
  const panel = await ctx.newPage();
  await panel.setViewportSize({ width: 400, height: 640 });
  await panel.goto(origin + 'popup.html');
  await panel.waitForSelector('[data-export-job]', { timeout: 30000 });
  if (shots) await panel.waitForTimeout(1500), await panel.screenshot({ path: path.join(shots, 'panel-progress.png') });
  const done = await settle(sw, job);
  const ms = Date.now() - t0;
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.delivery, 'download-verified');
  assert.ok(done.seen.running > 0);
  // one click from "saved" to the file: the panel's row offers the folder, and the press leaves the row's line alone
  assert.ok(Number.isInteger(done.downloadId), JSON.stringify(done));
  const place = panel.locator('[data-export-job][data-status="done"] [data-export-show]');
  await place.waitFor({ timeout: 15000 });
  assert.equal(await place.innerText(), 'Show in folder');
  const line = await panel.locator('[data-export-job] .xj-line').first().innerText();
  await place.click();
  await panel.waitForTimeout(400);
  assert.equal(await panel.locator('[data-export-job] .xj-line').first().innerText(), line);
  // the path can be copied by itself; headless Chromium may refuse the clipboard, and then the row shows the path
  await panel.locator('[data-export-job][data-status="done"] [data-export-copy]').click();
  await panel.waitForFunction(() => /Path copied\.|\.mp4$/.test(document.querySelector('[data-export-job] .xj-line').innerText), null, { timeout: 5000 });
  const { item, file } = await downloaded(sw, 'studio-closed.mp4');
  const bytes = (await stat(file)).size;
  assert.ok(bytes > 0);
  assert.equal(bytes, done.bytes);
  assert.equal(item.fileSize, done.bytes);
  const probe = ffprobe(file);
  assert.equal(probe.nb_frames, done.frames);
  assert.equal(probe.fps, 15);
  const last = tail(file);
  for (let i = 0; i < last.length; i += 3) assert.ok(last[i + 1] - last[i] > 60, last.toString('hex'));
  if (shots) {
    await panel.reload();
    await panel.waitForSelector('[data-export-job][data-status="done"]');
    await panel.screenshot({ path: path.join(shots, 'panel-done.png') });
  }
  await panel.close();
  // nothing opened a window or a visible tab for the export, and the host closed after the job
  assert.equal(await sw.evaluate(() => chrome.windows.getAll().then(w => w.length)), windowsBefore);
  assert.deepEqual(opened.filter(u => /export\.html|export-host/.test(u)), []);
  await new Promise(r => setTimeout(r, 500));
  assert.deepEqual(await sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).then(c => c.length)), 0);
  console.log(JSON.stringify({ case: long ? 'long' : 'short', ms, bytes, frames: probe.nb_frames, durationS: probe.duration, fps15: probe.fps,
    renderFps: +(done.frames * 1000 / ms).toFixed(1), tail: last.toString('hex'), where: path.basename(item.filename) }));

  if (!long) {
    // 2. Cancel from Library with Studio closed, then Retry: the retried job renders and is delivered.
    const studio = await ctx.newPage();
    await studio.goto(origin + 'viewer.html?session=' + id);
    await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    await startExport(studio, { kind: 'video', format: '16x9', skip: false });
    await studio.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
    const second = await studio.evaluate(() => window.__abxLastExport.job);
    await studio.close();
    const library = await ctx.newPage();
    await library.goto(origin + 'library.html');
    await library.waitForSelector(`[data-export-job="${second}"] [data-export-cancel]`, { timeout: 30000 });
    await library.click(`[data-export-job="${second}"] [data-export-cancel]`);
    const cancelled = await settle(sw, second, 60000);
    assert.equal(cancelled.status, 'cancelled');
    await library.waitForSelector(`[data-export-job="${second}"] [data-export-retry]`);
    if (shots) await library.screenshot({ path: path.join(shots, 'library-cancelled.png') });
    const before = (await sw.evaluate(() => chrome.downloads.search({}))).length;
    await library.click(`[data-export-job="${second}"] [data-export-retry]`);
    const retried = await settle(sw, second);
    assert.equal(retried.status, 'done', JSON.stringify(retried));
    assert.equal(retried.attempts, 2);
    assert.equal((await sw.evaluate(() => chrome.downloads.search({}))).length, before + 1);
    const again = await downloaded(sw, 'retried.mp4');
    assert.equal((await stat(again.file)).size, retried.bytes);
    await library.waitForSelector(`[data-export-job="${second}"][data-status="done"]`);
    if (shots) await library.screenshot({ path: path.join(shots, 'library-done.png') });
    console.log(JSON.stringify({ case: 'cancel-retry', bytes: retried.bytes, frames: retried.frames }));
  }
  if (!long) {
    // 3. Offview Cloud paired (status stubbed in the pages; nothing is uploaded): Studio stays open and offers the
    // upload review from the kept copy, and Library offers it again after Studio closes.
    await ctx.addInitScript(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (m, ...rest) => (m?.cmd === 'cloud' && m.op === 'status' ? Promise.resolve({ origin: 'https://cloud.example.invalid' }) : send(m, ...rest));
    });
    const studio = await ctx.newPage();
    await studio.goto(origin + 'viewer.html?session=' + id);
    await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    await startExport(studio, { kind: 'video', format: '16x9', skip: false });
    await studio.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
    const third = await studio.evaluate(() => window.__abxLastExport.job);
    const kept = await settle(sw, third);
    assert.equal(kept.status, 'done', JSON.stringify(kept));
    assert.equal(kept.receipt?.timing?.frames, kept.frames);
    await studio.waitForSelector('.xdelivery button:text("Upload to Offview Cloud")', { timeout: 15000 });
    // Studio's card names the file's whole path and offers its folder
    await studio.waitForSelector('.xdelivery button:text("Show in folder")');
    await studio.waitForSelector('.xdelivery button:text("Copy path")');
    assert.equal(await studio.locator('.xdelivery .xsaved-path').innerText(), kept.where);
    assert.match(await studio.locator('.xdelivery b').innerText(), /^Video saved · /);
    if (shots) await studio.screenshot({ path: path.join(shots, 'studio-cloud-receipt.png') });
    await studio.close();
    const library = await ctx.newPage();
    await library.goto(origin + 'library.html');
    await library.click(`[data-export-job="${third}"] [data-export-upload]`);
    await library.waitForSelector('dialog.cloud-review[open] video');
    assert.equal(await library.evaluate(() => document.querySelector('dialog.cloud-review video').src.startsWith('blob:')), true);
    if (shots) await library.screenshot({ path: path.join(shots, 'library-cloud-review.png') });
    await library.click('dialog.cloud-review button:text("Cancel")');
    await library.click(`[data-export-job="${third}"] [data-export-dismiss]`);
    await library.waitForFunction(id => !document.querySelector(`[data-export-job="${id}"]`), third);
    assert.equal(await sw.evaluate(async id => {
      try { await (await (await navigator.storage.getDirectory()).getDirectoryHandle('export-receipts')).getFileHandle(id + '.mp4'); return true; } catch { return false; }
    }, third), false, 'dismissing removes the kept copy');
    console.log(JSON.stringify({ case: 'cloud-receipt', bytes: kept.bytes, frames: kept.frames }));
  }
  await ctx.close();
  if (!long && process.platform === 'linux') await bridgeCase();
} finally {
  await ctx.close().catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

// 3. The bridge is installed: Studio closes, the export lands in OFFVIEW_EXPORT_DIR/videos/<recording>/, no download.
async function bridgeCase() {
  const exportsDir = path.join(dir, 'exports'), profile = path.join(dir, 'bridge-profile'), packaged = path.join(dir, 'package', 'extension');
  const env = { ...process.env, XDG_CONFIG_HOME: dir, OFFVIEW_EXPORT_DIR: exportsDir, OFFVIEW_MEDIA_DIR: path.join(dir, 'media') };
  for (const key of ['OFFVIEW_AGENT_DIR', 'OFFVIEW_SESSION_KEY']) delete env[key];
  await mkdir(profile);
  const tar = execFileSync('npm', ['pack', '--offline', '--silent', '--ignore-scripts', '--pack-destination', dir], { cwd: root, encoding: 'utf8' }).trim();
  execFileSync('tar', ['xf', path.join(dir, tar), '-C', dir]);
  execFileSync(process.execPath, [path.join(dir, 'package', 'agent', 'install.mjs'), '--profile-dir', profile], { env });
  const b = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env, viewport: null, acceptDownloads: true,
    args: ['--disable-extensions-except=' + packaged, '--load-extension=' + packaged, '--window-size=1366,800'] });
  try {
    const sw = b.serviceWorkers()[0] || await b.waitForEvent('serviceworker');
    const origin = new URL('/', sw.url()).href;
    const page = await b.newPage();
    await page.goto(origin + 'settings.html#agent');
    await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
    await page.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected', null, { timeout: 30000 });
    const id = await page.evaluate(async dump => {
      const store = await import('./db.js'), db = await store.openDB();
      try { return await store.importDump(db, dump); } finally { db.close(); }
    }, dump);
    await page.goto(origin + 'viewer.html?session=' + id);
    await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    await startExport(page, { kind: 'video', format: '16x9', skip: false });
    await page.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
    const job = await page.evaluate(() => window.__abxLastExport.job);
    await page.close();
    const done = await settle(sw, job, 300000);
    assert.equal(done.status, 'done', JSON.stringify(done));
    assert.equal(done.delivery, 'bridge-verified');
    const folder = path.join(exportsDir, 'videos', id);
    const [name] = await readdir(folder);
    assert.equal(done.where, path.join(folder, name));
    assert.match(name, new RegExp('-' + job.slice(0, 8) + '\\.mp4$'));
    const bytes = (await stat(done.where)).size;
    assert.equal(bytes, done.bytes);
    assert.equal(ffprobe(done.where).nb_frames, done.frames);
    const last = tail(done.where);
    for (let i = 0; i < last.length; i += 3) assert.ok(last[i + 1] - last[i] > 60, last.toString('hex'));
    assert.equal((await sw.evaluate(() => chrome.downloads.search({}))).length, 0, 'no browser download with the bridge');
    console.log(JSON.stringify({ case: 'bridge', bytes, frames: done.frames, where: path.relative(dir, done.where) }));
  } finally { await b.close(); }
}
