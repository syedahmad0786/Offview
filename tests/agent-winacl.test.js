// The agent folder, token and exported files get a complete, protected, verified
// owner-only access list; a token anyone else can read is replaced; doctor reports the folder's, token's and pipe's
// effective access and treats an unreadable list as unverified. Runs anywhere: whoami and PowerShell are faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { currentUser, ownerOnlyScript, dumpScript, parseAcl, ownerOnly, othersWithAccess, pipeAccess, pipeHardenScript, pipeIsPrivate, hardenPipe, registry, regPath, restrictToUser, checkOwnerOnly, checkOwnerOnlyAll } from '../agent/winacl.mjs';
import { createPrivate } from '../agent/files.mjs';
import { ensureDir, ensureToken, readToken, tokenFile } from '../agent/paths.mjs';
import { privateDir, privateDirs } from '../agent/tasks.mjs';
import { doctor } from '../agent/doctor.mjs';

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
const WHOAMI = `"desktop-1\\alex","${SID}"\r\n`;
const OWNER_ONLY = `OWNER|${SID}\r\nCOUNT|1\r\nPROTECTED|True\r\nACE|${SID}|Allow|FullControl|False\r\n`;
const INHERITED = `OWNER|${SID}\r\nCOUNT|3\r\nPROTECTED|False\r\nACE|S-1-5-18|Allow|FullControl|True\r\nACE|S-1-5-32-544|Allow|FullControl|True\r\nACE|${SID}|Allow|FullControl|True\r\n`;
const EXPLICIT_OTHER = `OWNER|${SID}\r\nCOUNT|2\r\nPROTECTED|True\r\nACE|${SID}|Allow|FullControl|False\r\nACE|${OTHER}|Allow|ReadAndExecute, Synchronize|False\r\n`;
// what the host sets on its pipe: protected, yours, NETWORK denied everything, you allowed everything
const PIPE_PRIVATE = `OWNER|${SID}\r\nCOUNT|2\r\nPROTECTED|True\r\nACE|S-1-5-2|Deny|FullControl|False\r\nACE|${SID}|Allow|FullControl|False\r\n`;
// what Node's pipe has by default, as read on the hosted (elevated) Windows runner
const PIPE_ELEVATED_DEFAULT = `OWNER|S-1-5-32-544\r\nCOUNT|4\r\nPROTECTED|False\r\nACE|S-1-1-0|Allow|Read, Synchronize|False\r\nACE|S-1-5-7|Allow|Read, Synchronize|False\r\nACE|S-1-5-18|Allow|2032127|False\r\nACE|S-1-5-32-544|Allow|2032127|False\r\n`;
const PIPE_DEFAULT = `OWNER|${SID}\r\nCOUNT|5\r\nPROTECTED|False\r\nACE|S-1-5-18|Allow|FullControl|False\r\nACE|S-1-5-32-544|Allow|FullControl|False\r\nACE|${SID}|Allow|FullControl|False\r\nACE|S-1-1-0|Allow|ReadData, Synchronize|False\r\nACE|S-1-5-7|Allow|ReadData, Synchronize|False\r\n`;

function fakeExec(handler) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (/[\\/]System32[\\/]whoami\.exe$/i.test(cmd)) return WHOAMI;
    if (/[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i.test(cmd)) return handler(args[args.length - 1]);
    throw new Error('unexpected ' + cmd);
  };
  return { exec, calls };
}

test('winacl: the script replaces the whole access list (protected, one entry for the SID) and verifies it', () => {
  assert.deepEqual(currentUser(fakeExec(() => '').exec), { name: 'desktop-1\\alex', sid: SID });
  const file = ownerOnlyScript("C:\\x\\it's.json", SID);
  assert.match(file, /New-Object System\.Security\.AccessControl\.FileSecurity/);
  assert.match(file, /SetAccessRuleProtection\(\$true, \$false\)/, 'inheritance off, inherited entries not copied');
  assert.match(file, /FileSystemAccessRule\(\$id, 'FullControl', 'None', 'None', 'Allow'\)/);
  assert.match(file, /\$p='C:\\x\\it''s\.json'/);
  assert.match(ownerOnlyScript('C:\\d', SID, { folder: true }), /DirectorySecurity[\s\S]*'ContainerInherit,ObjectInherit'/);
  assert.match(dumpScript('\\\\.\\pipe\\x'), /Translate\(\[System\.Security\.Principal\.SecurityIdentifier\]\)/);
  assert.equal(ownerOnly(parseAcl(OWNER_ONLY), SID), true);
  assert.equal(ownerOnly(parseAcl(INHERITED), SID), false, 'inherited SYSTEM/Administrators entries are not owner-only');
  assert.equal(ownerOnly(parseAcl(EXPLICIT_OTHER), SID), false, 'an explicit grant to another account is not owner-only');
  assert.equal(ownerOnly(parseAcl(''), SID), false, 'an unreadable list is not owner-only');
  assert.equal(ownerOnly(parseAcl('PROTECTED|True\r\n'), SID), false, 'an empty list is not "only you"');
  const { exec } = fakeExec((script) => (/::SetAccessControl/.test(script) ? OWNER_ONLY : ''));
  assert.equal(restrictToUser('C:\\x\\a.json', { exec }).protected, true);
  const bad = fakeExec(() => EXPLICIT_OTHER).exec;
  assert.throws(() => restrictToUser('C:\\x\\a.json', { exec: bad }), /could not be verified as owner-only/);
  assert.deepEqual(checkOwnerOnly('C:\\x', fakeExec(() => 'garbage').exec).detail, 'unverified: the access list could not be read');
  const o = othersWithAccess(parseAcl(PIPE_DEFAULT), SID);
  assert.deepEqual([o.write.length, o.read.map((e) => e.sid)], [0, ['S-1-1-0', 'S-1-5-7']]);
  assert.equal(othersWithAccess(parseAcl(`PROTECTED|False\r\nACE|S-1-1-0|Allow|ReadData, WriteData|False`), SID).write.length, 1);
});

