import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createMediaStore, mediaRoot, insideMediaRoot, MEDIA_NAME, RECORDING_ID } from '../agent/media-store.mjs';
import { checkOwnerOnly } from '../agent/winacl.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ovx-media-'));
const WIN = process.platform === 'win32';
let n = 0;
const fresh = () => path.join(base, 'case' + n++);
const uuid = () => crypto.randomUUID();
const stores = [];
after(() => {
  for (const s of stores) s.abortAll();
  fs.rmSync(base, { recursive: true, force: true });
});

function harness(opts = {}) {
  const root = opts.root || path.join(fresh(), 'media');
  const agentDir = opts.agentDir || path.join(base, 'agent');
  const store = createMediaStore({ agentDir, ...opts, root });
  stores.push(store);
  const call = (m) => { let r; store.onBrowser({ type: 'file', ...m }, (x) => { r = x; }); return r; };
  const put = (recording, name, buffers, xfer = uuid()) => {
    const o = call({ xfer, op: 'open', recording, name });
    if (!o.ok) return o;
    let bytes = 0;
    for (let i = 0; i < buffers.length; i++) {
      const c = call({ xfer, op: 'chunk', seq: i, data: buffers[i].toString('base64') });
      if (!c.ok) return c;
      bytes += buffers[i].length;
    }
    return call({ xfer, op: 'close', bytes });
  };
  return { root, store, call, put };
}
const parts = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.part'));

test('the first open protects the media folder before any bytes arrive, even for an aborted transfer', () => {
  const { root, call } = harness();
  const xfer = uuid();
  const opened = call({ xfer, op: 'open', recording: 'r', name: 'a.md' });
  assert.equal(opened.ok, true, opened.error);
  if (WIN) assert.ok(checkOwnerOnly(root).ok);
  else {
    const st = fs.statSync(root);
    assert.equal(st.uid, process.getuid());
    assert.equal(st.mode & 0o777, 0o700);
  }
  assert.equal(call({ xfer, op: 'abort' }).ok, true);
  assert.deepEqual(fs.readdirSync(path.join(root, 'r')), []);
});

test('a file written in three chunks lands with its size and SHA-256, private, next to a .gitignore', () => {
  const { root, put, store } = harness();
  const bufs = [crypto.randomBytes(1000), crypto.randomBytes(2001), crypto.randomBytes(7)];
  const r = put('rec-1', 'video.mp4', bufs);
  const want = Buffer.concat(bufs);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.type, 'file-ack');
  assert.equal(r.op, 'close');
  assert.equal(r.path, path.join(root, 'rec-1', 'video.mp4'));
  assert.equal(r.bytes, want.length);
  assert.equal(r.sha256, crypto.createHash('sha256').update(want).digest('hex'));
  assert.deepEqual(fs.readFileSync(r.path), want);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), '*\n');
  assert.equal(store.open(), 0);
  assert.deepEqual(parts(root), []);
  if (!WIN) {
    assert.equal(fs.statSync(r.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(root, 'rec-1')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  }
  const f = put('rec-1', 'frames/t000015000-l1-w1280.jpg', [Buffer.from('jpeg')]);
  assert.equal(f.path, path.join(root, 'rec-1', 'frames', 't000015000-l1-w1280.jpg'));
  if (!WIN) assert.equal(fs.statSync(path.dirname(f.path)).mode & 0o777, 0o700);
});

test('acks carry op and seq', () => {
  const { call } = harness();
  const xfer = uuid();
  assert.deepEqual(call({ xfer, op: 'open', recording: 'r', name: 'sop.md' }), { type: 'file-ack', xfer, op: 'open', ok: true });
  assert.deepEqual(call({ xfer, op: 'chunk', seq: 0, data: 'aGk=' }), { type: 'file-ack', xfer, op: 'chunk', ok: true, seq: 0 });
  assert.deepEqual(call({ xfer, op: 'abort' }), { type: 'file-ack', xfer, op: 'abort', ok: true });
});

