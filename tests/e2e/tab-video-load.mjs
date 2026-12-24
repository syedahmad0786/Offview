// The tab video limits (12 tabs, two clients): node tests/e2e/tab-video-load.mjs [--seconds 120] [--runs 3] [--video auto|all|off] [--testing]
// Limit it to two CPUs with: taskset -c 0,1 node tests/e2e/tab-video-load.mjs
// --press N starts N busy processes for the middle third of each run: video must give way, and only video.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { chromium } from 'playwright';
import { openBrowser } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { profileFolder, taskRoot } from '../../agent/tasks.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { libraryProfile, quitLibrary } from './library-lib.mjs';
import { processorSeconds, site } from './tab-video-lib.mjs';

const { values: o } = parseArgs({ options: { seconds: { type: 'string', default: '120' }, runs: { type: 'string', default: '3' },
  video: { type: 'string', default: 'auto' }, testing: { type: 'boolean' }, press: { type: 'string', default: '0' }, report: { type: 'boolean' } } });
const seconds = Number(o.seconds), press = Number(o.press);
const run = promisify(execFile);
const button = '<style>body{font:18px system-ui;margin:20px}</style><button id=b onclick="n.textContent=++k">go</button> <b id=n>0</b><script>k=0</script>';
const chat = '<div id=l style="height:420px;overflow:auto"></div><script>let w=0;setInterval(()=>{if(w++%60==0)l.append(document.createElement("p"));l.lastChild.append(" word"+w);l.scrollTop=1e9},60)</script>';
const heavy = '<canvas id=c width=900 height=420></canvas><script>let f=0;const x=c.getContext("2d");(function d(){f++;x.fillStyle="hsl("+f%360+",70%,60%)";x.fillRect((f*4)%860,(f*3)%380,60,60);requestAnimationFrame(d)})()</script>';
const calm = '<div id=t></div><ul id=u></ul><script>setInterval(()=>{t.textContent="tick "+Date.now()},1000);for(let i=0;i<60;i++){const e=document.createElement("li");e.textContent="row "+i+" lorem ipsum dolor sit amet";u.append(e)}</script>';
const pages = await site(Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['/' + i, `<title>${i}</title>` + button + (i === 0 ? chat : i <= 2 ? heavy : calm)])));
const exe = o.testing ? chromium.executablePath() : undefined;

