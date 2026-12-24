// Offview performance harness.
//   node perf/run.mjs --ext <extension dir> --tabs 6|12|25 --minutes N --label v0.1|v1
//                     [--freeze K] [--discard K] [--hold-frozen K] [--kill-sw] [--control] [--headless]
//                     [--settings '<json merged into abxSettings>'] [--suffix name] [--real]
//                     [--gap-ms 3000] [--no-viewer] [--port 8710] [--seed 1] [--compact] [--blur-compare]
// Writes perf/results/<label>-<tabs>[-suffix][-control].json and prints a summary.
// Each run writes its numbers to perf/results.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launch, processTree } from './lib/browser.mjs';
import { startServer, PAGE_TYPES } from './server.mjs';
import { Agent } from './lib/agent.mjs';
import { analyzeSession } from './lib/analyze.js';
import { summarize } from './lib/summary.mjs';
import { inspectIdb } from './lib/idbdisk.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const o = { holdFrozen: 0, tabs: 6, minutes: 3, label: 'dev', freeze: 0, discard: 0, killSw: false, control: false, headless: false, port: 8710, seed: 1, gapMs: 3000, viewer: true, settings: null, suffix: '', real: false, fpsSeconds: 10 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === '--ext') o.ext = path.resolve(v());
    else if (a === '--tabs') o.tabs = Number(v());
    else if (a === '--minutes') o.minutes = Number(v());
    else if (a === '--label') o.label = v();
    else if (a === '--freeze') o.freeze = Number(v());
    else if (a === '--discard') o.discard = Number(v());
    else if (a === '--kill-sw') o.killSw = true;
    else if (a === '--hold-frozen') o.holdFrozen = Number(v());
    else if (a === '--blur-compare') o.blurCompare = true;
    else if (a === '--compact') o.compact = true;
    else if (a === '--per-tab-css') o.perTabCss = true;
    else if (a === '--control') o.control = true;
    else if (a === '--headless') o.headless = true;
    else if (a === '--port') o.port = Number(v());
    else if (a === '--seed') o.seed = Number(v());
    else if (a === '--gap-ms') o.gapMs = Number(v());
    else if (a === '--no-viewer') o.viewer = false;
    else if (a === '--settings') o.settings = JSON.parse(v());
    else if (a === '--suffix') o.suffix = v();
    else if (a === '--real') o.real = true;
    else if (a === '--fps-seconds') o.fpsSeconds = Number(v());
    else if (a === '--types') o.types = v().split(',');
    else if (a === '--verbose') o.verbose = true;
    else throw new Error('unknown argument ' + a);
  }
  if (!o.ext) throw new Error('--ext <path to extension dir> is required');
  return o;
}

const REAL_SITES = [
  'https://en.wikipedia.org/wiki/Flight_recorder',
  'https://news.ycombinator.com/',
  'https://httpbin.org/forms/post',
  'https://github.com/explore',
  'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
];

const opts = parseArgs(process.argv);

// Headed rendering is the realistic default. Without a display, re-run under xvfb-run.
if (!opts.headless && !process.env.DISPLAY && !process.env.ABX_PERF_XVFB) {
  const hasXvfb = spawnSync('which', ['xvfb-run']).status === 0;
  if (hasXvfb) {
    const r = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 1920x1080x24', process.execPath, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, ABX_PERF_XVFB: '1' } });
    process.exit(r.status ?? 1);
  }
  opts.headless = true;
}
const renderMode = opts.headless ? 'headless=new' : process.env.ABX_PERF_XVFB ? 'headed (xvfb-run, 1920x1080x24)' : 'headed';

function log(...a) { console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a); }

function dirSize(p) {
  try { return Number(execFileSync('du', ['-sb', p], { encoding: 'utf8' }).split('\t')[0]); } catch { return 0; }
}