test('ACL writes persist a fresh DACL only, never a full Get-Acl descriptor or its audit section', () => {
  for (const folder of [true, false]) {
    const type = folder ? 'Directory' : 'File';
    const script = ownerOnlyScript("C:\\test's path", SID, { folder });
    assert.ok(script.endsWith(dumpScript("C:\\test's path")), 'read back the actual owner and grants after writing');
    const write = script.slice(0, -dumpScript("C:\\test's path").length);
    assert.ok(write.includes(`$acl = New-Object System.Security.AccessControl.${type}Security;`));
    assert.ok(write.includes(`[System.IO.${type}]::SetAccessControl($p, $acl)`));
    assert.ok(write.includes(`[System.IO.FileSystemAclExtensions]::SetAccessControl([System.IO.${type}Info]::new($p), $acl)`));
    // the one thing read before writing is the owner section; the one other change is the owner, set to the user
    const reads = write.match(/GetAccessControl\((?:[^()]|\([^()]*\))*\)/g) || [];
    assert.equal(reads.length, 2, 'one owner read for each PowerShell edition');
    assert.ok(reads.every((r) => r.endsWith(', $sec)')) && write.includes('$sec = [System.Security.AccessControl.AccessControlSections]::Owner;'), reads.join(' | '));
    assert.deepEqual(write.match(/SetOwner\([^)]*\)/g), ['SetOwner($id)']);
    assert.doesNotMatch(write, /\b(?:Get-Acl|Set-Acl|SetGroup|\w*Audit\w*|SetSecurityDescriptor\w*)\b/i);
  }
});

// The hosted runner is an elevated administrator, and a folder made there is
// owned by BUILTIN\Administrators, so the installer refused its own new folder. The write now makes the user the
// owner when someone else is; the check after it is as strict as before.
test('an object owned by Administrators gets the user as owner; the user stays the only owner that verifies', () => {
  for (const folder of [true, false]) {
    const script = ownerOnlyScript('C:\\elevated\\bridge', SID, { folder });
    assert.match(script, /if \(\$cur\.GetOwner\(\[System\.Security\.Principal\.SecurityIdentifier\]\)\.Value -ne \$id\.Value\) \{ \$acl\.SetOwner\(\$id\) \}; /);
    assert.ok(script.indexOf('$acl.SetOwner($id)') < script.indexOf('::SetAccessControl('), 'owner and access list are written in one call');
  }
  const ADMIN_OWNED = OWNER_ONLY.replace(`OWNER|${SID}`, 'OWNER|S-1-5-32-544');
  const SYSTEM_OWNED = OWNER_ONLY.replace(`OWNER|${SID}`, 'OWNER|S-1-5-18');
  assert.equal(parseAcl(ADMIN_OWNED).read, true);
  // what the write leaves behind must have the user as owner: an object still owned by Administrators (or SYSTEM)
  // after it is refused, even with the one full-control entry for the user
  for (const left of [ADMIN_OWNED, SYSTEM_OWNED]) {
    assert.equal(ownerOnly(parseAcl(left), SID), false);
    assert.throws(() => restrictToUser('C:\\elevated\\bridge', { folder: true, exec: fakeExec(() => left).exec }), /could not be verified as owner-only: owner: (Administrators|SYSTEM);/);
    assert.equal(checkOwnerOnly('C:\\elevated\\bridge', fakeExec(() => left).exec).ok, false);
  }
  assert.equal(restrictToUser('C:\\elevated\\bridge', { folder: true, exec: fakeExec(() => OWNER_ONLY).exec }).owner, SID);
});

test('createPrivate: the access list is set before data, the same handle is written, and failure removes the file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const fd = createPrivate(path.join(dir, 'a.json'), { win: true, restrict: (f) => seen.push([f, fs.statSync(f).size]) });
  fs.writeFileSync(fd, 'x'); fs.closeSync(fd);
  assert.deepEqual(seen, [[path.join(dir, 'a.json'), 0]], 'secured while still empty');
  assert.throws(() => createPrivate(path.join(dir, 'b.json'), { win: true, restrict: () => { throw new Error('not verified'); } }), /not verified/);
  assert.equal(fs.existsSync(path.join(dir, 'b.json')), false);
  assert.throws(() => createPrivate(path.join(dir, 'c.json'), { win: true, restrict: (f) => { fs.rmSync(f); fs.writeFileSync(f, ''); } }), /changed while it was being secured/);
});

test('ensureToken on Windows: secures the folder, replaces a token others can read, secures a new token before writing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-tok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = new Map(); // path -> owner-only?
  const log = [];
  const acl = {
    restrict: (p, o) => { log.push(['restrict', path.basename(p), fs.existsSync(p) && fs.statSync(p).isFile() ? fs.statSync(p).size : 'dir']); state.set(p, true); },
    check: (p) => ({ ok: state.get(p) === true, owned: true }),
  };
  const first = ensureToken(dir, { win: true, acl });
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.deepEqual(log, [['restrict', path.basename(dir), 'dir'], ['restrict', 'token.tmp', 0]], 'the token file is secured while empty');
  state.set(tokenFile(dir), true);
  assert.equal(ensureToken(dir, { win: true, acl }), first, 'an owner-only token is reused');
  state.set(tokenFile(dir), false);
  const second = ensureToken(dir, { win: true, acl });
  assert.notEqual(second, first, 'a token anyone else could read is replaced');
});