async function once(n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true }); // Offview refuses a folder others can read
  const cli = async (args, token) => JSON.parse((await run(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser', '--dir', dir],
    { env: { ...process.env, ...(token && { OFFVIEW_TASK_TOKEN: token }) } })).stdout);
  const folder = profileFolder(taskRoot(dir), 'load');
  const read = async fn => {
    await quitLibrary(dir);
    const b = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir), browser: exe });
    try { return await fn(b); } finally { await b.close(); }
  };
  const busy = [];
  try {
    fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
    await read(() => {}); // the library's profile stays with the browser of this run
    const start = await cli(['start', 'Load ' + n, '--profile', 'load', '--video', o.video, ...(exe ? ['--browser', exe] : [])]);
    const clients = await Promise.all([0, 1].map(() => chromium.connectOverCDP(start.address)));
    const contexts = clients.map(c => c.contexts()[0]);
    const tabs = [contexts[0].pages()[0]];
    for (let i = 1; i < 12; i++) tabs.push(await contexts[i % 2].newPage());
    await Promise.all(tabs.map((p, i) => p.goto(pages.url + '/' + i)));
    await delay(9000);
    const cpu = () => processorSeconds(dir);
    const clicks = [];
    // time the host took from this virtual machine: a run with much of it says little about Offview
    const steal = () => { try { const v = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number); return { stolen: v[7], all: v.reduce((a, b) => a + b, 0) }; } catch { return null; } };
    const from = Date.now(), before = await cpu(), host = steal();
    const pressing = press && delay(seconds * 1000 / 3).then(async () => {
      for (let i = 0; i < press; i++) busy.push(spawn(process.execPath, ['-e', 'for(;;);']));
      await delay(seconds * 1000 / 3);
      busy.splice(0).forEach(c => c.kill());
    });
    await Promise.all([0, 1].map(async client => {
      for (let i = client; Date.now() - from < seconds * 1000; i += 2) {
        const at = Date.now();
        await tabs[1 + i % 11].click('#b');
        clicks.push({ at: at - from, ms: Date.now() - at });
        await delay(350);
      }
    }));
    await pressing;
    const now = steal();
    const cores = ((await cpu()) - before) / ((Date.now() - from) / 1000);
    for (const c of clients) await c.close();
    const stopped = await cli(['stop', start.id], start.token);
    const lanes = await read(async b => (await extensionPage(b, 'library.html')).evaluate(`Promise.all([import('./screen/store.js'), import('./db.js')]).then(async ([s, d]) => {
      const data = await d.loadSession(await d.openDB(), '${start.id}');
      return { clicks: data.steps.filter(x => x.kind === 'click').length, tabs: data.tabs.map(t => ({ tabId: t.tabId, title: t.title, chunks: data.chunks.filter(c => c.tabId === t.tabId).length })),
        lanes: (await s.getLanes(await s.openScreenDB(), '${start.id}')).map(({ act, decoderConfig, ...l }) => l) };
    })`));
    const q = (list, p) => { const v = list.map(c => c.ms).sort((a, b) => a - b); return v[Math.min(v.length - 1, Math.floor(v.length * p))]; };
    const third = seconds * 1000 / 3;
    const part = k => clicks.filter(c => c.at >= third * k && c.at < third * (k + 1));
    const kinds = {};
    for (const l of lanes.lanes) for (const p of l.parts) { const k = p.kind + (p.reason ? ':' + p.reason : ''); kinds[k] = Math.round((kinds[k] || 0) + (p.to - p.from) / 100) / 1; }
    const result = { cpus: os.availableParallelism(), browser: start.version, video: o.video, seconds, clicks: clicks.length, recorded: lanes.clicks, p50: q(clicks, 0.5), p95: q(clicks, 0.95), max: q(clicks, 1),
      ...(press && { thirds: [0, 1, 2].map(k => [q(part(k), 0.5), q(part(k), 0.95)]) }),
      cores: +cores.toFixed(2), ...(now && { stolenPercent: +((now.stolen - host.stolen) / (now.all - host.all) * 100).toFixed(1) }), lanes: lanes.lanes.length, live: lanes.lanes.filter(l => l.parts.some(p => p.kind === 'video')).length, frames: lanes.lanes.reduce((a, l) => a + l.frames, 0), mb: +(lanes.lanes.reduce((a, l) => a + l.bytes, 0) / 1e6).toFixed(1),
      tenths: kinds, gap: stopped.gap?.reason };
    console.log(JSON.stringify(result));
    if (process.env.KEEP_LOG) console.log(fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8'));
    if (!o.report) {
      assert.equal(lanes.clicks, clicks.length, 'every click is recorded');
      assert.ok(!stopped.gap, 'page capture has no gap');
      const measured = press ? part(2) : clicks;
      const lives = lanes.lanes.filter(l => l.parts.some(p => p.kind === 'video')).length;
      assert.ok(o.video !== 'auto' || press || seconds < 120 || os.availableParallelism() < 4 || lives === 12, 'every tab had live video: ' + lives);
      assert.ok(q(measured, 0.5) < 100 && q(measured, 0.95) < 250, 'clicks stay fast');
      if (press) assert.ok(lanes.lanes.some(l => l.parts.some(p => p.reason === 'load')), 'video gave way and says so');
    }
  } finally {
    busy.forEach(c => c.kill());
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
for (let i = 0; i < Number(o.runs); i++) await once(i + 1);
pages.close();