test('a stable name replaces the old file atomically', () => {
  const { put } = harness();
  const a = put('r', 'timeline.json', [Buffer.from('{"v":1}')]);
  const before = fs.statSync(a.path).ino;
  const b = put('r', 'timeline.json', [Buffer.from('{"v":2,"x":true}')]);
  assert.equal(b.ok, true, b.error);
  assert.equal(b.path, a.path);
  assert.equal(fs.readFileSync(b.path, 'utf8'), '{"v":2,"x":true}');
  if (!WIN) assert.notEqual(fs.statSync(b.path).ino, before);
  assert.deepEqual(fs.readdirSync(path.dirname(b.path)), ['timeline.json']);
});

test('the name grammar is closed', () => {
  for (const ok of ['video.mp4', 'video-edit-3.json', 'sop.md', 'edit-3.otio', 'frames/t1.jpg', 'sheets/s-0-1-12.jpg', 'x.png']) assert.ok(MEDIA_NAME.test(ok), ok);
  for (const bad of ['../a.mp4', 'frames/../a.jpg', 'a.exe', 'x/y/z.jpg', 'frames\\a.jpg', '.hidden.md', 'a..mp4', 'other/a.jpg', '/a.jpg', 'frames/', 'a.mp4.part', 'A.MP4', 'a'.repeat(101) + '.md']) assert.ok(!MEDIA_NAME.test(bad), bad);
  for (const ok of ['rec-1', 'a', 'A.b_c-d', 'x'.repeat(64)]) assert.ok(RECORDING_ID.test(ok), ok);
  for (const bad of ['../x', 'a/b', '.', '..', 'a..b', '', '-a', 'x'.repeat(65), 'a\\b']) assert.ok(!RECORDING_ID.test(bad), bad);
});