test('doctor on Windows: folder, token and pipe access; another account or an unreadable list fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-doc-'));
  try {
    fs.writeFileSync(path.join(dir, 'token'), 'x');
    let r = await doctor({ dir, win: true, timeoutMs: 300, exec: fakeExec(() => OWNER_ONLY).exec });
    for (const n of ['access: agent folder', 'access: token']) assert.equal(r.checks.find((c) => c.name === n).ok, true, n);
    assert.match(r.checks.find((c) => c.name === 'access: token').detail, /^owner: you; protected; you Allow FullControl$/);
    const pipe = r.checks.find((c) => c.name === 'access: pipe');
    assert.equal(pipe.state, 'unknown');
    assert.equal(pipe.ok, false);
    assert.match(pipe.detail, /^not checked:/);
    r = await doctor({ dir, win: true, timeoutMs: 300, exec: fakeExec((s) => (/token/.test(s) ? EXPLICIT_OTHER : OWNER_ONLY)).exec });
    const tok = r.checks.find((c) => c.name === 'access: token');
    assert.equal(tok.ok, false);
    assert.match(tok.detail, new RegExp(OTHER));
    assert.match(tok.fix, /offview install/);
    r = await doctor({ dir, win: true, timeoutMs: 300, exec: fakeExec(() => '').exec });
    assert.match(r.checks.find((c) => c.name === 'access: agent folder').detail, /^unverified/);
    assert.equal(r.checks.find((c) => c.name === 'access: agent folder').ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Windows result for 03f0487: in Git Bash, PATH finds Git's coreutils whoami first and it fails. whoami and
// PowerShell are run by absolute path under %SystemRoot%\System32, so a failing whoami first on PATH is never used.
test('currentUser runs System32\\whoami.exe, not the first whoami on PATH', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-path-'));
  const saved = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  t.after(() => { process.env.PATH = saved.PATH; if (saved.SystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved.SystemRoot; fs.rmSync(tmp, { recursive: true, force: true }); });
  const stub = path.join(tmp, 'stub');
  fs.mkdirSync(stub);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(stub, 'whoami.cmd'), '@echo whoami: extra operand /user 1>&2\r\n@exit /b 1\r\n');
    process.env.PATH = stub + path.delimiter + saved.PATH;
    assert.match(currentUser(execFileSync, { whoami: path.join(process.env.SystemRoot, 'System32', 'whoami.exe') }).sid, /^S-1-5-/);
    return;
  }
  fs.writeFileSync(path.join(stub, 'whoami'), '#!/bin/sh\necho "whoami: extra operand /user" >&2\nexit 1\n', { mode: 0o755 });
  const root = path.join(tmp, 'Windows');
  fs.mkdirSync(path.join(root, 'System32'), { recursive: true });
  fs.writeFileSync(path.join(root, 'System32', 'whoami.exe'), '#!/bin/sh\nprintf \'%s\\n\' \'"desktop-1\\alex","' + SID + '"\'\n', { mode: 0o755 });
  process.env.PATH = stub + path.delimiter + saved.PATH;
  process.env.SystemRoot = root;
  assert.throws(() => execFileSync('whoami', ['/user'], { stdio: 'pipe' }), 'the stub on PATH fails, like Git Bash\'s whoami');
  assert.deepEqual(currentUser(), { name: 'desktop-1\\alex', sid: SID });
});

test('doctor: a missing folder or token is "not checked", not a raw tool error', async (t) => {
  const dir = path.join(os.tmpdir(), 'ovacl-missing-' + process.pid);
  const r = await doctor({ dir, win: true, timeoutMs: 300, exec: fakeExec(() => { throw new Error('should not run'); }).exec });
  for (const n of ['access: agent folder', 'access: token']) {
    const c = r.checks.find((x) => x.name === n);
    assert.equal(c.ok, false);
    assert.match(c.detail, /^not checked: .* does not exist yet$/);
    assert.match(c.fix, /offview install/);
  }
});

test('pipe access reports verified descriptors, failed grants or ownership, and unknown evidence separately', () => {
  const assess = (s) => pipeAccess(parseAcl(s), SID);
  assert.equal(assess(PIPE_PRIVATE).state, 'verified');
  assert.match(assess(PIPE_PRIVATE).detail, /^owner: you; protected; NETWORK Deny FullControl; you Allow FullControl; descriptor checked: only you are allowed and network logons are denied$/);
  assert.equal(assess(PIPE_DEFAULT.replace('OWNER|' + SID, 'OWNER|' + OTHER)).state, 'failed');
  for (const right of ['WriteData', 'CreateFiles', 'Delete', 'ChangePermissions']) {
    assert.equal(assess(PIPE_DEFAULT.replace('ReadData', right)).state, 'failed');
  }
  for (const broken of ['', 'PROTECTED|', 'PROTECTED|False', PIPE_DEFAULT.replace('OWNER', 'BAD'),
    PIPE_DEFAULT.replace('COUNT|5', 'COUNT|6'), PIPE_DEFAULT.replace('COUNT|5', 'COUNT|0'),
    PIPE_DEFAULT.replace('PROTECTED|False', 'PROTECTED|?'), PIPE_DEFAULT.replace('Allow', 'Other'),
    PIPE_DEFAULT.replace('ReadData', '-1'), PIPE_DEFAULT.replace('ReadData', 'Unclassified')]) {
    assert.equal(assess(broken).state, 'unknown', broken);
  }
  assert.match(dumpScript('pipe'), /Get-Acl .*?-ErrorAction Stop/);
});

