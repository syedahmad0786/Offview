import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { windowCapture, annexB } from '../agent/windows-capture.mjs';
import { windowsLaunchers } from '../agent/windows-launcher.mjs';
import { encodeNative, MAX_TO_BROWSER } from '../agent/wire.mjs';

const idr = Buffer.from('000000010910000000016742c028aa00000168aa0000016589', 'hex');
const delta = Buffer.from('00000001093000000161ff', 'hex');
const start = { type: 'screen', v: 1, id: 'cam-1', op: 'start', optIn: true,
  startedAt: 1700000000000, sessionId: 'session', laneId: -1, target: { kind: 'aside' } };

function harness(t, installed = true) {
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
  });
  t.after(() => {
    screen.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const post = m => screen.onBrowser({ ...start, ...m });
  return { screen, post, messages, children };
}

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
