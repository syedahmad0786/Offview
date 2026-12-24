// What a person meets first when something is missing: an older Node.js, no browser and no network, no screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { download, openBrowser } from '../agent/browser.mjs';
import { NODE_MAJOR } from '../agent/check-node.mjs';
import { explain } from '../agent/commands.mjs';
import { openStudio } from '../agent/library.mjs';
import { noScreen, ownScreen } from '../agent/paths.mjs';

const agent = name => fileURLToPath(new URL('../agent/' + name, import.meta.url));
const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('an older Node.js is named in one line, with the version to install, by every program a person or an agent starts', t => {
  const preload = path.join(temp(t), 'old.cjs');
  // as Node.js 20 is: its version, and no built-in SQLite
  fs.writeFileSync(preload, `Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.20.2' } });
    process.getBuiltinModule = () => undefined;`);
  for (const args of [['offview.mjs', 'install', '--yes'], ['offview.mjs', 'doctor'], ['offview.mjs', 'start', 'x'], ['mcp.mjs']]) {
    const r = spawnSync(process.execPath, ['--require', preload, agent(args[0]), ...args.slice(1)], { encoding: 'utf8', input: '', timeout: 20000 });
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'offview: Offview needs Node.js 24 or newer, and this is Node.js 20.20.2. Install it from https://nodejs.org, then run the command again.\n');
  }
  assert.equal(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines.node, '>=' + NODE_MAJOR);
});

test('offview --version prints the version and nothing else', () => {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const flag of ['--version', '-v']) {
    const r = spawnSync(process.execPath, [agent('offview.mjs'), flag], { encoding: 'utf8', timeout: 20000 });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, version + '\n', '']);
  }
});

test('nothing on the way to that line imports a module an older Node.js does not have', () => {
  const seen = new Set(), missing = [];
  const walk = file => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const [, name] of text.matchAll(/^(?:import|export)\s[^;]*?from\s+'([^']+)'|^import\s+'([^']+)'/gm)) {
      if (!name) continue;
      if (/^node:(sqlite|sea|test)/.test(name)) missing.push(path.basename(file) + ' ' + name);
      else if (name.startsWith('.') && !name.endsWith('.json')) walk(path.resolve(path.dirname(file), name));
    }
  };
  for (const file of ['offview.mjs', 'mcp.mjs']) walk(agent(file));
  assert.ok(seen.size > 20, String(seen.size));
  assert.deepEqual(missing, []);
});

test('without a browser and a network the start says what is missing and what helps', async t => {
  const root = temp(t);
  const offline = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw offline; });
  await assert.rejects(download(root, () => {}), /Chrome for Testing could not be downloaded: googlechromelabs\.github\.io did not answer \(ENOTFOUND\)\. Connect this computer to the internet.*--browser PATH/);
  mock.mock.mockImplementation(async () => new Response('', { status: 503 }));
  await assert.rejects(download(root, () => {}), /answered 503\. Try again later, or name an installed Chrome/);
  mock.mock.mockImplementation(async url => String(url).endsWith('.zip')
    ? new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); c.error(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })); } }))
    : new Response('159.0.8154.112'));
  await assert.rejects(download(root, () => {}), /storage\.googleapis\.com did not answer \(UND_ERR_SOCKET\)/);
  assert.deepEqual(fs.readdirSync(root), [], 'nothing half downloaded stays');
});

test('without a screen Studio says so, and points to the export that works', { skip: process.platform !== 'linux' }, async t => {
  assert.equal(noScreen({}, 'linux'), true);
  assert.equal(noScreen({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), false);
  assert.equal(noScreen({}, 'win32'), false);
  assert.deepEqual(ownScreen({ DISPLAY: ':1', HOME: '/x' }, 'linux'), { DISPLAY: ':1', WAYLAND_DISPLAY: null, XAUTHORITY: null, XDG_RUNTIME_DIR: null });
  assert.equal(ownScreen({ DISPLAY: ':1' }, 'win32'), undefined);
  const { DISPLAY, WAYLAND_DISPLAY } = process.env;
  t.after(() => Object.assign(process.env, { ...(DISPLAY && { DISPLAY }), ...(WAYLAND_DISPLAY && { WAYLAND_DISPLAY }) }));
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  let error;
  try { await openStudio({ dir: temp(t), id: 's1766457114000042' }); } catch (e) { error = explain(e); }
  assert.deepEqual(error, { code: 'needs_person', message: 'Opening Studio needs a screen, and this session has none.',
    hint: 'Run it in a desktop session on this computer. Exports need no screen: offview export s1766457114000042' });
  await assert.rejects(openBrowser({ root: temp(t), folder: temp(t), show: true, notify() {} }), /A browser window needs a screen/);
});
