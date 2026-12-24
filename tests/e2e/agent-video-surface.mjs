// Which surface an agent video uses, decided by the browser and not by the Studio page (found on Windows in Aside).
// Aside reports a Studio document as visible, and even gives it animation frames, while its tab is not on
// screen; a page-side test alone then picks native paint and the export fails. Each case is its own regression test:
//   inactive         Studio for the recording is open but not the selected tab of the focused window
//   minimized        Studio for the recording is the selected tab of a minimized window
//   other-recording  a Studio tab is open, selected and visible, on a DIFFERENT recording
//   native-marker    Studio is on screen, but the native render fails its source-marker check
//   native-paint     Studio is on screen, but the native render never paints (window-paint-timeout)
// The first two run with a test fault that makes the Studio page claim visibility and receive animation frames, as Aside
// does. Every case proves: the job id comes back, one file is produced with decoded frames equal to the reported count
// and 0 ms omitted, the background renderer drew it, the person's selected tabs and window focus never change, and no
// picker opens. The native cases also prove the failed native paint fell through to the background renderer.
//   node tests/e2e/agent-video-surface.mjs                 all cases
//   ABX_VIDEO_SURFACE_CASE=inactive node tests/e2e/...      one case
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ffprobe, installExportWindowHook, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { assertDone, cliJob } from './agent-video-jobs-lib.mjs';
import { repeatedBackgroundSites } from './long-background-sites.mjs';

if (process.platform === 'win32') process.exit(0);
const run = promisify(execFile);
const pageUrl = f => `chrome-extension://${EXTENSION_ID}/${f}`;
const wait = (page, fn, label, arg, ms) => poll(() => page.evaluate(fn, arg), label, ms);
const id = 'agent-video-surface';
const otherId = 'agent-video-surface-other';
const studioUrl = sid => pageUrl(`viewer.html?session=${sid}`);

// Loaded before Studio's own scripts: with the flag set, the page claims it is visible and animation frames keep
// coming whatever the browser says, which is what Aside does for a tab that is not on screen.
const fakeVisible = `if (localStorage.getItem('abxTestFakeVisible') === '1') {
  Object.defineProperty(Document.prototype, 'visibilityState', { get: () => 'visible', configurable: true });
  Object.defineProperty(Document.prototype, 'hidden', { get: () => false, configurable: true });
  window.requestAnimationFrame = cb => setTimeout(() => cb(performance.now()), 16);
  window.cancelAnimationFrame = handle => clearTimeout(handle);
  window.__fakeVisible = true;
}`;

