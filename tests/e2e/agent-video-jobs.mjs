// Background video jobs end to end, with Studio hidden behind another tab: the export answers with a job id at once,
// the existing status command (CLI video-status --wait, MCP offview_export_video_status wait:true, or video.status
// from extension/agent.html) watches the same job to its protected result, and the downloaded file is checked.
//   node tests/e2e/agent-video-jobs.mjs                         short multi-site recording, CLI and MCP
//   ABX_VIDEO_JOBS_LONG=1 node tests/e2e/agent-video-jobs.mjs   a long recording whose render must take over 3 minutes
//   ABX_VIDEO_JOBS_TRANSPORTS=cli,mcp,page                     choose transports (page = agent.html, no native host)
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ffprobe, installExportWindowHook, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { assertDone, assertStarted, cliJob, mcpJob } from './agent-video-jobs-lib.mjs';
import { repeatedBackgroundSites } from './long-background-sites.mjs';
import { isMain } from '../../agent/paths.mjs';

const run = promisify(execFile);
const pageUrl = f => `chrome-extension://${EXTENSION_ID}/${f}`;
const script = f => path.join(root, 'agent', f);
const minutes = ms => `${Math.floor(ms / 60000)} min ${((ms % 60000) / 1000).toFixed(1)} s`;

// agent.html: the export starts from the page's own address (agent.html?cmd=video.export&id=...), and the page's
// script API polls video.status every two seconds until the job is done or fails.
async function pageJob(agentPage, id, { onStarted, pollMs = 2000 } = {}) {
  const t0 = Date.now();
  await agentPage.evaluate(url => { location.href = url; }, pageUrl(`agent.html?cmd=video.export&id=${encodeURIComponent(id)}&agent=agent-page-e2e`));
  const shown = await poll(() => agentPage.evaluate(() => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult &&
    { res: window.offviewResult, status: document.getElementById('result-status').textContent, address: location.search }), 'agent page export reply', 130000);
  const replyMs = Date.now() - t0;
  assert.equal(shown.res.ok, true, JSON.stringify(shown.res));
  assert.equal(shown.address, '?ran=video.export', 'the page never repeats the export on reload');
  assert.equal(shown.status, 'The video is rendering in the background. Check video.status with the job id.');
  const reply = shown.res.result;
  assertStarted(reply, id);
  await onStarted?.(reply, replyMs);
  let status;
  for (;;) {
    const res = await agentPage.evaluate(args => window.offview.call('video.status', args, 'agent-page-e2e'), { id, jobId: reply.jobId });
    status = res.ok ? res.result : res;
    if (!res.ok || !['rendering', 'waiting_for_visibility'].includes(status.status)) break;
    await delay(pollMs);
  }
  return { reply, replyMs, status, totalMs: Date.now() - t0 };
}

