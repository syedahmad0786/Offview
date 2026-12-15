import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { ffprobe, root } from './export-lib.mjs';

const task = makeAgentTask({ seconds: 7.412, plan: { 1: { start: 0, clicks: [1.9, 5.6], every: 9 } } });
const { events } = task.chunks[0];
const start = task.session.startedAt;
Object.assign(events[0].data, { width: 960, height: 864 });
const main = events[1].data.node.childNodes[0].childNodes[1].childNodes[0];
const button = main.childNodes.find(n => n.tagName === 'button');
const style = 'position:absolute;width:188px;height:64px;border:none;background:#1156d9;color:white;font:24px sans-serif;';
button.attributes.style = style + 'left:54px;top:710px';
const clicks = events.filter(e => e.data.source === 2);
Object.assign(clicks[0].data, { x: 148, y: 742 });
Object.assign(clicks[1].data, { x: 854, y: 56 });
events.push({ type: 5, timestamp: start + 1900, data: { tag: 'abx-roi', payload: { x: 28, y: 490, w: 904, h: 338 } } });
events.push({ type: 3, timestamp: start + 4000, data: { source: 0, adds: [], removes: [], texts: [],
  attributes: [{ id: button.id, attributes: { style: style + 'left:760px;top:24px' } }] } });
events.sort((a, b) => a.timestamp - b.timestamp);

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'cut-zoom-'));
fs.mkdirSync(out, { recursive: true });
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true,
  viewport: { width: 1600, height: 1000 }, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, task);
  await page.goto(origin + 'viewer.html?session=' + encodeURIComponent(id) + '&t=900');
  await page.waitForSelector('#insTabHistory');
  if (await page.isChecked('#camera')) await page.click('label:has(#camera)');
  await page.click('#tlToggle');
  await page.click('.cut-bar [data-split]');
  await page.click('[data-clip="0"]');
  await page.click('.cut-bar [data-remove]');
  const seek = ms => page.evaluate(t => window.__abx.tl.cb.onSeek(window.__abx.model.start + t, false), ms);
  const previews = [];
  for (const from of [900, 5250]) {
    if (from !== 900) await seek(from);
    await page.click('.cut-bar [data-add-zoom]');
    assert.equal(await page.inputValue('[data-duration]'), '2');
    await seek(from + 1100);
    await page.waitForFunction(() => {
      const s = window.__abx.stage, t = s.tiles.get(s.mainId);
      return new DOMMatrix(getComputedStyle(t.cam).transform).a > 1.1 * Math.min(t.screen.clientWidth / t.vw, t.screen.clientHeight / t.vh);
    });
    await page.screenshot({ path: path.join(out, `preview-${from}.png`) });
    previews.push(await page.evaluate(id => {
      const s = window.__abx.stage, t = s.tiles.get(s.mainId);
      const m = new DOMMatrix(getComputedStyle(t.cam).transform), r = t.r.getMirror().getNode(id).getBoundingClientRect();
      return m.e + r.left * m.a >= 0 && m.f + r.top * m.a >= 0 &&
        m.e + r.right * m.a <= t.screen.clientWidth && m.f + r.bottom * m.a <= t.screen.clientHeight;
    }, button.id));
  }
  await page.click('.cut-bar [data-save]');
  await page.waitForSelector('#editsDetail .ve-clip');
  await page.reload();
  await page.waitForSelector('.cut-clip');
  assert.equal(await page.locator('[data-zoom]').count(), 0);
  assert.equal(await page.textContent('.cut-duration'), 'Cut 0:07.4');
  await page.click('#insTabHistory');
  await page.click('[data-version="1"] [data-act="show"]');
  const downloads = fs.mkdtempSync(path.join(out, 'downloads-'));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(downloads) });
  await page.click('#editsDetail [data-act="export"]');
  await page.waitForFunction(() => /downloads/.test(document.querySelector('.ve-job')?.textContent) || document.querySelector('.ve-job.ve-bad'), null, { timeout: 120000 });
  assert.match(await page.textContent('.ve-job'), /downloads/);
  const file = () => fs.readdirSync(downloads).find(f => f.endsWith('.mp4'));
  for (let i = 0; i < 100 && !file(); i++) await delay(100);
  const movie = path.join(downloads, file());
  assert.equal(ffprobe(movie).nb_frames, 98);
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', movie, '-vf', 'scale=160:90:flags=neighbor,format=rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 5e6 });
  const blue = Array(98).fill(0);
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] < 50 && rgb[i + 1] < 120 && rgb[i + 2] > 180) blue[Math.floor(i / (160 * 90 * 3))]++;
  }
  console.log({ previews, lowerLeft: blue[25], normal: blue[32], upperRight: blue[78], errors });
  assert.deepEqual(previews, [true, true]);
  assert.ok(blue[32] > 50);
  assert.ok(blue[25] > 1.2 * blue[32] && blue[78] > 2 * blue[32]);
  assert.deepEqual(errors, []);
} finally { await ctx.close(); }
