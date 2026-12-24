import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PROFILE_FOLDER } from '../agent/legacy.mjs';
import { batchLauncher, commandFolder, nodeLauncher, shellLauncher, startupFiles } from '../agent/shell-command.mjs';
import { agentPermission, permissionFile, terminalPermission } from '../agent/permission.mjs';

const unix = { skip: process.platform === 'win32', timeout: 60000 };
const cli = fileURLToPath(new URL('../agent/offview.mjs', import.meta.url));
const system = '/usr/bin:/bin';
const agentFolder = process.platform === 'darwin' ? ['Library', 'Application Support', PROFILE_FOLDER, 'agent'] : ['.config', PROFILE_FOLDER.toLowerCase(), 'agent'];

function fixture(t, { shell = '/bin/bash', onPath = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "offview it's-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (...parts) => path.join(home, ...parts);
  const env = { HOME: home, SHELL: shell, PATH: (onPath ? file('.local', 'bin') + ':' : '') + system };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, cwd: home, timeout: 30000 });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  // In a session of its own: an interactive shell run in the background of a terminal would be stopped by it.
  const inShell = (command, args, shellPath) => spawnSync(shellPath, [...args, command], { encoding: 'utf8', env: { HOME: home, PATH: system, TERM: 'dumb' }, cwd: home, detached: true, timeout: 30000, killSignal: 'SIGKILL' });
  return { env, file, home, inShell, ok, run };
}
const list = dir => fs.readdirSync(dir, { recursive: true }).sort();

test('one install without a browser, compiler, registration or terminal answers the question; without it start prints the exact command', unix, t => {
  const { env, file, home, ok, run } = fixture(t, { onPath: true });
  const dir = file(...agentFolder);
  const refused = run('start', 'Task', '--agent-browser');
  assert.equal(refused.status, 1);
  const { command } = agentPermission(dir);
  assert.ok(JSON.parse(refused.stdout).error.message.endsWith(command));
  assert.deepEqual(fs.readdirSync(home), [], 'a refused start leaves nothing behind');

  assert.match(ok('install'), /Agents may not start their own recorded browser\. To allow it: .*install --yes/);
  assert.equal(agentPermission(dir).granted, false);
  assert.equal(spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env, cwd: home }).status, 0, 'the printed command runs as it is');
  assert.equal(agentPermission(dir).granted, true);
  assert.equal(fs.statSync(path.join(dir, 'permission.json')).mode & 0o777, 0o600);
  assert.match(ok('install'), /Agents on this computer may start .*chat log of the agent that started it, with its commands and results\. Agents may save tab videos here without blur\./, 'an upgrade does not ask again');
  assert.deepEqual(list(home).filter(f => /NativeMessagingHosts|offview-host|bridge\.json/.test(f)), []);
  const lines = ok('install').split('\n');
  assert.ok(lines.findIndex(l => l.startsWith('To record a task, paste')) < lines.findIndex(l => l.startsWith('Agents on this')), 'what to do next comes first');
  assert.ok(lines.includes('Check: offview doctor'));
  const checks = JSON.parse(run('doctor').stdout);
  assert.equal(checks.ok, true, JSON.stringify(checks));

  fs.chmodSync(path.join(dir, 'permission.json'), 0o666);
  assert.equal(agentPermission(dir).granted, false, 'a file other accounts can write is no answer');
  fs.chmodSync(path.join(dir, 'permission.json'), 0o600);
  ok('install', '--no');
  assert.equal(agentPermission(dir).granted, false);
  assert.equal(run('start', 'Task', '--agent-browser').status, 1);
  ok('install', '--yes');
  ok('uninstall');
  assert.deepEqual(fs.readdirSync(home), []);
});

test('an answer from before the question named videos without blur allows them only after a new yes', unix, t => {
  const { file, ok } = fixture(t, { onPath: true });
  const dir = file(...agentFolder), state = () => [agentPermission(dir).granted, agentPermission(dir).unblurredVideo];
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(permissionFile(dir), JSON.stringify({ v: 1, agentBrowser: true }), { mode: 0o600 });
  assert.match(ok('install'), /Agents may not save tab videos without blur; to allow it: .*install --yes/);
  ok('install', '--terminal');
  assert.deepEqual(state(), [true, false], 'neither an update nor another answer adds it');
  ok('install', '--yes');
  assert.deepEqual([...state(), terminalPermission(dir)], [true, true, true]);
});

