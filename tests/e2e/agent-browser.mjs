import assert from 'node:assert/strict';
import { workerURL } from './worker-url.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { extensionURL, openBrowser } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { DebugPipe } from '../../agent/relay.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { powershellPath, restrictToUser } from '../../agent/winacl.mjs';
import { activeTasks, profileFolder, taskRoot, lockProfile, readRecord } from '../../agent/tasks.mjs';
import { savedRecording } from './library-lib.mjs';
import { useDoor } from './inside-door.mjs';

const display = process.platform === 'darwin' || (process.argv.includes('--with-display') && process.env.DISPLAY);
for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) {
  delete process.env[key];
}
const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const stock = process.env.OFFVIEW_STOCK_CHROME || (process.platform === 'darwin' && fs.existsSync(macChrome)
  ? macChrome : '/usr/bin/google-chrome-stable');
const testing = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
if (process.platform === 'win32') restrictToUser(dir, { folder: true });
const root = taskRoot(dir);
fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
const door = useDoor(dir);
let login;
const server = http.createServer((req, res) => {
  if (req.url === '/signin') {
    res.setHeader('Set-Cookie', 'lasting=yes; HttpOnly; Path=/; Max-Age=3600');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<script>localStorage.signed="yes";fetch("/report/"+navigator.webdriver)</script>');
  }
  if (req.url.startsWith('/report/')) login = req.url;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<title>${req.url}</title><button onclick="this.textContent='confirmed'">Test</button>
    <script>onmessage=e=>{if(opener)opener.postMessage(e.data+' received','*');else window.receipt=e.data}</script>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;

async function until(fn, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + fn.toString().slice(0, 100));
}

function cli(args, token, ok = true, extra = {}) {
  const env = { ...process.env, ...extra, ...(token && { OFFVIEW_TASK_TOKEN: token }) };
  const argv = ['agent/offview.mjs', ...args, '--agent-browser', '--dir', dir];
  const result = process.platform === 'win32' ? spawnSync(process.execPath, argv,
    { env, encoding: 'utf8', timeout: 70000 }) : spawnSync('/bin/sh', ['-c', '"$@"; exit $?', 'sh', process.execPath, ...argv],
    { env, encoding: 'utf8', timeout: 70000 });
  if (result.error) throw result.error;
  const out = JSON.parse(result.stdout);
  if (ok && result.status !== 0) throw new Error(out.error?.message);
  if (!ok) assert.notEqual(result.status, 0);
  return out;
}

async function authorize(folder, browser) {
  const b = await openBrowser({ root, folder, browser });
  try {
    const control = await connectWorker(b, dir);
    await assert.rejects(control.evaluate(`Promise.reject(new Error('Internal error opening database with version 6'))`),
      /Internal error opening database with version 6/);
    const page = await extensionPage(b, 'settings.html');
    const consent = await page.evaluate(`chrome.runtime.sendMessage({cmd:'agent.consent',set:{enabled:true,autoStopMinutes:1}})`);
    assert.equal(consent.enabled, true);
    assert.equal(consent.autoStopMinutes, 1);
    console.log('Pre-authorized', b.browser.version);
  } finally { await b.close(); }
}

async function shellOutput(profile) {
  const win = process.platform === 'win32';
  const shell = win ? powershellPath() : '/bin/sh';
  const args = win ? ['-NoProfile', '-NonInteractive', '-Command',
    '& $env:TEST_NODE agent/offview.mjs start Streams --agent-browser --dir $env:TEST_DIR --profile $env:TEST_PROFILE; exit $LASTEXITCODE'] :
    ['-c', '"$TEST_NODE" agent/offview.mjs start Streams --agent-browser --dir "$TEST_DIR" --profile "$TEST_PROFILE"; exit $?'];
  const child = spawn(shell, args, {
    env: { ...process.env, TEST_NODE: process.execPath, TEST_DIR: dir, TEST_PROFILE: profile },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const eof = Promise.all([once(child.stdout, 'end'), once(child.stderr, 'end')]);
  child.stdout.on('data', data => { out += data; });
  child.stderr.resume();
  const [code] = await once(child, 'exit');
  try {
    assert.equal(code, 0);
    assert.ok(await Promise.race([eof, delay(3000, false, { ref: false })]), 'both streams closed with the shell');
    const start = JSON.parse(out);
    assert.ok(activeTasks(root).some(t => t.task.id === start.id && t.task.state === 'recording'));
    assert.equal(cli(['stop', start.id], start.token).state, 'saved');
    console.log('Shell returned EOF on stdout and stderr with the keeper running');
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

// Stop hands the recording to the library and the agent profile keeps no copy, so it is read back from there.
async function readBack(folder, start, interrupted = false) {
  const unlock = await until(() => {
    try { return lockProfile(folder); } catch (e) { if (e.code !== 'busy') throw e; }
  });
  const b = await openBrowser({ root, folder });
  try {
    const page = await extensionPage(b);
    assert.deepEqual(await page.evaluate(`import('./db.js').then(async db => (await db.listSessions(await db.openDB())).map(s => s.id))`), [], 'the agent profile keeps no recording');
  } finally { await b.close(); unlock(); }
  {
    const recording = await savedRecording(dir, start.id);
    assert.ok(recording, 'the library holds the recording');
    assert.equal(recording.session.id, start.id);
    assert.ok(recording.chunks.length > 0);
    assert.ok(recording.steps.some(step => step.kind === 'click'));
    assert.ok(JSON.stringify(recording.chunks).includes('"confirmed"'));
    assert.ok(!JSON.stringify(recording).includes(start.address.split('/').at(-1)));
    if (interrupted) {
      assert.equal(recording.session.stopReason, 'interrupted');
      assert.equal(recording.session.interrupted.keptUntil, recording.session.endedAt);
      assert.ok(recording.session.endedAt > recording.session.startedAt);
    }
    return recording;
  }
}

async function connect(address) {
  try { return await chromium.connectOverCDP(address, { timeout: 10000 }); }
  catch { throw new Error('Could not connect to private relay.'); }
}

// Offview's own side of a running task's browser, which the task's address does not show.
async function inside() {
  const browser = await connect(await door(activeTasks(root)[0].task.pid));
  const ctx = browser.contexts()[0];
  return { ctx, worker: ctx.serviceWorkers().find(w => w.url() === workerURL), close: () => browser.close() };
}

async function accessChecks(start, page) {
  const { folder, task } = activeTasks(root)[0];
  const origin = new URL(start.address.replace('ws:', 'http:')).origin;
  assert.ok(!fs.existsSync(path.join(folder, 'data', 'DevToolsActivePort')));
  if (process.platform === 'linux') {
    const sockets = execFileSync('ss', ['-ltnp'], { encoding: 'utf8' });
    assert.ok(!sockets.includes(`pid=${task.browserPid},`));
    assert.ok(sockets.includes(`127.0.0.1:${new URL(origin).port}`));
    assert.equal(fs.statSync(path.join(folder, 'active.json')).mode & 0o777, 0o600);
    if (spawnSync('sudo', ['-n', '-u', 'nobody', 'true']).status === 0) {
      const other = (...args) => spawnSync('sudo', ['-n', '-u', 'nobody', ...args], { encoding: 'utf8' });
      assert.equal(other('test', '-r', path.join(folder, 'active.json')).status, 1);
      for (const p of ['/json/version', '/json/list', '/' + '1'.repeat(64) + '/json/version']) {
        assert.equal(other('curl', '-s', '-m', '3', '-o', '/dev/null', '-w', '%{http_code}', origin + p).stdout, '404');
      }
      console.log('Second account denied');
    } else console.log('Second account not run: sudo -u nobody unavailable');
  }
  assert.equal(await page.evaluate(address => new Promise(resolve => {
    const ws = new WebSocket(address);
    ws.onopen = () => resolve('open');
    ws.onerror = () => resolve('refused');
  }), start.address), 'refused');
  const raw = new WebSocket(start.address);
  await once(raw, 'open', { signal: AbortSignal.timeout(5000) });
  const response = once(raw, 'message', { signal: AbortSignal.timeout(5000) });
  raw.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  assert.deepEqual(JSON.parse((await response)[0].data), { id: 1, result: {} });
  raw.close();
  const status = JSON.stringify(cli(['status']));
  for (const secret of [start.address, start.token, task.key, 'Confidential']) assert.ok(!status.includes(secret));
  assert.equal(cli(['stop', start.id], 'wrong', false).ok, false);
}

async function clients(profile, folder) {
  const start = cli(['start', 'Confidential', '--profile', profile]);
  assert.ok(start.recording && start.token);
  assert.ok(fs.statSync(start.downloads).isDirectory());
  assert.ok(cli(['start', 'Busy', '--profile', profile], null, false).error.message.includes(start.id));
  const a = await connect(start.address);
  const b = await connect(start.address.replace('ws:', 'http:'));
  const ctx = a.contexts()[0];
  assert.deepEqual(ctx.pages().map(p => p.url()), ['about:blank']);
  const first = ctx.pages()[0];
  await first.goto(site + '/first');
  await accessChecks(start, first);
  const sessions = await Promise.all([a.newBrowserCDPSession(), b.newBrowserCDPSession()]);
  await sessions[0].send('Browser.close');
  assert.ok((await sessions[1].send('Browser.getVersion')).product);
  const pages = [first, ...await Promise.all([a, b].map(async (client, i) => {
    const page = await client.contexts()[0].newPage();
    await page.goto(site + `/client${i}`);
    return page;
  }))];
  const popup = first.waitForEvent('popup');
  await first.evaluate(() => { window.child = open('/popup', 'child'); });
  const child = await popup;
  await child.waitForLoadState();
  pages.push(child);
  const windows = () => Promise.all(pages.map(async p => {
    const session = await ctx.newCDPSession(p);
    const { windowId } = await session.send('Browser.getWindowForTarget');
    await session.detach();
    return windowId;
  }));
  await until(async () => new Set(await windows()).size === pages.length);
  await first.evaluate(() => child.postMessage('message', '*'));
  await first.waitForFunction(() => window.receipt === 'message received');
  assert.ok(await first.evaluate(() => open('/renamed', 'child') === child));
  await child.waitForURL(site + '/renamed', { timeout: 5000 });
  await delay(500);
  await Promise.all(pages.map(async p => {
    assert.equal(await p.locator('button').count(), 1, new URL(p.url()).pathname);
    await p.click('button', { timeout: 5000 });
  }));
  const pending = await ctx.newCDPSession(first);
  pending.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }).catch(() => {});
  await a.close();
  await delay(1500);
  const survivor = b.contexts()[0].pages().find(p => p.url().endsWith('/first'));
  await survivor.evaluate(() => child.close());
  await survivor.waitForFunction(() => child.closed);
  assert.equal(await survivor.locator('button').textContent(), 'confirmed');
  await b.close();
  const stopped = cli(['stop', start.id], start.token);
  assert.equal(stopped.state, 'saved');
  assert.equal(stopped.counts.captured, pages.length);
  await assert.rejects(connect(start.address));
  await until(() => !fs.existsSync(start.downloads));
  const recording = await readBack(folder, start);
  assert.equal(new Set(recording.chunks.map(c => c.tabId)).size, pages.length);
  assert.equal(new Set(recording.steps.filter(s => s.kind === 'click').map(s => s.tabId)).size, pages.length);
  console.log('First tab, two clients, page popup, private relay, disconnect and Stop passed');
}

function mcpStart(profile) {
  const script = `
    import { callTool } from './agent/mcp.mjs';
    import { browserCommand } from './agent/keeper.mjs';
    const client = { call: (cmd, args) => new Promise((resolve, reject) => {
      browserCommand(cmd, [args.name], { dir: process.argv[1], profile: process.argv[2] }, resolve).catch(reject);
    }) };
    const response = await callTool('offview_start', { name: 'MCP' }, client);
    process.stdout.write(response.content[0].text);
  `;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, dir, profile], { timeout: 30000 }));
}

