import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser, pageUrl, unclaimedTab } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const server = http.createServer((req, res) => {
  if (req.url.endsWith('.js')) {
    res.setHeader('Content-Type', 'application/javascript');
    setTimeout(() => res.end(''), req.url === '/slow.js' ? 1900 : 690);
    return;
  }
  const reload = req.url.startsWith('/batch');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Dispatch ${req.url.endsWith('slow') ? 'slow' : 'fast'}</title>
    <style>body{margin:0;padding:72px;font:24px system-ui;color:white;background:${reload ? '#993550' : '#23699d'}}button{font:inherit;padding:10px}</style>
    ${reload ? `<script src="/${req.url.endsWith('slow') ? 'slow' : 'fast'}.js"></script>` : ''}
    <h1>Dispatch board</h1><p id="state">${reload ? 'Saved batch' : 'New batch'}</p>
    <button id="save" onclick="history.pushState({},'',location.pathname.replace('new','batch'));state.textContent='Batch ready'">Save</button>
    <button id="reload" onclick="location.reload()">Reload</button>
    <button id="run" onclick="setTimeout(()=>{state.textContent='Priority route';document.body.style.background='#136a3a'},640)">Calculate</button>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'reload', dumps: [], hosts: ['dispatch.test'] });

function inspect(file, name, held, map) {
  if (process.env.RELOAD_OUT) fs.copyFileSync(file, path.join(process.env.RELOAD_OUT, name + '.mp4'));
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=80:45', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 16 << 20 });
  const stride = 80 * 45 * 3;
  const frames = pixels.length / stride;
  const colors = [[35, 105, 157], [153, 53, 80], [19, 106, 58]];
  const seen = Array.from({ length: frames }, (_, i) => colors.findIndex(c => c.every((v, k) => Math.abs(pixels[i * stride + stride / 2 + k] - v) < 14)));
  assert.deepEqual([...new Set(seen)], [0, 1, 2]);
  const [hold] = held;
  assert.ok(hold.outToMs - hold.outFromMs >= 500 && hold.outToMs - hold.outFromMs <= 1500);
  const landed = seen.indexOf(1), result = seen.indexOf(2);
  assert.equal(landed, Math.round(hold.outToMs * 15 / 1000));
  assert.ok(seen.slice(0, landed).every(n => n === 0));
  assert.ok(seen.slice(landed, result).every(n => n === 1));
  assert.ok(seen.slice(result).every(n => n === 2) && frames - result >= 18);
  assert.ok(Math.abs(result * 1000 / 15 - map.steps.findLast(x => x.kind === 'click').outMs - 640) < 110);
  assert.ok(Math.abs(frames - map.frames) <= 1);
  console.log(name, { frames, hold, landed, result });
}

try {
  for (const key of ['fast', 'slow']) {
    const cli = (...args) => b.cli('--session-key', key, ...args, { timeout: 180000 });
    const p = await b.ctx.page(`http://dispatch.test:${server.address().port}/new-${key}`);
    const shown = name => poll(async () => await p.evaluate(() => document.querySelector('#state')?.textContent) === name, name);
    await shown('New batch');
    const tabId = await unclaimedTab(b.settings, p, 'Dispatch ' + key, cli);
    const click = async id => {
      const pt = await p.evaluate(i => {
        const r = document.getElementById(i).getBoundingClientRect();
        return { x: r.x + 32, y: r.y + 20 };
      }, id);
      for (const type of ['mousePressed', 'mouseReleased']) await p.cdp.send('Input.dispatchMouseEvent', { type, ...pt, button: 'left', clickCount: 1 });
    };
    assert.equal((await cliHeld(b, key, cli, tabId)).tabs[0].outcome, 'added');
    await wait(800);
    await click('save');
    await shown('Batch ready');
    await wait(1200);
    await click('reload');
    await shown('Saved batch');
    await wait(1000);
    await cli('note', 'Verified saved batch', '--title', 'Playwright', '--tab-id', tabId);
    await click('run');
    await shown('Priority route');
    await cli('say', 'Priority route confirmed.', '--kind', 'result');
    await wait(1500);
    const stop = await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
    const w = stop.walkthrough;
    if (key === 'fast') {
      const map = JSON.parse(fs.readFileSync(w.sidecar.path));
      assert.ok(map.held.length > 0);
      const receipt = await cli('job', w.jobId);
      console.log('Hold intervals (map, Stop, recovered job):', map.held.length, w.held?.length, receipt.held?.length);
      assert.deepEqual(w.held, map.held);
      assert.deepEqual(receipt.held, map.held);
      assert.match(stop.recordingAlert, /held/i);
      assert.equal(receipt.recordingAlert, stop.recordingAlert);
    }
    const viewer = await b.ctx.page(pageUrl('viewer.html?session=' + w.id));
    await poll(() => viewer.evaluate(() => !!window.__abx?.model), 'Studio');
    await p.activate();
    await wait(350);
    const bg = await cli('video', w.id, '--presentation', 'plain');
    const result = bg.jobId ? await cli('video-status', w.id, bg.jobId, '--wait') : bg;
    await viewer.activate();
    await viewer.evaluate(() => document.querySelector('#export').click());
    await poll(() => viewer.evaluate(() => !!document.querySelector('[data-presentation=plain]')), 'presentation');
    await viewer.evaluate(() => {
      document.querySelector('[data-presentation=plain]').click();
      window.__abxExportInStudio = true;
      document.querySelector('#insExport [data-go]').click();
    });
    const studio = await poll(() => viewer.evaluate(() => window.__abxLastExport), 'Studio export', 90000);
    if (key === 'slow') {
      assert.equal(w.status, 'failed');
      assert.equal(result.error.code, 'unavailable');
      assert.match(result.error.message, /checkpoint at \d+ ms/);
      assert.equal(studio.reason, 'plain-unavailable');
      assert.equal(studio.diag.plainFailure.stage, 'checkpoint');
      assert.equal(b.ctx.downloadStarts.length, 2);
      continue;
    }
    assert.equal(w.status, 'done');
    assert.equal(result.surface, 'background');
    assert.equal(result.status, 'done', JSON.stringify(result.error));
    assert.equal(studio.status, 'done', studio.message);
    await poll(() => b.ctx.downloads.length === 2, 'two video downloads');
    const map = JSON.parse(fs.readFileSync(w.sidecar.path));
    inspect(w.video.path, 'native', map.held, map);
    inspect(b.ctx.downloads[0].file, 'browser', result.held, map);
    inspect(b.ctx.downloads[1].file, 'Studio', studio.diag.held, map);
  }
  console.log('PASS: verified reload, late result and quiet tail; long unverified load refused on all three paths');
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