test('open refuses bad transfer ids, recording ids and names, and writes nothing', () => {
  const { root, call } = harness();
  for (const xfer of ['nope', 'A0000000-0000-4000-8000-000000000000', '00000000-0000-1000-8000-000000000000', 42, undefined]) {
    const r = call({ xfer, op: 'open', recording: 'r', name: 'a.md' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'Invalid transfer id');
  }
  for (const recording of ['../x', 'a/b', '.', '..', '', 7]) {
    const r = call({ xfer: uuid(), op: 'open', recording, name: 'a.md' });
    assert.deepEqual([r.ok, r.error], [false, 'Invalid recording id'], String(recording));
  }
  for (const name of ['../a.mp4', 'frames/../a.jpg', 'a.exe', 'x/y/z.jpg', 'frames\\a.jpg', null]) {
    const r = call({ xfer: uuid(), op: 'open', recording: 'r', name });
    assert.deepEqual([r.ok, r.error], [false, 'Invalid file name'], String(name));
  }
  assert.equal(call({ xfer: uuid(), op: 'rename', recording: 'r', name: 'a.md' }).error, 'Unknown file operation');
  assert.equal(fs.existsSync(root), false);
});

test('chunks must arrive in order with honest base64, and close must name the byte count', () => {
  const { root, call, store } = harness();
  let xfer = uuid();
  call({ xfer, op: 'open', recording: 'r', name: 'a.json' });
  assert.equal(call({ xfer, op: 'chunk', seq: 0, data: 'YQ==' }).ok, true);
  const skip = call({ xfer, op: 'chunk', seq: 2, data: 'YQ==' });
  assert.deepEqual([skip.ok, skip.seq, skip.error], [false, 2, 'Out of order chunk']);
  assert.equal(store.open(), 0);
  assert.deepEqual(parts(root), []);
  assert.equal(call({ xfer, op: 'chunk', seq: 1, data: 'YQ==' }).error, 'No such transfer');
  assert.equal(call({ xfer, op: 'close', bytes: 1 }).error, 'No such transfer');

  for (const data of ['YQ', 'Y!==', 'YQ==YQ==', '@@@@', 5, null, 'A'.repeat(1500004)]) {
    xfer = uuid();
    call({ xfer, op: 'open', recording: 'r', name: 'a.json' });
    const r = call({ xfer, op: 'chunk', seq: 0, data });
    assert.deepEqual([r.ok, r.error], [false, 'Invalid chunk data'], String(data).slice(0, 20));
  }
  xfer = uuid();
  call({ xfer, op: 'open', recording: 'r', name: 'a.json' });
  assert.equal(call({ xfer, op: 'chunk', seq: '0', data: 'YQ==' }).error, 'Out of order chunk');

  xfer = uuid();
  call({ xfer, op: 'open', recording: 'r', name: 'a.json' });
  call({ xfer, op: 'chunk', seq: 0, data: 'YWJj' });
  const c = call({ xfer, op: 'close', bytes: 4 });
  assert.deepEqual([c.ok, c.error], [false, 'Byte count does not match']);
  assert.equal(fs.existsSync(path.join(root, 'r', 'a.json')), false);
  assert.deepEqual(parts(root), []);
  assert.equal(store.open(), 0);
});

test('a file over maxFileBytes is refused, at open by size and while streaming', () => {
  const { root, call, store } = harness({ maxFileBytes: 10 });
  assert.equal(call({ xfer: uuid(), op: 'open', recording: 'r', name: 'v.mp4', size: 11 }).error, 'The file is too large');
  const xfer = uuid();
  assert.equal(call({ xfer, op: 'open', recording: 'r', name: 'v.mp4', size: 10 }).ok, true);
  assert.equal(call({ xfer, op: 'chunk', seq: 0, data: Buffer.alloc(8).toString('base64') }).ok, true);
  const r = call({ xfer, op: 'chunk', seq: 1, data: Buffer.alloc(3).toString('base64') });
  assert.deepEqual([r.ok, r.seq, r.error], [false, 1, 'The file is too large']);
  assert.equal(store.open(), 0);
  assert.deepEqual(parts(root), []);
});

test('no more than maxOpen transfers at once, and a duplicate open fails', () => {
  const { call, store } = harness({ maxOpen: 2 });
  const a = uuid();
  assert.equal(call({ xfer: a, op: 'open', recording: 'r', name: 'a.md' }).ok, true);
  assert.equal(call({ xfer: uuid(), op: 'open', recording: 'r', name: 'b.md' }).ok, true);
  assert.equal(call({ xfer: uuid(), op: 'open', recording: 'r', name: 'c.md' }).error, 'Too many open transfers');
  assert.equal(store.open(), 2);
  assert.equal(call({ xfer: a, op: 'open', recording: 'r', name: 'a.md' }).error, 'Transfer is already open');
  assert.equal(store.open(), 1);
  store.abortAll();
});

test('symlinked recording or subfolder and a non-file target are refused', { skip: WIN && 'symlinks need privileges on Windows' }, () => {
  const { root, call, put } = harness();
  const outside = path.join(fresh(), 'outside');
  fs.mkdirSync(outside, { recursive: true });
  assert.equal(put('ok', 'a.md', [Buffer.from('x')]).ok, true);
  fs.symlinkSync(outside, path.join(root, 'linked'));
  let r = call({ xfer: uuid(), op: 'open', recording: 'linked', name: 'a.md' });
  assert.deepEqual([r.ok, r.error], [false, 'The media folder is not usable']);
  fs.symlinkSync(outside, path.join(root, 'ok', 'frames'));
  r = call({ xfer: uuid(), op: 'open', recording: 'ok', name: 'frames/a.jpg' });
  assert.equal(r.ok, false);
  fs.mkdirSync(path.join(root, 'ok', 'b.md'));
  r = call({ xfer: uuid(), op: 'open', recording: 'ok', name: 'b.md' });
  assert.deepEqual([r.ok, r.error], [false, 'The target exists and is not a regular file']);
  fs.symlinkSync(path.join(outside, 'c.md'), path.join(root, 'ok', 'c.md'));
  assert.equal(call({ xfer: uuid(), op: 'open', recording: 'ok', name: 'c.md' }).ok, false);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a media folder inside the agent folder is refused', () => {
  const agentDir = path.join(fresh(), 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  for (const root of [agentDir, path.join(agentDir, 'media')]) {
    const { call } = harness({ agentDir, root });
    const r = call({ xfer: uuid(), op: 'open', recording: 'r', name: 'a.md' });
    assert.deepEqual([r.ok, r.error], [false, 'The media folder cannot be inside the Offview agent folder']);
  }
  assert.deepEqual(fs.readdirSync(agentDir), []);
});

test('on Windows the new media folder is restricted once, and a failed restriction fails closed', () => {
  const calls = [];
  const { root, put } = harness({ win: true, restrict: (p, o) => calls.push([p, o]) });
  assert.equal(put('r', 'a.md', [Buffer.from('x')]).ok, true);
  assert.equal(put('r', 'b.md', [Buffer.from('y')]).ok, true);
  assert.deepEqual(calls, [[root, { folder: true }]]);
  const bad = harness({ win: true, restrict: () => { throw new Error('denied'); } });
  const r = bad.call({ xfer: uuid(), op: 'open', recording: 'r', name: 'a.md' });
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(bad.root), false);
});

test('abort removes the temp file', () => {
  const { root, call, store } = harness();
  const xfer = uuid();
  call({ xfer, op: 'open', recording: 'r', name: 'v.mp4' });
  call({ xfer, op: 'chunk', seq: 0, data: 'YWJj' });
  assert.deepEqual(parts(root), [path.join('r', 'v.mp4.' + xfer + '.part')]);
  assert.deepEqual(call({ xfer, op: 'abort' }), { type: 'file-ack', xfer, op: 'abort', ok: true });
  assert.deepEqual(parts(root), []);
  assert.equal(fs.existsSync(path.join(root, 'r', 'v.mp4')), false);
  assert.equal(store.open(), 0);
});

test('eviction deletes the oldest files first, keeps the new one and removes emptied folders', () => {
  const { root, put } = harness({ maxTotalBytes: 250 });
  const kb = (c) => [Buffer.alloc(100, c)];
  put('old', 'frames/a.jpg', kb(1));
  put('mid', 'b.json', kb(2));
  const t = Date.now() / 1000;
  fs.utimesSync(path.join(root, 'old', 'frames', 'a.jpg'), t - 300, t - 300);
  fs.utimesSync(path.join(root, 'mid', 'b.json'), t - 200, t - 200);
  const r = put('new', 'c.md', kb(3));
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(path.join(root, 'old')), false);
  assert.equal(fs.existsSync(path.join(root, 'mid', 'b.json')), true);
  assert.equal(fs.existsSync(r.path), true);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), true);
  fs.utimesSync(r.path, t - 1000, t - 1000);
  const big = put('new', 'big.mp4', [Buffer.alloc(400)]);
  assert.equal(big.ok, true);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.gitignore', 'new']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'new')), ['big.mp4']);
});

