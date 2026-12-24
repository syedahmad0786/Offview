// Sizes and times of per-tab files for a long recording (a measurement, run by hand). MINUTES sets the length.
// One tab is a busy feed, one a dashboard with drawn charts, one a page that is read and clicked now and then.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createJob, readJob } from '../../agent/jobs.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const minutes = Number(process.env.MINUTES || 30);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'os-')), agent = path.join(dir, 'agent');
process.env.OFFVIEW_EXPORT_DIR = path.join(dir, 'out');
fs.mkdirSync(agent, { mode: 0o700 });
fs.writeFileSync(permissionFile(agent), permissionRecord(), { mode: 0o600 });
const pages = {
  feed: `<ul id="l"></ul><script>let n=0;const w='amber river stone cloud paper signal harbor winter orange metal garden silver'.split(' ');setInterval(()=>{const t=Array.from({length:14},()=>w[Math.random()*w.length|0]).join(' ');l.insertAdjacentHTML('afterbegin','<li style="padding:8px;background:hsl('+(n*37%360)+' 70% 90%)">'+(++n)+' '+t+'</li>');if(n>30)l.lastChild.remove()},700)</script>`,
  board: `<div id="g" style="display:grid;grid-template-columns:repeat(8,1fr);gap:8px"></div><script>g.innerHTML='<div style="height:120px"></div>'.repeat(40);setInterval(()=>{for(const e of g.children){e.style.background='hsl('+(Math.random()*360|0)+' 60% 60%)';e.textContent=(Math.random()*1000).toFixed(1)}},1000)</script>`,
  read: `<button style="width:200px;height:60px" onclick="this.textContent='Read '+(this.n=(this.n||0)+1)">Next</button>${'<p>A long paragraph that a person reads slowly while nothing else on the page moves at all.</p>'.repeat(40)}`,
};
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<title>${req.url}</title><body style="font:18px sans-serif">${pages[req.url.slice(1)] || ''}`); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const cli = (args, token) => new Promise(resolve => execFile(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser', '--dir', agent],
  { timeout: 120000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } }, (e, out) => resolve(JSON.parse(out))));
const start = await cli(['start', 'Sizes']);
if (!start.id) throw new Error(JSON.stringify(start));
const driver = await chromium.connectOverCDP(start.address);
const ctx = driver.contexts()[0], tabs = [];
for (const name of Object.keys(pages)) {
  const page = tabs.length ? await ctx.newPage() : ctx.pages()[0];
  await page.goto(`http://127.0.0.1:${server.address().port}/${name}`);
  tabs.push(page);
}
for (const until = Date.now() + minutes * 60000; Date.now() < until;) { await tabs[2].click('button'); await tabs[2].mouse.wheel(0, 120); await delay(15000); }
await driver.close();
await cli(['stop', start.id], start.token);
const target = { dir: agent, owner: createHash('sha256').update('token:' + start.token).digest('hex') };
const { jobId } = await createJob({ ...target, recording: start.id, as: 'tabs' });
const began = Date.now();
let job;
for (let text; ;) {
  job = await readJob({ ...target, jobId });
  if (job.progress.text !== text) console.log(`${Math.round((Date.now() - began) / 1000)} s: ${text = job.progress.text}`);
  if (['done', 'failed', 'cancelled'].includes(job.state)) break;
  await delay(2000);
}
console.log(`${minutes} minutes recorded, exported in ${Math.round((Date.now() - began) / 60000)} min on ${os.availableParallelism()} CPUs, attempt ${job.attempt}`);
if (job.state !== 'done') console.log(JSON.stringify(job.reason));
for (const file of job.result?.files || []) {
  const seconds = file.path.endsWith('.mp4') ? Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file.path], { encoding: 'utf8' })) : null;
  console.log(`${path.basename(file.path)}: ${(file.bytes / 1024 ** 2).toFixed(1)} MB${seconds ? `, ${(seconds / 60).toFixed(1)} min` : ''}`);
}
console.log(JSON.stringify(job.result?.failed || []));
server.close();
server.closeAllConnections();
fs.rmSync(dir, { recursive: true, force: true });
