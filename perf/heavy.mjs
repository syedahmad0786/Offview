// Heavy viewer perf fixture and measurement (round 2, lane B). See perf/README.md, "Heavy viewer fixture".
//   node perf/heavy.mjs all    [--ext extension] [--work perf/.heavy] [--label after]   record once (if needed), then measure
//   node perf/heavy.mjs record [--ext extension] [--work perf/.heavy] [--minutes 3]     40 tabs recorded with the real extension
//   node perf/heavy.mjs view   [--ext extension] [--work perf/.heavy] [--label L] [--profile] [--no-export] [--no-hidden]
// The recording stays in <work>/profile; the extension under test is copied to <work>/ext before every launch so its
// ID (derived from the path) and therefore its IndexedDB stay the same whichever code is measured.
// The viewer runs at device scale factor 2 in a 1920x1080 CSS-px window (3840x2160 device px, a 4K display at 200%).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launch, processTree } from './lib/browser.mjs';
import { startServer, PAGE_TYPES } from './server.mjs';
import { Agent } from './lib/agent.mjs';
import { FakeRng } from './lib/rng.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[' + new Date().toISOString().slice(11, 19) + ']', ...a);

function parseArgs(argv) {
  const o = { cmd: argv[2] || 'all', ext: path.join(here, '..', 'extension'), work: path.join(here, '.heavy'), minutes: 3, port: 8810, label: 'dev',
    profile: false, exportPhase: true, hiddenPhase: true, playSeconds: 20, dsf: 2, width: 1920, height: 1080, seed: 7, quality: 'full', out: null, hiddenSeconds: 70, cycles: 3, exportSeconds: 60, closeSeconds: [12, 30, 60, 120] };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i]; const v = () => argv[++i];
    if (a === '--ext') o.ext = path.resolve(v());
    else if (a === '--work') o.work = path.resolve(v());
    else if (a === '--minutes') o.minutes = Number(v());
    else if (a === '--port') o.port = Number(v());
    else if (a === '--label') o.label = v();
    else if (a === '--profile') o.profile = true;
    else if (a === '--trace') o.trace = true;
    else if (a === '--keep-profile') o.keepProfile = true;
    else if (a === '--phases') o.phases = v().split(',');
    else if (a === '--no-export') o.exportPhase = false;
    else if (a === '--no-hidden') o.hiddenPhase = false;
    else if (a === '--hidden-seconds') o.hiddenSeconds = Number(v());
    else if (a === '--play-seconds') o.playSeconds = Number(v());
    else if (a === '--dsf') o.dsf = Number(v());
    else if (a === '--size') { const [w, h] = v().split('x').map(Number); o.width = w; o.height = h; }
    else if (a === '--out') o.out = path.resolve(v());
    else if (a === '--fresh') o.fresh = true;
    else if (a === '--quality') o.quality = v();
    else if (a === '--cycles') o.cycles = Number(v());
    else if (a === '--mem-dump') o.memDump = true;
    else if (a === '--export-seconds') o.exportSeconds = Number(v());
    else if (a === '--close-seconds') o.closeSeconds = v().split(',').map(Number);
    else throw new Error('unknown argument ' + a);
  }
  return o;
}
const opts = parseArgs(process.argv);
const want = (ph) => !opts.phases || opts.phases.includes(ph);

// Headed under xvfb (screen big enough for 3840x2160 device px), like perf/run.mjs.
if (!process.env.DISPLAY && !process.env.ABX_PERF_XVFB) {
  if (spawnSync('which', ['xvfb-run']).status === 0) {
    const r = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 3840x2400x24', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, ABX_PERF_XVFB: '1' } });
    process.exit(r.status ?? 1);
  }
}
const headless = !process.env.DISPLAY && !process.env.ABX_PERF_XVFB;

