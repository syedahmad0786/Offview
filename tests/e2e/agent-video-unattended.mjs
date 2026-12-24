import assert from 'node:assert/strict';
import { workerURL } from './worker-url.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ffprobe, installExportWindowHook, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { assertDone, assertStarted, cliJob, cliJson, mcpJob, mcpSession, settle, doneKeysOf } from './agent-video-jobs-lib.mjs';

const run = promisify(execFile);
const host = 'unattended-visual.example';
const id = 'agent-video-unattended';
const privateText = 'synthetic-private@example.invalid';
const tag = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });
const band = (color) => `height:420px;width:100%;background:${color};display:grid;place-items:center;color:white;font-size:52px`;
const fixture = asset => {
  const start = Date.now() - 10000;
  const url = `https://${host}/workflow`;
  const tab = { sessionId: id, tabId: 35, url, title: 'Unattended visual fixture' };
  const node = { type: 0, id: 1, childNodes: [
    { type: 1, id: 2, name: 'html', publicId: '', systemId: '' },
    tag(3, 'html', {}, [
      tag(4, 'head', {}, [tag(13, 'style', {}, [text(14, '.oblique-carton { display:none }')])]),
      tag(5, 'body', { style: 'margin:0;background:#f4eee0;font:24px sans-serif' }, [
        tag(6, 'h1', { style: 'margin:0;padding:24px;background:#3b139d;color:white' }, [text(7, host)]),
        tag(8, 'div', { style: band('#ec5a09') }, [text(9, 'Waiting for validation')]),
        tag(10, 'p', { style: 'font:bold 54px monospace;color:#00ff00' }, [text(11, privateText)]),
        tag(12, 'img', { src: asset, height: '48', width: '48' }),
        tag(15, 'aside', {
          class: 'oblique-carton',
          style: 'position:absolute;top:390px;left:24px;z-index:3;font:bold 54px monospace;color:#fe0008',
        }, [text(16, 'backup shelf')]),
        tag(17, 'section', {
          style: 'position:absolute;top:315px;left:24px;z-index:3;font:bold 54px monospace;color:#19f6ed',
        }, [tag(18, 'span', {}, [text(19, 'field notebook')])]),
      ]),
    ]),
  ] };
  const events = [
    { type: 4, timestamp: start, data: { href: url, width: 1024, height: 768 } },
    { type: 2, timestamp: start + 1, data: { node, initialOffset: { top: 0, left: 0 } } },
    { type: 3, timestamp: start + 1900, data: {
      source: 0, adds: [], removes: [], texts: [{ id: 9, value: 'Validation complete' }],
      attributes: [{ id: 8, attributes: { style: band('#1159e0') } }],
    } },
  ];
  const endedAt = start + 4100;
  const steps = [
    { sessionId: id, tabId: tab.tabId, ts: start + 200, kind: 'click', verb: 'Opened the workflow' },
    { sessionId: id, tabId: tab.tabId, ts: start + 1901, kind: 'click', verb: 'Validated the workflow' },
    { sessionId: id, tabId: tab.tabId, ts: endedAt, kind: 'close', verb: 'Closed' },
  ];
  return {
    format: 'afr-session', version: 1,
    session: { id, name: privateText, startedAt: start, endedAt,
      blurNodes: [{ tabId: tab.tabId, nodeId: 17, text: '' }] },
    tabs: [tab], chunks: [{ sessionId: id, tabId: tab.tabId, events }], steps,
  };
};

