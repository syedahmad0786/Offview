import assert from 'node:assert/strict';
import { workerURL } from './worker-url.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ffprobe, installExportWindowHook, lumaScan, root, unserialisableSubtree } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { assertStarted, settle, doneKeys, doneKeysOf } from './agent-video-jobs-lib.mjs';

const run = promisify(execFile);
const pageUrl = f => `chrome-extension://${EXTENSION_ID}/${f}`;
const script = f => path.join(root, 'agent', f);
const waitingMessage = 'Show the browser window containing Offview Studio; export will continue';
const tag = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });

function fixture(id) {
  const start = Date.now() - 15000, change = start + 1600, end = start + 5200;
  const sites = ['https://queue-workflow.example/prepare', 'https://queue-validation.example/confirm'];
  const tabId = 57;
  const chunks = sites.map((url, i) => {
    const ts = i ? change : start;
    return {
      tabId, pageId: `document-${i}`, t0: ts, t1: i ? end : change - 1,
      events: [
        { type: 4, timestamp: ts, data: { href: url, width: 1024, height: 768 } },
        { type: 2, timestamp: ts, data: { initialOffset: { top: 0, left: 0 },
          node: { type: 0, id: 1, childNodes: [tag(2, 'html', {}, [
            tag(3, 'head', {}, i ? [tag(4, 'link', {
              rel: 'stylesheet', href: 'https://queue-validation.example/unrecorded.css',
            })] : []),
            tag(5, 'body', { style: 'margin:0;background:#f4eee0' }, [
              tag(6, 'p', { style: `height:390px;margin:0;padding:40px;font:bold 68px sans-serif;color:white;background:${i ? '#1859ec' : '#eb5b0a'}` },
                [text(7, i ? 'Review completed' : 'Prepare a review')]),
              tag(8, 'p', { style: 'margin:0;font:bold 58px monospace;color:#00ee00' },
                [text(9, 'fixture-private@example.invalid')]),
              // The second page cannot be serialised: the background renderer omits it (most of the timeline), so
              // the export waits for a visible Studio, where the browser paints it.
              ...(i ? [unserialisableSubtree(100)] : []),
            ]),
          ])] },
        } },
      ],
    };
  });
  const steps = sites.flatMap((url, i) => {
    const ts = i ? change : start;
    return [{ tabId, ts, kind: 'nav', url, verb: 'Opened the page' },
      { tabId, ts: ts + 200, kind: 'click', url, verb: 'Checked the workflow' }];
  });
  steps.push({ tabId, ts: end, kind: 'close', verb: 'Closed' });
  return {
    format: 'afr-session', version: 1, session: { id, name: 'Queued synthetic workflow', startedAt: start, endedAt: end },
    tabs: [{ tabId, url: sites[1], title: 'Synthetic workflow' }], chunks, steps,
  };
}

async function cli(env, ...args) {
  const result = await run(process.execPath, [script('offview.mjs'), ...args], { env, timeout: 40000 })
    .catch(e => { if (e.stdout) return e; throw e; });
  return JSON.parse(result.stdout);
}

function mcp(env, name, args) {
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { id: 2, method: 'tools/call', params: { name, arguments: args } },
  ].map(m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join('');
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script('mcp.mjs')], { env, timeout: 40000 }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const reply = stdout.trim().split('\n').map(line => JSON.parse(line));
        assert.ok(reply.find(r => r.id === 1)?.result?.serverInfo);
        resolve(JSON.parse(reply.find(r => r.id === 2).result.content[0].text));
      } catch (e) { reject(e); }
    });
    child.stdin.end(messages);
  });
}

