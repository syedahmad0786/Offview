// The chat as a lane, in Offview's own browser with no display: a chat page that streams, a page that asks for a
// sign-in, one that refuses the browser, a terminal agent's log and posted turns. Each is recorded through the real
// command, then opened in Studio (Grid, beside the work) and exported as lane-00-chat.mp4.
import { CLOSING_HOLD_MS } from '../../extension/core/recording-end.js';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { extensionURL, openBrowser, workerURL } from '../../agent/browser.mjs';
import { callTask, extensionPage } from '../../agent/keeper.mjs';
import { activeTasks, identity, lockProfile, profileFolder, readRecord, taskRoot, privateDir } from '../../agent/tasks.mjs';
import { closeLibrary, libraryHost, libraryRoot, lockLibrary } from '../../agent/library.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { poll } from './agent-video-browser.mjs';
import { useDoor } from './inside-door.mjs';
import { fixtureLog, thread, writeLog } from '../coding-fixture.mjs';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN', 'CLAUDECODE']) delete process.env[key];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-'));
const shots = process.env.OFFVIEW_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
Object.assign(process.env, { OFFVIEW_AGENT_DIR: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex'), OFFVIEW_EXPORT_DIR: path.join(dir, 'exports') });
const root = taskRoot(dir);
fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
const door = useDoor(dir);

const REQUEST = 'Compare the harvest totals of the two northern orchards and tell me which one grew.';
const CLOSING = 'The eastern orchard grew by nine percent, so it is the one to expand next spring.';
let messages = [];
const page = body => `<!doctype html><meta charset="utf-8"><style>body{font:18px sans-serif;margin:0;background:#fffdf7}</style>${body}`;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const html = (body, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/html', ...headers }); res.end(page(body)); };
  if (url.pathname === '/messages') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(messages));
  if (url.pathname === '/frame') return html('<b style="color:#063">Shared table</b>');
  if (url.pathname === '/refused') return html('Just a moment', 403, { 'cf-mitigated': 'challenge' });
  if (url.pathname === '/private/thread') return res.writeHead(302, { Location: '/sign-in?next=/private/thread' }).end();
  if (url.pathname === '/sign-in') return html('<h1>Sign in</h1><input>');
  if (url.pathname === '/chat') return html(`<aside style="position:fixed;width:200px;height:100%;background:#e8e2d4;padding:12px">Conversations<p>Orchard totals</aside>
    <main id="list" style="margin-left:240px;padding:20px;height:420px;overflow:auto"></main>
    <iframe src="http://localhost:${server.address().port}/frame" style="margin-left:240px;height:50px;border:0"></iframe>
    <div id="editor" contenteditable style="margin:10px 20px 0 260px;border:1px solid #999;padding:10px"><p>Draft</p></div>
    <script>let shown = '';
      setInterval(async () => {
        const all = await (await fetch('/messages')).json(), key = JSON.stringify(all);
        if (key === shown) return;
        shown = key;
        const list = document.querySelector('#list');
        while (list.children.length < all.length) { const d = document.createElement('div'); d.style = 'margin:14px 0;padding:10px;background:#fff'; list.append(d); }
        all.forEach((m, i) => { const d = list.children[i], html = '<b>' + m.role + '</b> <span>' + m.text + '</span>'; if (d.innerHTML !== html) d.innerHTML = html; });
        list.scrollTop = list.scrollHeight;
      }, 150);</script>`);
  html(`<h1>${url.pathname.slice(1) || 'Work'}</h1><button style="width:160px;height:80px" onclick="this.textContent='confirmed'">Test</button><p id="tick"></p>
    <script>setInterval(() => { document.querySelector('#tick').textContent = 'tick ' + Date.now(); }, 200)</script>`);
});
server.listen(0);
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;

const cli = async (args, env = {}) => JSON.parse((await promisify(execFile)(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser'],
  { timeout: 90000, env: { ...process.env, ...env } })).stdout);

