import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BROWSERS, findBrowsers } from '../agent/install-browsers.mjs';
import { HOST_NAME } from '../extension/agent/protocol.js';
import { AGENT_DIR_ENV, PROFILE_FOLDER } from '../agent/legacy.mjs';
import { setup } from '../agent/setup.mjs';
import { links } from '../scripts/release/check.mjs';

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
    CODEX_HOME: file('.codex'), CLAUDE_CONFIG_DIR: home, PATH: file('.local', 'bin') + path.delimiter + process.env.PATH };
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
test('every link in the installed pages leads to an installed file', unix, t => {
  const { dir, ok } = fixture(t);
  ok('install', '--yes');
  const runtime = path.join(dir, 'runtime');
  const files = fs.readdirSync(runtime, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    .map(f => path.join(f.parentPath, f.name)).map(f => ({ path: path.relative(runtime, f).replaceAll(path.sep, '/'), data: fs.readFileSync(f) }));
  assert.ok(files.some(f => f.path === 'docs/COMMANDS.md') && files.some(f => f.path === 'docs/AGENTS-GUIDE.md'));
  assert.deepEqual(links(files).broken, []);
});

test('an install killed around the runtime switch is put back by the next install or uninstall', unix, t => {
  const { dir, env, file, home, ok, run } = fixture(t);
  const args = ['install', '--profile-dir', file('profile'), '--agents', 'none'];
  ok(...args);
  const runtime = path.join(dir, 'runtime'), hook = file('kill.mjs');
  fs.writeFileSync(path.join(runtime, 'local.txt'), 'keep');
  const cli = fileURLToPath(new URL('../agent/offview.mjs', import.meta.url));
  const stages = () => fs.readdirSync(dir).filter(name => name.startsWith('setup-'));
  const killAfter = target => {
    fs.writeFileSync(hook, `import fs from 'node:fs'; import path from 'node:path';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => { rename(from, to); if (${target}) process.kill(process.pid, 'SIGKILL'); };`);
    assert.equal(spawnSync(process.execPath, ['--import', hook, cli, ...args], { env, cwd: home, timeout: 30000 }).signal, 'SIGKILL');
    assert.equal(stages().length, 1);
  };
  for (const target of ["path.basename(to) === 'old'", "path.basename(from) === 'next'", "path.basename(to) === 'install.json'"]) {
    killAfter(target);
    ok(...args);
    assert.deepEqual(stages(), []);
    assert.equal(fs.readFileSync(path.join(runtime, 'local.txt'), 'utf8'), 'keep');
  }
  killAfter("path.basename(to) === 'old'");
  const [unknown] = stages();
  fs.rmSync(path.join(dir, unknown, '.offview-stage')); // whose it is cannot be told any more
  assert.ok(ok(...args).includes('Left alone, may hold an earlier copy of Offview: ' + path.join(dir, unknown)));
  assert.equal(fs.readFileSync(path.join(dir, unknown, 'old', 'local.txt'), 'utf8'), 'keep');
  fs.rmSync(path.join(dir, unknown), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'local.txt'), 'keep');
  killAfter("path.basename(from) === 'next'");
  fs.rmSync(path.join(runtime, 'local.txt'));
  ok('uninstall');
  assert.deepEqual(stages(), []);
  assert.equal(run('uninstall').status, 0);
});

test('a first install killed while it copies leaves nothing behind after the next one', unix, t => {
  const { dir, env, file, home, ok } = fixture(t);
  const args = ['install', '--profile-dir', file('profile'), '--agents', 'none'];
  const hook = file('kill.mjs'), cli = fileURLToPath(new URL('../agent/offview.mjs', import.meta.url));
  fs.writeFileSync(hook, `import fs from 'node:fs';
    const open = fs.openSync; let count = 0;
    fs.openSync = (file, ...rest) => { const fd = open(file, ...rest); if (/setup-.*extension/.test(file) && ++count === 100) process.kill(process.pid, 'SIGKILL'); return fd; };`);
  assert.equal(spawnSync(process.execPath, ['--import', hook, cli, ...args], { env, cwd: home, timeout: 30000 }).signal, 'SIGKILL');
  const stages = () => fs.readdirSync(dir).filter(name => name.startsWith('setup-'));
  assert.equal(stages().length, 1);
  ok(...args);
  assert.deepEqual(stages(), []);
});

