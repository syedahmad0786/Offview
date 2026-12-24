import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { compilerPath, windowsLaunchers } from './windows-launcher.mjs';
import { lineDecoder } from './wire.mjs';

const files = ['window-capture.cs', 'window-encoder.cs', 'window-bounds.cs', 'window-origin.cs'].map(name => new URL(name, import.meta.url));
const partSize = 384 * 1024;
const maxFrame = 16 * 1024 * 1024;

export function installCapture(dir, previous) {
  const { capture } = windowsLaunchers(dir);
  if (Number(os.release().split('.')[2]) < 19041) return;
  const hash = createHash('sha256');
  for (const f of files) hash.update(fs.readFileSync(f));
  const fingerprint = hash.digest('hex');
  if (previous === fingerprint && fs.existsSync(capture)) return fingerprint;
  const compiler = compilerPath();
  if (!compiler) {
    fs.rmSync(capture, { force: true });
    return;
  }
  const fx = path.dirname(compiler);
  const metadata = path.join(process.env.SystemRoot || process.env.windir, 'System32', 'WinMetadata');
  const refs = [
    ...['System', 'System.Core', 'System.Runtime', 'System.Runtime.WindowsRuntime', 'System.Runtime.InteropServices.WindowsRuntime', 'System.Web.Extensions'].map(x => path.join(fx, x + '.dll')),
    ...['Graphics', 'Foundation', 'Storage', 'System'].map(x => path.join(metadata, 'Windows.' + x + '.winmd')),
  ];
  const stage = fs.mkdtempSync(path.join(dir, 'capture-'));
  const exe = path.join(stage, 'window.exe');
  const options = { windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    if (refs.some(f => !fs.existsSync(f))) {
      fs.rmSync(capture, { force: true });
      return;
    }
    const sources = files.map((file, i) => {
      const name = path.join(stage, i + '.cs');
      fs.copyFileSync(file, name);
      return name;
    });
    execFileSync(compiler, ['/noconfig', '/nologo', '/unsafe', '/optimize', '/target:winexe', '/platform:anycpu',
      ...refs.map(f => '/reference:' + f), '/out:' + exe, ...sources], options);
    try { execFileSync(exe, ['--probe'], options); }
    catch (error) {
      if (error.status !== 2) throw error;
      fs.rmSync(capture, { force: true });
      return;
    }
    fs.renameSync(exe, capture);
    return fingerprint;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function config(m) {
  const t = m.target;
  if (m.optIn !== true || !Number.isSafeInteger(m.startedAt) || m.startedAt <= 0 ||
      typeof m.sessionId !== 'string' || !m.sessionId || !Number.isSafeInteger(m.laneId) || m.laneId >= 0 ||
      !['app', 'aside'].includes(t?.kind)) return;
  const { name, pid, title, bounds, hwnd, proof } = t;
  if (proof !== undefined && (t.kind !== 'aside' || hwnd !== '0' || typeof proof !== 'string' || !/^[a-f0-9]{32}$/.test(proof))) return;
  const text = (s, limit) => typeof s === 'string' && s.trim() && s.length <= limit && !/[\0\r\n]/.test(s);
  if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)) return;
  if (name !== undefined && (!text(name, 128) || /[\\/:*?"<>|]/.test(name))) return;
  if (title !== undefined && !text(title, 512)) return;
  if (t.kind === 'app' && !pid && !name && !title) return;
  // An Aside window is named by its bounds (and the handle the helper reported for it before), never by a process:
  // the helper itself finds the Aside that started this bridge (agent/window-origin.cs).
  if (t.kind === 'aside' && (!bounds || pid !== undefined || name !== undefined || title !== undefined ||
      (!proof && hwnd !== undefined && (typeof hwnd !== 'string' || !/^[1-9]\d{0,18}$/.test(hwnd))))) return;
  if (bounds !== undefined && (!bounds || !['left', 'top', 'width', 'height'].every(k => Number.isInteger(bounds[k]) && Math.abs(bounds[k]) < 100000)
      || bounds.width < 1 || bounds.height < 1)) return;
  const hint = (v, min, max, fallback) => Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback;
  return { optIn: true, ...(t.kind === 'aside' ? { aside: true, ...(hwnd && { hwnd }), ...(proof && { proof }) } : { pid, name, title }),
    bounds: bounds && [bounds.left, bounds.top, bounds.width, bounds.height],
    fps: hint(m.fps, 1, 30, 5), maxLong: hint(m.maxLong, 320, 3840, 2560), bitrate: hint(m.bitrate, 100000, 8000000, 900000),
    ...(m.stats === true && { stats: true }) };
}

export function annexB(bytes) {
  let key = false, codec, pps = false, slice = false;
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] || bytes[i + 1] || bytes[i + 2] !== 1) continue;
    i += 3;
    const type = bytes[i] & 31;
    if (type === 7 && i + 3 < bytes.length) codec = 'avc1.' + bytes.toString('hex', i + 1, i + 4);
    if (type === 8) pps = true;
    if (type === 5) key = true;
    if (type === 1) slice = true;
  }
  if (key ? !codec || !pps : !slice || codec || pps) throw new Error('Invalid access unit');
  return { key, codec };
}