// Doctor said "verified" for a pipe Everyone and Anonymous could open for reading and
// that did not refuse remote opens. Verified now means the one private shape; any other grant is named.
test('a pipe another principal can read, or that does not deny network logons, is not private', () => {
  const assess = (s) => pipeAccess(parseAcl(s), SID);
  const everyone = assess(PIPE_DEFAULT);
  assert.equal(everyone.state, 'not_private');
  assert.match(everyone.detail, /; not private: Everyone, Anonymous can open the pipe for reading; SYSTEM, Administrators can open the pipe with more than read access; the access list is not protected; opens over the network \(remote clients\) are not denied$/);
  const elevated = assess(PIPE_ELEVATED_DEFAULT);
  assert.equal(elevated.state, 'not_private');
  assert.match(elevated.detail, /Everyone, Anonymous can open the pipe for reading; SYSTEM, Administrators can open the pipe with more than read access; Administrators owns the pipe and can change its access list; /);
  // only you, but a remote logon as you is not refused
  const userOnly = assess(OWNER_ONLY);
  assert.equal(userOnly.state, 'not_private');
  assert.match(userOnly.detail, /; not private: opens over the network \(remote clients\) are not denied$/);
  // the same two entries in the other order: Windows evaluates the allow first
  const lines = PIPE_PRIVATE.split('\r\n');
  const aces = lines.filter((l) => l.startsWith('ACE|'));
  assert.equal(aces.length, 2);
  const reversed = lines.map((l) => (l === aces[0] ? aces[1] : l === aces[1] ? aces[0] : l)).join('\r\n');
  assert.equal(pipeIsPrivate(parseAcl(reversed), SID), false);
  const r = assess(reversed);
  assert.equal(r.state, 'not_private');
  assert.match(r.detail, /the network deny comes after your own entry, so a network logon as you is not refused$/);
  // a deny that leaves some access to network logons is not the guarantee
  assert.equal(assess(PIPE_PRIVATE.replace('Deny|FullControl', 'Deny|ReadData')).state, 'not_private');
  assert.equal(assess(PIPE_PRIVATE.replace('S-1-5-2|Deny', 'S-1-5-7|Deny')).state, 'not_private');
  // one more reader, whoever it is
  for (const reader of ['S-1-1-0', 'S-1-5-7', 'S-1-5-11', 'S-1-5-32-545', OTHER, 'S-1-5-18', 'S-1-5-32-544']) {
    const r = assess(PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + `ACE|${reader}|Allow|Read, Synchronize|False\r\n`);
    assert.equal(r.state, 'not_private', reader);
    assert.match(r.detail, /; not private: (?:Everyone|Anonymous|Authenticated Users|Users|SYSTEM|Administrators|S-1-5-21-[\d-]+) can open the pipe for reading$/);
  }
  // LocalSystem and Administrators are not accepted as extra principals or as owner; an unprotected list is not it
  assert.equal(assess(PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + 'ACE|S-1-5-18|Allow|FullControl|False\r\n').state, 'not_private');
  assert.match(assess(PIPE_PRIVATE.replace('OWNER|' + SID, 'OWNER|S-1-5-32-544')).detail, /; not private: Administrators owns the pipe and can change its access list$/);
  assert.match(assess(PIPE_PRIVATE.replace('PROTECTED|True', 'PROTECTED|False')).detail, /; not private: the access list is not protected$/);
  // a write grant to anyone else, by name or as a bare mask, still fails; an unnamed mask with unknown bits is unknown
  assert.equal(assess(PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + `ACE|${OTHER}|Allow|ReadWrite|False\r\n`).state, 'failed');
  assert.equal(assess(PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + `ACE|${OTHER}|Allow|2032127|False\r\n`).state, 'failed');
  assert.equal(assess(PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + `ACE|${OTHER}|Allow|1179785|False\r\n`).state, 'not_private', 'a bare read mask (0x120089)');
  assert.equal(assess(PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + `ACE|${OTHER}|Allow|16777216|False\r\n`).state, 'unknown');
});