test('folders of the person that are named like a setup folder stay through install, reinstall and uninstall', unix, t => {
  const { dir, file, ok, write } = fixture(t);
  const mine = ['setup-photos/next/photo.txt', 'setup-albums/old/photo.txt', 'setup-papers/one.txt', 'setup-letter',
    'setup-backup/notes.txt', 'setup-backup/next/package.json', 'setup-backup/old/package.json'].map(name => path.join(dir, name));
  const packageText = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const text = name => name.endsWith('package.json') ? packageText : 'mine';
  for (const name of mine) write(name, text(name));
  fs.mkdirSync(path.join(dir, 'setup-nobody'));
  const args = ['install', '--profile-dir', file('profile'), '--agents', 'none'];
  for (const step of [args, args, ['uninstall']]) {
    ok(...step);
    for (const name of mine) assert.equal(fs.readFileSync(name, 'utf8'), text(name), step[0] + ' ' + name);
    assert.ok(fs.existsSync(path.join(dir, 'setup-nobody')));
    assert.equal(fs.existsSync(path.join(dir, 'runtime', 'agent', 'offview.mjs')), step[0] === 'install');
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('setup-')).sort(), ['setup-albums', 'setup-backup', 'setup-letter', 'setup-nobody', 'setup-papers', 'setup-photos']);
  }
});

test('uninstall says what it kept and what removing Offview from a browser would delete', unix, t => {
  const { dir, file, ok, write } = fixture(t);
  ok('install', '--agents', 'none');
  assert.doesNotMatch(ok('uninstall'), /Kept the|own browser/);
  ok('install', '--profile-dir', file('profile'), '--agents', 'none');
  write(path.join(dir, 'library', 'saved'), 'x');
  write(path.join(dir, 'recording-backups', 'saved'), 'x');
  const output = ok('uninstall');
  assert.ok(output.includes('Kept the recordings from browsers Offview opened: ' + path.join(dir, 'library')));
  assert.ok(output.includes('Kept the recording backups: ' + path.join(dir, 'recording-backups')));
  assert.match(output, /Removing Offview from the browser is optional and deletes those recordings, so export/);
  assert.ok(fs.existsSync(path.join(dir, 'library', 'saved')));
});

test('an agent without a setup of its own is named with the ones that have one and the way that works', unix, t => {
  const { home, run } = fixture(t);
  const result = run('install', '--yes', '--agents', 'grok');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no setup of its own for "grok".*claude, codex.*line that install prints/);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('the undo line of an npx install uses the installed copy, not whatever is newest online', unix, t => {
  const { env, home } = fixture(t);
  const copy = path.join(home, '_npx', 'a', 'offview'), source = fileURLToPath(new URL('../', import.meta.url));
  for (const name of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'PRIVACY.md', 'SECURITY.md', 'CHANGELOG.md', 'EXPORTS.md', 'docs', 'agent', 'extension', 'cloud']) fs.cpSync(path.join(source, name), path.join(copy, name), { recursive: true });
  const installed = spawnSync(process.execPath, [path.join(copy, 'agent', 'offview.mjs'), 'install', '--agents', 'none'], { encoding: 'utf8', env, cwd: home, timeout: 30000 });
  assert.equal(installed.status, 0, installed.stderr);
  const undo = installed.stdout.split('\n').find(line => line.startsWith('Undo:')).slice(5).trim();
  assert.doesNotMatch(undo, /npx|github/);
  fs.rmSync(path.join(home, '_npx'), { recursive: true });
  const result = spawnSync('/bin/sh', ['-c', undo], { encoding: 'utf8', env, cwd: home, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Removed the Offview program/);
});

test('a failed runtime switch restores the old directory and keeps the receipt usable', unix, async t => {
  const { dir, file, ok, write } = fixture(t);
  const args = ['install', '--dir', dir, '--profile-dir', file('profile'), '--agents', 'none'];
  const output = ok(...args);
  const runtime = path.join(dir, 'runtime');
  const receipt = path.join(dir, 'install.json');
  const before = fs.readFileSync(receipt);
  const inode = fs.statSync(runtime).ino;
  write(path.join(runtime, 'local.txt'), 'keep');
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === runtime && path.basename(from) === 'next') throw new Error('switch failed');
    return rename(from, to);
  });
  await assert.rejects(setup(args, () => {}), /switch failed/);
  mock.mock.restore();
  assert.equal(fs.statSync(runtime).ino, inode);
  assert.deepEqual(fs.readFileSync(receipt), before);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith('setup-')));
  ok(...args);
  assert.notEqual(fs.statSync(runtime).ino, inode);
  assert.equal(fs.readFileSync(path.join(runtime, 'local.txt'), 'utf8'), 'keep');
  ok('uninstall');
  const undo = output.split('\n').find(line => line.startsWith('Undo:')).slice(5).trim();
  const result = spawnSync('/bin/sh', ['-c', undo], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing changed/);
});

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
  assert.deepEqual(fs.readdirSync(home).sort(), ['.local', 'private', 'profile']);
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
  const skill = root => file(root, 'skills', 'offview', 'SKILL.md');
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

