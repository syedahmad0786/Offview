import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { extensionURL, openBrowser, workerURL } from '../../agent/browser.mjs';
import { begin, extensionPage } from '../../agent/keeper.mjs';
import { relay } from '../../agent/relay.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { Offview } from '../../agent/client.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { activeTasks, lockProfile, profileFolder, taskRoot } from '../../agent/tasks.mjs';
import { savedRecording } from './library-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { openDoor, useDoor } from './inside-door.mjs';
import { fixtureLog, writeLog, thread, key, prompt } from '../coding-fixture.mjs';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) {
  delete process.env[key];
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-'));
if (process.platform === 'win32') restrictToUser(dir, { folder: true });
process.env.OFFVIEW_AGENT_DIR = dir;
process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'chat');
const root = taskRoot(dir);
fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
const door = useDoor(dir);
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (req.url === '/ask') return res.end(`<button style="width:120px;height:80px" onclick="this.textContent = confirm('Delete 14 orders?') ? 'deleted' : 'kept'">Delete</button>`);
  res.end(`<button style="width:120px;height:80px" onclick="this.textContent='confirmed'">Test</button>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;

async function authorize(b) {
  const settings = await extensionPage(b, 'settings.html');
  const consent = await settings.evaluate(`chrome.runtime.sendMessage({cmd:'agent.consent',set:{enabled:true}})`);
  assert.equal(consent.enabled, true);
  return settings;
}

// Offview's own side of a browser, which the private address does not show.
async function inside(address) {
  const driver = await chromium.connectOverCDP(address);
  const ctx = driver.contexts()[0];
  return { ctx, worker: ctx.serviceWorkers().find(w => w.url() === workerURL), close: () => driver.close() };
}
const insideTask = async id => inside(await door(activeTasks(root).find(t => t.task.id === id).task.pid));

async function workerStopper(page) {
  const cdp = await page.context().newCDPSession(page);
  let versionId;
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
    for (const v of versions) if (v.scriptURL === workerURL) versionId = v.versionId;
  });
  await cdp.send('ServiceWorker.enable');
  await poll(() => versionId, 'worker version');
  return () => cdp.send('ServiceWorker.stopWorker', { versionId });
}

async function recording(browser, personal, cleanup, chat = false) {
  const folder = profileFolder(root);
  const b = await openBrowser({ root, folder, browser, bridge: personal });
  cleanup.push(b.close);
  if (personal) execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', path.join(folder, 'data')]);
  const control = !personal && await connectWorker(b, dir);
  const settings = await authorize(b);
  if (chat) {
    await settings.evaluate(`chrome.runtime.sendMessage({cmd:'agent.consent',set:{claudeChat:true}})`);
    const consent = await settings.evaluate(`chrome.runtime.sendMessage({cmd:'agent.consent'})`);
    assert.equal(consent.claudeChat, true);
  }
  const client = personal ? new Offview({ dir, agent: 'personal', sessionKey: 'personal-task' }) :
    control.client(key, chat ? { client: 'cli', env: { CLAUDE_CODE_SESSION_ID: thread } } : {});
  await poll(async () => (await client.status()).agentControl.enabled, 'bridge');
  const backup = await settings.evaluate(`chrome.runtime.sendMessage({cmd:'backup.status'})`);
  assert.equal(backup.connected, personal, 'only a person’s browser reaches the backup folder');
  assert.equal(backup.dir, personal ? path.join(dir, 'recording-backups') : null);
  const start = await client.start({ name: 'Parallel', scope: 'all', screen: 'off' });
  const { sessionId } = start;
  if (chat) await writeLog(process.env, 'claude', fixtureLog('claude', start));
  const { targetId } = await b.pipe.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  for (const t of (await b.pipe.send('Target.getTargets')).targetInfos) {
    if (t.type === 'page' && t.targetId !== targetId) await b.pipe.send('Target.closeTarget', { targetId: t.targetId });
  }
  const gaps = [];
  const server = await relay(b.pipe, { gap: personal ? undefined : reason => gaps.push(reason) });
  cleanup.push(server.close);
  async function connect() {
    const driver = await chromium.connectOverCDP(server.address);
    cleanup.push(() => driver.close());
    return driver.contexts()[0];
  }
  const ctx = await connect();
  const page = ctx.pages()[0];
  const stop = async () => {
    await client.stop({ id: sessionId, export: { video: false, sop: false } });
    const library = await extensionPage(b, 'library.html');
    return library.evaluate(`import('./db.js').then(async db => db.loadSession(await db.openDB(), ${JSON.stringify(sessionId)}))`);
  };
  return { ctx, connect, page, stop, client, sessionId, server, control, targetId, b, gaps };
}

async function parallel(browser) {
  const cleanup = [];
  try {
    const person = process.platform === 'linux' && await recording(browser, true, cleanup);
    const one = await recording(browser, false, cleanup, true);
    const two = await recording(browser, false, cleanup);
    const other = await one.connect();
    const pages = [one.page, ...await Promise.all(Array.from({ length: 11 }, (_, i) => (i % 2 ? one.ctx : other).newPage()))];
    const click = async page => { await page.goto(site); await page.mouse.click(30, 30); };
    if (person) await person.page.goto(site);
    await Promise.all([...pages, two.page].map(click));
    if (person) await person.page.click('button');
    const targets = await Promise.all(pages.map(async page => {
      const cdp = await page.context().newCDPSession(page);
      return (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
    }));
    const matches = await Promise.all(targets.map(id => one.server.identity(id)));
    assert.ok(matches.every(m => m?.sessionId === one.sessionId));
    assert.equal(new Set(matches.map(m => m.tabId)).size, 12);
    assert.equal(new Set(matches.map(m => m.pageId)).size, 12);
    assert.deepEqual(one.gaps, []);
    await click(one.page);
    const changed = await one.server.identity(targets[0]);
    assert.equal(changed.tabId, matches[0].tabId);
    assert.notEqual(changed.pageId, matches[0].pageId);
    assert.notEqual(changed.loaderId, matches[0].loaderId);
    assert.notEqual(changed.documentId, matches[0].documentId);
    const own = await inside(await openDoor(one.b.pipe));
    cleanup.push(own.close);
    await (await workerStopper(own.ctx.pages()[0]))();
    await poll(async () => (await one.client.status()).sessionId === one.sessionId, 'worker reconnect');
    assert.equal((await two.client.status()).sessionId, two.sessionId);
    if (person) assert.equal((await person.client.status()).sessionId, person.sessionId);
    await one.page.mouse.click(30, 30);
    await one.client.say('Test message');
    const data = await one.stop();
    const clicks = data.steps.filter(s => s.kind === 'click');
    assert.equal(clicks.length, 14);
    for (const m of [...matches, changed]) {
      assert.ok(clicks.some(s => s.tabId === m.tabId && s.pageId === m.pageId));
      assert.equal(data.tabs.find(t => t.tabId === m.tabId).captureReady[m.pageId], m.readyAt);
    }
    assert.ok(!data.steps.some(s => s.reason === 'early_action'));
    assert.ok(data.steps.some(s => s.kind === 'chat' && s.src === 'claude' && s.text === prompt));
    const exported = await one.client.call('recording.export', { id: one.sessionId });
    assert.equal(exported.id, one.sessionId);
    assert.equal(exported.redacted, true);
    assert.equal((await two.stop()).steps.filter(s => s.kind === 'click').length, 1);
    if (person) assert.equal((await person.stop()).steps.filter(s => s.kind === 'click').length, 1);
    console.log('Parallel bridges, worker restart and 12 simultaneous same-URL clicks:', one.b.browser.version);
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

// The first click on a newly loaded page opens a dialog, and the agent answers it a moment later. Chrome answers that
// click only when the dialog is closed, so the command that closes it must not wait for the click.
async function firstClickDialog(browser) {
  const cleanup = [];
  try {
    const task = await recording(browser, false, cleanup);
    const { page } = task;
    await page.goto(site + '/ask');
    let asked = null;
    page.once('dialog', dialog => {
      asked = dialog.message();
      setTimeout(() => dialog.accept().catch(() => {}), 500);
    });
    const started = Date.now();
    await page.mouse.click(30, 30);
    await poll(async () => await page.textContent('button') === 'deleted', 'the dialog to be answered');
    assert.equal(asked, 'Delete 14 orders?');
    assert.ok(Date.now() - started < 5000, 'the click did not wait for anything but the dialog');
    // the tab goes on: a second dialog, and a click after it
    page.once('dialog', dialog => dialog.dismiss().catch(() => {}));
    await page.mouse.click(30, 30);
    await poll(async () => await page.textContent('button') === 'kept', 'the second dialog to be answered');
    assert.deepEqual(task.gaps, []);
    const data = await task.stop();
    assert.equal(data.steps.filter(s => s.kind === 'click').length, 2, 'both clicks are in the recording');
    assert.ok(!data.steps.some(s => s.kind === 'gap'), JSON.stringify(data.steps.filter(s => s.kind === 'gap')));
    console.log('A dialog opened by the first click on a page was answered, and the tab went on:', task.b.browser.version);
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

async function inputGate(browser) {
  const cleanup = [];
  try {
    const task = await recording(browser, false, cleanup);
    const { page, ctx, control, b, targetId, server } = task;
    const request = b.pipe.request.bind(b.pipe);
    const events = [];
    b.pipe.request = async (method, params, ...args) => {
      if (method === 'Input.dispatchMouseEvent') events.push([params.x, params.type]);
      const response = await request(method, params, ...args);
      if (params?.expression?.includes('__offviewPage') && response.result?.result?.value?.skip) events.push('excluded');
      return response;
    };
    await control.evaluate(`chrome.storage.local.set({abxSettings:{exclusions:['127.0.0.1/excluded']}})`);
    for (const url of [site + '/excluded', 'data:text/html,<button style="width:80px;height:80px" onclick="this.textContent=\'confirmed\'">Unsupported</button>']) {
      await page.goto(url);
      events.length = 0;
      await page.mouse.click(30, 30);
      assert.deepEqual(events[0], url.startsWith('data:') ? [30, 'mouseMoved'] : 'excluded');
      assert.equal(await page.textContent('button'), 'confirmed');
      assert.equal(await server.identity(targetId), null);
    }
    assert.deepEqual(task.gaps, []);
    const other = await ctx.newPage();
    await other.goto(site);
    await other.mouse.click(30, 30);
    await control.evaluate(`(() => {
      const store = chrome.storage.session, set = store.set.bind(store);
      store.set = async value => {
        if (globalThis.hold && Object.keys(value).some(key => key.startsWith('abxCap:'))) {
          const ms = globalThis.hold;
          globalThis.hold = 0;
          await new Promise(resolve => {
            if (ms < 0) globalThis.resumeCapture = () => { delete globalThis.resumeCapture; resolve(); };
            else setTimeout(resolve, ms);
          });
        }
        return set(value);
      };
    })()`);
    const cdp = await ctx.newCDPSession(page);
    const mouse = type => cdp.send('Input.dispatchMouseEvent', { type, x: 30, y: 30, button: 'left', clickCount: 1 });
    const slow = async ms => {
      await control.evaluate(`globalThis.hold = ${ms}`);
      await page.goto(site);
      assert.equal(await server.identity(targetId), null);
      if (ms < 0) await poll(() => control.evaluate('!!globalThis.resumeCapture'), 'capture held');
    };
    await slow(-1);
    events.length = 0;
    const ordered = Promise.all([mouse('mousePressed'), mouse('mouseReleased'),
      cdp.send('Runtime.evaluate', { expression: 'document.querySelector("button").textContent' })]);
    const independent = other.mouse.click(31, 30);
    await poll(() => events.length, 'other tab forwarded first');
    assert.equal(events[0][0], 31);
    await control.evaluate('globalThis.resumeCapture()');
    await independent;
    assert.equal((await ordered)[2].result.value, 'confirmed');
    assert.deepEqual(events.filter(([x]) => x === 30).map(([, type]) => type), ['mousePressed', 'mouseReleased']);
    assert.deepEqual(task.gaps, []);
    await slow(-1);
    const timeout = Date.now();
    await page.mouse.click(30, 30);
    const elapsed = Date.now() - timeout;
    assert.equal(await page.textContent('button'), 'confirmed');
    assert.deepEqual(task.gaps, ['capture_timeout']);
    await control.evaluate('globalThis.resumeCapture()');
    await poll(() => server.identity(targetId), 'late capture ready');
    await slow(700);
    await page.evaluate(() => document.querySelector('button').click());
    await poll(() => server.identity(targetId), 'scripted page ready');
    await slow(700);
    const stale = assert.rejects(mouse('mousePressed'), /Page changed/);
    await delay(100);
    const { sessionId } = await b.pipe.send('Target.attachToTarget', { targetId, flatten: true });
    await b.pipe.send('Page.navigate', { url: site + '/next' }, sessionId);
    await stale;
    await page.waitForURL(site + '/next');
    assert.equal(await page.textContent('button'), 'Test');
    await poll(() => server.identity(targetId), 'replacement ready');
    const data = await task.stop();
    assert.equal(data.steps.filter(s => s.reason === 'early_action').length, 2);
    console.log('Ordered first input, other tab, timeout, script gap and stale-page rejection:', b.browser.version, elapsed);
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

async function stalledStop(browser) {
  const folder = profileFolder(root, 'stalled');
  const first = await openBrowser({ root, folder, browser });
  try {
    await connectWorker(first, dir);
    await authorize(first);
  } finally { await first.close(); }
  const cli = async (args, token) => JSON.parse((await promisify(execFile)(process.execPath,
    ['agent/offview.mjs', ...args, '--agent-browser'], { timeout: 40000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } })).stdout);
  const start = await cli(['start', 'Stalled Stop', '--profile', 'stalled']);
  const driver = await chromium.connectOverCDP(start.address);
  try {
    const ctx = driver.contexts()[0];
    const page = ctx.pages()[0];
    await page.goto(site);
    await page.mouse.click(30, 30);
    const { ctx: own, worker, close } = await insideTask(start.id);
    const library = await own.newPage();
    await library.goto(extensionURL + 'library.html');
    await poll(() => library.evaluate(async id => {
      const db = await import('./db.js');
      const saved = await db.loadSession(await db.openDB(), id);
      return saved.steps.some(s => s.kind === 'click') && JSON.stringify(saved.chunks).includes('confirmed');
    }, start.id), 'committed click before unresponsive Stop');
    await worker.evaluate(() => {
      const store = chrome.storage.session;
      const set = store.set.bind(store);
      store.set = async obj => {
        await set(obj);
        if (Object.keys(obj).some(k => k.startsWith('offviewDrain:'))) await new Promise(() => {});
      };
    });
    const began = Date.now();
    const stopped = await cli(['stop', start.id, '--keep-open'], start.token);
    await close().catch(() => {});
    const elapsed = Date.now() - began;
    assert.ok(elapsed < 35000, 'Stop answers before the shell deadline');
    assert.equal(stopped.state, 'interrupted');
    assert.equal(stopped.gap.reason, 'stop_timeout');
    assert.equal(stopped.gap.stage, 'worker-stop');
    assert.equal(stopped.keptOpen, false);
    const events = fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.some(e => e.event === 'stop-timeout' && e.stage === stopped.gap.stage));
    const result = await cli(['status'], start.token);
    assert.ok(result.recovered.some(r => r.id === start.id && r.gap.reason === 'stop_timeout'));
    // the recovered recording was handed to the library
    assert.equal(result.recovered.find(r => r.id === start.id).saved, true);
    const saved = await savedRecording(dir, start.id);
    assert.ok(saved.steps.some(s => s.kind === 'click'));
    assert.ok(JSON.stringify(saved.chunks).includes('confirmed'));
    assert.equal(saved.session.interrupted.stage, 'worker-stop');
    console.log('Stalled Stop reported the stage and recovered the original:', first.browser.version, elapsed);
  } finally { await driver.close(); }
}

async function leaveDuringStop(browser) {
  const folder = profileFolder(root, 'leaving');
  const first = await openBrowser({ root, folder, browser });
  try {
    await connectWorker(first, dir);
    await authorize(first);
  } finally { await first.close(); }
  const cli = async (args, token) => JSON.parse((await promisify(execFile)(process.execPath,
    ['agent/offview.mjs', ...args, '--agent-browser'], { timeout: 60000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } })).stdout);
  const start = await cli(['start', 'Departing tabs', '--profile', 'leaving']);
  const driver = await chromium.connectOverCDP(start.address);
  const ctx = driver.contexts()[0];
  const { ctx: own, worker, close } = await insideTask(start.id);
  try {
    const stable = ctx.pages()[0];
    const [navigating, closing, crashing] = await Promise.all([ctx.newPage(), ctx.newPage(), ctx.newPage()]);
    const pages = [stable, navigating, closing, crashing];
    await Promise.all(pages.map((page, index) => page.goto(site + '/tab-' + index)));
    await Promise.all(pages.map(page => page.mouse.click(30, 30)));
    const ids = await worker.evaluate(async () => Object.fromEntries((await chrome.tabs.query({}))
      .filter(t => t.url.includes('/tab-')).map(t => [new URL(t.url).pathname, t.id])));
    const library = await own.newPage();
    await library.goto(extensionURL + 'library.html');
    await poll(() => library.evaluate(async id => {
      const db = await import('./db.js');
      return (await db.getAllBySession(await db.openDB(), 'steps', id)).filter(s => s.kind === 'click').length === 4;
    }, start.id), 'initial saved clicks');
    const cdp = await ctx.newCDPSession(crashing);
    await worker.evaluate(() => {
      const store = chrome.storage.session;
      const set = store.set.bind(store);
      store.set = async obj => {
        await set(obj);
        if (Object.keys(obj).some(k => k.startsWith('offviewDrain:') && obj[k].expected)) {
          globalThis.listed = obj;
          store.set = set;
          await new Promise(resolve => { globalThis.releaseStop = resolve; });
        }
      };
      const read = Response.prototype.arrayBuffer;
      Response.prototype.arrayBuffer = async function () {
        const value = await read.call(this);
        await new Promise(resolve => setTimeout(resolve, 1800));
        return value;
      };
    });
    const stopping = cli(['stop', start.id, '--keep-open'], start.token);
    await poll(() => worker.evaluate(() => !!globalThis.releaseStop), 'document list persisted');
    await Promise.all(pages.map((page, index) => page.evaluate(i => {
      document.querySelector('button').textContent = 'last-change-' + i;
    }, index)));
    const crash = crashing.waitForEvent('crash');
    cdp.send('Page.crash').catch(() => {});
    await Promise.all([navigating.goto(site + '/replacement'), closing.close(), crash]);
    const at = Date.now();
    const busy = stable.evaluate(() => {
      const end = performance.now() + 4000;
      while (performance.now() < end) {}
    });
    await delay(50);
    await worker.evaluate(() => globalThis.releaseStop());
    const stop = await stopping;
    await busy;
    assert.equal(stop.state, 'saved');
    assert.equal(stop.keptOpen, true);
    // Stop now also hands the recording to the library; the receipts were settled when that began
    const packing = fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .findLast(e => e.event === 'handover' && e.stage === 'packing');
    assert.ok(Date.parse(packing.at) - at < 10000, 'no wait for impossible receipts');
    assert.ok(stop.gaps.some(g => g.tabId === ids['/tab-3'] && g.reason === 'unconfirmed_page_tail'));
    // --keep-open keeps the browser, not the recording: it is in the library, and this browser holds none
    assert.deepEqual(await library.evaluate(async () => {
      const db = await import('./db.js');
      return (await db.listSessions(await db.openDB())).map(s => s.id);
    }), []);
    const saved = await savedRecording(dir, start.id);
    assert.equal(saved.session.interrupted, undefined);
    const gaps = saved.steps.filter(step => step.reason === 'unconfirmed_page_tail');
    assert.deepEqual(gaps.map(g => g.tabId), [ids['/tab-3']]);
    for (const i of [0, 1, 2]) {
      const chunks = saved.chunks.filter(chunk => chunk.tabId === ids['/tab-' + i]);
      assert.ok(JSON.stringify(chunks).includes('last-change-' + i), 'saved tail on tab ' + i);
    }
    console.log('Stop kept a busy page, navigation and close, isolated a crashed tab:', first.browser.version);
  } finally {
    await close();
    await driver.close();
    if (activeTasks(root).some(({ task }) => task.id === start.id)) await cli(['stop', start.id], start.token);
  }
}

// A tab crashes right after a click, seconds before Stop. What the page had not handed over yet is lost, and the
// recording must say so from where that begins: the tab's last saved change, not the moment of the Stop.
async function crashedTab(browser) {
  const cleanup = [];
  try {
    const task = await recording(browser, false, cleanup);
    const page = await task.ctx.newPage();
    const opened = Date.now();
    await page.goto(site + '/crashes');
    const tab = await poll(async () => {
      const cdp = await page.context().newCDPSession(page);
      return task.server.identity((await cdp.send('Target.getTargetInfo')).targetInfo.targetId);
    }, 'the new tab to be recorded');
    await delay(1500);
    await page.mouse.click(30, 30);
    const clicked = Date.now();
    const cdp = await page.context().newCDPSession(page);
    cdp.send('Page.crash').catch(() => {});
    await delay(4000);
    const stopped = Date.now();
    const data = await task.stop();
    const gaps = data.steps.filter(s => s.kind === 'gap' && s.tabId === tab.tabId);
    assert.equal(gaps.length, 1, JSON.stringify(data.steps.filter(s => s.kind === 'gap')));
    assert.equal(gaps[0].reason, 'unconfirmed_page_tail');
    const lost = !data.steps.some(s => s.kind === 'click' && s.tabId === tab.tabId);
    // the click is lost or saved, as the crash fell; lost, it lies inside the gap
    if (lost) assert.ok(gaps[0].from <= clicked, `the gap begins ${gaps[0].from - clicked} ms after the lost click`);
    assert.ok(gaps[0].from < stopped - 3000 && gaps[0].from >= opened, 'the gap begins at the tab\'s last saved change, seconds before the Stop: ' + (stopped - gaps[0].from) + ' ms');
    assert.ok(gaps[0].to >= stopped);
    console.log(`A tab that crashed 4 s before Stop: its gap begins ${stopped - gaps[0].from} ms before the Stop (click ${lost ? 'lost, inside the gap' : 'saved'}):`, task.b.browser.version);
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

async function restartDuringStart(browser) {
  const cleanup = [];
  try {
    const b = await openBrowser({ root, folder: profileFolder(root), browser });
    cleanup.push(b.close);
    b.control = await connectWorker(b, dir);
    await authorize(b);
    const server = await relay(b.pipe);
    cleanup.push(server.close);
    const own = await inside(await openDoor(b.pipe));
    cleanup.push(own.close);
    const stopWorker = await workerStopper(own.ctx.pages()[0]);
    const client = b.control.client('start-task');
    await poll(async () => (await client.status()).agentControl.enabled, 'bridge');
    await b.control.evaluate(`void (chrome.scripting.registerContentScripts = () => { globalThis.asked = true; return new Promise(() => {}); })`);
    const lost = assert.rejects(begin(b, { key: 'start-task' }, 'Lost start', false), /did not confirm the start/);
    await poll(() => b.control.evaluate('globalThis.asked'), 'half-finished start');
    await stopWorker();
    await lost;
    const task = { key: 'start-task' };
    await begin(b, task, 'Second start', false);
    const library = await extensionPage(b, 'library.html');
    const rows = await library.evaluate(`import('./db.js').then(async db => db.listSessions(await db.openDB()))`);
    assert.deepEqual(rows.map(s => [s.name, !!s.endedAt]).sort(), [['Lost start', true], ['Second start', false]]);
    assert.equal((await client.status()).sessionId, task.id);
    console.log('Restart during Start ended the unconfirmed recording and left one live:', b.browser.version);
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

// lose: which answer the restart takes away. 'question': the receipts asked for after a panel Stop. 'request': a Stop
// that never ran. 'reply': a Stop that did.
async function restartDuringStop(browser, lose) {
  const folder = profileFolder(root, 'drain');
  const first = await openBrowser({ root, folder, browser });
  try {
    await connectWorker(first, dir);
    await authorize(first);
  } finally { await first.close(); }
  const start = JSON.parse(execFileSync(process.execPath, ['agent/offview.mjs', 'start', 'Final batch', '--agent-browser', '--profile', 'drain']));
  const client = await chromium.connectOverCDP(start.address);
  const { ctx: own, worker, close } = await insideTask(start.id);
  try {
    const page = client.contexts()[0].pages()[0];
    const panel = await own.newPage();
    await panel.goto(extensionURL + 'popup.html');
    const stopWorker = await workerStopper(panel);
    await worker.evaluate(() => {
      chrome.runtime.onConnect.addListener(port => {
        if (port.name !== 'abx') return;
        port.onMessage.addListener(msg => {
          if (msg.type === 'batch' && msg.steps?.some(step => step.kind === 'click')) {
            globalThis.tail = true;
            port.disconnect();
          }
        });
      });
    });
    await page.goto(site);
    await delay(1100);
    await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
        const timer = globalThis.setTimeout;
        globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 250 ? 2800 : ms, ...args);
      } });
      const read = Response.prototype.arrayBuffer;
      Response.prototype.arrayBuffer = async function () {
        const value = await read.call(this);
        await new Promise(resolve => setTimeout(resolve, 5500));
        return value;
      };
    });
    await worker.evaluate(lose => {
      ABX.sessions = { ...ABX.sessions, waitForStop() { globalThis.asked = true; return new Promise(() => {}); } };
      if (lose === 'question') return;
      const receive = ABX.receiveKeeper;
      ABX.receiveKeeper = msg => {
        if (msg.req?.cmd !== 'stop') return receive(msg);
        globalThis.asked = true;
        if (lose === 'reply') receive(msg);
      };
    }, lose);
    await page.click('button');
    const args = ['agent/offview.mjs', 'stop', start.id, '--agent-browser', '--keep-open'];
    const stopping = lose === 'question' ? panel.evaluate(sessionId => {
      chrome.runtime.sendMessage({ cmd: 'agents.stop', sessionId }).catch(() => {});
    }, start.id) : promisify(execFile)(process.execPath, args, { timeout: 60000, env: { ...process.env, OFFVIEW_TASK_TOKEN: start.token } });
    await poll(() => worker.evaluate(async lose => globalThis.tail && globalThis.asked && (lose === 'request' ||
      !(await chrome.storage.local.get('abxActiveSessions')).abxActiveSessions?.length), lose), 'unanswered ' + lose);
    assert.equal(client.isConnected(), true);
    await stopWorker();
    if (lose !== 'question') {
      const stopped = JSON.parse((await stopping).stdout);
      assert.equal(stopped.state, 'saved');
      assert.equal(stopped.gap, undefined);
      execFileSync(process.execPath, args.slice(0, -1), { env: { ...process.env, OFFVIEW_TASK_TOKEN: start.token } });
    }
    await poll(() => { const unlock = lockProfile(folder); unlock(); return true; }, 'keeper exit', 35000);
  } finally {
    await close().catch(() => {});
    await client.close();
  }
  const log = fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(!log.some(e => e.event === 'stop-timeout' || e.event === 'failure'));
  assert.equal(log.filter(e => e.stage === 'worker-stop').length, { question: 0, request: 2, reply: 1 }[lose]);
  await poll(() => activeTasks(root).length === 0, 'the handover to the library', 35000);
  const data = await savedRecording(dir, start.id);
  assert.equal(data.steps.filter(s => s.kind === 'click').length, 1, 'final click saved exactly once');
  assert.ok(JSON.stringify(data.chunks).includes('"confirmed"'), 'final DOM mutation saved');
  assert.equal(data.session.interrupted, undefined);
  console.log(`Final batch survived a page reconnect and a restart that lost the Stop ${lose}:`, first.browser.version);
}

try {
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const stock = process.env.OFFVIEW_STOCK_CHROME || (process.platform === 'darwin' && fs.existsSync(macChrome)
    ? macChrome : '/usr/bin/google-chrome-stable');
  for (const browser of [stock, process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath()]) {
    if (!fs.existsSync(browser)) {
      console.log('Not run: browser not installed at', browser);
      continue;
    }
    await stalledStop(browser);
    fs.rmSync(profileFolder(root, 'stalled'), { recursive: true });
    await leaveDuringStop(browser);
    fs.rmSync(profileFolder(root, 'leaving'), { recursive: true });
    await crashedTab(browser);
    await inputGate(browser);
    await firstClickDialog(browser);
    await parallel(browser);
    await restartDuringStart(browser);
    for (const lose of ['question', 'request', 'reply']) {
      await restartDuringStop(browser, lose);
      fs.rmSync(profileFolder(root, 'drain'), { recursive: true });
    }
  }
} finally {
  server.close();
  for (const { task } of activeTasks(root)) {
    if (task.state === 'recording') try { process.kill(task.pid, 'SIGTERM'); } catch {}
  }
  if (!activeTasks(root).length) fs.rmSync(dir, { recursive: true, force: true });
}
