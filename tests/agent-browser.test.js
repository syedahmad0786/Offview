import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { bundleText, checkProfilePath, checkVersion, pictureSwitches, workerURL } from '../agent/browser.mjs';
import { lateOptions, windowsKeeper } from '../agent/keeper.mjs';
import { pageTargets } from '../agent/page-targets.mjs';
import { connectWorker } from '../agent/worker.mjs';
import { EXTENSION_ID } from '../extension/agent/protocol.js';
import { DebugPipe, relay } from '../agent/relay.mjs';
import { activeTasks, identity, lockProfile, profileFolder, publicStatus, readRecord, selectTask, writeRecord } from '../agent/tasks.mjs';

test('the first input gets exactly one second of relay time, independent of browser acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const pipe = new EventEmitter();
  const emit = (method, params, sessionId) => pipe.emit('event', { method, params, sessionId });
  const checks = [];
  const gaps = [];
  const answers = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  pipe.send = async (method, params, session, options) => {
    if (method === 'Target.attachToTarget') return { sessionId: params.targetId };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: session, url: 'https://example.test/', loaderId: 'doc' } } };
    if (method === 'Runtime.enable') {
      emit('Runtime.executionContextCreated', { context: {
        origin: 'chrome-extension://' + EXTENSION_ID, uniqueId: session, auxData: { type: 'isolated', frameId: session },
      } }, session);
    }
    if (method === 'Runtime.evaluate') {
      if (session === 'excluded') return { result: { value: { skip: true } } };
      checks.push([Date.now(), options.timeout]);
      if (checks.length === 1) t.mock.timers.tick(999);
      else if (checks.length === 2) t.mock.timers.tick(1);
      return { result: { value: {} } };
    }
    return {};
  };
  const pages = await pageTargets(pipe, reason => gaps.push([reason, Date.now()]));
  t.after(pages.close);
  for (const targetId of ['excluded', 'loading']) {
    emit('Target.targetCreated', { targetInfo: { type: 'page', targetId } });
  }
  await new Promise(resolve => setImmediate(resolve));
  const order = [];
  const send = (id, label) => pages.dispatch(id, 'Input.dispatchMouseEvent', id, () => {
    order.push([label, Date.now()]);
    if (label === 'press') {
      dispatched.resolve();
      return answers.promise;
    }
  });
  await send('excluded', 'skip');
  const press = send('loading', 'press');
  const release = send('loading', 'release');
  await dispatched.promise;
  assert.deepEqual(checks.slice(0, 2), [[10000, 1000], [10999, 1]]);
  assert.deepEqual(gaps, [['capture_timeout', 11000]]);
  assert.deepEqual(order, [['skip', 10000], ['press', 11000]]);
  t.mock.timers.tick(2100);
  answers.resolve();
  await Promise.all([press, release]);
  assert.deepEqual(order.at(-1), ['release', 13100]);
});

test('a worker restart repeats only what is marked safe; every other request fails at once and is sent once', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const pipe = new EventEmitter();
  const asked = [], sent = [];
  let session = 1;
  pipe.send = async method => {
    if (method === 'Target.getTargets') return { targetInfos: [{ type: 'service_worker', targetId: 'worker', url: workerURL }] };
    if (method === 'Target.attachToTarget') return { sessionId: ++session };
    return {};
  };
  let arrived;
  const evaluate = async (expression, id) => {
    if (expression.includes('connectKeeper')) return true;
    if (expression.includes('receiveKeeper')) sent.push(JSON.parse(expression.slice(expression.indexOf('{'), -1)).req.cmd);
    else asked.push([expression, id]);
    if (expression === 'safe' && id === 2) return 'answered';
    arrived();
    return new Promise(() => {});
  };
  const control = await connectWorker({ pipe, evaluate, worker: 1 }, dir);
  const restart = async run => {
    const arrival = new Promise(resolve => { arrived = resolve; });
    const result = run();
    result.catch(() => {});
    await arrival;
    pipe.emit('event', { method: 'Inspector.targetCrashed', sessionId: session });
    return result;
  };
  assert.equal(await restart(() => control.evaluate('safe', { repeat: true })), 'answered');
  await assert.rejects(restart(() => control.evaluate('unsafe')), /restarted before it answered/);
  assert.deepEqual(asked, [['safe', 1], ['safe', 2], ['unsafe', 2]]);
  const client = control.client('task');
  for (const run of [() => client.start({ scope: 'all' }), () => client.stop(), () => client.note('text'), () => client.call('recording.export', { id: 's1' })]) {
    await assert.rejects(restart(run), e => e.code === 'unavailable' && e.sent === true && /may already have run/.test(e.message));
  }
  assert.deepEqual(sent, ['start', 'stop', 'note', 'recording.export']);
});