async function profile(name, browser, consent = {}) {
  const folder = profileFolder(root, name);
  const b = await openBrowser({ root, folder, browser });
  try {
    await connectWorker(b, dir);
    const settings = await extensionPage(b, 'settings.html');
    await settings.evaluate(`chrome.runtime.sendMessage({cmd:'agent.consent',set:${JSON.stringify({ enabled: true, ...consent })}})`);
  } finally { await b.close(); }
  return folder;
}
async function attach(start) {
  const driver = await chromium.connectOverCDP(start.address);
  const ctx = driver.contexts()[0];
  // The agent's address does not lead to Offview's own worker and pages; the suite's door beside it does.
  const inside = await chromium.connectOverCDP(await door(activeTasks(root).find(({ task }) => task.id === start.id).task.pid));
  driver.on('disconnected', () => { inside.close().catch(() => {}); });
  const own = inside.contexts()[0];
  return { driver, ctx, own, worker: own.serviceWorkers().find(w => w.url() === workerURL) };
}
// What the commands call for a live recording, answered before the next one is sent.
const command = (start, cmd, args) => callTask({ dir, owner: identity({ OFFVIEW_TASK_TOKEN: start.token }).owner, id: start.id }, cmd, args);

// A profile stays with the browser that made it, so each browser under test starts a library of its own.
async function newLibrary(browser) {
  const free = () => { try { lockLibrary(libraryRoot(dir))(); return true; } catch (e) { if (e.code !== 'busy') throw e; } };
  await closeLibrary(dir);
  await poll(free, 'library free', 40000);
  fs.rmSync(libraryRoot(dir), { recursive: true, force: true, maxRetries: 5 });
  await (await openBrowser({ root, folder: privateDir(path.join(libraryRoot(dir), 'profile.named')), browser })).close();
}
// The recording where it is after Stop: in the account's library, opened by the browser under test.
async function reopened(browser, run) {
  await poll(() => activeTasks(root).length === 0, 'the profile is free');
  await closeLibrary(dir);
  const unlock = await poll(() => { try { return lockLibrary(libraryRoot(dir)); } catch (e) { if (e.code !== 'busy') throw e; } }, 'library free', 40000);
  let b;
  try {
    b = await openBrowser({ root, folder: path.join(libraryRoot(dir), 'profile.named'), browser });
    b.control = await connectWorker(b, dir, false, { host: libraryHost(dir) });
    return await run(b);
  } finally { await b?.close(); unlock(); }
}
const saved = (library, id) => library.evaluate(`import('./db.js').then(async db => db.loadSession(await db.openDB(), ${JSON.stringify(id)}))`);

async function studio(b, id, name) {
  const view = await extensionPage(b, 'viewer.html?session=' + id);
  await poll(() => view.evaluate('!!window.__abx?.stage && !document.body.classList.contains("loading-tabs")'), 'Studio');
  const { sessionId } = await b.pipe.send('Target.attachToTarget', { targetId: view.targetId, flatten: true });
  await b.pipe.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  const shot = async tag => {
    const { data } = await b.pipe.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    if (shots) fs.writeFileSync(path.join(shots, `${name}-${tag}.png`), Buffer.from(data, 'base64'));
  };
  await view.evaluate('__abx.stage.seek(__abx.model.end - 300), __abx.T = __abx.model.end - 300');
  await view.evaluate(`document.querySelector('#mGrid').click()`);
  await delay(2500);
  await shot('grid');
  const grid = await view.evaluate(`(() => {
    const s = __abx.stage, talk = s.talk, el = talk.picture === 'page' ? s.tiles.get(talk.tabId).el : s.task.el;
    const box = e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    return { talk, chat: box(el), others: [...s.tiles.values()].filter(t => t.visible && t.el !== el).map(t => box(t.el)), text: el.innerText };
  })()`);
  for (const o of grid.others) assert.ok(grid.chat.y < o.y - 4 || grid.chat.x < o.x, 'the chat is the first tile: ' + JSON.stringify(grid));
  await view.evaluate(`document.querySelector('#mDirector').click()`);
  await poll(() => view.evaluate(`!!document.querySelector('.st-chat')`), 'chat button');
  await view.evaluate(`document.querySelector('.st-chat').click()`);
  await delay(1500);
  await shot('beside');
  const beside = await view.evaluate(`(() => {
    const s = __abx.stage, main = s.tiles.get(s.mainId).el.getBoundingClientRect();
    const el = s.talk.picture === 'page' ? s.tiles.get(s.talk.tabId).el : s.task.el, chat = el.getBoundingClientRect();
    return { shown: s.besideShown, main: main.right, chat: chat.left, width: chat.width, work: s.mainId !== s.talk.tabId };
  })()`);
  assert.ok(beside.shown && beside.work && beside.width > 200 && beside.chat >= beside.main - 1, JSON.stringify(beside));
  return { view, grid };
}