// Node cannot create a pipe with its own descriptor, so the host replaces it through a client handle.
test('the pipe script sets a protected list (NETWORK denied, the user allowed) through a client handle and reads it back', () => {
  const name = "\\\\.\\pipe\\blackbox-agent-0123";
  const script = pipeHardenScript(name, SID);
  assert.ok(script.endsWith(dumpScript(name)), 'the descriptor is read back through a new handle after the write');
  const write = script.slice(0, -dumpScript(name).length);
  assert.ok(write.startsWith("$ErrorActionPreference = 'Stop'; $p='\\\\.\\pipe\\blackbox-agent-0123'; $id = New-Object System.Security.Principal.SecurityIdentifier('" + SID + "'); "));
  assert.ok(write.includes('$sec = New-Object System.IO.Pipes.PipeSecurity; $sec.SetAccessRuleProtection($true, $false); '), 'a fresh protected list, nothing kept');
  assert.deepEqual(write.match(/AddAccessRule\(\(New-Object System\.IO\.Pipes\.PipeAccessRule\(.+?, '\w+', '\w+'\)\)\)/g), [
    "AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule((New-Object System.Security.Principal.SecurityIdentifier('S-1-5-2')), 'FullControl', 'Deny')))",
    "AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule($id, 'FullControl', 'Allow')))",
  ], 'exactly two entries: network logons denied everything, the user allowed everything');
  // the handle asks for the descriptor and, because .NET needs a direction, for reading; never for writing data
  assert.match(write, /\$h = New-Object System\.IO\.Pipes\.NamedPipeClientStream\('\.', \$p\.Substring\(9\), \[System\.IO\.Pipes\.PipeAccessRights\]'ReadData, ReadPermissions, ChangePermissions, TakeOwnership', /);
  assert.doesNotMatch(write, /WriteData|ReadWrite|\.Write\w*\(|\.Read\w*\(|Get-Acl|Set-Acl|\w*Audit\w*|SetGroup/);
  assert.match(write, /try \{ \$h\.Connect\(3000\); .* \} finally \{ \$h\.Dispose\(\) \}; $/);
  // the owner changes only when it is not the user (an elevated administrator's pipe), in the same write as the list
  assert.match(write, /if \(\$cur\.GetOwner\(\[System\.Security\.Principal\.SecurityIdentifier\]\)\.Value -ne \$id\.Value\) \{ \$sec\.SetOwner\(\$id\) \}; if \(\$core\) \{ \[System\.IO\.Pipes\.PipesAclExtensions\]::SetAccessControl\(\$h, \$sec\) \} else \{ \$h\.SetAccessControl\(\$sec\) \} \}/);
  assert.match(pipeHardenScript("\\\\.\\pipe\\it's", SID), /\$p='\\\\\.\\pipe\\it''s'; /);
});

test('only the exact descriptor the host writes counts as the private pipe', () => {
  const is = (s) => pipeIsPrivate(parseAcl(s), SID);
  assert.equal(is(PIPE_PRIVATE), true);
  const [deny, allow] = [`ACE|S-1-5-2|Deny|FullControl|False\r\n`, `ACE|${SID}|Allow|FullControl|False\r\n`];
  for (const [why, other] of [
    ['default', PIPE_DEFAULT], ['elevated default', PIPE_ELEVATED_DEFAULT], ['no network deny', OWNER_ONLY], ['unreadable', ''],
    ['owned by Administrators', PIPE_PRIVATE.replace('OWNER|' + SID, 'OWNER|S-1-5-32-544')],
    ['not protected', PIPE_PRIVATE.replace('PROTECTED|True', 'PROTECTED|False')],
    ['partial deny', PIPE_PRIVATE.replace('Deny|FullControl', 'Deny|ReadData')],
    ['partial allow', PIPE_PRIVATE.replace('Allow|FullControl', 'Allow|ReadData, WriteData')],
    ['inherited', PIPE_PRIVATE.replace('Allow|FullControl|False', 'Allow|FullControl|True')],
    ['allow before deny', PIPE_PRIVATE.replace(deny + allow, allow + deny)],
    ['a third entry', PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + 'ACE|S-1-5-18|Allow|FullControl|False\r\n'],
    ['another account', PIPE_PRIVATE.replaceAll(SID, OTHER)],
  ]) assert.equal(is(other), false, why);
  assert.equal(pipeIsPrivate(parseAcl(PIPE_PRIVATE), ''), false);
  assert.equal(pipeIsPrivate(null, SID), false);
});

test('hardenPipe is ok only for the verified private descriptor and never throws', async () => {
  const name = '\\\\.\\pipe\\blackbox-agent-0123';
  const calls = [];
  const exec = (out) => (cmd, args, options) => { calls.push([cmd, args, options]); return typeof out === 'function' ? out() : out; };
  assert.deepEqual(await hardenPipe(name, { sid: SID, exec: exec(PIPE_PRIVATE) }), { ok: true, state: 'verified',
    detail: 'owner: you; protected; NETWORK Deny FullControl; you Allow FullControl; descriptor checked: only you are allowed and network logons are denied' });
  const [cmd, args, options] = calls[0];
  assert.match(cmd, /[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.equal(args.at(-1), pipeHardenScript(name, SID));
  assert.ok(options.timeout > 0 && options.windowsHide === true && !options.shell);
  // the host's own exec is asynchronous
  assert.equal((await hardenPipe(name, { sid: SID, exec: exec(() => Promise.resolve(PIPE_PRIVATE)) })).ok, true);
  for (const [out, state, detail] of [
    [PIPE_DEFAULT, 'not_private', /Everyone, Anonymous can open the pipe for reading/],
    [PIPE_ELEVATED_DEFAULT, 'not_private', /Administrators owns the pipe/],
    [OWNER_ONLY, 'not_private', /opens over the network \(remote clients\) are not denied/],
    [PIPE_PRIVATE.replace('OWNER|' + SID, 'OWNER|' + OTHER), 'failed', /another principal owns/],
    ['', 'unknown', /^unverified/], ['garbage', 'unknown', /^unverified/],
    // private by its grants, but not the exact list that was written: not accepted
    [PIPE_PRIVATE.replace('COUNT|2', 'COUNT|3') + 'ACE|S-1-1-0|Deny|ReadData|False\r\n', 'unknown', /not the descriptor Offview sets/],
  ]) {
    const r = await hardenPipe(name, { sid: SID, exec: exec(out) });
    assert.deepEqual([r.ok, r.state], [false, state], out);
    assert.match(r.detail, detail);
  }
  const denied = Object.assign(new Error('Command failed'), { stderr: 'Exception calling "Connect" with "1" argument(s):\r\n"Access to the path is denied."\r\n' });
  for (const failing of [() => { throw denied; }, () => Promise.reject(denied), () => { throw new Error('spawn ENOENT'); }]) {
    const r = await hardenPipe(name, { sid: SID, exec: exec(failing) });
    assert.deepEqual([r.ok, r.state], [false, 'unknown']);
    assert.match(r.detail, /^the access list could not be set: (?:Exception calling "Connect" with "1" argument\(s\): "Access to the path is denied\."|spawn ENOENT)$/);
  }
});

test('20 bridge reads reuse only stable owner checks and invalidate both checks on failure or change', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = tokenFile(dir);
  const token = 'a'.repeat(64);
  fs.writeFileSync(file, token, { mode: 0o600 });
  let descriptor = OWNER_ONLY;
  const { exec, calls } = fakeExec(script => script.includes('token') ? descriptor : OWNER_ONLY);
  const acl = { sid: () => SID, check: p => checkOwnerOnly(p, exec) };
  const read = () => readToken(dir, { win: true, acl });
  const checks = () => calls.filter(([exe]) => exe.endsWith('powershell.exe')).length;
  for (let i = 0; i < 20; i++) assert.equal(read(), token);
  assert.equal(checks(), 2);
  fs.utimesSync(dir, 1, 1);
  assert.equal(read(), token);
  assert.equal(checks(), 4);
  fs.utimesSync(file, 2, 2);
  descriptor = OWNER_ONLY.replace('OWNER|' + SID, 'OWNER|' + OTHER);
  assert.throws(read, /Cannot verify/);
  descriptor = '';
  assert.throws(read, /Cannot verify/);
  descriptor = OWNER_ONLY;
  assert.equal(read(), token);
  assert.equal(checks(), 10);
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o400);
    descriptor = EXPLICIT_OTHER;
    assert.throws(read, /Cannot verify/);
    fs.chmodSync(file, 0o600);
  }
  descriptor = OWNER_ONLY;
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, 'b'.repeat(64), { mode: 0o600 });
  fs.utimesSync(file, 2, 2);
  assert.equal(read(), 'b'.repeat(64));
  acl.sid = () => OTHER;
  assert.throws(read, /Cannot verify/);
});

