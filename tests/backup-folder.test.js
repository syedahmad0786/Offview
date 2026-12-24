// The backup folder on the host side (agent/backup.mjs): names, chunked put and get, and private files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createBackupFolder, checkDir, checkFile, crc32, MAX_GET, backupDir } from '../agent/backup.mjs';
import { checkOwnerOnly } from '../agent/winacl.mjs';
import { crc32 as extensionCrc } from '../extension/core/safe-format.js';

const DIR = 'r-' + 'a'.repeat(64);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'abx-backup-test-'));
const b64 = (b) => Buffer.from(b).toString('base64');
const putAll = (f, dir, file, bytes, chunk = 300000) => {
  let crc = 0;
  for (let o = 0; o < bytes.length || o === 0; o += chunk) {
    const part = bytes.subarray(o, o + chunk);
    crc = crc32(part, crc);
    const r = f.handle({ op: 'put', args: { dir, file, offset: o, data: b64(part) } });
    assert.equal(r.ok, true, r.error);
    if (!bytes.length) break;
  }
  return f.handle({ op: 'commit', args: { dir, file, size: bytes.length, crc } });
};
const getAll = (f, dir, file) => {
  const parts = [];
  for (let o = 0; ;) {
    const r = f.handle({ op: 'get', args: { dir, file, offset: o, length: 10 * 1024 * 1024 } });
    assert.equal(r.ok, true, r.error);
    const b = Buffer.from(r.data, 'base64');
    assert.ok(b.length <= MAX_GET, 'a read never returns more than 512 KB');
    parts.push(b); o += b.length;
    if (o >= r.size) break;
  }
  return Buffer.concat(parts);
};

test('only recording folder and file names are accepted', () => {
  assert.equal(checkDir(DIR), DIR);
  for (const f of ['m.abx', 's-abc123.abx', 's-' + 'z9'.repeat(12) + '.abx']) assert.equal(checkFile(f), f);
  const badDirs = ['..', '../x', '/etc', 'r-' + 'a'.repeat(63), 'r-' + 'A'.repeat(64), 'r-' + 'a'.repeat(64) + '/..', 'C:\\x', '', null, 5, 'r-' + 'g'.repeat(64)];
  for (const d of badDirs) assert.throws(() => checkDir(d), /folder name/, String(d));
  const badFiles = ['../m.abx', 'm.abx/..', '/m.abx', 's-abc.abx', 's-abc123.abx.part', 's-ABC123.abx', 'x.abx', 'j-00000001-00000001.seg', 'm.abx\0', '..\\m.abx', '', undefined];
  for (const f of badFiles) assert.throws(() => checkFile(f), /file name/, String(f));
});

test('every operation refuses a path built from anything else', () => {
  const root = tmp();
  const f = createBackupFolder({ root: path.join(root, 'b') });
  const outside = path.join(root, 'outside.abx');
  fs.writeFileSync(outside, 'secret');
  for (const args of [{ dir: '..', file: 'outside.abx' }, { dir: DIR, file: '../../outside.abx' }, { dir: outside, file: 'm.abx' }, { dir: '../' + DIR, file: 'm.abx' }]) {
    for (const op of ['put', 'get', 'commit', 'stat', 'remove']) {
      const r = f.handle({ op, args: { ...args, offset: 0, data: '', size: 0, crc: 0 } });
      assert.equal(r.ok, false, op + ' ' + JSON.stringify(args));
    }
  }
  assert.equal(f.handle({ op: 'remove', args: { dir: '..' } }).ok, false);
  assert.equal(f.handle({ op: 'nope' }).ok, false);
  assert.equal(f.handle({ op: '__proto__' }).ok, false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'secret');
  assert.equal(fs.existsSync(path.join(root, 'b')), false, 'nothing was created');
});

test('a file put in chunks reads back byte for byte, private, with size and CRC-32 checked', () => {
  const root = path.join(tmp(), 'recording-backups');
  const f = createBackupFolder({ root });
  const bytes = crypto.randomBytes(3 * 1024 * 1024 + 12345);
  const r = putAll(f, DIR, 's-abc123.abx', bytes);
  assert.equal(r.ok, true);
  assert.equal(r.size, bytes.length);
  assert.equal(r.crc, extensionCrc(bytes), 'the host CRC-32 is the extension CRC-32');
  const file = path.join(root, DIR, 's-abc123.abx');
  assert.ok(fs.readFileSync(file).equals(bytes));
  assert.ok(getAll(f, DIR, 's-abc123.abx').equals(bytes));
  assert.equal(fs.existsSync(file + '.part'), false);
  for (const [p, mode] of [[root, 0o700], [path.join(root, DIR), 0o700], [file, 0o600]]) {
    if (process.platform === 'win32') {
      const access = checkOwnerOnly(p);
      assert.ok(access.ok, p + ': ' + access.detail);
    } else assert.equal(fs.statSync(p).mode & 0o777, mode);
  }
  assert.deepEqual(f.handle({ op: 'stat', args: { dir: DIR, file: 's-abc123.abx' } }).crc, extensionCrc(bytes));
  const l = f.handle({ op: 'list' });
  assert.deepEqual(l.dirs, [{ name: DIR, files: [{ name: 's-abc123.abx', size: bytes.length }] }]);
  const i = f.handle({ op: 'info' });
  assert.deepEqual([i.dir, i.recordings, i.bytes], [root, 1, bytes.length]);
});

