import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diskBytes, recordingBytes, DISK } from '../extension/core/storage.js';

const s = { bytesStored: 100000, chunkCount: 10, stepCount: 20, tabCount: 2 };
const rows = 10 * DISK.perChunk + 20 * DISK.perStep + 2 * DISK.perTab;

test('without a file a recording is its database model', () => {
  assert.equal(recordingBytes(s, undefined), diskBytes(s));
  assert.equal(recordingBytes(s, { bytes: 0, moved: false }), diskBytes(s));
});

test('a sealed file not yet moved is a second copy and counts as well', () => {
  assert.equal(recordingBytes(s, { bytes: 104000, moved: false }), 100000 + rows + 104000);
});

test('once the bytes moved into the file they count once, from the file, never 0 and never twice', () => {
  const moved = recordingBytes(s, { bytes: 104000, moved: true });
  assert.equal(moved, rows + 104000);
  assert.ok(moved >= 104000);
  assert.ok(moved < recordingBytes(s, { bytes: 104000, moved: false }));
});
