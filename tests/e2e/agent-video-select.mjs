// The select-and-restore fallback: only when the background renderer fails its checks does the
// worker select Studio, and only in the focused window the person is looking at. Studio is a background tab next to
// the person's tab; a test fault blanks the background renderer's read-back, so its privacy check fails. The worker
// then selects Studio once (no window focus), the video comes by native paint with surface "selected", and the
// person's tab is selected again. Second case: the same failing background render with the window minimized ends in
// waiting_for_visibility with no tab selection and no download.
// Usage: node tests/e2e/agent-video-select.mjs   (starts its own Xvfb + openbox, like the other agent video suites)
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ffprobe, installExportWindowHook, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { assertDone, assertStarted, cliJson, settle } from './agent-video-jobs-lib.mjs';
import { repeatedBackgroundSites } from './long-background-sites.mjs';

if (process.platform === 'win32') process.exit(0);
const run = promisify(execFile);
const pageUrl = f => `chrome-extension://${EXTENSION_ID}/${f}`;
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-video-select-'));
const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
const id = 'agent-video-select';
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'select-e2e' };
const wait = (page, fn, label, arg, ms) => poll(() => page.evaluate(fn, arg), label, ms);
let ctx;
try {
  const { ...dump } = repeatedBackgroundSites({ id, repeats: 1 });
  delete dump.timelineMs;
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  await mkdir(profile);
  await run(process.execPath, [path.join(root, 'agent', 'install.mjs'), '--profile-dir', profile], { env });
  installExportWindowHook(extension, studio => {
    if (!studio) return;
    studio.__mounts = (studio.__mounts || 0) + 1;
    navigator.mediaDevices.getDisplayMedia = () => {
      studio.__pickers = (studio.__pickers || 0) + 1;
      throw new Error('An agent video must not use display capture');
    };
    // One-shot fault for the background renderer: its read-back of each picture comes back blank, so the privacy
    // check fails and Studio offers the continuation. The native mount that follows is not affected.
    if (studio.__selectFault === 'blank-readback') {
      studio.__selectFault = null;
      const proto = CanvasRenderingContext2D.prototype;
      const original = proto.getImageData;
      proto.getImageData = function (...args) {
        const image = original.apply(this, args);
        image.data.fill(0);
        return image;
      };
    }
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
  await wait(settings, async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected',
    'native host connection', null, 30000);
  const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
  await studio.activate();
  await wait(studio, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'ready Studio', null, 60000);
  const owner = await studio.evaluate(async () => { const t = await chrome.tabs.getCurrent(); return { tab: t.id, win: t.windowId }; });
  // The person works in a tab of the same, focused window; Studio is a background tab there.
  const work = await ctx.page('data:text/html,<title>Work</title><h1>Work</h1>');
  await work.activate();
  await wait(studio, () => document.hidden, 'Studio is a hidden background tab');
  const workTab = await settings.evaluate(async win => (await chrome.tabs.query({ active: true, windowId: win }))[0].id, owner.win);
  const shown = await settings.evaluate(async win => (await chrome.windows.get(win)).focused, owner.win);
  assert.equal(shown, true, 'Studio\'s window is the focused window');
  await settings.evaluate(() => {
    const p = window.__selectProbe = { activated: [], focus: [], created: [], windowUpdates: 0 };
    chrome.tabs.onActivated.addListener(e => p.activated.push(e.tabId));
    chrome.windows.onFocusChanged.addListener(w => p.focus.push(w));
    chrome.tabs.onCreated.addListener(t => p.created.push(t.id));
  });
  const probe = () => settings.evaluate(() => window.__selectProbe);
  const surfaces = async () => settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'diag.export' })).entries
    .filter(e => e.type === 'export.agent_surface').map(e => e.surface));

  // 1. Studio a background tab of the focused window: background renderer fails, select-and-restore delivers.
  await studio.evaluate(() => { window.__selectFault = 'blank-readback'; window.__mounts = 0; });
  const starts = ctx.downloadStarts.length;
  const reply = await cliJson(env, ['video', id, '--timeout', '120'], 130000);
  assertStarted(reply, id, 'background');
  assert.deepEqual((await probe()).activated, [], 'nothing was selected while the background renderer ran');
  const status = await cliJson(env, ['video-status', id, reply.jobId, '--wait', '--timeout', '300'], 330000);
  assertDone(status, id, reply.jobId, 'selected');
  const item = await poll(() => ctx.downloads[0], 'video download', 60000);
  assert.equal(ctx.downloadStarts.length, starts + 1, 'exactly one download');
  assert.equal((await stat(item.file)).size, status.bytes);
  const probed = ffprobe(item.file);
  assert.equal(probed.nb_frames, status.frames, 'decoded frames equal the reported frames');
  assert.deepEqual(lumaScan(item.file).blacks, [], 'no black frames');
  const last = await studio.evaluate(() => window.__abxLastExport);
  assert.notEqual(last?.diag?.renderer, 'dom-serialised', 'the delivered video came by native paint: ' + JSON.stringify(last?.diag));
  assert.equal(last.diag.window, 'studio-tab', 'painted in the Studio tab: ' + JSON.stringify(last.diag));
  assert.ok(await studio.evaluate(() => window.__mounts) >= 2, 'a background mount, then a native mount');
  assert.equal(await studio.evaluate(() => window.__pickers || 0), 0, 'no display picker');
  await poll(async () => (await settings.evaluate(async win => (await chrome.tabs.query({ active: true, windowId: win }))[0].id, owner.win)) === workTab,
    'the person\'s tab is selected again');
  await wait(studio, () => document.hidden, 'Studio hidden again');
  const p1 = await probe();
  assert.deepEqual(p1.activated, [owner.tab, workTab], 'Studio selected once by the worker, then the person\'s tab once');
  assert.deepEqual(p1.focus, [], 'no window focus change');
  assert.deepEqual(p1.created, [], 'no tab was created');
  const logged = await poll(async () => { const s = await surfaces(); return s.includes('selected') && s; }, 'export.agent_surface selected', 15000);
  assert.deepEqual(logged, ['background', 'selected'], 'diagnostics log the background attempt, then the selected native path');
  console.log(`select-and-restore: background render failed its check, worker selected Studio once and restored the person's tab; ` +
    `job ${reply.jobId} done with surface selected; ${status.frames} frames reported, ${probed.nb_frames} decoded; native paint in ${last.diag.window}; no window focus change`);

  // 2. The same failing background render with the window minimized: waiting_for_visibility, no selection, no download.
  await settings.evaluate(win => chrome.windows.update(win, { state: 'minimized' }), owner.win);
  await poll(async () => (await settings.evaluate(async win => (await chrome.windows.get(win)).state, owner.win)) === 'minimized', 'minimized window');
  await delay(500);
  await settings.evaluate(() => { window.__selectProbe.activated.length = 0; window.__selectProbe.focus.length = 0; });
  await studio.evaluate(() => { window.__selectFault = 'blank-readback'; });
  const before = ctx.downloadStarts.length;
  const minimized = await cliJson(env, ['video', id, '--timeout', '120'], 130000);
  assertStarted(minimized, id, 'background');
  const waiting = await settle(() => cliJson(env, ['video-status', id, minimized.jobId]));
  assert.deepEqual(waiting, { id, jobId: minimized.jobId, status: 'waiting_for_visibility', message: 'Show the browser window containing Offview Studio; export will continue' });
  await delay(1500);
  const p2 = await probe();
  assert.deepEqual(p2.activated, [], 'no tab selection in a minimized window');
  assert.deepEqual(p2.created, [], 'no tab was created');
  assert.equal(await settings.evaluate(async win => (await chrome.windows.get(win)).state, owner.win), 'minimized', 'the window stays minimized');
  assert.equal(ctx.downloadStarts.length, before, 'no download for a failed background render');
  await studio.evaluate(() => document.querySelector('section.xbar[aria-label="Waiting video export"] button').click());
  const cancelled = await cliJson(env, ['video-status', id, minimized.jobId, '--wait', '--timeout', '30']);
  assert.equal(cancelled.error?.code, 'cancelled', JSON.stringify(cancelled));
  assert.equal(ctx.downloadStarts.length, before);
  console.log('minimized: the failing background render ended in waiting_for_visibility; no tab selection, window still minimized, no download; cancelled from Studio');
} finally {
  try { await ctx?.close(); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
