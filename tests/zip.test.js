// The SOP zip is streamed from Blob parts (screenshots stay Blobs); it must be byte-identical to the
// in-memory writer and readable by a standard unzip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeZip, makeZipBlob, blobEntry, crc32 } from '../extension/core/zip.js';

const now = new Date(2026, 11, 9, 12, 0, 0);
const png = new Uint8Array(70000).map((_, i) => (i * 31) & 0xff);
const png2 = new Uint8Array(1234).map((_, i) => (i * 7) & 0xff);

test('makeZipBlob with Blob entries equals makeZip with bytes', async () => {
  const a = makeZip([{ name: 'sop.md', data: '# Hi\n' }, { name: 'images/step-01.png', data: png }, { name: 'images/step-02.png', data: png2 }], now);
  const entries = [await blobEntry('images/step-01.png', new Blob([png])), await blobEntry('images/step-02.png', new Blob([png2]))];
  assert.equal(entries[0].crc, crc32(png));
  assert.equal(entries[0].size, png.length);
  const b = makeZipBlob([{ name: 'sop.md', data: '# Hi\n' }, ...entries], now);
  assert.equal(b.type, 'application/zip');
  assert.deepEqual(new Uint8Array(await b.arrayBuffer()), a);
});

test('a Blob entry without crc or size is refused', () => {
  assert.throws(() => makeZipBlob([{ name: 'x.png', data: new Blob([png2]) }], now), /without size or crc/);
});

test('a large blob is checksummed without reading it into one buffer', async () => {
  const bytes = new Uint8Array(5 << 20);
  bytes.set([1, 2, 3], bytes.length - 3);
  const blob = new Blob([bytes]);
  Object.defineProperty(blob, 'arrayBuffer', { value: () => assert.fail('read entire blob') });
  const entry = await blobEntry('large-video.mp4', blob);
  assert.equal(entry.size, bytes.length);
  assert.equal(entry.crc, crc32(bytes));
});

test('the streamed zip unpacks with unzip', async (t) => {
  let has = true;
  try { execFileSync('unzip', ['-v'], { stdio: 'ignore' }); } catch (e) { has = false; }
  if (!has) return t.skip('unzip not installed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-zip-'));
  const b = makeZipBlob([{ name: 'sop.md', data: '# Steps\n' }, await blobEntry('images/step-01.png', new Blob([png]))], now);
  const f = path.join(dir, 'sop.zip');
  fs.writeFileSync(f, Buffer.from(await b.arrayBuffer()));
  const out = execFileSync('unzip', ['-t', f], { encoding: 'utf8' });
  assert.match(out, /No errors detected/);
  execFileSync('unzip', ['-o', '-q', f, '-d', dir]);
  assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(dir, 'images/step-01.png'))), png);
});
