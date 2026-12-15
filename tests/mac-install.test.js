import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findBrowsers } from '../agent/install-browsers.mjs';
import { EXTENSION_ID, HOST_NAME } from '../extension/agent/protocol.js';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'Offview Mac '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'Test Bridge');
  const script = fileURLToPath(new URL('../agent/install.mjs', import.meta.url));
  const darwin = 'data:text/javascript,' + encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'darwin' })");
  const run = (...args) => execFileSync(process.execPath, ['--import', darwin, script, '--dir', dir, ...args], {
    env: { ...process.env, HOME: home }, cwd: home, encoding: 'utf8', stdio: 'pipe', timeout: 15000,
  });
  const manifest = browser => path.join(home, 'Library', 'Application Support', browser, 'NativeMessagingHosts', HOST_NAME + '.json');
  return { home, dir, run, manifest };
}

const unix = { skip: process.platform === 'win32' };
test('macOS: the default source install includes the Aside target detected by the package', unix, t => {
  const { home, dir, run, manifest } = fixture(t);
  const exe = path.join(home, 'Applications', 'Aside.app', 'Contents', 'MacOS', 'Aside');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'fixture', { mode: 0o755 });
  const aside = findBrowsers({ home, platform: 'darwin' }).find(b => b.id === 'aside');
  assert.equal(aside.targets[0].file, manifest('Aside'));
  run();
  assert.ok(fs.existsSync(manifest('Aside')), 'missing the native host for Aside');
  const host = JSON.parse(fs.readFileSync(manifest('Aside')));
  assert.equal(host.path, path.join(dir, 'offview-host'));
  assert.deepEqual(host.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
  fs.accessSync(host.path, fs.constants.X_OK);
  run('--uninstall');
  assert.equal(fs.existsSync(manifest('Aside')), false);
  assert.equal(fs.existsSync(host.path), false);
});

test('macOS: explicit Aside setup and undo leave existing Chrome and Chromium registrations alone', unix, t => {
  const { run, manifest } = fixture(t);
  const other = ['Google/Chrome', 'Chromium'].map(manifest);
  for (const file of other) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'previous');
  }
  const aside = (...args) => run('--browsers', 'aside', ...args);
  aside();
  aside();
  for (const file of other) assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
  assert.ok(fs.existsSync(manifest('Aside')));
  aside('--uninstall');
  assert.equal(fs.existsSync(manifest('Aside')), false);
  for (const file of other) assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
});

test('macOS: a source checkout cannot undo or overwrite a different Aside bridge', unix, t => {
  const { home, dir, run, manifest } = fixture(t);
  const file = manifest('Aside');
  const other = JSON.stringify({ path: path.join(home, 'Earlier Bridge', 'offview-host') });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, other);
  run('--uninstall');
  assert.ok(fs.existsSync(file), 'undo removed another installation');
  assert.throws(() => run(), /registration/i);
  assert.equal(fs.readFileSync(file, 'utf8'), other);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(manifest('Google/Chrome')), false);
});
