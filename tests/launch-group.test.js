// Some agents end everything a command started when the command ends: a process group on Linux and macOS, a job object
// on Windows. A stand-in does that here to a command that starts Offview's own background process (the library, which
// needs no browser; a recorder is started by the same code). Without it a recording would end with "offview start".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { windowsKeeper } from '../agent/keeper.mjs';
import { endLibrary, libraryRoot } from '../agent/library.mjs';
import { readRecord, writeRecord } from '../agent/tasks.mjs';
import { powershellPath, restrictToUser } from '../agent/winacl.mjs';

const win = process.platform === 'win32';
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The command: starts a plain process of its own and Offview's, then notes both.
const command = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { launchDetached, windowsKeeper } from ${JSON.stringify(new URL('../agent/keeper.mjs', import.meta.url).href)};
import { taskRoot } from ${JSON.stringify(new URL('../agent/tasks.mjs', import.meta.url).href)};
const { STAND_DIR: dir, STAND_MODE: mode, STAND_NOTE: note } = process.env;
const plain = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' });
plain.unref();
const options = { dir, root: taskRoot(dir), ...(mode === 'refused' ? { name: 'x', browser: dir + '/missing-browser' } : { library: true }) };
const noWmi = (exe, args, opts) => spawn(exe, args.map(a => a.replaceAll('-MethodName Create', '-MethodName Refused')), opts);
let result;
try { result = { ready: await (/refused|ordinary/.test(mode) ? windowsKeeper(options, () => {}, noWmi) : launchDetached(options, () => {})) }; }
catch (e) { result = { error: e.message }; }
fs.writeFileSync(note + '.new', JSON.stringify({ ...result, plain: plain.pid }));
fs.renameSync(note + '.new', note);
if (process.platform !== 'win32') setInterval(() => {}, 1000);
`;

// Puts itself in a job that ends all its processes when it closes, runs the command, and closes the job by ending.
const job = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class Stand {
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinSet, MaxSet; public uint Active;
    public UIntPtr Affinity; public uint Priority, Scheduling; public ulong Io1, Io2, Io3, Io4, Io5, Io6;
    public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr security, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Hold() {
    IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
    Limits limits = new Limits();
    limits.Flags = 0x2000;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))) ||
        !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) throw new Win32Exception();
  }
}
'@
[Stand]::Hold()
& $env:STAND_NODE $env:STAND_COMMAND`;

