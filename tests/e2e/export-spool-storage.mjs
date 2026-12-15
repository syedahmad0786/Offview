import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ffprobe } from './export-lib.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-spool-storage-'));
const extension = fileURLToPath(new URL('../../extension', import.meta.url));
const ctx = await chromium.launchPersistentContext(path.join(work, 'profile'), {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(new URL('/export.html', sw.url()).href);
  const result = await page.evaluate(async () => {
    const { detachVideoOutput, openVideoSpool, openAvcSpool, MAX_VIDEO_WRITE } = await import('/core/video-spool.js');
    const { SPOOL_DIRECTORY, sweepVideoSpools } = await import('/core/video-spool-files.js');
    const key = 'a'.repeat(64), codec = 'b'.repeat(64);
    const bytes = (...data) => Uint8Array.from(data).buffer;
    const lists = { names: ['Fixture name'], self: [] };
    const frames = 160;
    let spool = await openVideoSpool(key, frames);
    const pending = spool.append(bytes(1, 2), { frame: 60, sequence: 1, codec, privacy: lists });
    const queueBusy = await Promise.resolve().then(() => spool.append(bytes(9)))
      .then(() => false, (e) => e.message.includes('not ready'));
    await pending;
    await spool.append(bytes(99), { frame: 61, sequence: 2, codec });
    const conflict = await openVideoSpool(key, frames).then(() => false, (e) => e.message.includes('already running'));
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(SPOOL_DIRECTORY);
    const old = Date.now() + 25 * 60 * 60 * 1000;
    await sweepVideoSpools(dir, old);
    const activeKept = !!await dir.getFileHandle(key + '.json');
    spool.close();
    spool = await openVideoSpool(key, frames);
    const recovered = { frame: spool.next, sequence: spool.sequence, lists: spool.privacy };
    await spool.append(bytes(3), { frame: 61, sequence: 2, codec });
    const file = await spool.finish('video/mp4');
    const truncated = [...new Uint8Array(await file.arrayBuffer())];
    await sweepVideoSpools(dir, old);
    const expired = [];
    for await (const [name] of dir) expired.push(name);

    spool = await openVideoSpool(key, frames);
    await spool.append(bytes(1, 2), { frame: 60, sequence: 1, codec, privacy: lists });
    await spool.append(bytes(3, 4), { frame: 120, sequence: 2, codec, privacy: lists });
    spool.close();
    const manifest = await (await dir.getFileHandle(key + '.json')).getFile();
    const saved = JSON.parse(await manifest.text());
    const lengthHandle = await dir.getFileHandle(saved.name + '.lengths');
    const lengths = await lengthHandle.createWritable();
    await lengths.write(bytes(0, 0, 0, 1, 0, 0, 0, 3));
    await lengths.close();
    const invalidLengths = await openVideoSpool(key, frames).then(() => null, (e) => e.name);
    spool = await openVideoSpool(null, frames);
    const quota = await spool.append(new Blob([new Uint8Array(MAX_VIDEO_WRITE + 1)]))
      .then(() => null, (e) => e.name);
    await spool.discard();
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    canvas.getContext('2d').fillRect(0, 0, 640, 360);
    spool = await openVideoSpool(key, frames);
    const cfg = { codec: 'avc1.640028', width: 640, height: 360, framerate: 15, bitrate: 500000, avc: { format: 'avc' } };
    const wait = (p) => p.then(() => true);
    const sink = openAvcSpool({ spool, cfg, canvas, fps: 15, wait, encodeMs: 8000, finishMs: 30000, privacyState: () => lists });
    const cadence = [];
    for (let i = 0; i < frames; i++) if (await sink.add(i, i > 0)) cadence.push(i + 1);
    const video = await sink.finish();
    const detached = await detachVideoOutput(video);
    await sink.discard();
    const originalUnavailable = await video.slice(0, 1).arrayBuffer().then(() => false, () => true);
    const output = [...new Uint8Array(await detached.arrayBuffer())];
    const player = document.createElement('video');
    const src = URL.createObjectURL(detached);
    const event = (name) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${name}`)), 5000);
      player.addEventListener(name, () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    const metadata = event('loadedmetadata');
    player.src = src;
    await metadata;
    const seeked = event('seeked');
    player.currentTime = 10.25;
    await seeked;
    const seek = { time: player.currentTime, duration: player.duration };
    player.removeAttribute('src');
    player.load();
    URL.revokeObjectURL(src);
    return { truncated, expired, output, quota, conflict, activeKept, queueBusy, recovered, cadence, seek, invalidLengths, originalUnavailable };
  });
  assert.equal(result.conflict, true);
  assert.equal(result.activeKept, true);
  assert.equal(result.queueBusy, true);
  assert.deepEqual(result.expired, []);
  assert.deepEqual(result.truncated, [1, 2, 3]);
  assert.deepEqual(result.recovered, { frame: 60, sequence: 1, lists: { names: ['Fixture name'], self: [] } });
  assert.equal(result.quota, 'QuotaExceededError');
  assert.equal(result.invalidLengths, 'DataError');
  assert.equal(result.originalUnavailable, true, 'Chromium must read and seek the detached Blob even when OPFS can no longer read the original');
  assert.deepEqual(result.cadence, [150]);
  assert.equal(result.seek.time, 10.25);
  assert(Math.abs(result.seek.duration - 160 / 15) < 0.01);
  const output = path.join(work, 'static.mp4');
  fs.writeFileSync(output, Uint8Array.from(result.output));
  const { fps, nb_frames, duration } = ffprobe(output);
  assert.equal(fps, 15);
  assert.equal(nb_frames, 160);
  assert(Math.abs(duration - 160 / 15) < 0.01);
  console.log(JSON.stringify({ recoveredFrame: result.recovered.frame, quota: result.quota, activeJobProtected: true,
    dirtyTailTruncated: true, expiredFiles: result.expired.length, staticCheckpoint: result.cadence[0], bytes: result.output.length, fps, nb_frames, duration }));
} finally {
  await ctx.close();
  fs.rmSync(work, { recursive: true, force: true });
}
