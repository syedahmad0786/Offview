import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Offview } from '../../agent/client.mjs';
import { doctor } from '../../agent/doctor.mjs';
import { install, parseArgs, WIN_KEYS } from '../../agent/install.mjs';
import { endpoint, tokenFile } from '../../agent/paths.mjs';
import { windowsLaunchers } from '../../agent/windows-launcher.mjs';
import { checkOwnerOnly, currentUserSid, describeAcl, dumpScript, hardenPipe, parseAcl, pipeAccess, pipeHardenScript, pipeIsPrivate, powershellPath, readAcl, registry, restrictToUser } from '../../agent/winacl.mjs';
import { encodeNative, nativeDecoder } from '../../agent/wire.mjs';
import { EXTENSION_ID, HOST_NAME } from '../../extension/agent/protocol.js';
import { denied, frameReader, openPipe, plainServer, shellRunner, simultaneousChallenges, waitForFile, writeJson } from './windows-pipe-lib.mjs';

assert.equal(process.platform, 'win32', 'This fixture requires Windows');
const [shell, version] = process.argv.slice(2);
assert.ok(path.isAbsolute(shell ?? ''));
assert.ok(['5.1', '7'].includes(version));
const ps = (script) => execFileSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
  { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
const reportedVersion = ps('$PSVersionTable.PSVersion.ToString()').trim();
assert.ok(reportedVersion.startsWith(version + '.'), `Expected PowerShell ${version}, got ${reportedVersion}`);
const shellExec = (program, args, options) =>
  execFileSync(program === powershellPath() ? shell : program, args, options);

const q = (value) => "'" + value.replaceAll("'", "''") + "'";
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offview smoke '));
const dir = path.join(root, "test user's 100% & ! bridge");
const registryRoot = 'HKCU\\Software\\OffviewNativeSmoke-' + randomUUID();
for (const browser of Object.keys(WIN_KEYS)) WIN_KEYS[browser] = `${registryRoot}\\${browser}\\NativeMessagingHosts`;
const keys = Object.fromEntries(Object.entries(WIN_KEYS).map(([browser, key]) => [browser, `${key}\\${HOST_NAME}`]));
const manifestPath = path.join(dir, HOST_NAME + '.json');
const launchers = windowsLaunchers(dir);
const { host: launcher, mcp, cli, legacy } = launchers;
const infoPath = path.join(dir, 'install.json');
const token = tokenFile(dir);
const origin = `chrome-extension://${EXTENSION_ID}/`;

const runInstaller = (...args) => install(parseArgs(['--dir', dir, '--quiet', ...args]));
const regQuery = (key) => registry(['query', key, '/ve']);
const assertAbsent = (key) => assert.throws(() => registry(['query', key]), { status: 1 });
function assertRegistered(key) {
  const value = regQuery(key).split(/\r?\n/).find((line) => /\sREG_SZ\s+/.test(line));
  assert.equal(value?.split(/\sREG_SZ\s+/)[1]?.trim(), manifestPath);
}

function auditAcls() {
  const sid = currentUserSid(shellExec);
  for (const target of [dir, token]) {
    const result = checkOwnerOnly(target, shellExec);
    assert.ok(result.ok, `PowerShell ${reportedVersion} did not verify ${path.basename(target)}: ${result.detail}`);
  }
  const probe = path.join(root, "ACL probe's folder");
  fs.mkdirSync(probe);
  const probeFile = path.join(probe, "probe's file");
  fs.writeFileSync(probeFile, 'fixture');
  for (let i = 0; i < 2; i++) {
    restrictToUser(probe, { folder: true, exec: shellExec });
    restrictToUser(probeFile, { exec: shellExec });
  }
  try {
    ps("$ErrorActionPreference = 'Stop'; $p = " + q(probe) + '; $info = [System.IO.DirectoryInfo]::new($p); ' +
      "$section = [System.Security.AccessControl.AccessControlSections]::Access; " +
      "$acl = if ($PSVersionTable.PSEdition -eq 'Core') { [System.IO.FileSystemAclExtensions]::GetAccessControl($info, $section) } else { $info.GetAccessControl($section) }; " +
      '$sid = [System.Security.Principal.SecurityIdentifier]::new(' + q(sid === 'S-1-5-18' ? 'S-1-5-32-544' : 'S-1-5-18') + '); ' +
      "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'Read', 'ContainerInherit', 'InheritOnly', 'Allow'); " +
      "$acl.AddAccessRule($rule); if ($PSVersionTable.PSEdition -eq 'Core') { [System.IO.FileSystemAclExtensions]::SetAccessControl($info, $acl) } else { $info.SetAccessControl($acl) }");
    assert.throws(() => readAcl(probe, shellExec), (err) => {
      assert.match(String(err.stderr), /Unsupported ACE/);
      return true;
    });
  } finally {
    restrictToUser(probe, { folder: true, exec: shellExec });
  }
  console.log(`PowerShell ${reportedVersion}: verified protected ACLs and rejected a real InheritOnly entry`);
}

async function* nativeFrames(stdout) {
  const decoder = nativeDecoder();
  for await (const chunk of stdout) yield* decoder.push(chunk);
}

function assertGuiExecutable(file) {
  const pe = fs.readFileSync(file);
  assert.equal(pe.toString('ascii', 0, 2), 'MZ');
  const header = pe.readUInt32LE(0x3c);
  assert.equal(pe.readUInt32LE(header), 0x4550);
  assert.equal(pe.readUInt16LE(header + 24 + 68), 2, `${file} must be a Windows GUI-subsystem executable`);
}

const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(root, 'not the installed directory') };
function textCommand(file, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, timeout: 20_000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code, signal) => resolve({ stdout, stderr, code, signal }));
    child.stdin.end(input);
  });
}

