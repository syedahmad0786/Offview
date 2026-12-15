import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { compilerPath } from '../../agent/windows-launcher.mjs';
import { installCapture, windowCapture } from '../../agent/windows-capture.mjs';

assert.equal(process.platform, 'win32');
const mode = process.argv[2];
const hosted = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
const dir = fs.mkdtempSync(path.resolve('capture-test-'));
const fixture = path.join(dir, 'fixture.exe');
const id = randomUUID(), title = `Target ${id}`;
const messages = [];
let target, helper, stream, exit, bytes = 0;

const wait = async predicate => {
  for (let i = 0; i < 300; i++) {
    const found = messages.find(predicate);
    if (found) return found;
    if (messages.some(m => m.op === 'ended' && m.id === id)) break;
    await delay(25);
  }
  assert.fail(`Missing ${predicate}; ${JSON.stringify(messages.slice(-3))}, fixture exit: ${target.exitCode}`);
};

async function run() {
  execFileSync(compilerPath(), ['/nologo', '/target:winexe', '/out:' + fixture,
    fileURLToPath(new URL('../../agent/window-bounds.cs', import.meta.url)),
    fileURLToPath(new URL('./covered-window.cs', import.meta.url))], { windowsHide: true });
  console.log(execFileSync(fixture, ['--bounds'], { windowsHide: true, encoding: 'utf8' }).trim());
  const rule = spawnSync(fixture, ['--cover'], { windowsHide: true }).status;
  if (rule === 15) console.log('::notice::The test windows could not be ordered on this desktop; the covered-window rule was not checked against real windows.');
  else {
    assert.equal(rule, 0, 'Covered-window rule failed at check ' + rule);
    console.log('Covered-window rule matched real windows: whole cover, partial cover, two covers, layered tool cover, minimized.');
  }
  const hash = installCapture(dir);
  if (!hash && process.env.GITHUB_ACTIONS) {
    console.log('::notice::No interactive desktop, WGC, D3D11 hardware device or H.264 MFT on this runner; compiled helper capability unavailable.');
    return;
  }
  assert(hash);
  assert.equal(installCapture(dir, hash), hash);
  target = spawn(fixture, [title, ...(hosted ? ['--hosted'] : mode ? [mode] : [])], { windowsHide: true });
  exit = once(target, 'exit');
  const ready = await Promise.race([once(target.stdout, 'data').then(([b]) => b.toString().trim()),
    exit.then(([code]) => { throw new Error(`Fixture failed: ${code}`); })]);
  const [hwnd, result] = ready.split(' ');
  assert.match(hwnd, /^\d+$/);
  console.log(`Fixture's independent CreateForWindow check: 0x${result}`);
  const post = m => stream.onBrowser({ type: 'screen', v: 1, id, ...m });
  stream = windowCapture(dir, m => {
    const { data, ...header } = m;
    messages.push(header);
    if (m.op === 'frame') {
      bytes += Buffer.byteLength(data, 'base64');
      if (m.part === m.parts - 1) post({ op: 'ack', seq: m.seq });
    }
  }, (...args) => (helper = spawn(...args)));
  const startedAt = Date.now();
  const start = { op: 'start', startedAt, sessionId: 'synthetic', laneId: -1, target: { kind: 'app', pid: target.pid, title } };
  post(start);
  assert.equal(helper, undefined);
  assert.equal(messages.pop().code, 'opt_in_required');
  const ambiguous = randomUUID();
  post({ ...start, optIn: true, id: ambiguous, target: { kind: 'app', pid: target.pid } });
  assert.equal((await wait(m => m.id === ambiguous && m.op === 'ended')).reason, 'unavailable');
  post({ ...start, optIn: true });
  if (hosted && result === '80070057') {
    const ended = await wait(m => m.id === id && m.op === 'ended');
    assert.equal(ended.code, 'capture_' + result);
    console.log('::notice::Windows rejected the hosted fixture HWND with E_INVALIDARG, independently confirmed through the raw WGC factory. No pixel capture available.');
    return;
  }
  assert.equal(result, '00000000');
  const first = await wait(m => m.op === 'frame');
  assert.equal(messages.find(m => m.op === 'started').hwnd, hwnd);
  assert.equal(first.key, true);
  assert.equal(first.seq, 0);
  assert.equal(first.w, mode ? 2560 : 800);
  assert.equal(first.h, mode ? 1440 : 450);
  assert.match(first.codec, /^avc1\.42[\da-f]{4}$/);
  assert(first.ts >= startedAt && first.ts <= Date.now());
  await wait(m => m.op === 'frame' && m.seq > 0 && m.ts > first.ts);
  if (mode) {
    const pid = helper.pid;
    while (Date.now() - first.ts < 60000) {
      assert(os.freemem() > 3000000000, 'Memory guard');
      assert.equal(helper.exitCode, null);
      await delay(250);
    }
    const cpu = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-Process -Id ${pid}; "$($p.CPU) CPU s / $($p.PeakWorkingSet64) B peak"`], { windowsHide: true }).toString().trim();
    console.log({ mode, cpu, bytes, elapsedMs: Date.now() - first.ts, frames: messages.filter(m => m.op === 'frame' && m.part === 0).length });
  } else {
    target.stdin.write('minimize\n');
    const gap = await wait(m => m.op === 'gap');
    assert.equal(gap.reason, 'minimized');
    await delay(400);
    assert.equal(messages.at(-1).op, 'gap');
    target.stdin.write('resume\n');
    const resumed = await wait(m => m.op === 'resumed');
    assert(resumed.startedAt > gap.startedAt);
    assert((await wait(m => m.op === 'frame' && m.ts === resumed.startedAt)).key);
    target.stdin.write('resize\n');
    const resized = await wait(m => m.op === 'frame' && m.w === 642 && m.h === 360);
    assert(resized.key);
  }
  const stopped = once(helper, 'exit');
  const endedAt = Date.now();
  post({ op: 'stop', endedAt });
  assert.equal((await wait(m => m.id === id && m.op === 'ended')).reason, 'stopped');
  await stopped;
  assert(Date.now() - endedAt < 2000);
  assert(!JSON.stringify(messages).includes(title));
  if (!mode) {
    messages.length = 0;
    const second = randomUUID();
    post({ ...start, id: second, optIn: true });
    await wait(m => m.id === second && m.op === 'frame');
    const aborted = once(helper, 'exit');
    stream.close();
    await aborted;
  }
  target.stdin.end();
  assert.equal((await exit)[0], 0);
  console.log('Covered synthetic HWND, H.264, timestamps, no activation and clean shutdown passed.');
}

try {
  await run();
} finally {
  stream?.close();
  if (target && target.exitCode === null) { target.stdin.end(); await exit; }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}
