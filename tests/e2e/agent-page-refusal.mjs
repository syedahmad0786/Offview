import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>Local catalog</title>
    <body style="background:#1526b2;color:white"><h1>Current editions</h1>
    <button onclick="document.body.style.background='#037c42'">Compare</button>
    ${req.url === '/large' ? '<div>'.repeat(405) + 'Nested row' + '</div>'.repeat(405) : ''}`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'page-refusal', dumps: [], allowLoopback: true });
try {
  await b.settings.evaluate(() => chrome.storage.local.set({ abxSettings: {
    saveImages: true, recordCanvas: true, openViewerOnStop: false, replayOffline: true,
  } }));
  for (const [path, height, reason] of [['short', 48, 'viewport'], ['large', 720, 'snapshot_limit'], ['ordinary', 720, null]]) {
    const url = `http://127.0.0.1:${server.address().port}/${path}`;
    const page = await b.ctx.page(url);
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height, deviceScaleFactor: 1, mobile: false });
    await poll(() => page.evaluate(h => innerHeight === h && !!document.querySelector('button'), height), 'catalog viewport');
    const id = await b.settings.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u).id, url);
    const cli = (...args) => b.cli('--session-key', 'catalog-' + path, ...args);
    assert.equal((await cliHeld(b, 'catalog-' + path, cli, id)).recording, true);
    await wait(950);
    await page.evaluate(() => document.querySelector('button').click());
    await wait(950);
    const stop = await cli('stop', '--export', 'walkthrough');
    assert.equal(stop.recording, false);
    const w = stop.walkthrough;
    if (reason) {
      assert.equal(w.status, 'failed');
      assert.equal(w.error.code, 'export_failed');
      assert.equal(w.error.omittedFrames, Math.floor(w.error.clipFrames / 2) + 1);
      assert.deepEqual(w.error.omissionCounts, { [reason]: w.error.omittedFrames });
      assert.deepEqual((await cli('job', w.jobId)).error, w.error);
      assert.ok(!w.video && !w.sop && !w.sidecar);
      assert.ok(!existsSync(b.mediaDir) || !readdirSync(b.mediaDir, { recursive: true }).some(f => /\.(mp4|json|md)$/.test(f)));
    } else {
      assert.equal(w.status, 'done');
      assert.deepEqual(w.omitted, []);
      assert.ok(!w.error && !w.omissionCounts);
      assert.ok(existsSync(w.video.path) && existsSync(w.sidecar.path) && existsSync(w.sop.path));
      const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', w.video.path, '-vf', 'scale=64:36',
        '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
      const stride = 64 * 36 * 3;
      assert.equal(pixels.length, w.video.frames * stride);
      const colors = Array.from({ length: w.video.frames }, (_, i) => pixels.subarray(i * stride + 3552, i * stride + 3555));
      const blue = colors.findIndex(([r, g, b]) => b > 140 && r < 60 && g < 80);
      assert.ok(blue >= 0 && colors.findIndex(([r, g, b]) => r < 50 && g > 90 && b < 95) > blue);
    }
    console.log('PASS', path, w.error?.omissionCounts || w.video.frames);
  }
} finally {
  await b.close();
  server.close();
  rmSync(b.dir, { recursive: true, force: true });
}
