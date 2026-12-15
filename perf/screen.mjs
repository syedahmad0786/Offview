// Screen-lane cost on a real X display: records N whole-screen sources for S seconds while the display's own
// content runs (start it yourself, e.g. a terminal that refreshes), then plays one lane back.
// Reports stored MB per minute, CPU (all Chromium processes) and memory (PSS per process type), and playback
// decode cost. Results go to perf/results/screen-<label>.json.
// Run: ABX_USE_DISPLAY=1 DISPLAY=:21 node perf/screen.mjs --label 4k-typical --seconds 60 --sources 2 [--quality light]
import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { memSampler } from '../tests/e2e/export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extension');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const label = arg('label', 'run'), seconds = Number(arg('seconds', 60)), nSources = Number(arg('sources', 1)), quality = arg('quality', 'standard');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-screen-perf-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: false, viewport: null,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen',
    '--window-position=2900,1500', '--window-size=900,600', '--no-first-run'],
});
const sampler = memSampler(profile);
const mem = () => sampler.take();
const cpu = () => {
  let ticks = 0;
  for (const d of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try { if (!fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').includes(profile)) continue; const f = fs.readFileSync('/proc/' + d + '/stat', 'utf8').split(') ')[1].split(' '); ticks += Number(f[11]) + Number(f[12]); } catch (e) { /* gone */ }
  }
  return ticks / 100;
};
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const E = (p) => 'chrome-extension://' + sw.url().split('/')[2] + '/' + p;
const ctl = ctx.pages()[0] || await ctx.newPage();
await ctl.goto(E('library.html'));
const cmd = (m) => ctl.evaluate((x) => chrome.runtime.sendMessage(x), m);
await ctl.evaluate((q) => chrome.storage.local.get('abxSettings').then((g) => chrome.storage.local.set({ abxSettings: Object.assign({}, g.abxSettings || {}, { screenQuality: q.q }) })), { q: quality });
const base = { cpu: cpu(), mem: mem() };
const st = await cmd({ cmd: 'start' });
const capP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('capture.html') });
await cmd({ cmd: 'screen.open' });
const cap = await capP;
await cap.click('#add-screen');
await cap.waitForFunction(() => window.__abxCapture && [...window.__abxCapture.sources.values()].some((s) => s.state === 'live'), null, { timeout: 20000 });
for (let i = 1; i < nSources; i++) {
  await cap.click('#add-screen');
  await cap.waitForFunction((n) => [...window.__abxCapture.sources.values()].filter((s) => s.state === 'live').length === n, i + 1, { timeout: 20000 });
}
const c0 = cpu(), t0 = Date.now();
const samples = [];
while (Date.now() - t0 < seconds * 1000) { await sleep(5000); samples.push(mem()); }
const c1 = cpu(), t1 = Date.now();
const live = await cap.evaluate(() => [...window.__abxCapture.sources.values()].map((s) => ({ name: s.name, stats: s.stats, config: s.config })));
await cmd({ cmd: 'stop' });
await sleep(3000);
const lanes = (await cmd({ cmd: 'screen.list', sessionId: st.sessionId })).lanes;

await ctl.bringToFront();
// playback: one lane, 20 s at 1x from the start, then 6 seeks
const pb = await ctl.evaluate(async ({ sid, laneId }) => {
  const { openScreenDB, getLane } = await import('./screen/store.js');
  const { ScreenLanePlayer } = await import('./screen/player.js');
  const db = await openScreenDB();
  const lane = await getLane(db, sid, laneId);
  const host = document.createElement('div'); host.style.cssText = 'position:fixed;inset:0;z-index:9;background:#000'; document.body.appendChild(host);
  const p = new ScreenLanePlayer({ db, sessionId: sid, lane, root: host, boxes: () => [] });
  p.canvas.style.cssText = 'width:100%;height:100%;object-fit:contain';
  await p.ready;
  const frames = [];
  let last = performance.now(), run = true;
  const tick = () => { const n = performance.now(); frames.push(n - last); last = n; if (run) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  p.play(0);
  await new Promise((r) => setTimeout(r, 20000));
  p.pause(); run = false;
  const seeks = [];
  const span = lane.endedAt - lane.startedAt;
  for (const f of [0.9, 0.1, 0.5, 0.7, 0.3, 0.95]) {
    const T = lane.startedAt + span * f, t = performance.now();
    p.show(T);
    while (!p.readyFor(T)) await new Promise((r) => setTimeout(r, 5));
    seeks.push(Math.round(performance.now() - t));
  }
  frames.sort((a, b) => a - b);
  const out = { decoded: p.stats.decoded, seeks, fpsAvg: Math.round(1000 / (frames.reduce((a, b) => a + b, 0) / frames.length)), p95FrameMs: Math.round(frames[Math.floor(frames.length * 0.95)]), w: lane.w, h: lane.h };
  p.destroy();
  return out;
}, { sid: st.sessionId, laneId: lanes[0].laneId });
const pbMem = mem();
const pbPeak = Math.round((pbMem.by['renderer-ext'] || {}).max || 0);

const min = (t1 - t0) / 60000;
const res = {
  label, quality, seconds: Math.round((t1 - t0) / 1000), sources: nSources,
  lanes: lanes.map((l) => ({ laneId: l.laneId, w: l.w, h: l.h, codec: l.codec, frames: l.frames, gops: l.gops, MB: +(l.bytes / 1e6).toFixed(2) })),
  mbPerMinPerSource: lanes.map((l) => +(l.bytes / 1e6 / ((l.endedAt - l.startedAt) / 60000)).toFixed(2)),
  config: live.map((s) => s.config), dropped: live.map((s) => s.stats.dropped), same: live.map((s) => s.stats.same), inFrames: live.map((s) => s.stats.inFrames),
  cpuPercentOfOneCore: Math.round((c1 - c0) / ((t1 - t0) / 1000) * 100),
  memMB: { baselineTotal: Math.round(base.mem.total), peakTotal: Math.round(Math.max(...samples.map((s) => s.total))), peakExtensionRenderer: Math.round(Math.max(...samples.map((s) => (s.by['renderer-ext'] || {}).max || 0))), peakGpu: Math.round(Math.max(...samples.map((s) => s.gpu))), afterPlayback: Math.round(pbMem.total), extensionRendererAfterPlayback: pbPeak },
  playback: pb,
};
fs.mkdirSync(path.join(root, 'perf/results'), { recursive: true });
fs.writeFileSync(path.join(root, 'perf/results/screen-' + label + '.json'), JSON.stringify(res, null, 2) + '\n');
console.log(JSON.stringify(res, null, 2));
await ctx.close();
void min;
