// Stay hidden with no Studio tab open: a real `offview video <id>` makes the worker open Studio
// as an UNSELECTED tab (active:false, no focus) and render the video there in the background. The job id comes back at
// once, video-status --wait reaches done with surface "background", the decoded frames equal the reported count, and
// the tab and window the person is looking at never change: Studio is never selected and no window is focused.
// Usage: node tests/e2e/agent-video-no-studio.mjs   (starts its own Xvfb + openbox, like the other agent video suites)
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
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
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-video-no-studio-'));
const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
const id = 'agent-video-no-studio';
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'no-studio-e2e' };
const wait = (page, fn, label, arg, ms) => poll(() => page.evaluate(fn, arg), label, ms);
const studioUrl = pageUrl(`viewer.html?session=${id}`);
let ctx;
try {
  const { timelineMs, ...dump } = repeatedBackgroundSites({ id, repeats: 1 });
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  await mkdir(profile);
  await run(process.execPath, [path.join(root, 'agent', 'install.mjs'), '--profile-dir', profile], { env });
  installExportWindowHook(extension, studio => {
    if (!studio) return;
    navigator.mediaDevices.getDisplayMedia = () => {
      studio.__pickers = (studio.__pickers || 0) + 1;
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
  await wait(settings, async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected',
    'native host connection', null, 30000);
  // The person is reading an ordinary page; no Studio tab exists for the recording.
  const work = await ctx.page('data:text/html,<title>Work</title><h1>Work</h1>');
  await work.activate();
  await wait(work, () => document.visibilityState === 'visible', 'the person\'s page is visible');
  const view = () => settings.evaluate(async () => {
    const windows = await chrome.windows.getAll({ populate: true });
    return { active: windows.map(w => ({ win: w.id, tab: w.tabs.find(t => t.active)?.id })).sort((a, b) => a.win - b.win),
      focused: windows.filter(w => w.focused).map(w => w.id),
      studios: windows.flatMap(w => w.tabs).filter(t => /\/viewer\.html/.test(t.url || t.pendingUrl || '')).length };
  });
  const before = await view();
  assert.equal(before.studios, 0, 'no Studio tab before the export');
  await settings.evaluate(() => {
    const p = window.__noStudio = { created: [], activated: [], focus: [], windows: [] };
    chrome.tabs.onCreated.addListener(t => p.created.push({ id: t.id, active: t.active, url: t.pendingUrl || t.url || '' }));
    chrome.tabs.onActivated.addListener(e => p.activated.push(e.tabId));
    chrome.windows.onFocusChanged.addListener(w => p.focus.push(w));
    chrome.windows.onCreated.addListener(w => p.windows.push(w.id));
  });
  const starts = ctx.downloadStarts.length;
  let atReply;
  const { reply, replyMs, status, totalMs } = await cliJob(env, id, { onStarted: async (r, ms) => {
    atReply = { downloads: ctx.downloadStarts.length - starts, ms, view: await view() };
    // The worker closes the Studio it opened when the job ends: Studio's last state is kept as it closes.
    await (await ctx.target(studioUrl)).evaluate(() => addEventListener('pagehide', () => localStorage.setItem('abxNoStudioLast',
      JSON.stringify({ hidden: document.hidden, last: window.__abxLastExport, pickers: window.__pickers || 0 }))));
    assert.equal(atReply.downloads, 0, 'the job id came before any download');
    assert.ok(ms < 30000, `job id after ${ms} ms`);
  } });
  assertDone(status, id, reply.jobId, 'background');
  const item = await poll(() => ctx.downloads[0], 'video download', 60000);
  assert.equal(ctx.downloadStarts.length, starts + 1, 'exactly one download');
  assert.match(item.suggestedFilename, /^offview-\d{4}-\d{2}-\d{2}-\d{4}-16x9\.(mp4|webm)$/i);
  assert.equal((await stat(item.file)).size, status.bytes);
  const probed = ffprobe(item.file);
  assert.equal(probed.nb_frames, status.frames, 'decoded frames equal the reported frames');
  const luma = lumaScan(item.file);
  assert.equal(luma.frames, status.frames);
  assert.deepEqual(luma.blacks, [], 'no black frames');

  const probe = await settings.evaluate(() => window.__noStudio);
  const created = probe.created.filter(t => t.url.startsWith(studioUrl));
  assert.equal(created.length, 1, 'the worker opened exactly one Studio tab: ' + JSON.stringify(probe.created));
  assert.equal(created[0].active, false, 'Studio was created unselected (active:false)');
  assert.deepEqual(probe.created.map(t => t.id), [created[0].id], 'no other tab was created');
  assert.deepEqual(probe.activated, [], 'no tab was ever selected, Studio included');
  assert.deepEqual(probe.focus, [], 'no window focus change');
  assert.deepEqual(probe.windows, [], 'no window was created');
  await poll(async () => (await view()).studios === 0, 'the Studio tab the worker opened closed after the job', 15000);
  assert.deepEqual(await settings.evaluate(() => window.__noStudio.activated), [], 'closing Studio selected no tab');
  assert.deepEqual(await settings.evaluate(() => window.__noStudio.focus), [], 'closing Studio changed no window focus');
  const after = await view();
  assert.deepEqual(after.active, before.active, 'the selected tab of every window is unchanged');
  assert.deepEqual(after.focused, before.focused, 'the focused window is unchanged');
  assert.deepEqual(atReply.view.active, before.active, 'unchanged at the moment the job id came back too');
  assert.equal(await work.evaluate(() => document.visibilityState), 'visible');

  const closed = JSON.parse(await settings.evaluate(() => localStorage.getItem('abxNoStudioLast')));
  assert.equal(closed.hidden, true, 'Studio stayed hidden');
  const last = closed.last;
  assert.equal(last?.diag?.renderer, 'dom-serialised', JSON.stringify(last?.diag));
  assert.equal(last.diag.verified, true);
  assert.equal(closed.pickers, 0, 'no display picker');
  const surfaces = await poll(async () => {
    const list = await settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'diag.export' })).entries
      .filter(e => e.type === 'export.agent_surface').map(e => e.surface));
    return list.length && list;
  }, 'export.agent_surface diagnostic', 15000);
  assert.deepEqual(surfaces, ['background'], 'export.agent_surface logs the background path');
  console.log(`no Studio tab: worker opened Studio with active:false and never selected it; job ${reply.jobId} in ${replyMs} ms (0 downloads then), ` +
    `done after ${(totalMs / 1000).toFixed(1)} s with surface background; ${status.frames} frames reported, ${probed.nb_frames} decoded, no black frames; ` +
    `selected tab and focused window unchanged; Studio closed after the job; timeline ${(timelineMs / 1000).toFixed(1)} s`);
} finally {
  try { await ctx?.close(); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