test('the managed runtime carries Offview Cloud, and uninstall revokes and removes the cloud pairing only when asked, reporting what the Worker confirmed', unix, async t => {
  const { createServer } = await import('node:http');
  const { execFile } = await import('node:child_process');
  const { CLOUD_FILES } = await import('../agent/cloud-setup.mjs');
  const { dir, env, file, ok } = fixture(t);
  const cli = fileURLToPath(new URL('../agent/offview.mjs', import.meta.url));
  const runAsync = (...args) => new Promise(resolve => execFile(process.execPath, [cli, ...args], { encoding: 'utf8', env, cwd: file() },
    (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr })));
  const install = () => ok('install', '--profile-dir', file('profile'));
  install();
  const runtime = path.join(dir, 'runtime');
  for (const f of [...CLOUD_FILES.storage, ...CLOUD_FILES.render]) assert.ok(fs.statSync(path.join(runtime, f)).isFile(), f);
  const setup = spawnSync(process.execPath, [path.join(runtime, 'agent', 'offview.mjs'), 'cloud', 'setup', '--render', '--dir', dir], { encoding: 'utf8', env: { ...env, CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '' } });
  assert.match(setup.stdout, /Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID/, 'the installed copy finds every Cloud file, then asks for credentials');

  const deleted = [];
  const worker = createServer((req, res) => {
    if (req.method === 'DELETE' && req.url === '/device') deleted.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"paired":false}');
  }).listen(0, '127.0.0.1');
  t.after(() => worker.close());
  await new Promise(r => worker.once('listening', r));
  const token = 'c'.repeat(64);
  const pairing = origin => fs.writeFileSync(path.join(dir, 'cloud.json'), JSON.stringify({ origin, token, render: false }), { mode: 0o600 });
  const origin = 'http://127.0.0.1:' + worker.address().port;

  pairing(origin);
  const kept = await runAsync('uninstall');
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /Kept .*cloud\.json: this computer can still use Offview Cloud at http:\/\/127\.0\.0\.1/);
  assert.ok(fs.existsSync(path.join(dir, 'cloud.json')));
  assert.deepEqual(deleted, []);

  const revoked = await runAsync('uninstall', '--cloud', 'revoke');
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.match(revoked.stdout, /Revoked this computer on Offview Cloud at http:\/\/127\.0\.0\.1:\d+ and removed cloud\.json/);
  assert.deepEqual(deleted, ['Bearer ' + token]);
  assert.equal(fs.existsSync(path.join(dir, 'cloud.json')), false);

  install();
  pairing('http://127.0.0.1:9');
  const offline = await runAsync('uninstall', '--cloud', 'revoke');
  assert.match(offline.stdout, /Removed cloud\.json, but Offview Cloud at http:\/\/127\.0\.0\.1:9 did not confirm the revocation/);
  assert.equal(fs.existsSync(path.join(dir, 'cloud.json')), false);
  const skill = file('offview-cloud-check');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: offview-cloud-check\ndescription: "Synthetic skill."\n---\n\n# Check\n');
  ok('install', '--skill', skill, '--agents', 'claude');
  pairing(origin);
  const skillOnly = await runAsync('uninstall', '--cloud', 'revoke');
  assert.match(skillOnly.stdout, /Remove claude: .*[\s\S]*Revoked this computer on Offview Cloud/);
  assert.equal(fs.existsSync(path.join(dir, 'cloud.json')), false);
  assert.equal(deleted.length, 2);
  assert.equal(spawnSync(process.execPath, [cli, 'uninstall', '--cloud', 'maybe'], { encoding: 'utf8', env }).status, 1);
});

