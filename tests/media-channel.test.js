import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createFileChannel, putFile, textBase64 } from '../extension/agent/media-channel.js';
import { createMediaStore } from '../agent/media-store.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
// A channel whose sent messages are recorded; acks are given by hand (or automatically with auto).
function harness({ ackMs = 2000, auto = null, sendResult = () => true } = {}) {
  const sent = [];
  let ch;
  const send = (m) => {
    sent.push(m);
    const ok = sendResult(m);
    if (ok && auto) queueMicrotask(() => { const a = auto(m); if (a) ch.onAck(a); });
    return ok;
  };
  ch = createFileChannel(send, { ackMs });
  const ack = (m, extra = {}) => ch.onAck({ type: 'file-ack', xfer: m.xfer, op: m.op, ok: true, ...(m.op === 'chunk' ? { seq: m.seq } : {}), ...extra });
  return { ch, sent, ack };
}
const okAll = (m) => ({ type: 'file-ack', xfer: m.xfer, op: m.op, ok: true, ...(m.op === 'chunk' ? { seq: m.seq } : {}), ...(m.op === 'close' ? { path: '/media/rec/' + m.xfer, bytes: m.bytes, sha256: 'f'.repeat(64) } : {}) });

test('open, chunk and close go out in order, each waiting for its ack, and close returns path, bytes and sha256', async () => {
  const { ch, sent, ack } = harness();
  const opening = ch.open('rec1', 'frames/t000001000-l1-w1280.jpg', 6);
  assert.equal(sent.length, 1);
  const [open] = sent;
  assert.deepEqual({ ...open, xfer: 'x' }, { type: 'file', xfer: 'x', op: 'open', recording: 'rec1', name: 'frames/t000001000-l1-w1280.jpg', size: 6 });
  assert.match(open.xfer, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  ack(open);
  const file = await opening;

  const first = file.chunk('QUJD', 3);
  await tick();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { type: 'file', xfer: open.xfer, op: 'chunk', seq: 0, data: 'QUJD' });
  ack(sent[1]);
  await first;
  const second = file.chunk('REVG', 3);
  assert.deepEqual(sent[2], { type: 'file', xfer: open.xfer, op: 'chunk', seq: 1, data: 'REVG' });
  ack(sent[2]);
  await second;

  const closing = file.close();
  assert.deepEqual(sent[3], { type: 'file', xfer: open.xfer, op: 'close', bytes: 6 });
  ack(sent[3], { path: '/m/rec1/frames/x.jpg', bytes: 6, sha256: 'a'.repeat(64), extra: 'dropped' });
  assert.deepEqual(await closing, { path: '/m/rec1/frames/x.jpg', bytes: 6, sha256: 'a'.repeat(64) });
  assert.equal(sent.length, 4);
  assert.equal(await file.abort(), undefined, 'abort after close sends nothing');
  assert.equal(sent.length, 4);
});

test('open without a safe-integer size sends no size field', async () => {
  const { ch, sent } = harness({ auto: okAll });
  await ch.open('rec1', 'sop.md');
  await ch.open('rec1', 'sop.md', 1.5);
  assert.ok(sent.every((m) => !('size' in m)));
});

test('an ack with the wrong seq, op or xfer is ignored; the right one settles the step', async () => {
  const { ch, sent, ack } = harness({ ackMs: 500 });
  const opening = ch.open('rec1', 'video.mp4');
  ack(sent[0]);
  const file = await opening;
  let settled = false;
  const p = file.chunk('QUJD', 3).then(() => { settled = true; });
  const m = sent[1];
  ch.onAck({ type: 'file-ack', xfer: m.xfer, op: 'chunk', ok: true, seq: 7 });
  ch.onAck({ type: 'file-ack', xfer: m.xfer, op: 'close', ok: true });
  ch.onAck({ type: 'file-ack', xfer: crypto.randomUUID(), op: 'chunk', ok: true, seq: 0 });
  ch.onAck(null);
  ch.onAck(undefined);
  ch.onAck({ type: 'file-ack', xfer: m.xfer, op: 'chunk', ok: false, seq: 3, error: 'wrong seq' });
  await tick();
  assert.equal(settled, false);
  ack(m);
  await p;
  assert.equal(settled, true);
});

