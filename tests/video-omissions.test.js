import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentVideoRunner } from '../extension/agent/video.js';
import { createRouter } from '../extension/agent/router.js';
import { MANUAL_VIDEO_HINT, reportAgentVideoResult, videoOmissions } from '../extension/core/video-omissions.js';
import { OffviewError } from '../agent/client.mjs';
import { fakeDeps } from './agent-fakes.mjs';
import '../extension/shared/diag.js';

const native = { status: 'done', bytes: 123, frames: 20, mime: 'video/mp4', delivery: 'viewer-requested' };
const empty = { omittedScenes: [], omittedDurationMs: 0, timelineDurationMs: 0 };
const omitted = {
  omittedScenes: [
    { tab: 1, fromMs: 0, toMs: 125, durationMs: 125 },
    { tab: 7, fromMs: 500, toMs: 1500, durationMs: 1000 },
  ],
  omittedDurationMs: 1125,
  timelineDurationMs: 4500,
};
const unsafe = { ...omitted, omittedScenes: omitted.omittedScenes.map((s) => ({ ...s, name: 'Private heading', url: 'https://secret.example/docs' })) };
const many = {
  omittedScenes: Array.from({ length: 256 }, (_, i) => ({ tab: 1, fromMs: i * 2, toMs: i * 2 + 1, durationMs: 1 })),
  omittedDurationMs: 256,
  timelineDurationMs: 513,
};

test('omission projection keeps all chronological entries and only their numeric fields', () => {
  assert.deepEqual(videoOmissions(native), empty);
  assert.equal(videoOmissions(native, true), null);
  assert.deepEqual(videoOmissions(unsafe), omitted);
  assert.deepEqual(videoOmissions(many), many);
  const duration = Number.MAX_SAFE_INTEGER;
  const largest = { omittedScenes: [{ tab: duration, fromMs: duration - 1, toMs: duration, durationMs: 1 }],
    omittedDurationMs: 1, timelineDurationMs: duration };
  assert.deepEqual(videoOmissions(largest), largest);
});

test('omission projection rejects incomplete, unordered or inconsistent metadata before delivery', () => {
  const row = (fields) => ({ ...omitted, omittedScenes: [omitted.omittedScenes[0], { ...omitted.omittedScenes[1], ...fields }] });
  for (const value of [
    { omittedScenes: [] }, { ...omitted, timelineDurationMs: Number.MAX_SAFE_INTEGER + 1 },
    { ...omitted, omittedDurationMs: 1000 }, { ...omitted, omittedDurationMs: -1 },
    { ...omitted, omittedScenes: Array(65537) }, { ...omitted, omittedScenes: omitted.omittedScenes.toReversed() },
    row({ tab: 0 }), row({ tab: '7' }), row({ tab: 3.5 }), row({ fromMs: -1 }), row({ toMs: Infinity }),
    row({ durationMs: NaN }), row({ durationMs: 999 }), row({ fromMs: 124, toMs: 1124 }), row({ fromMs: 4000, toMs: 5000 }),
    { ...omitted, omittedScenes: [omitted.omittedScenes[0], Object.create(omitted.omittedScenes[1])] },
  ]) assert.equal(videoOmissions(value), null);
});

function signalEvent() {
  const listeners = new Set();
  return { addListener: (cb) => listeners.add(cb), removeListener: (cb) => listeners.delete(cb),
    emit: (arg) => { for (const cb of listeners) cb(arg); } };
}