async function roundTrip(lines) {
  const child = spawn(launcher, [origin, '--parent-window=0'], { env });
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ error }));
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const frames = nativeFrames(child.stdout);
  const deadline = new AbortController();
  const timedOut = delay(45_000, null, { signal: deadline.signal }).then(() => {
    throw new Error(`Native launcher round-trip timed out (${stderr || 'no stderr'})`);
  });
  async function exchange() {
    const hello = (await frames.next()).value;
    assert.ok(hello, `Launcher closed before native hello (${stderr || 'no stderr'})`);
    assert.equal(hello.type, 'hello');
    assert.equal(hello.listening, true);
    assert.equal(hello.setup?.codex, lines.find((line) => line.startsWith('Codex:')).replace(/^Codex:\s+/, ''));
    assert.equal(hello.setup?.claude, lines.find((line) => line.startsWith('Claude Code:')).replace(/^Claude Code:\s+/, ''));
    // regression: the pipe's own access list, read on a real Windows host while it listens (what doctor reports)
    const pipe = pipeAccess(readAcl(endpoint(dir), shellExec), currentUserSid(shellExec));
    console.log(`PowerShell ${reportedVersion}: named pipe access ${pipe.state}: ${pipe.detail}`);
    // regression: by the time the host says hello its pipe is the user's alone and network logons are denied
    assert.equal(pipe.state, 'verified', pipe.detail + ' | read: ' + JSON.stringify(ps(dumpScript(endpoint(dir)))));
    assert.ok(pipeIsPrivate(readAcl(endpoint(dir), shellExec), currentUserSid(shellExec)));
    const expected = { fixture: 'Windows → stdio' };
    const client = new Offview({ dir, timeoutMs: 20_000 });
    const browser = async (cmd, args = {}, result = expected) => {
      const request = (await frames.next()).value;
      assert.equal(request?.type, 'req');
      assert.equal(request.req.cmd, cmd);
      assert.deepEqual(request.req.args, args);
      child.stdin.write(encodeNative({ type: 'res', id: request.id, json: JSON.stringify({ ok: true, result }) }));
    };
    const [result] = await Promise.all([client.call('status'), browser('status')]);
    assert.deepEqual(result, expected);

    const label = 'spaces %PATH% & ! ü \\"literal" then trail\\';
    const [cliRun] = await Promise.all([textCommand(cli, ['mark', label]), browser('mark', { label }, { label })]);
    assert.equal(cliRun.code, 0, cliRun.stderr);
    assert.deepEqual(JSON.parse(cliRun.stdout), { label });
    const badCli = await textCommand(cli, ['unknown-command']);
    assert.equal(badCli.code, 2, badCli.stderr);

    const call = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    const input = call(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'windows-smoke' } }) +
      call(2, 'tools/call', { name: 'offview_status', arguments: {} });
    const [mcpRun] = await Promise.all([textCommand(mcp, [], input), browser('status')]);
    assert.equal(mcpRun.code, 0, mcpRun.stderr);
    const replies = mcpRun.stdout.trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(replies.map(({ id }) => id), [1, 2]);
    assert.equal(replies[0].result.protocolVersion, '2025-06-18');
    assert.deepEqual(JSON.parse(replies[1].result.content[0].text), expected);

    child.stdin.end();
    assert.equal((await frames.next()).done, true, 'Unexpected stdout after the round-trip');
    const exit = await closed;
    assert.equal(exit.code, 0, `Launcher did not exit cleanly (${exit.error ?? exit.signal ?? stderr})`);
  }
  try {
    await Promise.race([exchange(), timedOut]);
  } finally {
    deadline.abort();
    child.stdin.end();
    const graceful = await Promise.race([closed, delay(3000, null, { ref: false })]);
    if (!graceful && child.pid) {
      execFileSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
        { timeout: 5000, stdio: 'ignore', windowsHide: true });
      await closed;
    }
  }
  console.log('Direct GUI-subsystem launchers completed native, CLI, and MCP stdio round-trips over the isolated named pipe');
}