async function cleanExport(b, view, id, name) {
  await view.evaluate(`document.querySelector('#export').click()`);
  await poll(() => view.evaluate(`!!document.querySelector('[data-kind="video"]')`), 'export pane');
  await view.evaluate(`document.querySelector('[data-kind="video"]').click()`);
  await poll(() => view.evaluate(`!!document.querySelector('[data-presentation="clean"]')`), 'clean choice');
  await view.evaluate(`document.querySelector('[data-presentation="clean"]').click()`);
  await poll(() => view.evaluate(`(() => { const go = document.querySelector('#insExport [data-go]'); return go && !go.disabled; })()`), 'clean export ready');
  await view.evaluate(`window.__abxLastExport = null, document.querySelector('#insExport [data-go]').click()`);
  await poll(() => view.evaluate(`window.__abxLastExport?.status === 'background'`), 'background export', 60000);
  const job = await poll(async () => {
    const list = await b.control.evaluate(`chrome.storage.local.get('abxExportJobs').then(r => r.abxExportJobs)`);
    const j = list?.at(-1);
    return j && !['queued', 'running', 'delivering'].includes(j.status) && j;
  }, 'clean export', 600000);
  assert.equal(job.status, 'done', JSON.stringify(job));
  const out = path.join(dir, 'zip-' + name);
  fs.mkdirSync(out);
  execFileSync('unzip', ['-q', job.where, '-d', out]);
  const index = JSON.parse(fs.readFileSync(path.join(out, 'index.json'), 'utf8'));
  const first = index.lanes[0], file = path.join(out, first.file);
  assert.equal(first.file, index.pageBlur === 'off' ? 'lane-00-chat-unblurred.mp4' : 'lane-00-chat.mp4');
  assert.equal(first.lane, 0);
  assert.equal(first.kind, 'chat');
  const others = index.lanes.filter(l => l.lane !== 0);
  assert.deepEqual(others.map(l => l.lane), others.map((_, i) => i + 1));
  for (const l of index.lanes) assert.ok(fs.statSync(path.join(out, l.file)).size > 1000, l.file);
  assert.deepEqual(job.lanes[0].kind, 'chat');
  const subtitles = index.chat.subtitles && fs.readFileSync(path.join(out, index.chat.subtitles), 'utf8');
  assert.ok(subtitles && /^1\n00:00:\d\d,\d{3} --> /.test(subtitles), 'what was said is beside the videos: ' + JSON.stringify(index.chat));
  const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));
  assert.ok(Math.abs(seconds * 1000 - first.durationMs) < 200, `${seconds} s for ${first.durationMs} ms`);
  const picture = path.join(shots || out, name + '-lane-00.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, seconds - 0.4)), '-i', file, '-frames:v', '1', picture]);
  assert.ok(fs.statSync(picture).size > 20000, 'the chat lane has a picture');
  return index;
}

