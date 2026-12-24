// Windows, from the installed launchers with no build step: "offview aside-import" through the CLI launcher reaches
// the host launcher as aside-start; the extension's request (played here) makes the host show its real Windows Forms
// window; nobody answers, so after 60 seconds the answer is "expired", with no message, and the CLI gets counts only.
// Run by .github/workflows/windows-native-smoke.yml on windows-latest. Isolated: its own folder and HKCU key.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { install, parseArgs, WIN_KEYS } from '../../agent/install.mjs';
import { windowsLaunchers } from '../../agent/windows-launcher.mjs';
import { registry } from '../../agent/winacl.mjs';
import { encodeNative, nativeDecoder } from '../../agent/wire.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { makeAsideDb } from '../aside-fixture.mjs';

assert.equal(process.platform, 'win32', 'This fixture requires Windows');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offview aside '));
const dir = path.join(root, 'bridge');
const registryRoot = 'HKCU\\Software\\OffviewAsideWindow-' + randomUUID();
for (const browser of Object.keys(WIN_KEYS)) WIN_KEYS[browser] = `${registryRoot}\\${browser}\\NativeMessagingHosts`;
const { host, cli } = windowsLaunchers(dir);
const dbPath = path.join(root, 'aside', 'bayside.sqlite');
fs.mkdirSync(path.dirname(dbPath));
const START = Date.now() - 120000, END = START + 60000;
makeAsideDb(dbPath, { start: START, after: END + 5000 });
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(root, 'not the installed directory'), OFFVIEW_ASIDE_DB: dbPath };
const titles = () => {
  try {
    return execFileSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
      "Get-Process powershell -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.MainWindowTitle }"], { encoding: 'utf8', timeout: 20000 }).trim();
  } catch (e) { return 'error: ' + e.message; }
};

let child;
try {
  install(parseArgs(['--dir', dir, '--quiet']));
  child = spawn(host, [`chrome-extension://${EXTENSION_ID}/`, '--parent-window=0'], { env });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (c) => { stderr = (stderr + c).slice(-4000); });
  const decoder = nativeDecoder();
  const frames = [];
  child.stdout.on('data', (c) => frames.push(...decoder.push(c)));
  const frame = async (pred, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { const i = frames.findIndex(pred); if (i >= 0) return frames.splice(i, 1)[0]; await delay(100); } throw new Error('no frame in ' + ms + ' ms (' + (stderr || 'no stderr') + ')'); };
  assert.equal((await frame((f) => f.type === 'hello', 30000)).listening, true);

  const cliRun = new Promise((resolve, reject) => {
    const c = spawn(cli, ['aside-import', 's1000'], { env, timeout: 180000 });
    let stdout = '', err = '';
    c.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    c.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    c.on('error', reject);
    c.on('close', (code) => resolve({ code, stdout, err }));
  });
  const start = await frame((f) => f.type === 'aside-start', 30000);
  assert.deepEqual([start.ref, Object.keys(start).sort()], ['s1000', ['id', 'ref', 'type']]);

  const t0 = Date.now();
  child.stdin.write(encodeNative({ type: 'aside-import', id: 77, dest: { id: 's1000', name: 'Windows smoke', startedAt: START, endedAt: END, revision: 'x' } }));
  await delay(15000);
  const shown = titles();
  console.log('Aside import window while waiting: ' + JSON.stringify(shown || '(no titled PowerShell window)'));
  const reply = await frame((f) => f.type === 'aside-import' && f.id === 77, 90000);
  const ms = Date.now() - t0;
  console.log('Aside import reply after ' + ms + ' ms: ' + JSON.stringify({ ok: reply.ok, code: reply.code, reason: reply.reason, messages: reply.messages?.length }));
  assert.deepEqual([reply.ok, reply.code, reply.messages], [false, 'expired', []]);
  assert.ok(ms >= 55000 && ms < 75000, 'the 60-second limit: ' + ms);

  child.stdin.write(encodeNative({ type: 'res', id: start.id, json: JSON.stringify({ v: 1, id: null, ok: true, result: { state: 'skipped', code: 'expired', reason: reply.reason, added: 0, duplicates: 0, found: 0 } }) }));
  const out = await cliRun;
  console.log('offview aside-import (CLI launcher): exit ' + out.code + ' ' + out.stdout.trim().replace(/\s+/g, ' '));
  assert.equal(out.code, 1, out.err);
  assert.deepEqual(JSON.parse(out.stdout), { state: 'skipped', code: 'expired', reason: reply.reason, added: 0, duplicates: 0, found: 0 });
  const log = fs.readFileSync(path.join(dir, 'host.log'), 'utf8');
  assert.match(log, /aside-import expired/);
  assert.ok(!/Northwind|invoices/.test(log));
  console.log('Installed launchers: the Aside import window expired after 60 s with nothing read; the CLI got counts only');
} finally {
  if (child) {
    child.stdin.end();
    await delay(2000);
    try { execFileSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { timeout: 5000, stdio: 'ignore', windowsHide: true }); } catch (e) { /* gone */ }
  }
  try { install(parseArgs(['--dir', dir, '--quiet', '--uninstall'])); } catch (e) { /* best effort */ }
  try { registry(['delete', registryRoot, '/f']); } catch (e) { if (e.status !== 1) throw e; }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
