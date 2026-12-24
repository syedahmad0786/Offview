// The worker-side media glue: a media store that cannot remove a deleted recording's rows says so,
// so the delete stays owed (core/purges.js); and a share grant never applies to an id whose delete is owed, or to
// a recording that took the id of a deleted one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PURGE_KEY } from '../extension/core/purges.js';

function swap(t, values) {
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, globalThis[k]]));
  Object.assign(globalThis, values);
  t.after(() => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
}
const chrome = { runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p, onConnect: { addListener() {} } } };
const blocked = { open() { const r = {}; queueMicrotask(() => { r.error = new Error('blocked'); r.onerror(); }); return r; } };
const area = (data = {}) => ({ get: async (k) => ({ [k]: data[k] }), set: async (o) => { Object.assign(data, o); } });

test('forget() rejects when the media database cannot be opened, every time', async (t) => {
  swap(t, { chrome, indexedDB: blocked });
  const { installAgentMedia } = await import('../extension/agent/media-sw.js');
  const m = installAgentMedia({ db: async () => { throw new Error('unused'); }, storage: area(), getSettings: async () => ({}), learnedNames: async () => ({}), files: () => null, log() {} });
  await assert.rejects(m.deps.edits.list('s1'), /blocked/, 'the store itself reports the failure');
  await assert.rejects(m.forget('s1'), /blocked/);
  await assert.rejects(m.forget('s1'), /blocked/, 'and again, once the open has failed before');
});

// A media database with one share row per id, and a recording database with the given session rows.
function fakeDatabases(shares, sessions) {
  const req = (value) => { const r = {}; queueMicrotask(() => { r.result = value; r.onsuccess?.(); }); return r; };
  const store = (rows) => ({ get: (k) => req(rows[k]) });
  const mediaDb = { transaction: (name) => ({ objectStore: () => store(shares) }) };
  const recordings = { transaction: () => ({ objectStore: () => store(sessions) }) };
  return { indexedDB: { open: () => { const r = {}; queueMicrotask(() => { r.result = mediaDb; r.onsuccess(); }); return r; } }, recordings };
}

test('a share grant counts only for the recording it was given to, and never while its delete is owed', async (t) => {
  const shares = { s1: { sessionId: 's1', at: 2000 }, s2: { sessionId: 's2', at: 2000 }, s3: { sessionId: 's3', at: 2000 }, gone: { sessionId: 'gone', at: 2000 } };
  const sessions = {
    s1: { id: 's1', startedAt: 1000 },                        // recorded here, shared later
    s2: { id: 's2', startedAt: 1000, imported: true, importedAt: 1500 }, // imported, then shared
    s3: { id: 's3', startedAt: 1000, imported: true, importedAt: 3000 }, // took the id of a deleted, shared recording
  };
  const { indexedDB, recordings } = fakeDatabases(shares, sessions);
  swap(t, { chrome, indexedDB });
  const data = { [PURGE_KEY]: { s1: { at: 1, left: ['media'] } } };
  const { installAgentMedia } = await import('../extension/agent/media-sw.js?grants');
  const m = installAgentMedia({ db: async () => recordings, storage: area(data), getSettings: async () => ({}), learnedNames: async () => ({}), files: () => null, log() {} });
  assert.equal(await m.deps.edits.shared('s1'), false, 'its delete is still owed');
  delete data[PURGE_KEY].s1;
  assert.equal(await m.deps.edits.shared('s1'), true);
  assert.equal(await m.deps.edits.shared('s2'), true);
  assert.equal(await m.deps.edits.shared('s3'), false, 'a grant older than the recording under this id');
  assert.equal(await m.deps.edits.shared('gone'), false, 'no recording under this id');
});

test('Studio walkthrough failures tell the person how to retry without exposing worker messages', async (t) => {
  const { indexedDB, recordings } = fakeDatabases({}, { s: { id: 's', endedAt: 10 } });
  const runtime = { ...chrome.runtime };
  swap(t, { chrome: { runtime }, indexedDB });
  const { installAgentMedia } = await import('../extension/agent/media-sw.js');
  const { walkthroughAnswer } = await import('../extension/viewer-export.js');
  const { lengthLine } = await import('../extension/core/export-length.js');
  let failure;
  const worker = installAgentMedia({ db: async () => recordings, person: () => ({ walkthrough: () => { throw failure; } }) });
  runtime.sendMessage = msg => worker.onPerson(msg, { id: 'ext', url: chrome.runtime.getURL('viewer.html?session=s') });
  for (const [error, action] of [
    [{ saving: true }, /when saving finishes/], [{ extra: { noIndex: true } }, /page timing is missing/],
    [{ code: 'timeout' }, /timed out/], [{ code: 'conflict' }, /Reopen Export/],
    [{ code: 'forbidden' }, /text protection/], [{ code: 'internal' }, /Reload Studio/],
  ]) {
    failure = Object.assign(new Error('do not display'), error);
    const { story, simple } = await walkthroughAnswer({ sessionId: 's' }, { kind: 'video', skip: true, layout: 'director' });
    assert.equal(story, null);
    const { detail } = lengthLine({ sourceMs: 6000, videoMs: 5000 }, 'walkthrough', null, simple);
    assert.match(detail, action);
    assert.doesNotMatch(detail, /do not display/);
  }
});

test('grantApplies: a grant needs a recording and must be no older than its import', async () => {
  const { grantApplies } = await import('../extension/core/media-db.js');
  assert.equal(grantApplies(null, { id: 'a' }), false);
  assert.equal(grantApplies({ at: 5 }, null), false);
  assert.equal(grantApplies({ at: 5 }, { id: 'a', startedAt: 9 }), true);
  assert.equal(grantApplies({ at: 5 }, { id: 'a', importedAt: 5 }), true);
  assert.equal(grantApplies({ at: 4 }, { id: 'a', importedAt: 5 }), false);
  assert.equal(grantApplies({}, { id: 'a', importedAt: 5 }), false, 'a grant without a time is not trusted on an imported id');
});