async function chatPage(browser) {
  const folder = await profile('page', browser);
  messages = [{ role: 'You', text: REQUEST }];
  const start = await cli(['start', 'Orchards', '--profile', 'page', '--chat', site + '/chat']);
  const token = { OFFVIEW_TASK_TOKEN: start.token };
  assert.equal(start.chat.source, 'page', JSON.stringify(start));
  assert.equal(start.chat.page, 'chat page opened');
  const { driver, ctx } = await attach(start);
  try {
    const work = ctx.pages()[0];
    assert.equal(work.url(), 'about:blank', 'the first tab an agent finds is the empty one');
    assert.equal(ctx.pages().length, 1, 'and the chat page is not among the agent’s tabs');
    await work.goto(site + '/work');
    await work.click('button');
    const second = await ctx.newPage();
    await second.goto(site + '/second');
    await second.click('button');
    await command(start, 'say', { text: REQUEST, role: 'person' });
    let reply = '';
    for (const word of 'I will open both orchard tables and check their totals first.'.split(' ')) {
      reply += word + ' ';
      messages = [messages[0], { role: 'Agent', text: reply }];
      await delay(80);
    }
    await delay(800);
    const live = await poll(async () => (await cli(['status'], token)).tasks.find(t => t.id === start.id && t.chat.turns), 'live report');
    assert.equal(live.chat.saved, 'page');
    assert.equal(live.chat.page, 'chat page opened, not confirmed', 'not confirmed before the recording was checked');
    const at = Date.now();
    const stop = await cli(['stop', start.id], token);
    assert.ok(Date.now() - at < 15000, 'Stop answers before the closing reply: ' + (Date.now() - at));
    assert.equal(stop.state, 'saving');
    assert.equal(stop.chat.pending.what, 'closing reply', JSON.stringify(stop));
    await delay(3000);
    assert.equal(driver.isConnected(), false, 'the agent is off the browser');
    messages = [...messages, { role: 'Agent', text: CLOSING }];
  } finally { await driver.close().catch(() => {}); }
  const task = readRecord(path.join(folder, 'active.json'));
  assert.equal(task.state, 'closing', 'a keeper that dies now leaves a recording to recover');
  assert.equal(task.address, undefined);
  const done = await poll(() => { const r = readRecord(path.join(folder, task.instance + '.json')); return r?.chat && !r.chat.pending && r; }, 'closing reply', 90000);
  assert.equal(done.state, 'saved');
  assert.equal(done.chat.page, 'chat page recorded', JSON.stringify(done));
  assert.match(done.chat.closing, /stayed still/);
  assert.equal(done.gap, undefined, JSON.stringify(done));
  return reopened(browser, async b => {
    const library = await extensionPage(b, 'library.html');
    const data = await saved(library, start.id);
    const { chatSource } = data.session, chat = data.tabs.filter(t => t.chat);
    assert.equal(chat.length, 1);
    assert.deepEqual([chat[0].tabId, chat[0].chat.source, chat[0].chat.by], [chatSource.tabId, 'page', 'start']);
    const of = id => JSON.stringify(data.chunks.filter(c => c.tabId === id));
    assert.ok(of(chatSource.tabId).includes(CLOSING), 'the closing reply is in the recorded page');
    const others = data.tabs.filter(t => t.tabId !== chatSource.tabId && data.chunks.some(c => c.tabId === t.tabId));
    assert.equal(others.length, 2);
    for (const t of others) {
      assert.ok(of(t.tabId).includes('confirmed'));
      const last = Math.max(...data.chunks.filter(c => c.tabId === t.tabId).map(c => c.t1));
      assert.ok(last - chatSource.stoppedAt < 1500, `work capture ended at Stop: ${last - chatSource.stoppedAt} ms after`);
      assert.ok(chatSource.stoppedAt - last < 1500, `and not before it: ${chatSource.stoppedAt - last} ms before`);
    }
    assert.doesNotMatch(JSON.stringify(data.session) + JSON.stringify(data.steps), new RegExp(start.address.split('/').at(-1)));
    const { view, grid } = await studio(b, start.id, 'page');
    assert.equal(grid.talk.picture, 'page');
    await view.evaluate(`document.querySelector('#blur').click()`); // Studio starts with blur off
    await delay(500);
    // with blur on: the chat page is drawn with it, and its own video, which cannot be blurred, is only named
    const blurred = await cleanExport(b, view, start.id, 'page');
    assert.deepEqual([blurred.pageBlur, blurred.rawPixels, blurred.lanes[0].picture], ['on', false, 'recorded page']);
    assert.ok(!blurred.lanes.some(l => l.kind === 'tab-video'));
    assert.ok(blurred.notIncluded.some(l => l.tabId === blurred.lanes[0].tabId && l.kind === 'tab-video' && l.reason === 'not-blurred'), JSON.stringify(blurred));
    await view.evaluate(`document.querySelector('#blur').click()`);
    await delay(500);
    const index = await cleanExport(b, view, start.id, 'page-unblurred');
    assert.equal(index.lanes[0].picture, 'recorded page');
    assert.equal(index.chat.page, 'chat page recorded');
    const own = index.lanes[0], work = index.lanes.filter(l => l.lane !== 0 && l.kind !== 'task'), task = index.lanes.find(l => l.part === 'whole');
    assert.deepEqual([own.file, own.kind], ['lane-00-chat-unblurred.mp4', 'chat'], JSON.stringify(index));
    const stopMs = chatSource.stoppedAt - data.session.startedAt;
    assert.ok(own.shows.some(s => s.kind === 'video' && s.endMs > stopMs + 2500), 'the chat’s own video goes on after Stop: ' + JSON.stringify([stopMs, own.shows]));
    assert.equal(work.filter(l => l.kind === 'page').length, 2);
    for (const l of work) assert.ok(l.endMs < index.lanes[0].endMs - 2000, 'the work ends at Stop, the chat at its reply');
    assert.equal(task.file, index.lanes.some(l => l.part === 'short') ? 'task-full-unblurred.mp4' : 'task-unblurred.mp4');
    assert.ok(task.endMs >= index.lanes[0].endMs - 1000, 'the whole task goes on to the reply: ' + JSON.stringify([task.endMs, index.lanes[0].endMs]));
    console.log('Chat page, its closing reply after Stop, Studio and lane-00-chat.mp4:', b.browser.version);
  });
}