async function crash(profile, folder, victim) {
  const start = victim === 'pid' ? mcpStart(profile) : cli(['start', 'Crash', '--profile', profile]);
  const client = await connect(start.address);
  const page = client.contexts()[0].pages()[0];
  await page.goto(site + '/crash');
  await delay(500);
  await page.click('button');
  await delay(3500);
  const { task } = activeTasks(root)[0];
  const gone = once(client, 'disconnected');
  process.kill(task[victim], 'SIGKILL');
  await gone;
  const recovered = victim === 'pid'
    ? await until(() => cli(['status']).recovered?.find(r => r.id === start.id && r.state === 'interrupted'), 30000)
    : cli(['stop', start.id], start.token);
  assert.equal(recovered.gap.reason, 'interrupted');
  assert.equal(recovered.hiddenBrowser, true, 'the result says a hidden browser was used');
  assert.equal(cli(['status']).recovered, undefined, 'nothing left to recover opens nothing');
  await readBack(folder, start, true);
  const log = fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8');
  assert.ok(![task.address, task.key, task.instance, task.owner].some(value => log.includes(value)));
  const events = log.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(e => e.event === 'recover' && e.previousPid === task.pid));
  if (victim === 'browserPid') assert.ok(events.some(e => e.pid === task.pid && e.event === 'browser-exit' && (e.signal || e.code !== 0)));
  console.log('Killed', victim, 'and recovered the same recording and its gap');
}