function verifyVideo(file, frames) {
  assert.equal(ffprobe(file).nb_frames, frames);
  assert.deepEqual(lumaScan(file).blacks, []);
  const width = 160, height = 90, stride = width * height * 3;
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${width}:${height}`,
    '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 16 << 20 });
  assert.equal(pixels.length, stride * frames);
  const orange = [], blue = [];
  let privacy = 0, cover = 0;
  for (let f = 0; f < frames; f++) {
    let first = 0, second = 0;
    for (let i = f * stride; i < (f + 1) * stride; i += 3) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      if (r > 170 && r > g * 1.8 && g > b * 1.5) first++;
      if (b > 165 && b > g * 1.8 && g > r * 1.5) second++;
      if (g > 165 && g > r * 1.8 && g > b * 1.8) privacy++;
      if (r > 175 && b > 175 && g < 65) cover++;
    }
    if (first > width * height * 0.05) orange.push(f);
    if (second > width * height * 0.05) blue.push(f);
  }
  assert.ok(orange.length > 3 && blue.length > 3 && orange.at(-1) < blue[0],
    `resumed video did not show both ordered recorded pages: orange=${orange} blue=${blue}`);
  assert.equal(privacy, 0, 'the queued continuation still masks private glyphs');
  assert.equal(cover, 0, 'no front-window or selected-sibling pixels');
  return { orange: orange.length, blue: blue.length };
}

async function scenario(mode, check) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-video-queue-'));
  const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile'), id = `queue-${mode}-fixture`;
  const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'queue-e2e' };
  const wait = (page, fn, label, arg) => poll(() => page.evaluate(fn, arg), label);
  let ctx;
  try {
    await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
    await mkdir(profile);
    await run(process.execPath, [script('install.mjs'), '--profile-dir', profile], { env });
    const deferred = path.join(extension, 'core', 'viewer-deferred-video.js');
    const source = await readFile(deferred, 'utf8');
    const receive = 'async function receive(message) {';
    const send = 'const send = message => {';
    assert.ok(source.includes(receive) && source.includes(send), 'deferred continuation wire taps');
    await writeFile(deferred, source
      .replace(receive, `${receive}\n    window.__queueReceiveForTest?.(message);`)
      .replace(send, `${send}\n    window.__queueSendForTest?.(message);`));
    installExportWindowHook(extension, studio => {
      const trace = studio?.__queueTrace;
      if (!trace) return;
      // The hidden background attempt is not a Studio export surface: mounts counts the visible ones.
      if (new URLSearchParams(location.search).get('surface') === 'background') { trace.backgroundMounts = (trace.backgroundMounts || 0) + 1; return; }
      trace.mounts++;
      navigator.mediaDevices.getDisplayMedia = () => {
        trace.pickers++;
        throw new Error('Queued agent export must never use a sharing picker');
      };
      if (trace.faults) {
        const start = performance.now();
        const raf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = cb => raf(t => {
          if (performance.now() - start < 2200) window.requestAnimationFrame(cb);
          else {
            trace.paintDelay ??= performance.now() - start;
            cb(t);
          }
        });
      }
    });
    ctx = await nativeBrowser(profile, extension, dir);
    const settings = await ctx.page(pageUrl('settings.html#agent'));
    await wait(settings, () => !!document.querySelector('#agent-on'), 'agent consent toggle');
    await settings.evaluate(async dump => {
      const { openDB, importDump } = await import(chrome.runtime.getURL('db.js'));
      await importDump(await openDB(), dump);
      document.querySelector('label[for="agent-on"]').click();
    }, fixture(id));
    const connected = () => poll(() => settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'),
      'connected native bridge', 30000);
    await connected();
    const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
    await studio.activate();
    await wait(studio, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'Studio loaded');
    const pink = 'data:text/html,<body%20style=background:magenta>';
    const sibling = await ctx.page(`${pink}Queue-sibling`);
    const cover = await ctx.page(`${pink}Queue-cover`, { newWindow: true });
    const owner = await wait(studio, async () => {
      const tab = await chrome.tabs.getCurrent(), tabs = await chrome.tabs.query({});
      const sibling = tabs.find(t => t.url?.endsWith('Queue-sibling') && t.windowId === tab.windowId);
      const cover = tabs.find(t => t.url?.endsWith('Queue-cover') && t.windowId !== tab.windowId);
      if (sibling && cover) return { tab: tab.id, win: tab.windowId, sibling: sibling.id, cover: cover.windowId };
    }, 'Studio browser window, sibling tab and covering window');
    const initiallyUnselected = mode === 'sibling';
    const selectedBeforeWait = initiallyUnselected ? owner.sibling : owner.tab;
    if (initiallyUnselected) await sibling.activate();
    else await studio.activate();
    await cover.activate();
    await settings.evaluate(id => chrome.windows.update(id, { state: 'maximized' }), owner.cover);
    if (mode !== 'covered') await settings.evaluate(id => chrome.windows.update(id, { state: 'minimized' }), owner.win);
    const browserState = () => studio.evaluate(async o => {
      const [win, cover, selected] = await Promise.all([
        chrome.windows.get(o.win), chrome.windows.get(o.cover), chrome.tabs.query({ active: true, windowId: o.win }),
      ]);
      return {
        hidden: document.hidden, selected: selected[0]?.id, ownerFocused: win.focused, ownerState: win.state,
        coverFocused: cover.focused, covered: cover.left <= win.left && cover.top <= win.top &&
          cover.left + cover.width >= win.left + win.width && cover.top + cover.height >= win.top + win.height,
      };
    }, owner);
    const background = {
      hidden: true, selected: selectedBeforeWait, ownerFocused: false, ownerState: mode === 'covered' ? 'normal' : 'minimized',
      coverFocused: true, covered: true,
    };
    await poll(async () => JSON.stringify(await browserState()) === JSON.stringify(background), 'real hidden Studio behind cover');
    await studio.evaluate(({ o, mode }) => {
      const faults = mode === 'sibling' || mode === 'resume-blip';
      const t = window.__queueTrace = { mounts: 0, pickers: 0, visible: 0, activates: 0, focus: [], windowUpdates: [],
        tabUpdates: [], created: 0, recordingChanges: 0, faults, incoming: [], outgoing: [], deadlines: [],
        delayVisibility: false, blip: false };
      window.__queueSendForTest = message => {
        if (['resume', 'wait'].includes(message.type)) t.outgoing.push({ type: message.type, attempt: message.attempt });
      };
      if (faults) {
        const rawHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get;
        const rawState = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
        const forced = () => t.delayVisibility || t.blip;
        Object.defineProperties(document, {
          hidden: { get: () => forced() || rawHidden.call(document) },
          visibilityState: { get: () => forced() ? 'hidden' : rawState.call(document) },
        });
        window.__queueDelayRestoreVisibility = () => {
          const at = performance.now();
          t.delayVisibility = true;
          setTimeout(() => {
            t.delayVisibility = false;
            t.visibilityDelay = performance.now() - at;
            document.dispatchEvent(new Event('visibilitychange'));
          }, 2200);
        };
      }
      window.__queueReceiveForTest = message => {
        if (message.type === 'deferred') t.deadlines.push(message.expiresAt);
        if (!['resume', 'wait'].includes(message.type)) return;
        t.incoming.push({ type: message.type, attempt: message.attempt });
        if (!faults || message.type !== 'resume') return;
        if (message.attempt === 2) {
          const at = performance.now(), raf = window.requestAnimationFrame.bind(window);
          const cancel = window.cancelAnimationFrame.bind(window), pending = new Map();
          let handle = -1;
          window.requestAnimationFrame = cb => {
            const remaining = 1250 - (performance.now() - at);
            if (remaining <= 0) return raf(cb);
            const token = handle--;
            const timer = setTimeout(() => {
              const frame = raf(now => {
                pending.delete(token);
                t.grantPaintDelay ??= performance.now() - at;
                cb(now);
              });
              pending.set(token, () => cancel(frame));
            }, remaining);
            pending.set(token, () => clearTimeout(timer));
            return token;
          };
          window.cancelAnimationFrame = token => {
            if (pending.has(token)) {
              pending.get(token)();
              pending.delete(token);
            } else cancel(token);
          };
        }
        if (message.attempt !== 1) return;
        const at = performance.now();
        t.blip = true;
        setTimeout(() => {
          t.blip = false;
          t.resumeBlip = performance.now() - at;
          document.dispatchEvent(new Event('visibilitychange'));
        }, 1000);
      };
      document.addEventListener('visibilitychange', () => { if (!document.hidden) t.visible++; });
      chrome.windows.onFocusChanged.addListener(id => { if (id !== o.cover) t.focus.push(id); });
      chrome.tabs.onActivated.addListener(e => { if (e.tabId === o.tab) t.activates++; });
      chrome.tabs.onCreated.addListener(() => { t.created++; });
      chrome.windows.onCreated.addListener(() => { t.created++; });
      chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.afrState) t.recordingChanges++; });
      const tabUpdate = chrome.tabs.update.bind(chrome.tabs), winUpdate = chrome.windows.update.bind(chrome.windows);
      chrome.tabs.update = (...args) => {
        if ((args[1] || args[0])?.active) t.tabUpdates.push(args[1] ? args[0] : null);
        return tabUpdate(...args);
      };
      chrome.windows.update = (id, change) => {
        if (change.state || change.focused !== undefined) t.windowUpdates.push({ id, state: change.state, focused: change.focused });
        return winUpdate(id, change);
      };
    }, { o: owner, mode });
    const trace = () => studio.evaluate(() => window.__queueTrace);
    const verifySafeSurface = async (restored = false) => {
      const p = await trace();
      assert.equal(p.pickers, 0);
      assert.equal(p.created, 0, 'no new browser window or tab');
      assert.equal(p.recordingChanges, 0);
      assert.deepEqual(p.windowUpdates, [], 'no browser window changes were requested by the product');
      if (restored && initiallyUnselected) {
        assert.ok(p.tabUpdates.length <= 1 && p.tabUpdates.every(id => id === owner.tab),
          'only the original Studio tab may be reselected in the window the user opened');
        assert.equal(p.activates, 1, 'the original Studio tab must be selected exactly once');
      } else assert.deepEqual(p.tabUpdates, [], 'no tab activation was requested by the product');
    };
    const verifyWaitingSurface = async () => {
      await verifySafeSurface();
      const p = await trace();
      assert.equal(p.mounts, 0);
      assert.equal(p.visible, 0);
      assert.equal(p.activates, 0);
      assert.deepEqual(p.focus, []);
      assert.deepEqual(await browserState(), background);
      assert.equal(ctx.downloadStarts.length, 0);
    };
    const restoreWindow = async () => {
      if (mode === 'sibling') await studio.evaluate(() => window.__queueDelayRestoreVisibility());
      await settings.evaluate(({ id, covered }) => chrome.windows.update(id,
        covered ? { focused: true } : { state: 'normal', focused: true }), { id: owner.win, covered: mode === 'covered' });
      await poll(async () => {
        const s = await browserState();
        return s.ownerState === 'normal' && s.ownerFocused && !s.coverFocused;
      }, 'user opened the Studio owner without choosing a tab');
    };
    await check({ ctx, env, id, settings, studio, connected, trace, verifySafeSurface, verifyWaitingSurface, restoreWindow, wait });
  } finally {
    try { await ctx?.close(); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

async function exercise(mode) {
  await scenario(mode, async ({ ctx, env, id, settings, studio, connected, trace, verifySafeSurface,
    verifyWaitingSurface, restoreWindow, wait }) => {
    // Hidden Studio: the export answers with a job id at once; the background render then fails with most of the
    // timeline omitted and the same job waits for the person to open Studio.
    const initial = mode === 'sibling' ? await mcp(env, 'offview_export_video', { id }) :
      await cli(env, 'video', id, '--timeout', '30');
    assertStarted(initial, id);
    const { jobId } = initial;
    assert.notEqual(jobId, id);
    const statusCli = () => cli(env, 'video-status', id, jobId);
    const statusMcp = () => mcp(env, 'offview_export_video_status', { id, jobId });
    const settled = await settle(mode === 'sibling' ? statusMcp : statusCli);
    const failure = await studio.evaluate(() => window.__abxLastExport);
    assert.equal(failure?.reason, 'omitted-majority', JSON.stringify(failure));
    assert.ok(failure.omittedDurationMs * 2 > failure.timelineDurationMs, JSON.stringify(failure));
    const omissions = { omittedScenes: failure.omittedScenes.map(({ tab, fromMs, toMs, durationMs }) => ({ tab, fromMs, toMs, durationMs })),
      omittedDurationMs: failure.omittedDurationMs, timelineDurationMs: failure.timelineDurationMs };
    const waiting = reply => {
      assert.deepEqual(reply, { id, jobId, status: 'waiting_for_visibility', message: waitingMessage, ...omissions });
    };
    waiting(settled);
    waiting(await statusCli());
    waiting(await statusMcp());
    await verifyWaitingSurface();
    const { deadlines } = await trace();
    assert.equal(deadlines.length, 1);
    const remaining = deadlines[0] - Date.now();
    assert.ok(remaining > 3590000 && remaining <= 3600000, `expected an hour visibility deadline, got ${remaining} ms`);
    if (mode === 'selected') {
      const wrongJob = `${jobId[0] === '0' ? '1' : '0'}${jobId.slice(1)}`;
      const badToken = await mcp(env, 'offview_export_video_status', { id, jobId: wrongJob });
      const badSession = await cli(env, 'video-status', `${id}-other`, jobId);
      assert.equal(badToken.error?.code, 'not_found', JSON.stringify(badToken));
      assert.equal(badSession.error?.code, 'not_found', JSON.stringify(badSession));
      assert.deepEqual(badToken.error, badSession.error);
    }

    if (mode === 'revoked') {
      await settings.evaluate(() => document.querySelector('label[for="agent-on"]').click());
      await wait(settings, async () => {
        const { abxAgentBridge: bridge } = await chrome.storage.session.get('abxAgentBridge');
        return bridge?.consent?.enabled === false && bridge.state !== 'connected' && !document.getElementById('agent-on').checked;
      }, 'revoked agent bridge consent');
      await restoreWindow();
      await settings.evaluate(() => document.querySelector('label[for="agent-on"]').click());
      await connected();
      const revoked = await statusMcp();
      assert.equal(revoked.error?.code, 'not_found', JSON.stringify(revoked));
      assert.equal((await trace()).mounts, 0, 'the revoked request never started native painting');
      assert.equal(ctx.downloadStarts.length, 0, 'revocation prevents delivery after a user restores the window');
      await verifySafeSurface();
      console.log('revoked queued continuation: restored visibly, zero native mounts or downloads');
      return;
    }

    if (mode === 'expired') {
      const worker = await ctx.target(workerURL);
      const expiredNow = Date.now() + 3610000;
      const advanceClock = now => { Date.now = () => now; return Date.now(); };
      assert.deepEqual(await Promise.all([studio.evaluate(advanceClock, expiredNow), worker.evaluate(advanceClock, expiredNow)]),
        [expiredNow, expiredNow]);
      const expired = await statusCli();
      assert.equal(expired.error?.code, 'timeout', JSON.stringify(expired));
      assert.deepEqual(await statusMcp(), expired);
      await verifyWaitingSurface();
      await restoreWindow();
      assert.deepEqual(await statusCli(), expired, 'restoring Studio cannot revive its expired job');
      assert.equal((await trace()).mounts, 0);
      assert.equal(ctx.downloadStarts.length, 0);
      await verifySafeSurface();
      console.log('expired queued continuation: viewer and worker passed waiting deadline, zero native mounts or downloads after restore');
      return;
    }

    await restoreWindow();
    if (mode === 'sibling') {
      waiting(await statusCli());
      assert.equal((await trace()).mounts, 0, 'restoring an owner with delayed visibility must not start export');
      assert.equal(ctx.downloadStarts.length, 0);
    }
    const download = await poll(() => ctx.downloads[0], 'queued job automatically downloaded after the manual window restore', 15000)
      .catch(async cause => {
        throw new Error(`continuation failed: ${JSON.stringify(await statusCli())}; trace=${JSON.stringify(await trace())}`, { cause });
      });
    const terminal = await statusCli();
    assert.deepEqual(await statusMcp(), terminal);
    assert.equal(terminal.status, 'done', JSON.stringify(terminal));
    assert.equal(terminal.jobId, jobId);
    assert.deepEqual(doneKeysOf(terminal), doneKeys);
    assert.equal(terminal.surface, 'person', 'the person brought Studio forward');
    assert.equal(terminal.id, id);
    assert.equal(terminal.delivery, 'viewer-requested');
    assert.match(download.suggestedFilename, /^offview-\d{4}-\d{2}-\d{2}-\d{4}-16x9\.(mp4|webm)$/i);
    assert.deepEqual(terminal.omittedScenes, []);
    assert.equal(terminal.omittedDurationMs, 0);
    assert.equal((await stat(download.file)).size, terminal.bytes);
    const colors = verifyVideo(download.file, terminal.frames);
    const { diag } = await studio.evaluate(() => window.__abxLastExport);
    assert.equal(diag?.restrict, 'dom-subtree');
    assert.equal(diag?.verified, true);
    const after = await trace();
    assert.equal(after.mounts, 1);
    assert.deepEqual(after.deadlines, deadlines, 're-arming must not register a new visibility deadline');
    const first = { type: 'resume', attempt: 1 };
    if (after.faults) {
      if (mode === 'sibling') assert.ok(after.visibilityDelay >= 2000, JSON.stringify(after));
      assert.ok(after.resumeBlip >= 900 && after.grantPaintDelay >= 1100 && after.paintDelay >= 2000, JSON.stringify(after));
      const retry = [first, { type: 'wait', attempt: 1 }, { type: 'resume', attempt: 2 }];
      assert.deepEqual(after.outgoing, retry);
      assert.deepEqual(after.incoming, retry);
    } else {
      assert.deepEqual(after.outgoing, [first]);
      assert.deepEqual(after.incoming, [first]);
    }
    assert.equal(ctx.downloadStarts.length, 1);
    await verifySafeSurface(true);
    console.log(`${mode} queued continuation: ${terminal.frames} verified native frames (${colors.orange} orange, ${colors.blue} blue), one mount and one download`);
  });
}

if (process.platform !== 'win32') {
  for (const mode of ['selected', 'sibling', 'resume-blip', 'covered', 'revoked', 'expired']) {
    if (!process.env.ABX_VIDEO_QUEUE_CASE || process.env.ABX_VIDEO_QUEUE_CASE === mode) await exercise(mode);
  }
}
