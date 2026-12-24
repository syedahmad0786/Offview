// A checkout-only install (agent/install.mjs) changes and removes only the registrations that point at its own bridge:
// another bridge's registration, made before or after it, is left as it is (Linux manifests, Windows registry keys).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_NAME } from '../extension/agent/protocol.js';
import { doctor, INSTALL, NODE_MAJOR } from '../agent/doctor.mjs';

const unix = { skip: process.platform === 'win32' };
const script = fileURLToPath(new URL('../agent/install.mjs', import.meta.url));

function linux(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'offview own-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const linuxOnly = 'data:text/javascript,' + encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' })");
  const run = (dir, ...args) => spawnSync(process.execPath, ['--import', linuxOnly, script, '--dir', dir, '--browsers', 'chrome,chromium', ...args], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'conf'), OFFVIEW_AGENT_DIR: '' }, cwd: home, encoding: 'utf8', timeout: 15000,
  });
  const manifest = (browser) => path.join(home, 'conf', browser, 'NativeMessagingHosts', HOST_NAME + '.json');
  const launcher = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'install.json'), 'utf8')).launcher;
  return { home, run, manifest, launcher, a: path.join(home, 'bridge a'), b: path.join(home, 'bridge b') };
}

test('Linux: undo of one checkout bridge leaves a registration another bridge made later', unix, t => {
  const { run, manifest, launcher, a, b } = linux(t);
  assert.equal(run(a).status, 0);
  const first = launcher(a);
  assert.equal(JSON.parse(fs.readFileSync(manifest('google-chrome'))).path, first);
  // a second bridge takes over Chrome after the first install (the managed installer, another checkout)
  const other = { name: HOST_NAME, path: path.join(b, 'offview-host'), type: 'stdio', allowed_origins: [] };
  fs.writeFileSync(manifest('google-chrome'), JSON.stringify(other));
  const undo = run(a, '--uninstall');
  assert.equal(undo.status, 0, undo.stderr);
  assert.match(undo.stdout, /Keeping existing registration/);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest('google-chrome'))), other, 'the later registration is untouched');
  assert.equal(fs.existsSync(manifest('chromium')), false, 'its own registration is removed');
  assert.equal(fs.existsSync(first), false, 'its own launcher is removed');
});

test('Linux: a checkout install refuses to replace another bridge\'s registration and changes nothing', unix, t => {
  const { run, manifest, a, b } = linux(t);
  assert.equal(run(b, '--browsers', 'chrome').status, 0);
  const before = fs.readFileSync(manifest('google-chrome'), 'utf8');
  const second = run(a, '--browsers', 'chrome');
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /Existing registration uses another bridge/);
  assert.equal(fs.readFileSync(manifest('google-chrome'), 'utf8'), before);
  assert.equal(run(a, '--browsers', 'chrome', '--uninstall').status, 0);
  assert.equal(fs.readFileSync(manifest('google-chrome'), 'utf8'), before, 'undo of a bridge that never owned it leaves it');
  assert.equal(run(b, '--browsers', 'chrome', '--uninstall').status, 0);
  assert.equal(fs.existsSync(manifest('google-chrome')), false);
});

