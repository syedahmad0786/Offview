import assert from 'node:assert/strict';
import test from 'node:test';
import { portableDump } from '../extension/db.js';
import { installAgentMedia } from '../extension/agent/media-sw.js';
import { defaultCreateReplayer } from '../extension/stage/stage.js';
import { pipeAccess } from '../agent/winacl.mjs';
import '../extension/shared/privacy.js';
import '../extension/shared/detect.js';
import { stepSummary, textRedactor } from '../extension/agent/redact.js';

test('a portable recording does not contain its local task credential', () => {
  const session = { startedBy: { agent: 'fixture', via: 'native', callerKey: 'fixture-only' } };
  const result = portableDump({ session });
  assert.ok(!JSON.stringify(result).includes('fixture-only'));
  assert.equal(session.startedBy.callerKey, 'fixture-only');
});

test('failure to open the edits and sharing database is not a completed purge', async (t) => {
  const error = new Error('fixture: media database unavailable');
  const saved = ['chrome', 'indexedDB'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  t.after(() => {
    for (const [k, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor);
      else delete globalThis[k];
    }
  });
  globalThis.chrome = { runtime: { onConnect: { addListener() {} } } };
  let attempted = false;
  globalThis.indexedDB = { open() { attempted = true; throw error; } };
  const media = installAgentMedia({});
  const cleanup = media.forget('fixture');
  assert.ok(attempted);
  await assert.rejects(cleanup, error);
});

test('the ordinary Studio replayer never enables the vendor script-capable canvas mode', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'rrweb');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'rrweb', original);
    else delete globalThis.rrweb;
  });
  globalThis.rrweb = { Replayer: class {
    constructor(events, config) { this.config = config; }
  } };
  const replayer = defaultCreateReplayer({ events: [] }, {}, { offline: true, replayCanvas: true });
  assert.notEqual(replayer.config.UNSAFE_replayCanvas, true);
});

test('an Everyone-readable pipe does not pass same-user-only verification', () => {
  const sid = 'S-1-5-21-111-222-333-1001';
  const acl = { read: true, owner: sid, entries: [
    { sid: 'S-1-1-0', type: 'Allow', rights: 'Read, Synchronize' },
  ] };
  assert.notEqual(pipeAccess(acl, sid).state, 'verified');
});

test('a conversation contact line does not reveal the name attached to the masked email', () => {
  const { detect, privacy } = globalThis.ABX;
  const R = textRedactor(detect, privacy.withDefaults({}));
  const row = { kind: 'chat', role: 'person', ts: 1, text: 'Contact Dana Finch at dana.finch@example.invalid.' };
  const { text } = stepSummary(row, R, 1);
  assert.ok(text.includes('[email]'));
  assert.doesNotMatch(text, /Dana Finch/);
});
