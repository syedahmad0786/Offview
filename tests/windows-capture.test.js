import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { windowCapture, annexB, bindPopup, installCapture } from '../agent/windows-capture.mjs';
import { windowsLaunchers } from '../agent/windows-launcher.mjs';
import { SetupFiles } from '../agent/install-files.mjs';
import { encodeNative, MAX_TO_BROWSER } from '../agent/wire.mjs';
import { LANE } from '../extension/core/screen-lane.js';

test('an update without the optional compiler disables stale capture binaries', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
  const root = process.env.SystemRoot;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (root === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = root;
  });
  t.mock.method(os, 'release', () => '10.0.22631');
  process.env.SystemRoot = dir;
  const { capture } = windowsLaunchers(dir);
  fs.writeFileSync(capture, 'stale');
  assert.equal(installCapture(dir, 'old'), undefined);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(installCapture(dir), undefined);
});

test('staged capture removal preserves rollback, prior backups and changes made after disable', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { capture } = windowsLaunchers(dir);
  const rollback = [];
  const files = new SetupFiles({ files: [], dirs: [] }, rollback);
  fs.writeFileSync(capture, 'prior');
  const record = files.put(capture, 'stale');
  files.put(capture, null);
  assert.equal(fs.existsSync(capture), false);
  rollback.pop()();
  assert.equal(fs.readFileSync(capture, 'utf8'), 'stale');
  fs.rmSync(capture);
  fs.writeFileSync(capture, 'changed');
  assert.throws(() => files.restore(record), /Changed since install/);
  fs.rmSync(capture);
  files.restore(record);
  assert.equal(fs.readFileSync(capture, 'utf8'), 'prior');
});

const idr = Buffer.from('000000010910000000016742c028aa00000168aa0000016589', 'hex');
const delta = Buffer.from('00000001093000000161ff', 'hex');
const start = { type: 'screen', v: 1, id: 'cam-1', op: 'start', optIn: true,
  startedAt: 1700000000000, sessionId: 'session', laneId: -1, target: { kind: 'aside', bounds: { left: 0, top: 0, width: 800, height: 600 } } };