test('agent video port sends only the protected result fields and fixed manual-export errors', async (t) => {
  const id = 'recording';
  let result;
  globalThis.chrome = {
    runtime: { getURL: (p) => p },
    windows: { get: async () => ({ state: 'normal' }) },
    tabs: {
      query: async () => [{ id: 32, status: 'complete', url: `viewer.html?session=${id}` }],
      update: async () => { throw new Error('stay hidden: the runner never selects Studio to start an export'); },
      get: async (tabId) => ({ id: tabId, status: 'complete', url: `viewer.html?session=${id}` }),
      connect: (tabId) => {
        assert.equal(tabId, 32);
        const onMessage = signalEvent();
        return {
          onMessage, onDisconnect: signalEvent(), disconnect() {},
          postMessage: (request) => {
            assert.deepEqual(request, { id, revision: 'rev', allowDefer: true, onScreen: false });
            onMessage.emit(structuredClone(result));
          },
        };
      },
    },
  };
  t.after(() => { delete globalThis.chrome; });
  const run = agentVideoRunner({ prepare: async () => 'rev', getConsent: async () => ({ enabled: true }), offline: async () => true });
  const { deps } = fakeDeps({ exportVideo: () => run.start(id) });
  const router = createRouter(deps);
  result = native;
  assert.deepEqual(await run.start(id), { id, ...native, ...empty, surface: 'visible' });
  result = { ...native, ...unsafe, path: '/home/user/file.mp4', title: 'Private heading', surface: 'https://secret.example/' };
  assert.deepEqual(await run.start(id), { id, ...native, ...omitted, surface: 'visible' }, 'surface is a fixed enum, never free text');
  result = { ...native, ...many, surface: 'text' };
  assert.deepEqual(await run.start(id), { id, ...native, ...many, surface: 'text' });
  result = { ...native, ...omitted, omittedDurationMs: Infinity };
  await assert.rejects(run.start(id), { code: 'export_failed' });
  for (const reason of ['omitted-majority', 'privacy-checksum']) {
    result = { status: 'failed', reason, ...unsafe, message: 'Private heading https://secret.example/docs' };
    await assert.rejects(run.start(id), (error) => {
      assert.equal(error.code, 'needs_person');
      assert.equal(error.hint, 'Restore the browser window if minimized, then click the Offview Studio tab for this recording (its title ends in “· Offview”). In Studio, click Export, select Video, then click Export video.');
      assert.match(error.message, /No download was requested/);
      assert.doesNotMatch(error.message, /Private heading|secret\.example/);
      return true;
    });
    const reply = await router.handle({ v: 1, id: 1, cmd: 'video.export', args: { id: 's1000' } }, { via: 'native' });
    assert.equal(reply.error.code, 'needs_person');
    assert.deepEqual(videoOmissions(reply.error, true), reason === 'omitted-majority' ? omitted : null);
    assert.deepEqual(new OffviewError(reply.error.code, reply.error.message, reply.error.hint,
      { ...reply.error, ...(reason === 'omitted-majority' ? unsafe : {}) }).toJSON(), reply.error);
  }
});

test('terminal reports preserve omissions in a durable toast and use numeric-only local diagnostics', async () => {
  const entries = [];
  const toasts = [];
  let flushed = false;
  const h = {
    toast: (...args) => toasts.push(args),
    diag: (type, data) => entries.push({ t: 5, src: 'viewer', type, ...data }),
    flushDiag: async () => { await Promise.resolve(); flushed = true; },
  };
  await reportAgentVideoResult(h, { ...native, ...unsafe, reason: 'Private heading', message: 'Private content' });
  assert.ok(flushed);
  assert.deepEqual(toasts[0], ['0:01.125 of 0:04.500 omitted. Video download requested.', 'triangle-alert', {
    lines: ['Tab 1 · 0:00.000–0:00.125 (0:00.125)', 'Tab 7 · 0:00.500–0:01.500 (0:01.000)'],
  }]);
  const D = globalThis.ABX.diag;
  assert.deepEqual(D.sanitize({ ...entries[0], url: 'https://secret.example/docs', other: 'Private heading', ...unsafe }), {
    t: 5, src: 'viewer', type: 'export.done', via: 'agent-background', kind: 'video',
    frames: 20, bytes: 123, delivery: 'viewer-requested', ...omitted,
  });
  assert.deepEqual(D.sanitize({ ...entries[0], ...many }).omittedScenes, many.omittedScenes);
  assert.equal(D.sanitize({ ...entries[0], ...unsafe, omittedDurationMs: 0 }).omittedScenes, undefined);
  assert.equal(D.sanitize({ ...entries[0], ...unsafe, via: 'page' }).omittedScenes, undefined);
  await reportAgentVideoResult(h, native, 'agent-native');
  assert.deepEqual(toasts[1], ['Video download requested. No scenes omitted (0:00.000).', 'check', { lines: [] }]);
  assert.deepEqual(D.sanitize(entries[1]), {
    t: 5, src: 'viewer', type: 'export.done', via: 'agent-native', kind: 'video',
    frames: 20, bytes: 123, delivery: 'viewer-requested', ...empty,
  });
  await reportAgentVideoResult(h, { status: 'failed', reason: 'privacy-checksum' });
  assert.match(toasts[2][0], /No download requested/);
  assert.ok(toasts[2][0].endsWith(MANUAL_VIDEO_HINT));
  assert.deepEqual(D.sanitize(entries[2]), {
    t: 5, src: 'viewer', type: 'export.failed', kind: 'video', via: 'agent-background', reason: 'privacy-checksum',
  });
});