test('an ack with ok false rejects with the bridge message, cut to 200 characters', async () => {
  const { ch, sent } = harness();
  const opening = ch.open('rec1', 'video.mp4');
  ch.onAck({ type: 'file-ack', xfer: sent[0].xfer, op: 'open', ok: false, error: 'E'.repeat(500) });
  await assert.rejects(opening, (e) => e instanceof Error && e.message === 'E'.repeat(200));
  const second = ch.open('rec1', 'video.mp4');
  ch.onAck({ type: 'file-ack', xfer: sent[1].xfer, op: 'open', ok: false });
  await assert.rejects(second, /The bridge refused the file\./);
});

test('no ack within ackMs rejects, and a late ack is then ignored', async () => {
  const { ch, sent, ack } = harness({ ackMs: 20 });
  const t0 = Date.now();
  await assert.rejects(ch.open('rec1', 'video.mp4'), /did not confirm the file in time/);
  assert.ok(Date.now() - t0 >= 15);
  ack(sent[0]);
});

test('reset() rejects every waiting step with the disconnect error', async () => {
  const { ch } = harness({ ackMs: 5000 });
  const a = ch.open('rec1', 'video.mp4');
  const b = ch.open('rec2', 'sop.md');
  ch.reset();
  await assert.rejects(a, /The native bridge disconnected\./);
  await assert.rejects(b, /The native bridge disconnected\./);
  ch.reset();
});

test('send returning false rejects at once with the "not connected" error and leaves nothing waiting', async () => {
  const { ch, sent } = harness({ sendResult: () => false, ackMs: 5000 });
  await assert.rejects(ch.open('rec1', 'video.mp4'), /The native bridge is not connected\./);
  assert.equal(sent.length, 1);
  const { ch: later, sent: s2 } = harness({ sendResult: (m) => m.op !== 'chunk', auto: okAll });
  const file = await later.open('rec1', 'video.mp4');
  await assert.rejects(file.chunk('QUJD', 3), /not connected/);
  assert.equal(s2.length, 2);
});

test('the connected option is exposed as given, defaulting to true', () => {
  assert.equal(createFileChannel(() => true).connected(), true);
  let on = false;
  const ch = createFileChannel(() => true, { connected: () => on });
  assert.equal(ch.connected(), false);
  on = true;
  assert.equal(ch.connected(), true);
});

test('textBase64 encodes UTF-8 and counts bytes, not characters', () => {
  assert.deepEqual(textBase64(''), { data: '', bytes: 0 });
  assert.deepEqual(textBase64('abc'), { data: 'YWJj', bytes: 3 });
  const s = 'Café ✓ — 日本';
  const r = textBase64(s);
  assert.equal(r.bytes, Buffer.byteLength(s));
  assert.equal(Buffer.from(r.data, 'base64').toString('utf8'), s);
  const big = 'x'.repeat(100000) + 'é';
  assert.equal(Buffer.from(textBase64(big).data, 'base64').toString('utf8'), big);
});

const PIECE = 349524;
async function putWithFake(buf) {
  const { ch, sent } = harness({ auto: okAll });
  const data = buf.toString('base64');
  const res = await putFile(ch, 'rec1', 'video.mp4', data, buf.length);
  return { res, sent, data };
}

test('putFile splits base64 on multiples of 4 characters and reports the right byte count', async () => {
  for (const n of [0, 1, 2, 3, 262143, 262144, 262145, 600000]) {
    const buf = crypto.randomBytes(n);
    const { res, sent, data } = await putWithFake(buf);
    const chunks = sent.filter((m) => m.op === 'chunk');
    assert.equal(sent[0].op, 'open');
    assert.equal(sent[0].size, n);
    assert.equal(sent.at(-1).op, 'close');
    assert.equal(sent.at(-1).bytes, n, n + ' bytes reported on close');
    assert.equal(res.bytes, n);
    assert.equal(chunks.length, Math.ceil(data.length / PIECE), n + ' bytes in ' + chunks.length + ' pieces');
    chunks.forEach((c, i) => {
      assert.equal(c.seq, i);
      assert.equal(c.data.length % 4, 0, 'piece ' + i + ' is a multiple of 4 characters');
      if (i < chunks.length - 1) assert.equal(c.data.length, PIECE);
    });
    assert.equal(chunks.map((c) => c.data).join(''), data);
    assert.ok(Buffer.concat(chunks.map((c) => Buffer.from(c.data, 'base64'))).equals(buf));
  }
});

