// A build that replaces Offview's files without a new version number (how a reinstall or an update from a folder
// arrives): every browser Offview opens must run the worker that belongs to the installed files, and recordings in
// the library must survive it. No display; stock Chrome, then Chrome for Testing.
//   node tests/e2e/agent-update.mjs
//   node tests/e2e/agent-update.mjs --with-display   also with the library open in a real Studio window (needs DISPLAY)
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const display = process.argv.includes('--with-display') && process.env.DISPLAY;
for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[key];
const stock = process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable';
const testing = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const repo = fileURLToPath(new URL('../..', import.meta.url));

async function until(fn, timeout = 30000, what = fn.toString().slice(0, 100)) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + what);
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function suite(browser, label) {
  // an installed copy of Offview, which this test then replaces in place
  const install = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-install-'));
  for (const part of ['agent', 'extension', 'package.json']) fs.cpSync(path.join(repo, part), path.join(install, part), { recursive: true });
  fs.mkdirSync(path.join(install, 'tests', 'e2e'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'tests', 'e2e', 'inside-door.mjs'), path.join(install, 'tests', 'e2e', 'inside-door.mjs'));
  const from = file => import(pathToFileURL(path.join(install, file)).href);
  const { useDoor } = await from('tests/e2e/inside-door.mjs');
  const { openBrowser, workerURL } = await from('agent/browser.mjs');
  const { permissionFile, permissionRecord } = await from('agent/permission.mjs');
  const { activeTasks, privateDir, readRecord, taskRoot } = await from('agent/tasks.mjs');
  const { libraryRoot, lockLibrary } = await from('agent/library.mjs');
  const manifest = JSON.parse(fs.readFileSync(path.join(install, 'extension', 'manifest.json'), 'utf8'));
  const worker = path.join(install, 'extension', manifest.background.service_worker);
  const original = fs.readFileSync(worker, 'utf8');
  // a different build with the same version number: the worker says which one it is
  const installBuild = name => fs.writeFileSync(worker, original + `\nglobalThis.offviewTestBuild = ${JSON.stringify(name)};\n`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-update-'));
  const root = taskRoot(dir);
  const door = useDoor(dir);
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<title>${req.url}</title><button onclick="this.textContent='confirmed'">Test</button>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = `http://127.0.0.1:${server.address().port}`;

  const argv = args => [path.join(install, 'agent', 'offview.mjs'), ...args, '--agent-browser', '--dir', dir];
  function cli(args, token, ok = true) {
    const result = spawnSync(process.execPath, argv(args), { env: { ...process.env, ...(token && { OFFVIEW_TASK_TOKEN: token }) }, encoding: 'utf8', timeout: 100000 });
    const out = JSON.parse(result.stdout);
    if (ok && result.status !== 0) throw new Error(out.error?.message);
    return out;
  }
  async function cliAsync(args, token) {
    const child = spawn(process.execPath, argv(args), { env: { ...process.env, ...(token && { OFFVIEW_TASK_TOKEN: token }) }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', data => { out += data; });
    const [code] = await once(child, 'exit');
    const result = JSON.parse(out);
    if (code !== 0) throw new Error(result.error?.message);
    return result;
  }
  // which build the worker of a running Offview browser says it is, asked through that process's own side door
  async function buildOf(pid) {
    const inside = await chromium.connectOverCDP(await door(pid), { timeout: 10000 });
    try {
      const own = await until(() => inside.contexts()[0].serviceWorkers().find(w => w.url() === workerURL), 10000, 'the worker');
      return await own.evaluate(() => globalThis.offviewTestBuild || 'A');
    } finally { await inside.close(); }
  }
  const controller = () => readRecord(path.join(libraryRoot(dir), 'controller.json'))?.pid;
  const libraryFree = () => { try { lockLibrary(libraryRoot(dir))(); return true; } catch (e) { if (e.code !== 'busy') throw e; return false; } };
  async function record(name) {
    const start = cli(['start', name, '--profile', 'p', '--browser', browser]);
    const client = await chromium.connectOverCDP(start.address, { timeout: 10000 });
    const page = client.contexts()[0].pages()[0];
    await page.goto(site + '/' + encodeURIComponent(name));
    await page.click('button');
    await delay(1200);
    await client.close();
    return start;
  }
  const exported = [];
  function exportFile(start, name) {
    const out = path.join(dir, name + '.offview');
    const made = cli(['export', start.id, '--as', 'file', '--out', out], start.token);
    assert.equal(made.bytes, fs.statSync(out).size);
    assert.equal(made.sha256, createHash('sha256').update(fs.readFileSync(out)).digest('hex'));
    assert.ok(made.bytes > 1000, 'the file holds the recording');
    exported.push(out);
    return made;
  }

  try {
    // the library profile stays with this run's browser
    await (await openBrowser({ root, folder: privateDir(path.join(libraryRoot(dir), 'profile.named')), browser })).close();

    // ---------- build A: record, stop, saved; then nothing of Offview is left running ----------
    const first = await record('Build A');
    assert.equal(await buildOf(activeTasks(root)[0].task.pid), 'A');
    assert.equal(cli(['stop', first.id], first.token).state, 'saved');
    assert.equal(await buildOf(controller()), 'A');
    await until(() => libraryFree() && !activeTasks(root).length, 40000, 'the keeper and the library controller to leave');

    // ---------- build B over it, same version number; export with nothing cleared by hand ----------
    installBuild('B');
    exportFile(first, 'after-b');
    assert.equal(await buildOf(controller()), 'B', 'the library browser runs the installed worker');
    console.log(label, 'after an update with the same version number the library ran the new worker and exported the saved recording');

    // ---------- an agent's browser with a named profile ----------
    const second = await record('Build B');
    assert.equal(await buildOf(activeTasks(root)[0].task.pid), 'B', 'a named agent profile runs the installed worker');
    assert.equal(cli(['stop', second.id], second.token).state, 'saved');
    console.log(label, 'a named agent profile ran the new worker too');

    // ---------- build C arrives while the library controller and its browser are running ----------
    // as an installer does it: the old files are moved away, and for a moment there are none
    const before = controller();
    assert.ok(alive(before), 'the library is still open from the Stop');
    const extension = path.join(install, 'extension');
    fs.renameSync(extension, extension + '.old');
    await delay(4500);
    assert.ok(alive(before), 'a moment without readable files does not end the controller');
    fs.renameSync(extension + '.old', extension);
    installBuild('C');
    // a command sent before the old controller has left waits for the one from the new files
    exportFile(first, 'right-after-c');
    assert.notEqual(controller(), before, 'answered by the controller from the new files');
    assert.equal(await buildOf(controller()), 'C');
    exportFile(first, 'after-c');
    exportFile(second, 'second-after-c');
    assert.equal(await buildOf(controller()), 'C');
    assert.ok(!alive(before));
    console.log(label, 'files replaced under a running library: a new controller took over with the new worker, recordings kept');

    // ---------- build D arrives while a Stop is handing its recording over ----------
    const third = await record('Build C');
    const serving = controller();
    const stopping = cliAsync(['stop', third.id], third.token);
    await delay(300);
    installBuild('D');
    assert.equal((await stopping).state, 'saved', 'the handover in flight ends as saved');
    // the controller that was running when the files changed leaves once the handover is done
    await until(() => controller() !== serving || !alive(serving), 30000, 'the controller from the old files to leave');
    for (const [start, name] of [[first, 'first-after-d'], [second, 'second-after-d'], [third, 'third-after-d']]) exportFile(start, name);
    assert.equal(await buildOf(controller()), 'D', 'the library runs the newest worker');
    assert.equal(new Set(exported.map(file => fs.statSync(file).size > 1000)).size, 1);
    console.log(label, 'files replaced during a handover: saved, and all three recordings exported afterwards');

    // ---------- build E arrives while the library is open in a Studio window ----------
    if (display) {
      // the controller that opens the window must be started where there is a display
      if (controller()) { try { process.kill(controller(), 'SIGTERM'); } catch {} }
      await until(() => libraryFree(), 20000, 'the windowless controller to leave');
      const opened = JSON.parse(spawnSync(process.execPath, [path.join(install, 'agent', 'offview.mjs'), 'studio', first.id, '--dir', dir],
        { env: { ...process.env, DISPLAY: display }, encoding: 'utf8', timeout: 60000 }).stdout);
      assert.equal(opened.window, true, JSON.stringify(opened));
      const shown = controller();
      installBuild('E');
      await delay(9000);
      assert.equal(controller(), shown, 'a controller with a Studio window open stays: the person may have unsaved edits');
      assert.ok(alive(shown));
      assert.equal(await buildOf(shown), 'D');
      // work still gets done in that window's browser, by the files it was started from
      const fourth = await record('Build E');
      assert.equal(cli(['stop', fourth.id], fourth.token).state, 'saved');
      assert.equal(controller(), shown);
      // a command would pair the new files' pages with the old worker: it is refused, with what to do
      const refused = cli(['export', first.id, '--as', 'file', '--out', path.join(dir, 'refused.offview')], first.token, false);
      assert.match(refused.error.message, /updated while its Studio window was open/);
      assert.ok(!fs.existsSync(path.join(dir, 'refused.offview')));
      // the person closes the window: now the new files take over
      const inside = await chromium.connectOverCDP(await door(shown), { timeout: 10000 });
      for (const page of inside.contexts()[0].pages()) await page.close().catch(() => {});
      await inside.close().catch(() => {});
      await until(() => controller() !== shown && !alive(shown), 30000, 'the old controller to leave after its window closed');
      exportFile(fourth, 'fourth-after-e');
      exportFile(first, 'first-after-e');
      assert.equal(await buildOf(controller()), 'E');
      console.log(label, 'files replaced while Studio was open: the window stayed, a Stop was still saved, and the new files took over when it closed');
    }
  } finally {
    server.close();
    const pid = controller();
    if (pid) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    for (const { task } of activeTasks(root)) { try { process.kill(task.pid, 'SIGTERM'); } catch {} }
    await until(() => libraryFree(), 15000).catch(() => {});
    if (!process.env.KEEP) for (const folder of [dir, install]) fs.rmSync(folder, { recursive: true, force: true });
    else console.log(label, 'left in', dir, install);
  }
}

for (const [browser, label] of [[stock, 'Stock Chrome'], [testing, 'Chrome for Testing']]) {
  if (process.env.ONLY && browser !== process.env.ONLY) continue;
  if (!fs.existsSync(browser)) {
    console.log('Not run: browser not installed at', browser);
    continue;
  }
  await suite(browser, label);
}
console.log('Updating Offview without a new version number passed');