function harness(t, installed = true, origin = 'aside') {
  const dir = fs.mkdtempSync(path.resolve('test-window-'));
  if (installed) fs.writeFileSync(windowsLaunchers(dir).capture, '');
  const messages = [], children = [];
  const screen = windowCapture(dir, m => {
    assert(encodeNative(m).length <= MAX_TO_BROWSER);
    messages.push(m);
  }, (file, args, options) => {
    assert.equal(file, windowsLaunchers(dir).capture);
    assert.deepEqual(args, []);
    assert(options.windowsHide);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      pid: 99, exitCode: null, kill() { this.killed = true; },
      send(o) { this.stdout.write(JSON.stringify(o) + '\n'); },
      frame(ts, bytes) { this.send({ op: 'frame', ts, w: 800, h: 450, data: bytes.toString('base64') }); },
    });
    children.push(child);
    return child;
  }, exe => {
    assert.equal(exe, windowsLaunchers(dir).capture);
    return origin;
  });
  t.after(() => {
    screen.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const post = m => screen.onBrowser({ ...start, ...m });
  return { screen, post, messages, children };
}

test('no binding for unknown, zero, duplicate, overflowing or malformed native parents', () => {
  for (const args of [[], ['0'], ['-1'], ['1', '2'], ['4294967296'], ['1x']]) {
    const replies = [];
    bindPopup('', args.map(s => '--parent-window=' + s), value => replies.push(value));
    assert.deepEqual(replies, [null]);
  }
});

test('only an Aside proof with a legacy-rejecting pin reaches the helper', t => {
  const { post, messages, children } = harness(t);
  const proof = 'b'.repeat(32);
  for (const extra of [{ proof }, { proof, hwnd: '12' }, { proof: '', hwnd: '0' }, { proof, hwnd: '0', kind: 'app', pid: 4 }]) {
    post({ target: { ...start.target, ...extra } });
    assert.equal(messages.at(-1).code, 'invalid_request');
  }
  assert.equal(children.length, 0);
  post({ target: { ...start.target, proof, hwnd: '0' } });
  const request = JSON.parse(children[0].stdin.read());
  assert.deepEqual([request.aside, request.proof, request.hwnd], [true, proof, '0']);
});

test('missing opt-in, ambiguous input and unsupported hosts never start a helper', t => {
  const { post, messages, children } = harness(t);
  for (const optIn of [undefined, false, 'true', 1, {}]) {
    post({ optIn });
    assert.equal(messages.at(-1).code, 'opt_in_required');
  }
  for (const target of [{ kind: 'monitor' }, { kind: 'app' }, { kind: 'app', name: 'C:\\app.exe' },
    { kind: 'app', name: 'A*' }, { kind: 'app', title: '\n' }, { kind: 'app', pid: -1 }, { kind: 'aside', bounds: {} }]) {
    post({ target });
    assert.equal(messages.at(-1).code, 'invalid_request');
  }
  assert.equal(children.length, 0);
  const missing = harness(t, false);
  missing.post({});
  assert.equal(missing.messages[0].code, 'not_installed');
  assert.equal(missing.screen.available, false);
  assert.equal(missing.screen.origin, null);
});

test('an Aside window is asked for by bounds only, never by a process, and only where Aside started the bridge', t => {
  const { post, messages, children, screen } = harness(t);
  assert.equal(screen.origin, 'aside');
  const bounds = { left: 0, top: 0, width: 800, height: 600 };
  for (const target of [{ kind: 'aside' }, { kind: 'aside', bounds, pid: 4 }, { kind: 'aside', bounds, name: 'chrome' },
    { kind: 'aside', bounds, title: 'x' }, { kind: 'aside', bounds, hwnd: 12 }, { kind: 'aside', bounds, hwnd: '0' }, { kind: 'aside', bounds, hwnd: '1e3' }]) {
    post({ target });
    assert.equal(messages.at(-1).code, 'invalid_request', JSON.stringify(target));
  }
  assert.equal(children.length, 0);
  post({ target: { kind: 'aside', bounds, hwnd: '9007199254740993' } });
  const config = JSON.parse(children[0].stdin.read());
  assert.deepEqual([config.aside, config.hwnd, config.bounds, 'pid' in config, 'name' in config, 'title' in config],
    [true, '9007199254740993', [0, 0, 800, 600], false, false, false]);
  for (const [origin, code] of [['other', 'origin_not_aside'], ['unknown', 'origin_unknown']]) {
    const h = harness(t, true, origin);
    h.post({});
    assert.equal(h.messages.at(-1).code, code);
    assert.equal(h.children.length, 0);
    h.post({ id: 'app', target: { kind: 'app', name: 'Fixture' } });
    assert.equal(h.children.length, 1);
  }
});

test('one IDR access unit becomes ordered native slices with the SPS codec and original UTC time', t => {
  const { post, children, messages } = harness(t);
  post({ target: { kind: 'app', name: 'Fixture', pid: 12, title: 'exact' } });
  const c = children[0];
  const config = JSON.parse(c.stdin.read());
  assert.equal(config.optIn, true);
  assert.equal(config.maxLong, 2560);
  assert.equal(config.title, 'exact');
  c.send({ op: 'started', hwnd: '789', app: 'Fixture' });
  const bytes = Buffer.concat([idr, Buffer.alloc(800000, 0xee)]);
  c.frame(start.startedAt + 300, bytes);
  const parts = messages.slice(1);
  assert.equal(parts.length, 3);
  assert.deepEqual(Buffer.concat(parts.map((m, i) => {
    assert.equal(m.part, i);
    assert.equal(m.parts, 3);
    assert.equal(m.codec, 'avc1.42c028');
    assert.equal(m.ts - start.startedAt, 300);
    assert.equal(m.seq, 0);
    assert(m.key);
    assert(Buffer.byteLength(m.data, 'base64') <= 384 * 1024);
    return Buffer.from(m.data, 'base64');
  })), bytes);
  for (const seq of [3, 0, 0]) post({ op: 'ack', seq });
  assert.equal(c.stdin.read().toString(), 'ack\n');
  c.frame(start.startedAt + 310, delta);
  assert.equal(messages.at(-1).codec, 'avc1.42c028');
  assert.equal(messages.at(-1).key, false);
  assert(!JSON.stringify(messages).includes('exact'));
});

test('gap requires a fresh key, malformed or unacknowledged streams fail instead of silently dropping deltas', t => {
  assert.throws(() => annexB(Buffer.from('00000165aa', 'hex')));
  for (const gap of [true, false]) {
    const { post, children, messages } = harness(t);
    post({});
    const c = children[0];
    c.send({ op: 'started', hwnd: '1', app: 'Fixture' });
    c.frame(1, idr);
    if (gap) {
      c.send({ op: 'gap', startedAt: 2, reason: 'minimized' });
      c.send({ op: 'resumed', startedAt: 3 });
      c.frame(3, delta);
    } else {
      for (let i = 2; i <= 5; i++) c.frame(i, delta);
    }
    assert(c.killed);
    assert.equal(messages.at(-1).code, 'invalid_output');
  }
});

test('stop drains only in-range frames, overlapping streams are independent, port loss kills all', t => {
  const { post, children, messages, screen } = harness(t);
  post({});
  post({ id: 'cam-2' });
  const [a, b] = children;
  a.send({ op: 'started', hwnd: '1', app: 'Fixture' });
  post({ op: 'stop', endedAt: start.startedAt + 100 });
  assert(a.stdin.writableEnded);
  a.frame(start.startedAt + 90, idr);
  a.frame(start.startedAt + 110, delta);
  a.send({ op: 'ended', reason: 'stopped' });
  a.emit('close');
  assert.equal(messages.filter(m => m.op === 'frame').length, 1);
  assert.equal(messages.filter(m => m.op === 'ended').length, 1);
  assert.equal(messages.at(-1).endedAt, start.startedAt + 100);
  assert(!b.killed);
  screen.close();
  assert(b.killed);
  post({ id: 'cam-3' });
  assert.equal(children.length, 2);
});

test('cover reports reach only a browser that asked for them; change sizes ride on the frame', t => {
  for (const asked of [true, false]) {
    const { post, children, messages } = harness(t);
    post(asked ? { cover: true } : {});
    const c = children[0];
    assert.ok(!('cover' in JSON.parse(c.stdin.read())));
    c.send({ op: 'cover', covered: true, at: 5 });
    c.send({ op: 'started', hwnd: '1', app: 'Fixture' });
    c.send({ op: 'frame', ts: 10, w: 800, h: 450, changed: 360000, data: idr.toString('base64') });
    c.send({ op: 'cover', covered: true, at: 20 });
    c.send({ op: 'cover', covered: 'no', at: 21 });
    c.send({ op: 'cover', covered: false, at: 'now' });
    c.send({ op: 'frame', ts: 30, w: 800, h: 450, changed: 24, data: delta.toString('base64') });
    c.send({ op: 'frame', ts: 40, w: 800, h: 450, changed: -3, data: delta.toString('base64') });
    post({ op: 'ack', seq: 0 });
    c.send({ op: 'cover', covered: false, at: 50 });
    post({ op: 'stop', endedAt: start.startedAt + 100 });
    c.send({ op: 'cover', covered: true, at: 60 });
    assert.equal(c.killed, undefined);
    assert.deepEqual(messages.filter(m => m.op === 'cover').map(m => [m.covered, m.at, m.id]), asked ? [[true, 20, 'cam-1'], [false, 50, 'cam-1']] : []);
    assert.deepEqual(messages.filter(m => m.op === 'frame').map(m => m.changed), [360000, 24, undefined]);
  }
});

test('window lanes may ask for up to 30 frames a second; more is clamped', t => {
  const { post, children } = harness(t);
  post({ target: { kind: 'aside', bounds: { left: 0, top: 0, width: 800, height: 600 } }, fps: 30, bitrate: 1800000 });
  post({ id: 'second', target: { kind: 'aside', bounds: { left: 0, top: 0, width: 800, height: 600 } }, fps: 60 });
  const [a, b] = children.map(c => JSON.parse(c.stdin.read()));
  assert.deepEqual([a.fps, a.bitrate, b.fps], [30, 1800000, 30]);
});

test('the helper source and the extension agree on the window lane limits', () => {
  const cs = fs.readFileSync(new URL('../agent/window-capture.cs', import.meta.url), 'utf8');
  assert.match(cs, new RegExp(`const int SmallMs = 0, GopFrames = ${LANE.maxNativeGopFrames};`), 'small changes go out at the frame rate');
  assert.match(cs, /if \(width == frame\.ContentSize\.Width && height == rows\) \{/, 'same-size frames take the row path');
  assert.match(cs, /lock \(frames\.counts\) \{/, 'encode timings are read and reset together');
  assert.match(cs, /next = Math\.Max\(next \+ interval, clock\.ElapsedMilliseconds - interval\);/);
  assert.match(cs, /changed <= 1024 && ts - last < SmallMs/);
  assert.equal(LANE.smallChange, 1024);
  assert.match(cs, /const int Noise = 12, MinChanged = 4;/);
  assert.match(cs, /if \(pixel != was && Visible\(pixel, was\)\) changed\+\+;/);
  assert.match(cs, /if \(changed < MinChanged\) changed = 0;/);
  assert.match(cs, /worker = new Thread\(Work\) \{ IsBackground = true \};/);
  const encoder = fs.readFileSync(new URL('../agent/window-encoder.cs', import.meta.url), 'utf8');
  assert.match(encoder, new RegExp(`Config\\(GopSize, ${LANE.maxNativeGopFrames}, 19\\);`));
  assert.match(encoder, /TryConfig\(QualityVsSpeed, 33, 19\);/);
});

test('per-stage timings reach the caller only when the start asked for them, numbers only', t => {
  const { post, children, messages } = harness(t);
  post({ id: 'quiet' });
  post({ id: 'bench', stats: true });
  const [quiet, bench] = children;
  assert.equal(JSON.parse(quiet.stdin.read()).stats, undefined);
  assert.equal(JSON.parse(bench.stdin.read()).stats, true);
  for (const c of children) {
    c.send({ op: 'started', hwnd: '1', app: 'Fixture' });
    c.send({ op: 'stats', ms: 5000, arrived: 140, ackWaits: 0, sent: 120, copyMs: 6.5, encodeMs: 21.25, w: 2560, h: 1398, title: 'SECRET' });
  }
  return new Promise(r => setImmediate(r)).then(() => {
    const stats = messages.filter(m => m.op === 'stats');
    assert.deepEqual(stats, [{ type: 'screen', v: 1, id: 'bench', op: 'stats', ms: 5000, arrived: 140, ackWaits: 0, sent: 120, copyMs: 6.5, encodeMs: 21.25, w: 2560, h: 1398 }]);
  });
});
