import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { finishExport, startExport } from './export-lib.mjs';

const chart = `<!doctype html><title>Charts</title><body style="font:24px sans-serif">
  <h1>Local charts</h1>
  <canvas width="320" height="180"><span style="background:lime">Canvas unavailable</span></canvas>
  <canvas width="320" height="180" hidden></canvas>
  <div style="width:320px;height:180px;background:magenta"></div>
  <button>Check chart</button>
  <script>for (const c of document.querySelectorAll('canvas')) {
    const g = c.getContext('2d'); g.fillStyle = c.hidden ? 'lime' : 'cyan'; g.fillRect(0, 0, c.width, c.height);
  }
  document.querySelector('button').onclick = () => {
    const c = document.createElement('canvas'), g = c.getContext('2d');
    g.fillStyle = 'blue'; g.fillRect(0, 0, c.width, c.height);
    document.body.append(c);
  };</script>`;

function colors(file) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=320:180,format=rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
  const stride = 320 * 180 * 3;
  const seen = { frames: raw.length / stride, magenta: 0, cyan: 0, lime: 0, blue: 0, orange: 0, sequence: '' };
  for (let frame = 0; frame < raw.length; frame += stride) {
    let magenta = 0, cyan = 0, lime = 0, blue = 0, orange = 0;
    for (let i = frame; i < frame + stride; i += 3) {
      const r = raw[i], g = raw[i + 1], b = raw[i + 2];
      if (r > 175 && g < 55 && b > 175) magenta++;
      if (r < 55 && g > 175 && b > 175) cyan++;
      if (r < 55 && g > 175 && b < 55) lime++;
      if (r < 55 && g < 55 && b > 175) blue++;
      if (r > 210 && g > 135 && g < 195 && b < 45) orange++;
    }
    if (magenta > 80) seen.magenta++;
    if (cyan > 80) seen.cyan++;
    if (lime > 8) seen.lime++;
    if (blue > 80) seen.blue++;
    if (orange > 80) seen.orange++;
    seen.sequence += cyan > 80 ? 'C' : orange > 80 ? 'O' : '-';
  }
  return seen;
}

async function bitmapUpdates(rig, id, nodeId) {
  return rig.control.evaluate(async ({ id, nodeId }) => {
    const { openDB, dumpSession, importDump } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await dumpSession(db, id);
      const events = dump.chunks.flatMap(c => c.events);
      const start = events.find(e => e.type === 2).timestamp;
      const c = document.createElement('canvas');
      c.width = 320; c.height = 180;
      const clear = c.toDataURL();
      const g = c.getContext('2d');
      g.fillStyle = 'orange'; g.fillRect(0, 0, 320, 180);
      const change = (at, attributes) => events.push({ type: 3, timestamp: start + at, data: {
        source: 0, adds: [], removes: [], texts: [], attributes: [{ id: nodeId, attributes }],
      } });
      events.push({ type: 3, timestamp: start + 799, data: {
        source: 0, removes: [], texts: [], attributes: [],
        adds: [{ parentId: nodeId, nextId: null, node: { type: 3, id: 99001, textContent: 'Chart updated' } }],
      } });
      change(800, { rr_dataURL: c.toDataURL() });
      change(1600, { rr_dataURL: clear });
      events.push({ type: 3, timestamp: start + 1800, data: {
        source: 9, id: nodeId, type: 0, commands: [{ property: 'fillStyle', args: ['red'], setter: true }],
      } });
      change(1900, { rr_dataURL: 'not a PNG' });
      change(2000, { style: 'display:block' });
      events.sort((a, b) => a.timestamp - b.timestamp);
      dump.chunks = [{ ...dump.chunks[0], t1: events.at(-1).timestamp, events }];
      return { id: await importDump(db, dump), start };
    } finally { db.close(); }
  }, { id, nodeId });
}

async function movie(studio, dir) {
  const start = await startExport(studio, { kind: 'video', cut: 'full', fps: 15, camera: false, captions: false, trail: false });
  const { file, info } = await finishExport(studio, dir, start, { timeoutMs: 90000 });
  assert.equal(info?.status, 'done');
  return colors(file);
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'offview-chart-'));
const rig = await createRig();
try {
  await rig.browser.route(rig.base + '/chart', route => route.fulfill({ contentType: 'text/html', body: chart }));
  await rig.control.reload();
  await rig.control.click('#recording .st-advanced > summary');
  const toggle = rig.control.locator('#opt-recordCanvas');
  assert.equal(await toggle.isChecked(), false);
  for (const enabled of [false, true]) {
    if (enabled) {
      await rig.control.click('label[for="opt-recordCanvas"]');
      await waitFor(async () => (await rig.local('abxSettings')).recordCanvas, 'Record canvas setting');
    }
    const { page, id } = await rig.record('/chart');
    await sleep(1200);
    await page.click('button');
    await sleep(1200);
    await page.click('h1');
    await rig.send({ cmd: 'stop' });
    await page.close();
    const studio = await rig.browser.newPage();
    await studio.addInitScript(() => { window.__abxExportInStudio = true; });
    await studio.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
    const frame = studio.locator('.tile-cam iframe');
    await frame.contentFrame().locator('button').waitFor();
    await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    assert.equal(await frame.getAttribute('sandbox'), 'allow-same-origin');
    const png = path.join(dir, 'studio.png');
    await studio.screenshot({ path: png });
    const pictures = { studio: colors(png), video: await movie(studio, dir) };
    console.log({ enabled, ...pictures });
    assert.ok(pictures.video.frames >= 15);
    assert.equal(pictures.studio.blue, 0, 'reopened before the click');
    assert.equal(pictures.video.blue > 0, enabled, 'chart added after the click');
    for (const [name, counts] of Object.entries(pictures)) {
      assert.equal(counts.magenta, counts.frames, `${name}: non-canvas block`);
      assert.equal(counts.cyan, enabled ? counts.magenta : 0, `${name}: captured chart`);
      if (enabled) assert.equal(counts.lime, 0, `${name}: no hidden chart or fallback text`);
    }
    if (enabled) {
      const nodeId = await frame.contentFrame().locator('canvas').first().evaluate(c => c.__sn.id);
      const copy = await bitmapUpdates(rig, id, nodeId);
      await studio.goto(new URL('/viewer.html?session=' + copy.id, rig.worker.url()).href);
      await frame.contentFrame().locator('button').waitFor();
      if (await studio.locator('#camera').isChecked()) await studio.click('label:has(#camera)');
      for (const [at, cyan, orange] of [[300, 1, 0], [1000, 0, 1], [2200, 0, 0], [1000, 0, 1], [300, 1, 0], [2200, 0, 0]]) {
        await studio.evaluate(t => window.__abx.tl.cb.onSeek(t, false), copy.start + at);
        await sleep(200);
        await studio.screenshot({ path: png });
        const c = colors(png);
        assert.deepEqual([c.magenta, c.cyan, c.orange], [1, cyan, orange], `Studio at ${at} ms`);
      }
      const video = await movie(studio, dir);
      console.log({ bitmapUpdates: video });
      assert.equal(video.magenta, video.frames);
      assert.equal(video.lime, 0);
      assert.match(video.sequence, /^C{8,}O{8,}-{8,}$/);
    }
    await studio.close();
  }
} finally {
  await rig.close();
  await fs.rm(dir, { recursive: true, force: true });
}