const profileDir = () => path.join(opts.work, 'profile');
const metaFile = () => path.join(opts.work, 'recording.json');
const rawDir = () => path.join(opts.work, 'profile-raw');
function stageExt() {
  const dst = path.join(opts.work, 'ext');
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(opts.ext, dst, { recursive: true });
  return dst;
}
const extDirty = () => { try { return spawnSync('git', ['-C', opts.ext, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim() + (spawnSync('git', ['-C', opts.ext, 'status', '--porcelain', '.'], { encoding: 'utf8' }).stdout.trim() ? '+dirty' : ''); } catch { return null; } };

// ---------- the 40-tab plan ----------
// 6 Gmail-sized (one driven, five idle), 2 YouTube-, 3 X-, 3 LinkedIn-sized feeds, 26 lighter tabs (perf/pages).
function tabPlan(port) {
  const plan = [];
  const add = (type, seed, driven, heavy) => plan.push({ i: plan.length, type, seed, driven, heavy, url: 'http://' + type + '.localhost:' + port + '/?seed=' + seed + '&tab=' + plan.length });
  for (let k = 0; k < 6; k++) add('gmail', 11 + k, k === 0, true);
  for (let k = 0; k < 2; k++) add('yt', 21 + k, k === 0, true);
  for (let k = 0; k < 3; k++) add('x', 31 + k, k < 2, true);
  for (let k = 0; k < 3; k++) add('li', 41 + k, k < 2, true);
  for (let k = 0; plan.length < 40; k++) add(PAGE_TYPES[k % PAGE_TYPES.length], 51 + k, k < 5, false);
  return plan;
}

class HeavyAgent {
  constructor(session, type, seed) { this.a = new Agent(session, PAGE_TYPES.includes(type) ? type : 'feed', seed); this.type = type; this.r = new FakeRng(seed); }
  async step() {
    if (PAGE_TYPES.includes(this.type)) return this.a.step();
    const a = this.a;
    if (this.r.next() < 0.5) {
      const p = await a.locate('[data-item]', 'random', { scroll: false });
      if (p) await a.move(Math.min(p.x, p.w - 20), Math.max(60, Math.min(p.y, p.h - 20)));
      await a.wheel(this.r.int(300, 1400) * (this.r.next() < 0.2 ? -1 : 1));
      return 'scroll';
    }
    const sel = this.type === 'gmail' ? '[data-row] .bog' : '[data-item] [role=button], [data-item] a';
    await a.click(sel, 'random');
    return 'click';
  }
}

async function controlPage(b) {
  await sleep(1000);
  for (const t of (await b.targets()).filter((t) => t.type === 'page' && t.url.startsWith('chrome-extension://'))) await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  // A restored profile can close or replace its first tab while we attach: retry on a fresh target list.
  for (let i = 0; ; i++) {
    await sleep(500);
    const first = (await b.targets()).find((t) => t.type === 'page' && !t.url.startsWith('chrome-extension://'));
    try {
      const ctl = await b.attach(first.targetId);
      await ctl.send('Page.navigate', { url: 'chrome-extension://' + b.extId + '/manifest.json' });
      await sleep(800);
      ctl.targetId = first.targetId;
      return ctl;
    } catch (e) { if (i > 10) throw e; }
  }
}

// Per-tab event counts and first-snapshot sizes, read from IndexedDB with the extension's own db.js.
async function recordingStats(ctl, id) {
  return ctl.eval(async (id) => {
    const dbm = await import(chrome.runtime.getURL('db.js'));
    const db = await dbm.openDB();
    const d = await (dbm.loadSession || dbm.dumpSession)(db, id, {});
    const tabs = new Map();
    for (const c of d.chunks || []) {
      let ev = c.events; if (!ev && typeof c.json === 'string') { try { ev = JSON.parse(c.json); } catch { ev = []; } }
      const t = tabs.get(c.tabId) || { tabId: c.tabId, events: 0, mutations: 0, fullSnapshotBytes: 0, url: '' };
      for (const e of ev || []) {
        t.events++;
        if (e.type === 2 && !t.fullSnapshotBytes) t.fullSnapshotBytes = JSON.stringify(e).length;
        if (e.type === 3 && e.data && e.data.source === 0) t.mutations++;
        if (e.type === 4 && e.data && e.data.href && !t.url) t.url = e.data.href.replace(/[?#].*$/, '');
      }
      tabs.set(c.tabId, t);
    }
    return { chunks: (d.chunks || []).length, steps: (d.steps || []).length, tabs: [...tabs.values()] };
  }, id, 300000).catch((e) => ({ error: String(e) }));
}

async function stats() {
  const meta = JSON.parse(fs.readFileSync(metaFile(), 'utf8'));
  const b = await launch({ ext: stageExt(), headless, userDataDir: profileDir() });
  const ctl = await controlPage(b);
  meta.info = await recordingStats(ctl, meta.sessionId);
  fs.writeFileSync(metaFile(), JSON.stringify(meta, null, 2));
  printStats(meta.info);
  await b.close();
}
function printStats(info) {
  if (!info.tabs) { log('stats failed: ' + info.error); return; }
  const big = info.tabs.filter((t) => /gmail|\/\/yt\.|\/\/x\.|\/\/li\./.test(t.url)).map((t) => t.url.replace('http://', '').replace(/\.localhost.*/, '') + ' ' + (t.fullSnapshotBytes / 1e6).toFixed(1) + ' MB/' + t.mutations + ' mut');
  log('captured ' + info.tabs.length + ' tabs, ' + info.chunks + ' chunks, ' + info.steps + ' steps; heavy: ' + big.join('; '));
}

async function record() {
  if (opts.fresh) fs.rmSync(opts.work, { recursive: true, force: true });
  fs.mkdirSync(opts.work, { recursive: true });
  fs.rmSync(profileDir(), { recursive: true, force: true });
  const server = await startServer({ port: opts.port, heavy: true });
  const ext = stageExt();
  const b = await launch({ ext, headless, userDataDir: profileDir(), width: 1600, height: 1000 });
  log(b.version.product + (headless ? ' headless' : ' headed (xvfb)') + '; extension ' + b.extId + ' from ' + opts.ext + ' (' + extDirty() + ')');
  const ctl = await controlPage(b);
  const plan = tabPlan(opts.port);
  const ids = await ctl.eval(async (urls) => { const out = []; for (const u of urls) out.push((await chrome.tabs.create({ url: u, active: false })).id); return out; }, plan.map((p) => p.url));
  plan.forEach((p, k) => { p.tabId = ids[k]; });
  await ctl.eval(async (ids) => { const end = Date.now() + 90000; while (Date.now() < end) { const ts = await Promise.all(ids.map((i) => chrome.tabs.get(i).catch(() => null))); if (ts.every((t) => !t || t.status === 'complete')) return; await new Promise((r) => setTimeout(r, 500)); } }, ids);
  const targets = await b.targets();
  for (const p of plan) { const t = targets.find((x) => x.type === 'page' && x.url === p.url); p.targetId = t && t.targetId; }
  // Driven tabs and every heavy tab get CDP focus emulation (an attached agent), so they render and
  // emit mutations like visible tabs (Gmail: ~10/s with no input); light idle tabs stay hidden.
  const agents = [];
  for (const p of plan.filter((x) => (x.driven || x.heavy) && x.targetId)) {
    const s = await b.attach(p.targetId);
    await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (p.driven) agents.push({ p, agent: new HeavyAgent(s, p.type, opts.seed * 1000 + p.i) });
  }
  await b.cdp.send('Target.activateTarget', { targetId: plan[0].targetId });
  log('opened ' + plan.length + ' tabs (' + agents.length + ' agent-driven)');
  // Quality "full" (no idle throttling) by default: an idle Gmail tab then emits ~10 mutation events/s with no
  // input (about 1,800 in 3 minutes), the event volume of the round-1 session. "balanced" batches idle pages every 4 s.
  await ctl.eval(async (q) => { const cur = (await chrome.storage.local.get('abxSettings')).abxSettings || {}; cur.quality = q; await chrome.storage.local.set({ abxSettings: cur }); }, opts.quality);
  await sleep(3000);
  const st = await ctl.eval(async () => chrome.runtime.sendMessage({ cmd: 'start', opts: {} }));
  if (!st || !st.sessionId) throw new Error('start failed: ' + JSON.stringify(st));
  log('recording ' + st.sessionId + ' for ' + opts.minutes + ' min');
  const stopAt = Date.now() + opts.minutes * 60000;
  const r = new FakeRng(opts.seed);
  const loops = agents.map(async ({ p, agent }) => {
    await sleep(r.int(300, 4000));
    while (Date.now() < stopAt - 2000) {
      try { await agent.step(); } catch (e) { /* page busy: next step */ }
      await sleep(r.int(2500, 7000));
    }
  });
  // The visible tab rotates among the driven ones, like an agent working through its tabs.
  const rot = (async () => { let k = 0; while (Date.now() < stopAt - 5000) { await sleep(20000); const p = agents[++k % agents.length].p; await b.cdp.send('Target.activateTarget', { targetId: p.targetId }).catch(() => {}); } })();
  await Promise.all([...loops, rot]);
  await sleep(Math.max(0, stopAt - Date.now()));
  const stop = await ctl.eval(async () => chrome.runtime.sendMessage({ cmd: 'stop' }));
  log('stopped: ' + JSON.stringify(stop).slice(0, 200));
  await sleep(6000);
  const info = await recordingStats(ctl, st.sessionId);
  const meta = { sessionId: st.sessionId, quality: opts.quality, extId: b.extId, recordedAt: new Date().toISOString(), extension: extDirty(), minutes: opts.minutes, plan: plan.map(({ i, type, seed, driven, heavy, url }) => ({ i, type, seed, driven, heavy, url })), info };
  fs.writeFileSync(metaFile(), JSON.stringify(meta, null, 2));
  printStats(info);
  await b.close();
  server.close();
  // The viewer normally opens right after Stop, before the service worker compacts the chunks. Every view run
  // starts from this copy, so each one opens the same uncompacted recording (compaction then runs alongside).
  fs.rmSync(rawDir(), { recursive: true, force: true });
  fs.cpSync(profileDir(), rawDir(), { recursive: true });
  return meta;
}

// ---------- viewer measurement ----------
const PROBE = '(' + function () {
  if (window.top !== window || !/\/viewer\.html$/.test(location.pathname)) return;
  // first: the start of the frame after the one whose rAF first saw replayed content, i.e. after that content's paint
  const P = window.__perf = { frames: [], first: null, seen: false };
  function f(t) {
    P.frames.push(t);
    if (P.first == null && P.seen) P.first = t;
    else if (P.first == null) {
      const st = window.__abx && window.__abx.stage;
      if (st) {
        for (const tile of st.tiles.values()) {
          if (!tile.visible || !tile.r || (st.mode === 'director' && tile.role !== 'main')) continue;
          let d = null; try { d = tile.r.iframe.contentDocument; } catch (e) { d = null; }
          if (d && d.body && d.body.childElementCount) { P.seen = true; break; }
        }
      }
    }
    requestAnimationFrame(f);
  }
  requestAnimationFrame(f);
  // long animation frames over 200 ms with their longest scripts (where a worst frame comes from)
  P.loaf = [];
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.duration > 200) P.loaf.push({ at: Math.round(e.startTime), ms: Math.round(e.duration), render: Math.round(e.renderStart ? e.startTime + e.duration - e.renderStart : 0), style: Math.round(e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0), scripts: (e.scripts || []).sort((x, y) => y.duration - x.duration).slice(0, 3).map((x) => ({ ms: Math.round(x.duration), fn: x.sourceFunctionName, src: String(x.sourceURL || '').replace(/^.*\//, '') + ':' + x.sourceCharPosition, inv: x.invoker })) }); })
      .observe({ type: 'long-animation-frame', buffered: true });
  } catch (e) { /* not supported */ }
} + ')()';

function frameStats(frames, a, b) {
  const fr = frames.filter((t) => t >= a && t <= b);
  if (fr.length < 2) return { fps: 0, worstMs: Math.round(b - a), p95Ms: null, frames: fr.length };
  const d = []; for (let i = 1; i < fr.length; i++) d.push(fr[i] - fr[i - 1]);
  // a gap at the start or end of the window counts too
  d.push(fr[0] - a, b - fr[fr.length - 1]);
  const s = d.slice().sort((x, y) => x - y);
  return { fps: Math.round(((fr.length - 1) / ((fr[fr.length - 1] - fr[0]) / 1000)) * 10) / 10, worstMs: Math.round(s[s.length - 1]), p95Ms: Math.round(s[Math.floor(s.length * 0.95)]), over250: d.filter((x) => x > 250).length, frames: fr.length };
}

class MemSampler {
  constructor(pid) { this.pid = pid; this.samples = []; this.phase = 'boot'; }
  sample() {
    const tree = processTree(this.pid);
    const by = {};
    for (const p of tree) { by[p.type] = (by[p.type] || 0) + p.pss; }
    this.samples.push({ t: Date.now(), phase: this.phase, ext: by.extension || 0, gpu: by.gpu || by['gpu-process'] || 0, total: Object.values(by).reduce((s, x) => s + x, 0) });
  }
  start() { this.sample(); this.timer = setInterval(() => this.sample(), 500); }
  stop() { clearInterval(this.timer); this.sample(); }
  phaseStats(ph) {
    const s = this.samples.filter((x) => x.phase === ph);
    if (!s.length) return null;
    const mb = (x) => Math.round(x / 1048576);
    return { extPeakMB: mb(Math.max(...s.map((x) => x.ext))), extEndMB: mb(s[s.length - 1].ext), extMedianMB: mb(s.map((x) => x.ext).sort((a, b) => a - b)[Math.floor(s.length / 2)]), gpuPeakMB: mb(Math.max(...s.map((x) => x.gpu))) };
  }
}

async function view() {
  if (!fs.existsSync(metaFile())) { log('no recording in ' + opts.work + ': recording first'); await record(); }
  const meta = JSON.parse(fs.readFileSync(metaFile(), 'utf8'));
  if (fs.existsSync(rawDir()) && !opts.keepProfile) { fs.rmSync(profileDir(), { recursive: true, force: true }); fs.cpSync(rawDir(), profileDir(), { recursive: true }); }
  const ext = stageExt();
  const dl = path.join(opts.work, 'downloads');
  fs.mkdirSync(dl, { recursive: true });
  const b = await launch({ ext, headless, userDataDir: profileDir(), width: opts.width, height: opts.height + 87,
    extraArgs: ['--force-device-scale-factor=' + opts.dsf, '--auto-accept-this-tab-capture', '--disable-backgrounding-occluded-windows'] });
  if (b.extId !== meta.extId) throw new Error('extension id changed (' + b.extId + ' vs ' + meta.extId + ')');
  const code = extDirty();
  log('viewer run ' + opts.label + ': ' + b.version.product + ', extension ' + code + ', session ' + meta.sessionId);
  await b.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl }).catch(() => {});
  const ctl = await controlPage(b);
  const mem = new MemSampler(b.pid);
  mem.start();
  await sleep(2000);
  mem.phase = 'baseline';
  await sleep(2000);
  const res = { label: opts.label, extension: code, chromium: b.version.product, at: new Date().toISOString(), session: meta.sessionId, tabs: meta.info && meta.info.tabs ? meta.info.tabs.length : null, phases: {}, profiles: {}, traces: {} };
  const blank = 'about:blank#abx-heavy-viewer';
  const tabId = await ctl.eval(async (u) => (await chrome.tabs.create({ url: u, active: true })).id, blank);
  let target;
  for (let i = 0; i < 50 && !target; i++) { target = (await b.targets()).find((t) => t.type === 'page' && t.url === blank); if (!target) await sleep(100); }
  const s = await b.attach(target.targetId);
  await s.send('Page.enable');
  await s.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
  await b.cdp.send('Target.activateTarget', { targetId: target.targetId });
  const ev = (fn, arg) => s.eval(fn, arg, 120000);
  const now = () => ev(() => performance.now());
  const frames = async () => ev(() => window.__perf.frames.splice(0));
  let all = [];
  const pull = async () => { all = all.concat(await frames()); };
  const prof = async (name, fn) => {
    if (!opts.profile) return fn();
    await s.send('Profiler.enable'); await s.send('Profiler.setSamplingInterval', { interval: 500 }); await s.send('Profiler.start');
    try { return await fn(); } finally {
      const { profile } = await s.send('Profiler.stop', {}, 120000);
      const file = path.join(opts.work, opts.label + '-' + name + '.cpuprofile');
      fs.writeFileSync(file, JSON.stringify(profile));
      res.profiles[name] = { file, top: topSelf(profile, 15) };
    }
  };
  const key = async (k, code, vk) => { await s.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk }); if (k === ' ') await s.send('Input.dispatchKeyEvent', { type: 'char', text: ' ', key: ' ', code }); await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); };
  const space = () => key(' ', 'Space', 32);
  const counts = () => ev(() => { const st = window.__abx.stage; const t = [...st.tiles.values()]; return { live: t.filter((x) => x.r && x.tier === 'live').length, posters: t.filter((x) => x.r && x.tier === 'poster').length, replayers: t.filter((x) => x.r).length, iframes: document.querySelectorAll('iframe').length, dpr: devicePixelRatio, w: innerWidth, h: innerHeight, mode: window.__abx.mode }; });
  const heap = async () => { try { const h = await s.send('Runtime.getHeapUsage'); return Math.round(h.usedSize / 1048576); } catch { return null; } };

  // 1. open (Director)
  mem.phase = 'open';
  const url = 'chrome-extension://' + b.extId + '/viewer.html?session=' + encodeURIComponent(meta.sessionId);
  await prof('open', async () => {
    await s.send('Page.navigate', { url });
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) { const f = await ev(() => window.__perf && window.__perf.first).catch(() => null); if (f != null) break; await sleep(100); }
    await sleep(8000);
  });
  await pull();
  const first = await ev(() => window.__perf.first);
  const tOpen = await now();
  res.phases.open = { firstFrameMs: first != null ? Math.round(first) : null, ...frameStats(all, 0, tOpen), counts: await counts(), heapMB: await heap(), mem: mem.phaseStats('open') };
  log('open: first frame ' + res.phases.open.firstFrameMs + ' ms, worst frame ' + res.phases.open.worstMs + ' ms in the first ' + Math.round(tOpen / 1000) + ' s, ' + JSON.stringify(res.phases.open.counts) + ', ext ' + JSON.stringify(res.phases.open.mem));

  const play = async (name) => {
    mem.phase = name;
    await space();
    await sleep(1500);
    await frames();
    const a = await now();
    await prof(name, async () => {
      if (!opts.trace) return sleep(opts.playSeconds * 1000);
      await sleep(Math.max(0, opts.playSeconds - 6) * 1000);
      res.traces[name] = await traceFor(b, 5000);
    });
    const bb = await now();
    const fr = await frames();
    const T = await ev(() => ({ playing: window.__abx.playing, T: window.__abx.T - window.__abx.model.start }));
    await space();
    res.phases[name] = { ...frameStats(fr, a, bb), playing: T.playing, clockS: Math.round(T.T / 100) / 10, counts: await counts(), heapMB: await heap(), mem: mem.phaseStats(name) };
    if (res.traces[name]) log(name + ' trace (ms of main thread in 5 s): ' + JSON.stringify(res.traces[name]));
    log(name + ': ' + res.phases[name].fps + ' fps, worst ' + res.phases[name].worstMs + ' ms, p95 ' + res.phases[name].p95Ms + ' ms, >250 ms: ' + res.phases[name].over250 + ', ' + JSON.stringify(res.phases[name].counts) + ', ext ' + JSON.stringify(res.phases[name].mem));
    await sleep(1000);
  };
  // 2. Director at 1x
  if (want('director')) {
    await ev(() => { const st = window.__abx; st.T = st.model.playStart; st.stage.seek(st.T); });
    await sleep(1500);
    await play('director');
  }

  // 3. seeks: timeline clicks at fixed fractions, paused, each followed by 2.5 s
  mem.phase = 'seek';
  // A press on the lanes (not the ruler, which selects a range) scrubs to that point; the release ends the scrub.
  const seekOne = async (frac) => {
    const at = await ev(() => { const r = document.querySelector('#tlLanes').getBoundingClientRect(); const v = document.querySelector('#tlView').getBoundingClientRect(); return { x: v.left, y: r.top + Math.min(6, r.height / 2), w: v.width }; });
    const x = Math.round(at.x + at.w * frac);
    await frames();
    const T0 = await ev(() => window.__abx.T);
    const a = await now();
    await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y: at.y, button: 'left', clickCount: 1 });
    await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: at.y, button: 'left', clickCount: 1 });
    await sleep(2500);
    const bb = await now();
    const T1 = await ev(() => window.__abx.T);
    const st = frameStats(await frames(), a, bb);
    return { worstMs: st.worstMs, movedS: Math.round((T1 - T0) / 100) / 10 };
  };
  const seekRes = [];
  if (want('seek')) await prof('seek', async () => { for (const f of [0.8, 0.25, 0.6, 0.4, 0.95, 0.1]) seekRes.push(await seekOne(f)); });
  if (seekRes.length) {
  res.phases.seek = { seeks: seekRes, worstMs: Math.max(...seekRes.map((x) => x.worstMs)), counts: await counts(), mem: mem.phaseStats('seek') };
  log('seek: worst frame per seek ' + seekRes.map((x) => x.worstMs + ' ms (' + x.movedS + ' s)').join(', '));
  }

  // 4. Grid at 1x
  if (want('grid')) {
    await ev(() => document.querySelector('#mGrid').click());
    await sleep(4000);
    await ev(() => { const st = window.__abx; st.T = st.model.playStart; st.stage.seek(st.T); });
    await sleep(2000);
    await play('grid');
    await ev(() => document.querySelector('#mDirector').click());
    await sleep(3000);
  }

  // 4b. Grid operations (round 3, item 9: a 1.5 s worst frame in Grid at 2x/4x in the field): the worst frame of each
  // operation that can build many pages at once, measured separately: the mode switch, playing at 2x and 4x, a seek,
  // the idle-tabs toggle, the next grid page, and the switch back. Only with --phases gridops (or all phases).
  if (want('gridops') && opts.phases && opts.phases.includes('gridops')) {
    mem.phase = 'gridops';
    const ops = {};
    const op = async (name, fn, settle = 2500) => {
      await frames();
      await ev(() => window.__perf.loaf.splice(0)).catch(() => {});
      const a = await now();
      await fn();
      await sleep(settle);
      const bb = await now();
      const st = frameStats(await frames(), a, bb);
      const loaf = await ev(() => window.__perf.loaf.splice(0)).catch(() => []);
      ops[name] = { worstMs: st.worstMs, over250: st.over250, fps: st.fps, longFrames: loaf.sort((x, y) => y.ms - x.ms).slice(0, 3) };
      log('gridops ' + name + ': worst ' + st.worstMs + ' ms, >250 ms: ' + st.over250 + ', ' + st.fps + ' fps' + (loaf.length ? ' · longest: ' + JSON.stringify(ops[name].longFrames[0]) : ''));
    };
    await ev(() => { const st = window.__abx; st.T = st.model.playStart; st.stage.seek(st.T); });
    await sleep(1500);
    await prof('gridops', async () => {
      await op('switch to Grid', () => ev(() => document.querySelector('#mGrid').click()), 4000);
      await op('play 2x', async () => { await ev(() => document.querySelector('#speed [data-s="2"]').click()); await space(); await sleep(8000); await space(); });
      await op('play 4x', async () => { await ev(() => document.querySelector('#speed [data-s="4"]').click()); await space(); await sleep(8000); await space(); });
      await op('seek in Grid', () => ev(() => { const st = window.__abx; st.T = st.model.start + (st.model.end - st.model.start) * 0.3; st.stage.seek(st.T); }));
      await op('idle tabs shown', () => ev(() => { const b = document.querySelector('.st-pager [data-idle]'); if (b) b.click(); }), 4000);
      await op('next Grid page', () => ev(() => { const b = document.querySelector('.st-pager [data-p="1"]'); if (b) b.click(); }), 4000);
      await op('play 4x on page 2', async () => { await space(); await sleep(6000); await space(); });
      await op('switch to Director', () => ev(() => document.querySelector('#mDirector').click()), 3000);
      await ev(() => document.querySelector('#speed [data-s="1"]').click());
    });
    res.phases.gridops = ops;
  }

  // 5. video export (16:9, the dialog defaults), memory while exporting and after
  if (opts.exportPhase && want('export')) {
    mem.phase = 'export';
    const t0 = Date.now();
    await ev((ms) => { const s = window.__abx; s.tl.setSelection({ from: s.model.playStart, to: Math.min(s.model.end, s.model.playStart + ms) }); }, opts.exportSeconds * 1000);
    await ev(() => document.querySelector('#export').click());
    await sleep(800);
    await ev(() => { document.querySelector('[data-kind="video"]').click(); });
    await sleep(300);
    await ev(() => { const r = document.querySelector('[data-range="sel"]'); if (r) r.click(); const f = document.querySelector('[data-fmt="16x9"]'); if (f) f.click(); });
    await sleep(300);
    await ev(() => document.querySelector('[data-go]').click());
    let done = false;
    for (let i = 0; i < 600 && !done; i++) { await sleep(1000); done = await ev(() => !window.__abx.exporting && !!window.__abxLastExport).catch(() => false); }
    const info = await ev(() => { const x = { ...(window.__abxLastExport || {}) }; delete x.md; return x; }).catch(() => null);
    res.phases.export = { done, seconds: Math.round((Date.now() - t0) / 1000), info, mem: mem.phaseStats('export') };
    mem.phase = 'after-export';
    await ev(() => window.__abx.tl.setSelection(null)).catch(() => {});
    await sleep(8000);
    res.phases.afterExport = { counts: await counts(), mem: mem.phaseStats('after-export') };
    log('export: done=' + done + ' in ' + res.phases.export.seconds + ' s, ext ' + JSON.stringify(res.phases.export.mem) + '; after: ' + JSON.stringify(res.phases.afterExport));
  }

  // 6. viewer hidden (another tab in front), then shown again
  if (opts.hiddenPhase && want('hidden')) {
    mem.phase = 'hidden';
    await b.cdp.send('Target.activateTarget', { targetId: ctl.targetId });
    await ctl.eval(async (id) => { const t = await chrome.tabs.create({ url: 'about:blank', active: true }); return t.id; }).catch(() => {});
    await sleep(opts.hiddenSeconds * 1000);
    const hiddenCounts = await counts().catch(() => null);
    res.phases.hidden = { seconds: opts.hiddenSeconds, counts: hiddenCounts, mem: mem.phaseStats('hidden'), visibility: await ev(() => document.visibilityState).catch(() => null) };
    mem.phase = 'shown';
    await ctl.eval(async (id) => chrome.tabs.update(id, { active: true }), tabId);
    await b.cdp.send('Target.activateTarget', { targetId: target.targetId });
    await ev(() => { window.__perf.first = null; window.__perf.seen = false; window.__perf.frames.length = 0; });
    const a = await now();
    let f = null;
    for (let i = 0; i < 100 && f == null; i++) { await sleep(100); f = await ev(() => window.__perf.first); }
    await sleep(3000);
    res.phases.shown = { firstFrameMs: f != null ? Math.round(f - a) : null, counts: await counts(), mem: mem.phaseStats('shown') };
    log('hidden ' + opts.hiddenSeconds + ' s: ' + JSON.stringify(res.phases.hidden) + '; shown again: ' + JSON.stringify(res.phases.shown));
  }
  // 7. close the viewer: the extension process should fall back near its baseline; then open/close cycles
  // After each close: 12 s of samples, then a forced GC in the extension renderer (through the control page,
  // which shares the process and V8 isolate with every extension page) separates garbage from retained memory.
  // Then a critical memory-pressure signal (what Chrome sends when the machine runs short): what is left after
  // both is held, not just unreclaimed.
  const gc = async (name) => {
    // before the forced GC: the JS heap of the extension renderer's main isolate and, with --mem-dump, the allocators
    const before = await ctl.send('Runtime.getHeapUsage').then((h) => ({ usedMB: Math.round(h.usedSize / 1048576), totalMB: Math.round(h.totalSize / 1048576) })).catch(() => null);
    const dumpBefore = opts.memDump ? await memDump(b).catch((e) => String(e)) : undefined;
    if (before) log(name + ' before forced GC: JS heap ' + JSON.stringify(before) + (dumpBefore ? ' memory-infra ' + JSON.stringify(dumpBefore) : ''));
    mem.phase = name; await ctl.send('HeapProfiler.collectGarbage').catch(() => {}); await sleep(3000);
    const afterGc = mem.phaseStats(name);
    const heap = await ctl.send('Runtime.getHeapUsage').then((h) => ({ usedMB: Math.round(h.usedSize / 1048576), totalMB: Math.round(h.totalSize / 1048576) })).catch(() => null);
    // The service worker runs in the same process with its own V8 heap (compaction after Stop decompresses every chunk).
    const sw = (await b.targets()).find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://' + b.extId + '/'));
    let swHeap = null;
    if (sw) {
      const ss = await b.attach(sw.targetId);
      swHeap = await ss.send('Runtime.getHeapUsage').then((h) => ({ usedMB: Math.round(h.usedSize / 1048576), totalMB: Math.round(h.totalSize / 1048576) })).catch(() => null);
      await ss.send('HeapProfiler.collectGarbage').catch(() => {});
      await sleep(2000);
      swHeap.afterGc = mem.phaseStats(name);
      await b.cdp.send('Target.detachFromTarget', { sessionId: ss.sessionId }).catch(() => {});
    }
    const dump = opts.memDump ? await memDump(b).catch((e) => String(e)) : undefined;
    if (dump) log(name + ' memory-infra: ' + JSON.stringify(dump));
    mem.phase = name + '-pressure'; await ctl.send('Memory.simulatePressureNotification', { level: 'critical' }).catch((e) => log('pressure: ' + e.message)); await sleep(4000);
    return { ...afterGc, jsHeapBeforeGc: before, dumpBeforeGc: dumpBefore, jsHeap: heap, swHeap, dump, afterPressure: mem.phaseStats(name + '-pressure') };
  };
  mem.phase = 'closed-1';
  await ctl.eval(async (id) => chrome.tabs.remove(id), tabId).catch(() => {});
  // Without a forced GC, as in the field: the extension process at 12 s, then (round 3) at 30, 60 and 120 s.
  const tClose = Date.now();
  const unforced = {};
  for (const at of opts.closeSeconds) {
    await sleep(Math.max(0, tClose + at * 1000 - Date.now()));
    if (at === 12) res.phases.closed12 = mem.phaseStats('closed-1');
    unforced[at + 's'] = Math.round(mem.samples[mem.samples.length - 1].ext / 1048576);
    if (at > 12) mem.phase = 'closed-1-' + at;
  }
  log('closed, no forced GC: ' + JSON.stringify(unforced));
  res.phases.closedNoGc = unforced;
  res.phases.closed = [{ ...(res.phases.closed12 || mem.phaseStats('closed-1')), afterGc: await gc('gc-1') }];
  for (let c = 2; c <= opts.cycles; c++) {
    mem.phase = 'reopen-' + c;
    const id = await ctl.eval(async (u) => (await chrome.tabs.create({ url: u, active: true })).id, url);
    await sleep(12000);
    let vt = (await b.targets()).find((t) => t.type === 'page' && t.url.startsWith(url));
    if (vt) { const vs = await b.attach(vt.targetId); await vs.eval(() => { window.__abx.stage && window.__abx.stage; document.querySelector('#play').click(); }).catch(() => {}); await sleep(8000); }
    mem.phase = 'closed-' + c;
    await ctl.eval(async (i) => chrome.tabs.remove(i), id).catch(() => {});
    await sleep(12000);
    res.phases.closed.push({ open: mem.phaseStats('reopen-' + c), ...mem.phaseStats('closed-' + c), afterGc: await gc('gc-' + c) });
  }
  log('closed: ' + JSON.stringify(res.phases.closed));
  mem.phase = 'end';
  mem.stop();
  const inView = mem.samples.filter((x) => !['boot', 'baseline'].includes(x.phase));
  res.memory = { baselineMB: mem.phaseStats('baseline') && mem.phaseStats('baseline').extMedianMB, peakMB: Math.round(Math.max(...inView.map((x) => x.ext)) / 1048576), samples: mem.samples.map((x) => [x.t, x.phase, Math.round(x.ext / 1048576), Math.round(x.gpu / 1048576)]) };
  res.diag = await ctl.eval(async () => { const d = await chrome.runtime.sendMessage({ cmd: 'diag.export' }); const e = (d && (d.entries || (d.json && JSON.parse(d.json).entries))) || []; return e.filter((x) => x.type === 'viewer.fps' || /^export\./.test(x.type) || x.type === 'viewer.replayers' || x.type === 'viewer.loaded').slice(-40); }).catch((e) => String(e));
  const out = opts.out || path.join(here, 'results', 'heavy-' + opts.label + '.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(res, null, 2));
  log('memory: extension process peak ' + res.memory.peakMB + ' MB (baseline ' + res.memory.baselineMB + ' MB); results in ' + path.relative(process.cwd(), out));
  await b.close();
  return res;
}