// quietPages: Offview pages stop sending their diagnostics to the worker, so nothing but the video job itself can keep
// the worker running (used with idleControl). noKeepalive: the worker keepalive is switched off, and the job is
// expected to be lost when the idle worker stops (the negative control).
export async function jobScenario({ transports = ['cli', 'mcp'], repeats = 1, minRenderMs = 0, idleControl = false, quietPages = false,
  noKeepalive = false, label = 'jobs' } = {}) {
  if (process.platform === 'win32') return [];
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-video-jobs-'));
  const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
  const id = `agent-video-${label}`;
  const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'jobs-e2e' };
  const native = transports.some(t => t !== 'page');
  const wait = (page, fn, label, arg, ms) => poll(() => page.evaluate(fn, arg), label, ms);
  const results = [];
  let ctx;
  try {
    const { timelineMs, ...dump } = repeatedBackgroundSites({ id, repeats });
    await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
    const patch = async (file, from, to) => {
      const source = await readFile(path.join(extension, file), 'utf8');
      assert.ok(source.includes(from), `${file} has ${from}`);
      await writeFile(path.join(extension, file), source.replace(from, to));
    };
    if (quietPages) await patch('ui/diag-client.js', "chrome.runtime.sendMessage({ cmd: 'diag.log', src, entries })", 'Promise.resolve()');
    if (noKeepalive) await patch('agent/video.js', 'const KEEPALIVE_MS = 20000;', 'const KEEPALIVE_MS = 24 * 60 * 60 * 1000;');
    await mkdir(profile);
    if (native) await run(process.execPath, [script('install.mjs'), '--profile-dir', profile], { env });
    installExportWindowHook(extension, studio => {
      const p = studio?.__jobProbe;
      if (!p) return;
      p.mounts++;
      navigator.mediaDevices.getDisplayMedia = () => {
        p.pickers++;
        throw new Error('A background agent video must not use display capture');
      };
    });
    ctx = await nativeBrowser(profile, extension, dir);
    await poll(async () => (await ctx.targets()).some(t => t.url === workerURL), 'extension service worker');
    const settings = await ctx.page(pageUrl('settings.html#agent'));
    await wait(settings, () => !!document.querySelector('#agent-on'), 'agent consent toggle');
    await settings.evaluate(async dump => {
      const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
      await importDump(await openDB(), dump);
      document.querySelector('label[for="agent-on"]').click();
    }, dump);
    await wait(settings, async native => {
      const bridge = (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge;
      return bridge?.consent?.enabled && (native ? bridge.state === 'connected' : bridge.state && bridge.state !== 'connecting');
    }, native ? 'native host connection' : 'agent control on without a native host', native, 30000);
    const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
    await studio.activate();
    await wait(studio, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'ready Studio', null, 60000);
    // Studio is hidden behind the agent's own tab in the same window: a background tab, never selected again.
    const agentPage = await ctx.page(pageUrl('agent.html'));
    await agentPage.activate();
    await wait(agentPage, () => !!window.offview && document.readyState === 'complete', 'agent page');
    const owner = await studio.evaluate(async () => {
      const t = await chrome.tabs.getCurrent();
      return { tab: t.id, win: t.windowId };
    });
    await wait(studio, () => document.hidden, 'hidden Studio');
    // The worker's DevTools target, sampled once a second without attaching to it (attaching would keep it alive).
    const workerTarget = async () => (await ctx.targets()).find(t => t.type === 'service_worker' && t.url === workerURL)?.id || null;
    const sampleWorker = () => {
      const samples = [];
      let stop = false;
      const done = (async () => { while (!stop) { samples.push(await workerTarget()); downloadsAt.push(ctx.downloadStarts.length); await delay(1000); } })();
      const downloadsAt = [];
      samples.downloadsAt = downloadsAt;
      return async () => { stop = true; await done; return samples; };
    };
    const diagEntries = since => studio.evaluate(async since => {
      const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
      return entries.filter(e => e.t >= since).map(({ t, type, src }) => ({ t, type, src }));
    }, since);
    if (idleControl) {
      // Control: close the pages that talk to the worker (the welcome Library and Settings), leaving only Studio and
      // the agent page. If this browser then stops the idle worker (about 30 s), a job that outlives a long render
      // below is evidence of the worker keepalive, not of a harness or page that never lets the worker stop.
      await agentPage.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        await chrome.tabs.remove(tabs.filter(t => /\/(library|settings)\.html/.test(t.url || '')).map(t => t.id));
      });
      const open = (await ctx.targets()).filter(t => t.type === 'page').map(t => t.url.replace(/\?.*/, ''));
      console.log(`control: pages left open: ${JSON.stringify(open)}`);
      const stopSampling = sampleWorker();
      await delay(90000);
      const samples = await stopSampling();
      const stoppedAt = samples.indexOf(null);
      assert.ok(stoppedAt > 0, `the idle worker was expected to stop: ${JSON.stringify(samples)}`);
      console.log(`control: with only Studio and the agent page open, the idle worker stopped after about ${stoppedAt} s`);
    }
    await studio.evaluate(owner => {
      const p = window.__jobProbe = { visible: [], activated: [], focus: [], requests: [], tabs: [], windows: [], mounts: 0, pickers: 0, windowFocus: 0 };
      document.addEventListener('visibilitychange', () => p.visible.push(document.visibilityState));
      window.addEventListener('focus', () => { p.windowFocus++; });
      chrome.tabs.onActivated.addListener(e => { if (e.tabId === owner.tab) p.activated.push(e.tabId); });
      chrome.windows.onFocusChanged.addListener(w => p.focus.push(w));
      chrome.tabs.onCreated.addListener(t => p.tabs.push(t.id));
      chrome.windows.onCreated.addListener(w => p.windows.push(w.id));
      const tabs = chrome.tabs.update.bind(chrome.tabs), windows = chrome.windows.update.bind(chrome.windows);
      chrome.tabs.update = (id, c) => { if (id === owner.tab && c.active) p.requests.push('tab activation'); return tabs(id, c); };
      chrome.windows.update = (id, c) => { if (c.focused || c.state) p.requests.push('window change'); return windows(id, c); };
    }, owner);
    // With quiet pages the agent page checks only once a minute, so its own status calls cannot keep the worker up.
    const runners = { cli: cliJob, mcp: mcpJob, page: (env, id, o) => pageJob(agentPage, id, { ...o, pollMs: quietPages ? 60000 : 2000 }) };
    for (const transport of transports) {
      const starts = ctx.downloadStarts.length, downloads = ctx.downloads.length;
      const t0 = Date.now();
      const stopSampling = sampleWorker();
      let atReply;
      const { reply, replyMs, status, totalMs } = await runners[transport](env, id, { onStarted: async (r, ms) => {
        atReply = { downloads: ctx.downloadStarts.length - starts, ms };
        assert.equal(atReply.downloads, 0, `${transport}: the job id came before any download`);
        assert.ok(ms < 30000, `${transport}: job id after ${ms} ms`);
      } });
      // The worker is sampled from the request until the caller has its final status, not while the file is checked.
      const samples = await stopSampling();
      if (noKeepalive) {
        const woke = samples.findIndex(Boolean);
        const stoppedAt = samples.indexOf(null, woke), downloadAt = samples.downloadsAt.findIndex(n => n > starts);
        console.log(`${label} ${transport}: without the keepalive the worker stopped ${stoppedAt} s into the job; ` +
          `download requested at ${downloadAt} s; status ${JSON.stringify(status.error || status.status)} after ${minutes(totalMs)}`);
        assert.ok(stoppedAt > 0, `without the keepalive the worker was expected to stop: ${JSON.stringify([...new Set(samples)])}`);
        assert.equal(status.error?.code, 'not_found', `the job was expected to be lost with its worker: ${JSON.stringify(status)}`);
        assert.ok(downloadAt === -1 || downloadAt < stoppedAt, 'no download is requested after the worker stopped mid-render');
        results.push({ transport, lost: true });
        continue;
      }
      assertDone(status, id, reply.jobId);
      const renderMs = totalMs - replyMs;
      assert.ok(renderMs >= minRenderMs, `${transport}: the render took ${renderMs} ms, expected over ${minRenderMs} ms`);
      const { file, suggestedFilename } = await poll(() => ctx.downloads[downloads], `${transport} video download`, 60000);
      assert.equal(ctx.downloadStarts.length, starts + 1, 'exactly one download');
      assert.match(suggestedFilename, /^offview-\d{4}-\d{2}-\d{2}-\d{4}-16x9\.(mp4|webm)$/i);
      assert.equal((await stat(file)).size, status.bytes);
      const probed = ffprobe(file);
      assert.equal(probed.nb_frames, status.frames, `${transport}: decoded frames match the reported count`);
      const luma = lumaScan(file);
      assert.equal(luma.frames, status.frames);
      assert.deepEqual(luma.blacks, [], `${transport}: no black frames`);
      const last = await studio.evaluate(() => window.__abxLastExport);
      assert.equal(last?.diag?.renderer, 'dom-serialised', JSON.stringify(last?.diag));
      assert.equal(last.diag.verified, true);
      const probe = await studio.evaluate(() => window.__jobProbe);
      assert.deepEqual({ visible: probe.visible, activated: probe.activated, focus: probe.focus, requests: probe.requests,
        tabs: probe.tabs, windows: probe.windows, pickers: probe.pickers, windowFocus: probe.windowFocus },
      { visible: [], activated: [], focus: [], requests: [], tabs: [], windows: [], pickers: 0, windowFocus: 0 },
      `${transport}: Studio stayed hidden with no activation, focus change, picker, tab or window`);
      assert.equal(await studio.evaluate(() => document.hidden), true);
      // A worker the idle control let stop is woken by the export request itself: count from its first sample.
      const live = samples.slice(Math.max(0, samples.findIndex(Boolean)));
      const workers = [...new Set(live)];
      assert.ok(workers.length === 1 && workers[0], `${transport}: one live worker for the whole job, sampled every second: ${JSON.stringify(workers)}`);
      // From the job id to the final status: a worker the idle control let stop logs one start when the export
      // request wakes it, and once the outcome is read the worker may stop again while the file is checked.
      const restarts = (await diagEntries(t0 + replyMs)).filter(e => e.type === 'sw.start' && e.t <= t0 + totalMs);
      assert.deepEqual(restarts, [], `${transport}: the service worker was not restarted during the job`);
      const result = { transport, jobId: reply.jobId, replyMs, renderMs, totalMs, frames: status.frames, probedFrames: probed.nb_frames,
        bytes: status.bytes, omittedDurationMs: status.omittedDurationMs, timelineDurationMs: status.timelineDurationMs, workerRestarts: restarts.length, workerSamples: live.length };
      results.push(result);
      console.log(`${label} ${transport}: job ${reply.jobId} returned after ${replyMs} ms (0 downloads at that point); ` +
        `done after ${minutes(totalMs)} (render ${minutes(renderMs)}); ${status.frames} frames reported, ${probed.nb_frames} decoded, ` +
        `no black frames, renderer dom-serialised; ${status.omittedDurationMs}/${status.timelineDurationMs} ms omitted; ` +
        `worker alive in all ${live.length} one-second samples, 0 restarts; Studio hidden, no activation or focus change`);
    }
    console.log(`${label}: recording timeline ${minutes(timelineMs)} (${repeats} repeat(s) of the multi-site fixture)`);
    return results;
  } finally {
    try { await ctx?.close(); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

if (isMain(import.meta.url)) {
  const long = process.env.ABX_VIDEO_JOBS_LONG === '1';
  const transports = (process.env.ABX_VIDEO_JOBS_TRANSPORTS || 'cli,mcp').split(',').filter(Boolean);
  await jobScenario({ transports, label: long ? 'long' : 'short',
    repeats: long ? Number(process.env.ABX_VIDEO_JOBS_REPEATS || 30) : 1,
    minRenderMs: long ? 180000 : 0, idleControl: long && transports.every(t => t === 'page') });
}
