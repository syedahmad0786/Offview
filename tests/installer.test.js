import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BROWSERS, findBrowsers } from '../agent/install-browsers.mjs';
import { HOST_NAME } from '../extension/agent/protocol.js';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'offview home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (...parts) => path.join(home, ...parts);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
  };
  const dir = file('private', 'agent');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: file('conf'), OFFVIEW_AGENT_DIR: dir,
    CODEX_HOME: file('.codex'), CLAUDE_CONFIG_DIR: home };
  const cli = fileURLToPath(new URL('../agent/offview.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, cwd: home, timeout: 30000 });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { dir, env, file, home, ok, run, write };
}

test('detect Chromium family executables and profiles, using their distinct manifest locations and shared HKCU keys', t => {
  const { home, write, file } = fixture(t);
  const env = { LOCALAPPDATA: home, ProgramFiles: file('Program Files') };
  for (const [root, exe] of [['Google/Chrome', 'chrome'], ['Microsoft/Edge', 'msedge'], ['BraveSoftware/Brave-Browser', 'brave'], ['Vivaldi', 'vivaldi']]) {
    write(path.join(env.ProgramFiles, root, 'Application', exe + '.exe'), '');
  }
  for (const name of ['Aside', 'Chromium']) write(file(name, 'User Data', 'Local State'), '{}');
  const win = findBrowsers({ platform: 'win32', home, env });
  assert.deepEqual(win.map(b => b.id), BROWSERS);
  const keys = id => win.find(b => b.id === id).targets.map(t => t.key);
  assert.deepEqual(keys('aside'), [...keys('chromium'), ...keys('chrome')]);
  assert.ok(keys('brave').includes(keys('chrome')[0]));
  assert.ok(keys('edge')[0].includes('Microsoft\\Edge'));
  assert.equal(win.find(b => b.id === 'brave').page, 'brave://extensions/');
  assert.throws(() => findBrowsers({ platform: 'win32', profileDir: home }), /Linux/);
  assert.throws(() => findBrowsers({ platform: 'linux', profileDir: home, names: ['brave'] }), /standard folder/);
  write(file('Applications', 'Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser'), '');
  const mac = findBrowsers({ platform: 'darwin', home, env, names: ['brave'] });
  assert.equal(mac[0].targets[0].file, file('Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', HOST_NAME + '.json'));
  const linux = findBrowsers({ platform: 'linux', home, env: { PATH: '' }, names: ['aside', 'vivaldi'] });
  assert.equal(linux[0].targets[0].file, file('.config', 'Aside', 'NativeMessagingHosts', HOST_NAME + '.json'));
  assert.equal(linux[1].targets[0].file, file('.config', 'vivaldi', 'NativeMessagingHosts', HOST_NAME + '.json'));
});

const unix = { skip: process.platform === 'win32', timeout: 45000 };
test('noninteractive setup skips agent files, prints the one folder and undo; dry run and repeat removal are inert', unix, t => {
  const { dir, file, home, ok, run } = fixture(t);
  const args = ['install', '--profile-dir', file('profile')];
  assert.match(ok(...args, '--dry-run', '--open', '--agents', 'all'), /Dry run/);
  assert.equal(run(...args, '--agents', 'unknown').status, 1);
  assert.deepEqual(fs.readdirSync(home), []);
  const output = ok(...args);
  assert.match(output, /Load unpacked/);
  assert.ok(output.includes(path.join(dir, 'runtime', 'extension')));
  assert.match(output, /Undo:.*uninstall/);
  assert.deepEqual(fs.readdirSync(home).sort(), ['private', 'profile']);
  ok('uninstall');
  assert.match(ok('uninstall'), /Nothing changed/);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('reinstall retains first backups, a prior bridge, a token, unrelated post-install edits and user data', unix, t => {
  const { dir, file, ok, run, write } = fixture(t);
  const claude = file('.claude.json'), codex = file('.codex', 'config.toml'), cursor = file('.cursor', 'mcp.json');
  const legacy = path.join(dir, 'install.json'), token = path.join(dir, 'token');
  const profile = file('p');
  const registration = path.join(profile, 'NativeMessagingHosts', HOST_NAME + '.json');
  const originals = new Map([
    [legacy, '{"host":"prior"}\n'], [token, 'a'.repeat(64) + '\n'], [registration, 'original registration'],
    [claude, '{"mcpServers":{"offview":{"command":"old"}},"unrelated":true}\r\n'],
    [codex, '# keep\r\nmodel = "local"\r\n'], [cursor, '{"mcpServers":{"other":{"command":"test"}}}'],
  ]);
  for (const [name, text] of originals) write(name, text);
  fs.chmodSync(token, 0o600);
  fs.chmodSync(dir, 0o700);
  const args = ['install', '--profile-dir', profile, '--agents', 'all'];
  const out = ok(...args);
  assert.equal(out.split('Backup: ').length, 5);
  assert.doesNotMatch(ok(...args), /Backup: /);
  assert.deepEqual(fs.readFileSync(token, 'utf8'), originals.get(token));
  const info = JSON.parse(fs.readFileSync(legacy));
  assert.equal(info.targets.length, 1);
  const agentFiles = info.setup.files.filter(f => f.agent);
  assert.equal(agentFiles.length, 4);
  for (const f of agentFiles) {
    assert.equal(f.backups.length, 1);
    assert.equal(path.dirname(f.backups[0].file), path.dirname(f.file));
    assert.equal(fs.readFileSync(f.backups[0].file, 'utf8'), originals.get(f.file) ?? '');
  }
  const payload = JSON.parse(fs.readFileSync(claude));
  payload.later = 'kept';
  write(claude, JSON.stringify(payload));
  const saved = path.join(dir, 'recording-backups', 'keep.me');
  write(saved, 'mine');
  write(registration, '{}');
  const d = JSON.parse(run('doctor').stdout);
  assert.equal(d.checks.find(c => c.name === 'registered: chromium').ok, false);
  assert.equal(d.checks.filter(c => c.name.startsWith('agent: ') && c.ok).length, 4);
  assert.equal(run('uninstall').status, 1);
  assert.ok(fs.existsSync(info.host));
  write(registration, fs.readFileSync(info.manifest));
  ok('uninstall');
  for (const [name, text] of originals) {
    const actual = fs.readFileSync(name, 'utf8');
    if (name === claude) assert.deepEqual(JSON.parse(actual), { ...JSON.parse(text), later: 'kept' });
    else assert.equal(actual, text);
  }
  assert.equal(fs.readFileSync(saved, 'utf8'), 'mine');
  assert.equal(fs.existsSync(file('.aside')), false);
  for (const f of agentFiles) assert.equal(fs.existsSync(f.backups[0].file), false);
});

test('malformed vendor settings roll back earlier edits and all new runtime, token and registration files', unix, t => {
  const { file, home, run, write } = fixture(t);
  const broken = file('.cursor', 'mcp.json');
  const text = '{"mcpServers":';
  write(broken, text);
  const result = run('install', '--profile-dir', file('p'), '--agents', 'claude,codex,cursor');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /mcp\.json/);
  assert.deepEqual(fs.readdirSync(home), ['.cursor']);
  assert.equal(fs.readFileSync(broken, 'utf8'), text);
});

test('built-in recorder skills respect client selection, existing files, local edits and rollback', unix, t => {
  const { file, home, ok, run, write } = fixture(t);
  const skill = root => file(root, 'skills', 'offview-record-this', 'SKILL.md');
  const claude = skill(''), codex = skill('.agents');
  const args = ['install', '--profile-dir', file('profile'), '--agents', 'claude,codex'];
  assert.ok(ok(...args, '--dry-run').includes(codex));
  assert.deepEqual(fs.readdirSync(home), []);
  write(codex, 'local copy');
  assert.equal(run(...args).status, 1);
  assert.equal(fs.readFileSync(codex, 'utf8'), 'local copy');
  assert.deepEqual(fs.readdirSync(home), ['.agents']);
  fs.rmSync(codex);
  ok(...args);
  assert.equal(fs.readFileSync(codex, 'utf8'), fs.readFileSync(claude, 'utf8'));
  assert.equal(fs.existsSync(file('.aside')), false);
  const saved = fs.readFileSync(claude, 'utf8');
  write(claude, 'local edits');
  assert.equal(run(...args).status, 1);
  assert.equal(fs.readFileSync(claude, 'utf8'), 'local edits');
  assert.equal(run('uninstall').status, 1);
  write(claude, saved);
  ok('uninstall');
  assert.equal(fs.existsSync(codex), false);
  assert.equal(fs.existsSync(claude), false);
  const aside = file('.aside', 'u', '0', 'skills', 'user', 'offview-record-this', 'SKILL.md');
  write(aside, 'my recorder');
  assert.equal(run(...args.slice(0, -1), 'aside').status, 1);
  assert.equal(fs.readFileSync(aside, 'utf8'), 'my recorder');
});
