// Windows access control for the agent bridge's folder, token and exported files, and reading the pipe's access.
// Node cannot create a file or a named pipe with its own security descriptor. Files and folders therefore get a
// complete, protected DACL right after they are created and before any secret is written: inheritance off, every
// existing entry (inherited or explicit) replaced by one full-control entry for the current user's SID. An object
// that someone else owns gets the user as its owner in the same write: in an elevated administrator's process a new
// file or folder is owned by BUILTIN\Administrators, not by the user. The DACL and owner are read back and verified,
// and anything unverifiable counts as not owner-only. The pipe is made by Node with Windows' default access list;
// the host replaces it through a client handle before it serves anyone (pipeHardenScript, hardenPipe; see
// docs/AGENT-CONTROL.md), and doctor reports its effective access. Every function takes exec (execFileSync-like, or
// for hardenPipe one that may return a promise) so the tests run on any platform.
import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';

const run = (exec, cmd, args, timeout = 10000) => String(exec(cmd, args, { encoding: 'utf8', windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'] }));
// Windows' own tools by absolute path: in Git Bash (Claude Code's shell on Windows) PATH finds Git's coreutils
// whoami first, which does not understand /user.
const sys32 = (env = process.env) => path.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32');
export const whoamiPath = (env) => path.join(sys32(env), 'whoami.exe');
export const regPath = (env) => path.join(sys32(env), 'reg.exe');
export const registry = (args, exec = execFileSync) => run(exec, regPath(), args);
export const powershellPath = (env) => path.join(sys32(env), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
// A busy computer can take many seconds to start PowerShell. One failed run says nothing about the folder: try again.
const ps = (exec, script) => run(exec, powershellPath(), psArgs(script), 20000);
const twice = work => { try { return work(); } catch { return work(); } };
const failure = e => e?.code === 'ETIMEDOUT' ? 'Windows took too long to answer' : String(e?.stderr || e?.message || e).trim().replace(/\s+/g, ' ').slice(0, 200);
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const SYSTEM_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544']); // LocalSystem, BUILTIN\Administrators

const userCache = new Map();
// The current user, from `whoami /user /fo csv /nh`: "host\name","S-1-5-21-..." -> { name, sid }.
export function currentUser(exec = execFileSync, { whoami = whoamiPath() } = {}) {
  if (exec === execFileSync && userCache.has(whoami)) return userCache.get(whoami);
  const out = run(exec, whoami, ['/user', '/fo', 'csv', '/nh']);
  const m = /"([^"]*)","(S-1-[\d-]+)"\s*$/m.exec(out.trim());
  if (!m) throw new Error('Could not read the current user SID from whoami: ' + out.trim().slice(0, 120));
  const u = { name: m[1], sid: m[2] };
  if (exec === execFileSync) userCache.set(whoami, u);
  return u;
}
export const currentUserSid = (exec = execFileSync) => currentUser(exec).sid;

// PowerShell that prints a path's DACL as "PROTECTED|True" and "ACE|<sid>|Allow|<rights>|<inherited>" lines.
// Get-Acl reads files and folders. A named pipe's descriptor cannot be read by name (Get-Acl and GetAccessControl
// fail with error 87 on a real host): the pipe is opened as a client for reading (.NET needs a direction) and for
// its descriptor; nothing is read or written, the descriptor is read from that handle, and the handle is closed.
export const dumpScript = (target) => "$ErrorActionPreference = 'Stop'; $p=" + q(target) + '; ' + dump();
// the part that reads $p
function dump() {
  return '$c = $null; ' +
    "if ($p.StartsWith('\\\\.\\pipe\\')) { " +
    '$c = New-Object System.IO.Pipes.NamedPipeClientStream(\'.\', $p.Substring(9), [System.IO.Pipes.PipeAccessRights]\'ReadData, ReadPermissions\', ' +
    '[System.IO.Pipes.PipeOptions]::None, [System.Security.Principal.TokenImpersonationLevel]::Identification, [System.IO.HandleInheritability]::None); ' +
    "try { $c.Connect(3000); $a = if ($PSVersionTable.PSEdition -eq 'Core') { [System.IO.Pipes.PipesAclExtensions]::GetAccessControl($c) } else { $c.GetAccessControl() } } " +
    'finally { $c.Dispose() } } ' +
    'else { try { $a = Get-Acl -LiteralPath $p -ErrorAction Stop } catch { ' +
    "if ($PSVersionTable.PSEdition -eq 'Core') { $a = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.DirectoryInfo]::new($p)) } " +
    'else { $a = [System.IO.Directory]::GetAccessControl($p) } } }; ' +
    '$raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($a.GetSecurityDescriptorBinaryForm(), 0); ' +
    "if ($null -eq $raw.DiscretionaryAcl) { throw 'Missing DACL' }; " +
    "foreach ($ace in $raw.DiscretionaryAcl) { if ($ace.AceType -notin 'AccessAllowed','AccessDenied' -or (([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::InheritOnly) -ne 0)) { throw 'Unsupported ACE' } }; " +
    "'OWNER|' + $raw.Owner.Value; 'COUNT|' + $raw.DiscretionaryAcl.Count; 'PROTECTED|' + $a.AreAccessRulesProtected; " +
    // a pipe's entries straight from its descriptor (PowerShell 7 has no access-rule view of a pipe's security)
    "if ($null -ne $c) { foreach ($ace in $raw.DiscretionaryAcl) { 'ACE|' + $ace.SecurityIdentifier.Value + '|' + $(if ($ace.AceQualifier -eq 'AccessAllowed') { 'Allow' } else { 'Deny' }) + " +
    "'|' + [System.Enum]::ToObject([System.IO.Pipes.PipeAccessRights], $ace.AccessMask).ToString() + '|' + $ace.IsInherited } } " +
    'else { $a.Access | ForEach-Object { $r = $_; ' +
    'try { $s = $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $s = $r.IdentityReference.Value }; ' +
    "'ACE|' + $s + '|' + $r.AccessControlType + '|' + $r.FileSystemRights + '|' + $r.IsInherited } }";
}
// PowerShell that replaces the DACL with one protected full-control entry for sid, then prints it (dumpScript).
export function ownerOnlyScript(target, sid, { folder = false } = {}) {
  const cls = folder ? 'DirectorySecurity' : 'FileSecurity';
  const type = folder ? 'Directory' : 'File';
  const inh = folder ? 'ContainerInherit,ObjectInherit' : 'None';
  return "$ErrorActionPreference = 'Stop'; $p=" + q(target) + '; $acl = New-Object System.Security.AccessControl.' + cls + '; ' +
    '$acl.SetAccessRuleProtection($true, $false); ' +
    '$id = New-Object System.Security.Principal.SecurityIdentifier(' + q(sid) + '); ' +
    "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($id, 'FullControl', '" + inh + "', 'None', 'Allow'))); " +
    // only the owner section is read (no DACL, no audit section is copied); the owner changes only when it is not the user
    '$sec = [System.Security.AccessControl.AccessControlSections]::Owner; ' +
    "$cur = if ($PSVersionTable.PSEdition -eq 'Core') { [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO." + type + 'Info]::new($p), $sec) } ' +
    'else { [System.IO.' + type + ']::GetAccessControl($p, $sec) }; ' +
    'if ($cur.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $id.Value) { $acl.SetOwner($id) }; ' +
    "if ($PSVersionTable.PSEdition -eq 'Core') { [System.IO.FileSystemAclExtensions]::SetAccessControl([System.IO." + type + 'Info]::new($p), $acl) } ' +
    'else { [System.IO.' + type + ']::SetAccessControl($p, $acl) }; ' + dumpScript(target);
}

// "PROTECTED|True" / "ACE|sid|type|rights|inherited" lines -> { protected, entries, read }; read is false when the
// output could not be understood (an inconclusive read is never treated as "nobody else has access").
export function parseAcl(out) {
  let prot = null, owner = null, count = null, valid = true;
  const sid = /^S-1-\d+(?:-\d+)+$/;
  const bool = /^(?:true|false)$/i;
  const entries = [];
  const lines = String(out).trim().split(/\r?\n/);
  let whole = true; // every line but the last can be understood
  for (const [i, line] of lines.entries()) {
    const f = line.trim().split('|');
    if (f.length === 2 && f[0] === 'PROTECTED' && prot === null && bool.test(f[1])) prot = /^true$/i.test(f[1]);
    else if (f.length === 2 && f[0] === 'OWNER' && owner === null && sid.test(f[1])) owner = f[1];
    else if (f.length === 2 && f[0] === 'COUNT' && count === null && /^\d+$/.test(f[1])) count = Number(f[1]);
    else if (f[0] === 'ACE' && f.length === 5 && sid.test(f[1]) && /^(Allow|Deny)$/.test(f[2]) && f[3] && bool.test(f[4])) entries.push({ sid: f[1], type: f[2], rights: f[3], inherited: /^true$/i.test(f[4]) });
    else {
      valid = false;
      if (i < lines.length - 1) whole = false;
    }
  }
  // fewer entries than the list says it has, the last perhaps half written: the output was cut off
  return { protected: prot, owner, entries, cut: whole && count !== null && entries.length < count, read: !!(valid && owner && prot !== null && entries.length && entries.length === count) };
}

// Require the current owner and exactly the protected full-control grant the installer creates.
export function ownerOnly(acl, sid) {
  return !!acl && acl.read && acl.owner === sid && acl.protected === true && acl.entries.length === 1 &&
    acl.entries.every((e) => e.type === 'Allow' && e.sid === sid && !e.inherited && e.rights === 'FullControl');
}

const LONG_WRITE = /^(?:Write\w*|ReadWrite|FullControl|Modify|ChangePermissions|TakeOwnership|Create\w+|AppendData|Delete\w*)$/i;
const READ_RIGHT = /^(?:Read|ReadData|ReadAttributes|ReadExtendedAttributes|ReadPermissions|ReadAndExecute|Synchronize|ListDirectory|Traverse|ExecuteFile)$/;
// A mask the rights enum has no name for is printed as a number (a pipe's default full access is 2032127).
const WRITE_BITS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;
const READ_BITS = 0x1 | 0x8 | 0x20 | 0x80 | 0x20000 | 0x100000 | 0x20000000 | 0x80000000;
function rightsKind(rights) {
  if (/^\d+$/.test(rights)) {
    const mask = Number(rights);
    if (!mask || mask > 0xffffffff || (mask & ~(WRITE_BITS | READ_BITS)) !== 0) return 'unknown';
    return (mask & WRITE_BITS) !== 0 ? 'write' : 'read';
  }
  const names = rights.split(/,\s*/);
  if (names.some((r) => LONG_WRITE.test(r))) return 'write';
  return names.every((r) => READ_RIGHT.test(r)) ? 'read' : 'unknown';
}
// Allow entries for anyone but the user, LocalSystem and Administrators, split by whether they can write.
export function othersWithAccess(acl, sid) {
  const others = (acl.entries || []).filter((e) => e.type === 'Allow' && e.sid !== sid && !SYSTEM_SIDS.has(e.sid));
  const of = (kind) => others.filter((e) => rightsKind(e.rights) === kind);
  return { write: of('write'), read: of('read'), unknown: of('unknown') };
}

// What a pipe's descriptor says about who can open it. 'verified' is the one private shape, the one the host sets
// (pipeHardenScript): you own it, the list is protected, every Allow entry is yours, and NT AUTHORITY\NETWORK
// (S-1-5-2, in the token of every remote logon) is denied everything. LocalSystem and Administrators entries are not
// accepted: the pipe is for one account. Anything else that can be read is 'not_private' and names who can open it;
// a foreign owner or another principal's write grant is 'failed'; rights that cannot be classified are 'unknown'.
// This inspects a descriptor. It does not try an open from another account or machine.
export const NETWORK_SID = 'S-1-5-2';
export function pipeAccess(acl, sid) {
  if (!sid || !acl?.read) return { state: 'unknown', detail: 'unverified: no complete pipe descriptor and current user SID' };
  const o = othersWithAccess(acl, sid);
  const detail = describeAcl(acl, sid);
  if ((acl.owner !== sid && !SYSTEM_SIDS.has(acl.owner)) || o.write.length) return { state: 'failed', detail: detail + '; another principal owns or has write access to the pipe' };
  if (o.unknown.length) return { state: 'unknown', detail: detail + '; unrecognized pipe rights' };
  const allowed = acl.entries.filter((e) => e.type === 'Allow' && e.sid !== sid);
  const names = (list) => [...new Set(list.map((e) => sidName(e.sid, sid)))].join(', ');
  const readers = allowed.filter((e) => rightsKind(e.rights) === 'read');
  const more = allowed.filter((e) => !readers.includes(e));
  const why = [];
  if (readers.length) why.push(names(readers) + ' can open the pipe for reading');
  if (more.length) why.push(names(more) + ' can open the pipe with more than read access');
  if (acl.owner !== sid) why.push(sidName(acl.owner, sid) + ' owns the pipe and can change its access list');
  if (acl.protected !== true || acl.entries.some((e) => e.inherited)) why.push('the access list is not protected');
  if (!acl.entries.some((e) => e.type === 'Deny' && e.sid === NETWORK_SID && e.rights === 'FullControl')) why.push('opens over the network (remote clients) are not denied');
  // Windows applies entries in order: a network deny after your own allow never applies to a network logon as you
  const denyAt = acl.entries.findIndex((e) => e.type === 'Deny' && e.sid === NETWORK_SID && e.rights === 'FullControl');
  const youAt = acl.entries.findIndex((e) => e.type === 'Allow' && e.sid === sid);
  if (denyAt >= 0 && youAt >= 0 && denyAt > youAt) why.push('the network deny comes after your own entry, so a network logon as you is not refused');
  if (why.length) return { state: 'not_private', detail: detail + '; not private: ' + why.join('; ') };
  // verified is the one shape the host installs and checks (pipeIsPrivate); anything else is not vouched for
  if (!pipeIsPrivate(acl, sid)) return { state: 'unknown', detail: detail + '; not the descriptor Offview sets (a network deny, then your own entry)' };
  return { state: 'verified', detail: detail + '; descriptor checked: only you are allowed and network logons are denied' };
}

export function readAcl(target, exec = execFileSync) { return parseAcl(ps(exec, dumpScript(target))); }

// PowerShell that limits a listening pipe to one account, then prints its descriptor (dumpScript). Node creates the
// pipe with no descriptor of its own, so it has Windows' default: the creating token's owner, LocalSystem and
// Administrators in full, Everyone and Anonymous for reading, remote opens not refused. A pipe has one descriptor
// for its name, shared by every instance, and it can be written through any handle opened with the right to: the
// script opens a client handle for the descriptor (and for reading, .NET needs a direction; nothing is read or
// written), replaces the access list with a protected one that denies NT AUTHORITY\NETWORK everything and allows
// sid everything, makes sid the owner when it is not (an elevated administrator's pipe is owned by
// BUILTIN\Administrators), and closes the handle. The descriptor is then read back through a new handle.
export function pipeHardenScript(target, sid) {
  return "$ErrorActionPreference = 'Stop'; $p=" + q(target) + '; $id = New-Object System.Security.Principal.SecurityIdentifier(' + q(sid) + '); ' +
    '$sec = New-Object System.IO.Pipes.PipeSecurity; $sec.SetAccessRuleProtection($true, $false); ' +
    "$sec.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule((New-Object System.Security.Principal.SecurityIdentifier('" + NETWORK_SID + "')), 'FullControl', 'Deny'))); " +
    "$sec.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule($id, 'FullControl', 'Allow'))); " +
    "$core = $PSVersionTable.PSEdition -eq 'Core'; " +
    "$h = New-Object System.IO.Pipes.NamedPipeClientStream('.', $p.Substring(9), [System.IO.Pipes.PipeAccessRights]'ReadData, ReadPermissions, ChangePermissions, TakeOwnership', " +
    '[System.IO.Pipes.PipeOptions]::None, [System.Security.Principal.TokenImpersonationLevel]::Identification, [System.IO.HandleInheritability]::None); ' +
    'try { $h.Connect(3000); ' +
    '$cur = if ($core) { [System.IO.Pipes.PipesAclExtensions]::GetAccessControl($h) } else { $h.GetAccessControl() }; ' +
    'if ($cur.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $id.Value) { $sec.SetOwner($id) }; ' +
    'if ($core) { [System.IO.Pipes.PipesAclExtensions]::SetAccessControl($h, $sec) } else { $h.SetAccessControl($sec) } } ' +
    'finally { $h.Dispose() }; ' + dumpScript(target);
}

// Exactly what pipeHardenScript writes: sid owns it, protected, NETWORK denied everything, sid allowed everything.
export function pipeIsPrivate(acl, sid) {
  const is = (e, who, type) => !!e && e.sid === who && e.type === type && e.rights === 'FullControl' && !e.inherited;
  return !!acl && !!sid && acl.read && acl.owner === sid && acl.protected === true && acl.entries.length === 2 &&
    is(acl.entries[0], NETWORK_SID, 'Deny') && is(acl.entries[1], sid, 'Allow');
}

const execFileText = (cmd, args, options) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, options, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)));
  child.stdin?.end();
});