async function scenario(name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), `ov-agent-video-surface-${name}-`));
  const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
  const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'surface-e2e' };
  let ctx;
  try {
    const { timelineMs, ...dump } = repeatedBackgroundSites({ id, repeats: 1 });
    const { timelineMs: _, ...other } = repeatedBackgroundSites({ id: otherId, repeats: 1 });
    await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
    const viewerHtml = path.join(extension, 'viewer.html');
    const first = '<script src="lib/afr-replay.js"></script>';
    const html = await readFile(viewerHtml, 'utf8');
    assert.ok(html.includes(first), 'viewer.html script entry');
    await writeFile(viewerHtml, html.replace(first, `<script src="test-fake-visible.js"></script>${first}`));
    await writeFile(path.join(extension, 'test-fake-visible.js'), fakeVisible);
    await mkdir(profile);
    await run(process.execPath, [path.join(root, 'agent', 'install.mjs'), '--profile-dir', profile], { env });
    installExportWindowHook(extension, studio => {
      if (!studio) return;
      studio.__mounts = (studio.__mounts || []);
      // One-shot faults for the first (native) mount only; the background mount that follows is not affected.
      const fault = studio.__nativeFault;
      studio.__nativeFault = null;
      studio.__mounts.push(fault || 'clean');
      if (fault === 'source-marker') { window.__abxExportTest = true; window.__abxExportFault = 'source-marker'; }
      if (fault === 'paint') {
        window.requestAnimationFrame = () => 0;
        window.requestVideoFrameCallback = undefined;
        HTMLVideoElement.prototype.requestVideoFrameCallback = function () { return 0; };
      }
      navigator.mediaDevices.getDisplayMedia = () => {
        studio.__pickers = (studio.__pickers || 0) + 1;
        throw new Error('An agent video must not use display capture');
      };
    });
    ctx = await nativeBrowser(profile, extension, dir);
    await poll(async () => (await ctx.targets()).some(t => t.url === workerURL), 'extension service worker');
    const settings = await ctx.page(pageUrl('settings.html#agent'));
    await wait(settings, () => !!document.querySelector('#agent-on'), 'agent consent toggle');
    await settings.evaluate(async ([dump, other]) => {
      const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
      await importDump(await openDB(), dump);
      await importDump(await openDB(), other);
      document.querySelector('label[for="agent-on"]').click();
    }, [dump, other]);
    await wait(settings, async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected',
      'native host connection', null, 30000);
    const fake = name === 'inactive' || name === 'minimized';
    await settings.evaluate(on => localStorage.setItem('abxTestFakeVisible', on ? '1' : '0'), fake);
    const readyStudio = async page => wait(page, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'ready Studio', null, 60000);
    let studio = null, otherStudio = null, studioWin = null;
    if (name === 'inactive') {
      studio = await ctx.page(studioUrl(id));
      await studio.activate();
      await readyStudio(studio);
      const work = await ctx.page('data:text/html,<title>Work</title><h1>Work</h1>');
      await work.activate();
    } else if (name === 'minimized') {
      studio = await ctx.page(studioUrl(id), { newWindow: true });
      await readyStudio(studio);
      studioWin = await studio.evaluate(async () => (await chrome.tabs.getCurrent()).windowId);
      const work = await ctx.page('data:text/html,<title>Work</title><h1>Work</h1>');
      await work.activate();
      await settings.evaluate(win => chrome.windows.update(win, { state: 'minimized' }), studioWin);
      await poll(async () => (await settings.evaluate(async win => (await chrome.windows.get(win)).state, studioWin)) === 'minimized', 'minimized Studio window');
    } else if (name === 'other-recording') {
      otherStudio = await ctx.page(studioUrl(otherId));
      await otherStudio.activate();
      await readyStudio(otherStudio);
      await otherStudio.evaluate(() => { window.__untouched = 'same document'; });
    } else {
      studio = await ctx.page(studioUrl(id));
      await studio.activate();
      await readyStudio(studio);
      await studio.evaluate(fault => { window.__nativeFault = fault; }, name === 'native-marker' ? 'source-marker' : 'paint');
    }
    if (studio && fake) assert.equal(await studio.evaluate(() => window.__fakeVisible === true && document.visibilityState), 'visible',
      'the test fault makes the Studio page claim it is visible');
    const view = () => settings.evaluate(async () => {
      const windows = await chrome.windows.getAll({ populate: true });
      return { active: windows.map(w => ({ win: w.id, tab: w.tabs.find(t => t.active)?.id, state: w.state })).sort((a, b) => a.win - b.win),
        focused: windows.filter(w => w.focused).map(w => w.id) };
    });
    const before = await view();
    await settings.evaluate(() => {
      const p = window.__surfaceProbe = { created: [], activated: [], focus: [], windows: [] };
      chrome.tabs.onCreated.addListener(t => p.created.push({ id: t.id, active: t.active, url: t.pendingUrl || t.url || '' }));
      chrome.tabs.onActivated.addListener(e => p.activated.push(e.tabId));
      chrome.windows.onFocusChanged.addListener(w => p.focus.push(w));
      chrome.windows.onCreated.addListener(w => p.windows.push(w.id));
    });
    const diagSince = Date.now();
    const starts = ctx.downloadStarts.length;
    const { reply, replyMs, status, totalMs } = await cliJob(env, id, { onStarted: async (r, ms) => {
      assert.equal(ctx.downloadStarts.length, starts, `${name}: the job id came before any download`);
      assert.ok(ms < 60000, `${name}: job id after ${ms} ms`);
      // The worker closes the Studio it opened when the job ends: its last state is kept as it closes.
      if (name === 'other-recording') await (await ctx.target(studioUrl(id))).evaluate(() => addEventListener('pagehide', () => localStorage.setItem('abxSurfaceLast',
        JSON.stringify({ last: window.__abxLastExport, pickers: window.__pickers || 0, mounts: window.__mounts || [] }))));
    } });
    assertDone(status, id, reply.jobId);
    assert.equal(status.omittedDurationMs, 0, `${name}: 0 ms omitted`);
    assert.deepEqual(status.omittedScenes, []);
    const item = await poll(() => ctx.downloads[0], `${name} video download`, 60000);
    assert.equal(ctx.downloadStarts.length, starts + 1, `${name}: exactly one download`);
    assert.equal((await stat(item.file)).size, status.bytes);
    const probed = ffprobe(item.file);
    assert.equal(probed.nb_frames, status.frames, `${name}: decoded frames equal the reported frames`);
    assert.deepEqual(lumaScan(item.file).blacks, [], `${name}: no black frames`);

    const probe = await settings.evaluate(() => window.__surfaceProbe);
    assert.deepEqual(probe.activated, [], `${name}: no tab was selected`);
    assert.deepEqual(probe.focus, [], `${name}: no window focus change`);
    assert.deepEqual(probe.windows, [], `${name}: no window was created`);
    const after = await view();
    assert.deepEqual(after.active, before.active, `${name}: the selected tab and state of every window are unchanged`);
    assert.deepEqual(after.focused, before.focused, `${name}: the focused window is unchanged`);
    if (name === 'other-recording') {
      const created = probe.created.filter(t => t.url.startsWith(studioUrl(id)));
      assert.deepEqual(created.map(t => t.active), [false], 'the worker opened its own Studio tab unselected');
      await poll(async () => !(await settings.evaluate(() => chrome.tabs.query({}))).some(t => (t.url || t.pendingUrl) === studioUrl(id)),
        'the Studio tab the worker opened closed after the job', 15000);
      assert.equal(await otherStudio.evaluate(() => window.__untouched), 'same document', 'the other Studio was not reloaded');
      assert.equal(await otherStudio.evaluate(() => window.__abxLastExport ?? null), null, 'the other Studio exported nothing');
      assert.equal(await otherStudio.evaluate(() => document.visibilityState), 'visible', 'the other Studio is still on screen');
    } else assert.deepEqual(probe.created, [], `${name}: no tab was created`);
    const { last, pickers, mounts } = name === 'other-recording' ? JSON.parse(await settings.evaluate(() => localStorage.getItem('abxSurfaceLast')))
      : await studio.evaluate(() => ({ last: window.__abxLastExport, pickers: window.__pickers || 0, mounts: window.__mounts || [] }));
    assert.equal(last?.diag?.renderer, 'dom-serialised', `${name}: the background renderer drew the file: ${JSON.stringify(last?.diag)}`);
    assert.equal(last.diag.verified, true);
    assert.equal(pickers, 0, `${name}: no display picker`);
    const entries = await poll(async () => {
      const list = (await settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'diag.export' })).entries))
        .filter(e => e.t >= diagSince - 1000 && e.src === 'viewer' && /^export\.(agent_surface|background_fallback)$/.test(e.type));
      return list.some(e => e.type === 'export.agent_surface') && list;
    }, `${name}: export.agent_surface diagnostic`, 15000);
    const surface = entries.find(e => e.type === 'export.agent_surface');
    const fallback = entries.filter(e => e.type === 'export.background_fallback').map(e => e.reason);
    if (name.startsWith('native-')) {
      assert.equal(surface.onScreen, true, `${name}: Studio was on screen: ${JSON.stringify(surface)}`);
      assert.deepEqual(mounts, [name === 'native-marker' ? 'source-marker' : 'paint', 'clean'], `${name}: one native mount, then the background mount`);
      const expected = name === 'native-marker' ? 'source-marker' : 'window-paint-timeout';
      assert.deepEqual(fallback, [expected], `${name}: the native failure fell through to the background renderer: ${JSON.stringify(entries)}`);
    } else {
      assert.equal(surface.onScreen, false, `${name}: the worker said Studio is not on screen: ${JSON.stringify(surface)}`);
      assert.equal(surface.via, 'hidden');
      assert.deepEqual(mounts, ['clean'], `${name}: only the background mount, no native attempt`);
      assert.deepEqual(fallback, []);
    }
    if (status.surface !== undefined) assert.equal(status.surface, 'background', `${name}: surface`);
    if (name === 'minimized') assert.equal(await settings.evaluate(async win => (await chrome.windows.get(win)).state, studioWin), 'minimized');
    console.log(`${name}: job ${reply.jobId} in ${replyMs} ms, done after ${(totalMs / 1000).toFixed(1)} s; ${status.frames} frames reported, ` +
      `${probed.nb_frames} decoded, ${status.omittedDurationMs}/${status.timelineDurationMs} ms omitted; renderer ${last.diag.renderer}` +
      `${status.surface ? `, surface ${status.surface}` : ''}; mounts ${JSON.stringify(mounts)}; fallback ${JSON.stringify(fallback)}; ` +
      `no tab selected, focus unchanged${name === 'other-recording' ? ', the other recording\'s Studio untouched' : ''}`);
  } finally {
    try { await ctx?.close(); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

const only = process.env.ABX_VIDEO_SURFACE_CASE;
for (const name of ['inactive', 'minimized', 'other-recording', 'native-marker', 'native-paint']) {
  if (!only || only === name) await scenario(name);
}
