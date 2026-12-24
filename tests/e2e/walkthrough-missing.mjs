// What an agent's walkthrough says is missing is what its film lacks, also when the real video fails while the film is
// drawn. One recording with real tab video, in which a page takes 4.5 seconds to load while the video goes on. As it is,
// nothing is missing. Then the film is made with a fault in that load:
//   write: the page under the real picture cannot be written, and the rest of the shot is a card;
//   large: the real picture gives way to the rebuilt page. The next one is not there yet, so the one before still stands;
//   late:  the real picture does not come within 15 seconds, and the rest of the shot is a card.
//   node tests/e2e/walkthrough-missing.mjs
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { installExportWindowHook, root } from './export-lib.mjs';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'missing-'))), copy = path.join(base, 'offview'), dir = path.join(base, 'home');
process.env.OFFVIEW_EXPORT_DIR = path.join(base, 'exports');
fs.mkdirSync(copy);
fs.mkdirSync(dir, { mode: 0o700 });
for (const name of ['agent', 'extension', 'package.json']) fs.cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'));
const fault = path.join(copy, 'extension', 'test-fault.js');
installExportWindowHook(path.join(copy, 'extension'), () => {
  const files = import('./test-fault.js'), player = import('./screen/player.js');
  // each film has the next fault: a file of the extension cannot change while its library has a profile
  const film = Number(localStorage.films || 0);
  localStorage.films = film + 1;
  void Promise.all([files, player]).then(([{ faults, from, to }, { ScreenLanePlayer }]) => {
    const kind = faults[film];
    if (!kind) return;
    const { settled } = ScreenLanePlayer.prototype, { toDataURL } = HTMLCanvasElement.prototype, wanted = new WeakMap();
    const inside = p => p?.want >= from && p.want < to;
    ScreenLanePlayer.prototype.settled = function () {
      if (this.canvas) wanted.set(this.canvas, this);
      return kind === 'late' && inside(this) ? false : settled.call(this);
    };
    HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
      if (!inside(wanted.get(this)) || !this.classList.contains('tab-picture')) return toDataURL.call(this, type, quality);
      if (kind === 'write') throw new Error('size');
      return toDataURL.call(this, type, quality).replace(/=+$/, '') + 'A'.repeat(5_000_000);
    };
  });
});
const FAULTS = ['', 'write', 'large', 'late'];
const { permissionFile, permissionRecord } = await import(pathToFileURL(path.join(copy, 'agent/permission.mjs')).href);
const { closeLibrary } = await import(pathToFileURL(path.join(copy, 'agent/library.mjs')).href);