// The agent opens the conversation itself and marks the tab. The person hides the conversation while it is recorded.
async function markedPage(browser) {
  const folder = await profile('marked', browser);
  messages = [{ role: 'You', text: REQUEST }];
  let stopped;
  const start = await cli(['start', 'Marked chat', '--profile', 'marked']);
  const token = { OFFVIEW_TASK_TOKEN: start.token };
  assert.equal(start.chat.source, 'posted');
  const { driver, ctx, own, worker } = await attach(start);
  const { instance } = readRecord(path.join(folder, 'active.json'));
  try {
    await ctx.pages()[0].goto(site + '/work');
    const talk = await ctx.newPage();
    await talk.goto(site + '/chat');
    await talk.waitForSelector('#list span');
    await delay(1000);
    const tabId = await worker.evaluate(async at => (await chrome.tabs.query({})).find(t => t.url === at).id, site + '/chat');
    await command(start, 'say', { text: REQUEST, role: 'person' });
    const settings = await own.newPage();
    await settings.goto(extensionURL + 'settings.html');
    await settings.evaluate(id => chrome.runtime.sendMessage({ cmd: 'session.chatHidden', id, hidden: true }), start.id);
    await settings.close();
    await delay(800);
    await command(start, 'chat.page', { tabId });
    const { chat } = await cli(['stop', start.id], token);
    assert.deepEqual([chat.expected, chat.saved, chat.pending?.what], ['page', 'page', 'closing reply'], 'Stop knows of a page marked a moment before');
    await assert.rejects(command(start, 'recording.get', {}), { code: 'not_found' });
    stopped = Date.now();
    messages = [...messages, { role: 'Agent', text: CLOSING }];
    await command(start, 'say', { text: CLOSING, kind: 'result' });
  } finally { await driver.close().catch(() => {}); }
  const done = await poll(() => { const r = readRecord(path.join(folder, instance + '.json')); return r?.chat && !r.chat.pending && r; }, 'closing reply', 90000);
  assert.equal(done.chat.page, 'chat page recorded', JSON.stringify(done));
  assert.ok(Date.now() - stopped < 30000 && !done.chat.closing && !done.chat.gap, 'a posted reply seen on the page ends the wait: ' + JSON.stringify([Date.now() - stopped, done.chat]));
  await poll(() => !activeTasks(root).some(({ task }) => task.id === start.id), 'closed');
  await reopened(browser, async b => {
    const library = await extensionPage(b, 'library.html');
    const hidden = await saved(library, start.id), { chatSource } = hidden.session;
    assert.ok(Number.isSafeInteger(chatSource.tabId) && chatSource.confirmed, JSON.stringify(chatSource));
    const view = await extensionPage(b, 'viewer.html?session=' + start.id);
    await poll(() => view.evaluate('!!window.__abx?.stage && !document.body.classList.contains("loading-tabs")'), 'Studio');
    assert.deepEqual(await view.evaluate(`__abx.model.tabs.filter(t => t.tabId === ${chatSource.tabId} || t.video?.tabId === ${chatSource.tabId}).length`), 0, 'neither the hidden page nor its video is in Studio');
    assert.ok(hidden.chunks.length && !JSON.stringify([hidden.tabs, hidden.chunks]).includes('orchard'), 'a hidden conversation stays hidden once it is checked');
    await library.evaluate(`chrome.runtime.sendMessage({ cmd: 'session.chatHidden', id: ${JSON.stringify(start.id)}, hidden: false })`);
    const shown = await saved(library, start.id);
    assert.ok(JSON.stringify(shown.chunks.filter(c => c.tabId === chatSource.tabId)).includes(CLOSING), 'the reply after Stop is in the marked page');
  });
  console.log('A chat tab marked during the task keeps its closing reply, and stays hidden when hidden:', named(browser));
}

