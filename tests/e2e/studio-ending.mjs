import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { browserEnding } from '../fixtures/browser-ending.mjs';
import { ffprobe, finishExport, root, startExport, unfoldExport } from './export-lib.mjs';

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-ending-'));
fs.mkdirSync(out, { recursive: true });
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, acceptDownloads: true,
  viewport: null, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1600,950', '--force-device-scale-factor=1'] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const page = await ctx.newPage(), errors = [];
  await page.addInitScript(() => { window.__abxExportInStudio = true; });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + 'settings.html');
  const [id, immediate] = await page.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try {
      const id = await importDump(db, dump);
      dump.session.id = 'immediate-stop';
      dump.session.endedAt = dump.chunks.at(-1).t1;
      dump.steps = dump.steps.filter(s => s.ts <= dump.session.endedAt);
      return [id, await importDump(db, dump)];
    } finally { db.close(); }
  }, browserEnding());
  const viewer = `${origin}viewer.html?session=${id}`;
  const open = async ms => {
    await page.goto(`${viewer}&t=${ms}`);
    await page.waitForFunction(() => window.__abx?.stage && document.querySelector('#edits'));
    await page.bringToFront();
  };
  await open(900);
  const clock = await page.evaluate(() => {
    const { start, end, chat, steps } = window.__abx.model;
    return { end: end - start, chat: chat.map(m => m.ts - start), clicks: steps.filter(s => s.kind === 'click').map(s => s.ts - start) };
  });
  console.log(clock);
  const samples = {};
  const pixels = (file, filter) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', filter, '-f', 'rawvideo', '-'], { maxBuffer: 32 << 20 });
  // Where the last click is in each picture. A saved cut has no conversation beside the page, so the page stands elsewhere.
  const CLICK = { wide: [363, 846], tall: [206, 1080], cut: [645, 843] };
  function decode(name, at = CLICK.wide) {
    const file = path.join(out, `${name}.mp4`);
    const { codec, fps, nb_frames, width, height } = ffprobe(file);
    assert.equal(codec, 'h264');
    assert.equal(fps, 15);
    const rgb = pixels(file, 'scale=96:96,format=rgb24');
    assert.equal(rgb.length, nb_frames * 96 * 96 * 3);
    const released = Array(nb_frames).fill(0);
    for (let i = 0; i < rgb.length; i += 3) {
      if (rgb[i] < 45 && rgb[i + 1] > 100 && rgb[i + 2] > 70) released[Math.floor(i / (96 * 96 * 3))]++;
    }
    const [x, y] = at;
    const button = pixels(file, `crop=100:100:${x - 50}:${y - 50},format=rgb24`);
    const ring = Array(nb_frames).fill(0);
    for (let i = 0; i < button.length; i += 3) {
      const r = button[i], g = button[i + 1], b = button[i + 2];
      if (r > 135 && g < 130 && r - g > 42 && r - b > 60) ring[Math.floor(i / 30000)]++;
    }
    const click = ring.findIndex((n, i) => i >= 94 && n > 80);
    const confirmed = released.map(n => n > 80);
    samples[name] = { confirmed, click };
    console.log(name, { width, height, frames: nb_frames, click, firstReleased: confirmed.indexOf(true), released: confirmed.filter(Boolean).length });
  }
  async function video(name, format, range) {
    const t = await startExport(page, { kind: 'video', format, cut: 'full', range, fps: 15, captions: false, camera: false, trail: false });
    const { file, info } = await finishExport(page, out, t, { timeoutMs: 120000 });
    assert.equal(info?.status, 'done', JSON.stringify(info));
    fs.renameSync(file, path.join(out, `${name}.mp4`));
    decode(name, format === '9x16' ? CLICK.tall : CLICK.wide);
    await page.bringToFront();
  }
  for (const format of ['16x9', '9x16']) await video(format, format);
  const selection = await page.evaluate(() => {
    const { start, playStart, end } = window.__abx.model;
    return { from: (start - playStart) / (end - playStart), to: (start + 7250 - playStart) / (end - playStart) };
  });
  await video('selection', '16x9', selection);
  await page.goto(`${origin}viewer.html?session=${immediate}`);
  await page.waitForFunction(() => window.__abx?.stage);
  await video('immediate', '16x9');
  await open(900);
  await page.click('#export');
  await page.click('[data-fmt="16x9"]');
  await page.click('[data-length="full"]');
  await unfoldExport(page);
  const lastTab = await page.evaluate(() => window.__abx.model.tabs.findIndex(t => t.tabId === 2));
  await page.locator(`[data-scene-tab="${lastTab}"]`).uncheck();
  const download = page.waitForEvent('download', { timeout: 120000 });
  await page.click('[data-go]');
  await (await download).saveAs(path.join(out, 'hidden.mp4'));
  decode('hidden');
  assert.equal(samples.hidden.confirmed.includes(true), false);
  assert.equal(samples.hidden.click, -1);
  assert.equal(samples.hidden.confirmed.length, 161); // 8691 ms, and two seconds in which the last message stands
  const cdp = await ctx.newCDPSession(page);
  async function history(name, version) {
    await page.goto(`${viewer}&edit=${version}`);
    await page.waitForSelector(`[data-version="${version}"] #editsDetail .ve-clip`);
    const downloads = fs.mkdtempSync(path.join(out, 'downloads-'));
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(downloads), eventsEnabled: true });
    await page.click('#editsDetail [data-act="export"]');
    await page.waitForFunction(() => /downloads/.test(document.querySelector('.ve-job')?.textContent) || document.querySelector('.ve-job.ve-bad'), null, { timeout: 120000 });
    assert.match(await page.textContent('.ve-job'), /downloads/);
    const movie = () => fs.readdirSync(downloads).find(f => f.endsWith('.mp4'));
    for (let i = 0; i < 100 && !movie(); i++) await delay(100);
    fs.renameSync(path.join(downloads, movie()), path.join(out, `${name}.mp4`));
    decode(name, CLICK.cut);
  }
  for (const [name, ms] of [['cut', 900], ['trim', 7250]]) {
    await open(ms);
    if (await page.getAttribute('#tlToggle', 'aria-expanded') !== 'true') await page.click('#tlToggle');
    await page.waitForSelector('.cut-clip');
    await page.focus('#tlView');
    await page.keyboard.press('s');
    if (name === 'cut') await page.click('[data-clip="0"]');
    await page.click('.cut-bar [data-remove]');
    if (name === 'cut') await page.click('.cut-bar [data-add-zoom]');
    await page.click('.cut-bar [data-save]');
    await page.waitForSelector('#editsDetail .ve-clip');
    await history(name, name === 'cut' ? 1 : 2);
  }
  assert.deepEqual(clock.chat.slice(-2), [8454, 8691]);
  assert.deepEqual(clock.clicks, [1911, 4024, 5325, 7411]);
  assert.equal(samples.selection.confirmed.length, 109);
  assert.equal(samples.selection.confirmed.includes(true), false);
  assert.equal(samples.selection.click, -1);
  assert.equal(samples.immediate.confirmed.indexOf(true), 112);
  assert.ok(samples.immediate.confirmed.slice(-15).every(Boolean));
  for (const [format, region] of [['16x9', '430:330:1416:220'], ['9x16', '460:160:548:1500']]) {
    const rail = pixels(path.join(out, `${format}.mp4`), `crop=${region},format=gray`);
    const stride = rail.length / samples[format].confirmed.length;
    const changed = (a, b, other = rail) => {
      let n = 0;
      for (let i = 0; i < stride; i++) if (Math.abs(rail[a * stride + i] - other[b * stride + i]) > 35) n++;
      return n;
    };
    for (let i = 102; i <= 126; i++) assert.ok(changed(102, i) < 200, `no early chat at frame ${i}`);
    assert.ok(changed(126, 129) > 1000 && changed(130, 136) > 1000, `${format}: two separate messages after the click`);
    if (format === '16x9') {
      const selected = pixels(path.join(out, 'selection.mp4'), `crop=${region},format=gray`);
      assert.ok(changed(102, 108, selected) < 200, 'no messages from beyond the selection');
      const hidden = pixels(path.join(out, 'hidden.mp4'), `crop=${region},format=gray`);
      for (const i of [126, 127, 130, 131, 153, 160]) assert.ok(changed(i, i, hidden) < 200, `same chat with the final tab hidden at frame ${i}`);
    }
  }
  const legacy = await page.evaluate(async id => {
    const { openMediaDB, saveEdit, getEdit } = await import('/core/media-db.js');
    const db = await openMediaDB();
    try {
      const { edit, by, summary } = await getEdit(db, id, 1);
      edit.segments.at(-1).to = 7412;
      return await saveEdit(db, id, { edit, by, summary, at: Date.now(), label: 'Timeline cut' });
    } finally { db.close(); }
  }, id);
  await history('legacy', legacy.version);
  const exactTrim = await page.evaluate(({ id, edit }) => chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'timeline-edit',
    id, segments: edit.segments, hidden: [], zoom: edit.zoom }), { id, edit: legacy.edit });
  assert.notEqual(exactTrim.version, legacy.version);
  await history('exact-trim', exactTrim.version);
  for (const name of ['16x9', '9x16', 'cut', 'legacy']) {
    const { confirmed, click } = samples[name];
    const first = confirmed.indexOf(true);
    assert.equal(first, name.includes('x') ? 112 : 98, name);
    assert.equal(click, first, `${name}: the recorded click appears with the new status`);
    assert.ok(confirmed.length - first >= 15 && confirmed.slice(first).every(Boolean), `${name}: at least one second of confirmation`);
  }
  for (const name of ['trim', 'exact-trim']) assert.equal(samples[name].confirmed.includes(true), false);
  assert.equal(samples.trim.click, -1);
  assert.deepEqual(errors, []);
} finally { await ctx.close(); }