test('Windows requires a confirmed hidden launch even on PowerShell exit zero', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper test-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const start = (code, receipt, reply) => windowsKeeper({ root }, () => {}, (exe, args, opts) => {
    assert.match(exe, /powershell.exe$/i);
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.stdio, 'ignore');
    assert.ok(!opts.detached);
    assert.match(args.at(-1), /UseShellExecute = \$true/);
    assert.match(args.at(-1), /WindowStyle = 'Hidden'/);
    const file = opts.env.OFFVIEW_LAUNCH;
    if (receipt) fs.writeFileSync(file + '.pid', receipt);
    if (reply) writeRecord(file + '.reply', { pid: process.pid, notices: [], ...reply });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', code));
    return child;
  });
  await assert.rejects(start(0), /PowerShell exited \(0\) without confirming/);
  await assert.rejects(start(1, 'Access denied'), /Access denied/);
  await assert.rejects(start(0, String(process.pid), { error: 'Database unavailable' }), /Database unavailable/);
  assert.deepEqual(await start(0, String(process.pid), { ready: { recording: true } }), { recording: true });
  assert.deepEqual(fs.readdirSync(root), []);
});

test('on Windows the late reading of a foreground start is handed over through a private file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'late test-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const late = { task: { id: 's1', key: 'k' }, folder: path.join(root, 'temp-1'), report: { pending: { until: 1 } }, tail: true };
  let told;
  const ready = await windowsKeeper(lateOptions(late), () => {}, (exe, args, opts) => {
    const file = opts.env.OFFVIEW_LAUNCH;
    assert.equal(path.dirname(file), root);
    assert.doesNotMatch(JSON.stringify(args), /temp-1/);
    told = readRecord(file);
    fs.writeFileSync(file + '.pid', String(process.pid));
    writeRecord(file + '.reply', { pid: process.pid, notices: [], ready: { late: true } });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 0));
    return child;
  });
  assert.deepEqual([ready, told], [{ late: true }, { late, root }]);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('the detached file handoff reports a startup error without output streams', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const launch = path.join(root, 'launch');
  writeRecord(launch, { root, profile: 'missing', browser: path.join(root, 'missing-browser') });
  const result = spawnSync(process.execPath, ['agent/keeper.mjs', '--launch', launch], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, OFFVIEW_LAUNCH: launch },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(readRecord(launch + '.reply').error, /missing-browser/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(launch + '.reply').mode & 0o777, 0o600);
});

test('new profile names leave room for the Windows database and journal; older names still resolve', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const name = 'signed-in';
  const named = profileFolder(root, name);
  const temp = profileFolder(root);
  const legacy = path.join(root, createHash('sha256').update(name).digest('hex') + '.named');
  const data = (dir, folder) => path.win32.join(dir, 'browsers', path.basename(folder), 'data');
  const normal = 'C:\\Users\\'.padEnd(49, 'x');
  for (const folder of [temp, named]) checkProfilePath(data(normal, folder));
  assert.equal(data(normal, legacy).length + 123, 257);
  assert.throws(() => checkProfilePath(data(normal, legacy)), /shorter private folder with --dir/);
  assert.throws(() => checkProfilePath(data(normal.padEnd(100, 'x'), named)), /too long for Windows/);
  checkProfilePath(data(normal.slice(0, 43), legacy));
  fs.renameSync(named, legacy);
  assert.equal(profileFolder(root, name), legacy);
  for (const folder of [temp, legacy]) writeRecord(path.join(folder, 'active.json'), { state: 'recording' });
  assert.equal(activeTasks(root).length, 2);
});

test('profile pins reject a different browser and downgrades before launch', () => {
  const pin = { exe: 'chrome', version: '159.0.1.0', testing: false };
  for (const change of [{ exe: 'other' }, { testing: true }, { version: '158.0.1.0' }]) {
    assert.throws(() => checkVersion(pin, { ...pin, ...change }), /cannot switch/i);
  }
  checkVersion(pin, { ...pin, version: '160.0.0.1' });
});

