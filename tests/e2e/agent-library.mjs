// The library, Stop means saved, and the take-away file, with no display:
//   node tests/e2e/agent-library.mjs                 stock Chrome, then Chrome for Testing
//   node tests/e2e/agent-library.mjs --with-display  also opens the library in a real window (needs DISPLAY)
//   node tests/e2e/agent-library.mjs --second-machine FILE   only the part a second, offline computer runs
// Tab video and the chat lane are built elsewhere: lanes, a marked chat tab and posted turns are made up here, so real
// tab video is off (its way through Stop is in tab-video-library.mjs).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { extensionURL, openBrowser, workerURL } from '../../agent/browser.mjs';
import { callTask, extensionPage } from '../../agent/keeper.mjs';
import {
  appendChat, callLibrary, closeLibrary, ensureLibrary, exportFile, libraryRoot, libraryState, listRecordings, lockLibrary, openStudio,
  savedRecord,
} from '../../agent/library.mjs';
import { activeTasks, identity, lockProfile, privateDir, profileFolder, readRecord, taskRoot, writeRecord } from '../../agent/tasks.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { memoryReader, scan } from '../../extension/core/safe-format.js';
import { tagUse } from '../../extension/core/typed-tags.js';
import '../../extension/shared/detect.js';
import { useDoor } from './inside-door.mjs';

const display = process.argv.includes('--with-display') && process.env.DISPLAY;
for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[key];
const stock = process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable';
const testing = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const preload = fileURLToPath(new URL('./library-preload.mjs', import.meta.url));
const detect = globalThis.ABX.detect;
const ID = /^s\d{16}$/;
const TYPED = 'Zanzibar Quokka', CHAT_TYPED = 'Marmalade Zeppelin', LAST = 'Xylophone', SAID = 'Please book the Halcyon ferry';

async function until(fn, timeout = 20000, what = fn.toString().slice(0, 100)) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + what);
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sha = data => createHash('sha256').update(data).digest('hex');
function tree(folder) {
  const out = [];
  for (const item of fs.readdirSync(folder, { withFileTypes: true, recursive: true })) {
    const file = path.join(item.parentPath, item.name);
    out.push(path.relative(folder, file) + (item.isFile() ? ':' + sha(fs.readFileSync(file)) + ':' + fs.statSync(file).mtimeMs : '/'));
  }
  return out.sort().join('\n');
}

// Every record of a recording file, with page data and long texts unpacked, so words can be looked for.
async function readFile(file) {
  const bytes = fs.readFileSync(file);
  const records = [];
  const summary = await scan(memoryReader(bytes), bytes.length, ({ header, payload }) => {
    const text = ['chunk', 'blob'].includes(header.t) && payload.length ? gunzipSync(payload).toString() : '';
    records.push({ ...header, text, bytes: payload.length });
  });
  assert.ok(summary.ended && !summary.damaged, 'the file reads back whole');
  const of = t => records.filter(r => r.t === t);
  return { records, of, text: JSON.stringify(records), typed: of('typed')[0]?.v, about: of('about')[0]?.v, session: of('session')[0]?.v };
}
const tagsOf = (key, value) => detect.typedHashes(key, value, { only: 'n:' }).filter(tag => !detect.typedHashes(key, 'unrelated filler', { only: 'n:' }).includes(tag));

// Twelve paragraphs of text that does not pack small: a recording of some 9 MB within a second.
const LONG = `<div id="l"></div><script>setTimeout(() => { for (let i = 0; i < 12; i++) { const b = new Uint8Array(49152); let t = '';
  for (let k = 0; k < 16; k++) { crypto.getRandomValues(b); t += btoa(String.fromCharCode.apply(null, b)); }
  l.append(Object.assign(document.createElement('p'), { textContent: t })); } }, 300)</script>`;