function verifyPixels(file, frames) {
  const luma = lumaScan(file);
  assert.equal(luma.frames, frames);
  assert.deepEqual(luma.blacks, []);
  const width = 192, height = 108, stride = width * height * 3;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${width}:${height}`,
    '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 32 << 20 });
  assert.equal(buf.length, stride * frames);
  const orange = [], blue = [], sites = new Set();
  let privateGreen = 0, hiddenRed = 0, maskedCyan = 0, coverPink = 0;
  for (let frame = 0; frame < frames; frame++) {
    let orangeCount = 0, blueCount = 0, siteCount = 0;
    for (let i = stride * frame; i < stride * (frame + 1); i += 3) {
      const r = buf[i], g = buf[i + 1], b = buf[i + 2];
      if (r > 170 && r > g * 1.8 && g > b * 1.5) orangeCount++;
      if (b > 165 && b > g * 1.8 && g > r * 1.5) blueCount++;
      if (b > 110 && b > r * 2 && r > g * 2) siteCount++;
      if (g > 175 && g > r * 1.8 && g > b * 1.8) privateGreen++;
      if (r > 185 && g < 50 && b < 65) hiddenRed++;
      if (r < 80 && g > 175 && b > 175) maskedCyan++;
      if (r > 175 && b > 175 && g < 65) coverPink++;
    }
    if (orangeCount > width * height * 0.06) orange.push(frame);
    if (blueCount > width * height * 0.06) blue.push(frame);
    if (siteCount > width * height * 0.01) sites.add(frame);
  }
  assert.ok(orange.length > 3 && blue.length > 3 && orange.at(-1) < blue[0],
    `decoded pixels must show both ordered workflow states, not static Studio chrome: orange=${orange} blue=${blue}`);
  assert.ok(orange.some(frame => sites.has(frame)) && blue.some(frame => sites.has(frame)),
    'the site header must render inside both decoded workflow states');
  assert.equal(privateGreen, 0, 'private text’s green glyph pixels must not survive export');
  assert.equal(hiddenRed, 0, 'the arbitrary recorded CSS class must keep the red glyphs hidden');
  assert.equal(maskedCyan, 0, 'the manual subtree mask must remove the cyan glyph signature');
  assert.equal(coverPink, 0, 'cover window or selected-tab pixels must not appear');
  return { orange: orange.length, blue: blue.length, site: sites.size };
}

async function unattendedAgentVideo(selected) {
  if (process.platform === 'win32') return;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-unattended-'));
  const extension = path.join(dir, 'extension');
  const profile = path.join(dir, 'profile');
  const transition = selected === 'covered-transition';
  const coveredPaint = transition || selected === 'covered-visible';
  const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'unattended-e2e' };
  const script = f => path.join(root, 'agent', f);
  const pageUrl = f => `chrome-extension://${EXTENSION_ID}/${f}`;
  const wait = (page, fn, label, arg) => poll(() => page.evaluate(fn, arg), label);
  const cli = async (...args) => {
    const { stdout } = await run(process.execPath, [script('offview.mjs'), 'video', id, ...args], { env, timeout: 40000 })
      .catch(e => { if (e.stdout) return e; throw e; });
    return JSON.parse(stdout);
  };
  const mcp = () => {
    const messages = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { id: 2, method: 'tools/call', params: { name: 'offview_export_video', arguments: { id } } },
    ].map(m => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n';
    const out = execFile(process.execPath, [script('mcp.mjs')], { env, timeout: 40000 });
    const result = new Promise((resolve, reject) => {
      let stdout = '';
      out.stdout.setEncoding('utf8');
      out.stdout.on('data', s => { stdout += s; });
      out.once('error', reject);
      out.once('close', code => {
        try {
          assert.equal(code, 0);
          const replies = stdout.trim().split('\n').map(line => JSON.parse(line));
          assert.ok(replies.find(reply => reply.id === 1)?.result?.serverInfo);
          const reply = replies.find(reply => reply.id === 2);
          resolve(JSON.parse(reply.result.content[0].text));
        } catch (e) { reject(e); }
      });
    });
    out.stdin.end(messages);
    return result;
  };
  let ctx;
  let assetRequests = 0;
  const assetServer = createServer((req, res) => {
    assetRequests++;
    res.writeHead(404);
    res.end();
  });
  try {
    await once(assetServer.listen(0, '127.0.0.1'), 'listening');
    const asset = `http://127.0.0.1:${assetServer.address().port}/offline-asset.png`;
    await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
    {
      const adapter = path.join(extension, 'viewer-export.js');
      const source = await readFile(adapter, 'utf8');
      const beforeChoice = 'const model = pageOnly ? pageOnlyModel(source) : withoutScreens(source);';
      assert.ok(source.includes(beforeChoice));
      // A test-only gate before the renderer is chosen: the initial request can be cancelled before any job id exists.
      const gate = transition ? 'window.__unattendedTrace.selection = { hidden: document.hidden, ms: performance.now() };'
        : 'await window.__beforeRendererChoice?.();';
      await writeFile(adapter, source.replace(beforeChoice, `${gate}\n  ${beforeChoice}`));
    }
    await mkdir(profile);
    await run(process.execPath, [script('install.mjs'), '--profile-dir', profile], { env });
    installExportWindowHook(extension, studio => {
      const trace = studio?.__unattendedTrace;
      if (!trace) return;
      trace.mounts++;
      navigator.mediaDevices.getDisplayMedia = () => {
        trace.pickers++;
        throw new Error('Unattended export must not use display capture');
      };
      // Faults for the background renderer, which sends each picture to its decoder and reads it back in this frame.
      if (studio.__unattendedFault === 'stalled-decode') {
        // The first picture never reaches the decoder until the test lets it go.
        const original = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function (message, ...rest) {
          if (!Array.isArray(message?.parts)) return original.call(this, message, ...rest);
          studio.__releaseProtectedPaint = () => {
            MessagePort.prototype.postMessage = original;
            try { original.call(this, message, ...rest); } catch (e) { /* the decoder is gone */ }
          };
        };
      }
      if (studio.__unattendedFault === 'blank-readback') {
        const proto = CanvasRenderingContext2D.prototype;
        const original = proto.getImageData;
        proto.getImageData = function (...args) {
          const image = original.apply(this, args);
          image.data.fill(0);
          return image;
        };
      }
    });
    ctx = await nativeBrowser(profile, extension, dir, { allowCoveredPaint: coveredPaint });
    await poll(async () => (await ctx.targets()).some(t => t.url === workerURL), 'extension service worker');
    const settings = await ctx.page(pageUrl('settings.html#agent'));
    await wait(settings, () => !!document.querySelector('#agent-on'), 'agent consent toggle');
    await settings.evaluate(async dump => {
      const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
      await importDump(await openDB(), dump);
      document.querySelector('label[for="agent-on"]').click();
    }, fixture(asset));
    await poll(() => settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'),
      'native host connection', 30000);
    const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
    await studio.activate();
    await wait(studio, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'ready Studio');
    const network = new Set(), blocked = new Set();
    await studio.cdp.send('Network.enable');
    studio.cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (/^https?:/.test(request.url)) network.add(requestId);
    });
    studio.cdp.on('Network.loadingFailed', ({ requestId, blockedReason }) => {
      if (blockedReason === 'csp') blocked.add(requestId);
    });
    const pink = 'data:text/html,<body%20style=background:magenta>';
    const other = await ctx.page(`${pink}Background-tab`);
    const cover = await ctx.page(`${pink}Cover-window`, { newWindow: true });
    const owner = await studio.evaluate(async () => {
      const t = await chrome.tabs.getCurrent();
      return { tab: t.id, win: t.windowId };
    });
    const coverWindow = await wait(studio, async owner => {
      const tabs = await chrome.tabs.query({ active: true });
      return tabs.find(t => t.windowId !== owner.win && t.url?.endsWith('Cover-window'))?.windowId;
    }, 'separate covering window', owner);
    await other.activate();
    await cover.activate();
    await settings.evaluate(windowId => chrome.windows.update(windowId, { state: 'maximized' }), coverWindow);
    const hiddenState = async () => studio.evaluate(async ({ owner, coverWindow }) => {
      const [tab, win, cover, fronts] = await Promise.all([
        chrome.tabs.get(owner.tab), chrome.windows.get(owner.win), chrome.windows.get(coverWindow),
        chrome.tabs.query({ active: true, windowId: owner.win }),
      ]);
      return {
        hidden: document.hidden, ownerActive: tab.active, ownerFocused: win.focused,
        ownerMinimized: win.state === 'minimized', coverFocused: cover.focused,
        covered: cover.left <= win.left && cover.top <= win.top &&
          cover.left + cover.width >= win.left + win.width && cover.top + cover.height >= win.top + win.height,
        backgroundTabSelected: fronts[0]?.url?.endsWith('Background-tab') || false,
      };
    }, { owner, coverWindow });
    const occluded = {
      hidden: true, ownerActive: false, ownerFocused: false, ownerMinimized: false,
      coverFocused: true, covered: true, backgroundTabSelected: true,
    };
    await poll(async () => JSON.stringify(await hiddenState()) === JSON.stringify(occluded), 'hidden Studio behind a fully covering window');
    assert.deepEqual(await hiddenState(), occluded);
    assert.equal(await cover.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(255, 0, 255)',
      'the covering surface really contains the forbidden magenta signature');
    const prefs = () => settings.evaluate(() => chrome.storage.local.get(['abxSettings', 'abxViewer', 'afrState']));
    const beforePrefs = await prefs();
    await studio.evaluate(({ owner, coverWindow }) => {
      const trace = window.__unattendedTrace = { visible: [], activated: [], focuses: [], requests: [],
        tabs: [], windows: [], captureChanges: 0, mounts: 0, pickers: 0 };
      document.addEventListener('visibilitychange', () => { if (!document.hidden) trace.visible.push(performance.now()); });
      chrome.tabs.onActivated.addListener(e => { if (e.tabId === owner.tab) trace.activated.push(e.tabId); });
      chrome.windows.onFocusChanged.addListener(id => { if (id !== coverWindow) trace.focuses.push(id); });
      chrome.tabs.onCreated.addListener(tab => trace.tabs.push(tab.id));
      chrome.windows.onCreated.addListener(win => trace.windows.push(win.id));
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.afrState) trace.captureChanges++;
      });
      const tabs = chrome.tabs.update.bind(chrome.tabs);
      const windows = chrome.windows.update.bind(chrome.windows);
      chrome.tabs.update = (id, changes) => {
        if (id === owner.tab && changes.active) trace.requests.push('tab activation');
        return tabs(id, changes);
      };
      chrome.windows.update = (id, changes) => {
        if (id === owner.win && (changes.focused || changes.state === 'normal')) trace.requests.push('window restore');
        return windows(id, changes);
      };
    }, { owner, coverWindow });
    // Hidden Studio: the export answers with a job id at once (before any download), then the status waits for the result.
    const atOnce = async (reply, replyMs, starts) => {
      assert.equal(ctx.downloadStarts.length, starts, `the job id came before the download (${replyMs} ms)`);
      assert.ok(replyMs < 30000, `job id after ${replyMs} ms`);
    };
    const jobCommand = runJob => async () => {
      const starts = ctx.downloadStarts.length;
      const { reply, replyMs, status, totalMs } = await runJob(env, id, { onStarted: (r, ms) => atOnce(r, ms, starts) });
      assertDone(status, id, reply.jobId);
      console.log(`job ${reply.jobId.slice(0, 8)}…: id after ${replyMs} ms, done after ${totalMs} ms`);
      return status;
    };
    const cliVideo = jobCommand(cliJob);
    const mcpVideo = jobCommand(mcpJob);
    const assertNoSurface = async trace => {
      assert.equal(trace.pickers, 0);
      assert.equal(trace.captureChanges, 0, 'no recording started, even temporarily');
      assert.deepEqual(trace.tabs, [], 'no new browser tab, even temporarily');
      assert.deepEqual(trace.windows, [], 'no new browser window, even temporarily');
      assert.deepEqual(await prefs(), beforePrefs, 'privacy settings, viewer preferences and capture state are unchanged');
      assert.deepEqual([...network].filter(x => !blocked.has(x)), [], 'no online replay traffic');
      assert.equal(assetRequests, 0, 'the offline replay asset was not fetched in any renderer');
      assert.deepEqual([...ctx.pageTargets].filter(([, urls]) => [...urls].some(u => u.startsWith(pageUrl('viewer.html'))))
        .map(([target]) => target), [studio.id], 'no replacement Studio viewer');
      assert.ok(![...ctx.pageTargets.values()].some(urls => [...urls].some(u => u.startsWith(pageUrl('export.html')))),
        'no export page opened in a separate tab or window');
    };
    const verifyDownload = async (name, r, downloads, starts, omittedScenes) => {
      assert.equal(r.status, 'done', `${name}: ${JSON.stringify(r)}`);
      assert.equal(r.id, id);
      assert.equal(r.delivery, 'viewer-requested');
      assert.deepEqual(doneKeysOf(r), (['bytes', 'delivery', 'frames', 'id', ...(r.jobId ? ['jobId'] : []), 'mime', 'omittedDurationMs', 'omittedScenes', 'status', 'surface', 'timelineDurationMs']));
      assert.equal(r.surface, r.jobId ? 'background' : 'visible', `${name}: ${r.surface}`);
      assert.deepEqual(r.omittedScenes, omittedScenes);
      assert.equal(r.omittedDurationMs, omittedScenes.reduce((sum, x) => sum + x.durationMs, 0));
      const { file, suggestedFilename } = await poll(() => ctx.downloads[downloads], `${name} complete video download`);
      assert.match(suggestedFilename, /^offview-\d{4}-\d{2}-\d{2}-\d{4}-16x9\.(mp4|webm)$/i);
      assert.equal(ctx.downloadStarts.length, starts + 1);
      assert.equal((await stat(file)).size, r.bytes);
      assert.equal(ffprobe(file).nb_frames, r.frames);
      return verifyPixels(file, r.frames);
    };
    const check = async (name, command, minimized = false) => {
      const startTrace = await studio.evaluate(() => window.__unattendedTrace);
      assert.equal(await studio.evaluate(() => document.hidden), true);
      const starts = ctx.downloadStarts.length, downloads = ctx.downloads.length;
      const r = await command();
      const trace = await studio.evaluate(() => window.__unattendedTrace);
      assert.deepEqual(trace.requests, startTrace.requests, `${name} requested Studio activation: ${JSON.stringify(trace)}`);
      assert.deepEqual(trace.visible, startTrace.visible, `${name} made the Studio document visible`);
      assert.deepEqual(trace.activated, startTrace.activated, `${name} activated the Studio tab`);
      assert.deepEqual(trace.focuses, startTrace.focuses, `${name} took focus from the covering window`);
      assert.ok(trace.mounts - startTrace.mounts <= 1, `${name} remounted the same composition`);
      const after = await hiddenState();
      assert.deepEqual(after, minimized ? { ...occluded, ownerMinimized: true } : occluded);
      await assertNoSurface(trace);
      // The background renderer draws every frame of this recording, hidden or minimized: nothing is omitted.
      const pixels = await verifyDownload(name, r, downloads, starts, []);
      const last = await studio.evaluate(() => window.__abxLastExport);
      assert.equal(last?.diag?.renderer, 'dom-serialised', JSON.stringify(last));
      assert.equal(last.diag.restrict, 'dom-serialised');
      assert.equal(last.diag.verified, true);
      assert.equal(last.diag.snapshot.frames > 0 && last.diag.snapshot.masked > 0, true, JSON.stringify(last.diag.snapshot));
      assert.deepEqual([last.width, last.height], [1920, 1080]);
      console.log(`${name} unattended: ${r.frames} decoded frames (${pixels.orange} orange, ${pixels.blue} blue, ${pixels.site} site), owner stayed hidden and unfocused`);
    };
    if (coveredPaint) {
      const visibleCover = { ...occluded, hidden: false, ownerActive: true, backgroundTabSelected: false };
      const pulse = () => studio.evaluate(() => Promise.race([
        new Promise(r => requestAnimationFrame(t0 => requestAnimationFrame(t1 =>
          r({ visible: !document.hidden, focused: document.hasFocus(), ms: t1 - t0 })))),
        new Promise(r => setTimeout(() => r(null), 2000)),
      ]));
      const verifyPhysicalCover = async () => {
        if (!ctx.displayName) return;
        const { left, top, width, height } = await settings.evaluate(id => chrome.windows.get(id), owner.win);
        const x = Math.round(left + width / 2 - 8), y = Math.round(top + height / 2 - 8);
        const sample = execFileSync('ffmpeg', ['-v', 'error', '-f', 'x11grab', '-framerate', '15',
          '-video_size', '16x16', '-i', `${ctx.displayName}+${x},${y}`, '-frames:v', '1',
          '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-']);
        assert.equal(sample.length, 16 * 16 * 3);
        assert.ok(sample.every((value, j) => j % 3 === 1 ? value < 16 : value > 240),
          'the physical pixels at the owner center are the front cover');
      };
      const verifyCover = async () => {
        await poll(async () => JSON.stringify(await hiddenState()) === JSON.stringify(visibleCover), 'fully covered visible Studio');
        const paint = await pulse();
        assert.ok(paint?.visible && !paint.focused && paint.ms > 0, JSON.stringify(paint));
        await verifyPhysicalCover();
      };
      if (transition) {
        assert.deepEqual(await hiddenState(), occluded);
        await verifyPhysicalCover();
      } else {
        await studio.activate();
        await cover.activate();
        await verifyCover();
      }
      const before = await studio.evaluate(() => window.__unattendedTrace);
      const downloads = ctx.downloads.length, starts = ctx.downloadStarts.length;
      const startAt = Date.now();
      const response = cli('--timeout', '30');
      if (transition) {
        await wait(studio, () => window.__unattendedTrace.selection?.hidden, 'agent entered surface selection while hidden');
        await delay(350);
        await settings.evaluate(id => chrome.tabs.update(id, { active: true }), owner.tab);
        await verifyCover();
      }
      const r = await response;
      assert.equal(r.jobId, undefined, 'visible native rendering still answers with the direct result');
      const last = await studio.evaluate(() => window.__abxLastExport);
      assert.equal(last?.diag?.restrict, 'dom-subtree', JSON.stringify(last));
      assert.equal(last.diag.verified, true);
      const after = await studio.evaluate(() => window.__unattendedTrace);
      const expected = { ...before, mounts: before.mounts + 1 };
      if (transition) {
        assert.deepEqual(after.activated, [...before.activated, owner.tab], 'only the harness selected the original tab');
        const ms = after.visible.at(-1) - after.selection.ms;
        assert.ok(after.visible.length === before.visible.length + 1 && ms >= 300 && ms < 1500, JSON.stringify(after));
        Object.assign(expected, { activated: after.activated, visible: after.visible, selection: after.selection });
      }
      assert.deepEqual(after, expected, 'native rendering must not activate, refocus or recapture the covered owner');
      const events = await wait(studio, async since => {
        const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
        const recent = entries?.filter(e => e.t >= since && e.src === 'viewer');
        return recent?.some(e => e.type === 'export.done' && e.via === 'agent-native') && recent;
      }, 'reported native delivery without a background attempt', startAt);
      assert.ok(events.every(e => e.via !== 'agent-background'), JSON.stringify(events));
      await assertNoSurface(after);
      const pixels = await verifyDownload(selected, r, downloads, starts, []);
      await verifyCover();
      console.log(`${selected} CLI: real rAF and ${r.frames} decoded verified native frames (${pixels.orange} orange, ${pixels.blue} blue), no focus change`);
      return;
    }
    for (const [name, command] of [['cli', cliVideo], ['mcp', mcpVideo], ['minimized', cliVideo]]) {
      if (selected && selected !== name) continue;
      if (name === 'minimized') {
        await settings.evaluate(id => chrome.windows.update(id, { state: 'minimized' }), owner.win);
        await poll(async () => {
          const state = await hiddenState();
          return state.ownerMinimized && state.hidden && state.coverFocused;
        }, 'minimized Studio owner behind the same covering window');
      }
      await check(name, command, name === 'minimized');
    }
    if (!selected) {
      const starts = ctx.downloadStarts.length;
      const gated = () => studio.evaluate(() => {
        window.__beforeRendererChoice = () => new Promise(resolve => { window.__chooseRenderer = resolve; });
      });
      const released = async () => {
        await studio.evaluate(() => { window.__beforeRendererChoice = null; window.__chooseRenderer(); window.__chooseRenderer = null; });
        await wait(studio, () => !window.__abx.exporting && !window.__abx.preparingExport && !document.querySelector('.xbar'), 'cancelled export cleanup');
      };
      // CLI Ctrl+C before the job id: the request is cancelled in Studio and nothing renders or downloads.
      await gated();
      const interrupted = execFile(process.execPath, [script('offview.mjs'), 'video', id], { env });
      await wait(studio, () => typeof window.__chooseRenderer === 'function', 'export waiting at the renderer choice');
      interrupted.kill('SIGINT');
      await once(interrupted, 'exit');
      await delay(500);
      await released();
      // MCP cancellation before the job id: the reply is withheld and the export ends the same way.
      await gated();
      const session = mcpSession(env);
      await session.request('initialize', { protocolVersion: '2025-06-18' });
      void session.tool('offview_export_video', { id });
      await wait(studio, () => typeof window.__chooseRenderer === 'function', 'MCP export waiting at the renderer choice');
      session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: session.lastId() } }) + '\n');
      await delay(500);
      await released();
      assert.equal(await session.close(), 0);
      await delay(1000);
      assert.equal(ctx.downloadStarts.length, starts, 'a request cancelled before its job id requests no download');

      // After the job id: a second request conflicts, and Cancel in Studio ends the job without a late download.
      await studio.evaluate(() => { window.__unattendedFault = 'stalled-decode'; });
      const stalled = await cliJson(env, ['video', id]);
      assertStarted(stalled, id);
      await wait(studio, () => typeof window.__releaseProtectedPaint === 'function', 'protected render in progress');
      assert.equal((await mcp()).error?.code, 'conflict', 'one agent video at a time');
      assert.equal((await cliJson(env, ['video-status', id, stalled.jobId])).status, 'rendering');
      await studio.evaluate(() => document.querySelector('.xbar [data-cancel]').click());
      const cancelled = await cliJson(env, ['video-status', id, stalled.jobId, '--wait', '--timeout', '30']);
      assert.equal(cancelled.error?.code, 'cancelled', JSON.stringify(cancelled));
      await wait(studio, () => !window.__abx.exporting, 'background cancellation cleanup');
      await studio.evaluate(() => window.__releaseProtectedPaint());
      await delay(1000);
      assert.equal(ctx.downloadStarts.length, starts, 'cancelled protected job must not publish after a late paint');
      await studio.evaluate(() => { window.__unattendedFault = 'blank-readback'; });
      const blank = mcpSession(env);
      await blank.request('initialize', { protocolVersion: '2025-06-18' });
      const blankJob = await blank.tool('offview_export_video', { id });
      assertStarted(blankJob, id);
      // The minimized owner can wait: the same job waits for the person instead of delivering unverified pixels.
      const blankStatus = await settle(() => blank.tool('offview_export_video_status', { id, jobId: blankJob.jobId }));
      assert.deepEqual(blankStatus, { id, jobId: blankJob.jobId, status: 'waiting_for_visibility', message: 'Show the browser window containing Offview Studio; export will continue' },
        'unverified pixels must not be delivered');
      assert.equal(ctx.downloadStarts.length, starts);
      await studio.evaluate(() => document.querySelector('section.xbar[aria-label="Waiting video export"] button').click());
      await poll(async () => (await blank.tool('offview_export_video_status', { id, jobId: blankJob.jobId })).error?.code === 'cancelled',
        'the waiting job cancelled in Studio');
      assert.equal(await blank.close(), 0);
      assert.equal(ctx.downloadStarts.length, starts);
      await assertNoSurface(await studio.evaluate(() => window.__unattendedTrace));
    }
  } finally {
    try { await ctx?.close(); }
    finally {
      assetServer.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

const selected = process.env.ABX_VIDEO_UNATTENDED_CASE;
if (!selected?.startsWith('covered-')) await unattendedAgentVideo(selected);
for (const mode of ['covered-visible', 'covered-transition']) {
  if (!selected || selected === mode) await unattendedAgentVideo(mode);
}
