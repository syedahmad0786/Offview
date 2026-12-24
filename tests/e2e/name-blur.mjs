// People's names and companies are blurred in every export once blur is on: one recording of a page that shows a
// person's name in each common way (on its own line, beside a label in another element, in a table column, named by an
// avatar's label, in an element whose class names a person) next to UI words that only look like names, exported four
// ways: `stop --export walkthrough`, `render`, MCP offview_export_video and Studio's one-click export. Each decoded MP4
// must hide every name and keep every control readable; the step text (`show`) must not carry the names or the company
// the agent clicked.
// Usage: node tests/e2e/name-blur.mjs   (starts its own Xvfb + openbox, like the other agent media suites)
// SHOTS=dir keeps every MP4 there.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { mcpJob } from './agent-video-jobs-lib.mjs';
import { cliHeld } from './held-tabs.mjs';
import { blurOn } from './blur-on.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const INK = { line: [0x1f, 0x4e, 0xd8], label: [0xd8, 0x6a, 0x00], table: [0x1c, 0x8a, 0x3c], avatar: [0x8a, 0x1c, 0x7d], cls: [0xd8, 0x1f, 0x1f], control: [0x00, 0x80, 0x80], column: [0xb0, 0x90, 0x00], live: [0x5a, 0x2d, 0xa0] };
const ink = (k) => `color:rgb(${INK[k]})`;
const avatar = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Ccircle cx='20' cy='20' r='20' fill='%23ccc'/%3E%3C/svg%3E";
const html = '<!doctype html><meta charset="utf-8"><title>Team</title><body style="margin:0;background:#fff;font:bold 26px sans-serif;color:#222">' +
  '<h1 style="margin:0;padding:16px 24px;background:#0e5a8a;color:#fff;font:bold 32px sans-serif">Team</h1><div style="padding:8px 24px">' +
  `<div style="${ink('line')}">Maria Okafor</div>` +
  `<div>Assignee</div><div style="${ink('label')}">Tunde Bakare</div>` +
  `<table style="font:inherit;border-collapse:collapse"><thead><tr><th style="text-align:left;padding-right:24px">Owner</th><th style="text-align:left">Stage</th></tr></thead>` +
  `<tbody><tr><td style="padding-right:24px;${ink('table')}">Ngozi Adeyemi</td><td>Review</td></tr></tbody></table>` +
  `<div><img class="avatar" alt="Avatar of Kemi Adebayo" src="${avatar}" width="40" height="40"> <span style="${ink('avatar')}">Kemi Adebayo</span></div>` +
  `<div>By <span class="author" style="${ink('cls')}">Femi Okonkwo</span></div>` +
  // Missed before: surnames and given names that are also common words, under name columns and after "Last name:"
  `<table style="font:inherit;border-collapse:collapse"><thead><tr><th style="text-align:left;padding-right:24px;${ink('control')}">Last Name</th>` +
  `<th style="text-align:left;padding-right:24px;${ink('control')}">First Name</th></tr></thead><tbody>` +
  [['Smith', 'Frank'], ['Doe', 'Will'], ['Best', 'Grace']].map(([l, f], i) => {
    const cell = i === 2 ? 'th scope="row"' : 'td';
    return `<tr><${cell} style="text-align:left;padding-right:24px;${ink('column')}">${l}</${cell.split(' ')[0]}><td style="${ink('column')}">${f}</td></tr>`;
  }).join('') +
  `</tbody></table><div>Last name: <span style="${ink('column')}">Doe</span></div>` +
  // missed once in a CRM page: a Spanish name under a Customer heading row without thead, and a status line that
  // only says it after the page has loaded
  `<table style="font:inherit;border-collapse:collapse"><tr><th style="text-align:left;padding-right:24px">Customer</th><th style="text-align:left">Plan</th></tr>` +
  `<tr><td style="padding-right:24px;${ink('table')}">Lucía Fernández</td><td>Pro</td></tr></table>` +
  `<div>Status: <span role="status" id="live" style="${ink('live')}"></span></div>` +
  `<div style="font-size:40px;${ink('control')}">Customer Support Team</div><div style="font-size:40px;${ink('control')}">Mark Complete · Grace Period</div>` +
  `<div><a id="who" href="#maria">Maria Okafor</a> · <a id="co" href="#northwind">Northwind Traders Ltd</a></div></div></body>`;
const server = http.createServer((req, res) => {
  if (req.url !== '/team') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});

