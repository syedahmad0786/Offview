import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>Public releases</title>
    <style>
      :is(.link,.link a:not(:hover)):where([data-theme=dark],[data-theme=dark] *){color:red}
      @layer theme{:root{--banner:#1526b2}}
      body{margin:0}release-note{display:block;background:var(--banner);color:white}
      [role=tabpanel][data-state=inactive]{display:none}
    </style>
    <release-note><div style="background:#ff00ff;height:120px">Not displayed</div></release-note>
    <div role="tabpanel" data-state="inactive" style="background:#ff00ff;height:120px">Inactive example</div>
    <button>Compare versions</button><canvas></canvas>
    <script>
      document.querySelector('release-note').attachShadow({mode:'open'}).innerHTML =
        '<div style="padding:48px;font:40px sans-serif">Current release</div>';
      const g = document.querySelector('canvas').getContext('2d');
      g.fillStyle = '#ff00ff'; g.fillRect(0,0,300,150);
    </script>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'plain-shadow', dumps: [], allowLoopback: true });
try {
  await b.settings.evaluate(() => chrome.storage.local.set({ abxSettings: {
    recordCanvas: true, saveImages: true, openViewerOnStop: false, replayOffline: true,
  } }));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const page = await b.ctx.page(url);
  await poll(() => page.evaluate(() => !!document.querySelector('release-note')?.shadowRoot), 'shadow host ready');
  const tab = await b.settings.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u).id, url);
  await b.settings.activate();
  for (const height of [720, 48]) {
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height, deviceScaleFactor: 1, mobile: false });
    await poll(() => page.evaluate(h => document.hidden && innerHeight === h, height), 'hidden viewport');
    const cli = (...args) => b.cli('--session-key', `releases-${height}`, ...args, { timeout: 120000 });
    assert.equal((await cliHeld(b, `releases-${height}`, cli, tab)).recording, true);
    await wait(800);
    await page.evaluate(() => document.querySelector('button').click());
    await cli('say', 'Compared releases.', '--kind', 'result');
    await wait(620);
    const { walkthrough: w } = await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
    if (height === 48) {
      assert.equal(w.status, 'failed');
      assert.equal(w.error.frameReason, 'viewport');
      assert.deepEqual((await cli('job', w.jobId)).error, w.error);
      assert.ok(!w.video && !w.sop && !w.sidecar);
      continue;
    }
    assert.equal(w.status, 'done', w.error?.message);
    const map = JSON.parse(fs.readFileSync(w.sidecar.path));
    assert.deepEqual([map.cards, map.omitted, map.held || []], [[], [], []]);
    assert.equal(map.clips[0].outFromMs, 0);
    assert.match(fs.readFileSync(w.sop.path, 'utf8'), /Compared releases\./);
    for (const file of [w.video, w.sidecar, w.sop]) assert.equal(createHash('sha256').update(fs.readFileSync(file.path)).digest('hex'), file.sha256);
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', w.video.path, '-frames:v', '1', '-vf', 'scale=160:90', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    let blue = 0, pink = 0;
    for (let i = 0; i < pixels.length; i += 3) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      if (r < 50 && g < 70 && b > 135) blue++;
      if (r > 190 && g < 65 && b > 190) pink++;
    }
    assert.ok(blue > 1400, 'the first picture shows the styled shadow host');
    assert.equal(pink, 0, 'neither the hidden light DOM nor recorded canvas was shown');
  }
  console.log('PASS: protected first picture, paired report and a fail-closed viewport reason');
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