async function blockedStatus(profile, folder) {
  const start = cli(['start', 'Blocked status', '--profile', profile]);
  const client = await connect(start.address);
  const page = client.contexts()[0].pages()[0];
  const events = () => fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(from);
  const active = path.join(folder, 'active.json');
  await page.goto(site + '/blocked');
  await delay(1500);
  const from = fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').length;
  const before = readRecord(active);
  fs.chmodSync(active, 0o400);
  fs.chmodSync(folder, 0o500);
  try {
    await page.click('button');
    await until(() => events().some(e => e.event === 'status-file-blocked' && e.file === 'active'), 30000);
    await delay(2500);
    assert.deepEqual(readRecord(active), before);
    assert.equal(await page.textContent('button'), 'confirmed');
  } finally {
    fs.chmodSync(folder, 0o700);
    fs.chmodSync(active, 0o600);
  }
  await until(() => events().some(e => e.event === 'status-file-restored'));
  assert.equal(events().filter(e => e.event === 'status-file-blocked').length, 1);
  assert.ok(readRecord(active).lastActivity > before.lastActivity);
  await client.close();
  assert.equal(cli(['stop', start.id], start.token).state, 'saved');
  await readBack(folder, start);
  console.log('A blocked status file was logged and retried without ending the recording');
}