class CpuSampler {
  constructor(rootPid) { this.rootPid = rootPid; this.procs = new Map(); this.memPeak = {}; this.timer = null; }
  sample() {
    const tree = processTree(this.rootPid);
    const mem = {};
    for (const p of tree) {
      const cur = this.procs.get(p.pid);
      if (!cur) this.procs.set(p.pid, { type: p.type, first: this.started ? 0 : p.cpu, last: p.cpu, bornDuring: !!this.started });
      else cur.last = p.cpu;
      mem[p.type] = mem[p.type] || { pss: 0, rss: 0, count: 0 };
      mem[p.type].pss += p.pss; mem[p.type].rss += p.rss; mem[p.type].count++;
    }
    const total = Object.values(mem).reduce((s, m) => s + m.pss, 0);
    if (!this.memPeak.total || total > this.memPeak.total) this.memPeak = { total, byType: mem };
    this.lastMem = { total, byType: mem };
    return tree;
  }
  start() { this.sample(); this.started = true; this.t0 = Date.now(); this.timer = setInterval(() => this.sample(), 2000); }
  stop() {
    clearInterval(this.timer); this.sample(); this.t1 = Date.now();
    const byType = {};
    for (const p of this.procs.values()) {
      byType[p.type] = byType[p.type] || { cpuSec: 0, processes: 0 };
      byType[p.type].cpuSec += Math.max(0, p.last - p.first);
      byType[p.type].processes++;
    }
    for (const k of Object.keys(byType)) byType[k].cpuSec = Math.round(byType[k].cpuSec * 100) / 100;
    const total = Object.values(byType).reduce((s, x) => s + x.cpuSec, 0);
    return { windowSec: (this.t1 - this.t0) / 1000, totalCpuSec: Math.round(total * 100) / 100, byType, memEnd: this.lastMem, memPeak: this.memPeak };
  }
}