async function run(t, mode, { grouped = true, env = {} } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-group-'));
  const dir = path.join(base, 'año'); // the folder reaches the background process through its environment
  fs.mkdirSync(dir, { mode: 0o700 });
  if (win) restrictToUser(dir, { folder: true });
  const file = path.join(base, 'command.mjs'), note = path.join(base, 'note.json');
  fs.writeFileSync(file, command);
  let plain;
  t.after(async () => {
    await endLibrary(dir, { timeoutMs: 10000 }).catch(() => {});
    if (plain && alive(plain)) process.kill(plain, 'SIGKILL');
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const { GROK_SESSION_ID, CODEX_THREAD_ID, ...rest } = process.env;
  const options = {
    stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
    env: { ...rest, ...env, STAND_DIR: dir, STAND_MODE: mode, STAND_NOTE: note, STAND_NODE: process.execPath, STAND_COMMAND: file },
  };
  const child = win && grouped
    ? spawn(powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', job], options)
    : spawn(process.execPath, [file], { ...options, detached: !win });
  const ended = once(child, 'exit');
  for (const end = Date.now() + 60000; !fs.existsSync(note) && Date.now() < end;) await delay(50);
  assert.ok(fs.existsSync(note), 'the command finished');
  const result = JSON.parse(fs.readFileSync(note, 'utf8'));
  plain = result.plain;
  if (!win) process.kill(-child.pid, 'SIGKILL');
  await ended;
  await delay(1500);
  return { ...result, dir, plainAlive: alive(plain) };
}

test('a started process does nothing until the launcher has decided to keep it, and nothing at all when it gave up', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hold-'));
  if (win) restrictToUser(root, { folder: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const kept of [true, false]) {
    const handoff = path.join(root, 'launch-' + kept);
    writeRecord(handoff, { root, profile: 'missing', browser: path.join(root, 'missing-browser') });
    fs.writeFileSync(handoff + '.hold', '');
    const child = spawn(process.execPath, [fileURLToPath(new URL('../agent/keeper.mjs', import.meta.url)), '--launch', handoff],
      { stdio: 'ignore', windowsHide: true, env: { ...process.env, OFFVIEW_LAUNCH: handoff } });
    const ended = once(child, 'exit');
    await delay(1500);
    assert.equal(child.exitCode, null, 'it waits');
    assert.ok(!fs.existsSync(handoff + '.reply'), 'and has not begun');
    if (!kept) fs.rmSync(handoff);
    fs.rmSync(handoff + '.hold');
    await ended;
    assert.equal(fs.existsSync(handoff + '.reply'), kept);
  }
});

test('a recorder started inside the agent’s group is looked at again before start answers', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-inside-'));
  if (win) restrictToUser(root, { folder: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const lives of [true, false]) {
    const recorder = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${lives ? 60000 : 1500})`], { stdio: 'ignore', windowsHide: true });
    t.after(() => recorder.kill('SIGKILL'));
    const start = windowsKeeper({ root }, () => {}, (exe, args, opts) => {
      fs.writeFileSync(opts.env.OFFVIEW_LAUNCH + '.pid', recorder.pid + ' inside');
      writeRecord(opts.env.OFFVIEW_LAUNCH + '.reply', { pid: recorder.pid, notices: [], ready: { recording: true } });
      const launcher = new EventEmitter();
      queueMicrotask(() => launcher.emit('exit', 0));
      return launcher;
    });
    if (lives) assert.deepEqual(await start, { recording: true });
    else await assert.rejects(start, /ended right after it started.*Nothing is being recorded.*--foreground/);
  }
});

const parentName = pid => execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command',
  `(Get-Process -Id (Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').ParentProcessId -ErrorAction SilentlyContinue).ProcessName`],
{ encoding: 'utf8', windowsHide: true }).trim();

test('what Offview starts in the background outlives an agent that ends everything its command started', async t => {
  const { ready, error, dir, plainAlive } = await run(t, 'normal');
  assert.equal(error, undefined);
  assert.equal(plainAlive, false, 'the stand-in did end the command’s other process');
  assert.ok(alive(ready.pid), 'Offview’s process is still running');
  assert.equal(readRecord(path.join(libraryRoot(dir), 'controller.json')).pid, ready.pid);
});

test('where Windows refuses a separate start, a recording is refused at once and nothing is left running', { skip: !win }, async t => {
  const { ready, error, dir } = await run(t, 'refused');
  assert.equal(ready, undefined);
  assert.match(error, /can end the recorder together with its command.*Nothing is being recorded.*--foreground/s);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'browsers')).filter(name => name.startsWith('launch-')), []);
});

test('Codex gets the ordinary start where the separate one is refused, and Grok Build does not', { skip: !win }, async t => {
  const codex = await run(t, 'refused', { env: { CODEX_THREAD_ID: 'made-up' } });
  assert.match(codex.error, /missing-browser/, 'its recorder ran and looked for the browser');
  const both = await run(t, 'refused', { env: { CODEX_THREAD_ID: 'made-up', GROK_SESSION_ID: 'made-up' } });
  assert.match(both.error, /Nothing is being recorded/);
});

test('an agent that ends nothing keeps the ordinary start, without the management service', { skip: !win }, async t => {
  const { ready, error } = await run(t, 'ordinary', { grouped: false });
  assert.equal(error, undefined);
  assert.ok(alive(ready.pid));
});

test('under Grok Build the start goes through the management service in any case', { skip: !win }, async t => {
  const { ready, error } = await run(t, 'normal', { grouped: false, env: { GROK_SESSION_ID: 'made-up' } });
  assert.equal(error, undefined);
  assert.ok(alive(ready.pid));
  assert.equal(parentName(ready.pid), 'WmiPrvSE');
});
