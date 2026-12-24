// What one task may do with another task's recording. The controller is the real one. It checks the owner before it opens its browser, so no browser runs here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendChat, callLibrary, endLibrary, exportFile, libraryHost, libraryRoot, libraryState, serveLibrary } from '../agent/library.mjs';
import { callTask, taskStatus } from '../agent/keeper.mjs';
import { lockProfile, profileFolder, taskRoot, writeRecord } from '../agent/tasks.mjs';

const MINE = 'a'.repeat(64), OTHERS = 'c'.repeat(64), KEY = 'b'.repeat(64);
const HERS = 's1766457114000042';

async function library(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bound-'));
  const dir = path.join(base, 'agent');
  const root = libraryRoot(dir);
  for (const name of ['tasks', 'calls']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
  const file = path.join(root, 'tasks', HERS + '.json');
  writeRecord(file, { v: 1, id: HERS, owner: OTHERS, key: KEY, state: 'saved', startedAt: 1 });
  const { promise, resolve, reject } = Promise.withResolvers();
  const served = serveLibrary({ dir }, resolve);
  served.catch(reject);
  t.after(async () => { await endLibrary(dir); await served; fs.rmSync(base, { recursive: true, force: true }); });
  await promise;
  return { base, dir, file };
}

test('every command on a saved recording is refused to a task that does not own it, before a browser opens', async t => {
  const { base, dir, file } = await library(t);
  const task = { dir, owner: MINE, id: HERS };
  const kept = fs.readFileSync(file, 'utf8');
  for (const cmd of ['recording.get', 'recording.sop', 'recording.skill', 'recording.export', 'recording.handoff', 'recording.delete', 'recording.keep',
    'chat.import', 'video.export', 'video.status', 'media.timeline', 'media.frame', 'media.sheet', 'media.render', 'media.direct', 'media.job', 'media.cancel']) {
    // naming the owner or the id again in the arguments changes nothing
    await assert.rejects(callLibrary(task, cmd, { id: HERS, owner: OTHERS, sessionKey: KEY }), { code: 'not_found' }, cmd);
  }
  await assert.rejects(appendChat(task, { rows: [], src: 'claude' }), { code: 'not_found' });
  await assert.rejects(exportFile({ ...task, out: path.join(base, 'hers.offview') }), { code: 'not_found' });
  await assert.rejects(async () => callLibrary({ dir, owner: MINE }, 'recording.get'), { code: 'not_found' }, 'without an ID there is nothing of hers to find');
  for (const cmd of ['settings.set', 'recordings.list', 'start', 'stop', 'tabs.list']) {
    await assert.rejects(callLibrary({ dir, owner: OTHERS, id: HERS }, cmd), { code: 'conflict' }, cmd + ' is no command for a saved recording');
  }
  assert.equal((await libraryState(dir)).open, false);
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  assert.deepEqual(fs.readdirSync(base), ['agent']);
});

test('a live recording answers only its own task, and another task sees no address, key, owner or chat address', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bound-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'agent'), folder = profileFolder(taskRoot(dir));
  t.after(lockProfile(folder));
  const address = 'ws://127.0.0.1:41000/' + 'd'.repeat(64);
  writeRecord(path.join(folder, 'active.json'), { v: 1, id: HERS, owner: OTHERS, key: KEY, instance: 'e'.repeat(64), pid: process.pid, state: 'recording', startedAt: Date.now(),
    address, chat: { source: 'page', url: 'https://chat.example/t/private-conversation', report: { source: 'page' } },
    terminal: { agent: 'claude', name: 'Claude Code', state: 'recorded', commands: 2 } });
  await assert.rejects(callTask({ dir, owner: MINE, id: HERS }, 'recording.get'), { code: 'not_found' });
  await assert.rejects(callTask({ dir, owner: MINE }, 'say', { text: 'hello' }), { code: 'not_found' });
  const seen = JSON.stringify(await taskStatus({ dir, owner: MINE }, { notify: () => {} }));
  assert.ok(seen.includes(HERS));
  for (const secret of [address, 'd'.repeat(64), KEY, OTHERS, 'e'.repeat(64), 'private-conversation']) assert.ok(!seen.includes(secret), secret.slice(0, 24));
});

test('the library browser gets nothing of the person: each such request is answered with a refusal', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bound-'));
  try {
    const answers = [];
    const host = libraryHost(path.join(base, 'agent'), { take: () => false })({ toBrowser: m => { answers.push(m); return true; }, onReply: () => {} });
    const types = ['backup', 'cloud', 'aside-import', 'aside-record', 'coding-record', 'privacy', 'screen', 'window-parent'];
    types.forEach((type, id) => host.onBrowser({ type, id, op: 'list' }));
    assert.deepEqual(answers.map(m => [m.type, m.ok]), types.map(type => [type, false]));
    assert.deepEqual([host.hello().asideAvailable, host.hello().screenAvailable], [false, false]);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