test('eviction ignores temp files of open transfers', () => {
  const { root, call, put } = harness({ maxTotalBytes: 150 });
  const xfer = uuid();
  call({ xfer, op: 'open', recording: 'r', name: 'v.mp4' });
  call({ xfer, op: 'chunk', seq: 0, data: Buffer.alloc(300).toString('base64') });
  assert.equal(put('r', 'a.md', [Buffer.alloc(100)]).ok, true);
  assert.equal(put('r', 'b.md', [Buffer.alloc(40)]).ok, true);
  assert.equal(call({ xfer, op: 'close', bytes: 300 }).ok, true);
  assert.deepEqual(fs.readdirSync(path.join(root, 'r')).sort(), ['v.mp4']);
});

test('a transfer idle for idleMs is aborted on the next message', () => {
  let clock = 1000;
  const { root, call, store } = harness({ idleMs: 500, now: () => clock });
  const a = uuid();
  const b = uuid();
  call({ xfer: a, op: 'open', recording: 'r', name: 'a.md' });
  clock += 300;
  call({ xfer: b, op: 'open', recording: 'r', name: 'b.md' });
  clock += 300;
  assert.equal(call({ xfer: b, op: 'chunk', seq: 0, data: 'YQ==' }).ok, true);
  assert.equal(store.open(), 1);
  assert.equal(call({ xfer: a, op: 'chunk', seq: 0, data: 'YQ==' }).error, 'No such transfer');
  clock += 501;
  assert.equal(call({ xfer: b, op: 'close', bytes: 1 }).error, 'No such transfer');
  assert.equal(store.open(), 0);
  assert.deepEqual(parts(root), []);
});