test('a check that Windows did not finish is tried again, then named as not done; an open folder is still refused', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-slow-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const slow = () => { throw Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }); };
  const answers = (...list) => {
    const { exec, calls } = fakeExec(() => (list.length > 1 ? list.shift() : list[0])());
    return { check: p => checkOwnerOnly(p, exec), runs: () => calls.filter(([exe]) => exe.endsWith('powershell.exe')).length };
  };
  const dir = path.join(base, 'agent');
  fs.mkdirSync(dir);
  const recovers = answers(slow, () => OWNER_ONLY);
  assert.equal(privateDir(dir, { win: true, check: recovers.check }), dir);
  assert.equal(recovers.runs(), 2);
  const never = answers(slow);
  assert.throws(() => privateDir(dir, { win: true, check: never.check }), e => e.code === 'unavailable'
    && /could not check who can open .*Windows took too long to answer.*Try again/.test(e.message) && !/owner-only/.test(e.message));
  assert.equal(never.runs(), 2);
  for (const open of [EXPLICIT_OTHER, INHERITED, '']) {
    const read = answers(() => open);
    assert.throws(() => privateDir(dir, { win: true, check: read.check }), /requires an owner-only folder/);
    assert.equal(read.runs(), 1, 'a finished check is not repeated');
  }
  const later = answers(slow, () => EXPLICIT_OTHER);
  assert.throws(() => privateDir(dir, { win: true, check: later.check }), /requires an owner-only folder/);

  const token = tokenFile(dir);
  fs.writeFileSync(token, 'a'.repeat(64), { mode: 0o600 });
  const restrict = () => assert.fail('nothing is changed');
  assert.throws(() => ensureToken(dir, { win: true, acl: { check: answers(slow).check, restrict } }), /could not check/);
  assert.throws(() => ensureToken(dir, { win: true, acl: { check: answers(() => OWNER_ONLY, slow).check, restrict } }), /could not check/);
  assert.throws(() => readToken(dir, { win: true, acl: { check: answers(slow).check } }), /could not check/);
  const list = OWNER_ONLY.trim();
  for (const part of [list.replace(/ACE.*/s, ''), list.replace(/ACE.*/s, 'ACE|S-1-5-21-11'), list.slice(0, -8), EXPLICIT_OTHER.trim().slice(0, -30)]) {
    const cut = answers(() => part);
    assert.throws(() => ensureToken(dir, { win: true, acl: { check: p => (p === token ? cut.check(p) : { ok: true, owned: true }), restrict } }), /could not check.*incomplete/, part);
    assert.equal(cut.runs(), 2);
  }
  assert.equal(fs.readFileSync(token, 'utf8'), 'a'.repeat(64), 'an unfinished check does not replace the token');

  const fresh = path.join(base, 'fresh');
  assert.throws(() => ensureDir(fresh, { win: true, acl: { restrict() { throw new Error('too slow'); } } }), /too slow/);
  assert.equal(fs.existsSync(fresh), false, 'a new folder that could not be secured is not left for the next start');
  const mkdir = fs.mkdirSync;
  for (const when of ['before', 'after']) { // another process makes the folder just before this one, or in its place
    const mock = t.mock.method(fs, 'mkdirSync', (p, o) => { if (p === fresh && when === 'before') mkdir(fresh); return mkdir(p, o); });
    const acl = { restrict() {
      if (when === 'after') { fs.renameSync(fresh, fresh + '.moved'); mkdir(fresh); }
      throw new Error('too slow');
    } };
    if (when === 'before') assert.equal(ensureDir(fresh, { win: true, acl }), fresh, 'and its access list is not touched');
    else assert.throws(() => ensureDir(fresh, { win: true, acl }), /too slow/);
    mock.mock.restore();
    assert.ok(fs.existsSync(fresh), 'a folder this call did not make stays');
    fs.rmdirSync(fresh);
  }
});