async function main() {
  const outDir = path.join(here, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const name = `${opts.label}-${opts.real ? 'real' : opts.tabs}${opts.suffix ? '-' + opts.suffix : ''}${opts.control ? '-control' : ''}`;
  const server = await startServer({ port: opts.port, perTabCss: !!opts.perTabCss });
  const b = await launch({ ext: opts.ext, headless: opts.headless });
  const manifest = JSON.parse(fs.readFileSync(path.join(opts.ext, 'manifest.json'), 'utf8'));
  log(`${b.version.product} ${renderMode}; extension ${manifest.name} ${manifest.version} (${b.extId}); run ${name}`);
  const result = {
    name, label: opts.label, control: opts.control, opts: { ...opts, ext: path.relative(process.cwd(), opts.ext) || opts.ext },
    env: { chromium: b.version.product, renderMode, cpus: (await import('node:os')).cpus().length, cpuModel: (await import('node:os')).cpus()[0].model, memGB: Math.round((await import('node:os')).totalmem() / 1e9), platform: `${process.platform} ${process.arch}`, node: process.version },
    extension: { name: manifest.name, version: manifest.version, commit: (() => { try { return execFileSync('git', ['-C', opts.ext, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } })(), contentScripts: !!(manifest.content_scripts && manifest.content_scripts.length) },
    startedAtIso: new Date().toISOString(), profileDir: b.dir, extId: b.extId, pages: opts.perTabCss ? 'mail CSS per tab' : 'mail CSS shared across tabs',
  };

  // Control page: an extension-origin document with no scripts of its own (manifest.json),
  // so it has chrome.* APIs and IndexedDB access without adding load.
  await sleep(1000);
  // Close pages the extension opens by itself on install (v1 opens a welcome page in the library).
  const installPages = (await b.targets()).filter((t) => t.type === 'page' && t.url.startsWith('chrome-extension://'));
  for (const t of installPages) await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  result.openedOnInstall = installPages.map((t) => t.url.replace(/^chrome-extension:\/\/[^/]+/, ''));
  const firstPage = (await b.targets()).find((t) => t.type === 'page');
  const ctl = await b.attach(firstPage.targetId);
  await ctl.send('Page.navigate', { url: `chrome-extension://${b.extId}/manifest.json` });
  await sleep(800);
  const sendCmd = (msg) => ctl.eval(async (m) => { try { return await chrome.runtime.sendMessage(m); } catch (e) { return { error: String(e) }; } }, msg);
  if (opts.settings) {
    await ctl.eval(async (patch) => {
      const cur = (await chrome.storage.local.get('abxSettings')).abxSettings || {};
      const merge = (a, b) => { for (const k of Object.keys(b)) a[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) ? merge(a[k] && typeof a[k] === 'object' ? a[k] : {}, b[k]) : b[k]; return a; };
      await chrome.storage.local.set({ abxSettings: merge(cur, patch) });
    }, opts.settings);
    result.settings = opts.settings;
  }

  // Open the agent tabs in the background, cycling through page types.
  const plan = [];
  for (let i = 0; i < (opts.real ? REAL_SITES.length : opts.tabs); i++) {
    const types = opts.types || PAGE_TYPES;
    const type = opts.real ? 'real' : types[i % types.length];
    const url = opts.real ? REAL_SITES[i] : `http://${type}.localhost:${opts.port}/?seed=${opts.seed + i}&tab=${i}`;
    plan.push({ i, type, url, driven: opts.real ? true : i % 2 === 0 });
  }
  const created = await ctl.eval(async (urls) => {
    const out = [];
    for (const u of urls) out.push((await chrome.tabs.create({ url: u, active: false })).id);
    return out;
  }, plan.map((p) => p.url));
  plan.forEach((p, k) => { p.tabId = created[k]; });
  await ctl.eval(async (ids) => {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const tabs = await Promise.all(ids.map((id) => chrome.tabs.get(id)));
      if (tabs.every((t) => t.status === 'complete')) return true;
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }, created);
  const targets = await b.targets();
  for (const p of plan) {
    const t = opts.real
      ? targets.filter((x) => x.type === 'page' && !plan.some((q) => q.targetId === x.targetId)).find((x) => x.url.startsWith(new URL(p.url).origin))
      : targets.find((x) => x.type === 'page' && x.url.includes(`tab=${p.i}`));
    p.targetId = t && t.targetId;
  }
  // Freeze and discard idle tabs (memory saver), picked from the end so driven tabs keep running.
  const idle = plan.filter((p) => !p.driven).reverse();
  const freezeSet = idle.slice(0, opts.freeze);
  const discardSet = idle.slice(opts.freeze, opts.freeze + opts.discard);
  const holdSet = idle.slice(opts.freeze + opts.discard, opts.freeze + opts.discard + opts.holdFrozen);
  if (freezeSet.length < opts.freeze || discardSet.length < opts.discard || holdSet.length < opts.holdFrozen) log('warning: not enough idle tabs for the requested freeze/discard counts');
  for (const p of plan) { p.freeze = freezeSet.includes(p); p.discard = discardSet.includes(p); p.hold = holdSet.includes(p); }
  // Agent-driven tabs: attach and enable focus emulation, as CDP-driven agents (Playwright,
  // Puppeteer) do; this makes them render as visible. Idle tabs stay hidden and throttled.
  const agents = [];
  for (const p of plan.filter((x) => x.driven && x.targetId)) {
    p.session = await b.attach(p.targetId);
    await p.session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    agents.push({ p, agent: new Agent(p.session, p.type, opts.seed * 1000 + p.i) });
  }
  const fg = plan.find((p) => p.driven) || plan[0];
  await b.cdp.send('Target.activateTarget', { targetId: fg.targetId });
  log(`opened ${plan.length} tabs (${agents.length} agent-driven, ${freezeSet.length} to freeze, ${discardSet.length} to discard, ${holdSet.length} frozen throughout)`);
  await sleep(4000);
  // Memory saver before Start: these tabs are frozen before recording starts and stay frozen.
  for (const p of holdSet) {
    const s = await b.attach(p.targetId);
    try { await s.send('Page.setWebLifecycleState', { state: 'frozen' }); p.heldAt = Date.now(); } catch (e) { log(`hold-freeze tab ${p.i} failed: ${e.message}`); }
    await b.cdp.send('Target.detachFromTarget', { sessionId: s.sessionId }).catch(() => {});
  }
  if (holdSet.length) { log(`froze ${holdSet.length} tabs before Start (kept frozen)`); await sleep(1000); }

  const estimate = () => ctl.eval(async () => { const e = await navigator.storage.estimate(); return { usage: e.usage, quota: e.quota, details: e.usageDetails || null }; });
  const idbDir = () => {
    const d = path.join(b.dir, 'Default', 'IndexedDB');
    if (!fs.existsSync(d)) return 0;
    return fs.readdirSync(d).filter((f) => f.includes(b.extId)).reduce((s, f) => s + dirSize(path.join(d, f)), 0);
  };
  result.storageBefore = { estimate: await estimate(), idbDiskBytes: idbDir() };

  const cpu = new CpuSampler(b.pid);
  const swHeap = async () => {
    const sw = (await b.targets()).find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${b.extId}/`));
    if (!sw) return null;
    const s = await b.attach(sw.targetId);
    try { return await s.send('Runtime.getHeapUsage', {}, 10000); } catch { return null; } finally { await b.cdp.send('Target.detachFromTarget', { sessionId: s.sessionId }).catch(() => {}); }
  };
  const heapSamples = [];

  // ---- start ----
  const durMs = opts.minutes * 60000;
  cpu.start();
  const tStart = Date.now();
  if (!opts.control) {
    const st = await sendCmd({ cmd: 'start', opts: {} });
    result.startReply = st;
    if (!st || st.error || !st.sessionId) throw new Error('start failed: ' + JSON.stringify(st));
    result.sessionId = st.sessionId;
    log(`recording session ${st.sessionId}`);
  } else log('control run: not recording');

  const events = [];
  const excluded = {};
  for (const p of holdSet) excluded[p.tabId] = [[0, Number.MAX_SAFE_INTEGER]];
  const after = {};
  const stopAt = tStart + durMs;
  let running = true;
  const agentLoops = agents.map(async ({ p, agent }) => {
    await sleep(agent.r.int(200, 3000));
    while (running && Date.now() < stopAt) {
      try { const a = await agent.step(); if (opts.verbose) log(`tab ${p.i} ${p.type}: ${a}`); } catch (e) { agent.errors++; if (agent.errors < 4) log(`agent tab ${p.i} (${p.type}): ${e.message.slice(0, 120)}`); }
      await sleep(agent.r.int(1500, 5000));
    }
  });
  const rotate = (async () => {
    const driven = plan.filter((p) => p.driven && p.targetId);
    let k = 0;
    while (running && Date.now() < stopAt - 1000) {
      await sleep(20000);
      if (!running || !driven.length) break;
      const p = driven[++k % driven.length];
      await b.cdp.send('Target.activateTarget', { targetId: p.targetId }).catch(() => {});
    }
  })();
  const at = (frac, fn) => (async () => { await sleep(Math.max(0, tStart + durMs * frac - Date.now())); if (running) await fn(); })();
  const scheduled = [];
  if (freezeSet.length) {
    const sessions = new Map();
    scheduled.push(at(0.25, async () => {
      for (const p of freezeSet) {
        const s = await b.attach(p.targetId); sessions.set(p, s);
        try { await s.send('Page.setWebLifecycleState', { state: 'frozen' }); p.frozenAt = Date.now(); events.push({ t: p.frozenAt - tStart, what: `froze tab ${p.i} (${p.type})` }); } catch (e) { events.push({ t: Date.now() - tStart, what: `freeze tab ${p.i} failed: ${e.message}` }); }
      }
      log(`froze ${freezeSet.length} tabs`);
    }));
    scheduled.push(at(0.6, async () => {
      for (const p of freezeSet) {
        const s = sessions.get(p);
        if (!s) continue;
        try { await s.send('Page.setWebLifecycleState', { state: 'active' }); p.resumedAt = Date.now(); events.push({ t: p.resumedAt - tStart, what: `resumed tab ${p.i}` }); } catch (e) { events.push({ t: Date.now() - tStart, what: `resume tab ${p.i} failed: ${e.message}` }); }
        await b.cdp.send('Target.detachFromTarget', { sessionId: s.sessionId }).catch(() => {});
        if (p.frozenAt) excluded[p.tabId] = [[p.frozenAt, (p.resumedAt || Date.now()) + 1500]];
        if (p.resumedAt) after[p.tabId] = p.resumedAt;
      }
      log(`resumed ${freezeSet.length} tabs`);
    }));
  }
  if (discardSet.length) {
    scheduled.push(at(0.35, async () => {
      for (const p of discardSet) {
        const r = await ctl.eval(async (id) => { try { const t = await chrome.tabs.discard(id); return { id: t && t.id, discarded: t && t.discarded }; } catch (e) { return { error: String(e) }; } }, p.tabId);
        p.discardedAt = Date.now();
        p.discardReply = r;
        if (r && r.id && r.id !== p.tabId) { p.oldTabId = p.tabId; p.tabId = r.id; }
        events.push({ t: p.discardedAt - tStart, what: `discarded tab ${p.i} (${p.type}) -> ${JSON.stringify(r)}` });
      }
      log(`discarded ${discardSet.length} tabs`);
    }));
    scheduled.push(at(0.65, async () => {
      for (const p of discardSet) {
        const r = await ctl.eval(async (id) => { try { await chrome.tabs.reload(id); return 'ok'; } catch (e) { return String(e); } }, p.tabId);
        p.reloadedAt = Date.now();
        events.push({ t: p.reloadedAt - tStart, what: `reloaded tab ${p.i}: ${r}` });
        const ex = [p.discardedAt, p.reloadedAt + 3000];
        excluded[p.tabId] = [ex];
        if (p.oldTabId) excluded[p.oldTabId] = [ex];
        after[p.tabId] = p.reloadedAt;
      }
      log(`reloaded ${discardSet.length} discarded tabs`);
    }));
  }
  if (opts.killSw) {
    scheduled.push(at(0.5, async () => {
      const swTarget = async () => (await b.targets()).find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${b.extId}/`));
      // A marker on the worker global tells a real restart (fresh global) from a surviving worker.
      const marker = async (set) => {
        const t = await swTarget();
        if (!t) return null;
        const s = await b.attach(t.targetId);
        try { return await s.eval(set ? 'self.__abxPerfMarker = 1' : 'self.__abxPerfMarker || 0'); } finally { await b.cdp.send('Target.detachFromTarget', { sessionId: s.sessionId }).catch(() => {}); }
      };
      await marker(true);
      const versions = [];
      const off = b.cdp.on((m) => { if (m.method === 'ServiceWorker.workerVersionUpdated' && m.sessionId === ctl.sessionId) versions.push(...m.params.versions); });
      await ctl.send('ServiceWorker.enable');
      await sleep(500);
      off();
      const running = versions.filter((v) => v.scriptURL.startsWith(`chrome-extension://${b.extId}/`) && v.runningStatus === 'running');
      for (const v of running) await ctl.send('ServiceWorker.stopWorker', { versionId: v.versionId }).catch(() => {});
      await ctl.send('ServiceWorker.disable').catch(() => {});
      const killedAt = Date.now();
      await sleep(1000);
      if ((await marker(false)) === 1) {
        const t = await swTarget();
        if (t) await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
        await sleep(1000);
      }
      const ping = await sendCmd({ cmd: 'stats' });
      const survived = (await marker(false)) === 1;
      result.swKill = { at: killedAt - tStart, method: 'ServiceWorker.stopWorker', restarted: !survived, recordingAfter: ping && (ping.error || (ping.state && ping.state.recording)) };
      events.push({ t: killedAt - tStart, what: `stopped the extension service worker; fresh worker after=${!survived}; still recording=${JSON.stringify(result.swKill.recordingAfter)}` });
      log(`killed SW (fresh worker: ${!survived})`);
    }));
  }
  scheduled.push(at(0.5, async () => { heapSamples.push({ t: Date.now() - tStart, heap: await swHeap() }); }));
  const progress = setInterval(() => log(`${Math.round((Date.now() - tStart) / 1000)} s / ${opts.minutes * 60} s; agent steps ${agents.reduce((s, a) => s + a.agent.actions, 0)}`), 30000);
  await sleep(Math.max(0, stopAt - Date.now()));
  running = false;
  const tStop = Date.now();
  result.cpu = cpu.stop();
  clearInterval(progress);
  await Promise.race([Promise.all([...agentLoops, rotate, ...scheduled]), sleep(20000)]);
  heapSamples.push({ t: Date.now() - tStart, heap: await swHeap() });

  // ---- stop ----
  let stats = null;
  if (!opts.control) {
    stats = await sendCmd({ cmd: 'stats' });
    result.stopReply = await sendCmd({ cmd: 'stop' });
    log('stopped recording');
    await sleep(5000); // late flushes (both versions accept batches for a grace period after Stop)
  }
  result.durationSec = (tStop - tStart) / 1000;
  result.statsAtStop = stats;
  result.agents = agents.map(({ p, agent }) => ({ i: p.i, type: p.type, steps: agent.actions, errors: agent.errors }));
  result.timeline = events;
  result.heap = heapSamples;
  result.tabs = plan.map((p) => ({ i: p.i, type: p.type, url: p.url, tabId: p.tabId, oldTabId: p.oldTabId, driven: p.driven, freeze: p.freeze, discard: p.discard, hold: p.hold, frozenAt: p.frozenAt && p.frozenAt - tStart, resumedAt: p.resumedAt && p.resumedAt - tStart, discardedAt: p.discardedAt && p.discardedAt - tStart, reloadedAt: p.reloadedAt && p.reloadedAt - tStart, discardReply: p.discardReply }));

  // Tabs the extension opened by itself (v1 opens the viewer on Stop).
  const ours = new Set([firstPage.targetId, ...plan.map((p) => p.targetId)]);
  const extra = (await b.targets()).filter((t) => t.type === 'page' && !ours.has(t.targetId) && !plan.some((p) => t.url === p.url));
  result.openedByExtension = extra.map((t) => t.url).filter((u) => u.startsWith('chrome-extension://'));
  for (const t of extra) if (t.url.startsWith('chrome-extension://')) await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});

  const analyze = async (br, cs) => {
    const analysis = await cs.eval(`(${analyzeSession.toString()})(${JSON.stringify({ sessionId: result.sessionId, startedAt: tStart, stoppedAt: tStop, gapMs: opts.gapMs, excluded, after })})`, undefined, 300000);
    for (const t of analysis.tabs) { const p = plan.find((x) => x.tabId === t.tabId || x.oldTabId === t.tabId); t.type = p ? p.type : 'other'; t.i = p ? p.i : null; t.eventsPerSec = Math.round((t.events / result.durationSec) * 100) / 100; }
    return analysis;
  };
  if (!opts.control && opts.compact) {
    // Settled size as Stop left it (closed before the extension's own post-Stop jobs run), then
    // reopen the same profile, force compaction, re-read everything and measure again.
    await b.close();
    result.storageSettledBefore = await inspectIdb(b.dir, b.extId).catch((e) => ({ error: String(e) }));
    log(`settled on disk before compaction: ${(result.storageSettledBefore.diskBytes / 1e6).toFixed(2)} MB`);
    const b2 = await launch({ ext: opts.ext, headless: opts.headless, userDataDir: b.dir });
    await sleep(1000);
    for (const t of (await b2.targets()).filter((x) => x.type === 'page' && x.url.startsWith('chrome-extension://'))) await b2.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    const p0 = (await b2.targets()).find((t) => t.type === 'page');
    const ctl2 = await b2.attach(p0.targetId);
    await ctl2.send('Page.navigate', { url: `chrome-extension://${b2.extId}/manifest.json` });
    await sleep(800);
    const compactAfter = await ctl2.eval(async (id) => {
      const { CHUNK_GRACE_MS, get, openDB } = await import('./db.js');
      if (!CHUNK_GRACE_MS) return 0;
      const db = await openDB();
      try {
        const session = await get(db, 'sessions', id);
        if (!session?.endedAt) throw new Error('Cannot benchmark compaction without a stopped session');
        return session.endedAt + CHUNK_GRACE_MS;
      } finally { db.close(); }
    }, result.sessionId);
    await sleep(Math.max(0, compactAfter - Date.now() + 50));
    const tc = Date.now();
    const reply = await ctl2.eval(async (m) => { try { return await chrome.runtime.sendMessage(m); } catch (e) { return { error: String(e) }; } }, { cmd: 'compact', force: true }, 600000);
    result.compaction = { reply, ms: Date.now() - tc };
    log(`compaction: ${JSON.stringify(reply).slice(0, 200)} in ${result.compaction.ms} ms`);
    await sleep(2000);
    result.analysis = await analyze(b2, ctl2);
    result.storageAfter = { estimate: await ctl2.eval(async () => { const e = await navigator.storage.estimate(); return { usage: e.usage, quota: e.quota }; }), idbDiskBytes: idbDir() };
    if (opts.viewer) result.viewer = await measureViewer(b2, ctl2, result.sessionId, name);
    await b2.close();
  } else {
    if (!opts.control) {
      result.analysis = await analyze(b, ctl);
      result.storageAfter = { estimate: await estimate(), idbDiskBytes: idbDir() };
      if (opts.viewer) result.viewer = await measureViewer(b, ctl, result.sessionId, name);
    }
    await b.close();
  }
  result.storageSettled = await inspectIdb(b.dir, b.extId).catch((e) => ({ error: String(e) }));
  result.summary = summarize(result);
  fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(result, null, 1));
  log(`wrote perf/results/${name}.json`);
  console.log(JSON.stringify(result.summary, null, 1));
  server.close();
  server.closeAllConnections && server.closeAllConnections();
}