// The keeper dies while it waits for the closing reply: the recording is still ended, and the wait is named as cut.
async function killedWhileWaiting(browser) {
  const folder = await profile('killed', browser);
  messages = [{ role: 'You', text: REQUEST }];
  const start = await cli(['start', 'Killed', '--profile', 'killed', '--chat', site + '/chat']);
  const token = { OFFVIEW_TASK_TOKEN: start.token };
  const { driver, ctx } = await attach(start);
  await ctx.pages()[0].goto(site + '/work');
  await ctx.pages()[0].click('button');
  await delay(1000);
  assert.ok((await cli(['stop', start.id], token)).chat.pending);
  await driver.close().catch(() => {});
  assert.equal((await cli(['status'], token)).tasks[0].state, 'saving');
  const { pid } = readRecord(path.join(folder, 'active.json'));
  process.kill(pid, 'SIGKILL');
  await poll(() => { lockProfile(folder)(); return true; }, 'keeper gone', 20000);
  await delay(1500);
  const { recovered } = await cli(['status'], token);
  assert.equal(recovered?.[0].id, start.id, JSON.stringify(recovered));
  assert.equal(recovered[0].state, 'interrupted');
  assert.equal(recovered[0].saved, true, 'and it is in the library');
  assert.equal(recovered[0].chat.pending, undefined, JSON.stringify(recovered[0].chat));
  await reopened(browser, async b => {
    const { session, chunks } = await saved(await extensionPage(b, 'library.html'), start.id);
    assert.ok(session.endedAt && session.stopReason === 'interrupted' && chunks.length, JSON.stringify(session));
  });
  console.log('A keeper killed while it waits leaves a recording that is ended and says so:', named(browser));
}