async function suite(browser, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovl-'));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true }); // Offview refuses a folder others can read
  const root = taskRoot(dir);
  const library = privateDir(path.join(libraryRoot(dir), 'profile.named'));
  const marker = path.join(dir, 'halt-once'), taken = path.join(dir, 'taken-once'), fslog = path.join(dir, 'fs.log');
  const backups = path.join(dir, 'recording-backups');
  // the task's own address no longer shows Offview's worker: the keeper opens a second one for this test
  const door = useDoor(dir);
  const watched = { NODE_OPTIONS: `${process.env.NODE_OPTIONS} --import=${preload}`, OFFVIEW_TEST_FORBIDDEN: 'recording-backups', OFFVIEW_TEST_FSLOG: fslog };
  async function workerOf(id) {
    const browser = await chromium.connectOverCDP(await door(activeTasks(root).find(t => t.task.id === id).task.pid), { timeout: 10000 });
    return { worker: browser.contexts()[0].serviceWorkers().find(w => w.url() === workerURL), close: () => browser.close() };
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<title>${req.url}</title><button onclick="this.textContent='confirmed'">Test</button>
      <input id="q" aria-label="Full name"><p id="echo"></p><script>q.oninput = () => { echo.textContent = q.value; }</script>
      <div class="author" data-name="Zorblat Quix">Zorblat Quix</div><div>zorblat.quix@orders.example</div>${req.url === '/long' ? LONG : ''}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = `http://127.0.0.1:${server.address().port}`;

  const command = (args, token, extra) => {
    const env = { ...process.env, ...watched, ...extra, ...(token && { OFFVIEW_TASK_TOKEN: token }) };
    const argv = ['agent/offview.mjs', ...args, ...(args[0] === 'start' ? ['--video', 'off'] : []), ...(args[0] === 'studio' ? [] : ['--agent-browser']), '--dir', dir];
    return process.platform === 'win32' ? [process.execPath, argv, { env }] : ['/bin/sh', ['-c', '"$@"; exit $?', 'sh', process.execPath, ...argv], { env }];
  };
  function cli(args, token, ok = true, extra = {}) {
    const [exe, argv, options] = command(args, token, extra);
    const result = spawnSync(exe, argv, { ...options, encoding: 'utf8', timeout: 100000 });
    if (result.error) throw result.error;
    const out = JSON.parse(result.stdout);
    if (ok && result.status !== 0) throw new Error(out.error?.message);
    if (!ok) assert.notEqual(result.status, 0);
    return out;
  }
  async function cliAsync(args, token, extra = {}) {
    const [exe, argv, options] = command(args, token, extra);
    const child = spawn(exe, argv, { ...options, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', data => { out += data; });
    const [code] = await once(child, 'exit');
    const result = JSON.parse(out);
    if (code !== 0) throw new Error(result.error?.message);
    return result;
  }
  const ownerOf = start => identity({ OFFVIEW_TASK_TOKEN: start.token }).owner;
  const connect = address => chromium.connectOverCDP(address, { timeout: 10000 });

  // The person said yes at install; that is all a browser Offview opens needs, the library's included. Each profile
  // is opened once with this run's browser, so it stays with it.
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const pin = async folder => (await openBrowser({ root, folder, browser })).close();
  // A look inside a profile nobody is using: fn is evaluated in an extension page with db.js as db.
  async function inside(folder, expression, page = 'library.html') {
    const b = await openBrowser({ root, folder });
    try {
      const view = await extensionPage(b, page);
      return await view.evaluate(`import('./db.js').then(async db => { const d = await db.openDB(); ${expression} })`);
    } finally { await b.close(); }
  }
  async function quitLibrary() {
    const pid = readRecord(path.join(libraryRoot(dir), 'controller.json'))?.pid;
    if (pid && alive(pid)) process.kill(pid, 'SIGTERM');
    await until(() => { try { lockLibrary(libraryRoot(dir))(); return true; } catch { return false; } });
  }
  async function inLibrary(expression, page) {
    await quitLibrary();
    return inside(library, expression, page);
  }
  const whole = id => `const r = await db.loadSession(d, ${JSON.stringify(id)}).catch(() => null);
    if (!r) return null;
    const screen = await new Promise((resolve, reject) => { const q = indexedDB.open('abxScreen'); q.onsuccess = () => resolve(q.result); q.onerror = () => reject(q.error); });
    const all = store => new Promise(resolve => { if (!screen.objectStoreNames.contains(store)) return resolve([]); const q = screen.transaction(store).objectStore(store).index('session').getAll(${JSON.stringify(id)}); q.onsuccess = () => resolve(q.result); });
    const lanes = await all('lanes'), gops = await all('gops');
    screen.close();
    return { session: r.session, tabs: r.tabs, steps: r.steps, pages: JSON.stringify(r.chunks), chunks: r.chunks.length,
      key: await db.get(d, 'abxEchoKeys', ${JSON.stringify(id)}), lanes: lanes.map(l => [l.laneId, l.tabId, l.kind]), gops: gops.map(g => [g.laneId, g.t0, g.bytes || g.f?.[2] || 0]),
      sessions: (await db.listSessions(d)).map(s => s.id) };`;
  const complete = recording => {
    assert.ok(recording, 'the recording is there');
    assert.ok(recording.steps.some(step => step.kind === 'click'), 'its click is there');
    assert.ok(recording.pages.includes('"confirmed"'), 'its last page change is there');
  };
  async function agentHolds(folder, id) {
    const unlock = await until(() => { try { return lockProfile(folder); } catch (e) { if (e.code !== 'busy') throw e; } });
    try { return await inside(folder, whole(id), 'agent.html'); } finally { unlock(); }
  }

  try {
    // ---------- a person's backup folder, which nothing here may touch ----------
    fs.mkdirSync(path.join(backups, 'r-' + 'ab'.repeat(32)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(backups, 'r-' + 'ab'.repeat(32), 's-abcdef123456.abx'), 'ABXSAFE1 a personal recording');
    fs.writeFileSync(path.join(backups, 'r-' + 'ab'.repeat(32), 'm.abx'), 'ABXSAFE1 its name');
    const backupBefore = tree(backups);

    for (const name of ['a', 'b', 'c']) await pin(profileFolder(root, name));
    await pin(library);
    console.log(label, 'profiles ready');

    // ---------- two starts at once, one of them drawing an ID that is already taken ----------
    fs.writeFileSync(taken, '');
    const [a, b] = await Promise.all([
      cliAsync(['start', 'Mail anna.k@example.test for Zorblat Quix', '--profile', 'a'], null, { OFFVIEW_TEST_TAKEN_ONCE: taken }),
      cliAsync(['start', 'Second', '--profile', 'b'], null, { OFFVIEW_TEST_TAKEN_ONCE: taken }),
    ]);
    assert.ok(!fs.existsSync(taken), 'one start met a taken ID');
    assert.match(a.id, ID);
    assert.match(b.id, ID);
    assert.notEqual(a.id, b.id);
    const reserved = fs.readdirSync(path.join(libraryRoot(dir), 'ids'));
    assert.equal(reserved.length, 3, 'the taken ID, and one for each recording');
    assert.ok(reserved.includes(a.id) && reserved.includes(b.id));
    console.log(label, 'two recordings started at once with reserved IDs; a taken ID was drawn again');

    // ---------- work, a chat tab, posted turns, made-up video ----------
    const clientA = await connect(a.address), clientB = await connect(b.address);
    const ctx = clientA.contexts()[0];
    const work = ctx.pages()[0];
    await work.goto(site + '/work');
    await work.click('button');
    await work.fill('#q', TYPED);
    await work.locator('#q').blur();
    const chat = await ctx.newPage();
    await chat.goto(site + '/chat');
    await chat.fill('#q', CHAT_TYPED);
    await chat.locator('#q').blur();
    const pageB = clientB.contexts()[0].pages()[0];
    await pageB.goto(site + '/other');
    await pageB.click('button');
    await delay(1500);
    const mine = { dir, owner: ownerOf(a), id: a.id };
    assert.ok(await callTask(mine, 'say', { text: SAID, role: 'person' }));
    assert.ok(await callTask({ dir, owner: ownerOf(a) }, 'say', { text: 'Booking it now.' }), 'the only live recording of this task needs no ID');
    await assert.rejects(callTask({ dir, owner: ownerOf(b), id: a.id }, 'say', { text: 'intruder' }), { code: 'not_found' });
    const asked = Date.now();
    await assert.rejects(callTask(mine, 'stop', {}), e => e.code === 'conflict' && e.hint === `Run: offview stop ${a.id}`, 'stop goes through the stop command');
    await assert.rejects(callTask(mine, 'start', {}), e => e.code === 'conflict' && /offview start/.test(e.hint));
    assert.ok(Date.now() - asked < 5000, 'refused at once');
    const { worker, close: closeWorker } = await workerOf(a.id);
    const made = await worker.evaluate(async ({ id, site }) => {
      const open = name => new Promise((resolve, reject) => { const q = indexedDB.open(name); q.onsuccess = () => resolve(q.result); q.onerror = () => reject(q.error); });
      const done = tx => new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = tx.onabort = () => reject(tx.error); });
      const get = q => new Promise(resolve => { q.onsuccess = () => resolve(q.result); });
      const afr = await open('afr');
      const tabs = await get(afr.transaction('tabs').objectStore('tabs').index('session').getAll(id));
      const chatTab = tabs.find(t => String(t.url).startsWith(site + '/chat')), workTab = tabs.find(t => String(t.url).startsWith(site + '/work'));
      const tx = afr.transaction(['tabs', 'sessions'], 'readwrite');
      tx.objectStore('tabs').put({ ...chatTab, chat: { v: 1, source: 'page', at: Date.now(), by: 'mark' } });
      const session = await get(tx.objectStore('sessions').get(id));
      tx.objectStore('sessions').put({ ...session, chatSource: { v: 1, source: 'page', tabId: chatTab.tabId } });
      await done(tx);
      const screen = await open('abxScreen');
      const stx = screen.transaction(['lanes', 'gops'], 'readwrite');
      const now = Date.now();
      for (const [laneId, tab, kind] of [[-1, workTab, 'tab'], [-2, chatTab, 'tab'], [-3, workTab, 'still']]) {
        const data = new TextEncoder().encode('made-up frames of lane ' + laneId + ' ').map((x, i) => x ^ (i & 7));
        stx.objectStore('lanes').put({ sessionId: id, laneId, tabId: tab.tabId, kind, label: 'Made-up ' + kind, state: 'ended', codec: 'avc1.42001f', w: 1280, h: 720, startedAt: now - 1000, endedAt: now, lastFrameAt: now, bytes: data.length, frames: 2, gops: 1 });
        stx.objectStore('gops').put({ sessionId: id, laneId, t0: now - 1000, t1: now, n: 2, codec: 'avc1.42001f', w: 1280, h: 720, bytes: data.length, ts: Float64Array.from([now - 1000, now]), sizes: Uint32Array.from([10, data.length - 10]), keys: Uint8Array.from([1, 0]), data, open: false });
      }
      await done(stx);
      const sessionNow = await get(afr.transaction('sessions').objectStore('sessions').get(id));
      const key = await get(afr.transaction('abxEchoKeys').objectStore('abxEchoKeys').get(id));
      return { chatTab: chatTab.tabId, workTab: workTab.tabId, tags: sessionNow.typed.h, key };
    }, { id: a.id, site });
    await until(async () => {
      made.tags = await worker.evaluate(id => new Promise(resolve => {
        const q = indexedDB.open('afr');
        q.onsuccess = () => { q.result.transaction('sessions').objectStore('sessions').get(id).onsuccess = e => resolve(e.target.result.typed.h); };
      }), a.id);
      return [TYPED, CHAT_TYPED].every(word => tagsOf(made.key, word).every(tag => made.tags.includes(tag)));
    }, 15000, 'the typed words to be tagged');
    await closeWorker();
    const before = await callTask(mine, 'recording.get', {});
    assert.ok(!JSON.stringify(before).includes('Zanzibar'), 'an agent reads typed words masked');

    // ---------- a last word, then both stop at the same moment ----------
    await work.fill('#q', TYPED + ' ' + LAST);
    await Promise.all([clientA.close(), clientB.close()]);
    const [stopA, stopB] = await Promise.all([cliAsync(['stop', a.id], a.token), cliAsync(['stop', b.id], b.token)]);
    for (const [start, stop] of [[a, stopA], [b, stopB]]) {
      assert.equal(stop.state, 'saved', JSON.stringify(stop));
      assert.equal(stop.saved, true);
      assert.match(stop.location, /library on this machine/);
      assert.equal(stop.takeAway, `offview export ${start.id} --as file`);
      const saved = savedRecord(dir, start.id);
      assert.equal(saved.state, 'saved');
      assert.equal(saved.owner, ownerOf(start));
      assert.ok(!('address' in saved) && !JSON.stringify(saved).includes(start.token));
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(libraryRoot(dir), 'tasks', start.id + '.json')).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(path.join(libraryRoot(dir), 'inbox')), []);
    assert.equal(activeTasks(root).length, 0);
    console.log(label, 'two recordings stopped at the same moment are both saved');

    // ---------- the agent can read and export after its browser is gone; nobody else can ----------
    const after = await callLibrary(mine, 'recording.get', {});
    assert.equal(after.recording.id, a.id);
    assert.ok(!JSON.stringify(after).includes('Zanzibar'));
    const labels = read => read.steps.filter(s => s.kind !== 'chat').map(s => s.label);
    assert.deepEqual(labels(after).slice(0, labels(before).length), labels(before), 'the same words are masked for the agent as before');
    await assert.rejects(callLibrary({ dir, owner: ownerOf(b), id: a.id }, 'recording.get', {}), { code: 'not_found' });
    await assert.rejects(callLibrary({ dir, owner: sha('someone else'), id: a.id }, 'recording.export', {}), { code: 'not_found' });
    await assert.rejects(callLibrary(mine, 'say', { text: 'late' }), { code: 'conflict' });
    await assert.rejects(callLibrary(mine, 'settings.set', {}), { code: 'conflict' });
    const listed = await listRecordings({ dir, owner: ownerOf(a) });
    assert.deepEqual(listed.recordings.map(r => r.id), [a.id]);
    assert.equal(listed.recordings[0].name, after.recording.name, 'a listed recording is named as recording.get names it');
    // an address, and a name Offview knows as a person only from the recorded page
    for (const word of ['anna.k', 'Zorblat']) assert.ok(!JSON.stringify(listed).includes(word) && !JSON.stringify(after).includes(word), word + ' is masked for the agent');
    const late = { rows: [{ ts: Date.now(), role: 'agent', text: 'The ferry is booked.', intent: 'result' }], src: 'post' };
    await assert.rejects(appendChat({ ...mine, id: b.id }, late), { code: 'not_found' }, 'a late reply is added only for the task that made the recording');
    const hers = { dir, owner: ownerOf(b), id: b.id };
    assert.equal((await appendChat(hers, late)).added, 1, 'a late reply joins the saved recording');
    assert.equal((await appendChat(hers, late)).added, 0, 'once');
    assert.equal(listed.hidden, 1, 'the other task\'s recording is counted, not shown');
    await assert.rejects(exportFile({ dir, owner: ownerOf(b), id: a.id, out: path.join(dir, 'stolen.offview') }), { code: 'not_found' });
    assert.ok(!fs.existsSync(path.join(dir, 'stolen.offview')));

    // ---------- the library's copy: complete, with the last word, the video, the chat, the tags and their key ----------
    const check = saved => {
      complete(saved);
      assert.ok(saved.pages.includes(LAST), 'the word typed just before Stop is in the saved copy');
      assert.deepEqual(new Set(saved.session.typed.h), new Set([...made.tags, ...saved.session.typed.h]), 'every typed-word tag came along');
      assert.ok(tagsOf(made.key, TYPED + ' ' + LAST).every(tag => saved.session.typed.h.includes(tag)), 'and the last word\'s');
      assert.equal(saved.key, made.key, 'with its key');
      assert.deepEqual(saved.lanes.sort(), [[-1, made.workTab, 'tab'], [-2, made.chatTab, 'tab'], [-3, made.workTab, 'still']].sort());
      assert.equal(saved.gops.length, 3);
      assert.ok(saved.gops.every(g => g[2] > 20));
      assert.deepEqual(saved.steps.filter(s => s.kind === 'chat').map(s => s.text), [SAID, 'Booking it now.']);
      assert.equal(saved.tabs.find(t => t.tabId === made.chatTab).chat.source, 'page');
      assert.equal(saved.session.startedBy.keyed, true);
      assert.ok(!JSON.stringify(saved.session).includes(a.address.split('/').at(-1)), 'the private address is not in the recording');
      assert.deepEqual(saved.sessions.sort(), [a.id, b.id].sort(), 'the library holds the two agent recordings and nothing else');
    };
    check(await inLibrary(whole(a.id)));
    check(await inLibrary(whole(a.id)));
    assert.equal(JSON.stringify(await callLibrary(mine, 'recording.get', {})), JSON.stringify(after), 'the same after the library restarted');
    for (const name of ['a', 'b']) assert.equal(await agentHolds(profileFolder(root, name), name === 'a' ? a.id : b.id), null, 'the agent browser keeps no copy');
    console.log(label, 'the library copy is complete and the agent browsers kept none');

    // ---------- the take-away file ----------
    const take = path.join(dir, 'take');
    fs.mkdirSync(take);
    const out = path.join(take, 'first.offview');
    const exported = cli(['export', a.id, '--as', 'file', '--out', out], a.token);
    assert.equal(exported.file, out);
    assert.equal(exported.bytes, fs.statSync(out).size);
    assert.equal(exported.sha256, sha(fs.readFileSync(out)));
    assert.equal(exported.rawPixels, true);
    assert.deepEqual(exported.omitted, []);
    assert.match(exported.note, /complete, unblurred original/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600, 'readable only by this account');
    assert.ok(!JSON.stringify(exported).includes('Zanzibar'), 'the agent gets the path and details, not the contents');
    assert.match(cli(['export', a.id, '--as', 'file', '--out', out], a.token, false).error.message, /already exists/);
    assert.equal(cli(['export', a.id, '--as', 'file', '--out', path.join(take, 'other.offview')], b.token, false).ok, false, 'only the task that owns it can make the file');
    assert.ok(!fs.existsSync(path.join(take, 'other.offview')));
    const secrets = [a.token, savedRecord(dir, a.id).key, savedRecord(dir, a.id).owner, a.address.split('/').at(-1), 'keyTag', 'callerKey', 'sessionKey'];
    const first = await readFile(out);
    assert.equal(first.records[0].t, 'offview');
    assert.equal(first.records[0].v.format, 1);
    assert.equal(first.records[0].v.original, true);
    for (const word of ['Zanzibar', 'Quokka', 'Marmalade', LAST, SAID, 'confirmed']) assert.ok(first.text.includes(word), 'the original holds ' + word);
    for (const secret of secrets) assert.ok(!first.text.includes(secret), 'no private handover data in the file');
    assert.deepEqual(Object.keys(first.session.startedBy).sort(), ['agent', 'keyed', 'screen', 'via'].filter(k => k in first.session.startedBy).sort());
    assert.ok(!('typed' in first.session) && !('handover' in first.session));
    assert.equal(first.of('lane').length, 3);
    assert.equal(first.of('gop').length, 3);
    assert.equal(first.of('step').filter(r => r.v.kind === 'chat').length, 2);
    assert.equal(first.typed.key, made.key);
    const libraryTags = (await inLibrary(whole(a.id))).session.typed.h;
    assert.ok(first.typed.h.every(tag => libraryTags.includes(tag)));
    for (const word of [TYPED + ' ' + LAST, CHAT_TYPED]) assert.ok(tagsOf(made.key, word).every(tag => first.typed.h.includes(tag)), 'the file blurs ' + word);

    // the person hides the conversation in Studio: the file leaves it out with everything behind it
    assert.ok(await inLibrary(`return chrome.runtime.sendMessage({ cmd: 'session.chatHidden', id: ${JSON.stringify(a.id)}, hidden: true });`));
    const hiddenOut = path.join(take, 'hidden.offview');
    const hiddenExport = await exportFile({ dir, owner: ownerOf(a), id: a.id, out: hiddenOut });
    assert.equal(hiddenExport.omitted.length, 2);
    assert.match(hiddenExport.omitted[0], /conversation is hidden.*2 messages/);
    assert.match(hiddenExport.omitted[1], /chat page was left out.*video and stills/);
    const hidden = await readFile(hiddenOut);
    assert.deepEqual(hidden.about.omitted, hiddenExport.omitted, 'the file says what was left out');
    assert.deepEqual(hidden.records[0].v.hidden, ['chat']);
    for (const word of [SAID, 'Halcyon', 'Booking it now', 'Marmalade', 'Zeppelin', site + '/chat']) assert.ok(!hidden.text.includes(word), 'a hidden chat is absent from the file: ' + word);
    assert.equal(hidden.of('step').filter(r => r.v.kind === 'chat' || r.v.tabId === made.chatTab).length, 0);
    assert.ok(hidden.of('tab').every(r => r.v.tabId !== made.chatTab) && hidden.of('chunk').every(r => r.v.tabId !== made.chatTab));
    assert.deepEqual(hidden.of('lane').map(r => r.v.laneId).sort((x, y) => x - y), [-3, -1], 'the chat page\'s video stays behind');
    assert.deepEqual(hidden.of('gop').map(r => r.v.laneId).sort((x, y) => x - y), [-3, -1]);
    assert.ok(tagsOf(made.key, CHAT_TYPED).every(tag => !hidden.typed.h.includes(tag)), 'no tag identifies a word that is only in the hidden chat');
    assert.ok(tagsOf(made.key, TYPED + ' ' + LAST).every(tag => hidden.typed.h.includes(tag)));
    for (const word of ['Zanzibar', LAST, 'confirmed']) assert.ok(hidden.text.includes(word));
    for (const secret of secrets) assert.ok(!hidden.text.includes(secret));
    assert.ok(await inLibrary(`return chrome.runtime.sendMessage({ cmd: 'session.chatHidden', id: ${JSON.stringify(a.id)}, hidden: false });`));
    console.log(label, 'the take-away file holds the original, and leaves out a hidden chat with its page, video and tags');

    // what the library shows for the words, to compare on the second machine
    const guide = id => `await import('./shared/words.js'); await import('./shared/given-names.js'); await import('./shared/privacy.js'); await import('./shared/detect.js');
      const P = globalThis.ABX.privacy, D = globalThis.ABX.detect;
      const settings = P.withDefaults({});
      const { recordingSopMarkdown } = await import('./core/studio-sop.js');
      const { md } = await recordingSopMarkdown(${JSON.stringify(id)}, { dbm: db, settings, P, D });
      const row = await db.get(d, 'sessions', ${JSON.stringify(id)}), key = await db.get(d, 'abxEchoKeys', ${JSON.stringify(id)});
      const find = text => D.findAll(text, { typed: { key, h: row.typed.h }, typedStrict: true, names: false }).filter(m => m.kind === 'typed').map(m => text.slice(m.start, m.end));
      return { md, blurred: find(${JSON.stringify('You typed ' + TYPED + ' ' + LAST + ' and pressed Test, not Marmalade Zeppelin')}) };`;
    const here = await inLibrary(guide(a.id));
    assert.ok(here.blurred.join(' ').includes('Zanzibar Quokka'), 'Studio\'s blur finds the typed words in the library');
    assert.ok(!here.md.includes('Zanzibar'));
    fs.writeFileSync(path.join(take, 'expect.json'), JSON.stringify({ id: a.id, guide: here.md, blurred: here.blurred, key: made.key, tags: first.typed.h, chatTab: made.chatTab, workTab: made.workTab }));

    // ---------- stopping the process at each step of a handover ----------
    const copies = {};
    const libraryIds = [a.id, b.id];
    async function killAt(halt, who, keepPackage) {
      const stalls = halt === 'stall';
      const env = stalls ? { OFFVIEW_TEST_STALL_IMPORT: marker } : { OFFVIEW_TEST_HALT: halt, OFFVIEW_TEST_HALT_ONCE: marker };
      const start = cli(['start', 'Step ' + halt, '--profile', 'c'], null, true, env);
      const client = await connect(start.address);
      const page = client.contexts()[0].pages()[0];
      await page.goto(site + '/step');
      await page.click('button');
      await (await client.contexts()[0].newPage()).goto(site + '/idle');
      await delay(1200);
      if (stalls) {
        // one made-up video lane, so there is something in the other database to lose
        const own = await workerOf(start.id);
        await own.worker.evaluate(async id => {
          const screen = await new Promise(resolve => { const q = indexedDB.open('abxScreen'); q.onsuccess = () => resolve(q.result); });
          const tx = screen.transaction(['lanes', 'gops'], 'readwrite'), now = Date.now(), data = new Uint8Array(64).fill(7);
          tx.objectStore('lanes').put({ sessionId: id, laneId: -1, tabId: 1, kind: 'tab', state: 'ended', startedAt: now - 500, endedAt: now, lastFrameAt: now, bytes: 64, frames: 1, gops: 1 });
          tx.objectStore('gops').put({ sessionId: id, laneId: -1, t0: now - 500, t1: now, n: 1, bytes: 64, ts: Float64Array.from([now - 500]), sizes: Uint32Array.from([64]), keys: Uint8Array.from([1]), data, open: false });
          await new Promise(resolve => { tx.oncomplete = resolve; });
        }, start.id);
        await own.close();
      }
      await client.close();
      const { task, folder } = activeTasks(root).find(t => t.task.id === start.id);
      const inbox = path.join(libraryRoot(dir), 'inbox', start.id);
      // The controller that serves this handover is started by this keeper, with this step's instructions, as soon
      // as the keeper knows of the Stop. Where the test wants the finished package itself, it holds the library's
      // lock meanwhile: nobody takes the package in, and it stays as it is until the next command.
      await quitLibrary();
      const held = keepPackage && lockLibrary(libraryRoot(dir));
      fs.writeFileSync(marker, '');
      let result;
      if (who === 'keeper') {
        // nobody is waiting: the keeper is told to stop, saves by itself and is ended at the step
        process.kill(task.pid, 'SIGTERM');
        await until(() => !alive(task.pid), 40000, 'the keeper to end at ' + halt);
        assert.ok(!fs.existsSync(marker), 'the keeper was ended at ' + halt);
        assert.ok(activeTasks(root).some(t => t.task.id === start.id), 'its task file is still there');
        // one complete copy right now: the library's once it confirmed, else the agent's original
        if (savedRecord(dir, start.id)) complete(await inLibrary(whole(start.id)));
        else complete(await agentHolds(folder, start.id));
        if (keepPackage) {
          fs.cpSync(inbox, copies[keepPackage] = path.join(dir, 'copy-' + keepPackage), { recursive: true });
          held();
        }
        // the next command finishes it
        const status = cli(['status']);
        result = status.recovered?.find(r => r.id === start.id);
        assert.ok(result, 'the next command finished the handover: ' + JSON.stringify(status));
        assert.equal(result.saved, true, JSON.stringify(result));
        assert.equal(result.state, 'saved');
      } else {
        // the controller is ended at the step while Stop waits; the keeper starts another and Stop still says saved
        result = cli(['stop', start.id], start.token);
        assert.ok(!fs.existsSync(marker), 'the controller was ended at ' + halt);
        assert.equal(result.state, 'saved', JSON.stringify(result));
        if (stalls) {
          const saved = await inLibrary(whole(start.id));
          complete(saved);
          assert.deepEqual([saved.lanes.length, saved.gops.length], [1, 1], 'the video came with it, once');
        }
      }
      fs.rmSync(marker, { force: true });
      assert.equal(savedRecord(dir, start.id).state, 'saved');
      assert.ok(!activeTasks(root).some(t => t.task.id === start.id));
      libraryIds.push(start.id);
      console.log(label, 'ended the', who, 'at', halt, '-> saved, one copy');
      return start;
    }
    await killAt('openSync:after:recording\\.abx\\.part$', 'keeper');
    await killAt('renameSync:after:recording\\.abx$', 'keeper');
    await killAt('renameSync:after:private\\.json$', 'keeper');
    const trimmed = await killAt('renameSync:after:manifest\\.json$', 'keeper', 'trimmed');
    await killAt('openSync:before:recording\\.abx$#1', 'controller');
    await killAt('openSync:before:recording\\.abx$#2', 'controller');
    await killAt('stall', 'controller');
    await killAt('renameSync:before:tasks[\\\\/]s\\d+\\.json$', 'controller');
    await killAt('renameSync:after:tasks[\\\\/]s\\d+\\.json$', 'controller');
    const deleted = await killAt('renameSync:after:manifest\\.json$', 'keeper', 'deleted');
    await killAt('appendFileSync:after:"stage":"confirmed"', 'keeper');
    await killAt('rmSync:before:active\\.json$', 'keeper');
    // ---------- the agent browser cannot remove its own copy at once (a file is still finishing a write) ----------
    for (const times of [2, 20]) {
      fs.writeFileSync(marker, '');
      const start = cli(['start', 'Refused ' + times, '--profile', 'c'], null, true, { OFFVIEW_TEST_REFUSE_CLEAR: marker, OFFVIEW_TEST_REFUSE_TIMES: String(times) });
      const client = await connect(start.address);
      await client.contexts()[0].pages()[0].goto(site + '/refused');
      await client.contexts()[0].pages()[0].click('button');
      await delay(1200);
      await client.close();
      const folder = profileFolder(root, 'c');
      const stop = cli(['stop', start.id], start.token);
      fs.rmSync(marker, { force: true });
      assert.equal(stop.state, 'saved', 'the library confirmed, so it is saved whatever the removal did: ' + JSON.stringify(stop));
      assert.equal(stop.saved, true);
      const events = fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(e => e.event.startsWith('handover-clear'));
      if (times === 2) {
        assert.equal(stop.cleanup, undefined);
        assert.deepEqual(events.at(-1), { ...events.at(-1), event: 'handover-clear', attempts: 3 }, 'asked again until it went');
        assert.ok(!activeTasks(root).some(t => t.task.id === start.id));
      } else {
        // it never went: still saved, and the next command removes the copy before the profile is used again
        assert.equal(stop.cleanup, 'pending');
        assert.equal(events.at(-1).event, 'handover-clear-pending');
        assert.equal(activeTasks(root).find(t => t.task.id === start.id).task.state, 'saving');
        const status = cli(['status']);
        assert.equal(status.recovered.find(r => r.id === start.id).saved, true, JSON.stringify(status));
        assert.ok(!activeTasks(root).some(t => t.task.id === start.id));
      }
      assert.equal(await agentHolds(folder, start.id), null, 'the agent browser\'s copy is gone');
      libraryIds.push(start.id);
    }
    console.log(label, 'a copy the agent browser could not remove at once never turned saved into failed, and was removed');

    // every one of them is in the library once, whole, and no agent browser kept a copy
    await ensureLibrary(dir);
    await until(() => fs.readdirSync(path.join(libraryRoot(dir), 'inbox')).length === 0, 20000, 'left-over packages to be removed');
    for (const id of libraryIds.slice(2)) {
      const saved = await inLibrary(whole(id));
      complete(saved);
      assert.deepEqual(saved.sessions.sort(), [...libraryIds].sort(), 'each recording is in the library exactly once');
    }
    assert.equal(await agentHolds(profileFolder(root, 'c'), libraryIds.at(-1)), null);
    assert.deepEqual(await inside(profileFolder(root, 'c'), 'return (await db.listSessions(d)).map(s => s.id);', 'agent.html'), [], 'the named profile keeps its sign-ins and no recording');
    console.log(label, 'twelve interrupted handovers each ended as one complete copy');

    // ---------- deletes and trims stay, after restarts and after a handover is repeated ----------
    const tabsBefore = (await inLibrary(whole(trimmed.id))).tabs.length;
    const trim = await inLibrary(`return chrome.runtime.sendMessage({ cmd: 'session.trim', id: ${JSON.stringify(trimmed.id)}, dropIdleTabs: true });`);
    assert.ok(!trim.error && trim.droppedTabs.length === 1, JSON.stringify(trim));
    await inLibrary(`return chrome.runtime.sendMessage({ cmd: 'session.delete', id: ${JSON.stringify(deleted.id)} });`);
    const left = libraryIds.filter(id => id !== deleted.id).sort();
    const afterEdit = await inLibrary(whole(trimmed.id));
    assert.equal(afterEdit.tabs.length, tabsBefore - 1);
    assert.deepEqual(afterEdit.sessions.sort(), left);
    // the confirmation is lost and the same package arrives again, for both
    for (const [name, start] of [['trimmed', trimmed], ['deleted', deleted]]) {
      fs.rmSync(path.join(libraryRoot(dir), 'tasks', start.id + '.json'));
      fs.cpSync(copies[name], path.join(libraryRoot(dir), 'inbox', start.id), { recursive: true });
    }
    await quitLibrary();
    await ensureLibrary(dir);
    await until(() => savedRecord(dir, trimmed.id) && savedRecord(dir, deleted.id) && fs.readdirSync(path.join(libraryRoot(dir), 'inbox')).length === 0, 30000, 'the repeated handovers to be confirmed');
    for (let restart = 0; restart < 2; restart++) {
      const again = await inLibrary(whole(trimmed.id));
      assert.equal(again.tabs.length, tabsBefore - 1, 'the trim stays');
      complete(again);
      assert.deepEqual(again.sessions.sort(), left, 'the deleted recording stays deleted');
    }
    // another recording that claims an ID the library already took in is refused, not written over
    const forged = path.join(libraryRoot(dir), 'inbox', trimmed.id);
    fs.cpSync(copies.trimmed, forged, { recursive: true });
    const manifest = readRecord(path.join(forged, 'manifest.json'));
    fs.writeFileSync(path.join(forged, 'manifest.json'), JSON.stringify({ ...manifest, instance: 'e'.repeat(64) }));
    fs.rmSync(path.join(libraryRoot(dir), 'tasks', trimmed.id + '.json'));
    await ensureLibrary(dir);
    const refusal = await until(() => readRecord(path.join(forged, 'refused.json')), 30000, 'the refusal');
    assert.equal(refusal.reason, 'conflict');
    fs.rmSync(forged, { recursive: true });
    fs.cpSync(copies.trimmed, forged, { recursive: true });
    await until(() => savedRecord(dir, trimmed.id), 30000, 'the true handover to be confirmed again');
    assert.equal((await inLibrary(whole(trimmed.id))).tabs.length, tabsBefore - 1);
    console.log(label, 'a trim and a delete stayed through restarts, a repeated handover and a forged one');

    // ---------- a copy that fails: "failed", and the original is kept ----------
    await quitLibrary();
    const inboxRoot = path.join(libraryRoot(dir), 'inbox');
    fs.rmSync(inboxRoot, { recursive: true });
    fs.writeFileSync(inboxRoot, 'not a folder');
    const failing = cli(['start', 'Copy fails', '--profile', 'c']);
    const failClient = await connect(failing.address);
    await failClient.contexts()[0].pages()[0].goto(site + '/fails');
    await failClient.contexts()[0].pages()[0].click('button');
    await delay(1200);
    await failClient.close();
    const failed = cli(['stop', failing.id], failing.token);
    assert.equal(failed.state, 'failed', JSON.stringify(failed));
    assert.equal(failed.saved, false);
    assert.ok(failed.failure.note);
    const tries = () => fs.readFileSync(path.join(profileFolder(root, 'c'), 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(e => /^handover-(failed|again)$/.test(e.event)).map(e => e.event);
    assert.deepEqual(tries().slice(-5), ['handover-failed', 'handover-again', 'handover-failed', 'handover-again', 'handover-failed'], 'it tried three times by itself before it said failed');
    assert.match(failed.location, /original kept/);
    assert.equal(savedRecord(dir, failing.id), undefined);
    const status = cli(['status']).tasks.find(t => t.id === failing.id);
    assert.equal(status.state, 'failed');
    assert.ok(status.failure.reason);
    complete(await agentHolds(profileFolder(root, 'c'), failing.id));
    assert.match(cli(['start', 'Busy', '--profile', 'c'], null, false).error.message, /pending recovery/);
    fs.rmSync(inboxRoot);
    const retried = cli(['stop', failing.id], failing.token);
    assert.equal(retried.saved, true, JSON.stringify(retried));
    assert.equal(retried.state, 'saved');
    libraryIds.push(failing.id);
    complete(await inLibrary(whole(failing.id)));
    assert.equal(await agentHolds(profileFolder(root, 'c'), failing.id), null);
    console.log(label, 'a copy that failed three times reported failed, kept the original, and was saved when its owner stopped it again');

    // ---------- a failed copy is tried again by itself, beside another agent's command, never inside it ----------
    await quitLibrary();
    fs.rmSync(inboxRoot, { recursive: true });
    fs.writeFileSync(inboxRoot, 'not a folder');
    const stuck = cli(['start', 'Stuck', '--profile', 'c']);
    const stuckClient = await connect(stuck.address);
    await stuckClient.contexts()[0].pages()[0].goto(site + '/stuck');
    await stuckClient.contexts()[0].pages()[0].click('button');
    await delay(1200);
    await stuckClient.close();
    assert.equal(cli(['stop', stuck.id], stuck.token).state, 'failed');
    fs.rmSync(inboxRoot);
    const stuckFile = path.join(profileFolder(root, 'c'), 'active.json');
    // within a minute of the failure nothing is tried: another agent's status leaves it as it is
    assert.equal(cli(['status']).tasks.find(t => t.id === stuck.id).state, 'failed');
    await delay(1500);
    assert.equal(readRecord(stuckFile).autoTries, undefined);
    // A try by itself that cannot even open the browser (this profile's browser note is away) is a failed try: it is
    // counted once and written down as failed, and no command of anybody takes the recording up inside itself.
    const events = name => fs.readFileSync(path.join(profileFolder(root, 'c'), 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(e => e.event === name).length;
    const setBack = () => { const task = readRecord(stuckFile); writeRecord(stuckFile, { ...task, failure: { ...task.failure, at: Date.now() - 61000 } }); };
    const browserNote = path.join(profileFolder(root, 'c'), 'browser.json');
    fs.renameSync(browserNote, browserNote + '.away');
    setBack();
    const recoveries = events('recover');
    cli(['status']);
    const unopened = await until(() => { const task = readRecord(stuckFile); return task.state === 'failed' && task.autoTries === 1 && task; }, 30000, 'the try without a browser to be written down as failed');
    assert.equal(unopened.rescue, undefined);
    assert.match(unopened.failure.note, /Cannot verify/);
    assert.equal(events('rescue-failed'), 1);
    for (let i = 0; i < 4; i++) {
      const again = cli(['status']);
      assert.equal(again.tasks.find(t => t.id === stuck.id).state, 'failed');
      assert.equal(again.recovered, undefined, 'status did not take it up itself');
    }
    await delay(1500);
    assert.equal(readRecord(stuckFile).autoTries, 1, 'within a minute of that try nothing is tried');
    assert.equal(events('recover'), recoveries + 1, 'one try, and none inside a command');
    fs.renameSync(browserNote + '.away', browserNote);
    // A try whose process was ended on its way (the computer restarted) leaves its mark in the task file. The next
    // command of anybody writes it down as failed and goes on; it does not finish that hand-over itself.
    const cutAt = Date.now() - 5000;
    writeRecord(stuckFile, { ...readRecord(stuckFile), state: 'saving', autoTries: 2, rescue: cutAt });
    const afterCut = cli(['status']);
    assert.equal(afterCut.recovered, undefined, 'status did not take it up itself');
    assert.equal(afterCut.tasks.find(t => t.id === stuck.id).state, 'failed');
    const cut = readRecord(stuckFile);
    assert.deepEqual([cut.state, cut.rescue, cut.autoTries, cut.failure.reason, cut.failure.at], ['failed', undefined, 2, 'interrupted', cutAt]);
    assert.match(cli(['start', 'Busy', '--profile', 'c'], null, false).error.message, /pending recovery/);
    assert.equal(events('recover'), recoveries + 1);
    assert.equal(savedRecord(dir, stuck.id), undefined);
    complete(await agentHolds(profileFolder(root, 'c'), stuck.id));
    console.log(label, 'a try by itself that could not open the browser, and one cut off on its way, were written down as failed; four more status calls tried nothing');
    // a minute later (the failure's time is set back): another agent's start answers at once, and the rescue runs beside it
    const failedTask = readRecord(stuckFile);
    writeRecord(stuckFile, { ...failedTask, failure: { ...failedTask.failure, at: Date.now() - 61000 } });
    const began = Date.now();
    const other = cli(['start', 'Somebody else', '--profile', 'b']);
    const startTook = Date.now() - began;
    assert.match(other.id, ID);
    assert.equal(savedRecord(dir, stuck.id), undefined, 'the start did not wait for the rescue');
    const rescued = await until(() => savedRecord(dir, stuck.id), 60000, 'the stuck recording to be saved by itself');
    assert.equal(rescued.state, 'saved');
    // the library has it first; then the try clears the recorder's copy and removes the task file
    await until(() => !activeTasks(root).some(t => t.task.id === stuck.id), 30000, 'its task file to go');
    assert.equal(cli(['stop', other.id], other.token).state, 'saved');
    libraryIds.push(stuck.id, other.id);
    complete(await inLibrary(whole(stuck.id)));
    assert.equal(await agentHolds(profileFolder(root, 'c'), stuck.id), null);
    console.log(label, `a recording left failed was saved by itself beside another agent's start, which took ${(startTook / 1000).toFixed(1)} s`);

    // ---------- a copy that fails once: nobody hears of it ----------
    await quitLibrary();
    fs.rmSync(inboxRoot, { recursive: true });
    fs.writeFileSync(inboxRoot, 'not a folder');
    const once = cli(['start', 'Copy fails once', '--profile', 'c']);
    const onceClient = await connect(once.address);
    await onceClient.contexts()[0].pages()[0].goto(site + '/once');
    await onceClient.contexts()[0].pages()[0].click('button');
    await delay(1200);
    await onceClient.close();
    const triedBefore = tries().length;
    const stopping = cliAsync(['stop', once.id], once.token);
    await until(() => tries().length > triedBefore + 1, 20000, 'the first try to fail');
    fs.rmSync(inboxRoot);
    const cured = await stopping;
    assert.equal(cured.state, 'saved', JSON.stringify(cured));
    assert.equal(cured.failure, undefined);
    assert.deepEqual(tries().slice(triedBefore), ['handover-failed', 'handover-again'], 'one failure, one more try, and that one saved');
    libraryIds.push(once.id);
    complete(await inLibrary(whole(once.id)));
    assert.equal(await agentHolds(profileFolder(root, 'c'), once.id), null);
    console.log(label, 'a copy that failed once was tried again by itself, and Stop said saved');

    // ---------- Studio: the library's own pages, and a Stop that arrives while it is being opened ----------
    const racing = cli(['start', 'During Studio', '--profile', 'c']);
    const raceClient = await connect(racing.address);
    await raceClient.contexts()[0].pages()[0].goto(site + '/race');
    await raceClient.contexts()[0].pages()[0].click('button');
    await delay(1200);
    await raceClient.close();
    await quitLibrary();
    const [studio, raced] = await Promise.all([
      display ? cliAsync(['studio', a.id], null, { DISPLAY: display }) : openStudio({ dir, id: a.id, window: false }),
      cliAsync(['stop', racing.id], racing.token),
    ]);
    assert.equal(studio.opened, true);
    assert.equal(studio.id, a.id);
    assert.equal(studio.window, !!display);
    assert.equal(raced.state, 'saved', JSON.stringify(raced));
    libraryIds.push(racing.id);
    assert.deepEqual(await libraryState(dir), { open: true, window: !!display, pid: readRecord(path.join(libraryRoot(dir), 'controller.json')).pid });
    if (display) {
      // a handover and an export while the window is open use that browser, not a second one
      const again = cli(['start', 'Window open', '--profile', 'c']);
      const client = await connect(again.address);
      await client.contexts()[0].pages()[0].goto(site + '/long');
      await client.contexts()[0].pages()[0].waitForFunction('document.querySelectorAll("#l p").length === 12');
      await client.contexts()[0].pages()[0].click('button');
      await delay(1200);
      await client.close();
      assert.equal(cli(['stop', again.id], again.token).state, 'saved');
      libraryIds.push(again.id);
      assert.equal((await libraryState(dir)).window, true);
      // a long one: the open window's browser read the package from disk, in a tab that is not in the window
      assert.equal(savedRecord(dir, again.id).saved.took.by, 'file', JSON.stringify(savedRecord(dir, again.id).saved));
      assert.equal((await callLibrary(mine, 'recording.get', { steps: false })).recording.id, a.id);
      console.log(label, 'Studio opened the library in a window; a Stop during the reopening and one with the window open were saved');
    } else console.log(label, 'the library opened its Studio page without a window; a Stop during that was saved (a real window needs --with-display)');
    complete(await inLibrary(whole(racing.id)));
    // its owner deletes it: gone from the library, and its task file no longer answers
    const racer = { dir, owner: ownerOf(racing), id: racing.id };
    await callLibrary(racer, 'recording.delete', {});
    await assert.rejects(callLibrary(racer, 'recording.get', {}), { code: 'not_found' });
    assert.equal(savedRecord(dir, racing.id).state, 'deleted');
    assert.equal(await inLibrary(whole(racing.id)), null);
    libraryIds.splice(libraryIds.indexOf(racing.id), 1);

    // ---------- an unnamed profile is deleted once its recording is in the library ----------
    const unnamed = cli(['start', 'Unnamed', '--browser', browser]);
    const { folder: unnamedFolder } = activeTasks(root).find(t => t.task.id === unnamed.id);
    assert.match(path.basename(unnamedFolder), /^[a-f0-9]{32}\.temp$/);
    const unnamedClient = await connect(unnamed.address);
    await unnamedClient.contexts()[0].pages()[0].goto(site + '/unnamed');
    await unnamedClient.contexts()[0].pages()[0].click('button');
    await delay(1200);
    await unnamedClient.close();
    assert.ok(fs.existsSync(path.join(unnamedFolder, 'data')));
    assert.equal(cli(['stop', unnamed.id], unnamed.token).state, 'saved');
    await until(() => !fs.existsSync(path.join(unnamedFolder, 'data')), 10000, 'the unnamed browser profile to be deleted');
    assert.ok(fs.existsSync(path.join(unnamedFolder, 'keeper.log')) && !fs.existsSync(path.join(unnamedFolder, 'active.json')));
    complete(await inLibrary(whole(unnamed.id)));
    libraryIds.push(unnamed.id);
    console.log(label, 'an unnamed profile was deleted after its recording reached the library');

    // ---------- a long recording: the library browser reads the package from disk itself ----------
    const long = cli(['start', 'Long', '--profile', 'c']);
    const longClient = await connect(long.address);
    const longPage = longClient.contexts()[0].pages()[0];
    await longPage.goto(site + '/long');
    await longPage.waitForFunction('document.querySelectorAll("#l p").length === 12');
    await longPage.click('button');
    await delay(1200);
    await longClient.close();
    const started = Date.now();
    assert.equal(cli(['stop', long.id], long.token).state, 'saved');
    const stopTook = Date.now() - started;
    const { saved: kept } = savedRecord(dir, long.id);
    assert.ok(kept.bytes > 6 * 1024 * 1024, 'long enough to go as a file: ' + kept.bytes);
    assert.equal(kept.took.by, 'file', JSON.stringify(kept.took));
    assert.equal(savedRecord(dir, a.id).saved.took.by, 'pipe', 'a short one goes through the pipe, which is quicker for it');
    const longEvents = fs.readFileSync(path.join(profileFolder(root, 'c'), 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(longEvents.some(e => e.event === 'package-took' && e.bytes === kept.bytes) && longEvents.some(e => e.event === 'library-took' && e.by === 'file'), 'the keeper notes what each part took');
    complete(await inLibrary(whole(long.id)));
    assert.equal(await agentHolds(profileFolder(root, 'c'), long.id), null, 'the agent browser\'s copy is gone');
    libraryIds.push(long.id);
    console.log(label, `a ${(kept.bytes / 1e6).toFixed(1)} MB recording went into the library as a file it read from disk (Stop took ${(stopTook / 1000).toFixed(1)} s)`);

    // ---------- a browser nobody controls still runs on the library's profile ----------
    // (what an ended controller leaves for a moment). A new browser there leaves at once; the library waits for the
    // old one to go, and the Stop is saved, not failed.
    const held = cli(['start', 'Profile held', '--profile', 'c']);
    const heldClient = await connect(held.address);
    await heldClient.contexts()[0].pages()[0].goto(site + '/held');
    await heldClient.contexts()[0].pages()[0].click('button');
    await delay(1200);
    await heldClient.close();
    await quitLibrary();
    const stray = spawn(browser, ['--headless=new', '--no-first-run', '--password-store=basic', '--use-mock-keychain', '--user-data-dir=' + path.join(library, 'data'), 'about:blank'], { stdio: 'ignore' });
    await delay(1500);
    assert.equal(stray.exitCode, null, 'the other browser is running');
    setTimeout(() => stray.kill('SIGKILL'), 2000);
    const heldStop = await cliAsync(['stop', held.id], held.token);
    assert.equal(heldStop.state, 'saved', JSON.stringify(heldStop));
    assert.equal(stray.signalCode, 'SIGKILL', 'the Stop waited until the other browser had gone');
    complete(await inLibrary(whole(held.id)));
    libraryIds.push(held.id);
    console.log(label, 'a browser left running on the library\'s profile for two seconds did not fail the Stop');

    // ---------- the whole computer pauses: the recording names the gap ----------
    const paused = cli(['start', 'Paused', '--profile', 'c']);
    const pausedClient = await connect(paused.address);
    await pausedClient.contexts()[0].pages()[0].goto(site + '/paused');
    await pausedClient.contexts()[0].pages()[0].click('button');
    await delay(1200);
    if (process.platform !== 'win32') {
      const { task } = activeTasks(root).find(t => t.task.id === paused.id);
      const before = Date.now();
      for (const pid of [task.pid, task.browserPid]) process.kill(pid, 'SIGSTOP');
      await delay(6000);
      for (const pid of [task.browserPid, task.pid]) process.kill(pid, 'SIGCONT');
      const named = await until(() => cli(['status']).tasks.find(t => t.id === paused.id && t.gap?.reason === 'paused'), 10000, 'the pause to be named');
      assert.ok(named.gap.to - named.gap.from >= 5500 && named.gap.from >= before - 1000 && named.gap.to <= Date.now(), JSON.stringify(named.gap));
      assert.match(named.gap.note, /Nothing ran for [67] seconds/);
      await pausedClient.contexts()[0].pages()[0].evaluate(() => { document.querySelector('button').textContent = 'after the pause'; });
      await delay(1500);
    }
    await pausedClient.close();
    const pausedStop = cli(['stop', paused.id], paused.token);
    assert.equal(pausedStop.state, 'saved', JSON.stringify(pausedStop));
    libraryIds.push(paused.id);
    if (process.platform !== 'win32') {
      assert.equal(pausedStop.gap.reason, 'paused', 'Stop names it too');
      const saved = await inLibrary(whole(paused.id));
      complete(saved);
      assert.ok(saved.pages.includes('after the pause'), 'recording went on after the pause');
      const gap = saved.steps.find(step => step.kind === 'gap' && step.reason === 'paused');
      assert.ok(gap && gap.to - gap.from >= 5500, 'the saved recording holds the gap: ' + JSON.stringify(saved.steps.filter(step => step.kind === 'gap')));
      console.log(label, 'a six-second pause of the keeper and the browser was named in status, Stop and the saved recording');
    }

    // ---------- an interrupted recording: the gap starts at the busy tab's last saved moment, not the latest of any tab ----------
    {
      const unlock = await until(() => { try { return lockProfile(profileFolder(root, 'c')); } catch (e) { if (e.code !== 'busy') throw e; } });
      const quiet = await openBrowser({ root, folder: profileFolder(root, 'c') });
      try {
        const control = await connectWorker(quiet, dir);
        const mark = await control.evaluate(`(async () => {
          const d = await new Promise(resolve => { const q = indexedDB.open('afr'); q.onsuccess = () => resolve(q.result); });
          const id = 's1700000000000001', t = 1700000000000;
          const tx = d.transaction(['sessions', 'chunks2'], 'readwrite');
          tx.objectStore('sessions').put({ id, startedAt: t, endedAt: null, version: 2, typed: { v: 1, h: [] } });
          for (const [tabId, pageId, t1] of [[1, 'busy', t + 50000], [2, 'quiet', t + 53000], [3, 'long-idle', t + 1000]]) {
            tx.objectStore('chunks2').put({ sessionId: id, tabId, pageId, seq: 0, t0: t1 - 500, t1, n: 1, raw: 2, z: new Uint8Array(2) });
          }
          await new Promise(resolve => { tx.oncomplete = resolve; });
          const mark = await ABX.sessions.markInterrupted(id, t + 60000, null);
          await ABX.handover.clear(id);
          return mark;
        })()`);
        assert.equal(mark.keptUntil, 1700000053000, 'the recording ends at its last saved moment');
        assert.equal(mark.from, 1700000050000, 'the gap may begin where the busy tab last saved');
        assert.deepEqual(mark.tabs, [{ tabId: 1, keptUntil: 1700000050000 }, { tabId: 2, keptUntil: 1700000053000 }]);
      } finally { await quiet.close(); unlock(); }
      console.log(label, 'an interrupted recording names the earliest moment a recently busy tab last saved');
    }

    // ---------- nothing of the person's was touched ----------
    assert.equal(tree(backups), backupBefore, 'the backup folder is byte for byte and time for time as it was');
    assert.equal(fs.existsSync(fslog) ? fs.readFileSync(fslog, 'utf8') : '', '', 'no Offview process opened, listed or changed the backup folder');
    assert.deepEqual((await inLibrary(whole(a.id))).sessions.sort(), [...libraryIds].filter(id => id !== deleted.id).sort(), 'the library holds the agent recordings and nothing else');
    assert.equal(new Set(fs.readdirSync(path.join(libraryRoot(dir), 'ids'))).size, fs.readdirSync(path.join(libraryRoot(dir), 'ids')).length);
    console.log(label, 'the personal backup folder was never opened and no other recording appeared');
    await quitLibrary();
    return { dir, take, server };
  } catch (e) {
    server.close();
    console.error(label, 'left in', dir);
    throw e;
  }
}

// ---------- a second computer, offline, with only the file ----------
async function secondMachine(take, browser, label) {
  const expect = JSON.parse(fs.readFileSync(path.join(take, 'expect.json'), 'utf8'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovl2-'));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true }); // Offview refuses a folder others can read
  const root = taskRoot(dir);
  const library = privateDir(path.join(libraryRoot(dir), 'profile.named'));
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  await (await openBrowser({ root, folder: library, browser })).close();
  const look = async (expression, page = 'library.html') => {
    const pid = readRecord(path.join(libraryRoot(dir), 'controller.json'))?.pid;
    if (pid) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    await until(() => { try { lockLibrary(libraryRoot(dir))(); return true; } catch { return false; } });
    const b = await openBrowser({ root, folder: library });
    try {
      const view = await extensionPage(b, page);
      return await view.evaluate(`import('./db.js').then(async db => { const d = await db.openDB(); ${expression} })`);
    } finally { await b.close(); }
  };
  try {
    const opened = await openStudio({ dir, file: path.join(take, 'first.offview'), window: false });
    assert.equal(opened.id, expect.id, 'an empty library keeps the recording\'s own ID');
    const again = await openStudio({ dir, file: path.join(take, 'first.offview'), window: false });
    assert.notEqual(again.id, expect.id, 'the same file again becomes another recording and never replaces the first');
    const hidden = await openStudio({ dir, file: path.join(take, 'hidden.offview'), window: false });
    await assert.rejects(openStudio({ dir, file: path.join(take, 'expect.json'), window: false }), /not a whole Offview recording file/);
    const got = await look(`const id = ${JSON.stringify(expect.id)};
      const r = await db.loadSession(d, id);
      const screen = await new Promise(resolve => { const q = indexedDB.open('abxScreen'); q.onsuccess = () => resolve(q.result); });
      const all = store => new Promise(resolve => { const q = screen.transaction(store).objectStore(store).index('session').getAll(id); q.onsuccess = () => resolve(q.result); });
      const lanes = await all('lanes'), gops = await all('gops');
      await import('./shared/words.js'); await import('./shared/given-names.js'); await import('./shared/privacy.js'); await import('./shared/detect.js');
      const P = globalThis.ABX.privacy, D = globalThis.ABX.detect;
      const { recordingSopMarkdown } = await import('./core/studio-sop.js');
      const { md } = await recordingSopMarkdown(id, { dbm: db, settings: P.withDefaults({}), P, D });
      const row = await db.get(d, 'sessions', id), key = await db.get(d, 'abxEchoKeys', id);
      const find = text => D.findAll(text, { typed: { key, h: row.typed.h }, typedStrict: true, names: false }).filter(m => m.kind === 'typed').map(m => text.slice(m.start, m.end));
      const other = await db.loadSession(d, ${JSON.stringify(hidden.id)});
      return { session: r.session, steps: r.steps, tabs: r.tabs.length, pages: JSON.stringify(r.chunks), key, lanes: lanes.length, gops: gops.map(g => g.f?.[2] || g.bytes), md,
        blurred: find(${JSON.stringify('You typed Zanzibar Quokka Xylophone and pressed Test, not Marmalade Zeppelin')}),
        sessions: (await db.listSessions(d)).map(s => s.id), hidden: JSON.stringify(other), hiddenTabs: other.tabs.length };`);
    assert.ok(got.steps.some(step => step.kind === 'click') && got.pages.includes('"confirmed"') && got.pages.includes('Xylophone'));
    assert.deepEqual(got.steps.filter(s => s.kind === 'chat').map(s => s.text), ['Please book the Halcyon ferry', 'Booking it now.']);
    assert.equal(got.lanes, 3);
    assert.equal(got.gops.length, 3);
    assert.equal(got.key, expect.key);
    assert.deepEqual([...got.session.typed.h].sort(), [...expect.tags].sort());
    assert.equal(got.session.imported, true);
    assert.ok(!('handover' in got.session) && !got.session.startedBy.keyTag && !got.session.startedBy.callerKey, 'a file is never a handover and grants nothing');
    assert.equal(got.md, expect.guide, 'the guide hides the same words as in the library');
    assert.deepEqual(got.blurred, expect.blurred, 'Studio\'s blur finds the same words as in the library');
    assert.deepEqual(got.sessions.sort(), [expect.id, again.id, hidden.id].sort());
    assert.ok(!got.hidden.includes('Halcyon') && !got.hidden.includes('Marmalade') && got.hiddenTabs === got.tabs - 1, 'the hidden chat did not travel');
    // it plays: Studio opens it and builds its timeline
    const b = await openBrowser({ root, folder: library });
    try {
      const view = await extensionPage(b, 'viewer.html?session=' + expect.id);
      const played = await until(() => view.evaluate(`(() => { const x = window.__abx; return x && x.stage && x.model ? { tabs: x.model.tabs.length, steps: x.model.steps.length, error: document.querySelector('.load-error, .vb-error')?.textContent || null } : null; })()`), 30000, 'Studio to open the recording');
      assert.ok(played.tabs >= 2 && played.steps >= 3 && !played.error, JSON.stringify(played));
    } finally { await b.close(); }
    console.log(label, 'the file opened and played on a second computer' + (process.env.OFFVIEW_TEST_OFFLINE ? ', offline' : '') + ', with the same words hidden');
  } finally {
    const pid = readRecord(path.join(libraryRoot(dir), 'controller.json'))?.pid;
    if (pid) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    await delay(500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes('--second-machine')) {
  const at = process.argv.indexOf('--second-machine');
  await secondMachine(process.argv[at + 1], process.argv[at + 2], process.argv[at + 3]);
  process.exit(0);
}

const builds = [[stock, 'Stock Chrome'], [testing, 'Chrome for Testing']].filter(([exe]) => !process.env.ONLY || exe === process.env.ONLY);
// Without a network at all where this account may make such a place (as the hosted checks do); else as it is.
const offline = process.platform === 'linux' && spawnSync('sudo', ['-n', 'unshare', '--net', 'true']).status === 0;
for (const [browser, label] of builds) {
  const s = await suite(browser, label);
  s.server.close();
  // the first computer is gone: only the files it made are left
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'ovl-files-'));
  fs.cpSync(s.take, files, { recursive: true });
  fs.rmSync(s.dir, { recursive: true, force: true });
  const args = [fileURLToPath(import.meta.url), '--second-machine', files, browser, label];
  const user = os.userInfo().username;
  const run = offline
    ? spawnSync('sudo', ['-n', 'unshare', '--net', 'sh', '-c', 'ip link set lo up && exec runuser -u "$0" -- env "HOME=$1" OFFVIEW_TEST_OFFLINE=1 "OFFVIEW_CHROME_FOR_TESTING=$2" "$3" "$4" "$5" "$6" "$7" "$8"', user, os.homedir(), testing, process.execPath, ...args], { stdio: 'inherit', timeout: 240000 })
    : spawnSync(process.execPath, args, { stdio: 'inherit', timeout: 240000, env: { ...process.env, NODE_OPTIONS: '', OFFVIEW_TEST_DOOR: '' } });
  assert.equal(run.status, 0, 'the second computer');
  if (!offline) console.log(label, 'second computer: the network was not cut (no rights to make an offline place here)');
  fs.rmSync(files, { recursive: true, force: true });
}
console.log('Library, Stop means saved, and the take-away file passed');