test('after a yes the skill goes to the agents this account uses, leaves their own versions alone, and one line serves any other', unix, t => {
  const { dir, env, file, ok, write } = fixture(t);
  env.CLAUDE_CONFIG_DIR = file('.claude');
  const claude = file('.claude', 'skills', 'offview', 'SKILL.md'), codex = file('.agents', 'skills', 'offview', 'SKILL.md');
  const aside = file('.aside', 'u', '0', 'skills', 'user', 'offview-record-this', 'SKILL.md');
  const nobody = ok('install', '--yes');
  assert.ok(![claude, codex, aside].some(f => fs.existsSync(f)), 'agents this account does not use get no folder');
  const line = nobody.split('\n').find(l => l.includes('Record this task with Offview'));
  const portable = /First read "([^"]+)"/.exec(line)[1];
  assert.equal(portable, path.join(dir, 'runtime', 'agent', 'skills', 'offview', 'SKILL.md'));
  for (const d of ['.claude', '.codex', '.aside/u/0']) fs.mkdirSync(file(...d.split('/')), { recursive: true });
  ok('install', '--no');
  assert.equal(fs.existsSync(claude), false, 'no skill without a yes');
  ok('install', '--yes', '--agents', 'none');
  assert.equal(fs.existsSync(claude), false);
  write(codex, 'my own');
  const output = ok('install', '--yes');
  assert.equal(fs.readFileSync(claude, 'utf8'), fs.readFileSync(portable, 'utf8'));
  assert.equal(fs.readFileSync(codex, 'utf8'), 'my own');
  assert.match(output, /codex skill: kept your own version/);
  assert.match(fs.readFileSync(aside, 'utf8'), /name: "offview-record-this"/);
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'install.json')));
  assert.deepEqual([info.targets, info.personal], [[], false], 'no browser is registered for this');
  for (const f of ['.claude.json', '.codex/config.toml']) assert.equal(fs.existsSync(file(...f.split('/'))), false, 'MCP settings change only when asked');
  write(claude, 'edited');
  ok('install');
  assert.equal(fs.readFileSync(claude, 'utf8'), 'edited');
});

