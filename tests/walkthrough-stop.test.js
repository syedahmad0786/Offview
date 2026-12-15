import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Offview, OffviewError } from '../agent/client.mjs';
import { requestTimeoutMs } from '../agent/wire.mjs';
import { createMediaRunner } from '../extension/agent/media.js';
import { MEDIA_LIMITS } from '../extension/agent/media-protocol.js';

const args = { sessionKey: 'stock', export: { walkthrough: true } };

test('only walkthrough Stop budgets for sealing, queueing and a complete scan', () => {
  const { walkthroughWaitMs, stillQueueMs, scanMs } = MEDIA_LIMITS;
  assert.ok(requestTimeoutMs('stop', args) > walkthroughWaitMs + stillQueueMs + scanMs);
  for (const cmd of ['status', 'media.job', 'video.export', 'media.direct']) assert.equal(requestTimeoutMs(cmd, args), 120000);
  for (const value of [undefined, {}, { export: { video: true } }, { export: { walkthrough: 'true' } }]) assert.equal(requestTimeoutMs('stop', value), 120000);
});

test('a lost initial response does not claim acceptance or trigger a second command', async () => {
  const client = new Offview();
  const calls = [];
  client.call = async cmd => {
    calls.push(cmd);
    throw Object.assign(new OffviewError('timeout', 'No reply'), { sent: true });
  };
  await assert.rejects(client.stop(args), e =>
    e.code === 'timeout' && !e.jobId && /Check status/.test(e.hint) && /Do not repeat Stop/.test(e.hint));
  assert.deepEqual(calls, ['stop']);
});

test('one-hour walkthrough Stop observes the accepted job, including terminal errors', async () => {
  for (const status of ['done', 'failed', 'cancelled']) {
    const client = new Offview();
    const job = { id: 'stock-list', jobId: randomUUID(), status: 'rendering' };
    const terminal = { ...job, status, ...(status === 'done' ? { video: { bytes: 4200 } } : { error: { code: status } }) };
    const calls = [];
    client.call = async (cmd, params) => {
      calls.push([cmd, params]);
      return cmd === 'stop' ? { recording: false, sessionId: job.id, walkthrough: job } : terminal;
    };
    const result = await client.stop(args, { timeoutMs: 3600000 });
    assert.deepEqual(result.walkthrough, terminal);
    assert.deepEqual(calls, [['stop', args], ['media.job', { sessionKey: 'stock', jobId: job.jobId }]]);
  }
});

test('a lost poll retains the accepted job and recording IDs without retrying Stop', async () => {
  const client = new Offview();
  const job = { id: 'stock-list', jobId: randomUUID(), status: 'queued' };
  const calls = [];
  client.call = async cmd => {
    calls.push(cmd);
    if (cmd === 'stop') return { recording: false, sessionId: job.id, walkthrough: job };
    throw new OffviewError('unavailable', 'Disconnected');
  };
  await assert.rejects(client.stop(args), e => {
    const err = e.toJSON();
    assert.equal(err.code, 'unavailable');
    assert.equal(err.recordingId, job.id);
    assert.equal(err.jobId, job.jobId);
    assert.doesNotMatch(JSON.stringify(err), /sessionKey/);
    return true;
  });
  assert.deepEqual(calls, ['stop', 'media.job']);
});

test('the media page startup deadline includes blocked offscreen document creation', async () => {
  let created = 0;
  const runner = createMediaRunner({
    browser: {
      runtime: { onConnect: { addListener() {} } },
      offscreen: { createDocument() { created++; return new Promise(() => {}); } },
    },
    prepare: async () => 'sealed', privacy: async () => ({}),
    limits: { pageStartMs: 10, scanMs: 200 },
  });
  await assert.rejects(runner.timeline({ id: 'stock-list', endedAt: 1 }, { callerKey: 'stock' }), e =>
    e.code === 'unavailable' && /media page/.test(e.message));
  assert.equal(created, 1);
  assert.deepEqual(runner.state(), { page: null, active: null, queued: 0, jobs: 0 });
});