// ---- viewer fps ----
async function rafProbe(s, seconds) {
  return s.eval((sec) => new Promise((resolve) => {
    const times = [];
    const end = performance.now() + sec * 1000;
    function f(t) { times.push(t); if (t < end) requestAnimationFrame(f); else resolve(times); }
    requestAnimationFrame(f);
  }), seconds, (seconds + 30) * 1000);
}
function fpsStats(times) {
  const iv = [];
  for (let i = 1; i < times.length; i++) iv.push(times[i] - times[i - 1]);
  if (!iv.length) return { frames: 0 };
  const sorted = [...iv].sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const span = times[times.length - 1] - times[0];
  const budget = 1000 / 60;
  const expected = Math.round(span / budget);
  const dropped = iv.reduce((s, x) => s + Math.max(0, Math.round(x / budget) - 1), 0);
  return {
    frames: times.length, spanMs: Math.round(span), avgFps: Math.round((iv.length / span) * 1000 * 10) / 10,
    medianFps: Math.round((1000 / q(0.5)) * 10) / 10, medianFrameMs: Math.round(q(0.5) * 10) / 10,
    p95FrameMs: Math.round(q(0.95) * 10) / 10, maxFrameMs: Math.round(sorted[sorted.length - 1]),
    droppedPct: expected ? Math.round((dropped / expected) * 1000) / 10 : 0,
  };
}
async function measureViewer(b, ctl, sessionId, name) {
  const shotsDir = path.join(here, 'results', 'screens');
  fs.mkdirSync(shotsDir, { recursive: true });
  const out = {};
  const variants = [];
  for (const mode of ['director', 'grid']) variants.push({ mode, key: mode });
  if (opts.blurCompare) for (const mode of ['director', 'grid']) variants.push({ mode, key: `${mode}-bluroff`, blurOff: true });
  for (const { mode, key, blurOff } of variants) {
    const url = `chrome-extension://${b.extId}/viewer.html?session=${encodeURIComponent(sessionId)}${mode === 'grid' ? '&mode=grid' : ''}`;
    const tabId = await ctl.eval(async (u) => (await chrome.tabs.create({ url: u, active: true })).id, url);
    let target;
    for (let i = 0; i < 50 && !target; i++) { target = (await b.targets()).find((t) => t.type === 'page' && t.url === url); if (!target) await sleep(200); }
    const s = await b.attach(target.targetId);
    await b.cdp.send('Target.activateTarget', { targetId: target.targetId });
    const t0 = Date.now();
    // Loaded = replay iframes present and their count stable for 2 s (max 90 s).
    let last = -1, stableSince = Date.now(), frames = 0;
    while (Date.now() - t0 < 90000) {
      frames = await s.eval(() => document.querySelectorAll('iframe').length).catch(() => 0);
      if (frames !== last) { last = frames; stableSince = Date.now(); }
      if (frames > 0 && Date.now() - stableSince > 2000) break;
      await sleep(250);
    }
    const loadMs = Date.now() - t0 - 2000;
    // Blur off = the viewer's own toggle (key B, "Blur on / reveal"), checked through window.__abx.
    if (blurOff && (await s.eval(() => !!(window.__abx && window.__abx.blurOn)).catch(() => false))) {
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', code: 'KeyB', text: 'b', windowsVirtualKeyCode: 66 });
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66 });
      await sleep(500);
    }
    const blurOn = await s.eval(() => (window.__abx && 'blurOn' in window.__abx ? window.__abx.blurOn : null)).catch(() => null);
    const idleProbe = fpsStats(await rafProbe(s, 3));
    await s.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await s.send('Input.dispatchKeyEvent', { type: 'char', text: ' ', key: ' ', code: 'Space' });
    await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await sleep(1000);
    const playState = await s.eval(() => { if (window.__abx && 'playing' in window.__abx) return 'playing=' + window.__abx.playing; const p = document.querySelector('#play'); return p ? (p.getAttribute('aria-label') || p.title || p.textContent || '').trim().slice(0, 40) : null; }).catch(() => null);
    const probe = fpsStats(await rafProbe(s, opts.fpsSeconds));
    const shot = await s.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
    const file = `${name}-${key}.png`;
    if (shot) fs.writeFileSync(path.join(shotsDir, file), Buffer.from(shot.data, 'base64'));
    const replayers = await s.eval(() => document.querySelectorAll('iframe').length).catch(() => null);
    out[key] = { blurOn, loadMs, iframes: replayers, playButtonAfterSpace: playState, idle: idleProbe, playing: probe, screenshot: shot ? `perf/results/screens/${file}` : null };
    log(`viewer ${key}: ${probe.medianFps} fps median, p95 ${probe.p95FrameMs} ms, dropped ${probe.droppedPct}% (${replayers} iframes, load ${loadMs} ms)`);
    await ctl.eval(async (id) => chrome.tabs.remove(id), tabId).catch(() => {});
    await sleep(1000);
  }
  return out;
}

main().catch((e) => { console.error(e); process.exit(1); });