test('one profile writer, released on close', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const unlock = lockProfile(dir);
  assert.throws(() => lockProfile(dir), /in use/);
  unlock();
  lockProfile(dir)();
});

test('session identity, token fallback, ambiguous ids and public status', () => {
  const { token, owner } = identity({});
  assert.equal(identity({ OFFVIEW_TASK_TOKEN: token }).owner, owner);
  const claude = identity({ CLAUDE_CODE_SESSION_ID: 'abc' });
  // a shell that read a key file without a token sets the word
  for (const word of ['undefined', 'null', '']) assert.deepEqual(identity({ CLAUDE_CODE_SESSION_ID: 'abc', OFFVIEW_TASK_TOKEN: word }), claude);
  const codex = identity({ CODEX_THREAD_ID: 'abc' });
  assert.notEqual(claude.owner, codex.owner);
  assert.deepEqual(codex, identity({}, { threadId: 'abc' }, 'codex'));
  const tasks = ['a', 'b'].map(id => ({ task: { id, owner, key: 'private', address: 'private', name: 'private' } }));
  assert.throws(() => selectTask(tasks, owner), /recording ID/);
  assert.throws(() => selectTask(tasks, claude.owner, 'a'), /starting session/);
  assert.equal(selectTask(tasks, owner, 'b'), tasks[1]);
  assert.doesNotMatch(JSON.stringify(publicStatus(tasks[0].task)), /private/);
});

test('pipe splits bytes, not characters, and cleans up outstanding calls', async () => {
  const child = new EventEmitter();
  const input = new PassThrough(), output = new PassThrough();
  child.stdio = [null, null, null, input, output];
  const pipe = new DebugPipe(child);
  const pending = pipe.send('Browser.getVersion');
  const event = once(pipe, 'event');
  const reply = Buffer.from('{"id":1,"result":"é"}\0{"method":"notice"}\0');
  const cut = reply.indexOf(0xc3) + 1;
  output.write(reply.subarray(0, cut));
  output.write(reply.subarray(cut));
  assert.equal(await pending, 'é');
  assert.deepEqual(await event, [{ method: 'notice' }]);
  const owner = {};
  const abandoned = pipe.request('Page.navigate', {}, 'session', { owner });
  const live = pipe.send('Target.getTargets');
  pipe.cancel(owner);
  await assert.rejects(abandoned, /disconnected/);
  child.emit('exit');
  await assert.rejects(live, /disconnected/);
  await assert.rejects(pipe.send('Browser.getVersion'), /disconnected/);
});

test('relay refuses discovery, page headers and non-loopback Host even with the token', async t => {
  const server = await relay(new EventEmitter());
  t.after(server.close);
  const url = new URL(server.address.replace('ws:', 'http:'));
  const get = (path, headers) => new Promise((resolve, reject) => {
    http.get(url.origin + path, { headers }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  const version = url.pathname + '/json/version';
  assert.equal(await get(version), 200);
  for (const p of ['/', '/json/list', '/json/version', version + '?x', '/' + '0'.repeat(64) + '/json/version']) {
    assert.equal(await get(p), 404);
  }
  for (const headers of [{ Origin: '' }, { Origin: 'null' }, { 'Sec-Fetch-Mode': 'navigate' }, { Host: 'example.org' }, { Referer: 'http://localhost' }]) {
    assert.equal(await get(version, headers), 404);
  }
});

test('only a hidden Chrome for Testing on Windows starts without DirectComposition', () => {
  assert.deepEqual(pictureSwitches({ testing: true }, false, 'win32'), ['--disable-direct-composition']);
  for (const [testing, show, platform] of [[false, false, 'win32'], [true, true, 'win32'], [true, false, 'linux'], [true, false, 'darwin']]) {
    assert.deepEqual(pictureSwitches({ testing }, show, platform), []);
  }
});

test('a Mac browser is known by its bundle, without running it', t => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const exe = path.join(app, 'Contents', 'MacOS', 'Google Chrome for Testing');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  assert.equal(bundleText(exe), null, 'no bundle: ask the browser');
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<plist><dict><key>CFBundleName</key>
    <string>Google Chrome for Testing</string><key>CFBundleShortVersionString</key><string>160.0.8195.19</string></dict></plist>`);
  assert.equal(bundleText(exe, file => fs.readFileSync(file, 'utf8')), 'Google Chrome for Testing 160.0.8195.19');
  assert.equal(bundleText('/usr/bin/chrome'), null);
});