// A browser that stops answering is named in the keeper's log after 15 seconds; the recording is not ended for it
// and goes on when the browser does.
async function silent(profile, folder) {
  const start = cli(['start', 'Silent', '--profile', profile]);
  const client = await connect(start.address);
  const page = client.contexts()[0].pages()[0];
  await page.goto(site + '/silent');
  await delay(1500);
  const from = fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').length;
  const events = () => fs.readFileSync(path.join(folder, 'keeper.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(from);
  const { task } = activeTasks(root).find(t => t.task.id === start.id);
  const stopped = Date.now();
  process.kill(task.browserPid, 'SIGSTOP');
  let named;
  try {
    named = await until(() => events().find(e => e.event === 'recorder-silent'), 40000);
  } finally {
    process.kill(task.browserPid, 'SIGCONT');
  }
  assert.deepEqual([named.command, named.target, named.worker, named.storage, named.database], ['recording check', 'extension worker', false, false, false], JSON.stringify(named));
  assert.ok(named.waitedMs >= 15000 && named.waitedMs < 25000, JSON.stringify(named));
  assert.ok(Math.abs(Date.parse(named.since) - stopped) < 3000, 'since: the moment the browser stopped');
  if (process.platform === 'linux') assert.equal(named.browserCpu, 0, 'a stopped process uses no processor');
  const back = await until(() => events().find(e => e.event === 'recorder-answers'), 30000);
  assert.ok(back.afterMs >= 15000);
  assert.equal(events().filter(e => e.event === 'recorder-silent').length, 1, 'said once');
  assert.equal(readRecord(path.join(folder, 'active.json')).state, 'recording');
  await page.click('button');
  await delay(1500);
  await client.close();
  assert.equal(cli(['stop', start.id], start.token).state, 'saved');
  await readBack(folder, start);
  console.log(`A browser stopped for ${Math.round(named.waitedMs / 1000)} s was named in the log (worker, storage and database silent, processor ${named.browserCpu}), and the recording went on and was saved`);
}

async function forcedFailure(browser, testingBuild) {
  const folder = profileFolder(root, testingBuild ? 'fallback' : undefined);
  await authorize(folder, browser);
  const original = DebugPipe.prototype.send;
  let failed = false;
  DebugPipe.prototype.send = async function (method, ...args) {
    if (!failed && method === 'Extensions.loadUnpacked') {
      failed = true;
      throw new Error('Forced extension load failure');
    }
    return original.call(this, method, ...args);
  };
  let b;
  try {
    b = await openBrowser({ root, folder, browser });
    assert.equal(b.fallback, testingBuild ? 'Chrome for Testing extension flag' : 'Chrome for Testing');
    await connectWorker(b, dir);
    const page = await extensionPage(b);
    const result = await page.evaluate(`window.offview.call('start',{scope:'all',sessionKey:'fallback-test',screen:'off'},'offview')`);
    assert.ok(result.result?.recording);
    const inherited = await b.evaluate(`globalThis.ABX.sessions.active().find(s => s.sessionId === ${JSON.stringify(result.result.sessionId)}).autopilot.idleMinutes`);
    assert.equal(inherited, 1, 'a recording the keeper did not start keeps the idle setting');
    await b.pipe.send('Target.createTarget', { url: site + '/fallback', newWindow: true });
    await delay(1500);
    const stop = await page.evaluate(`window.offview.call('stop',{sessionKey:'fallback-test',export:'none'})`);
    assert.equal(stop.result.recordingSummary.capturedTabs, 1);
    console.log('Forced failure recovered:', b.fallback);
  } finally {
    DebugPipe.prototype.send = original;
    await b?.close();
  }
}

async function idle(profile) {
  const start = cli(['start', 'Automatic stop', '--profile', profile, '--idle-timeout', '0.06']);
  const client = await connect(start.address);
  await delay(4100);
  assert.equal(cli(['status']).tasks[0].id, start.id);
  await client.close();
  await until(() => activeTasks(root).length === 0);
  await assert.rejects(connect(start.address));
  console.log('Idle deadline waits for the last client');
}

async function keeperClocks(profile) {
  const start = cli(['start', 'Owned clocks', '--profile', profile, '--idle-timeout', '60']);
  const client = await connect(start.address);
  const ctx = client.contexts()[0];
  const { worker, close } = await inside();
  try {
    const advance = ms => worker.evaluate(async offset => {
      const now = Date.now;
      Date.now = () => now() + offset;
      try { return await globalThis.ABX.sessions.checkIdle(); } finally { Date.now = now; }
    }, ms);
    await ctx.pages()[0].goto(site + '/clocks');
    await delay(1000);
    assert.deepEqual(await advance(70000), [], 'Settings must not terminate a connected keeper task');
    assert.deepEqual(await advance(9 * 3600000), [], 'the eight-hour deadline belongs to the keeper');
  } finally {
    await close();
    await client.close();
    if (activeTasks(root).length) cli(['stop'], start.token);
  }
  console.log('Keeper owns all task clocks despite the profile idle setting');
}

async function drain(profile, folder, trigger) {
  const start = cli(['start', 'Last batch', '--profile', profile, '--idle-timeout', trigger === 'idle' ? '0.025' : '30']);
  const client = await connect(start.address);
  const ctx = client.contexts()[0];
  const page = ctx.pages()[0];
  const { ctx: own, worker, close } = await inside();
  const panel = await own.newPage();
  await panel.goto(extensionURL + 'popup.html');
  await page.goto(site + '/last');
  await delay(1100);
  await worker.evaluate(() => {
    const read = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function () {
      const value = await read.call(this);
      await new Promise(resolve => setTimeout(resolve, 5500));
      return value;
    };
  });
  await page.click('button');
  if (trigger === 'panel') {
    await panel.evaluate(sessionId => {
      chrome.runtime.sendMessage({ cmd: 'agents.stop', sessionId }).catch(() => {});
    }, start.id);
  }
  if (trigger === 'signal') process.kill(activeTasks(root)[0].task.pid, 'SIGTERM');
  await client.close();
  if (trigger === 'command') cli(['stop'], start.token);
  await until(() => !activeTasks(root).length, 45000);
  await close().catch(() => {});
  await readBack(folder, start);
  console.log('Last delayed page batch survived Stop via', trigger);
}

async function foreground(profile) {
  const child = spawn(process.execPath, ['agent/offview.mjs', 'start', 'Foreground', '--foreground', '--agent-browser', '--profile', profile, '--dir', dir],
    { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, CODEX_THREAD_ID: 'test-thread' } });
  const exit = once(child, 'exit');
  let output = '';
  child.stdout.on('data', data => { output += data; });
  const start = await until(() => {
    if (!output.endsWith('\n')) return;
    return JSON.parse(output);
  });
  assert.ok(!start.token && start.address);
  const { task, folder } = activeTasks(root)[0];
  assert.equal(task.pid, child.pid);
  const client = await connect(start.address);
  await client.contexts()[0].pages()[0].goto(site + '/foreground');
  const stop = cli(['stop', '--keep-open'], null, true, { CODEX_THREAD_ID: 'test-thread' });
  assert.equal(stop.keptOpen, true);
  assert.equal(cli(['status']).tasks[0].state, 'open');
  assert.ok(await (await client.newBrowserCDPSession()).send('Browser.getVersion'));
  await client.close();
  cli(['stop'], null, true, { CODEX_THREAD_ID: 'test-thread' });
  assert.equal((await exit)[0], 0);
  assert.equal(readRecord(path.join(folder, task.instance + '.json')).state, 'saved');
  console.log('Foreground keeper, session reconnect and keep-open passed');
}

async function signin(profile, browser) {
  login = undefined;
  const child = spawn(process.execPath, ['agent/offview.mjs', 'signin', site + '/signin', '--profile', profile, '--browser', browser, '--dir', dir],
    { env: { ...process.env, DISPLAY: display }, stdio: ['ignore', 'ignore', 'pipe'] });
  let notice = '';
  child.stderr.on('data', data => { notice += data; });
  const exit = once(child, 'exit');
  await until(() => login);
  assert.equal(login, '/report/false');
  assert.match(notice, /act as you.*conversation titles/);
  const pid = Number(execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim().split(/\s+/)[0]);
  const args = fs.existsSync(`/proc/${pid}/cmdline`)
    ? fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    : execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' });
  assert.doesNotMatch(args, /remote-debugging|load-extension|--headless/);
  process.kill(pid, 'SIGTERM');
  assert.equal((await exit)[0], 0);
  const start = cli(['start', 'Reuse', '--profile', profile]);
  const client = await connect(start.address);
  const context = client.contexts()[0];
  const page = context.pages()[0];
  await page.goto(site);
  assert.ok((await context.cookies()).some(cookie => cookie.name === 'lasting'));
  assert.equal(await page.evaluate(() => localStorage.signed), 'yes');
  await client.close();
  cli(['stop'], start.token);
  await delay(1000);
  const shown = cli(['start', 'Shown', '--show', '--profile', profile], null, true, { DISPLAY: display });
  assert.match(shown.warning, /slowly/);
  const visible = await connect(shown.address);
  const ctx = visible.contexts()[0];
  await ctx.newPage();
  const { worker, close } = await inside();
  assert.equal(await worker.evaluate(async () => (await chrome.windows.getAll()).length), 1);
  await close();
  await visible.close();
  cli(['stop'], shown.token);
  console.log('Ordinary sign-in, headless cookie reuse and shared visible window passed');
}

try {
  for (const [profile, browser] of [['stock', stock], ['testing', testing]]) {
    if (!fs.existsSync(browser)) {
      console.log('Not run: install ' + profile + ' Chrome or set its path.');
      continue;
    }
    const folder = profileFolder(root, profile);
    await authorize(folder, browser);
    if (display) {
      await signin(profile, browser);
      if (process.platform !== 'darwin') continue;
    }
    await shellOutput(profile);
    await keeperClocks(profile);
    for (const trigger of ['panel', 'idle', 'command', ...(process.platform === 'win32' ? [] : ['signal'])]) {
      await drain(profile, folder, trigger);
    }
    await clients(profile, folder);
    if (process.platform !== 'win32') await blockedStatus(profile, folder);
    if (process.platform !== 'win32') await silent(profile, folder);
    await crash(profile, folder, 'pid');
    await crash(profile, folder, 'browserPid');
    await forcedFailure(browser, profile === 'testing');
    await idle(profile);
    await foreground(profile);
  }
} finally {
  server.close();
  for (const { task } of activeTasks(root)) {
    try { process.kill(task.pid, 'SIGTERM'); } catch {}
  }
  await delay(2000);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