test('abortAll leaves no temp files and onBrowser never throws', () => {
  const { root, call, store } = harness();
  for (let i = 0; i < 3; i++) {
    const xfer = uuid();
    call({ xfer, op: 'open', recording: 'r' + i, name: 'v.mp4' });
    call({ xfer, op: 'chunk', seq: 0, data: 'YWJj' });
  }
  assert.equal(parts(root).length, 3);
  store.abortAll();
  assert.equal(store.open(), 0);
  assert.deepEqual(parts(root), []);
  assert.doesNotThrow(() => store.onBrowser(null, () => {}));
  assert.doesNotThrow(() => store.onBrowser({ type: 'file', xfer: uuid(), op: 'open', recording: 'r', name: 'a.md' }, () => { throw new Error('port closed'); }));
  assert.doesNotThrow(() => store.onBrowser({ type: 'file', xfer: uuid(), op: 'close', get bytes() { throw new Error('x'); } }, () => {}));
  store.abortAll();
  assert.deepEqual(parts(root), []);
});

test('insideMediaRoot accepts only real paths strictly inside the root', () => {
  const root = path.join(fresh(), 'media');
  fs.mkdirSync(path.join(root, 'r', 'frames'), { recursive: true });
  fs.writeFileSync(path.join(root, 'r', 'frames', 'a.jpg'), 'x');
  assert.equal(insideMediaRoot(path.join(root, 'r', 'frames', 'a.jpg'), root), true);
  assert.equal(insideMediaRoot(path.join(root, 'r', 'missing.jpg'), root), true);
  assert.equal(insideMediaRoot(root, root), false);
  assert.equal(insideMediaRoot(path.join(root, '..', 'x.jpg'), root), false);
  assert.equal(insideMediaRoot(path.join(root, 'r', '..', '..', 'media2', 'x.jpg'), root), false);
  assert.equal(insideMediaRoot(path.join(path.dirname(root), 'media-other', 'a.jpg'), root), false);
  if (!WIN) {
    const outside = path.join(fresh(), 'secret');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'k.jpg'), 'k');
    fs.symlinkSync(outside, path.join(root, 'r', 'escape'));
    fs.symlinkSync(path.join(outside, 'k.jpg'), path.join(root, 'r', 'k.jpg'));
    assert.equal(insideMediaRoot(path.join(root, 'r', 'escape', 'k.jpg'), root), false);
    assert.equal(insideMediaRoot(path.join(root, 'r', 'k.jpg'), root), false);
    const alias = path.join(fresh(), 'alias');
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(root, alias);
    assert.equal(insideMediaRoot(path.join(alias, 'r', 'frames', 'a.jpg'), root), true);
    assert.equal(insideMediaRoot(path.join(root, 'r', 'frames', 'a.jpg'), alias), true);
  }
});

test('mediaRoot prefers OFFVIEW_MEDIA_DIR, then media inside OFFVIEW_EXPORT_DIR, then ~/Offview exports/media', () => {
  assert.equal(mediaRoot({ OFFVIEW_MEDIA_DIR: 'm', OFFVIEW_EXPORT_DIR: '/e' }), path.resolve('m'));
  assert.equal(mediaRoot({ OFFVIEW_EXPORT_DIR: 'e' }), path.join(path.resolve('e'), 'media'));
  assert.equal(mediaRoot({}), path.join(os.homedir(), 'Offview exports', 'media'));
  assert.equal(mediaRoot({ OFFVIEW_MEDIA_DIR: '' }), path.join(os.homedir(), 'Offview exports', 'media'));
});
