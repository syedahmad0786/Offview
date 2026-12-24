import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { cleanFileName, cleanIndex } from '../../extension/core/clean-export.js';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'clean-review-'));
const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, viewport: { width: 1600, height: 900 },
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
});

async function fixture(recording, startedAt, count, fps = 15) {
  const dir = path.join(tmp, recording);
  await mkdir(dir);
  const files = [];
  for (let i = 0; i < count; i++) {
    const file = cleanFileName(i, { kind: 'page' });
    const from = startedAt + i * 83;
    files.push({ kind: 'page', file, lane: i + 1, tabId: i, from, to: from + 7000, frames: 7 * fps });
    await copyFile(tmp + '/counter.mp4', path.join(dir, file));
  }
  await writeFile(path.join(dir, 'index.json'), cleanIndex({ recording, startedAt, files, pageBlur: 'on', fps, width: 1920, height: 1080 }));
  return dir;
}

try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (/^https?:/.test(r.url())) errors.push('network request'); });
  await page.goto(new URL('clean-review.html', worker.url()).href);
  const inputs = page.locator('input'), play = page.locator('#play'), status = page.locator('#status');
  const shots = process.env.SHOTS;
  if (shots) {
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: shots + '/setup.png' });
  }
  const select = async (i, dir) => {
    await page.bringToFront();
    await inputs.nth(i).setInputFiles(dir, { timeout: 5000 });
    await page.waitForFunction(i => !document.querySelectorAll('.folder button')[i].disabled, i);
  };
  if (process.argv[2]) {
    await select(0, path.resolve(process.argv[2]));
    await select(1, path.resolve(process.argv[3]));
  } else {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=0x20334a:s=1920x1080:r=15:d=7',
      '-vf', 'drawtext=text=Frame %{n}:fontsize=130:x=600:y=460:fontcolor=white', '-c:v', 'libx264', '-preset', 'veryfast', '-g', '15', tmp + '/counter.mp4']);
    const a = await fixture('first', 0, 8), b = await fixture('second', 901, 10);
    await select(0, a);
    await select(1, await fixture('late', 9000, 8));
    await page.click('#open');
    assert.match(await status.innerText(), /overlap/);
    const broken = await fixture('broken', 101, 7);
    await writeFile(path.join(broken, 'lane-03-page.mp4'), 'not a video');
    await select(1, broken);
    await page.click('#open');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Could not load'));
    assert.equal(await page.locator('video').count(), 0);
    await select(1, b);
  }
  await page.click('#open');
  await page.waitForFunction(() => !document.querySelector('#controls').hidden || !document.querySelector('#setup').hidden);
  assert.equal(await status.innerText(), '');
  assert.equal(await page.locator('video').count(), 18);
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), true);
  if (shots) {
    await page.waitForTimeout(400);
    await page.screenshot({ path: shots + '/aligned.png' });
  }
  await page.evaluate(() => {
    window.samples = Array.from(document.querySelectorAll('video'), v => {
      const samples = [];
      function frame(_, { mediaTime }) { samples.push(mediaTime); v.requestVideoFrameCallback(frame); }
      v.requestVideoFrameCallback(frame);
      return samples;
    });
  });
  await play.click();
  await page.waitForTimeout(2000);
  const counts = await page.evaluate(() => samples.map(s => new Set(s).size));
  console.log({ counts, quality: await page.innerText('#quality'), status: await status.innerText() });
  assert.ok(counts.every(c => c >= 15));
  assert.equal(await play.innerText(), 'Pause');
  await play.click();
  const paused = () => page.evaluate(() => [...document.querySelectorAll('video')].every(v => v.paused));
  assert.ok(await paused());
  await play.click();
  await page.waitForFunction(() => document.querySelector('#play').textContent === 'Pause');
  await page.waitForTimeout(350);
  console.log('Resume', await status.innerText(), await page.innerText('#quality'));
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
  });
  assert.match(await status.innerText(), /hidden/);
  assert.ok(await paused());
  await page.bringToFront();
  await play.click();
  await page.waitForFunction(() => document.querySelector('#play').textContent === 'Pause');
  await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('video').pause());
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('stalled'), null, { timeout: 3000 });
  assert.ok(await paused());
  await play.click();
  await page.waitForFunction(() => document.querySelector('#play').textContent === 'Replay', null, { timeout: 15000 });
  assert.ok(await paused());
  assert.deepEqual(errors, []);
  console.log('All pages advanced; pause, simulated hide, stall and network checks passed.');
} finally {
  await ctx.close();
  await rm(tmp, { recursive: true, force: true });
}