test('the skill’s install line leaves an Offview that already serves Aside and Chrome exactly as it is', t => {
  const { env, file, home, ok, write } = fixture(t);
  const win = process.platform === 'win32';
  // the usual folder, not one of the test's: the older bridge has a folder of its own
  delete env.OFFVIEW_AGENT_DIR;
  delete env[AGENT_DIR_ENV];
  Object.assign(env, { CLAUDE_CONFIG_DIR: '', XDG_CONFIG_HOME: file('.config'), LOCALAPPDATA: file('local'), APPDATA: file('roaming') });
  if (win) { fs.mkdirSync(env.LOCALAPPDATA); fs.mkdirSync(env.APPDATA); }
  const bridge = file('acceptance', 'bridge'), manifest = JSON.stringify({ name: HOST_NAME, path: path.join(bridge, 'offview-host') });
  for (const [name, text] of [
    [file('.aside', 'u', '0', 'skills', 'user', 'offview-record-this', 'SKILL.md'), 'the skill of the older version'],
    [file('.aside', 'u', '0', 'mcp.json'), '{"mcpServers":{"offview":{"command":"offview-mcp"}}}'],
    [file('.config', 'Aside', 'NativeMessagingHosts', HOST_NAME + '.json'), manifest],
    [file('.config', 'google-chrome', 'NativeMessagingHosts', HOST_NAME + '.json'), manifest],
    [file('.config', 'chromium', 'NativeMessagingHosts', HOST_NAME + '.json'), manifest],
    [path.join(bridge, 'install.json'), '{"targets":[{"browser":"aside"}]}'], [path.join(bridge, 'token'), 'a'.repeat(64)],
    [path.join(bridge, 'recording-backups', 'r-1', 'm.abx'), 'a recording'],
    [file('.claude.json'), '{"mcpServers":{"offview":{"command":"offview-mcp"}}}'],
    [file('.claude', 'skills', 'offview', 'SKILL.md'), 'from the repository'],
  ]) write(name, text);
  const look = () => {
    const seen = {};
    for (const entry of fs.readdirSync(home, { recursive: true, withFileTypes: true })) {
      const name = path.join(entry.parentPath, entry.name);
      if (entry.isFile()) seen[name] = fs.statSync(name).mtimeMs + ' ' + fs.readFileSync(name, 'base64');
    }
    const keys = !win ? [] : ['Google\\Chrome', 'Chromium', 'Microsoft\\Edge'].map(product =>
      spawnSync('reg', ['query', `HKCU\\Software\\${product}\\NativeMessagingHosts\\${HOST_NAME}`, '/s'], { encoding: 'utf8' }).stdout);
    return { seen, keys };
  };
  const own = ['.config/' + PROFILE_FOLDER.toLowerCase(), 'local/' + PROFILE_FOLDER, 'Library/Application Support/' + PROFILE_FOLDER];
  const before = look();
  const same = (step) => {
    const now = look();
    for (const [name, content] of Object.entries(before.seen)) assert.equal(now.seen[name], content, step + ' changed ' + name);
    assert.deepEqual(now.keys, before.keys, step + ' changed a browser registration');
    return Object.keys(now.seen).filter(name => !(name in before.seen)).map(name => path.relative(home, name).split(path.sep).join('/'));
  };
  for (const step of [['install', '--yes', '--terminal'], ['install', '--yes', '--terminal'], ['install', '--yes', '--no-terminal']]) {
    assert.match(ok(...step), /aside skill: kept your own version/);
    const added = same(step.join(' ')).filter(name => !own.some(folder => name.startsWith(folder + '/agent/')));
    assert.deepEqual(added.filter(name => !['.local/bin/offview', '.bashrc', '.profile', '.zshenv'].includes(name)), [], 'and it adds nothing outside its own folder but the command');
  }
  ok('uninstall');
  same('uninstall');
});

test('a skill that the skills installer linked into an agent’s folder stays as it is, and the install goes on', unix, t => {
  const { dir, env, file, ok, run, write } = fixture(t);
  env.CLAUDE_CONFIG_DIR = file('.claude');
  const one = file('.agents', 'skills', 'offview'), link = file('.claude', 'skills', 'offview');
  write(path.join(one, 'SKILL.md'), 'from the repository');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(one, link);
  const output = ok('install', '--yes');
  assert.match(output, /claude skill: kept your own version/);
  assert.match(output, /can go on now/);
  assert.ok(fs.existsSync(path.join(dir, 'permission.json')));
  assert.notEqual(run('install', '--agents', 'claude').status, 0, 'named, it is refused instead of replaced');
  ok('uninstall');
  assert.equal(fs.readlinkSync(link), one);
  assert.equal(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), 'from the repository');
  // the other way round: linked after Offview had put its own copy there
  fs.unlinkSync(link);
  ok('install', '--yes');
  assert.ok(fs.lstatSync(link).isDirectory());
  fs.rmSync(link, { recursive: true });
  fs.symlinkSync(one, link);
  assert.match(ok('uninstall'), /Left alone: .*SKILL\.md[\s\S]*Removed the Offview program/);
  assert.equal(fs.readlinkSync(link), one);
  assert.equal(fs.existsSync(path.join(dir, 'runtime')), false);
});
