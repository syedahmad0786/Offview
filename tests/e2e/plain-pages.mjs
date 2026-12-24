import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser, unclaimedTab } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const names = ['Orders', 'Order table', 'Inventory', 'Inventory table', 'Other task'];
const colors = ['#23466e', '#247e5e', '#884339', '#886201', '#572376'];
const server = http.createServer((req, res) => {
  const i = Number(req.url[1]) || 0;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>${names[i]}</title>
    <style>body{margin:0;padding:56px 90px;background:${colors[i]};color:white;font:26px system-ui}
    a{background:white;color:black;padding:16px;display:inline-block}table{width:70%;text-align:left}
    td{border-bottom:1px solid white;padding:12px}.mask{color:#ff00bc;font-weight:bold}</style>
    <h1>${names[i]}</h1>
    ${i === 4 ? '<button>Keep working</button>' : i % 2
      ? `<table><tr><th>Item</th><th>Units</th></tr><tr><td>${i === 1 ? 'Glasses' : 'Shirts'}</td><td>${i === 1 ? '85' : '12'}</td></tr></table>`
      : `<a href="/${i + 1}" onclick="if (!event.isTrusted) event.preventDefault()">Review ${names[i]}</a>`}
    <p class="mask">clerk@example.invalid</p>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'plain-pages', dumps: [], hosts: ['ledger.test', 'shop.test', 'other.test'] });
const cli = (...args) => b.cli('--session-key', 'tables', ...args, { timeout: 180000 });
const keep = (file, name) => { if (process.env.PAGES_OUT) fs.copyFileSync(file, path.join(process.env.PAGES_OUT, name)); };

async function open(host, i) {
  const page = await b.ctx.page(`http://${host}:${server.address().port}/${i}`);
  await poll(async () => await page.evaluate(() => document.title) === names[i], 'page loaded');
  const tabId = await unclaimedTab(b.settings, page, names[i], cli);
  return { page, tabId };
}

async function click({ page }, result) {
  const point = await page.evaluate(() => {
    const r = document.querySelector('a').getBoundingClientRect();
    return { x: r.x + 20, y: r.y + 30 };
  });
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.cdp.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
  }
  await poll(async () => await page.evaluate(() => document.querySelector('td:last-child')?.textContent) === result, 'table result');
}

function decode(file, map, order) {
  const data = execFileSync('ffmpeg', ['-loglevel', 'error', '-xerror', '-i', file, '-vf', 'scale=240:144',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
  const rgb = colors.map(c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)));
  const stride = 240 * 144 * 3, seen = [];
  let exposed = 0;
  for (let i = 0; i < data.length; i += stride) {
    const at = i + 3 * (210 + 110 * 240);
    seen.push(rgb.findIndex(c => c.every((v, k) => Math.abs(data[at + k] - v) < 20)));
    for (let k = i; k < i + stride; k += 3) if (data[k] > 210 && data[k + 1] < 70 && data[k + 2] > 140) exposed++;
  }
  const runs = seen.flatMap((page, f) => f && page === seen[f - 1] ? [] : [{ page, f }]);
  console.log({ frames: seen.length, runs, exposed });
  assert.equal(exposed, 0);
  assert.deepEqual(runs.map(r => r.page), order);
  assert.ok(Math.abs(seen.length - map.frames) <= 1);
  for (const [i, click] of map.steps.filter(s => s.kind === 'click').entries()) {
    const frame = Math.floor(click.outMs * map.fps / 1000);
    assert.equal(seen[frame], order[2 * i], 'link visible at its mapped video time');
    assert.ok(runs[2 * i + 1].f - frame <= 2);
    assert.ok((runs[2 * i + 2]?.f ?? seen.length) - runs[2 * i + 1].f >= 10);
  }
}

try {
  const orders = await open('ledger.test', 0), stock = await open('shop.test', 2), other = await open('other.test', 4);
  const active = async () => assert.equal(await other.page.evaluate(() => document.visibilityState), 'visible');
  await active();
  await other.page.evaluate(() => {
    window.changes = 0;
    window.hiddenDuringTask = false;
    document.addEventListener('visibilitychange', () => { if (document.hidden) window.hiddenDuringTask = true; });
    setInterval(() => { document.querySelector('button').textContent = 'Other task ' + ++window.changes; }, 250);
  });
  const start = await cliHeld(b, 'tables', cli, [orders.tabId, stock.tabId]);
  assert.equal(start.tabs.length, 2);
  assert.ok(start.tabs.every(t => t.outcome === 'added' && t.preexisting));
  await cli('say', 'Which totals do the two tables show?', '--role', 'person', '--kind', 'instruction');
  const order = process.env.STOCK_FIRST ? [2, 3, 0, 1] : [0, 1, 2, 3];
  await wait(1000);
  for (const n of [order[0], order[2]]) {
    await click(n ? stock : orders, n ? '12' : '85');
    await active();
    await wait(1900);
  }
  await cli('say', 'Orders: 85. Inventory: 12.', '--kind', 'result');
  await wait(750);
  const { walkthrough: w } = await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
  assert.ok(await other.page.evaluate(() => window.changes > 5 && !window.hiddenDuringTask));
  assert.equal(w.status, 'done', w.skipped || w.error?.message);
  assert.match(w.warnings.join(' '), /one tab at a time/);
  const map = JSON.parse(fs.readFileSync(w.sidecar.path));
  const report = fs.readFileSync(w.sop.path, 'utf8');
  const timeline = await cli('timeline', w.id);
  assert.deepEqual(timeline.lanes.filter(l => l.kind === 'page').map(l => l.site).sort(), ['ledger.test', 'shop.test']);
  assert.doesNotMatch(report + JSON.stringify(map), /Other task|other\.test|clerk@example/);
  assert.match(report, /last explicit result before Stop[\s\S]*Orders: 85\. Inventory: 12\./);
  assert.deepEqual([map.cards, map.captions, map.omitted], [[], [], []]);
  assert.ok(map.clips.every((c, i) => c.speed === 1 && c.outFromMs === (map.clips[i - 1]?.outToMs ?? 0) &&
    c.srcFromMs >= timeline.lanes[c.lane - 1].firstPageMs && (!i || c.srcFromMs === map.clips[i - 1].srcToMs)));
  const events = rows => rows.filter(s => ['click', 'nav'].includes(s.kind)).map(s => [s.kind, s.lane, s.t]);
  assert.equal(events(map.steps).length, 4);
  assert.deepEqual(events(map.steps), events(timeline.steps));
  for (const s of map.steps) {
    assert.ok(Math.abs(s.t - s.outMs - map.clips[0].srcFromMs) <= 1);
    assert.ok(report.includes(`R ${s.t} ms · Browser · lane ${s.lane} · V ${s.outMs} ms`));
  }
  assert.ok(Math.abs(map.recordingMs - map.clips[0].srcFromMs - map.durationMs) <= 1000 / map.fps);
  decode(w.video.path, map, order);
  for (const f of [w.video, w.sidecar, w.sop]) keep(f.path, path.basename(f.path));
  await active();
  const video = await cli('video', w.id, '--presentation', 'plain');
  const status = video.jobId ? await cli('video-status', w.id, video.jobId, '--wait') : video;
  assert.equal(status.status, 'done', JSON.stringify(status.error));
  const download = await poll(() => b.ctx.downloads[0], 'video download');
  decode(download.file, map, order);
  keep(download.file, 'browser.mp4');
  await active();
  console.log('PASS: both preexisting links and landings, report and protected page clocks');
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