// No reply comes: takes the whole three minutes, so it runs only when named.
async function silentPage(browser) {
  const folder = await profile('silent', browser);
  messages = [{ role: 'You', text: REQUEST }];
  const start = await cli(['start', 'Silent', '--profile', 'silent', '--chat', site + '/chat']);
  const token = { OFFVIEW_TASK_TOKEN: start.token };
  const { driver, ctx } = await attach(start);
  await ctx.pages()[0].goto(site + '/work');
  await delay(1000);
  const { instance } = readRecord(path.join(folder, 'active.json'));
  const at = Date.now();
  assert.ok((await cli(['stop', start.id], token)).chat.pending);
  await driver.close().catch(() => {});
  const done = await poll(() => { const r = readRecord(path.join(folder, instance + '.json')); return r?.chat && !r.chat.pending && r; }, 'the named gap', 240000);
  assert.ok(Date.now() - at > 175000 && Date.now() - at < 215000, String(Date.now() - at));
  assert.equal(done.chat.gap.reason, 'closing_reply_missing', JSON.stringify(done.chat));
  assert.equal(done.chat.page, 'chat page opened, not confirmed', 'no turn was known, so nothing confirms it');
  assert.equal(done.chat.turnBoundaries, 'unknown');
  console.log('No closing reply: pending, then a named gap after', Math.round((Date.now() - at) / 1000), 's:', named(browser));
}
const named = file => path.basename(path.dirname(file)) + '/' + path.basename(file);