let round = 'head';
function inks(file, surface) {
  if (process.env.SHOTS) copyFile(file, path.join(process.env.SHOTS, round + '-' + surface + '.mp4')).catch(() => {});
  const w = 640, h = 360, size = w * h * 3;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'fps=2,scale=' + w + ':' + h, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 28 });
  const best = Object.fromEntries(Object.keys(INK).map((k) => [k, 0]));
  for (let f = 0; f + size <= buf.length; f += size) {
    for (const [k, c] of Object.entries(INK)) {
      let n = 0;
      for (let i = f; i < f + size; i += 3) if (Math.abs(buf[i] - c[0]) <= 30 && Math.abs(buf[i + 1] - c[1]) <= 30 && Math.abs(buf[i + 2] - c[2]) <= 30) n++;
      best[k] = Math.max(best[k], n / (w * h));
    }
  }
  return best;
}
// Studio's own one-click export, drawn by Studio's renderer (main's Studio-renderer suites pin it the same way; the
// offscreen background export is tests/e2e/background-export.mjs)
async function studioExport(b, id) {
  const p = await b.ctx.page('about:blank');
  await p.cdp.send('Page.enable');
  await p.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__abxExportInStudio = true;' });
  await p.cdp.send('Page.navigate', { url: pageUrl('viewer.html?session=' + encodeURIComponent(id) + '&export=video') });
  return p;
}
const SHOWN = 0.0002;
// a covered name leaves none of its ink; thin text scaled down leaves little ink even when it reads
const HIDDEN = 0.00002;

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = 'http://team.test:' + server.address().port + '/team';
let b;
try {
  b = await mediaBrowser({ name: 'name-blur', dumps: [], hosts: ['team.test'] });
  await blurOn(b.settings);
  const KEY = 'name-blur-task';
  const cli = (...args) => b.cli(...args, '--session-key', KEY);
  const page = await b.ctx.page(url);
  await poll(() => page.evaluate(() => document.readyState === 'complete'), 'the team page');
  const tab = await b.settings.evaluate(async (u) => (await chrome.tabs.query({})).filter((t) => t.url === u).sort((x, y) => y.id - x.id)[0].id, url);
  const { sessionId: id } = await cliHeld(b, KEY, cli, tab);
  assert.ok(id, 'recording started');
  await delay(1000);
  await page.evaluate(() => { document.getElementById('live').textContent = 'Mateo Alvarez'; });
  await delay(600);
  await page.evaluate(() => { document.getElementById('live').firstChild.data = 'Mateo Alvarez Ruiz'; });
  for (const sel of ['#who', '#co']) {
    await page.evaluate((sel) => document.querySelector(sel).click(), sel);
    await delay(800);
  }
  for (let i = 0; i < 2; i++) {
    await delay(800);
    await page.evaluate((i) => { document.querySelector('h1').textContent = 'Team, checked ' + i; }, i);
  }
  await delay(1500);
  const stopped = await b.cli('stop', '--export', 'walkthrough', '--session-key', KEY, { timeout: 300000 });
  const walkFile = stopped.walkthrough?.video?.path;
  assert.ok(walkFile, 'stop --export walkthrough wrote an MP4: ' + JSON.stringify(stopped.walkthrough).slice(0, 600));

  const show = JSON.stringify(await cli('show', id));
  assert.ok(/click/i.test(show), 'the step text has the clicks ' + show.slice(0, 400));
  const out = { walkthrough: inks(walkFile, 'walkthrough') };
  const render = await cli('render', id, '--wait', '--sop', 'false');
  assert.equal(render.status, 'done', JSON.stringify(render).slice(0, 400));
  out.render = inks(render.video.path, 'render');
  let downloads = b.ctx.downloads.length;
  const { status } = await mcpJob({ ...b.env, OFFVIEW_SESSION_KEY: KEY }, id);
  assert.equal(status.status, 'done', JSON.stringify(status).slice(0, 400));
  out.mcp = inks((await poll(() => b.ctx.downloads[downloads], 'the MCP video download', 60000)).file, 'mcp');
  downloads = b.ctx.downloads.length;
  await studioExport(b, id);
  out.studio = inks((await poll(() => b.ctx.downloads[downloads], 'the Studio export download', 240000)).file, 'studio');
  console.log(JSON.stringify(out));

  const failures = [];
  for (const [surface, r] of Object.entries(out)) {
    for (const k of ['line', 'label', 'table', 'avatar', 'cls', 'column', 'live']) if (r[k] > HIDDEN) failures.push(surface + ': the ' + k + ' name reads (' + r[k].toFixed(5) + ')');
    if (!(r.control > SHOWN / 2)) failures.push(surface + ': the UI words that only look like names were blurred');
  }
  for (const text of ['Maria Okafor', 'Northwind Traders']) if (show.includes(text)) failures.push('show: the step text carries ' + text);
  assert.deepEqual(failures, [], failures.join('\n'));
  console.log('PASS names: walkthrough, render, MCP and Studio exports hide a name on its own line, beside a label, in a table, named by an avatar, in an author element, and common-word names under Last/First Name columns and after "Last name:"; headers and UI words stay readable; a Spanish name under a heading row without thead and a live status line are hidden');
  console.log('PASS step text: show carries neither the clicked name nor the company');
} finally {
  server.close();
  if (b) {
    await b.close();
    await rm(b.dir, { recursive: true, force: true });
  }
}
