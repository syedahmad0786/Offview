// From an install with one answer to finished videos of every tab, with no display and nobody clicking; and the same
// answer refused in a browser profile Offview did not make.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { openBrowser } from '../../agent/browser.mjs';
import { cleanExport } from '../../agent/clean-export.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { PROFILE_FOLDER } from '../../agent/legacy.mjs';
import { libraryHost, libraryState } from '../../agent/library.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { readChoices } from '../../agent/privacy-choices.mjs';
import { activeTasks, profileFolder, readRecord, taskRoot, writeRecord } from '../../agent/tasks.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { libraryHolds, libraryProfile, quitLibrary } from './library-lib.mjs';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'OFFVIEW_TASK_TOKEN', 'OFFVIEW_AGENT_DIR']) delete process.env[key];
const stock = process.env.OFFVIEW_STOCK_CHROME || (process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : '/usr/bin/google-chrome-stable');
const testing = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const only = process.argv[2];
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<title>${req.url}</title><button style="width:200px;height:100px" onclick="this.textContent='confirmed'">Test</button>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;

const win = process.platform === 'win32';
const remove = folder => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
function privateFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  if (win) restrictToUser(dir, { folder: true });
  return dir;
}
const unzip = (file, out) => {
  fs.mkdirSync(out);
  if (win) execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', file, '-C', out]);
  else execFileSync('unzip', ['-q', file, '-d', out]);
};
const hasProbe = !win || spawnSync('ffprobe', ['-version']).status === 0;

// A new account's folders. On Windows the account stays the same; only the folders Offview goes by are new.
function account() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  const local = path.join(home, 'L'), apps = path.join(local, 'Microsoft', 'WindowsApps');
  if (win) fs.mkdirSync(apps, { recursive: true });
  const env = win ? { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^path$/i.test(key))),
    LOCALAPPDATA: local, APPDATA: path.join(home, 'R'), Path: apps + ';' + process.env.PATH }
    : { HOME: home, SHELL: '/bin/bash', PATH: '/usr/bin:/bin', OFFVIEW_CHROME_FOR_TESTING: testing };
  const source = (...args) => spawnSync(process.execPath, ['agent/offview.mjs', ...args], { env, encoding: 'utf8', timeout: 70000 });
  // A new shell each time, as an agent opens one.
  const offview = (args, token) => {
    const options = { env: { ...env, ...(token && { OFFVIEW_TASK_TOKEN: token }) }, cwd: os.tmpdir(), encoding: 'utf8', timeout: 70000, windowsHide: true };
    const result = win ? spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `"offview ${args.map(a => /\s/.test(a) ? `"${a}"` : a).join(' ')}"`], { ...options, windowsVerbatimArguments: true })
      : spawnSync('/bin/bash', ['-lc', 'offview "$@"', 'bash', ...args], options);
    if (result.error) throw result.error;
    return { status: result.status, text: result.stdout + result.stderr, json: () => JSON.parse(result.stdout) };
  };
  const printed = command => win ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command + '; exit $LASTEXITCODE'], { env })
    : execFileSync('/bin/sh', ['-c', command], { env });
  const dir = win ? path.join(local, PROFILE_FOLDER, 'agent') 
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', PROFILE_FOLDER, 'agent') : path.join(home, '.config', PROFILE_FOLDER.toLowerCase(), 'agent');
  return { home, dir, source, offview, printed };
}