test('terminals need their own yes: --yes alone, an update and an old answer never turn them on, and --no takes both back', unix, t => {
  const { file, home, ok, run } = fixture(t, { onPath: true });
  const dir = file(...agentFolder);
  assert.equal(run('install', '--terminal').status, 1);
  assert.match(ok('install', '--yes'), /Live terminal output is not recorded; .*chat log can still hold command results\. To record it too: .*install --terminal/);
  assert.equal(terminalPermission(dir), false);
  ok('install');
  assert.equal(terminalPermission(dir), false);
  const { at } = JSON.parse(fs.readFileSync(permissionFile(dir)));
  assert.match(ok('install', '--terminal'), /Live terminal output is recorded too\. Turn it off with: .*--no-terminal/);
  assert.deepEqual(JSON.parse(fs.readFileSync(permissionFile(dir))), { v: 1, agentBrowser: true, unblurredVideo: true, at, terminal: true });
  ok('install');
  assert.equal(terminalPermission(dir), true, 'an update keeps the answer');
  ok('install', '--no-terminal');
  assert.deepEqual([terminalPermission(dir), agentPermission(dir).granted], [false, true]);
  ok('install', '--terminal');
  ok('install', '--no');
  assert.deepEqual([terminalPermission(dir), agentPermission(dir).granted], [false, false]);
  ok('uninstall');
  assert.deepEqual(fs.readdirSync(home), []);
});

for (const [shell, args] of [['/bin/bash', [['-ic'], ['-lc']]], ['/usr/bin/zsh', [['-c'], ['-ic'], ['-lc']]], ['/bin/dash', [['-lc']]]]) {
  test(`a new ${path.basename(shell)} finds offview after install and not after uninstall, and startup files come back byte for byte`,
    { ...unix, skip: unix.skip || !fs.existsSync(shell) }, t => {
      const { file, home, inShell, ok } = fixture(t, { shell });
      const originals = { '.bashrc': '# mine\nalias ll="ls -l"', '.profile': '# login\n', '.zshenv': '' };
      for (const [name, text] of Object.entries(originals)) fs.writeFileSync(file(name), text);
      const before = list(home);
      // A login shell adds folders of the system, where this computer can have an offview of its own.
      const found = () => { const { status, stdout } = inShell('command -v offview', args[0], shell); return [status, stdout]; };
      const other = found();
      ok('install', '--yes');
      ok('install');
      for (const flags of args) {
        const result = inShell('command -v offview && offview help', flags, shell);
        assert.ok(result.stdout.split('\n').includes(file('.local', 'bin', 'offview')), flags + result.stderr);
        assert.match(result.stdout, /Usage: offview/);
      }
      for (const name of startupFiles({ env: { SHELL: shell }, home })) assert.equal(fs.readFileSync(name, 'utf8').split('>>> offview command').length, 2);
      const removed = inShell('offview uninstall', args[0], shell);
      assert.equal(removed.status, 0, removed.stderr);
      for (const [name, text] of Object.entries(originals)) assert.equal(fs.readFileSync(file(name), 'utf8'), text);
      assert.deepEqual(list(home), before);
      assert.deepEqual(found(), other, 'a new shell finds what it found before the install');
    });
}

test('a startup file that was not there is made and removed, a linked one is edited where it lives, and later edits stay', unix, t => {
  const { file, ok } = fixture(t, { shell: '/bin/bash' });
  fs.mkdirSync(file('dotfiles'));
  fs.writeFileSync(file('dotfiles', 'bashrc'), 'one\n');
  fs.symlinkSync(file('dotfiles', 'bashrc'), file('.bashrc'));
  ok('install');
  assert.ok(fs.lstatSync(file('.bashrc')).isSymbolicLink());
  assert.match(fs.readFileSync(file('.profile'), 'utf8'), /offview command/);
  fs.appendFileSync(file('.bashrc'), 'two\n');
  ok('uninstall');
  assert.equal(fs.readFileSync(file('dotfiles', 'bashrc'), 'utf8'), 'one\ntwo\n');
  assert.equal(fs.existsSync(file('.profile')), false);
});

