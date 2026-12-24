// A Studio tab the worker opened for an agent video export closes when the job ends, in every outcome, and
// the closing changes no selected tab and no window focus. A Studio tab the person opened, or one they selected while
// the job ran, stays open. A worker restart during the job does not leave the tab behind.
// Usage: node tests/e2e/agent-video-tab.mjs   (starts its own Xvfb + openbox, like the other agent video suites)
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { installExportWindowHook, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { assertDone, assertStarted, cliJob, cliJson } from './agent-video-jobs-lib.mjs';
import { repeatedBackgroundSites } from './long-background-sites.mjs';

if (process.platform === 'win32') process.exit(0);
const run = promisify(execFile);
const pageUrl = f => `chrome-extension://${EXTENSION_ID}/${f}`;
const studioUrl = id => pageUrl(`viewer.html?session=${id}`);
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-video-tab-'));
const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'video-tab-e2e' };
const wait = (page, fn, label, arg, ms) => poll(() => page.evaluate(fn, arg), label, ms);
const ids = { done: 'tab-done', failed: 'tab-failed', cancelled: 'tab-cancelled', person: 'tab-person', taken: 'tab-taken', restart: 'tab-restart' };
let ctx;
try {
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  await mkdir(profile);
  await run(process.execPath, [path.join(root, 'agent', 'install.mjs'), '--profile-dir', profile], { env });
  // Faults by recording, in the background renderer's frame: a blank read-back fails the privacy check (as in
  // agent-video-unattended), and a stalled decode holds the job mid-render until the test lets it go.
  installExportWindowHook(extension, studio => {
    if (!studio) return;
    const session = new URLSearchParams(studio.location.search).get('session');
    if (session === 'tab-failed') {
      const proto = CanvasRenderingContext2D.prototype, original = proto.getImageData;
      proto.getImageData = function (...args) {
        const image = original.apply(this, args);
        image.data.fill(0);
        return image;
      };
    }
    if (['tab-cancelled', 'tab-taken', 'tab-restart'].includes(session) && new URLSearchParams(location.search).get('surface') === 'background') {
      const original = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (message, ...rest) {
        if (!Array.isArray(message?.parts)) return original.call(this, message, ...rest);
        studio.__stalled = true;
        studio.__releaseProtectedPaint = () => {
          MessagePort.prototype.postMessage = original;
          try { original.call(this, message, ...rest); } catch (e) { /* the decoder is gone */ }
        };
      };
    }
  });
  ctx = await nativeBrowser(profile, extension, dir);
  await poll(async () => (await ctx.targets()).some(t => t.url === workerURL), 'extension service worker');
  const settings = await ctx.page(pageUrl('settings.html#agent'));
  await wait(settings, () => !!document.querySelector('#agent-on'), 'agent consent toggle');
  await settings.evaluate(async dumps => {
    const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
    for (const dump of dumps) await importDump(await openDB(), dump);
    document.querySelector('label[for="agent-on"]').click();
  }, Object.values(ids).map(id => {
    const { timelineMs, ...dump } = repeatedBackgroundSites({ id, repeats: 1 });
    return dump;
  }));
  await wait(settings, async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected',
    'native host connection', null, 30000);
  const work = await ctx.page('data:text/html,<title>Work</title><h1>Work</h1>');
  await work.activate();
  await wait(work, () => document.visibilityState === 'visible', 'the person\'s page is visible');
  const view = () => settings.evaluate(async () => {
    const windows = await chrome.windows.getAll({ populate: true });
    return { active: windows.map(w => ({ win: w.id, tab: w.tabs.find(t => t.active)?.id })).sort((a, b) => a.win - b.win),
      focused: windows.filter(w => w.focused).map(w => w.id), tabs: windows.map(w => ({ win: w.id, count: w.tabs.length })).sort((a, b) => a.win - b.win),
      studios: windows.flatMap(w => w.tabs).filter(t => /\/viewer\.html/.test(t.url || t.pendingUrl || '')).map(t => t.id) };
  });
  const probe = () => settings.evaluate(() => {
    const p = window.__tabProbe = { created: [], activated: [], focus: [], removed: [] };
    chrome.tabs.onCreated.addListener(t => p.created.push({ id: t.id, active: t.active, url: t.pendingUrl || t.url || '' }));
    chrome.tabs.onActivated.addListener(e => p.activated.push(e.tabId));
    chrome.windows.onFocusChanged.addListener(w => p.focus.push(w));
    chrome.tabs.onRemoved.addListener(id => p.removed.push(id));
  });
  const trace = () => settings.evaluate(() => window.__tabProbe);
  const opened = async id => {
    const t = await poll(async () => (await trace()).created.find(t => t.url.startsWith(studioUrl(id))), `the Studio tab opened for ${id}`, 30000);
    assert.equal(t.active, false, 'Studio was opened unselected');
    return t.id;
  };
  const closed = (tabId, label) => poll(async () => (await trace()).removed.includes(tabId), label, 15000);
  const exists = tabId => settings.evaluate(id => chrome.tabs.get(id).then(() => true, () => false), tabId);
  const stored = () => settings.evaluate(async () => (await chrome.storage.session.get('abxExportTabs')).abxExportTabs || {});
  const unchanged = async (before, name) => {
    const after = await view();
    assert.deepEqual(after.active, before.active, `${name}: the selected tab of every window is unchanged`);
    assert.deepEqual(after.focused, before.focused, `${name}: the focused window is unchanged`);
    assert.deepEqual(after.tabs, before.tabs, `${name}: every window has as many tabs as before the job`);
    const p = await trace();
    assert.deepEqual(p.activated, [], `${name}: no chrome.tabs.onActivated during the case`);
    assert.deepEqual(p.focus, [], `${name}: no chrome.windows.onFocusChanged during the case`);
    return after;
  };
  const studioPage = async id => ctx.target(studioUrl(id));

  // (a) No Studio tab, the export succeeds: the tab the worker opened is gone and nothing else changed.
  {
    const before = await view();
    assert.deepEqual(before.studios, [], 'no Studio tab before the export');
    await probe();
    const { reply, status } = await cliJob(env, ids.done);
    assertDone(status, ids.done, reply.jobId, 'background');
    const tabId = await opened(ids.done);
    await closed(tabId, 'the opened Studio tab closed after the job');
    const after = await unchanged(before, 'done');
    assert.deepEqual(after.studios, []);
    assert.deepEqual(await stored(), {}, 'no entry left in chrome.storage.session');
    assert.equal(ctx.downloadStarts.length, 1, 'the video was delivered');
    console.log(`(a) done: job ${reply.jobId.slice(0, 8)}… ${status.frames} frames; opened tab ${tabId} closed; tabs per window ${JSON.stringify(after.tabs)} as before; 0 activations, 0 focus changes`);
  }

  // (b) No Studio tab, the export fails: the tab is closed too.
  {
    const before = await view();
    await probe();
    const started = await cliJson(env, ['video', ids.failed, '--timeout', '120'], 130000);
    const final = started.jobId
      ? await cliJson(env, ['video-status', ids.failed, started.jobId, '--wait', '--timeout', '300'], 330000)
      : started;
    assert.ok(final.error, 'the export failed: ' + JSON.stringify(final));
    const tabId = await opened(ids.failed);
    await closed(tabId, 'the opened Studio tab closed after the failed job');
    const p = await trace();
    const after = await view();
    assert.deepEqual(after.studios, []);
    assert.deepEqual(after.active, before.active, 'failed: the selected tab of every window is unchanged');
    assert.deepEqual(after.tabs, before.tabs, 'failed: as many tabs as before');
    assert.deepEqual(await stored(), {});
    const previous = before.active.find(w => w.win === after.active[0].win).tab;
    if (p.activated.length) assert.deepEqual(p.activated, [tabId, previous], 'only the worker\'s continuation selected Studio and gave the tab back; the close selected nothing');
    console.log(`(b) failed: ${final.error.code} (${final.error.message}); opened tab ${tabId} closed; activations ${JSON.stringify(p.activated)}, focus changes ${JSON.stringify(p.focus)}`);
  }

  // (c) No Studio tab, the export is cancelled mid-job (Cancel in the Studio the worker opened): the tab is closed.
  {
    const before = await view();
    await probe();
    const started = await cliJson(env, ['video', ids.cancelled, '--timeout', '120'], 130000);
    assertStarted(started, ids.cancelled);
    const tabId = await opened(ids.cancelled);
    const studio = await studioPage(ids.cancelled);
    await wait(studio, () => window.__stalled === true, 'the job held mid-render', null, 30000);
    assert.equal((await cliJson(env, ['video-status', ids.cancelled, started.jobId])).status, 'rendering');
    await studio.evaluate(() => document.querySelector('.xbar [data-cancel]').click());
    const final = await cliJson(env, ['video-status', ids.cancelled, started.jobId, '--wait', '--timeout', '30']);
    assert.equal(final.error?.code, 'cancelled', JSON.stringify(final));
    await closed(tabId, 'the opened Studio tab closed after the cancelled job');
    const after = await unchanged(before, 'cancelled');
    assert.deepEqual(after.studios, []);
    assert.deepEqual(await stored(), {});
    console.log(`(c) cancelled mid-job: opened tab ${tabId} closed; tabs per window as before; 0 activations, 0 focus changes`);
  }

  // (d) A Studio tab the person opened before the job, not selected: it is used and stays open.
  {
    const own = await ctx.page(studioUrl(ids.person));
    await wait(own, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'the person\'s Studio is ready', null, 30000);
    await work.activate();
    await wait(own, () => document.hidden, 'the person\'s Studio is not selected');
    const before = await view();
    assert.equal(before.studios.length, 1);
    await probe();
    const { reply, status } = await cliJob(env, ids.person);
    assertDone(status, ids.person, reply.jobId, 'background');
    await new Promise(r => setTimeout(r, 2000));
    assert.ok(await exists(before.studios[0]), 'the person\'s Studio tab is still open');
    const after = await unchanged(before, 'person');
    assert.deepEqual(after.studios, before.studios);
    assert.deepEqual((await trace()).created, [], 'no tab was opened');
    console.log(`(d) person's Studio tab ${before.studios[0]}: used for job ${reply.jobId.slice(0, 8)}…, still open 2 s after the job`);
  }

  // (e) The worker opened the tab; the person selects it during the job: it stays open after the job.
  {
    await probe();
    const started = await cliJson(env, ['video', ids.taken, '--timeout', '120'], 130000);
    assertStarted(started, ids.taken);
    const tabId = await opened(ids.taken);
    const studio = await studioPage(ids.taken);
    await wait(studio, () => window.__stalled === true, 'the job held mid-render', null, 30000);
    await studio.activate();
    await poll(async () => (await trace()).activated.includes(tabId), 'the person selected the opened Studio tab');
    await studio.evaluate(() => window.__releaseProtectedPaint());
    const final = await cliJson(env, ['video-status', ids.taken, started.jobId, '--wait', '--timeout', '300'], 330000);
    assert.ok(final.status === 'done' || final.error, JSON.stringify(final));
    await new Promise(r => setTimeout(r, 2000));
    assert.ok(await exists(tabId), 'the tab the person took over is still open');
    assert.ok(!(tabId in await stored()), 'it is no longer recorded as opened by the export');
    console.log(`(e) taken over: job ended (${final.status || final.error.code}), tab ${tabId} still open 2 s later`);
    await work.activate();
    await settings.evaluate(id => chrome.tabs.remove(id), tabId);
  }

  // (f) The worker is stopped during a job that opened the tab. The job lives in the worker's memory and Studio
  // stops on the lost port, so the job cannot survive; the tab is closed when the worker starts again.
  {
    const before = await view();
    await probe();
    const started = await cliJson(env, ['video', ids.restart, '--timeout', '120'], 130000);
    assertStarted(started, ids.restart);
    const tabId = await opened(ids.restart);
    const studio = await studioPage(ids.restart);
    await wait(studio, () => window.__stalled === true, 'the job held mid-render', null, 30000);
    assert.deepEqual(Object.keys(await stored()), [String(tabId)], 'the opened tab is recorded in chrome.storage.session');
    const worker = await ctx.target(workerURL);
    await worker.evaluate(() => { globalThis.__firstWorker = true; });
    worker.cdp.close();
    await settings.cdp.send('ServiceWorker.enable');
    // the bridge state in chrome.storage.session outlives the worker: "connected" from before the stop is not the new host
    const stoppedAt = await settings.evaluate(() => Date.now());
    await settings.cdp.send('ServiceWorker.stopAllWorkers');
    await poll(async () => !(await ctx.targets()).some(t => t.id === worker.id), 'first worker stopped', 15000);
    await poll(() => settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' }))?.enabled === true), 'restarted service worker', 15000);
    const next = await ctx.target(workerURL);
    assert.equal(await next.evaluate(() => globalThis.__firstWorker === true), false, 'a new worker instance started');
    await closed(tabId, 'the opened Studio tab closed when the worker came back');
    await wait(settings, async (after) => {
      const b = (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge;
      return b?.state === 'connected' && b.at > after;
    }, 'native host reconnected', stoppedAt, 30000);
    const status = await cliJson(env, ['video-status', ids.restart, started.jobId]);
    assert.equal(status.error?.code, 'not_found', 'the job did not survive the worker restart: ' + JSON.stringify(status));
    const after = await unchanged(before, 'restart');
    assert.deepEqual(after.studios, before.studios, 'only the person\'s Studio from (d) is open');
    assert.deepEqual(await stored(), {});
    console.log(`(f) worker restart mid-job: job gone (${status.error.code}); opened tab ${tabId} closed by the new worker; tabs as before; 0 activations, 0 focus changes`);
  }
} finally {
  try { await ctx?.close(); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