test('foreign owner, weak grant or unreadable owner prevents token reuse with an apparently private DACL', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = tokenFile(dir);
  for (const descriptor of [OWNER_ONLY.replace('OWNER|' + SID, 'OWNER|' + OTHER),
    OWNER_ONLY.replace('OWNER|' + SID, 'OWNER|'), OWNER_ONLY.replace('FullControl', 'ReadData')]) {
    fs.writeFileSync(file, 'a'.repeat(64), { mode: 0o600 });
    const acl = { check: (p) => checkOwnerOnly(p, fakeExec(() => p === file ? descriptor : OWNER_ONLY).exec), restrict: () => {} };
    assert.throws(() => readToken(dir, { win: true, acl }), /Cannot verify/);
    const next = ensureToken(dir, { win: true, acl });
    assert.notEqual(next, 'a'.repeat(64));
    assert.equal(fs.readFileSync(file, 'utf8').trim(), next);
  }
  const acl = { check: () => ({ ok: false, owned: false }), restrict: () => assert.fail('should not adopt a foreign directory') };
  assert.throws(() => ensureToken(dir, { win: true, acl }), /own the agent folder/);
});

test('registry queries and writes invoke the system reg.exe without a shell', () => {
  for (const verb of ['add', 'query', 'delete']) {
    const args = [verb, 'HKCU\\test key'];
    registry(args, (file, argv, options) => {
      assert.equal(file, regPath());
      assert.match(file, /[\\/]System32[\\/]reg\.exe$/i);
      assert.equal(argv, args);
      assert.ok(!options.shell);
      return '';
    });
  }
});

test('Windows disposable fixture: actual folder, token and export owner and ACL read-back', { skip: process.platform !== 'win32' }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovacl-native-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'agent'), out = path.join(tmp, 'empty.json');
  ensureToken(dir);
  fs.closeSync(createPrivate(out));
  for (const p of [dir, tokenFile(dir), out]) {
    for (let i = 0; i < 2; i++) {
      restrictToUser(p, { folder: p === dir });
      assert.ok(checkOwnerOnly(p).ok, p);
    }
  }
  for (const p of [tokenFile(dir), dir]) {
    const token = readToken(dir);
    assert.equal(readToken(dir), token);
    const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe');
    execFileSync(icacls, [p, '/grant', '*S-1-5-18:R'], { windowsHide: true });
    assert.throws(() => readToken(dir), /Cannot verify/);
    restrictToUser(p, { folder: p === dir });
    assert.equal(readToken(dir), token);
  }
});