test('another program called offview is never replaced, and a dry run writes nothing', unix, t => {
  const { file, home, ok } = fixture(t, { onPath: true });
  assert.match(ok('install', '--dry-run'), /Command: .*\.local\/bin\/offview/);
  assert.deepEqual(fs.readdirSync(home), []);
  fs.mkdirSync(file('.local', 'bin'), { recursive: true });
  fs.writeFileSync(file('.local', 'bin', 'offview'), 'mine');
  const full = ok('install', '--yes');
  assert.match(full, /was not installed: .*belongs to something else/);
  assert.match(full, /\nCheck: .*offview\.mjs' doctor --dir /);
  ok('uninstall');
  assert.equal(fs.readFileSync(file('.local', 'bin', 'offview'), 'utf8'), 'mine');
});

test('with another offview earlier on PATH, the install prints full commands', unix, t => {
  const { env, file, ok } = fixture(t, { onPath: true });
  fs.mkdirSync(file('first'));
  fs.writeFileSync(file('first', 'offview'), '#!/bin/sh\n', { mode: 0o755 });
  assert.match(ok('install', '--yes'), /\nCheck: offview doctor\n/);
  env.PATH = file('first') + ':' + env.PATH;
  const output = ok('install');
  assert.match(output, /Another offview comes first on PATH/);
  assert.match(output, /\nLocal CLI: .*offview\.mjs' status --dir /);
  assert.match(output, /\nCheck: .*offview\.mjs' doctor --dir /);
  assert.doesNotMatch(output, /: offview (?:install|doctor)/);
});

test('install and uninstall refuse while a recording runs in a browser Offview opened', unix, t => {
  const { file, ok, run } = fixture(t, { onPath: true });
  ok('install', '--yes');
  const folder = file(...agentFolder, 'browsers', 'a'.repeat(32) + '.temp');
  fs.mkdirSync(folder, { recursive: true });
  const active = pid => fs.writeFileSync(path.join(folder, 'active.json'), JSON.stringify({ id: 's1', pid, state: 'recording' }));
  active(process.pid);
  for (const verb of ['install', 'uninstall']) {
    const result = run(verb);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Recording s1 is still running/);
  }
  active(spawnSync(process.execPath, ['-e', '']).pid);
  ok('uninstall');
  assert.ok(fs.existsSync(path.join(folder, 'active.json')), 'the recording is kept');
});

// Everything stays in a new account folder, except that uninstall also removes the "Offview" settings checksums Chrome
// keeps under HKCU. Those belong to browsers Offview opened.
const windows = { skip: process.platform !== 'win32', timeout: 300000 };
const gitBash = [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
  .filter(Boolean).map(dir => path.join(dir, 'Git', 'bin', 'bash.exe')).find(file => fs.existsSync(file));
const windowsShells = {
  cmd: (line, options) => spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true }),
  PowerShell: (line, options) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line + '; if ($null -eq $LASTEXITCODE) { exit 1 }; exit $LASTEXITCODE'], options),
  'Git Bash': gitBash && ((line, options) => spawnSync(gitBash, ['-c', line], options)),
};
for (const [name, shell] of Object.entries(windowsShells)) for (const chosen of [null, 'Zoë 100%']) {
  test(`${name}: offview passes on exit codes and uninstalls itself cleanly${chosen ? ', from a folder with other letters' : ''}`,
    { ...windows, skip: windows.skip || !shell }, t => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
      t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
      const apps = path.join(home, 'L', 'Microsoft', 'WindowsApps');
      fs.mkdirSync(apps, { recursive: true });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|offview_.*)$/i.test(key)));
      Object.assign(env, { LOCALAPPDATA: path.join(home, 'L'), APPDATA: path.join(home, 'R'), USERPROFILE: home, Path: apps + ';' + process.env.PATH });
      const options = { env, cwd: home, encoding: 'utf8', windowsHide: true, timeout: 60000 };
      const dir = chosen ? ['--dir', path.join(home, chosen)] : [];
      const installed = spawnSync(process.execPath, [cli, 'install', ...dir], options);
      assert.equal(installed.status, 0, installed.stderr);
      const expect = (line, status) => {
        const result = shell(line, options), text = result.stdout + result.stderr;
        assert.equal(result.status, status, line + ': ' + text);
        assert.doesNotMatch(text, /batch file/i);
        return text;
      };
      assert.match(expect('offview help', 0), /Usage: offview/);
      expect('offview no-such-command', 2);
      assert.match(expect('offview start "Two words" --agent-browser', 1), /install --yes/);
      if (name === 'cmd') {
        fs.writeFileSync(path.join(home, 'outer.cmd'), '@call offview no-such-command\r\n@echo after %errorlevel%\r\n@exit /b 0\r\n');
        assert.match(expect('outer.cmd', 0), /after 2/, 'a batch file that calls it goes on');
      }
      expect('offview uninstall', 0);
      assert.deepEqual(fs.readdirSync(apps), []);
      assert.notEqual(shell('offview help', options).status, 0);
    });
}

