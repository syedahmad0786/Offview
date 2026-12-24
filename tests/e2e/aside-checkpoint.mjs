import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { A, B } from '../aside-fixture.mjs';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-checkpoint-'));
process.env.OFFVIEW_AGENT_DIR = path.join(tmp, 'bridge');
process.env.OFFVIEW_ASIDE_DB = path.join(tmp, 'bayside.sqlite');
const db = new DatabaseSync(process.env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?,?,?,?,?)');
let seq = 0;
const reply = (session, text, ...titles) => {
  const content = [{ type: 'text', text }, ...titles.map(title => ({ type: 'toolCall', name: 'repl', arguments: { title, code: 'UNSAVED-CODE' } }))];
  insert.run(session, ++seq, Date.now(), 'message', JSON.stringify({ message: { role: 'assistant', content } }));
};
const rig = await createRig();
const rows = async id => (await rig.data(id)).rows.steps.filter(s => s.kind === 'chat').sort((a, b) => a.ts - b.ts).map(s => s.text);
const command = async q => {
  const p = await rig.browser.newPage();
  await p.goto(new URL('/agent.html?agent=aside&key=checkpoint&' + q, rig.worker.url()).href);
  await p.waitForFunction(() => window.offviewResult);
  const r = await p.evaluate(() => window.offviewResult);
  await p.close();
  assert.ok(r.ok, JSON.stringify(r.error));
  return r.result;
};
try {
  execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', rig.profile]);
  await rig.restart();
  await rig.send({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } });
  await waitFor(async () => (await rig.control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state)) === 'connected', 'native bridge');
  reply(A, 'Before recording');
  insert.run(A, ++seq, Date.now(), 'turnStart', '{}');
  await sleep(10);
  const panel = await rig.record('/still');
  const taskPage = await rig.browser.newPage();
  const start = () => taskPage.goto(new URL('/agent.html?cmd=open&agent=aside&key=checkpoint&asideTask=' + A + '&start=true&url=' + encodeURIComponent(rig.base + '/work'), rig.worker.url()).href);
  await start();
  await taskPage.waitForURL(rig.base + '/work');
  const task = await command('cmd=status');
  reply(A, 'First reply', 'Open records', 'Read records');
  await sleep(10);
  reply(B, 'Parallel task');
  await waitFor(async () => (await rows(task.sessionId)).includes('First reply'), 'first live checkpoint', 18000);
  assert.deepEqual(await rows(task.sessionId), ['First reply', 'Open records']);
  assert.deepEqual(await rows(panel.id), ['First reply', 'Open records', 'Parallel task']);
  await command('cmd=say&text=First+reply');
  reply(A, 'Second reply');
  const journalHas = async (id, text) => {
    try { return (await rig.rawText(id)).includes(text); }
    catch (error) {
      if (!error.message.includes('NotFoundError')) throw error;
      return false;
    }
  };
  await waitFor(async () => await journalHas(panel.id, 'Second reply') && await journalHas(task.sessionId, 'Second reply'), 'both journals', 20000);
  const expected = ['First reply', 'Open records', 'Read records', 'Second reply'];
  const timed = (await rig.data(task.sessionId)).rows.steps.filter(s => s.src === 'aside').sort((a, b) => a.ts - b.ts);
  assert.deepEqual(timed.map(s => s.text), expected);
  assert.equal(timed[2].ts, timed[0].ts + Math.floor((timed[3].ts - timed[0].ts) / 2));
  assert.ok(!(await rig.rawText(task.sessionId)).includes('UNSAVED-CODE'));
  assert.equal((await rig.data(panel.id)).session.endedAt, null);
  assert.equal((await rig.data(task.sessionId)).session.endedAt, null);
  reply(A, 'Final answer');
  await command('cmd=stop');
  assert.deepEqual(await rows(task.sessionId), [...expected, 'Final answer']);
  reply(A, 'After Stop');
  insert.run(A, ++seq, Date.now(), 'turnEnd', '{}');
  await waitFor(async () => (await rows(task.sessionId)).includes('After Stop'), 'closing turn', 15000);
  assert.deepEqual(await rows(task.sessionId), [...expected, 'Final answer', 'After Stop']);
  console.log('Two checkpoints, Stop and closing turn: no duplicate tools or late say echo, both answers present');

  await start();
  await taskPage.waitForURL(rig.base + '/work');
  const orphan = await command('cmd=status');
  reply(A, 'Before the crash');
  await waitFor(async () => (await rows(orphan.sessionId)).includes('Before the crash'), 'orphan checkpoint', 18000);
  await waitFor(() => journalHas(orphan.sessionId, 'Before the crash'), 'live task journal', 20000);
  await rig.hardKill();
  reply(A, 'During downtime');
  await rig.boot();
  await command('cmd=stop');
  assert.deepEqual(await rows(orphan.sessionId), ['Before the crash']);
  console.log('Restart orphan retained chat without pulling in downtime');
  const journal = await rig.control.evaluate(async () => {
    const { openDB, createSession, writeChatRows, getAllBySession } = await import('/db.js');
    const { createSafe } = await import('/safe/store.js');
    const { CHAT_PER_RECORDING: limit } = await import('/core/conversation.js');
    const db = await openDB(), startedAt = Date.now() - 10000;
    const errors = [];
    const makeSafe = () => createSafe({ db: async () => db, storage: { get: async () => ({}), set: async () => {} },
      log: (what, detail) => { if (what === 'safe.error') errors.push(detail); } });
    const save = async (safe, id, rows, live = true) => {
      await writeChatRows(db, id, rows, { live, limit, reconcileAside: !live, sameText: true });
      safe.touch(id);
      await safe.flush(id);
    };
    const row = (i, text = 'Line ' + i) => ({ tabId: 0, kind: 'chat', role: 'agent', src: 'aside', task: 1, ts: startedAt + i, text, mid: String(i) });
    try {
      const safe = makeSafe();
      for (const id of ['replaced', 'rolling']) await createSession(db, { id, name: id, startedAt, version: 2 }, 'test-' + id);
      await save(safe, 'replaced', [row(1, 'Before final scrub'), row(2, 'Removed at Stop'), row(3, 'Survives')]);
      await save(safe, 'replaced', [{ ...row(4, 'Posted'), task: undefined, src: 'post' }]);
      await save(makeSafe(), 'replaced', [row(1, 'Masked'), row(3, 'Survives'), row(5, 'After final scrub')], false);
      await save(safe, 'rolling', Array.from({ length: limit }, (_, i) => row(i)));
      await save(safe, 'rolling', [row(limit - 1), row(limit), row(limit + 1)]);
      await save(safe, 'rolling', [row(0), row(limit + 1), row(limit + 2)]);
      const current = await getAllBySession(db, 'steps', 'rolling');
      return { errors, limit, before: [current.length, current[0].text, current.at(-1).text] };
    } finally { db.close(); }
  });
  assert.deepEqual(journal.errors, []);
  assert.ok((await rig.rawText('replaced')).includes('After final scrub'));
  assert.ok((await rig.rawText('rolling')).includes('Line 4999'));
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  const report = await waitFor(() => rig.local('abxSafeReport'), 'recovery report', 20000);
  assert.ok(report.recovered.some(x => x.id === panel.id));
  const restored = await rows(panel.id);
  assert.deepEqual(restored.slice(0, 7), ['First reply', 'Open records', 'Parallel task', 'Read records', 'Second reply', 'Final answer', 'After Stop']);
  console.log('Panel chat restored from journal after kill and IndexedDB loss:', restored.length, 'messages');
  assert.deepEqual(await rows('replaced'), ['Masked', 'Survives', 'Posted', 'After final scrub']);
  const { limit } = journal;
  assert.deepEqual(journal.before, [limit, 'Line 3', 'Line ' + (limit + 2)]);
  const rolled = await rows('rolling');
  assert.equal(rolled.length, limit);
  assert.deepEqual(rolled, Array.from({ length: limit }, (_, i) => 'Line ' + (i + 3)));
  console.log('Journal-only restore retained the final scrub, no removed lines, and newest', limit, 'rows');
} finally {
  await rig.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