const COLOURS = ['#c03030', '#3060c0', '#208040'];
const server = http.createServer(async (req, res) => {
  const n = Number(req.url.slice(2));
  if (req.url[1] === 's') { await delay(n === 2 ? 4500 : 0); res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Page ${n}</title><script src="/s${n}"></script><body style="margin:0;background:${COLOURS[n]};color:#fff;font:40px sans-serif"><h1>Page ${n}</h1><button onclick="this.textContent='Done'">Go</button>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const offview = (args, token) => new Promise((resolve, reject) => execFile(process.execPath, ['agent/offview.mjs', ...args, '--dir', dir],
  { cwd: copy, timeout: 400000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } }, (error, stdout) => { try { resolve(JSON.parse(stdout)); } catch { reject(error); } }));
// Whether a page's strong colour is in the middle of the picture, ten times a second.
function pageShown(file) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'fps=10,crop=8:8:iw*.35:ih*.5,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  return Array.from({ length: raw.length / 3 }, (_, i) => Math.max(...raw.subarray(i * 3, i * 3 + 3)) - Math.min(...raw.subarray(i * 3, i * 3 + 3)) > 60);
}

try {
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const start = await offview(['start', 'Slow page', '--agent-browser', '--video', 'all', '--browser', process.env.OFFVIEW_STOCK_CHROME || chromium.executablePath()]);
  assert.ok(start.id, JSON.stringify(start));
  const driver = await chromium.connectOverCDP(start.address), page = driver.contexts()[0].pages()[0];
  let left;
  for (const n of COLOURS.keys()) {
    left = Date.now();
    await page.goto(`http://127.0.0.1:${server.address().port}/p${n}`);
    await delay(1500);
    await page.click('button');
    await delay(2500);
  }
  await driver.close();
  fs.writeFileSync(fault, `export const faults = ${JSON.stringify(FAULTS)}, from = ${left + 800}, to = ${left + 4200};\n`); // while the last page loads
  assert.equal((await offview(['stop', start.id, '--agent-browser'], start.token)).state, 'saved');

  async function film(kind) {
    const job = await offview(['export', start.id, '--as', 'walkthrough', '--wait'], start.token);
    assert.equal(job.state, 'done', JSON.stringify(job));
    const [video, facts, guide] = job.result.files.map(f => f.path), map = JSON.parse(fs.readFileSync(facts, 'utf8')), shown = pageShown(video);
    if (process.env.KEEP) fs.copyFileSync(video, path.join(process.env.KEEP, `${kind || 'none'}.mp4`));
    const said = job.result.omitted, report = fs.readFileSync(guide, 'utf8');
    console.log(kind || 'as it is', JSON.stringify({ omitted: map.omitted.map(o => [o.outFromMs, o.outToMs]), held: map.held?.map(o => [o.outFromMs, o.outToMs]), gaveWay: map.gaveWay?.map(o => [o.outFromMs, o.outToMs]), said }));
    assert.equal(job.result.rawPixels, true, 'it is the film with real video: ' + JSON.stringify(said));
    return { map, shown, said, report };
  }
  // every tenth of a second without a page is named, and nothing that is there
  function truthful({ map, shown }, kind) {
    const missing = t => map.omitted.some(o => t >= o.outFromMs && t < o.outToMs), edge = t => map.omitted.some(o => Math.abs(t - o.outFromMs) < 250 || Math.abs(t - o.outToMs) < 250);
    const wrong = shown.map((page, i) => [i * 100, page]).filter(([t, page]) => t > 300 && t < shown.length * 100 - 300 && !edge(t) && page === missing(t));
    assert.deepEqual(wrong, [], `${kind}: what is said to be missing is what the film lacks`);
  }

  const whole = await film('');
  truthful(whole, 'as it is');
  assert.deepEqual(whole.map.omitted, []);
  assert.ok(!whole.said.some(s => /page footage/.test(s)) && !/^- Missing/m.test(whole.report));
  for (const kind of FAULTS.slice(1)) {
    const made = await film(kind), ms = made.map.omitted.reduce((n, o) => n + o.outToMs - o.outFromMs, 0);
    truthful(made, kind);
    if (kind === 'large') {
      const { gaveWay = [], held = [] } = made.map, given = gaveWay.reduce((n, o) => n + o.outToMs - o.outFromMs, 0);
      assert.ok(ms === 0 && given > 1500, 'a page is always there: ' + JSON.stringify(made.map.omitted));
      assert.ok(held.some(o => o.outToMs - o.outFromMs > 1500), 'it is the one before: ' + JSON.stringify(held));
      assert.ok(made.said.some(s => s.includes(`For ${given / 1000} seconds the rebuilt page stands in`)), 'the answer says it: ' + JSON.stringify(made.said));
      assert.equal(made.report.match(/^- Rebuilt page for a real picture/gm)?.length, gaveWay.length, 'and the guide');
      continue;
    }
    assert.ok(ms > 1500, kind + ': ' + ms);
    assert.ok(made.said.some(s => s.startsWith(`The video is missing ${ms / 1000} second`)), 'the answer says it: ' + JSON.stringify(made.said));
    assert.match(made.report, /^> The video is missing /m);
    assert.equal(made.report.match(/^- Missing/gm)?.length, made.map.omitted.length, 'and the guide');
  }
  console.log('PASS');
} finally {
  await closeLibrary(dir).catch(() => {});
  server.close();
  server.closeAllConnections();
  if (!process.env.KEEP) fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(0);