test('putFile aborts the transfer when a chunk fails, and rethrows', async () => {
  const sent = [];
  let ch;
  ch = createFileChannel((m) => {
    sent.push(m);
    queueMicrotask(() => ch.onAck(m.op === 'chunk' && m.seq === 1
      ? { xfer: m.xfer, op: 'chunk', seq: 1, ok: false, error: 'The disk is full' }
      : { xfer: m.xfer, op: m.op, ok: true, ...(m.op === 'chunk' ? { seq: m.seq } : {}) }));
    return true;
  }, { ackMs: 2000 });
  const buf = crypto.randomBytes(600000);
  await assert.rejects(putFile(ch, 'rec1', 'video.mp4', buf.toString('base64'), buf.length), /The disk is full/);
  assert.deepEqual(sent.map((m) => m.op + (m.op === 'chunk' ? m.seq : '')), ['open', 'chunk0', 'chunk1', 'abort']);
});

test('putFile aborts when close fails, and an abort the bridge never answers does not hang', async () => {
  const sent = [];
  let ch;
  ch = createFileChannel((m) => {
    sent.push(m);
    if (m.op !== 'abort') queueMicrotask(() => ch.onAck(m.op === 'close' ? { xfer: m.xfer, op: 'close', ok: false, error: 'Byte count does not match' } : { xfer: m.xfer, op: m.op, ok: true, ...(m.op === 'chunk' ? { seq: m.seq } : {}) }));
    return true;
  }, { ackMs: 30 });
  await assert.rejects(putFile(ch, 'rec1', 'sop.md', 'YWJj', 3), /Byte count does not match/);
  assert.deepEqual(sent.map((m) => m.op), ['open', 'chunk', 'close']);
  const failed = [];
  let ch2;
  ch2 = createFileChannel((m) => {
    failed.push(m);
    if (m.op !== 'abort') queueMicrotask(() => ch2.onAck(m.op === 'chunk' ? { xfer: m.xfer, op: 'chunk', seq: m.seq, ok: false, error: 'Invalid chunk data' } : { xfer: m.xfer, op: m.op, ok: true }));
    return true;
  }, { ackMs: 30 });
  await assert.rejects(putFile(ch2, 'rec1', 'sop.md', 'YWJj', 3), /Invalid chunk data/);
  assert.deepEqual(failed.map((m) => m.op), ['open', 'chunk', 'abort']);
});

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ovx-media-channel-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

test('integration: the channel talks to the real media store and a 600000-byte file lands intact', async () => {
  const root = path.join(base, 'media');
  const store = createMediaStore({ root, agentDir: path.join(base, 'agent') });
  after(() => store.abortAll());
  const toHost = [], toBrowser = [];
  let ch;
  // Messages cross both ways asynchronously, as over the native port.
  ch = createFileChannel((m) => {
    toHost.push(m);
    setImmediate(() => store.onBrowser(JSON.parse(JSON.stringify(m)), (reply) => { toBrowser.push(reply); setImmediate(() => ch.onAck(JSON.parse(JSON.stringify(reply)))); }));
    return true;
  }, { ackMs: 5000 });
  const buf = crypto.randomBytes(600000);
  const res = await putFile(ch, 'rec-1', 'video-edit-2.mp4', buf.toString('base64'), buf.length);
  const want = path.join(root, 'rec-1', 'video-edit-2.mp4');
  assert.equal(fs.realpathSync(res.path), fs.realpathSync(want));
  assert.equal(res.bytes, 600000);
  assert.equal(res.sha256, crypto.createHash('sha256').update(buf).digest('hex'));
  assert.ok(fs.readFileSync(want).equals(buf));
  assert.deepEqual(toHost.map((m) => m.op), ['open', 'chunk', 'chunk', 'chunk', 'close']);
  assert.ok(toBrowser.every((r) => r.type === 'file-ack' && r.ok === true));
  assert.equal(store.open(), 0);
  assert.deepEqual(fs.readdirSync(path.join(root, 'rec-1')), ['video-edit-2.mp4'], 'no .part file is left');

  const text = textBase64('# SOP\n\nStep 1: café\n');
  const sop = await putFile(ch, 'rec-1', 'sop.md', text.data, text.bytes);
  assert.equal(fs.readFileSync(sop.path, 'utf8'), '# SOP\n\nStep 1: café\n');
  assert.equal(sop.bytes, text.bytes);

  await assert.rejects(putFile(ch, 'rec-1', '../escape.mp4', 'YWJj', 3), /Invalid file name/);
  assert.equal(fs.existsSync(path.join(root, 'escape.mp4')), false);
});