// ---------- regression: who can open the bridge's pipe ----------
// This process is the job's account: an elevated administrator on the hosted runner. The standard-user process
// (windows-pipe-other-user.mjs) is a temporary local account that is not an administrator, at medium integrity.
function startHost(command = launcher, args = [origin, '--parent-window=0'], options = { env }) {
  const child = spawn(command, args, options);
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ error }));
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const frames = frameReader(child.stdout);
  let stopped = null;
  const stop = () => (stopped ||= (async () => {
    child.stdin.end();
    const graceful = await Promise.race([closed, delay(5000, null)]);
    if (!graceful && child.pid) {
      try {
        execFileSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
          { timeout: 5000, stdio: 'ignore', windowsHide: true });
      } catch { /* already gone */ }
      await closed;
    }
    return graceful;
  })());
  return { child, frames, stop, stderr: () => stderr };
}

const connectOnce = (name) => new Promise((resolve, reject) => {
  const socket = net.connect(name);
  socket.once('connect', () => resolve(socket));
  socket.once('error', reject);
});

async function pipePrivacy() {
  const { run, ps: psAsync } = shellRunner(shell);
  const sid = currentUserSid(shellExec);
  const here = `PowerShell ${reportedVersion}, elevated`;
  const pipeName = (kind) => '\\\\.\\pipe\\offview-smoke-' + kind + '-' + randomUUID();
  const readPipe = async (name) => parseAcl(await psAsync(dumpScript(name)));
  const greet = (socket) => socket.write(JSON.stringify({ type: 'challenge' }) + '\n');
  const system32 = (tool) => path.join(process.env.SystemRoot, 'System32', tool);
  const hostPipe = endpoint(dir);
  const cleanup = [];
  try {
    const groups = execFileSync(system32('whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
    assert.ok(groups.includes('"S-1-16-12288"') && groups.includes('"S-1-5-32-544"'), 'This part expects the hosted runner\'s elevated administrator: ' + groups);

    // 1. A pipe as Node makes it: not private, by its descriptor.
    const plain = await plainServer(pipeName('default'), greet);
    cleanup.push(plain.close);
    const plainAccess = pipeAccess(await readPipe(plain.name), sid);
    assert.equal(plainAccess.state, 'not_private', plainAccess.detail);
    assert.match(plainAccess.detail, /; not private: Everyone, Anonymous can open the pipe for reading; /);
    console.log(`${here}: Node's default pipe is ${plainAccess.state}: ${plainAccess.detail}`);

    // 2. The host's script, run by this job's shell on such a pipe: exactly the private descriptor, and the server
    //    can still make instances and the same account still connects.
    const hardened = await plainServer(pipeName('hardened'), greet);
    cleanup.push(hardened.close);
    const began = Date.now();
    const result = await hardenPipe(hardened.name, { sid, exec: run });
    const took = Date.now() - began;
    assert.ok(result.ok, result.state + ': ' + result.detail);
    const hardenedAcl = await readPipe(hardened.name);
    assert.ok(pipeIsPrivate(hardenedAcl, sid), describeAcl(hardenedAcl, sid));
    assert.deepEqual(hardenedAcl, { protected: true, owner: sid, read: true, entries: [
      { sid: 'S-1-5-2', type: 'Deny', rights: 'FullControl', inherited: false },
      { sid, type: 'Allow', rights: 'FullControl', inherited: false },
    ] });
    assert.equal((await simultaneousChallenges(hardened.name, 12)).length, 12);
    assert.ok(pipeIsPrivate(await readPipe(hardened.name), sid), 'instances made after the change share the descriptor');
    console.log(`${here}: the pipe script took ${took} ms and left exactly: ${result.detail}; 12 simultaneous clients of the same account connected afterwards`);

    // 3. The same list without the NETWORK deny: only you by its grants, and still not private.
    const userOnly = await plainServer(pipeName('user-only'), greet);
    cleanup.push(userOnly.close);
    const script = pipeHardenScript(userOnly.name, sid);
    const denyNetwork = "$sec.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule((New-Object System.Security.Principal.SecurityIdentifier('S-1-5-2')), 'FullControl', 'Deny'))); ";
    const withoutDeny = script.replace(denyNetwork, '');
    assert.notEqual(withoutDeny, script);
    const userOnlyAccess = pipeAccess(parseAcl(await psAsync(withoutDeny)), sid);
    assert.equal(userOnlyAccess.state, 'not_private', userOnlyAccess.detail);
    assert.match(userOnlyAccess.detail, /^owner: you; protected; you Allow FullControl; not private: opens over the network \(remote clients\) are not denied$/);

    // 4. The installed host, through its launcher: private before it says hello, by descriptor and by doctor.
    const host = startHost();
    cleanup.push(host.stop);
    const hello = await host.frames.take(60_000);
    assert.equal(hello?.type, 'hello', `no hello from the host (${host.stderr() || 'no stderr'})`);
    assert.equal(hello.listening, true);
    const hostAcl = readAcl(hostPipe, shellExec);
    assert.ok(pipeIsPrivate(hostAcl, sid), describeAcl(hostAcl, sid));
    const answer = async (result) => {
      const request = await host.frames.take(60_000);
      assert.equal(request?.type, 'req');
      host.child.stdin.write(encodeNative({ type: 'res', id: request.id, json: JSON.stringify({ ok: true, result }) }));
    };
    const [report] = await Promise.all([doctor({ dir, exec: shellExec, timeoutMs: 60_000 }), answer({ version: 'smoke', recording: false })]);
    const check = (name) => report.checks.find((c) => c.name === name);
    assert.ok(check('connected').ok, JSON.stringify(check('connected')));
    assert.deepEqual([check('access: pipe').ok, check('access: pipe').state], [true, 'verified'], JSON.stringify(check('access: pipe')));
    const greetings = await simultaneousChallenges(hostPipe, 12);
    assert.ok(greetings.length === 12 && greetings.every((g) => g.type === 'challenge' && typeof g.nonce === 'string'));
    assert.ok(pipeIsPrivate(readAcl(hostPipe, shellExec), sid), 'still private after the host made more instances');
    console.log(`${here}: the host's pipe when it says hello: doctor ${check('access: pipe').state}: ${check('access: pipe').detail}; 12 simultaneous clients were each sent a challenge`);

    // 5. Another account to test with: a temporary standard local user.
    const user = 'ovx' + randomBytes(4).toString('hex');
    const password = 'Bb7!' + randomBytes(5).toString('hex');
    const machine = os.hostname();
    execFileSync(system32('net.exe'), ['user', user, password, '/add'], { stdio: 'pipe', windowsHide: true });
    cleanup.push(() => execFileSync(system32('net.exe'), ['user', user, '/delete'], { stdio: 'pipe', windowsHide: true }));
    const userSid = (await psAsync('(New-Object System.Security.Principal.NTAccount(' + q(machine + '\\' + user) + ')).Translate([System.Security.Principal.SecurityIdentifier]).Value')).trim();
    assert.match(userSid, /^S-1-5-21-[\d-]+$/);

    // 5a. Opens through the SMB redirector to this machine with this session's own credentials. Windows gives the
    //     server this account's own local token for these, not a network logon: it is the same account on the same
    //     machine, and what it can open it could open as \\.\pipe. Recorded, not a remote client.
    const loopback = {};
    for (const server of ['127.0.0.1', 'localhost']) {
      for (const [kind, name] of [['default', plain.name], ['user-only', userOnly.name], ['hardened', hardened.name], ['host', hostPipe]]) {
        loopback[kind] = await openPipe(psAsync, name, { server });
        console.log(`${here}: this account through \\\\${server}\\pipe (${kind}), for reading: ${loopback[kind].raw}`);
      }
    }

    // 5b. A network logon: the standard user's name and password for an SMB session to this machine, the way a
    //     client on another machine arrives. Two pipes that allow that user reading, one of them with the NETWORK deny.
    const allowMe = "$sec.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule($id, 'FullControl', 'Allow'))); ";
    const allowUser = "$sec.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule((New-Object System.Security.Principal.SecurityIdentifier('" + userSid + "')), 'Read', 'Allow'))); ";
    const sharedPipes = {};
    for (const kind of ['allowed', 'allowed, NETWORK denied']) {
      const server = await plainServer(pipeName('shared'), greet);
      cleanup.push(server.close);
      let change = pipeHardenScript(server.name, sid).replace(allowMe, allowMe + allowUser);
      if (kind === 'allowed') change = change.replace(denyNetwork, '');
      const acl = parseAcl(await psAsync(change));
      assert.deepEqual(acl.entries.map((e) => [e.sid, e.type, e.rights]), [...(kind === 'allowed' ? [] : [['S-1-5-2', 'Deny', 'FullControl']]),
        [sid, 'Allow', 'FullControl'], [userSid, 'Allow', 'Read, Synchronize']]);
      assert.equal(pipeAccess(acl, sid).state, 'not_private');
      sharedPipes[kind] = server.name;
    }
    const session = '\\\\' + machine + '\\IPC$';
    execFileSync(system32('net.exe'), ['use', session, password, '/user:' + machine + '\\' + user], { stdio: 'pipe', windowsHide: true });
    cleanup.push(() => execFileSync(system32('net.exe'), ['use', session, '/delete', '/y'], { stdio: 'pipe', windowsHide: true }));
    const logon = {};
    for (const kind of Object.keys(sharedPipes)) {
      logon[kind] = await openPipe(psAsync, sharedPipes[kind], { server: machine });
      console.log(`${here}: the standard user's network logon through \\\\${machine}\\pipe (${kind}), for reading: ${logon[kind].raw}`);
    }
    assert.equal(logon.allowed.opened, true, 'the control: a network logon of an allowed account opens the pipe: ' + logon.allowed.raw);
    assert.ok(denied(logon['allowed, NETWORK denied']), logon['allowed, NETWORK denied'].raw);
    for (const [kind, name] of [['default', plain.name], ['hardened', hardened.name], ['host', hostPipe]]) {
      logon[kind] = await openPipe(psAsync, name, { server: machine });
      console.log(`${here}: the standard user's network logon through \\\\${machine}\\pipe (${kind}), for reading: ${logon[kind].raw}`);
    }
    assert.equal(logon.default.opened, true, 'Node\'s default pipe opens for another account\'s network logon: ' + logon.default.raw);
    for (const kind of ['hardened', 'host']) assert.ok(denied(logon[kind]), kind + ': ' + logon[kind].raw);

    // 6. That account as a process: not an administrator, not elevated.
    const base = path.join(process.env.SystemDrive + '\\', 'ovx-smoke-' + randomBytes(4).toString('hex'));
    fs.mkdirSync(base);
    cleanup.push(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
    const repo = fileURLToPath(new URL('../../', import.meta.url));
    for (const [target, grant] of [[base, '(OI)(CI)F'], [repo.replace(/[\\/]$/, ''), '(OI)(CI)RX'], [path.dirname(process.execPath), '(OI)(CI)RX']]) {
      execFileSync(system32('icacls.exe'), [target, '/grant', `${user}:${grant}`, '/Q'], { stdio: 'pipe', windowsHide: true });
    }
    const shared = (name) => path.join(base, name);
    writeJson(shared('config.json'), { shell, origin, squat: hostPipe,
      opens: { default: plain.name, 'user-only': userOnly.name, hardened: hardened.name, host: hostPipe } });
    const otherScript = fileURLToPath(new URL('./windows-pipe-other-user.mjs', import.meta.url));
    const otherOutput = () => ['stdout.txt', 'stderr.txt', 'error.json'].map((name) => {
      try { return name + ': ' + fs.readFileSync(shared(name), 'utf8').slice(-3000); } catch { return name + ': (none)'; }
    }).join(' | ');
    const started = await new Promise((resolve) => {
      const starter = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        "$ErrorActionPreference = 'Stop'; $pw = ConvertTo-SecureString " + q(password) + ' -AsPlainText -Force; ' +
        '$cred = New-Object System.Management.Automation.PSCredential(' + q(machine + '\\' + user) + ', $pw); ' +
        '$proc = Start-Process -FilePath ' + q(process.execPath) + ' -ArgumentList ' + [otherScript, shared('config.json')].map((a) => q('"' + a + '"')).join(', ') +
        ' -Credential $cred -WorkingDirectory ' + q(base) + ' -LoadUserProfile -PassThru -RedirectStandardOutput ' + q(shared('stdout.txt')) +
        ' -RedirectStandardError ' + q(shared('stderr.txt')) + "; 'STARTED|' + $proc.Id"], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let text = '';
      for (const stream of [starter.stdout, starter.stderr]) stream.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
      starter.once('error', (error) => resolve(String(error)));
      starter.once('exit', () => setTimeout(() => resolve(text.trim()), 500));
    });
    assert.match(started, /^STARTED\|\d+$/, 'Could not start a process as the standard user: ' + started);
    const ready = await waitForFile(shared('ready.json'), 240_000, { orFile: shared('error.json') });
    assert.ok(ready?.file === shared('ready.json'), 'The standard-user process did not finish its checks: ' + otherOutput());
    const other = ready.data;
    const there = `PowerShell ${other.identity.shell}, standard user, unelevated`;
    assert.notEqual(other.identity.sid, sid);
    assert.deepEqual([other.identity.administrator, other.identity.highIntegrity, other.identity.mediumIntegrity], [false, false, true], JSON.stringify(other.identity));
    // 6a. what that account can open of this account's pipes (local opens for reading)
    for (const [kind, open] of Object.entries(other.opens)) console.log(`${there}: open the administrator's ${kind} pipe for reading: ${open.raw}`);
    assert.equal(other.opens.default.opened, true, 'the control: Node\'s default pipe opens for another account');
    for (const kind of ['user-only', 'hardened', 'host']) assert.ok(denied(other.opens[kind]), kind + ': ' + other.opens[kind].raw);
    // 6b. the host started by that account, unelevated: the same descriptor, for that account
    assert.equal(other.host.hello.listening, true);
    assert.deepEqual(other.host.acl, { protected: true, owner: other.identity.sid, read: true, entries: [
      { sid: 'S-1-5-2', type: 'Deny', rights: 'FullControl', inherited: false },
      { sid: other.identity.sid, type: 'Allow', rights: 'FullControl', inherited: false },
    ] });
    assert.deepEqual([other.host.private, other.host.privateAfterClients, other.host.access.state, other.host.challenges], [true, true, 'verified', 12]);
    assert.deepEqual(other.host.status, { fixture: 'unelevated' });
    console.log(`${there}: its own host's pipe when it says hello: ${other.host.access.state}: ${other.host.access.detail}; 12 simultaneous clients, and a status round-trip`);
    // 6c. and this account, an elevated administrator, cannot open that one
    const cross = await openPipe(psAsync, other.host.name);
    assert.ok(denied(cross), cross.raw);
    const crossRemote = await openPipe(psAsync, other.host.name, { server: '127.0.0.1' });
    assert.ok(denied(crossRemote), crossRemote.raw);
    // 6d. and neither can that account's own network logon: its SID is the one allowed, the NETWORK deny refuses it
    const ownLogon = await openPipe(psAsync, other.host.name, { server: machine });
    assert.ok(denied(ownLogon), ownLogon.raw);
    console.log(`${here}: the standard user's network logon through \\\\${machine}\\pipe to its own host's pipe, for reading: ${ownLogon.raw}`);
    assert.throws(() => fs.closeSync(fs.openSync(other.host.name, 'r')), { code: 'EPERM' });
    console.log(`${here}: open the standard user's host pipe: locally ${cross.raw}; through \\\\127.0.0.1 ${crossRemote.raw}`);

    // 7. The pipe name already taken by another account, which then limits it to itself: the host does not serve.
    await host.stop();
    writeJson(shared('squat.go'), {});
    const squat = await waitForFile(shared('squat.json'), 120_000, { orFile: shared('error.json') });
    assert.ok(squat?.file === shared('squat.json'), 'The standard-user process did not take the pipe name: ' + otherOutput());
    assert.equal(squat.data.hardened.ok, true, JSON.stringify(squat.data));
    const blocked = startHost();
    cleanup.push(blocked.stop);
    const refused = await blocked.frames.take(60_000);
    assert.deepEqual([refused?.type, refused?.listening], ['status', false], JSON.stringify(refused) + blocked.stderr());
    assert.match(refused.reason, /^Another program or Windows account holds the Offview pipe name/);
    const next = await blocked.frames.take(7000);
    assert.ok(next === null || (next.type === 'status' && next.listening === false), JSON.stringify(next));
    await assert.rejects(new Offview({ dir, timeoutMs: 20_000 }).call('status'), (error) => error.code === 'unavailable' && error.sent !== true);
    await blocked.stop();
    writeJson(shared('release.json'), {});
    const done = await waitForFile(shared('done.json'), 60_000, { orFile: shared('error.json') });
    assert.ok(done?.file === shared('done.json'), 'The standard-user process did not finish: ' + otherOutput());
    assert.equal(done.data.connectionsAtRelease, done.data.connections, 'nothing connected to the other account\'s pipe');
    console.log(`${here}: with the pipe name held by the standard user (${squat.data.hardened.state}), the host reported listening:false and a client sent nothing`);

    // 8. The name taken by a program of the same account that does not hold the token: the host does not serve, and
    //    the client refuses to send its request (mutual HMAC).
    const received = [];
    const squatter = await plainServer(hostPipe, (socket) => {
      socket.write(JSON.stringify({ type: 'challenge', v: 1, nonce: '0'.repeat(32), version: 'squatter' }) + '\n');
      socket.setEncoding('utf8').on('data', (text) => {
        received.push(text);
        if (text.includes('"auth"')) socket.write(JSON.stringify({ type: 'ready', mac: '0'.repeat(64) }) + '\n');
      });
    });
    cleanup.push(squatter.close);
    const busy = startHost();
    cleanup.push(busy.stop);
    const status = await busy.frames.take(60_000);
    assert.deepEqual([status?.type, status?.listening], ['status', false], JSON.stringify(status) + busy.stderr());
    const later = await busy.frames.take(7000);
    assert.ok(later === null || (later.type === 'status' && later.listening === false), JSON.stringify(later));
    await assert.rejects(new Offview({ dir, timeoutMs: 20_000 }).call('status'),
      (error) => error.code === 'forbidden' && /could not prove it holds the token; nothing was sent/.test(error.message));
    assert.ok(received.join('').includes('"auth"') && !received.join('').includes('"req"'), received.join(''));
    await busy.stop();
    await squatter.close();
    console.log(`${here}: with the pipe name held by another program of this account, the host reported listening:false and the client refused the squatter`);

    // 9. Fail closed: when the access list cannot be set, nobody is served before or after, and the pipe is closed.
    const failing = startHost(process.execPath, ['--import', new URL('./windows-pipe-harden-fails.mjs', import.meta.url).href,
      fileURLToPath(new URL('../../agent/host.mjs', import.meta.url)), origin], { env: { ...process.env, OFFVIEW_AGENT_DIR: dir } });
    cleanup.push(failing.stop);
    let early = null;
    for (let i = 0; i < 150 && !early; i++) {
      try { early = await connectOnce(hostPipe); } catch (error) { assert.equal(error.code, 'ENOENT', String(error)); await delay(100); }
    }
    assert.ok(early, 'the pipe never appeared: ' + failing.stderr());
    let bytes = 0;
    early.on('data', (chunk) => { bytes += chunk.length; });
    const earlyClosed = new Promise((resolve) => { early.on('error', () => {}); early.once('close', resolve); });
    const failure = await failing.frames.take(60_000);
    assert.deepEqual([failure?.type, failure?.listening], ['status', false], JSON.stringify(failure) + failing.stderr());
    assert.match(failure.reason, /^The bridge is not listening: its pipe could not be limited to your Windows account \(forced by the fixture\)/);
    assert.equal(await Promise.race([earlyClosed.then(() => 'closed'), delay(10_000, 'open')]), 'closed');
    assert.equal(bytes, 0, 'a client that connected before the access list was settled was sent nothing');
    await delay(500);
    await assert.rejects(connectOnce(hostPipe), { code: 'ENOENT' });
    assert.equal(await failing.frames.take(3000), null, 'no hello after the refusal');
    await failing.stop();
    console.log(`${here}: with the access-list step forced to fail, the host sent an early client nothing, reported listening:false and closed the pipe`);
  } finally {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { console.log('cleanup: ' + String(error?.message || error).slice(0, 200)); }
    }
  }
}

try {
  const plan = runInstaller('--dry-run', '--browsers', 'aside,edge');
  assert.deepEqual(plan.targets.map(({ key }) => key).sort(), Object.values(keys).sort());
  assert.equal(fs.existsSync(dir), false);
  assertAbsent(registryRoot);

  runInstaller('--browsers', 'aside,edge');
  const existingToken = fs.readFileSync(token);
  const previousInfo = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
  delete previousInfo.launcherFingerprint;
  previousInfo.launcher = legacy;
  fs.writeFileSync(infoPath, JSON.stringify(previousInfo));
  fs.writeFileSync(legacy, '@echo off\r\n');
  const previousManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  fs.writeFileSync(manifestPath, JSON.stringify({ ...previousManifest, path: legacy }));
  [launcher, mcp, cli].forEach((file) => fs.unlinkSync(file));
  runInstaller('--browsers', 'aside,edge');
  assert.ok(fs.readFileSync(token).equals(existingToken), 'Migration must preserve the existing private token');
  assert.equal(fs.existsSync(legacy), false);
  const beforeReinstall = [launcher, mcp, cli].map((file) => fs.statSync(file).mtimeMs);
  const { lines } = runInstaller('--browsers', 'aside,edge');
  assert.deepEqual([launcher, mcp, cli].map((file) => fs.statSync(file).mtimeMs), beforeReinstall);
  Object.values(keys).forEach(assertRegistered);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.name, HOST_NAME);
  assert.equal(manifest.type, 'stdio');
  assert.equal(manifest.path, launcher);
  assert.deepEqual(manifest.allowed_origins, [origin]);
  [launcher, mcp, cli].forEach(assertGuiExecutable);
  assert.ok(fs.existsSync(token));
  auditAcls();
  await pipePrivacy();

  runInstaller('--uninstall', '--dry-run', '--browsers', 'aside');
  Object.values(keys).forEach(assertRegistered);
  runInstaller('--uninstall', '--browsers', 'aside');
  assertAbsent(keys.chrome);
  assertAbsent(keys.chromium);
  assertRegistered(keys.edge);
  assert.deepEqual(JSON.parse(fs.readFileSync(infoPath, 'utf8')).targets.map(({ key }) => key), [keys.edge]);
  await roundTrip(lines);

  runInstaller('--uninstall', '--browsers', 'edge');
  runInstaller('--uninstall');
  Object.values(keys).forEach(assertAbsent);
  for (const target of [...Object.values(launchers), manifestPath, infoPath]) assert.equal(fs.existsSync(target), false, `Uninstall left ${target}`);
  assert.ok(fs.existsSync(token), 'Uninstall must keep the token');
  console.log('Isolated registry install, partial removal, and repeat uninstall verified');
} finally {
  try {
    try {
      registry(['delete', registryRoot, '/f']);
    } catch (err) {
      if (err.status !== 1) throw err;
    }
    assertAbsent(registryRoot);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
