// Faults around the keeper: an unreadable task file, a launch that is too slow, and what is left in files and arguments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ASK_MS, asked, onlyLate, openBrowser, workerURL } from '../agent/browser.mjs';
import { browserCommand, cpuSeconds, describeSilence, onceMore, SILENT_MS, slowStart, windowsKeeper } from '../agent/keeper.mjs';
import { activeTasks, profileFolder, readRecord, taskRoot, writeRecord } from '../agent/tasks.mjs';
import { PROFILE_NAME } from '../agent/install-registry.mjs';
import { restrictToUser } from '../agent/winacl.mjs';
import { connectWorker, READY_MS } from '../agent/worker.mjs';

const folder = (t, prefix = 'ov-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true }); // Offview refuses a folder others can read
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('one unreadable task file is counted and does not block the other tasks', async t => {
  const dir = folder(t);
  const root = taskRoot(dir);
  const good = profileFolder(root), bad = profileFolder(root), empty = profileFolder(root);
  writeRecord(path.join(good, 'active.json'), { id: 's1', state: 'recording' });
  fs.writeFileSync(path.join(bad, 'active.json'), '{"id":"s2","sta');
  fs.writeFileSync(path.join(empty, 'active.json'), '');
  const unreadable = [];
  assert.deepEqual(activeTasks(root, folder => unreadable.push(folder)).map(({ task }) => task.id), ['s1']);
  assert.deepEqual(unreadable.sort(), [bad, empty].sort());
  fs.rmSync(good, { recursive: true });
  let shown;
  await browserCommand('status', [], { dir }, result => { shown = result; }, () => {});
  assert.deepEqual(shown.tasks, []);
  assert.equal(shown.unreadable, 2);
  assert.match(shown.note, /could not be read.*recordings are still/);
  await assert.rejects(browserCommand('stop', [], { dir }, () => {}, () => {}), /No matching task/);
  assert.ok(fs.existsSync(path.join(bad, 'active.json')), 'nothing is thrown away');
});

test('a keeper that does not answer in time is ended before the launch reports failure', async t => {
  const root = folder(t, 'keeper test-');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await assert.rejects(windowsKeeper({ root }, () => {}, (exe, args, opts) => {
    fs.writeFileSync(opts.env.OFFVIEW_LAUNCH + '.pid', String(child.pid));
    const launcher = new EventEmitter();
    queueMicrotask(() => launcher.emit('exit', 0));
    return launcher;
  }), /did not acknowledge launch within 5 seconds/);
  await delay(500);
  assert.ok(child.exitCode !== null || child.signalCode, 'no keeper is left running');
});

test('the private log holds no folder of this computer, and a finished task leaves no key in its files', async t => {
  const root = folder(t);
  const launch = path.join(root, 'launch');
  writeRecord(launch, { root, profile: 'missing', browser: path.join(root, 'someone', 'missing-browser') });
  spawnSync(process.execPath, ['agent/keeper.mjs', '--launch', launch], { timeout: 30000, env: { ...process.env, OFFVIEW_LAUNCH: launch } });
  assert.match(readRecord(launch + '.reply').error, /someone/, 'the person who ran it still sees the path');
  const log = fs.readFileSync(path.join(profileFolder(root, 'missing'), 'keeper.log'), 'utf8');
  const failure = log.trim().split('\n').map(line => JSON.parse(line)).find(e => e.event === 'failure');
  assert.match(failure.message, /ENOENT.*\[local file\]/);
  assert.ok(!log.includes(root) && !log.includes('someone'), log);
  assert.doesNotMatch(fs.readFileSync(new URL('../agent/keeper.mjs', import.meta.url), 'utf8'), /writeRecord\(resultFile[^\n]*\bkey:/);
});

test('a sign-in address and its loopback route stay off the command line, and its downloads are the person’s own', { skip: process.platform === 'win32' }, async t => {
  const dir = folder(t);
  const seen = path.join(dir, 'args');
  // stands in for Chrome: notes its arguments, then loads the page it was given the way a browser would
  const browser = path.join(dir, 'chrome');
  fs.writeFileSync(browser, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('Google Chrome 159.0.0.1'); process.exit(); }
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));
const address = process.argv.at(-1);
const route = address.startsWith('file:') ? /url=([^"]+)/.exec(fs.readFileSync(new URL(address), 'utf8'))[1] : address;
fetch(route, { redirect: 'manual' }).then(r => fs.writeFileSync(${JSON.stringify(seen + '.to')}, r.headers.get('location')));
`, { mode: 0o755 });
  const root = taskRoot(dir), profile = profileFolder(root, 'work');
  const signin = 'https://app.example/login?ticket=made-up';
  const preferences = path.join(profile, 'data', PROFILE_NAME, 'Preferences');
  fs.mkdirSync(path.dirname(preferences), { recursive: true });
  fs.writeFileSync(preferences, JSON.stringify({ download: { default_directory: '/tmp/earlier-task', directory_upgrade: true }, kept: 1 }));
  writeRecord(path.join(profile, 'browser.json'), { exe: fs.realpathSync(browser), version: '159.0.0.1', testing: false });
  await openBrowser({ root, folder: profile, browser, signin, notify() {} });
  assert.equal(fs.readFileSync(seen + '.to', 'utf8'), signin);
  const args = fs.readFileSync(seen, 'utf8');
  assert.ok(!args.includes('made-up') && !/http:\/\/127/.test(args), args);
  assert.deepEqual(fs.readdirSync(profile).filter(name => name.endsWith('.html')), [], 'the hand-over page is gone');
  assert.deepEqual(JSON.parse(fs.readFileSync(preferences, 'utf8')), { download: { directory_upgrade: true }, kept: 1,
    credentials_enable_service: false, profile: { password_manager_enabled: false } }, 'an earlier task’s folder is forgotten, and no password is offered to be kept');
});

test('a recorder that does not answer is described: what is open, since when, what still answers, and the processor', async () => {
  const asked = [];
  // the state two long recordings ended in: the worker and its storage answer, the recording's database never does
  const stuck = { child: { pid: 4711 }, control: { probe: (expression, ms) => { asked.push([expression, ms]); return Promise.resolve(!expression.startsWith('ABX.sessions')); } } };
  let clock = 1_000_000, used = 12.5;
  const said = await describeSilence(stuck, 's1798064663669995', clock - SILENT_MS, { probeMs: 20, now: () => (clock += 500), cpu: pid => (pid === 4711 ? (used += 0.25) : null) });
  assert.deepEqual(said, { command: 'recording check', target: 'extension worker', since: new Date(1_000_000 - SILENT_MS).toISOString(), waitedMs: SILENT_MS + 1500,
    worker: true, storage: true, database: false, browserCpu: 0.5 });
  assert.deepEqual(asked.map(a => a[0]), ['1', 'chrome.storage.local.get("abxActiveSessions")', 'ABX.sessions.chat.report("s1798064663669995")']);
  assert.ok(asked.every(a => a[1] === 20));
  // a browser whose process is stopped answers nothing and uses no processor
  const frozen = { child: { pid: 1 }, control: { probe: () => Promise.resolve(false) } };
  const none = await describeSilence(frozen, 's1', 5, { probeMs: 20, cpu: () => 3 });
  assert.deepEqual([none.worker, none.storage, none.database, none.browserCpu], [false, false, false, 0]);
  // where the processor time cannot be read it is left open, not guessed
  assert.equal((await describeSilence(frozen, 's1', 5, { probeMs: 20, cpu: () => null })).browserCpu, null);
  assert.ok(SILENT_MS >= 10000 && SILENT_MS < 60000, 'later than a slow page, sooner than the check gives up');
});

test('the processor time of a process is read from its own record, whatever its name', () => {
  const stat = '4711 (chrome (deleted) x) S 1 4711 4711 0 -1 4194560 100 0 0 0 1250 250 0 0 20 0 30 0 100 1000 200 18446744073709551615';
  assert.equal(cpuSeconds(4711, () => stat), 15);
  assert.equal(cpuSeconds(4711, () => { throw new Error('ENOENT'); }), null);
  assert.equal(cpuSeconds(4711, () => 'nothing'), null);
});

test('the worker of a browser that was just opened is waited for while it answers; a restarted one keeps the short wait', async t => {
  assert.deepEqual(READY_MS, { first: 60000, later: 15000 });
  const dir = folder(t);
  // a worker that answers every question but takes the keeper only after readyAfter ms, as on a busy Mac
  const browser = readyAfter => {
    const pipe = new EventEmitter(), began = Date.now();
    let session = 1, asks = 0;
    pipe.send = async method => {
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'service_worker', targetId: 'worker', url: workerURL }] };
      if (method === 'Target.attachToTarget') return { sessionId: ++session };
      return {};
    };
    const evaluate = async expression => {
      if (!expression.includes('connectKeeper')) return 'answered';
      asks++;
      return Date.now() - began >= readyAfter() ? true : undefined;
    };
    return { pipe, evaluate, worker: 1, asks: () => asks, crash: () => pipe.emit('event', { method: 'Inspector.targetCrashed', sessionId: session }) };
  };
  const wait = { first: 1500, later: 150 };
  // ready after four times the short wait: this start failed before
  let late = 600;
  const slow = browser(() => late);
  const control = await connectWorker(slow, dir, false, { wait });
  assert.ok(slow.asks() > 5, 'it went on asking: ' + slow.asks());
  assert.equal(await control.evaluate('anything'), 'answered');
  // the same worker restarts under a recording and is not ready again: the short wait, so nothing behind it waits a minute
  late = Infinity;
  const from = Date.now();
  slow.crash();
  await assert.rejects(control.evaluate('anything'), /^Error: Offview could not reach its browser worker\. It answered, but was not ready after 0 seconds\.$/);
  assert.ok(Date.now() - from < 1000, 'gave up after the short wait: ' + (Date.now() - from));
  slow.pipe.emit('close');
  // a worker that never takes the keeper ends the long wait too, and the answer says that it was there
  const never = browser(() => Infinity), start = Date.now();
  await assert.rejects(connectWorker(never, dir, false, { wait }), /^Error: Offview could not reach its browser worker\. It answered, but was not ready after [12] seconds\.$/);
  assert.ok(Date.now() - start >= 1500 && Date.now() - start < 3000, String(Date.now() - start));
  never.pipe.emit('close');
});

test('a browser that does not say its version in time is named so, and still counts as a slow start', () => {
  assert.equal(ASK_MS, 30000);
  assert.equal(asked(() => 'Google Chrome 159.0.8154.112'), 'Google Chrome 159.0.8154.112');
  const late = Object.assign(new Error('spawnSync /opt/google/chrome/google-chrome ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assert.throws(() => asked(() => { throw late; }), e => e.code === 'ETIMEDOUT' && slowStart(e) &&
    e.message === 'The browser did not say which version it is within 30 seconds. This computer is very busy or its disk is slow.');
  const missing = Object.assign(new Error('spawnSync /nowhere/chrome ENOENT'), { code: 'ENOENT' });
  assert.throws(() => asked(() => { throw missing; }), e => e === missing && !slowStart(e));
  // the person's own Chrome is tried a second time before Chrome for Testing only where it missed its time
  for (const late of ['Browser command timed out.', 'Offview worker did not start within 60 seconds while waiting for the Offview extension worker on the first launch of 159.0.8154.113.']) assert.equal(onlyLate(new Error(late)), true, late);
  for (const refused of ['Unexpected extension identity.', "'Extensions.loadUnpacked' wasn't found", 'Browser disconnected.', 'Cannot launch Chrome.']) assert.equal(onlyLate(new Error(refused)), false, refused);
});

test('a start whose browser was too slow the first time is tried once more by itself, and only such a start', async () => {
  // the two failures seen on a first start after a while: the worker was not ready in time (a Mac), and the browser's
  // own program did not say its version within ten seconds (a slow, cold disk)
  const slow = [new Error('Offview could not reach its browser worker.'),
    Object.assign(new Error('spawnSync /opt/google/chrome/google-chrome ETIMEDOUT'), { code: 'ETIMEDOUT' })];
  for (const first of slow) {
    assert.equal(slowStart(first), true, first.message);
    const did = [];
    const result = await onceMore(async () => { did.push('open'); if (did.length === 1) throw first; return 'recording'; },
      async () => { did.push('close'); }, error => did.push('said ' + error.message));
    assert.equal(result, 'recording');
    assert.deepEqual(did, ['open', 'said ' + first.message, 'close', 'open'], 'the first browser is closed before the second is opened');
  }
  // a second failure is the answer: there is no third try
  let opens = 0;
  await assert.rejects(onceMore(async () => { opens++; throw new Error('Offview could not reach its browser worker. Worker not running.'); }, async () => {}), /could not reach its browser worker\. Worker not running\./);
  assert.equal(opens, 2);
  // nothing else is tried twice: these say something a second try cannot change
  for (const message of ['Profile in use by pid 4711.', 'Cannot verify this profile’s browser version.', 'Profile has a pending recovery. Retry status.',
    'The disk is full: 0.3 MB are free where Offview keeps its recordings, and a recording needs 50 MB to start.', 'Offview worker did not start within 60 seconds while waiting for the Offview extension worker.']) {
    assert.equal(slowStart(new Error(message)), false, message);
    let tries = 0, closed = 0;
    await assert.rejects(onceMore(async () => { tries++; throw new Error(message); }, async () => { closed++; }), new RegExp(message.slice(0, 20).replace(/[.]/g, '\\.')));
    assert.deepEqual([tries, closed], [1, 0], message);
  }
  // a good start is opened once
  let once = 0;
  assert.equal(await onceMore(async () => ++once, async () => { throw new Error('never closed'); }), 1);
});
