import assert from 'node:assert/strict';
import { workerURL } from './worker-url.mjs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ffprobe, installExportWindowHook, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { doneKeysOf } from './agent-video-jobs-lib.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: the video regression uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const run = promisify(execFile);
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-video-'));
const extension = path.join(dir, 'extension');
const profile = path.join(dir, 'profile');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'video-e2e' };
const script = (f) => path.join(root, 'agent', f);
const cli = async (...args) => {
  const { stdout } = await run(process.execPath, [script('offview.mjs'), ...args], { env, timeout: 135000 })
    .catch(e => { if (e.stdout) return e; throw e; });
  return JSON.parse(stdout);
};
let ctx, mcp;
try {
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  const adapter = path.join(extension, 'viewer-export.js');
  const entry = 'await backgroundVideo(state, h, job, signal)';
  const renderer = await readFile(adapter, 'utf8');
  assert.equal(renderer.split(entry).length, 2, 'native recovery tests pin only the renderer after protected preflight');
  // The pinned native renderer answers within the request, so the hidden-Studio job notice is taken out with it.
  const jobNotice = 'onBackground?.();';
  assert.equal(renderer.split(jobNotice).length, 2, 'the hidden-Studio job notice precedes the pinned renderer');
  await writeFile(adapter, renderer.replace(jobNotice, '').replace(entry, 'await new Promise(resolve => startExportWindow(state, h, job, { signal, resolve }))'));
  await mkdir(profile);
  await run(process.execPath, [script('install.mjs'), '--profile-dir', profile], { env });
  installExportWindowHook(extension, studio => {
    if (!studio) return;
    studio.__agentVideoFrames = (studio.__agentVideoFrames || 0) + 1;
    navigator.mediaDevices.getDisplayMedia = () => {
      studio.__agentVideoPickers = (studio.__agentVideoPickers || 0) + 1;
      throw new Error('Agent video must not use sharing');
    };
    if (studio.__holdAgentVideo) window.requestAnimationFrame = () => 0;
    const probe = studio.__videoFocusProbe;
    if (!probe) return;
    const host = studio.__abx.exportHost;
    const trace = probe.trace;
    trace.mounts++;
    const ctx = window.CanvasRenderingContext2D.prototype;
    const draw = ctx.drawElementImage;
    if (draw) ctx.drawElementImage = function (element, ...args) {
      const result = draw.call(this, element, ...args);
      if (element.classList.contains('xp-comp') && trace.visibility.at(-1)?.hidden === false) trace.repaints++;
      return result;
    };
    trace.protected = !host.job.unblurred && !host.job.showPrivate && !host.job.includeScreens &&
      host.settings.replayOffline && host.settings.privateSuggested;
    const loseFocus = async () => {
      try {
        if (probe.startup) {
          await studio.chrome.windows.update(probe.otherWindow, { focused: true });
          trace.activeAfterWindowSwitch = (await studio.chrome.tabs.get(probe.tabId)).active;
          // On Linux a covered active tab can still be visible; minimize the real owner window.
          if (!studio.document.hidden) await studio.chrome.windows.update(probe.windowId, { state: 'minimized' });
        } else {
          await studio.chrome.tabs.update(probe.otherTab, { active: true });
        }
      } catch (e) { trace.error = e.message; }
    };
    const changed = () => {
      if (!studio.document.hidden && !trace.visibility.length) return;
      trace.visibility.push({
        hidden: studio.document.hidden, ms: performance.now(), frames: trace.frames,
        fit: !!window.__abxFit,
      });
      if (studio.document.hidden) {
        if (probe.refuse) probe.blockFocus = true;
        if (probe.startup) window.requestAnimationFrame = raf;
      } else if (probe.paintDelay) {
        const until = performance.now() + probe.paintDelay;
        window.requestAnimationFrame = cb => raf(function tick(t) {
          if (performance.now() < until) raf(tick);
          else cb(t);
        });
      }
    };
    const raf = window.requestAnimationFrame.bind(window);
    studio.document.addEventListener('visibilitychange', changed);
    window.addEventListener('pagehide', () => studio.document.removeEventListener('visibilitychange', changed));
    if (probe.startup) {
      // Hold the first export paint until the real browser reports the loss.
      window.requestAnimationFrame = cb => raf(t => {
        if (!studio.document.hidden && !trace.visibility.length) window.requestAnimationFrame(cb);
        else cb(t);
      });
      trace.beforeLoss = { visible: !studio.document.hidden, focused: studio.document.hasFocus() };
      void loseFocus();
    }
    const progress = host.progress;
    host.progress = p => {
      progress(p);
      if (p.frames == null) return;
      trace.frames = p.frames;
      if (p.frames >= probe.lossAt[0] && !studio.document.hidden &&
          trace.visibility.filter(e => !e.hidden).length === trace.losses.length) {
        probe.lossAt.shift();
        trace.losses.push(p.frames);
        void loseFocus();
      }
    };
  });
  ctx = await nativeBrowser(profile, extension, dir);
  const pageUrl = (url) => `chrome-extension://${EXTENSION_ID}/${url}`;
  await poll(async () => (await ctx.targets()).some(t => t.url === workerURL), 'extension service worker');
  const countViewers = async () => (await ctx.targets()).filter(p => p.url.includes('/viewer.html')).length;
  const fixture = path.join(dir, 'fixture.json');
  execFileSync(process.execPath, [path.join(root, 'perf/static-export-fixture.mjs'), fixture]);
  const dump = JSON.parse(await readFile(fixture, 'utf8'));
  const start = dump.chunks[0].events[0].timestamp;
  const id = 'agent-video-e2e';
  Object.assign(dump.session, { id, name: 'Sensitive fixture recording name', startedAt: start, endedAt: start + 4500 });
  dump.steps.at(-1).ts = dump.session.endedAt;
  dump.steps.splice(1, 0, { ...dump.steps[0], ts: start + 2800 });
  const settings = await ctx.page(pageUrl('settings.html#agent'));
  const wait = (page, fn, name, arg) => poll(() => page.evaluate(fn, arg), name);
  const click = (page, selector) => page.evaluate(s => document.querySelector(s).click(), selector);
  await wait(settings, () => !!document.querySelector('#agent-on'), 'Settings switch');
  await settings.evaluate(async dump => {
    const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
    await importDump(await openDB(), dump);
  }, dump);

  const mcpTool = 'offview_export_video';
  mcp = spawn(process.execPath, [script('mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = new Map();
  const pending = new Map();
  let buf = '', seq = 0;
  mcp.stdout.setEncoding('utf8');
  mcp.stdout.on('data', s => {
    buf += s;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.set(m.id, m);
      pending.get(m.id)?.(m);
      pending.delete(m.id);
    }
  });
  const send = (method, params, requestId) => mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
  const request = (method, params) => {
    const requestId = ++seq;
    const result = new Promise(resolve => pending.set(requestId, resolve));
    send(method, params, requestId);
    return { requestId, result };
  };
  const video = (args) => request('tools/call', { name: mcpTool, arguments: args });
  const parse = async (call) => JSON.parse((await call.result).result.content[0].text);
  assert.ok((await request('initialize', { protocolVersion: '2025-06-18' }).result).result.serverInfo);
  assert.equal((await cli('video', id)).error.code, 'unavailable');
  assert.equal((await parse(video({ id }))).error.code, 'unavailable');
  assert.equal(await countViewers(), 0);

  await click(settings, 'label[for="agent-on"]');
  await wait(settings, async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected', 'native bridge');
  assert.equal((await cli('video', 'latest')).error.code, 'bad_request');
  assert.equal((await settings.evaluate(id => chrome.runtime.sendMessage({
    cmd: 'agent', via: 'native', req: { v: 1, id: 'spoof', cmd: 'video.export', args: { id } },
  }), id)).error.code, 'forbidden');
  await click(settings, 'label[for="agent-raw"]');
  await wait(settings, async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.consent?.allowRaw === true, 'raw consent switch');
  assert.equal((await cli('video', id, '--raw')).error.code, 'bad_request');
  assert.equal((await cli('video', id, '--out', path.join(dir, 'outside.mp4'))).error.code, 'bad_request');
  assert.equal((await parse(video({ id, raw: true }))).error.code, 'bad_request');
  await click(settings, '#opt-replayOffline');
  await wait(settings, async () => (await chrome.storage.local.get('abxSettings')).abxSettings?.replayOffline === false, 'offline replay off');
  assert.equal((await cli('video', id)).error.code, 'forbidden');
  await click(settings, '#opt-replayOffline');
  await wait(settings, async () => (await chrome.storage.local.get('abxSettings')).abxSettings?.replayOffline === true, 'offline replay on');
  assert.equal(await countViewers(), 0);
  const privacyPrefs = () => settings.evaluate(async () => chrome.storage.local.get(['abxSettings', 'abxViewer']));

  const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
  await studio.activate();
  await wait(studio, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'Studio recording');
  const outbound = new Map();
  const blocked = new Set();
  await studio.cdp.send('Network.enable');
  studio.cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (/^https?:/.test(request.url)) outbound.set(requestId, request.url);
  });
  const settled = new Set();
  studio.cdp.on('Network.loadingFailed', ({ requestId, blockedReason }) => {
    settled.add(requestId);
    if (blockedReason === 'csp') blocked.add(requestId);
  });
  studio.cdp.on('Network.loadingFinished', ({ requestId }) => settled.add(requestId));
  // A request from a frame that was just torn down reports its CSP block a moment later: wait until every outbound
  // request has its final event (failed or finished), then require that each one was blocked by CSP.
  const assertNoOutbound = async () => {
    await poll(() => [...outbound.keys()].every(id => settled.has(id)), 'outbound requests settled', 5000).catch(() => {});
    assert.deepEqual([...outbound].filter(([id]) => !blocked.has(id)).map(([, url]) => url), []);
  };
  const tabUrl = 'data:text/html,Other-tab';
  const windowUrl = 'data:text/html,Other-window';
  const other = await ctx.page(tabUrl);
  await ctx.page(windowUrl, { newWindow: true });
  const owner = await poll(() => studio.evaluate(async ({ tabUrl, windowUrl }) => {
    const { id, windowId } = await chrome.tabs.getCurrent();
    const tabs = await chrome.tabs.query({});
    const other = tabs.find(t => t.url === tabUrl && t.windowId === windowId);
    const distractor = tabs.find(t => t.url === windowUrl);
    if (other && distractor) return { tabId: id, windowId, otherTab: other.id, otherWindow: distractor.windowId };
  }, { tabUrl, windowUrl }), 'Studio and both focus targets');
  assert.notEqual(owner.otherWindow, owner.windowId);
  const beforePrefs = await privacyPrefs();
  const conceal = async () => {
    await other.activate();
    await wait(studio, () => document.hidden, 'Studio to become hidden');
    await wait(settings, async url => (await chrome.tabs.query({ active: true })).some(t => t.url === url), 'other tab to be active', tabUrl);
    assert.equal(await studio.evaluate(() => document.visibilityState), 'hidden');
  };
  const collect = async (name, action, { hideFirst = true } = {}) => {
    if (hideFirst) await conceal();
    const index = ctx.downloads.length;
    const r = await action();
    assert.equal(r.status, 'done', JSON.stringify(r));
    const item = await poll(() => ctx.downloads[index], `${name} video download`, 10000);
    assert.deepEqual(doneKeysOf(r), (['bytes', 'delivery', 'frames', 'id', 'mime', 'omittedDurationMs', 'omittedScenes', 'status', 'surface', 'timelineDurationMs']));
    assert.ok(['visible', 'background'].includes(r.surface), `${name}: surface ${r.surface}`);
    console.log(`${name}: surface ${r.surface}`);
    assert.deepEqual(r.omittedScenes, []);
    assert.equal(r.omittedDurationMs, 0);
    assert.equal(r.id, id);
    assert.equal(r.delivery, 'viewer-requested');
    assert.equal(r.status, 'done');
    assert.match(item.suggestedFilename, /^offview-\d{4}-\d{2}-\d{2}-\d{4}-16x9\.(mp4|webm)$/i);
    const file = item.file;
    assert.equal((await stat(file)).size, r.bytes);
    const decoded = ffprobe(file);
    assert.equal(decoded.nb_frames, r.frames);
    assert.ok(r.frames >= 10 && r.bytes > 1000);
    const luma = lumaScan(file);
    assert.equal(luma.frames, r.frames);
    assert.deepEqual(luma.blacks, []);
    assert.equal(await studio.evaluate(() => document.visibilityState), 'visible');
    const { diag } = await studio.evaluate(() => window.__abxLastExport);
    assert.equal(diag.restrict, 'dom-subtree');
    assert.equal(diag.window, 'studio-tab');
    assert.equal(diag.verified, true);
    console.log(`${name}: rendered and decoded ${r.frames} frames, ${r.bytes} bytes, ${r.mime}`);
    return r;
  };
  const uninterrupted = await collect('cli', () => cli('video', id));
  await collect('mcp', () => parse(video({ id })));

  await studio.evaluate(() => { window.__holdAgentVideo = true; });
  await conceal();
  const before = await studio.evaluate(() => window.__agentVideoFrames);
  const cancelled = video({ id });
  await wait(studio, n => window.__agentVideoFrames > n, 'cancelable exporter', before);
  assert.equal((await cli('video', id)).error.code, 'conflict');
  send('notifications/cancelled', { requestId: cancelled.requestId });
  await wait(studio, () => !document.querySelector('.xstudio'), 'MCP cancellation cleanup');
  assert.ok(!replies.has(cancelled.requestId));
  await conceal();
  const beforeTimeout = await studio.evaluate(() => window.__agentVideoFrames);
  const timedOut = cli('video', id, '--timeout', '4');
  await wait(studio, n => window.__agentVideoFrames > n, 'CLI exporter before timeout', beforeTimeout);
  assert.equal((await timedOut).error.code, 'timeout');
  await wait(studio, () => !document.querySelector('.xstudio'), 'CLI timeout cleanup');
  assert.equal(ctx.downloads.length, 2);
  assert.equal(await studio.evaluate(() => window.__agentVideoPickers || 0), 0);
  assert.equal((await ctx.targets()).filter(p => p.url.includes('/export.html')).length, 0);
  assert.equal(await countViewers(), 1);
  assert.deepEqual(await privacyPrefs(), beforePrefs);
  await assertNoOutbound();
  console.log('Consent, offline gate, raw-option rejection, native-only routing, busy, MCP cancellation and CLI timeout passed; no settings changes, network, picker or extra viewer.');

  await studio.evaluate(() => { window.__holdAgentVideo = false; });
  const hint = 'Restore the browser window if minimized, click the Studio tab for this recording (its title ends in “· Offview”), then rerun the same video command.';
  const assertNeedsPerson = r => {
    assert.equal(r.error?.code, 'needs_person', JSON.stringify(r));
    assert.equal(r.error.hint, hint);
  };
  const checkFootprint = async starts => {
    assert.equal(ctx.downloadStarts.length, starts, 'browser download requests');
    assert.equal(await studio.evaluate(() => window.__agentVideoPickers || 0), 0);
    assert.deepEqual([...ctx.pageTargets].filter(([, urls]) => [...urls].some(u => u.startsWith(pageUrl('viewer.html'))))
      .map(([target]) => target), [studio.id], 'only the original Studio viewer was ever opened');
    assert.ok(![...ctx.pageTargets.values()].some(urls => [...urls].some(u => u.startsWith(pageUrl('export.html')))),
      'no separate export page was ever opened');
    assert.deepEqual(await privacyPrefs(), beforePrefs);
    await assertNoOutbound();
  };
  const checkVideoFocus = async (name, command, { startup = false, lossAt = [], refuse = false, fails = false, retries, paintDelay = 0 }) => {
    await conceal();
    await studio.evaluate(({ owner, startup, lossAt, refuse, paintDelay }) => {
      const trace = { mounts: 0, frames: 0, repaints: 0, losses: [], visibility: [], focus: [] };
      const probe = window.__videoFocusProbe = { ...owner, startup, lossAt, refuse, paintDelay, trace };
      const tabsUpdate = chrome.tabs.update.bind(chrome.tabs);
      const windowsUpdate = chrome.windows.update.bind(chrome.windows);
      const wrap = (original, target, matches) => async (id, changes) => {
        if (id === target && matches(changes) && trace.visibility.some(e => e.hidden)) {
          trace.focus.push({ id, active: changes.active, focused: changes.focused, state: changes.state });
          if (probe.blockFocus) throw new Error('Test browser refused to restore the Studio owner');
        }
        return original(id, changes);
      };
      chrome.tabs.update = wrap(tabsUpdate, owner.tabId, c => c.active);
      chrome.windows.update = wrap(windowsUpdate, owner.windowId, c => c.focused || c.state === 'normal');
      window.__restoreVideoFocusProbe = () => {
        chrome.tabs.update = tabsUpdate;
        chrome.windows.update = windowsUpdate;
        delete window.__videoFocusProbe;
      };
    }, { owner, startup, lossAt, refuse, paintDelay });
    const before = Date.now();
    const starts = ctx.downloadStarts.length;
    let r;
    try {
      const response = command();
      const expected = startup ? 'prepaint' : 'mid-render';
      const loss = await poll(() => studio.evaluate(() => window.__videoFocusProbe.trace.visibility.find(e => e.hidden)), `${name} real ${expected} visibility loss`);
      console.log(`${name}: observed ${expected} visibility loss after ${loss.frames} frames`);
      const boundedResponse = () => Promise.race([response, delay(12000, null, { ref: false }).then(() => {
        throw new Error(`${name}: no command result within 12 s of visibility loss`);
      })]);
      if (fails === 'paint') {
        assert.equal((await boundedResponse()).error?.code, 'export_failed');
        assert.deepEqual(await studio.evaluate(() => [document.visibilityState, window.__abxLastExport?.reason]),
          ['visible', 'window-paint-timeout']);
      } else if (fails) assertNeedsPerson(await boundedResponse());
      else r = await collect(name, boundedResponse, { hideFirst: false });
      const trace = await studio.evaluate(() => window.__videoFocusProbe.trace);
      assert.equal(trace.error, undefined, JSON.stringify(trace));
      assert.equal(trace.mounts, 1, 'original job was not restarted');
      assert.equal(trace.protected, true);
      assert.deepEqual(trace.losses, lossAt, JSON.stringify(trace));
      assert.deepEqual(trace.visibility.map(e => e.hidden), fails === true && !refuse
        ? [true, false, true, false, true] : refuse ? [true] : [true, false], JSON.stringify(trace));
      if (startup) {
        assert.deepEqual(trace.beforeLoss, { visible: true, focused: true });
        assert.equal(trace.visibility[0].fit, false, 'lost focus before first paint or fit');
        assert.equal(trace.visibility[0].frames, 0);
        assert.equal(trace.activeAfterWindowSwitch, true, 'the owner tab remained selected during window focus loss');
        assert.ok(!trace.focus.some(e => e.active), 'the owner tab was already active in its window');
      } else {
        assert.ok(trace.visibility.filter(e => e.hidden).every(e => e.fit && e.frames > 0), JSON.stringify(trace));
      }
      if (r) {
        assert.equal(r.frames, uninterrupted.frames, 'no output frames were dropped');
        assert.ok(r.frames > trace.visibility[0].frames, 'encoding continued after restoration');
        assert.ok(trace.repaints > 0, 'the native compositor drew the protected composition after restoration');
        const front = await studio.evaluate(async () => {
          const tab = await chrome.tabs.getCurrent();
          const win = await chrome.windows.get(tab.windowId);
          return { tabId: tab.id, windowId: win.id, active: tab.active, focused: win.focused };
        });
        assert.deepEqual(front, { tabId: owner.tabId, windowId: owner.windowId, active: true, focused: true });
      }
      assert.ok(trace.focus.some(e => refuse ? e.active || e.focused : e.id === owner.windowId && e.focused),
        'the original owner received a foreground request');
      assert.ok(trace.visibility.every((e, i) => e.hidden || e.ms - trace.visibility[i - 1].ms <= 3500),
        `restoration took longer than bounded focus budget: ${JSON.stringify(trace)}`);
      const attempts = await poll(() => studio.evaluate(async before => {
        const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
        const job = entries?.filter(e => e.t >= before && e.src === 'viewer');
        if (!job?.some(e => e.type === 'export.done' || e.type === 'export.failed')) return;
        return job.filter(e => e.type === 'export.visibility_retry').map(({ phase, retry }) => ({ phase, retry }));
      }, before), `${name} completed diagnostics`);
      assert.deepEqual(attempts, Array.from({ length: retries }, (_, i) => ({ phase: startup ? 'startup' : 'render', retry: i + 1 })));
      await wait(studio, () => !document.querySelector('.xstudio'), 'focus scenario cleanup');
      await checkFootprint(starts + (fails ? 0 : 1));
      if (fails) console.log(`${name}: failed closed as ${fails === 'paint' ? 'window-paint-timeout' : 'needs_person'} after ${attempts.length} focus retries`);
    } finally {
      await studio.evaluate(() => window.__restoreVideoFocusProbe());
    }
  };
  const focusCases = [
    ['cli mid-render', () => cli('video', id, '--timeout', '25'), { lossAt: [15], retries: 1 }],
    ['mcp mid-render', () => parse(video({ id })), { lossAt: [15], retries: 1, paintDelay: 1050 }],
    ['mcp visible paint deadline', () => parse(video({ id })), { lossAt: [15], retries: 1, paintDelay: 8000, fails: 'paint' }],
    ['mcp prepaint window focus loss', () => parse(video({ id })), { startup: true, retries: 1 }],
    ['cli recurrent loss', () => cli('video', id, '--timeout', '25'), { lossAt: [15, 30, 45], fails: true, retries: 2 }],
    ['mcp refused restoration', () => parse(video({ id })), { lossAt: [15], refuse: true, fails: true, retries: 2 }],
  ];
  for (const [name, command, options] of focusCases) {
    if (!process.env.ABX_VIDEO_FOCUS_CASE || process.env.ABX_VIDEO_FOCUS_CASE === name) {
      await checkVideoFocus(name, command, options);
    }
  }
  await collect('mcp after stdin EOF', () => {
    const reply = video({ id });
    mcp.stdin.end();
    return parse(reply);
  });
  const beforeDenied = ctx.downloads.length;

  await studio.evaluate(() => {
    chrome.tabs.update = async () => { throw new Error('Test browser refused tab activation'); };
    chrome.windows.update = async () => { throw new Error('Test browser refused window focus'); };
  });
  await conceal();
  const denied = await cli('video', id);
  assertNeedsPerson(denied);
  assert.equal(await studio.evaluate(() => document.visibilityState), 'hidden');
  await checkFootprint(beforeDenied);
  console.log('Denied tab activation returned exact instructions without a download.');
} finally {
  if (mcp && mcp.exitCode === null && mcp.signalCode === null) { const exit = once(mcp, 'exit'); mcp.kill(); await exit; }
  await ctx?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
