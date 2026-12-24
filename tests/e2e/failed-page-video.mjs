// A page that answers with an error first and loads when it is asked again (a busy site): the walkthrough an agent and
// Studio make of it never shows the error page, and still shows the work done after it.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { closeLibrary } from '../../agent/library.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-page-'));
if (process.platform === 'win32') restrictToUser(dir, { folder: true });
process.env.OFFVIEW_EXPORT_DIR = path.join(dir, 'exports');
let asked = 0;
const server = http.createServer((req, res) => {
  if (req.url !== '/page') return res.writeHead(404).end();
  const busy = !asked++;
  res.writeHead(busy ? 429 : 200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Page</title><body style="margin:0;height:100vh;background:${busy ? '#e00000' : '#00a000'}"><h1>${busy ? 'Too many requests' : 'Hills'}</h1><button onclick="this.textContent='Open'">Open list</button>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const offview = (args, token) => new Promise(resolve => execFile(process.execPath, ['agent/offview.mjs', ...args, '--dir', dir], { timeout: 300000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } },
  (error, stdout) => resolve(JSON.parse(stdout))));
try {
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const start = await offview(['start', 'Hills', '--agent-browser', '--browser', process.env.OFFVIEW_STOCK_CHROME || chromium.executablePath()]);
  assert.ok(start.id, JSON.stringify(start));
  const driver = await chromium.connectOverCDP(start.address), page = driver.contexts()[0].pages()[0];
  const url = `http://127.0.0.1:${server.address().port}/page`;
  assert.equal((await page.goto(url)).status(), 429);
  await delay(4000);
  assert.equal((await page.goto(url)).status(), 200);
  await delay(1500);
  await page.click('button');
  await delay(2500);
  await driver.close();
  assert.equal((await offview(['stop', start.id, '--agent-browser'], start.token)).state, 'saved');
  const job = await offview(['export', start.id, '--as', 'walkthrough', '--wait'], start.token);
  assert.equal(job.state, 'done', JSON.stringify(job));
  const video = job.result.files.map(f => f.path).find(f => f.endsWith('.mp4'));
  const px = execFileSync('ffmpeg', ['-v', 'error', '-i', video, '-vf', 'fps=5,scale=64:36', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 28 });
  const share = (from, is) => { let n = 0; for (let i = from; i < from + 64 * 36 * 3; i += 3) if (is(px[i], px[i + 1], px[i + 2])) n++; return n / (64 * 36); };
  const frames = Array.from({ length: px.length / (64 * 36 * 3) }, (_, i) => i * 64 * 36 * 3);
  const red = frames.map(f => share(f, (r, g, b) => r > 150 && g < 60 && b < 60)), green = frames.map(f => share(f, (r, g, b) => g > 110 && r < 70 && b < 70));
  assert.ok(Math.max(...red) < 0.02, 'the page that failed is never shown: ' + Math.max(...red));
  assert.ok(green.filter(x => x > 0.2).length > 5, 'the page that loaded is');
  console.log(`failed page: left out of a walkthrough of ${(frames.length / 5).toFixed(1)} s`);
} finally {
  await closeLibrary(dir).catch(() => {});
  server.close();
  server.closeAllConnections();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(0);