// Limit the listening pipe at target to the current user and verify the descriptor read back afterwards.
// Resolves { ok, state, detail }; ok only for exactly the private descriptor. It never rejects: a script that
// fails, times out or prints anything else is a pipe that is not private, and the host must not serve on it.
// exec may return a string or a promise of one, so the host's event loop keeps running while PowerShell does.
export async function hardenPipe(target, { exec = execFileText, sid } = {}) {
  try {
    sid ||= currentUserSid();
    const out = await exec(powershellPath(), psArgs(pipeHardenScript(target, sid)), { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    const acl = parseAcl(out);
    const access = pipeAccess(acl, sid);
    return { ok: access.state === 'verified', state: access.state, detail: access.detail };
  } catch (e) {
    return { ok: false, state: 'unknown', detail: 'the access list could not be set: ' + String(e?.stderr || e?.message || e).trim().replace(/\s+/g, ' ').slice(0, 240) };
  }
}

// Replace target's DACL with owner-only, verify it, and throw unless verified.
export function restrictToUser(target, { folder = false, exec = execFileSync } = {}) {
  const { sid } = twice(() => currentUser(exec));
  let acl;
  try { acl = parseAcl(twice(() => ps(exec, ownerOnlyScript(target, sid, { folder })))); } catch (e) {
    throw new Error('Could not limit access to ' + target + ' to the current user: ' + failure(e));
  }
  if (!ownerOnly(acl, sid)) throw new Error('Access to ' + target + ' could not be verified as owner-only: ' + describeAcl(acl));
  return acl;
}

// Is target owner-only now? { ok, acl, detail } with ok false when the read was inconclusive, and unchecked when
// Windows' tools failed twice: then nothing is known, and it is neither used nor called open to others.
export function checkOwnerOnly(target, exec = execFileSync) {
  let sid, acl;
  try {
    ({ sid } = twice(() => currentUser(exec)));
    acl = twice(() => {
      const read = readAcl(target, exec);
      if (read.cut) throw new Error('the answer of Windows was incomplete');
      return read;
    });
  } catch (e) { return { ok: false, unchecked: true, acl: null, detail: 'unverified: ' + failure(e) }; }
  if (!acl.read) return { ok: false, acl, detail: 'unverified: the access list could not be read' };
  return { ok: ownerOnly(acl, sid), owned: acl.owner === sid, acl, detail: describeAcl(acl, sid) };
}

// The same question for several folders, answered by one PowerShell: starting it costs far more than the reading.
// -> what checkOwnerOnly gives, for each target. A folder whose answer is missing, cut off or unclear, and every
// folder when that PowerShell failed, is asked about again by itself.
export function checkOwnerOnlyAll(targets, exec = execFileSync) {
  if (targets.length < 2) return targets.map((target) => checkOwnerOnly(target, exec));
  const script = "$ErrorActionPreference = 'Stop'; function Read-List($p) { " + dump() + ' }; ' +
    targets.map((target, i) => "'TARGET|" + i + "'; Read-List " + q(target)).join('; ');
  let sid, parts = [];
  try {
    ({ sid } = currentUser(exec));
    parts = ps(exec, script).split(/^TARGET\|\d+\r?$/m).slice(1);
  } catch {}
  return targets.map((target, i) => {
    const acl = parts[i] === undefined ? null : parseAcl(parts[i]);
    return acl?.read ? { ok: ownerOnly(acl, sid), owned: acl.owner === sid, acl, detail: describeAcl(acl, sid) } : checkOwnerOnly(target, exec);
  });
}

export const uncheckedError = (target, detail) => Object.assign(new Error(`Offview could not check who can open ${target} (${detail.replace(/^unverified: /, '')}). So it was not used. Try again.`), { code: 'unavailable' });

const SID_NAMES = { 'S-1-5-18': 'SYSTEM', 'S-1-5-32-544': 'Administrators', 'S-1-1-0': 'Everyone', 'S-1-5-7': 'Anonymous', 'S-1-5-2': 'NETWORK', 'S-1-5-11': 'Authenticated Users', 'S-1-5-32-545': 'Users' };
const sidName = (s, sid) => (s === sid ? 'you' : SID_NAMES[s] || s);
export function describeAcl(acl, sid) {
  if (!acl || !acl.read) return 'unverified';
  const who = (s) => sidName(s, sid);
  return 'owner: ' + who(acl.owner) + '; ' + (acl.protected ? 'protected; ' : 'inherits; ') + acl.entries.map((e) => who(e.sid) + ' ' + e.type + ' ' + e.rights + (e.inherited ? ' (inherited)' : '')).join('; ');
}
