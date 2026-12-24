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
  if (req.url === '/columns' || req.url === '/columns-sparse') {
    const words = ['Alpha', 'Spring', 'Set', 'Action', 'Book', 'Library', 'Second', 'Stage'];
    const cells = Array.from({ length: 206 }, (_, i) => `<span${i % 20 ? '' : ' contenteditable="false"'}>${words[i % words.length]}</span>`).join('');
    res.end(`<!doctype html><title>Local agenda</title><body style="margin:0;font:16px/30px Arial">
      <aside style="position:fixed;width:200px">Workspace<br>Overview<br>Calendar</aside>
      <main style="position:absolute;left:410px;top:0;width:800px;height:700px;overflow:auto">
      <article ${req.url === '/columns' ? 'contenteditable="false"' : ''} style="display:grid;grid-template-columns:repeat(4,136px)">${cells}</article></main>`);
    return;
  }
  const heavy = req.url === '/editor';
  const rows = Array.from({ length: 30 }, (_, i) => {
    const attr = heavy || !i ? 'contenteditable="true"' : req.url === '/later' && i >= 13 ? 'contenteditable="false"' : '';
    const text = req.url === '/terms' ? `Protected workshop agenda${i % 2 ? '<span></span>' : ''}` : 'Workshop planning notes for the next season';
    return `<p ${attr} style="margin:0;height:54px;border-left:10px solid ${i % 2 ? '#12984a' : '#124acd'};padding-left:24px">${text}</p>`;
  }).join('');
  res.end(`<!doctype html><title>Local agenda</title><body style="margin:0;font:22px/48px sans-serif">
    <aside style="position:fixed;width:200px">Workspace<br>Overview<br>Calendar</aside>
    <main style="position:absolute;left:260px;top:0;width:900px;height:680px;overflow:auto">${rows}</main>
    <div hidden contenteditable="true">${rows}</div>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'obscured', dumps: [], allowLoopback: true });
try {
  await b.settings.evaluate(() => chrome.storage.local.set({ abxSettings: {
    recordCanvas: true, saveImages: true, openViewerOnStop: false, replayOffline: true, blur: { terms: ['Protected workshop agenda', 'season'] },
  } }));
  for (const mode of ['columns', 'columns-sparse', 'terms', 'sparse', 'editor', 'later']) {
    const url = `http://127.0.0.1:${server.address().port}/${mode}`;
    const page = await b.ctx.page(url);
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await poll(() => page.evaluate(() => !!document.querySelector('main > *')), 'agenda');
    const tab = await b.settings.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u).id, url);
    const columns = mode.startsWith('columns'), visible = mode === 'later' || columns;
    if (visible) await page.activate();
    else await b.settings.activate();
    await poll(() => page.evaluate(hidden => document.hidden === hidden, !visible), 'agenda visibility');
    const cli = (...args) => b.cli('--session-key', mode, ...args, { timeout: 120000 });
    assert.equal((await cliHeld(b, mode, cli, tab)).recording, true);
    await wait(1100);
    await page.evaluate(y => document.querySelector('main').scrollTop = y, columns ? 589 : 750);
    await wait(1100);
    const stop = await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
    const w = stop.walkthrough;
    assert.equal(w.status, 'done', w.error?.message);
    const job = await cli('job', w.jobId);
    const map = JSON.parse(fs.readFileSync(w.sidecar.path));
    const guide = fs.readFileSync(w.sop.path, 'utf8');
    for (const f of [w.sop, w.sidecar, w.video]) assert.equal(createHash('sha256').update(fs.readFileSync(f.path)).digest('hex'), f.sha256);
    const frames = Number(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries',
      'stream=nb_read_frames', '-of', 'csv=p=0', w.video.path]));
    assert.equal(frames, w.video.frames);
    assert.equal(w.omittedMs, 0);
    assert.deepEqual(map.omitted, []);
    const heavy = !mode.endsWith('sparse');
    console.log(mode, { frames, obscured: w.obscured || [] });
    for (const text of [guide, w.warnings.join(' '), stop.recordingAlert || '', job.recordingAlert || '']) {
      assert.equal(/privacy masks/i.test(text), heavy);
      assert.doesNotMatch(text, /Workshop planning notes|Protected workshop agenda|contenteditable|Alpha|Spring/i);
    }
    if (heavy) {
      const outMs = w.obscured[0].outMs;
      if (mode === 'later') assert.ok(outMs > 0 && outMs < w.video.durationMs);
      else assert.equal(outMs, 0);
      assert.deepEqual(w.obscured, [{ lane: 1, outMs }]);
      assert.deepEqual(job.obscured, w.obscured);
      assert.deepEqual(map.obscured, w.obscured);
      assert.match(stop.recordingAlert, /lane 1 at \d+:\d\d\.\d\d\d/);
      assert.match(guide, /Text obscured by privacy masks · lane 1 · V /);
      assert.doesNotMatch(stop.recordingAlert, /missing|omitted|scroll/i);
    } else assert.ok(!w.obscured && !map.obscured);
  }
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