// Windows, simulated: the platform reads as win32 and reg.exe is a fake keeping values in memory.
function windows(t, values, args) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'offview reg-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = 'C:\\Users\\me\\bridge a';
  fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  const manifestPath = path.join(dir, HOST_NAME + '.json');
  const code = `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { install } = await import(${JSON.stringify(new URL('../agent/install.mjs', import.meta.url).href)});
    const values = ${JSON.stringify(values)}, calls = [];
    const inspect = key => {
      calls.push('query ' + key);
      return { value: values[key] ?? null };
    };
    const registry = (a) => {
      calls.push(a[0] + ' ' + a[1]);
      if (a[0] !== 'delete' || a[2] !== '/ve') throw new Error('Expected default-value deletion only');
      delete values[a[1]];
    };
    let error = null;
    try { install({ ...${JSON.stringify(args)}, dir: ${JSON.stringify(dir)}, ids: [], profileDirs: [], node: ${JSON.stringify(process.execPath)}, quiet: true, registry, inspect }); }
    catch (e) { error = e.message; }
    console.log(JSON.stringify({ values, calls, error }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return { ...JSON.parse(r.stdout.trim().split('\n').at(-1)), dir, manifestPath, cwd };
}
const KEY = (v) => 'HKCU\\Software\\' + v + '\\NativeMessagingHosts\\' + HOST_NAME;
const OURS = 'C:\\Users\\me\\bridge a/' + HOST_NAME + '.json';
const THEIRS = 'C:\\Users\\me\\bridge b\\' + HOST_NAME + '.json';

test('Windows: undo deletes only the keys that still name its manifest', unix, t => {
  const values = { [KEY('Google\\Chrome')]: THEIRS, [KEY('Microsoft\\Edge')]: OURS };
  const r = windows(t, values, { uninstall: true, dryRun: false, browsers: ['chrome', 'chromium', 'edge'] });
  assert.equal(r.error, null);
  assert.deepEqual(r.values, { [KEY('Google\\Chrome')]: THEIRS }, 'the replaced Chrome key stays, its own Edge key is gone');
  assert.ok(!r.calls.includes('delete ' + KEY('Google\\Chrome')), 'no delete was even attempted on the other bridge\'s key');
  assert.ok(!r.calls.includes('delete ' + KEY('Chromium')), 'nothing to delete where nothing is registered');
});

test('Windows: install refuses a key that names another bridge before writing anything', unix, t => {
  const values = { [KEY('Google\\Chrome')]: THEIRS };
  const r = windows(t, values, { uninstall: false, dryRun: true, browsers: ['chrome', 'edge'] });
  assert.match(r.error, /Existing registration uses another bridge/);
  assert.deepEqual(r.values, values);
  assert.ok(r.calls.every(c => c.startsWith('query ')), 'only reads');
  const own = windows(t, { [KEY('Google\\Chrome')]: OURS }, { uninstall: false, dryRun: true, browsers: ['chrome'] });
  assert.equal(own.error, null, 'its own key is rewritten in place');
});

test('doctor: Node ' + NODE_MAJOR + ' or newer, and repairs a managed install accepts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offview doctor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const node = async (v) => (await doctor({ dir, nodeVersion: v, timeoutMs: 200, win: false })).checks.find(c => c.name === 'node');
  for (const v of ['v18.20.0', 'v20.11.0', 'v22.12.0']) assert.equal((await node(v)).ok, false, v);
  assert.match((await node('v22.12.0')).fix, /Node 24 or newer/);
  assert.equal((await node('v24.0.0')).ok, true);
  assert.equal((await node('v25.1.0')).ok, true);
  const empty = await doctor({ dir: path.join(dir, 'none'), timeoutMs: 200, win: false });
  for (const name of ['folder', 'token', 'installed']) assert.equal(empty.checks.find(c => c.name === name).fix, INSTALL);
  assert.match(INSTALL, /node agent\/offview\.mjs install/);
  fs.writeFileSync(path.join(dir, 'install.json'), JSON.stringify({ installedAt: 'x', launcher: path.join(dir, 'gone'), host: path.join(dir, 'gone'), setup: { files: [] }, targets: [] }));
  const managed = await doctor({ dir, timeoutMs: 200, win: false });
  assert.equal(managed.checks.find(c => c.name === 'launcher').fix, 'Rerun offview install');
  assert.ok(managed.checks.every(c => !/install\.mjs/.test(c.fix || '')), 'never the installer a managed folder refuses');
  fs.writeFileSync(path.join(dir, 'install.json'), JSON.stringify({ installedAt: 'x', launcher: path.join(dir, 'gone'), host: path.join(dir, 'gone'), targets: [] }));
  const checkout = await doctor({ dir, timeoutMs: 200, win: false });
  assert.equal(checkout.checks.find(c => c.name === 'launcher').fix, 'Rerun: node agent/install.mjs', 'a checkout-only bridge is repaired the way it was made');
});