// Which browser started this bridge, as the helper sees it: 'aside', 'other' (Chrome, Edge…) or 'unknown'. Only
// Aside gets window video; the helper checks again on every start.
export function captureOrigin(exe) {
  try {
    const { origin } = JSON.parse(execFileSync(exe, ['--origin'], { windowsHide: true, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    return ['aside', 'other'].includes(origin) ? origin : 'unknown';
  } catch { return 'unknown'; }
}

export function bindPopup(dir, argv, reply) {
  const args = argv.filter(a => a.startsWith('--parent-window='));
  const handle = args.length === 1 && /^--parent-window=([1-9]\d{0,9})$/.exec(args[0])?.[1];
  if (!handle || Number(handle) > 0xffffffff) return reply(null);
  const child = spawn(windowsLaunchers(dir).capture, ['--bind', handle], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let sent = false, line = '';
  function finish(proof) {
    if (sent) return;
    sent = true;
    reply(typeof proof === 'string' && /^[a-f0-9]{32}$/.test(proof) ? proof : null);
  }
  child.on('error', () => finish(null));
  child.on('close', () => finish(null));
  child.stdout.on('data', data => {
    if (sent) return;
    line += data;
    if (!line.includes('\n')) return;
    try { finish(JSON.parse(line).proof); } catch { finish(null); }
  });
  return child;
}

export function windowCapture(dir, send, launch = spawn, originOf = captureOrigin) {
  const exe = windowsLaunchers(dir).capture;
  const available = fs.existsSync(exe);
  const origin = available ? originOf(exe) : null;
  const streams = new Map();
  let closed = false;

  function onBrowser(m) {
    const { id, op } = m;
    if (closed || m.v !== 1 || typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) return;
    const live = streams.get(id);
    if (live) {
      if (op === 'ack') live.ack(m.seq);
      if (op === 'stop') live.stop(m.endedAt);
      return;
    }
    if (op !== 'start') return;
    const emit = msg => send({ type: 'screen', v: 1, id, ...msg });
    const request = config(m), facts = m.cover === true;
    const unavailable = code => emit({ op: 'ended', reason: 'unavailable', code, endedAt: Date.now() });
    if (!request) return unavailable(m.optIn === true ? 'invalid_request' : 'opt_in_required');
    if (!available) return unavailable('not_installed');
    if (request.aside && origin !== 'aside') return unavailable(origin === 'other' ? 'origin_not_aside' : 'origin_unknown');
    if (streams.size >= 4) return unavailable('busy');
    let child;
    try { child = launch(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch { return unavailable('launch_failed'); }
    let seq = 0, acked = -1, codec, started = false, stopAt, done = false, last = 0;
    let timer = setTimeout(() => finish('unavailable', 'start_timeout'), 10000);
    function finish(reason, code) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      streams.delete(id);
      if (child.exitCode === null && child.pid) child.kill();
      if (!closed) emit({ op: 'ended', reason, code, endedAt: stopAt ?? Date.now() });
    }
    function stop(at) {
      if (stopAt !== undefined) return;
      stopAt = Number.isSafeInteger(at) && at > 0 ? Math.min(Date.now(), at) : Date.now();
      child.stdin.end();
      clearTimeout(timer);
      timer = setTimeout(() => finish('error', 'stop_timeout'), 1800);
    }
    function ack(n) {
      if (stopAt === undefined && n === acked + 1 && n < seq) {
        acked = n;
        child.stdin.write('ack\n');
      }
    }
    function receive(line) {
      if (done) return;
      const r = JSON.parse(line);
      if (r.op === 'ended') return finish(stopAt === undefined ? r.reason : 'stopped', r.code);
      if (r.op === 'started') {
        if (stopAt !== undefined) return;
        started = true;
        return emit({ op: 'started', hwnd: r.hwnd, surface: 'window', app: r.app });
      }
      if (!started) return;
      if (stopAt !== undefined) {
        const at = r.op === 'frame' ? r.ts : r.op === 'gap' || r.op === 'resumed' ? r.startedAt : undefined;
        if (!Number.isSafeInteger(at) || at > stopAt) return;
      }
      // per-stage timings, only when the start asked for them (the benchmark, tests/fixtures/windows-capture.mjs --bench)
      if (r.op === 'stats') {
        if (request.stats) emit({ op: 'stats', ...Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== 'op' && typeof v === 'number' && Number.isFinite(v))) });
        return;
      }
      if (r.op === 'cover') {
        if (facts && stopAt === undefined && typeof r.covered === 'boolean' && Number.isSafeInteger(r.at)) emit({ op: 'cover', covered: r.covered, at: r.at });
        return;
      }
      if (r.op === 'gap' || r.op === 'resumed') {
        if (stopAt === undefined) clearTimeout(timer);
        codec = undefined;
        return emit({ op: r.op, startedAt: r.startedAt, reason: r.reason });
      }
      if (r.op !== 'frame' || !Number.isSafeInteger(r.ts) || r.ts <= last || seq - acked > 4) throw new Error('Unexpected frame');
      if (stopAt === undefined) clearTimeout(timer);
      last = r.ts;
      const bytes = Buffer.from(r.data, 'base64');
      if (bytes.length > maxFrame) throw new Error('Frame too large');
      const unit = annexB(bytes);
      codec = unit.codec || codec;
      if (!codec) throw new Error('Keyframe required');
      const parts = Math.ceil(bytes.length / partSize);
      const frame = { op: 'frame', seq: seq++, ts: r.ts, key: unit.key, codec, w: r.w, h: r.h, parts,
        ...(Number.isSafeInteger(r.changed) && r.changed >= 0 && { changed: r.changed }) };
      for (let part = 0; part < parts; part++) {
        const data = bytes.toString('base64', part * partSize, (part + 1) * partSize);
        if (emit({ ...frame, part, data }) === false) return finish('error', 'delivery_failed');
      }
    }
    streams.set(id, { stop, ack, finish });
    const feed = lineDecoder(receive, Math.ceil(maxFrame / 3) * 4 + 1024);
    child.stdout.on('data', chunk => {
      try { feed(chunk); } catch { finish('error', 'invalid_output'); }
    });
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => finish('error', 'stream_failed'));
    child.on('error', () => finish('error', 'launch_failed'));
    child.on('close', () => finish('error', 'helper_exited'));
    child.stdin.write(JSON.stringify(request) + '\n');
  }
  return { available, origin, onBrowser, close() {
    closed = true;
    for (const s of streams.values()) s.finish('stopped');
  } };
}