// On a real Windows host Get-Acl and Directory.GetAccessControl fail on \\.\pipe\ names (error 87), so the
// pipe's access was never verified. A pipe is read through a client handle that asks only for its descriptor.
test('a named pipe is read through a client handle opened for reading and its descriptor only; files keep Get-Acl', () => {
  const pipe = dumpScript('\\\\.\\pipe\\blackbox-agent-0123');
  assert.match(pipe, /if \(\$p\.StartsWith\('\\\\\.\\pipe\\'\)\) \{ \$c = New-Object System\.IO\.Pipes\.NamedPipeClientStream\('\.', \$p\.Substring\(9\), \[System\.IO\.Pipes\.PipeAccessRights\]'ReadData, ReadPermissions', /);
  assert.equal('\\\\.\\pipe\\'.length, 9, 'Substring(9) is the pipe name');
  assert.match(pipe, /try \{ \$c\.Connect\(3000\); [^}]*PipesAclExtensions\]::GetAccessControl\(\$c\)[^}]*\} else \{ \$c\.GetAccessControl\(\) \} \} finally \{ \$c\.Dispose\(\) \}/);
  assert.doesNotMatch(pipe.slice(0, pipe.indexOf('} else { try { $a = Get-Acl')), /WriteData|ReadWrite|FullControl|\.Write\w*\(|\.Read\w*\(/, 'nothing is read or written, and no write access is asked for');
  // a pipe's entries come from its raw descriptor, with the pipe's own names for the rights; a file's from Get-Acl's rules
  assert.match(pipe, /if \(\$null -ne \$c\) \{ foreach \(\$ace in \$raw\.DiscretionaryAcl\) \{ 'ACE\|' \+ \$ace\.SecurityIdentifier\.Value \+ /);
  // (a plain cast refuses a mask with bits the enum does not name, such as a pipe's full access 2032127; ToObject keeps the number)
  assert.match(pipe, /\[System\.Enum\]::ToObject\(\[System\.IO\.Pipes\.PipeAccessRights\], \$ace\.AccessMask\)\.ToString\(\) \+ '\|' \+ \$ace\.IsInherited/);
  assert.match(pipe, /\$p='\\\\\.\\pipe\\blackbox-agent-0123'; \$c = \$null; /, 'a file path never sees a pipe client left from elsewhere');
  // a file or folder is read as before
  assert.match(dumpScript('C:\\x'), /else \{ try \{ \$a = Get-Acl -LiteralPath \$p -ErrorAction Stop \}/);
  // what such a read returns for Node's default pipe: Everyone and Anonymous can read it, so it is not private
  assert.equal(pipeAccess(parseAcl(PIPE_DEFAULT), SID).state, 'not_private');
});

test('winacl: several folders are asked about in one PowerShell, and an unclear answer is asked again alone', () => {
  const answer = (dir) => (/open/.test(dir) ? EXPLICIT_OTHER : OWNER_ONLY);
  const ok = (targets, exec) => checkOwnerOnlyAll(targets, exec).map((access) => access.ok);
  const starts = (fake) => fake.calls.filter((c) => /powershell/i.test(c[0])).length;
  const together = fakeExec((script) => [...script.matchAll(/'TARGET\|(\d+)'; Read-List '([^']+)'/g)].map((m) => `TARGET|${m[1]}\r\n${answer(m[2])}`).join(''));
  assert.deepEqual(ok(['C:\\a', 'C:\\a\\open', 'C:\\a\\b'], together.exec), [true, false, true]);
  assert.equal(starts(together), 1, 'one start for three folders');
  assert.match(together.calls.at(-1).at(-1), /^\$ErrorActionPreference = 'Stop'; function Read-List\(\$p\) \{ \$c = \$null; /, 'the reading is written once, however many folders');
  // the second folder made PowerShell stop: the first answer counts, the others are asked one by one
  const stops = fakeExec((script) => (/TARGET\|/.test(script) ? `TARGET|0\r\n${OWNER_ONLY}TARGET|1\r\n` : answer(/\$p='([^']+)'/.exec(script)[1])));
  assert.deepEqual(ok(['C:\\a', 'C:\\a\\gone', 'C:\\a\\open'], stops.exec), [true, true, false]);
  assert.equal(starts(stops), 3);
  // an answer cut off in the middle of a folder's list is not an answer
  const cut = fakeExec((script) => (/TARGET\|/.test(script) ? `TARGET|0\r\n${OWNER_ONLY}TARGET|1\r\nOWNER|${SID}\r\nCOUNT|1\r\nPROTECTED|True\r\nACE|${SID}|All` : answer(/\$p='([^']+)'/.exec(script)[1])));
  assert.deepEqual(ok(['C:\\a', 'C:\\a\\open'], cut.exec), [true, false], 'the cut one is asked alone, and is open to others');
  const fails = fakeExec((script) => { if (/TARGET\|/.test(script)) throw new Error('timed out'); return answer(script); });
  assert.deepEqual(ok(['C:\\a', 'C:\\b'], fails.exec), [true, true]);
  // Windows never answers: nothing is known about either folder, and neither is called open or private
  const never = fakeExec(() => { throw Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }); });
  assert.deepEqual(checkOwnerOnlyAll(['C:\\a', 'C:\\b'], never.exec).map((access) => [access.ok, access.unchecked]), [[false, true], [false, true]]);
  assert.deepEqual(ok(['C:\\a', 'C:\\b'], fakeExec(() => 'garbage').exec), [false, false], 'never "private" without a readable answer');
  assert.deepEqual(ok(['C:\\open'], together.exec), [false]);
});

test('winacl: a process asks about a folder once, not about one it made and limited itself, and anew about a folder put in its place', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-private-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const asked = [], made = [], seen = new Map();
  let open = null, silent = null;
  const options = {
    win: true, seen,
    // as ensureDir does: only this call's own mkdir counts as making the folder
    ensure: (dir, { secured }) => {
      try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; return; }
      made.push(dir);
      secured(fs.lstatSync(dir, { bigint: true }));
    },
    check: (dirs) => { asked.push(dirs); return dirs.map((dir) => (dir === silent ? { ok: false, unchecked: true, detail: 'unverified: Windows took too long to answer' } : { ok: dir !== open })); },
  };
  const a = path.join(root, 'a'), b = path.join(a, 'b'), c = path.join(a, 'c');
  fs.mkdirSync(a);
  assert.equal(privateDirs([root, a, b], options), b);
  assert.deepEqual(asked, [[root, a]], 'the two that were there, together');
  assert.deepEqual(made, [b], 'the one this call made is not asked about');
  privateDirs([root, a, b], options);
  privateDirs([b], options);
  assert.equal(asked.length, 1, 'nothing is asked twice');
  // a folder that is not private is refused every time, and the one beside it is still remembered
  fs.mkdirSync(c);
  open = c;
  const other = path.join(a, 'd');
  fs.mkdirSync(other);
  assert.throws(() => privateDirs([c, other], options), /owner-only folder/);
  assert.throws(() => privateDirs([c, other], options), /owner-only folder/);
  assert.deepEqual(asked.slice(1), [[c, other], [c]]);
  // removed and made again here: limited again as it is made, without a question
  fs.rmSync(b, { recursive: true });
  privateDirs([b], options);
  assert.deepEqual(made, [b, b]);
  assert.equal(asked.length, 3);
  // Another folder put in its place, by this process or any other, is not the folder that passed: it is asked about,
  // and refused when it is open to others.
  // (the new folder exists before the old one goes, so that this file system cannot hand out the same number again)
  const replace = (dir) => { fs.mkdirSync(dir + '-new'); fs.rmSync(dir, { recursive: true }); fs.renameSync(dir + '-new', dir); };
  replace(b);
  privateDirs([b], options);
  assert.deepEqual(asked.at(-1), [b], 'a folder somebody else made is never taken for one made here');
  privateDirs([other], options);
  replace(other);
  open = other;
  assert.throws(() => privateDirs([other], options), /owner-only folder/);
  fs.renameSync(other, other + '-away');
  fs.renameSync(b, other);
  open = null;
  const before = asked.length;
  privateDirs([other], options);
  assert.equal(asked.length, before + 1, 'a folder moved to this path is asked about, whatever was remembered for the one it came from');
  // a folder swapped while PowerShell was reading: the answer is for the old one, so it does not count
  const swapped = path.join(a, 'e');
  fs.mkdirSync(swapped);
  const swap = { ...options, check: (dirs) => { replace(swapped); return dirs.map(() => ({ ok: true })); } };
  assert.throws(() => privateDirs([swapped], swap), /owner-only folder/);
  // Windows gave no answer: said so, nothing remembered, and asked again next time
  const quiet = path.join(a, 'f');
  fs.mkdirSync(quiet);
  silent = quiet;
  assert.throws(() => privateDirs([a, quiet], options), (e) => e.code === 'unavailable' && /could not check who can open .*f \(Windows took too long to answer\)/.test(e.message));
  silent = null;
  privateDirs([quiet], options);
  assert.deepEqual(asked.at(-1), [quiet]);
  // elsewhere nothing is asked at all
  const count = asked.length;
  privateDirs([root, a], { ...options, win: false, seen: new Map() });
  assert.equal(asked.length, count);
});
