import assert from 'node:assert/strict';
import test from 'node:test';
import { writeVideoFile } from '../extension/core/video-delivery.js';

test('local video save requires a closed, nonempty file of the rendered size', async () => {
  const bytes = new Blob([new Uint8Array(5 * 1024 * 1024)]);
  const calls = [];
  const handle = {
    async createWritable({ mode }) {
      assert.equal(mode, 'exclusive');
      return {
        async write(part) { calls.push(part.size); },
        async close() { calls.push('close'); },
        async abort() { calls.push('abort'); },
      };
    },
    async getFile() { calls.push('read'); return { size: bytes.size, name: 'movie.mp4' }; },
  };
  const progress = [];
  assert.equal(await writeVideoFile(handle, bytes, null, n => progress.push(n)), 'movie.mp4');
  assert.deepEqual(calls, [4194304, 1048576, 'close', 'read']);
  assert.deepEqual(progress, [4194304, bytes.size]);
  for (const size of [0, bytes.size - 1, bytes.size + 1]) {
    await assert.rejects(writeVideoFile({ ...handle, getFile: async () => ({ size }) }, bytes, null, () => {}), /Incomplete/);
  }
  await assert.rejects(writeVideoFile(handle, new Blob()), /Empty/);
});

test('an interrupted or denied save aborts without treating a preexisting file as the result', async () => {
  for (const failure of ['write', 'close']) {
    const calls = [];
    const handle = {
      async createWritable() {
        const call = async kind => {
          calls.push(kind);
          if (kind === failure) throw new Error('denied');
        };
        return { write: () => call('write'), close: () => call('close'), abort: () => call('abort') };
      },
      async getFile() { assert.fail('must not read after failure'); },
    };
    await assert.rejects(writeVideoFile(handle, new Blob(['video']), null, () => {}), /denied/);
    assert.deepEqual(calls, failure === 'write' ? ['write', 'abort'] : ['write', 'close', 'abort']);
  }
});
