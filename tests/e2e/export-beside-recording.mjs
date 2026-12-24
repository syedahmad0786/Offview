// A live recording beside running exports: clicks must stay within the limits of a recording on its own (median under
// 100 ms, slowest 5% under 250 ms) and every click must be saved. RUNS and SECONDS set the length; run it under
// "taskset -c 0,1" for two CPUs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createJob, waitForJob } from '../../agent/jobs.mjs';
import { callLibrary } from '../../agent/library.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const runs = Number(process.env.RUNS || 3), seconds = Number(process.env.SECONDS || 120);
const browser = process.env.BROWSER || '/usr/bin/google-chrome-stable';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-'));
process.env.OFFVIEW_EXPORT_DIR = path.join(dir, 'exports-out');
const agent = path.join(dir, 'agent');
fs.mkdirSync(agent, { mode: 0o700 });
fs.writeFileSync(permissionFile(agent), permissionRecord(), { mode: 0o600 });
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<title>Work</title><body style="font:20px sans-serif"><button style="width:200px;height:80px" onclick="this.dataset.n=(+this.dataset.n||0)+1;this.textContent='Done '+this.dataset.n">Go</button>
    <ul id="l"></ul><script>let n=0;setInterval(()=>{l.insertAdjacentHTML('afterbegin','<li>Row '+(++n)+'</li>');if(n>40)l.lastChild.remove()},200)</script>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}/`;
const cli = (args, token) => new Promise(resolve => execFile(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser', '--dir', agent],
  { timeout: 120000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } }, (e, out) => resolve(JSON.parse(out))));

async function begin(profile, tabs) {
  const start = await cli(['start', 'Load', '--profile', profile, '--browser', browser]);
  assert.ok(start.id, JSON.stringify(start));
  const driver = await chromium.connectOverCDP(start.address);
  const ctx = driver.contexts()[0], pages = [ctx.pages()[0]];
  while (pages.length < tabs) pages.push(await ctx.newPage());
  for (const page of pages) await page.goto(site);
  return { ...start, pages, async stop() { await driver.close(); return cli(['stop', start.id], start.token); } };
}
async function clicks(pages, ms) {
  const times = [], until = Date.now() + ms;
  for (let i = 0; Date.now() < until; i++) {
    const at = performance.now();
    await pages[i % pages.length].mouse.click(60, 40);
    times.push(performance.now() - at);
    await delay(250);
  }
  return times;
}
const at = (times, q) => Math.round(times.slice().sort((a, b) => a - b)[Math.floor(times.length * q)]);
const line = times => `${times.length} clicks, median ${at(times, 0.5)} ms, slowest 5% from ${at(times, 0.95)} ms, longest ${at(times, 0.9999)} ms`;

const source = await begin('source', 4);
await clicks(source.pages, 30000);
await source.stop();
const digest = token => createHash('sha256').update('token:' + token).digest('hex');
const owner = digest(source.token);
console.log(`${os.availableParallelism()} CPUs, ${browser}`);
const failures = [];
for (let run = 1; run <= runs; run++) {
  const live = await begin('live', 4);
  await delay(2000);
  const alone = await clicks(live.pages, 20000);
  let going = true, finished = 0;
  const exporting = (async () => {
    for (let i = 0; going; i++) {
      const { jobId } = await createJob({ dir: agent, owner, recording: source.id, as: i % 2 ? 'walkthrough' : 'tabs' });
      const job = await waitForJob({ dir: agent, owner, jobId });
      assert.equal(job.state, 'done', JSON.stringify(job));
      finished++;
    }
  })();
  const beside = await clicks(live.pages, seconds * 1000);
  going = false;
  const shown = (await Promise.all(live.pages.map(page => page.evaluate(() => +document.querySelector('button').dataset.n || 0)))).reduce((a, b) => a + b);
  const at0 = Date.now();
  const stopped = await live.stop();
  const stopMs = Date.now() - at0;
  assert.equal(stopped.state, 'saved', JSON.stringify(stopped));
  await exporting;
  const { steps } = await callLibrary({ dir: agent, owner: digest(live.token), id: live.id }, 'recording.get', { limit: 5000 });
  const saved = steps.filter(s => s.kind === 'click').reduce((n, s) => n + (s.count || 1), 0);
  console.log(`run ${run}: alone  ${line(alone)}\n       beside ${line(beside)}; ${finished} exports done; ${saved}/${alone.length + beside.length} clicks saved; Stop took ${stopMs} ms`);
  assert.equal(shown, alone.length + beside.length);
  if (saved !== shown || at(beside, 0.5) >= 100 || at(beside, 0.95) >= 250) failures.push(run);
}
server.close();
server.closeAllConnections();
fs.rmSync(dir, { recursive: true, force: true });
assert.deepEqual(failures, [], 'runs over the limits');
