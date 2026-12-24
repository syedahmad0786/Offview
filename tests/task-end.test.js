// A "Record this" recording that its Aside task left running after its turn ended: the bridge reads only the
// task's last turn marker, and the extension stops the recording a minute after that turn ended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAsideRecorder, readTurnState } from '../agent/aside-record.mjs';
import { TASK_END_GRACE_MS, helpersDone, taskEnded } from '../extension/core/task-end.js';

const T0 = Date.UTC(2026, 11, 20, 0, 0, 0);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovturn-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function aside(rows) {
  const file = path.join(tmp, Math.random().toString(36).slice(2) + '.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  const ins = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  rows.forEach(([session, at, kind, body], i) => ins.run(session, i + 1, at, kind, JSON.stringify(body ?? { secret: 'BODY-SECRET' })));
  db.close();
  return file;
}

test('turn state: the last marker of that task only, up to the given time; no body is returned', async () => {
  const file = aside([
    ['taskAAAA01', T0 - 5000, 'turnStart'], ['taskAAAA01', T0 + 1000, 'message'], ['taskAAAA01', T0 + 90000, 'turnEnd', { status: 'done' }],
    ['taskBBBB02', T0, 'turnStart'],
  ]);
  const rec = createAsideRecorder({ dbPath: file });
  const ask = (session, to) => rec.run({ from: T0, to, session, turn: true });
  assert.deepEqual(await ask('taskAAAA01', T0 + 60000), { ok: true, turn: { state: 'running', at: T0 - 5000 }, messages: [] });
  assert.deepEqual(await ask('taskAAAA01', T0 + 120000), { ok: true, turn: { state: 'ended', at: T0 + 90000 }, messages: [] });
  assert.deepEqual((await ask('taskBBBB02', T0 + 120000)).turn, { state: 'running', at: T0 });
  assert.deepEqual((await ask('taskNONE003', T0 + 120000)).turn, { state: 'none', at: null });
  assert.equal((await ask('bad id', T0 + 1)).code, 'bad_request');
  assert.ok(!JSON.stringify(await ask('taskAAAA01', T0 + 120000)).includes('SECRET'));
  const db = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(readTurnState(db, { session: 'taskAAAA01', to: T0 + 200000 }), { state: 'ended', at: T0 + 90000 });
  db.close();
});

test('stop only a minute after a turn that ended after the recording started, with no new turn since', () => {
  const start = T0;
  const ended = { state: 'ended', at: T0 + 300000 };
  assert.equal(TASK_END_GRACE_MS, 60000);
  assert.equal(taskEnded(ended, start, ended.at + 59999), false, 'the agent may still be stopping');
  assert.equal(taskEnded(ended, start, ended.at + 60000), true);
  assert.equal(taskEnded({ state: 'running', at: T0 + 400000 }, start, T0 + 900000), false, 'a new turn began: keep recording');
  assert.equal(taskEnded({ state: 'ended', at: T0 - 1 }, start, T0 + 900000), false, 'an earlier turn ended before Start');
  assert.equal(taskEnded({ state: 'none', at: null }, start, T0 + 900000), false);
  assert.equal(taskEnded(null, start, T0 + 900000), false, 'unknown (no bridge, no consent): never stops');
});

test('after the agent’s Stop the recording ends with the last helper, or at the limit, never on a missing answer', () => {
  const asked = { at: 1000, until: 601000 };
  assert.equal(helpersDone({ state: 'running', at: 1, helpers: 1 }, asked, 5000), null);
  assert.equal(helpersDone({ state: 'unknown', at: null, unsure: true }, asked, 5000), null, 'the bridge did not answer');
  assert.equal(helpersDone(null, asked, 5000), 'done', 'it can never be known, as when the person turned the task log off');
  assert.equal(helpersDone({ state: 'none', at: null }, asked, 5000), null);
  assert.equal(helpersDone({ state: 'running', at: 1 }, asked, 5000), 'done', 'the main task may still be writing its reply');
  assert.equal(helpersDone({ state: 'running', at: 1, helpers: 2 }, asked, 601000), 'waited');
  assert.equal(helpersDone({ state: 'running', at: 1, unsure: true }, asked, 5000), null, 'not known is not done');
  assert.equal(helpersDone({ state: 'unknown', at: null, unsure: true }, asked, 601000), 'waited');
});

test('a list of helpers that Aside holds at that moment leaves the turn unsure; any other error does not', () => {
  const db = new DatabaseSync(aside([['taskAAAA01', T0, 'turnStart'], ['taskAAAA01', T0 + 90000, 'turnEnd']]), { readOnly: true });
  const read = errcode => readTurnState(db, { session: 'taskAAAA01', to: T0 + 100000 }, { prepare() { throw Object.assign(new Error('no'), { errcode }); } });
  assert.deepEqual(read(5), { state: 'running', at: T0 + 90000, unsure: true });
  assert.deepEqual(read(261), { state: 'running', at: T0 + 90000, unsure: true });
  assert.deepEqual(read(1), { state: 'ended', at: T0 + 90000 });
  db.close();
});