async function notTheChat(browser) {
  const folder = await profile('lost', browser);
  for (const [at, page, note] of [['/refused', 'chat page not recorded', /127\.0\.0\.1 refused the hidden browser/], ['/private/thread', 'chat page not recorded', /sign-in or check page/],
    ['http://127.0.0.1:9/', 'chat page not recorded', /could not be opened/]]) {
    const start = await cli(['start', 'Lost chat', '--profile', 'lost', '--chat', at.startsWith('/') ? site + at : at]);
    const token = { OFFVIEW_TASK_TOKEN: start.token };
    assert.equal(start.chat.expected, 'page');
    assert.equal(start.chat.source, 'posted', JSON.stringify(start.chat));
    assert.equal(start.chat.page, page);
    assert.match(start.chat.note, note);
    assert.match(start.chat.note, /Posted turns/);
    const { driver, ctx } = await attach(start);
    try {
      await ctx.pages()[0].goto(site + '/work');
      await ctx.pages()[0].click('button');
      await command(start, 'say', { text: REQUEST, role: 'person' });
      await command(start, 'say', { text: CLOSING, kind: 'result' });
      await poll(async () => (await cli(['status'], token)).tasks[0].chat.turns === 2, 'posted turns');
    } finally { await driver.close(); }
    const stop = await cli(['stop', start.id], token);
    assert.equal(stop.chat.saved, 'posted');
    assert.equal(stop.chat.label, 'Posted turns');
    assert.equal(stop.chat.page, 'chat page not recorded');
    assert.equal(stop.chat.pending, undefined, JSON.stringify(stop));
    assert.ok(stop.chat.missing.some(m => note.test(m)));
    if (at !== '/refused') continue;
    await poll(() => !activeTasks(root).some(({ task }) => task.id === start.id), 'closed');
    await reopened(browser, async b => {
      const { view, grid } = await studio(b, start.id, 'posted');
      assert.match(grid.text, /Posted turns/);
      assert.match(grid.text, /Chat page not recorded/);
      assert.ok(grid.text.includes(CLOSING.slice(0, 20)) || /\[|█|•/.test(grid.text));
      const index = await cleanExport(b, view, start.id, 'posted');
      assert.equal(index.lanes[0].label, 'Posted turns');
      assert.equal(index.lanes[0].picture, 'drawn');
      assert.equal(index.chat.page, 'chat page not recorded');
      assert.ok(index.chat.missing.some(m => /refused the hidden browser/.test(m)));
    });
  }
  console.log('Refused, signed-out and unreachable chats fall back to labelled posted turns');
}

async function terminalChat(browser, kind) {
  const claude = kind === 'claude', client = claude ? 'Claude Code' : 'Codex';
  const folder = await profile(kind, browser, { [kind + 'Chat']: true });
  const env = { [claude ? 'CLAUDE_CODE_SESSION_ID' : 'CODEX_THREAD_ID']: thread };
  const start = await cli(['start', 'Planets', '--profile', kind], env);
  assert.equal(start.chat.source, 'log', JSON.stringify(start));
  assert.equal(start.chat.from, client);
  const { driver, ctx } = await attach(start);
  const task = readRecord(path.join(folder, 'active.json'));
  try {
    await ctx.pages()[0].goto(site + '/work');
    await ctx.pages()[0].click('button');
    await delay(1500);
  } finally { await driver.close(); }
  const answer = { ...start, startedAt: task.startedAt };
  const log = late => fixtureLog(kind, answer, { cli: true, sessionKey: 'unused', late }).map(row => JSON.parse(JSON.stringify(row).replaceAll(' --session-key unused', '')));
  const text = `Connected to ${start.address} for this task.`;
  const leak = { timestamp: new Date(task.startedAt + 60).toISOString(), ...(claude ? { type: 'assistant', sessionId: thread, uuid: 'leak', isSidechain: false,
    message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'tool_use' } }
    : { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text }] } }) };
  const at = log().findIndex(row => row.timestamp > leak.timestamp);
  await writeLog(process.env, kind, log().toSpliced(at, 0, leak));
  const stop = await cli(['stop', start.id], env);
  assert.equal(stop.chat.pending?.what, 'closing reply', JSON.stringify(stop));
  assert.equal(stop.chat.saved, 'log');
  assert.equal(stop.state, 'saved', 'the recording is saved first');
  await poll(() => { lockProfile(folder)(); return true; }, 'the profile is free while the reply is awaited', 8000);
  assert.throws(() => process.kill(task.browserPid, 0), 'and its browser is closed');
  await writeLog(process.env, kind, log(Date.now() - task.startedAt));
  const done = await poll(() => { const r = readRecord(path.join(folder, task.instance + '.json')); return r?.chat && !r.chat.pending && r; }, 'late reply', 60000);
  assert.equal(done.chat.gap, undefined, JSON.stringify(done.chat));
  assert.equal(done.chat.label, client);
  await poll(() => !activeTasks(root).some(({ task }) => task.id === start.id), 'closed');
  await reopened(browser, async b => {
    const library = await extensionPage(b, 'library.html');
    const data = await saved(library, start.id);
    const said = data.steps.filter(s => s.kind === 'chat').map(s => s.text).join('\n');
    assert.match(said, /Here is the \[verified comparison\]/, 'the reply written after Stop is saved');
    assert.match(said, /Connected to \[private/);
    assert.ok(!JSON.stringify(data).includes(start.address.split('/').at(-1)), 'the private address is nowhere in the recording');
    const { view, grid } = await studio(b, start.id, kind);
    assert.ok(grid.text.includes(client));
    assert.match(grid.text, /not a picture of the terminal/);
    const index = await cleanExport(b, view, start.id, kind);
    assert.equal(index.lanes[0].label, client);
    assert.equal(index.chat.saved, 'log');
    // the reply came after Stop: the work's video goes on to it, and holds it
    assert.ok(Math.abs(index.lanes.filter(l => l.kind !== 'task').at(-1).endMs - index.chat.lastTurn.ms - CLOSING_HOLD_MS) <= 1);
  });
  console.log(client + ' log with a reply after Stop, drawn in step with the work');
}

const only = process.argv[2];
try {
  for (const browser of [process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable', process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath()]) {
    if (!fs.existsSync(browser)) { console.log('Not run: browser not installed at', browser); continue; }
    await newLibrary(browser);
    for (const [name, run] of Object.entries({ page: chatPage, marked: markedPage, killed: killedWhileWaiting, lost: notTheChat, claude: b => terminalChat(b, 'claude'), codex: b => terminalChat(b, 'codex'), silent: silentPage })) {
      if (only ? only !== name : name === 'silent') continue;
      await run(browser);
      for (const item of fs.readdirSync(root)) if (item.endsWith('.named')) fs.rmSync(path.join(root, item), { recursive: true });
      for (const item of fs.readdirSync(dir)) if (item.startsWith('zip-')) fs.rmSync(path.join(dir, item), { recursive: true });
    }
  }
} finally {
  server.close();
  server.closeAllConnections();
  for (const { task } of activeTasks(root)) if (task.pid) try { process.kill(task.pid, 'SIGTERM'); } catch {}
  if (!process.env.OFFVIEW_KEEP) fs.rmSync(dir, { recursive: true, force: true });
}
