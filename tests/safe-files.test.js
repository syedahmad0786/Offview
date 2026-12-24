import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAGIC, encodeRecord, memoryReader, scan } from '../extension/core/safe-format.js';
import { openFile } from '../extension/safe/files.js';

const join = (parts) => new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))));
// A directory with one file in it, counting how often the file is read.
function folder(bytes) {
  const count = { reads: 0 };
  const file = { size: bytes.length, slice: (from, to) => ({ async arrayBuffer() { count.reads++; return bytes.slice(from, to).buffer; } }) };
  return { count, dir: { async getFileHandle() { return { getFile: async () => file }; } } };
}
const bytes = Uint8Array.from({ length: 2_500_000 }, (_, i) => (i * 31 + (i >> 9)) & 255);

test('a file gives the bytes that are in it, wherever and in whatever order they are read', async () => {
  const { dir } = folder(bytes);
  const file = await openFile(dir, 'f');
  assert.equal(file.size, bytes.length);
  const MB = 1024 * 1024;
  for (const [offset, length] of [[0, 8], [8, 12], [MB - 4, 8], [MB, 5], [10, 3], [2 * MB - 1, 2], [0, 2 * MB], [bytes.length - 3, 10], [bytes.length, 5], [500, 0]]) {
    assert.deepEqual(await file.read(offset, length), bytes.slice(offset, offset + length), `${length} at ${offset}`);
  }
});

test('reads at the same time do not get each other\'s bytes, and a caller may change what it was given', async () => {
  const { dir } = folder(bytes);
  const file = await openFile(dir, 'f');
  const at = [0, 2_000_000, 40, 1_500_000, 2_000_100];
  const got = await Promise.all(at.map((offset) => file.read(offset, 50)));
  got.forEach((part, i) => assert.deepEqual(part, bytes.slice(at[i], at[i] + 50)));
  got[4].fill(0);
  assert.deepEqual(await file.read(at[4], 50), bytes.slice(at[4], at[4] + 50));
});

test('checking a recording of many small records reads the file a few times, not once for each record', async () => {
  const records = Array.from({ length: 5000 }, (_, i) => encodeRecord({ t: 'chunk', v: { seq: i } }, new Uint8Array(300).fill(i)));
  const whole = join([MAGIC, ...records.flat(), ...encodeRecord({ t: 'end', n: records.length })]);
  const { dir, count } = folder(whole);
  const file = await openFile(dir, 'f');
  const seen = [], expected = [];
  const summary = await scan(file.read, file.size, (r) => { seen.push([r.header, r.at, r.length]); });
  assert.deepEqual(summary, await scan(memoryReader(whole), whole.length, (r) => { expected.push([r.header, r.at, r.length]); }));
  assert.deepEqual(seen, expected);
  assert.ok(count.reads <= Math.ceil(whole.length / 1024 / 1024) + 1, `${count.reads} reads`);
});
