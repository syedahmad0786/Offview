import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser, pageUrl, unclaimedTab } from './agent-media-lib.mjs';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const hosts = ['dispatch.test', 'stock.test'];
const colors = ['#23466e', '#247e5e', '#884339', '#572376'];
const titles = ['Orders', 'Order details', 'Inventory', '12 available'];
const server = http.createServer((req, res) => {
  if (req.url.endsWith('.js')) {
    res.setHeader('Content-Type', 'application/javascript');
    setTimeout(() => res.end(''), 370);
    return;
  }
  const i = Number(req.url[1]) || 0;
  const next = `http://${hosts[i]}:${server.address().port}/${i + 1}`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>${titles[i]}</title>
    <style>body{margin:0;padding:72px;font:28px system-ui;color:white;background:${colors[i]}}
    a,button{background:white;color:black;padding:16px;font:inherit;display:inline-block}</style>
    ${i ? `<script src="/${i}.js"></script>` : ''}
    <h1>${titles[i]}</h1>
    ${i < 2 ? `<a href="${next}">View ${titles[i + 1]}</a>` :
      `<button onclick="setTimeout(()=>{document.querySelector('h1').textContent='${titles[3]}';document.body.style.background='${colors[3]}'},450)">Count stock</button>`}`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'plain-navigation', dumps: [], hosts });
const cli = (...args) => b.cli('--session-key', 'navigation', ...args, { timeout: 180000 });
let ctx = b.ctx;

function inspect(file, name, held, timeline) {
  if (process.env.NAV_OUT) fs.copyFileSync(file, path.join(process.env.NAV_OUT, name + '.mp4'));
  const data = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=80:45', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
    { maxBuffer: 8 << 20 });
  const stride = 80 * 45 * 3;
  const rgb = colors.map(c => [1, 3, 5].map(k => parseInt(c.slice(k, k + 2), 16)));
  const seen = Array.from({ length: data.length / stride }, (_, i) =>
    rgb.findIndex(c => c.every((v, k) => Math.abs(data[i * stride + stride / 2 + k] - v) < 15)));
  const runs = seen.flatMap((n, i) => n === seen[i - 1] ? [] : [i]);
  const frame = t => Math.floor(t * 15 / 1000);
  assert.equal(seen.length, Math.ceil(timeline.duration * 15 / 1000));
  assert.deepEqual(runs.map(i => seen[i]), [0, 1, 2, 3]);
  assert.equal(held.length, 2);
  for (const [i, t] of timeline.clicks.entries()) assert.equal(seen[frame(t)], i, 'each click on its own page');
  for (const [i, h] of held.entries()) {
    const first = Math.round(h.outFromMs * 15 / 1000), landed = Math.round(h.outToMs * 15 / 1000);
    assert.equal(landed, runs[i + 1]);
    assert.ok(first > frame(timeline.clicks[i]) && landed - first >= 4);
    assert.ok(seen.slice(first, landed).every(n => n === i));
    assert.ok(h.srcMs >= timeline.clicks[i] && h.srcMs < timeline.navs[i]);
    assert.ok(Math.abs(h.outToMs - timeline.ready[i]) < 67);
  }
  assert.ok(Math.abs(runs[3] * 1000 / 15 - timeline.clicks[2] - 450) < 110);
  assert.ok(seen.length - runs[3] >= 10);
  console.log(name, { frames: seen.length, runs, held });
}

try {
  const page = await ctx.page(`http://${hosts[0]}:${server.address().port}/0`);
  const shown = i => poll(async () => await page.evaluate(() => document.querySelector('h1')?.textContent) === titles[i], titles[i]);
  await shown(0);
  const tabId = await unclaimedTab(b.settings, page, titles[0], cli);
  assert.equal((await cliHeld(b, 'navigation', cli, tabId)).tabs[0].outcome, 'added');
  for (let i = 1; i <= 3; i++) {
    await wait(810);
    const point = await page.evaluate(() => {
      const r = document.querySelector('a,button').getBoundingClientRect();
      return { x: r.x + 25, y: r.y + 20 };
    });
    for (const type of ['mousePressed', 'mouseReleased']) await page.cdp.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
    await shown(i);
  }
  await wait(950);
  const { sessionId: id } = await cli('stop');
  assert.ok(id);
  await ctx.close();
  ctx = null;
  server.close();
  const profile = path.join(b.dir, 'profile');
  fs.rmSync(path.join(profile, 'DevToolsActivePort'), { force: true });
  Object.assign(process.env, { OFFVIEW_AGENT_DIR: b.env.OFFVIEW_AGENT_DIR, OFFVIEW_MEDIA_DIR: b.mediaDir });
  ctx = await nativeBrowser(profile, b.extension, b.dir);
  const viewer = await ctx.page(pageUrl('viewer.html?session=' + id));
  await poll(() => viewer.evaluate(() => !!window.__abx?.stage), 'Studio');
  const timeline = await viewer.evaluate(async () => {
    const { stage, model } = window.__abx;
    const { plainRange } = await import('/core/plain-video.js');
    const { from, to } = plainRange(model);
    const times = kind => model.steps.filter(s => s.kind === kind).map(s => s.ts - from);
    return { duration: to - from, clicks: times('click'), navs: times('nav'), ready: stage.tiles.get(model.tabs[0].tabId).pages.slice(1).map(p => p.ts - from) };
  });
  console.log(timeline);
  assert.deepEqual([timeline.clicks.length, timeline.navs.length, timeline.ready.length], [3, 2, 2]);
  await poll(() => viewer.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'agent restarted', 20000);
  const job = await cli('video', id, '--presentation', 'plain');
  const bg = job.jobId ? await cli('video-status', id, job.jobId, '--wait') : job;
  await viewer.activate();
  await viewer.evaluate(() => document.querySelector('#export').click());
  await poll(() => viewer.evaluate(() => !!document.querySelector('[data-presentation=plain]')), 'presentation');
  await viewer.evaluate(() => {
    document.querySelector('[data-presentation=plain]').click();
    window.__abxExportInStudio = true;
    document.querySelector('#insExport [data-go]').click();
  });
  const studio = await poll(() => viewer.evaluate(() => window.__abxLastExport), 'Studio export', 90000);
  console.log('Agent:', bg.status, bg.error?.message, 'Studio:', studio.status, studio.message);
  assert.equal(bg.status, 'done');
  assert.equal(studio.status, 'done');
  assert.deepEqual(bg.held, studio.diag.held);
  assert.equal(studio.diag.skippedMs, 0);
  assert.equal(studio.partial, false);
  if (studio.diag.renderer === 'dom-serialised') assert.equal(studio.diag.omittedFrames, 0);
  await poll(() => ctx.downloads.length === 2, 'two video downloads');
  inspect(ctx.downloads[0].file, 'agent', bg.held, timeline);
  inspect(ctx.downloads[1].file, 'studio', studio.diag.held, timeline);
  console.log('PASS: Plain after restart preserves both navigation clicks, two verified loads and the delayed result');
} finally {
  await ctx?.close();
  if (server.listening) server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