test('a mismatched commit leaves nothing, and chunks must arrive in order', () => {
  const root = path.join(tmp(), 'b');
  const f = createBackupFolder({ root });
  const bytes = crypto.randomBytes(1000);
  f.handle({ op: 'put', args: { dir: DIR, file: 'm.abx', offset: 0, data: b64(bytes.subarray(0, 500)) } });
  assert.equal(f.handle({ op: 'put', args: { dir: DIR, file: 'm.abx', offset: 600, data: b64(bytes.subarray(600)) } }).ok, false, 'a gap is refused');
  f.handle({ op: 'put', args: { dir: DIR, file: 'm.abx', offset: 500, data: b64(bytes.subarray(500)) } });
  const r = f.handle({ op: 'commit', args: { dir: DIR, file: 'm.abx', size: 1000, crc: (crc32(bytes) + 1) >>> 0 } });
  assert.equal(r.ok, false);
  assert.match(r.error, /does not match/);
  assert.equal(r.size, 1000);
  assert.equal(fs.readdirSync(path.join(root, DIR)).length, 0, 'neither the file nor its .part is left');
  assert.equal(f.handle({ op: 'commit', args: { dir: DIR, file: 'm.abx', size: 0, crc: 0 } }).ok, false, 'nothing to commit');
  const old = fs.readFileSync.bind(fs);
  assert.equal(putAll(f, DIR, 'm.abx', bytes).ok, true);
  assert.ok(old(path.join(root, DIR, 'm.abx')).equals(bytes));
});

test('a new put replaces an older file only once it is whole', () => {
  const root = path.join(tmp(), 'b');
  const f = createBackupFolder({ root });
  const a = crypto.randomBytes(5000), b = crypto.randomBytes(7000);
  putAll(f, DIR, 'm.abx', a);
  f.handle({ op: 'put', args: { dir: DIR, file: 'm.abx', offset: 0, data: b64(b.subarray(0, 100)) } });
  assert.ok(fs.readFileSync(path.join(root, DIR, 'm.abx')).equals(a), 'the old copy stays until the new one is committed');
  assert.equal(f.handle({ op: 'list' }).dirs[0].files.length, 1, 'a .part is never listed');
  putAll(f, DIR, 'm.abx', b);
  assert.ok(fs.readFileSync(path.join(root, DIR, 'm.abx')).equals(b));
});

test('remove deletes one file or the whole recording folder', () => {
  const root = path.join(tmp(), 'b');
  const f = createBackupFolder({ root });
  putAll(f, DIR, 's-aaaaaa.abx', crypto.randomBytes(10));
  putAll(f, DIR, 's-bbbbbb.abx', crypto.randomBytes(10));
  putAll(f, DIR, 'm.abx', crypto.randomBytes(10));
  assert.equal(f.handle({ op: 'remove', args: { dir: DIR, file: 's-aaaaaa.abx' } }).ok, true);
  assert.deepEqual(fs.readdirSync(path.join(root, DIR)).sort(), ['m.abx', 's-bbbbbb.abx']);
  assert.equal(f.handle({ op: 'remove', args: { dir: DIR } }).ok, true);
  assert.equal(fs.existsSync(path.join(root, DIR)), false);
  assert.equal(f.handle({ op: 'remove', args: { dir: DIR } }).ok, true, 'removing what is gone is fine');
  assert.deepEqual(f.handle({ op: 'list' }).dirs, []);
});

test('the folder is under the agent folder, and Windows gets owner-only access lists', () => {
  assert.equal(backupDir('/x/agent'), path.join('/x/agent', 'recording-backups'));
  const root = path.join(tmp(), 'b');
  const restricted = [];
  const f = createBackupFolder({ root, win: true, restrict: (p, o) => restricted.push([path.relative(root, p), !!o?.folder]) });
  putAll(f, DIR, 'm.abx', crypto.randomBytes(10));
  assert.deepEqual(restricted, [['', true], [DIR, true], [path.join(DIR, 'm.abx.part'), false]]);
});
