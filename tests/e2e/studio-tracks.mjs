import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { ffprobe, root } from './export-lib.mjs';

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-tracks-'));
fs.mkdirSync(out, { recursive: true });
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true,
  viewport: { width: 1366, height: 705 }, acceptDownloads: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + 'settings.html');
  const task = makeAgentTask({ seconds: 12, plan: { 1: { start: 0, clicks: [1, 5, 10], every: 3 } } });
  const body = task.chunks[0].events.find(e => e.type === 2).data.node.childNodes[0].childNodes.find(n => n.tagName === 'body');
  body.childNodes.push({ id: 12, type: 2, tagName: 'div', attributes: { style: 'position:absolute;left:560px;top:320px;background:#0850ed;width:160px;height:160px' }, childNodes: [] });
  for (const [ms, color] of [[0, '#00c853'], [3500, '#fa00dc'], [7500, '#00c853']]) {
    task.chunks[0].events.push({ type: 3, timestamp: task.session.startedAt + ms + 5, data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 4, attributes: { style: `min-height:100vh;background:${color}` } }] } });
  }
  task.chunks[0].events.sort((a, b) => a.timestamp - b.timestamp);
  const id = await page.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, task);
  await page.goto(origin + 'viewer.html?session=' + encodeURIComponent(id) + '&t=3000');
  await page.waitForFunction(() => window.__abx?.stage && document.querySelector('#edits'));
  await page.click('#tlToggle');
  await page.waitForFunction(() => document.querySelector('#tlToggle').getAttribute('aria-expanded') === 'true');
  const clips = page.locator('.cut-clip');
  await clips.first().waitFor();
  await page.screenshot({ path: path.join(out, 'tracks.png') });
  assert.equal(await clips.count(), 1);
  await page.focus('#tlView');
  await page.keyboard.press('s');
  assert.equal(await clips.count(), 2);
  await page.keyboard.press('Backspace');
  const current = () => page.evaluate(() => window.__abx.T - window.__abx.model.start);
  const afterDelete = await current();
  await page.keyboard.press('Home');
  await page.keyboard.press('k');
  await page.waitForFunction(() => !window.__abx.playing, null, { timeout: 5000 });
  const afterPlayback = await current();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+s');
  assert.equal(await clips.count(), 3);
  await clips.nth(1).click();
  await page.keyboard.press('Backspace');
  assert.equal(await clips.count(), 2);
  assert.equal(await page.textContent('.cut-duration'), 'Cut 0:07.0');
  assert.equal(await page.textContent('.cut-gap'), 'Cut 0:05');
  assert.equal(await page.textContent('#export .lbl'), 'Export original');
  await page.keyboard.press('Control+z');
  assert.equal(await clips.count(), 3);
  await page.keyboard.press('Control+Shift+z');
  assert.equal(await clips.count(), 2);
  const edge = await clips.last().locator('[data-edge="from"]').boundingBox();
  const width = (await page.locator('#tlView').boundingBox()).width;
  await page.mouse.move(edge.x + 5, edge.y + 6);
  await page.mouse.down();
  const second = width * 1000 / await page.evaluate(() => window.__abx.model.end - window.__abx.model.start);
  await page.mouse.move(edge.x + 5 + second, edge.y + 6, { steps: 5 });
  await page.mouse.up();
  assert.match(await page.textContent('.cut-duration'), /^Cut 0:0(5\.9|6\.0)$/);
  await page.keyboard.press('Control+z');
  assert.equal(await page.textContent('.cut-duration'), 'Cut 0:07.0');
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('k');
  await page.waitForFunction(() => window.__abx.T - window.__abx.model.start >= 8000, null, { timeout: 3000 });
  await page.keyboard.press('k');
  await page.mouse.move(12, 12);
  await page.waitForSelector('#toasts .toast', { state: 'hidden' });
  await page.screenshot({ path: path.join(out, 'middle-cut.png') });
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('z');
  const chip = page.locator('.cut-zooms [data-zoom]');
  assert.equal(await chip.textContent(), '1.6×');
  assert.ok(await page.locator('#insStyle [data-depth]').isVisible());
  await page.click('#insTabSteps');
  await chip.click();
  for (const [field, value] of [['depth', '2'], ['duration', '1']]) {
    const input = page.locator(`#insStyle [data-${field}]`);
    await input.fill(value);
    await input.press('Tab');
  }
  assert.equal(await chip.textContent(), '2×');
  assert.match(await chip.getAttribute('title'), /0:08\.0 to 0:09\.0/);
  await chip.click();
  await page.keyboard.press('Backspace');
  assert.equal(await chip.count(), 0);
  await page.keyboard.press('Control+z');
  assert.equal(await chip.textContent(), '2×');
  await page.mouse.move(12, 12);
  await page.waitForFunction(() => {
    const s = window.__abx.stage, t = s.tiles.get(s.mainId);
    const fit = Math.min(t.screen.clientWidth / t.vw, t.screen.clientHeight / t.vh);
    return Math.abs(new DOMMatrix(getComputedStyle(t.cam).transform).a / fit - 2) < 0.01;
  });
  await page.waitForSelector('#toasts .toast', { state: 'hidden' });
  assert.ok((await page.locator('#export .lbl').boundingBox()).width > 1, 'Export original stays readable while editing a zoom');
  await page.screenshot({ path: path.join(out, 'zoom.png') });
  await page.click('.cut-bar [data-save]');
  await page.waitForSelector('#editsDetail .ve-clip', { timeout: 15000 });
  assert.match(await page.textContent('.ve-main'), /Timeline cut.*saved by you/);
  const saved = await page.evaluate(async id => chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'describe', id, version: 1 }), id);
  assert.deepEqual(saved.clips.map(c => [c.srcFromMs, c.srcToMs]), [[0, 3000], [8000, 12000]]);
  const downloads = fs.mkdtempSync(path.join(out, 'downloads-'));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(downloads), eventsEnabled: true });
  await page.click('#editsDetail [data-act="export"]');
  await page.waitForFunction(() => /downloads/.test(document.querySelector('.ve-job')?.textContent) || document.querySelector('.ve-job.ve-bad'), null, { timeout: 120000 });
  assert.match(await page.textContent('.ve-job'), /downloads/);
  for (let i = 0; i < 100 && !fs.readdirSync(downloads).some(f => f.endsWith('.mp4')); i++) await delay(100);
  const movie = path.join(downloads, fs.readdirSync(downloads).find(f => f.endsWith('.mp4')));
  const video = ffprobe(movie);
  assert.equal(video.nb_frames, 105);
  assert.equal(video.duration, 7);
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', movie, '-vf', 'scale=64:36:flags=neighbor,format=rgb24', '-f', 'rawvideo', '-']);
  assert.equal(rgb.length, 105 * 64 * 36 * 3);
  let pink = 0, green = 0;
  const blue = Array(video.nb_frames).fill(0);
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] > 220 && rgb[i + 1] < 30 && rgb[i + 2] > 190) pink++;
    if (rgb[i] < 30 && rgb[i + 1] > 170 && rgb[i + 2] > 50 && rgb[i + 2] < 120) green++;
    if (rgb[i] < 40 && rgb[i + 1] < 120 && rgb[i + 2] > 200) blue[Math.floor(i / (64 * 36 * 3))]++;
  }
  assert.equal(pink, 0);
  assert.ok(green > 1000);
  const enlarged = blue.flatMap((n, i) => n > 2.5 * blue[96] ? [i] : []);
  assert.ok(blue[96] > 0);
  assert.deepEqual(enlarged, Array.from({ length: 15 }, (_, i) => 45 + i));
  await page.reload();
  await page.waitForSelector('.cut-clip');
  assert.equal(await page.textContent('.cut-duration'), 'Cut 0:12.0');
  assert.equal(await clips.count(), 1);
  await page.evaluate(() => document.querySelector('#edits').click());
  await page.waitForSelector('.ve-main');
  assert.match(await page.textContent('.ve-main'), /Timeline cut.*saved by you/);
  const unavailable = [];
  for (const flag of ['recordCanvas', 'saveImages']) {
    const special = await page.evaluate(async ({ task, flag }) => {
      const { openDB, importDump, get, put } = await import('/db.js'), db = await openDB();
      try {
        const id = await importDump(db, task);
        const session = await get(db, 'sessions', id);
        await put(db, 'sessions', { ...session, settings: { [flag]: true } });
        return id;
      } finally { db.close(); }
    }, { task, flag });
    await page.goto(origin + 'viewer.html?session=' + encodeURIComponent(special) + '&t=3000');
    await page.waitForFunction(() => window.__abx?.edits);
    await page.focus('#tlView');
    await page.keyboard.press('s');
    unavailable.push({ flag, cuts: await page.locator('.cut-bar').count() });
    await page.click('#export');
    await page.waitForSelector('#insExport [data-go]:enabled');
  }
  console.log({ afterDelete, afterPlayback, unavailable });
  assert.equal(afterDelete, 2999);
  assert.equal(afterPlayback, 2999);
  // canvas capture keeps the cut controls away; saved pictures and fonts do not
  assert.deepEqual(unavailable.map(x => [x.flag, x.cuts > 0]), [['recordCanvas', false], ['saveImages', true]]);
  assert.deepEqual(errors, []);
  console.log({ video, clips: saved.clips.length, original: 12000, pink, green, zoomed: blue[50], normal: blue[96], errors });
} finally { await ctx.close(); }