async function oneAnswer(browser) {
  const { home, dir, source, offview, printed } = account();
  let b;
  try {
    assert.equal(source('install').status, 0);
    const refused = offview(['start', 'Too early', '--agent-browser']);
    assert.equal(refused.status, 1);
    const command = /then run: (.*)$/.exec(refused.json().error.message)[1];
    assert.equal(fs.existsSync(path.join(dir, 'browsers')), false, 'nothing was opened');
    printed(command);
    assert.ok(!fs.readdirSync(home, { recursive: true }).some(f => /NativeMessagingHosts|offview-host/.test(f)), 'no browser of the person was set up');

    const start = offview(['start', 'Twelve tabs', '--agent-browser', '--profile', 'twelve', '--browser', browser]).json();
    assert.ok(start.recording && start.address, JSON.stringify(start));
    const clients = await Promise.all([1, 2].map(() => chromium.connectOverCDP(start.address)));
    const first = clients[0].contexts()[0].pages();
    assert.deepEqual(first.map(p => p.url()), ['about:blank'], 'no welcome page');
    const pages = [first[0], ...await Promise.all(Array.from({ length: 11 }, (_, i) => clients[i % 2].contexts()[0].newPage()))];
    await Promise.all(pages.map(async (page, i) => { await page.goto(`${site}/${i}`); await page.mouse.click(50, 50); }));
    await clients[0].contexts()[0].newPage();
    await delay(3000);
    const { task: { key } } = activeTasks(taskRoot(dir))[0];
    const running = offview(['status', '--agent-browser']).json().tasks[0];
    assert.equal(running.gap, undefined);
    for (const client of clients) await client.close();
    const stop = offview(['stop', start.id, '--agent-browser'], start.token).json();
    assert.deepEqual([stop.counts.tabs, stop.counts.captured, stop.counts.interactions], [12, 12, 12], JSON.stringify(stop));
    assert.equal(stop.recordingAlert, undefined, 'a clean run has no alert');
    assert.equal(stop.missedTabs, undefined);
    console.log('One answer, then 12 of 12 tabs and clicks from two clients, with no alert', start.version);

    process.env.HOME = home;
    process.env.OFFVIEW_EXPORT_DIR = path.join(home, 'exports');
    // Stop moved the recording to the Offview library, whose browser may write the files of an export.
    await quitLibrary(dir);
    b = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir) });
    const client = (await connectWorker(b, dir, false, { host: libraryHost(dir) })).client(key);
    const as = sessionKey => ({ call: (cmd, args, options) => client.call(cmd, cmd === 'owner.clean' ? { ...args, sessionKey } : args, options) });
    await assert.rejects(cleanExport(as('f'.repeat(64)), [start.id]), { code: 'not_found' });
    await assert.rejects(cleanExport(as(undefined), [start.id]), { code: 'not_found' });
    const began = Date.now();
    const [result] = await cleanExport(as(key), [start.id], { fps: 15 });
    assert.equal(result.status, 'done', JSON.stringify(result));
    const out = path.join(home, 'lanes');
    unzip(result.zip.path, out);
    const index = JSON.parse(fs.readFileSync(path.join(out, 'index.json'), 'utf8'));
    const kinds = Object.groupBy(index.lanes, lane => lane.kind);
    console.log('Lanes by kind', JSON.stringify(Object.fromEntries(Object.entries(kinds).map(([kind, list]) => [kind, list.length]))));
    assert.equal(new Set(kinds.page?.map(lane => lane.tabId)).size, 12, 'one replayed video for each tab');
    assert.equal(kinds.page.length, 12);
    // real video of a tab (extension/core/tab-video.js) comes on top, and only where blur lets it out
    assert.deepEqual(Object.keys(kinds).filter(kind => !['page', 'tab-video'].includes(kind)), []);
    if (!hasProbe) console.log('ffprobe is not installed: the videos were found but not decoded');
    for (const { file } of index.lanes) assert.ok(!hasProbe ? fs.statSync(path.join(out, file)).size > 0 : Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(out, file)], { encoding: 'utf8' })) > 0);
    console.log(`12 tab videos without a prompt in ${Math.round((Date.now() - began) / 1000)} s; a wrong key and an id alone were refused`);
    await b.close();
    b = null;

    const removed = offview(['uninstall']);
    assert.equal(removed.status, 0, removed.text);
    assert.notEqual(offview(['help']).status, 0);
    assert.ok(libraryHolds(dir), 'recordings stay');
    assert.equal(fs.existsSync(permissionFile(dir)), false, 'the answer goes with the install');
    console.log('Uninstall removed the command and the answer and kept the recording');
  } finally {
    await b?.close();
    remove(home);
  }
}