test('launchers carry a chosen folder without overriding the caller’s, and Windows paths use variables, never other text', unix, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'show.mjs');
  fs.writeFileSync(script, 'console.log(JSON.stringify([process.env.OFFVIEW_AGENT_DIR, process.argv.slice(2)]))');
  const launcher = path.join(dir, 'offview');
  fs.writeFileSync(launcher, shellLauncher({ node: '/gone/node', cli: script, dir: "/a $HOME it's" }), { mode: 0o700 });
  const env = { PATH: path.dirname(process.execPath) + ':' + system };
  const show = extra => JSON.parse(spawnSync(launcher, ['a b', '$c'], { encoding: 'utf8', env: { ...env, ...extra } }).stdout);
  assert.deepEqual(show(), ["/a $HOME it's", ['a b', '$c']]);
  assert.equal(show({ OFFVIEW_AGENT_DIR: '/mine' })[0], '/mine');

  const win = { LOCALAPPDATA: 'C:\\Users\\Zoë\\AppData\\Local', ProgramFiles: 'C:\\Program Files', USERPROFILE: 'C:\\Users\\Zoë' };
  const paths = { node: 'C:\\Program Files\\nodejs\\node.exe', launcher: 'C:\\Users\\Zoë\\AppData\\Local\\Microsoft\\WindowsApps\\offview-launch.mjs' };
  const batch = batchLauncher(paths, win);
  assert.equal(batch, '@echo off\r\ngoto #_undefined_# 2>nul || title %COMSPEC% & "%ProgramFiles%\\nodejs\\node.exe" "%LOCALAPPDATA%\\Microsoft\\WindowsApps\\offview-launch.mjs" %*\r\n');
  assert.match(batchLauncher({ ...paths, node: 'D:\\100%\\node.exe' }, win), /"D:\\100%%\\node\.exe"/);
  assert.throws(() => batchLauncher({ ...paths, node: 'D:\\Zoë\\node.exe' }, win), /cannot be used/);

  const other = path.join(dir, "Zoë 100% it's");
  fs.mkdirSync(other);
  const main = path.join(other, 'main.mjs'), launch = path.join(dir, 'offview-launch.mjs');
  fs.writeFileSync(main, `import { isMain } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../agent/paths.mjs', import.meta.url))).href)};
    console.log(JSON.stringify([isMain(import.meta.url), process.env.OFFVIEW_AGENT_DIR, process.argv.slice(2)])); process.exitCode = 7;`);
  fs.writeFileSync(launch, nodeLauncher({ cli: main, dir: other }));
  const ran = spawnSync(process.execPath, [launch, 'a b'], { encoding: 'utf8', env });
  assert.deepEqual([ran.status, JSON.parse(ran.stdout)], [7, [true, other, ['a b']]]);
  assert.equal(commandFolder({ env: { PATH: '/usr/bin:relative/bin' }, home: dir, win: false }), null);
  const shared = path.join(dir, 'bin');
  fs.mkdirSync(shared);
  assert.equal(commandFolder({ env: { PATH: shared + '/' }, home: dir, win: false }), shared);
  fs.chmodSync(shared, 0o777);
  assert.equal(commandFolder({ env: { PATH: shared }, home: dir, win: false }), null, 'not a folder other accounts can write to');
});
