import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { finishExport } from './export-lib.mjs';

const rig = await createRig();
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-paint-'));
const foreign = rig.base.replace('localhost', '127.0.0.1') + '/foreign.svg';
const pageHtml = `<!doctype html><title>Paint</title>
  <style>body{background:white}canvas{margin-right:10px}</style>
  <h1>Charts</h1><img hidden src="${foreign}">
  <canvas id="dirty"></canvas><canvas id="chart"></canvas><canvas id="gl"></canvas>
  <div hidden>${'<canvas width="2" height="2"></canvas>'.repeat(68)}</div>
  <canvas id="late"></canvas>
  <script>
  const context = id => document.getElementById(id).getContext('2d');
  const gpu = document.getElementById('gl').getContext('webgl', { preserveDrawingBuffer: true });
  const fill = (id, color) => {
    const g = context(id); g.fillStyle = color; g.fillRect(0, 0, 300, 150);
  };
  window.paint = changed => {
    fill('chart', changed ? 'orange' : 'cyan');
    if (changed) fill('late', 'blue');
    gpu.clearColor(changed ? 1 : 0, changed ? 0 : 1, changed ? 1 : 0, 1);
    gpu.clear(gpu.COLOR_BUFFER_BIT);
  };
  onload = () => {
    context('dirty').drawImage(document.querySelector('img'), 0, 0, 300, 150);
    paint(false);
  };
  </script>`;

function pixels(file) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=320:180', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
    { maxBuffer: 64 << 20 });
  const stride = 320 * 180 * 3, runs = [];
  for (let frame = 0; frame < raw.length; frame += stride) {
    const colors = [0, 0, 0, 0, 0, 0];
    for (let i = frame; i < frame + stride; i += 3) {
      const r = raw[i], g = raw[i + 1], b = raw[i + 2];
      if (r < 45 && g > 210 && b > 210) colors[0]++;
      if (r < 45 && g > 210 && b < 45) colors[1]++;
      if (r > 210 && g > 135 && g < 195 && b < 45) colors[2]++;
      if (r > 210 && g < 45 && b > 210) colors[3]++;
      if (r < 45 && g < 45 && b > 210) colors[4]++;
      if (r > 210 && g < 45 && b < 45) colors[5]++;
    }
    const state = colors.map(n => Number(n > 80)).join('');
    if (runs.at(-1)?.state !== state) runs.push({ state, frame: frame / stride });
  }
  return runs;
}

try {
  await rig.browser.route(foreign, route => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150"><rect width="300" height="150" fill="red"/></svg>' }));
  await rig.browser.route(rig.base + '/charts', route => route.fulfill({ contentType: 'text/html', body: pageHtml }));
  await rig.control.evaluate(() => chrome.storage.local.set({ abxSettings: { recordCanvas: true, fidelity: 1, saveImages: false, openViewerOnStop: false } }));
  const { page, id } = await rig.record('/charts');
  assert.equal(await page.evaluate(() => {
    try { document.getElementById('dirty').toDataURL(); } catch (e) { return e.name; }
  }), 'SecurityError');
  await sleep(4500);
  const changed = await page.evaluate(() => { paint(true); return Date.now(); });
  await sleep(3400);
  const at = Date.now();
  await sleep(400);
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.catalog(id))?.file, 'sealed recording', 60000);
  const stored = await rig.data(id);
  const events = JSON.parse(stored.text).flatMap(c => c.events);
  assert.equal(stored.rows.tabs[0].assetsMissing, 1);
  assert.equal(events.filter(e => e.type === 2).length, 1);
  const updates = events.filter(e => e.type === 3 && e.data.source === 0 && e.timestamp >= changed && e.timestamp <= at)
    .flatMap(e => e.data.attributes.filter(a => a.attributes.rr_dataURL));
  assert.equal(new Set(updates.map(a => a.id)).size, 3);
  await rig.restart();
  const studio = await rig.browser.newPage();
  await studio.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
  await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const frame = studio.locator('.tile-cam iframe').first();
  for (const [t, state] of [[at, '001110'], [changed - 1000, '110000'], [at, '001110']]) {
    await studio.evaluate(ts => window.__abx.tl.cb.onSeek(ts, false), t);
    await sleep(450);
    const png = path.join(out, 'preview.png');
    await frame.screenshot({ path: png });
    assert.deepEqual(pixels(png), [{ state, frame: 0 }]);
  }
  await studio.click('#export');
  await studio.click('#insExport [data-kind=video]');
  await studio.click('#insExport [data-presentation=plain]');
  assert.ok(await studio.locator('#insExport [data-go]').isEnabled());
  studio.once('download', d => { studio.__abxDownload = d; });
  await studio.click('#insExport [data-go]');
  const { file, info } = await finishExport(studio, out, Date.now(), { timeoutMs: 90000 });
  assert.equal(info?.status, 'done', info?.message);
  const runs = pixels(file);
  console.log({ frames: info.frames, runs });
  assert.equal(runs[0].state, '110000');
  assert.equal(runs.at(-1).state, '001110');
  assert.ok(runs.every(r => r.state.endsWith('0')));
  assert.ok(info.frames - runs.at(-1).frame >= 10);
  console.log('PASS: a tainted chart leaves the page intact; quiet 2D, WebGL and late paints survive restart, backward seek and Plain video');
} finally {
  await rig.close();
  await fs.rm(out, { recursive: true, force: true });
}