// memory-infra dump (detailed): top-level allocators per renderer process over 50 MB, in MB.
async function memDump(b) {
  const events = [];
  const off = b.cdp.on((m) => { if (m.method === 'Tracing.dataCollected') events.push(...m.params.value); });
  await b.cdp.send('Tracing.start', { traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], excludedCategories: ['*'], memoryDumpConfig: { triggers: [] } }, transferMode: 'ReportEvents' });
  await b.cdp.send('Tracing.requestMemoryDump', { deterministic: true, levelOfDetail: 'detailed' });
  const done = b.cdp.waitFor((m) => m.method === 'Tracing.tracingComplete', 60000);
  await b.cdp.send('Tracing.end');
  await done;
  off();
  const out = {};
  for (const e of events) {
    const al = e.ph === 'v' && e.args && e.args.dumps && e.args.dumps.allocators;
    if (!al) continue;
    const size = (d) => (d && d.attrs && d.attrs.size ? parseInt(d.attrs.size.value, 16) : 0);
    const top = {};
    for (const [k, d] of Object.entries(al)) {
      const depth = k.split('/').length;
      if (depth === 1 || (depth === 2 && /^(blink_gc|partition_alloc|malloc|v8|skia|cc|gpu|media|web_cache|font_caches|discardable|canvas|blink_objects)\//.test(k) && size(d) > 8 << 20)) top[k] = Math.round(size(d) / 1048576);
    }
    const total = Object.entries(top).filter(([k]) => !k.includes('/')).reduce((a, [, v]) => a + v, 0);
    if (total > 50) out[e.pid] = Object.fromEntries(Object.entries(top).filter(([, v]) => v >= 4).sort((x, y) => y[1] - x[1]));
  }
  return out;
}

// Renderer main-thread time by trace event (devtools.timeline) over ms, for the busiest renderer: style, layout,
// paint, script. Nested events are counted in their own name and in their parents (RunTask = total busy).
async function traceFor(b, ms) {
  const events = [];
  const off = b.cdp.on((m) => { if (m.method === 'Tracing.dataCollected') events.push(...m.params.value); });
  await b.cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,toplevel', transferMode: 'ReportEvents' });
  await sleep(ms);
  const done = b.cdp.waitFor((m) => m.method === 'Tracing.tracingComplete', 60000);
  await b.cdp.send('Tracing.end');
  await done;
  off();
  const mains = new Set(events.filter((e) => e.name === 'thread_name' && e.args && e.args.name === 'CrRendererMain').map((e) => e.pid + ':' + e.tid));
  const per = new Map();
  for (const e of events) {
    if (e.ph !== 'X' || !mains.has(e.pid + ':' + e.tid)) continue;
    const k = e.pid + ':' + e.tid;
    const m = per.get(k) || new Map();
    m.set(e.name, (m.get(e.name) || 0) + (e.dur || 0) / 1000);
    per.set(k, m);
  }
  const busiest = [...per.values()].sort((x, y) => (y.get('RunTask') || 0) - (x.get('RunTask') || 0))[0] || new Map();
  const names = ['RunTask', 'FunctionCall', 'FireAnimationFrame', 'UpdateLayoutTree', 'Layout', 'PrePaint', 'Paint', 'Layerize', 'Commit', 'HitTest', 'ParseHTML', 'TimerFire', 'EventDispatch', 'MajorGC', 'MinorGC', 'V8.GC_SCAVENGER', 'IntersectionObserverController::computeIntersections'];
  const out = { windowMs: ms };
  for (const n of names) if (busiest.has(n)) out[n] = Math.round(busiest.get(n));
  return out;
}

// Self time per function from a .cpuprofile.
export function topSelf(profile, n = 15) {
  const self = new Map();
  const byId = new Map(profile.nodes.map((x) => [x.id, x]));
  const dts = profile.timeDeltas || [];
  (profile.samples || []).forEach((id, i) => { const nd = byId.get(id); if (!nd) return; const cf = nd.callFrame; const k = (cf.functionName || '(anon)') + ' ' + (cf.url || '').replace(/^chrome-extension:\/\/[^/]+\//, '') + ':' + (cf.lineNumber + 1); self.set(k, (self.get(k) || 0) + (dts[i] || 0)); });
  const total = [...self.values()].reduce((a, b) => a + b, 0) || 1;
  return [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ fn: k, ms: Math.round(v / 1000), pct: Math.round((v / total) * 1000) / 10 }));
}

const main = async () => {
  if (opts.cmd === 'record') await record();
  else if (opts.cmd === 'view') await view();
  else if (opts.cmd === 'stats') await stats();
  else if (opts.cmd === 'all') { if (!fs.existsSync(metaFile())) await record(); await view(); }
  else throw new Error('usage: node perf/heavy.mjs all|record|view [options]');
};
main().catch((e) => { console.error(e); process.exit(1); });