async function missedAndIdle(browser) {
  const { home, dir, source, offview } = account();
  try {
    assert.equal(source('install', '--yes').status, 0);
    const start = offview(['start', 'Slow start', '--agent-browser', '--browser', browser]).json();
    await delay(130000);
    assert.deepEqual(offview(['status', '--agent-browser']).json().tasks.map(t => [t.id, t.state, t.gap]), [[start.id, 'recording', undefined]]);
    const client = await chromium.connectOverCDP(start.address);
    const page = client.contexts()[0].pages()[0];
    await page.goto(site + '/late');
    await page.mouse.click(50, 50);
    const left = await client.contexts()[0].newPage();
    await left.goto(site + '/left');
    await delay(1500);
    await left.goto('about:blank');
    const isolated = await (await client.newContext()).newPage();
    await isolated.goto(site + '/isolated');
    await delay(3000);
    assert.equal(offview(['status', '--agent-browser']).json().tasks[0].gap.reason, 'isolated_context');
    await client.close();
    const stop = offview(['stop', '--agent-browser'], start.token).json();
    assert.deepEqual([stop.counts.tabs, stop.counts.captured, stop.counts.interactions], [3, 2, 1], 'a page left for an empty one still counts');
    assert.deepEqual(stop.missedTabs.map(t => t.reason), ['isolated_context']);
    assert.match(stop.recordingAlert, /Not recorded: tab \d+ on .* \(in an isolated browser context/);
    assert.equal((await libraryState(dir)).open, true, 'the library is still open after Stop');
    const removed = offview(['uninstall']);
    assert.equal(removed.status, 0, removed.text);
    assert.equal((await libraryState(dir)).open, false, 'uninstall ended it first');
    if (win) {
      await delay(12000);
      const left = spawnSync('reg.exe', ['query', 'HKCU\\Software\\Google\\Chrome\\PreferenceMACs\\Offview'], { windowsHide: true });
      assert.notEqual(left.status, 0, 'the settings checksums stay removed');
    }
    console.log('Still recording after two unused minutes; the isolated tab is named in status and Stop');
  } finally {
    await quitLibrary(dir);
    remove(home);
  }
}

async function personal(browser) {
  const dir = privateFolder();
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const root = taskRoot(dir);
  let b;
  try {
    for (const used of ['a switch', 'a recording', 'a setting']) {
      const folder = profileFolder(root, used);
      b = await openBrowser({ root, folder, browser });
      let settings = await extensionPage(b, 'settings.html');
      const send = message => settings.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
      if (used === 'a switch') await send({ cmd: 'agent.consent', set: { enabled: false } });
      if (used === 'a setting') await settings.evaluate(`chrome.storage.local.set({ [ABX.privacy.SETTINGS_KEY]: { quality: 'lite' } })`);
      if (used === 'a recording') {
        await send({ cmd: 'agent.consent', set: { enabled: true } });
        const agent = await extensionPage(b);
        const call = (cmd, args) => agent.evaluate(`window.offview.call(${JSON.stringify(cmd)}, ${JSON.stringify({ sessionKey: 'person', ...args })}, 'person')`);
        assert.ok((await call('start', { scope: 'all' })).result.recording);
        await call('stop', { export: 'none' });
      }
      const before = await send({ cmd: 'agent.consent' });
      await b.close();
      b = await openBrowser({ root, folder });
      await assert.rejects(connectWorker(b, dir), /not made by Offview/);
      settings = await extensionPage(b, 'settings.html');
      assert.deepEqual(await settings.evaluate(`chrome.runtime.sendMessage({ cmd: 'agent.consent' })`), before);
      const state = await settings.evaluate(`Promise.all([chrome.storage.session.get(null), chrome.storage.local.get('offviewManagedProfile')])`);
      assert.equal(state[0].offviewAgentPermission, undefined);
      assert.deepEqual(state[1], {});
      if (used === 'a switch') {
        const agent = await extensionPage(b);
        assert.equal((await agent.evaluate(`window.offview.call('start', { scope: 'all', sessionKey: 'x' }, 'offview')`)).error.code, 'disabled');
      }
      await b.close();
      b = null;
      const cli = () => spawnSync(process.execPath, ['agent/offview.mjs', 'start', 'Refused', '--agent-browser', '--dir', dir, '--profile', used], { encoding: 'utf8', timeout: 70000 });
      const refused = cli();
      assert.equal(refused.status, 1);
      assert.match(refused.stdout, /not made by Offview/);
      const pin = path.join(folder, 'browser.json'), record = readRecord(pin);
      fs.rmSync(pin);
      assert.match(cli().stdout, /Cannot verify this profile/);
      writeRecord(pin, record);
      console.log('Refused in a profile with', used);
    }
  } finally {
    await b?.close();
    remove(dir);
  }
}

// A site the person excludes in their own browser is excluded in the next browser opened for an agent.
async function follows(browser) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true }); // Offview refuses a folder others can read
  const env = { ...process.env, OFFVIEW_AGENT_DIR: dir };
  const person = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  let b, other;
  try {
    const cli = (args, token) => JSON.parse(spawnSync(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser', '--dir', dir],
      { env: { ...env, ...(token && { OFFVIEW_TASK_TOKEN: token }) }, encoding: 'utf8', timeout: 70000 }).stdout);
    b = await openBrowser({ root: person, folder: person, browser, bridge: true });
    execFileSync(process.execPath, ['agent/install.mjs', '--dir', dir, '--profile-dir', path.join(person, 'data')], { env });
    fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
    const settings = await extensionPage(b, 'settings.html');
    await settings.evaluate(`chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } })`);
    const exclude = async list => {
      await settings.evaluate(`chrome.storage.local.get('abxSettings').then(({ abxSettings }) => chrome.storage.local.set({ abxSettings: { ...ABX.privacy.withDefaults(abxSettings), exclusions: ${JSON.stringify(list)} } }))`);
      const until = Date.now() + 10000;
      while (JSON.stringify(readChoices(dir)?.exclusions) !== JSON.stringify(list)) {
        assert.ok(Date.now() < until, 'the choice reached Offview');
        await delay(100);
      }
    };
    const run = async exclusions => {
      await exclude(exclusions);
      const start = cli(['start', 'Follow', '--profile', 'work', '--browser', browser]);
      assert.ok(start.recording, JSON.stringify(start));
      const client = await chromium.connectOverCDP(start.address);
      const page = client.contexts()[0].pages()[0];
      await page.goto(site + '/work');
      await page.mouse.click(50, 50);
      await delay(1500);
      await client.close();
      return cli(['stop', start.id], start.token);
    };
    assert.deepEqual((await run(['127.0.0.1/work'])).missedTabs.map(t => t.reason), ['excluded']);
    assert.equal(fs.statSync(path.join(dir, 'privacy', fs.readdirSync(path.join(dir, 'privacy'))[0])).mode & 0o777, 0o600);
    const later = await run([]);
    assert.deepEqual([later.counts.captured, later.missedTabs], [1, undefined]);
    await exclude(['127.0.0.1/work']);
    await settings.evaluate(`chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: false } })`);
    await delay(1000);
    const holder = path.join(person, 'other');
    fs.mkdirSync(holder);
    other = await openBrowser({ root: person, folder: holder, browser, bridge: true });
    execFileSync(process.execPath, ['agent/install.mjs', '--dir', dir, '--profile-dir', path.join(holder, 'data')], { env });
    const theirs = await extensionPage(other, 'settings.html');
    await theirs.evaluate(`chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } })`);
    for (let i = 0; i < 100 && fs.readdirSync(path.join(dir, 'privacy')).length < 2; i++) await delay(100);
    assert.equal(await theirs.evaluate(`chrome.storage.session.get('abxAgentBridge').then(s => s.abxAgentBridge.state)`), 'connected', 'another browser holds the bridge');
    await exclude(['127.0.0.1/work', 'bank.example']);
    await delay(1000);
    assert.equal(await settings.evaluate(`chrome.storage.session.get(null).then(s => s.abxAgentBridge.state)`), 'off', 'the bridge stays off');
    await b.close();
    b = await openBrowser({ root: taskRoot(dir), folder: profileFolder(taskRoot(dir), 'agent'), browser });
    const client = (await connectWorker(b, dir)).client('agent-task');
    for (const args of [{ exclusions: [] }, { blur: { enabled: false } }]) await assert.rejects(client.call('settings.set', args), { code: 'forbidden' });
    assert.deepEqual((await client.call('settings.get')).settings.exclusions, ['127.0.0.1/work', 'bank.example']);
    console.log('An agent browser follows the person’s exclusions, a later change counts at the next start, and an agent cannot loosen them');
  } finally {
    await other?.close();
    await b?.close();
    for (const folder of [dir, person]) remove(folder);
  }
}

try {
  // It connects a real native bridge to a test profile. On Windows that is registered for the whole account, in place of
  // the person's own bridge, so this part runs on Linux and macOS only.
  if (win) console.log('Not run on Windows: follows');
  for (const browser of [stock, testing]) {
    for (const run of [follows, oneAnswer, missedAndIdle, personal]) if ((!only || only === run.name) && !(win && run === follows)) await run(browser);
  }
} finally { server.close(); }
