// The Aside chat of a live recording (agent/aside-record.mjs): the extension's native { type: 'aside-record', from, to }
// reads every Aside task inside [from, to] (both ends inclusive) and nothing else, on a synthetic Aside file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createAsideRecorder, readAsideRecording, readAsideTail, recordMessages, detailMessages, MAX_SPAN_MS, MAX_TAIL_MS, MAX_INTRO, MAX_OPENING, MAX_OPENING_BYTES, MAX_BODY, MAX_SCAN } from '../agent/aside-record.mjs';
import { openAsideDb, readAsideTask } from '../agent/aside-chat.mjs';
import { encodeNative, nativeDecoder } from '../agent/wire.mjs';
import { Offview } from '../agent/client.mjs';
import { CHAT_PER_RECORDING } from '../extension/core/conversation.js';
import { stopProcs, removeDir } from './agent-fakes.mjs';
import { A, SAID, EXPECTED, SECRETS, makeAsideDb } from './aside-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM = Date.UTC(2026, 11, 11, 10, 0, 0);
const TO = FROM + 60000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovasrec-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
test.after(() => removeDir(tmp));

const X = 'taskXXXX01', Y = 'taskYYYY02', Z = 'taskZZZZ03';
const user = (text) => ({ kind: 'input', message: { role: 'user', content: [{ type: 'text', text }] }, context: [{ role: 'system-message', kind: 'agent_peers', content: 'PEERS-SECRET ' + Z }], after: [{ role: 'system-message', kind: 'memory_recall', content: 'MEMORY-SECRET' }] });
const asst = (content) => ({ kind: 'message', message: { role: 'assistant', content } });
const text = (t) => ({ type: 'text', text: t });
const call = (name) => ({ type: 'toolCall', name, arguments: { code: 'ARGS-SECRET hunter2' } });
const thinking = { type: 'thinking', thinking: 'THINKING-SECRET' };
const toolResult = (name) => ({ kind: 'message', message: { role: 'toolResult', toolName: name, content: [text('RESULT-SECRET page text')] } });
const SECRET_WORDS = ['SECRET', 'hunter2', Z, X, Y, 'PRE-ROLL', 'HISTORY', 'AFTER-END', 'BEFORE-START', 'memory_recall', 'agent_peers', 'tab_lifecycle'];
const leaks = (x) => SECRET_WORDS.filter((s) => JSON.stringify(x).includes(s));

// X: pre-roll command and earlier history, then work across the whole window, edges included; Y: a second task that
// starts inside the window; Z: only outside it; a row with an invalid session id inside it.
function fixture(file) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  const ins = db.prepare('INSERT INTO bayside_events (session, seq, epoch, at, kind, body) VALUES (?, ?, 0, ?, ?, ?)');
  const rows = {
    [X]: [
      [FROM - 90000, 'input', user('HISTORY-SECRET older ask')],
      [FROM - 80000, 'message', asst([text('HISTORY reply')])],
      [FROM - 1, 'input', user('PRE-ROLL command: record and file the invoices')],
      [FROM, 'message', asst([text('Starting now'), call('navigate')])],
      [FROM + 100, 'message', toolResult('navigate')],
      [FROM + 1000, 'message', asst([thinking, call('repl'), call('repl'), call('read_file')])],
      [FROM + 2000, 'input', { kind: 'input', message: { role: 'system-message', kind: 'tab_lifecycle', content: [text('LIFECYCLE-SECRET')] } }],
      [FROM + 3000, 'input', user('Also attach the PDF')],
      [FROM + 4000, 'message', asst([text(SAID)])],
      [TO, 'message', asst([thinking, text('Done: 3 invoices filed'), call('finish')])],
      [TO + 1, 'message', asst([text('AFTER-END reply')])],
    ],
    [Y]: [
      [FROM - 5000, 'input', user('BEFORE-START request of Y')],
      [FROM + 1500, 'input', user('Check the shipping status')],
      [FROM + 3000, 'message', asst([text('Shipped yesterday'), call('click')])],
    ],
    [Z]: [
      [FROM - 10, 'input', user('BEFORE-START Z-SECRET')],
      [TO + 10, 'message', asst([text('AFTER-END Z-SECRET')])],
    ],
    'bad id!': [[FROM + 500, 'input', user('BADID-SECRET')]],
  };
  for (const [session, list] of Object.entries(rows)) list.forEach(([at, kind, body], i) => ins.run(session, i + 1, at, kind, JSON.stringify(body)));
  db.close();
}
const dbPath = path.join(tmp, 'bayside.sqlite');
fixture(dbPath);
const EXPECT = [
  { role: 'agent', text: 'Starting now', at: FROM, task: 1 },
  { role: 'agent', text: 'Used navigate', at: FROM, kind: 'action', task: 1 },
  { role: 'agent', text: 'Used repl', at: FROM + 1000, kind: 'action', task: 1 },
  { role: 'agent', text: 'Used repl', at: FROM + 1333, kind: 'action', task: 1 },
  { role: 'person', text: 'Check the shipping status', at: FROM + 1500, kind: 'instruction', task: 2 },
  { role: 'agent', text: 'Used read_file', at: FROM + 1666, kind: 'action', task: 1 },
  { role: 'person', text: 'Also attach the PDF', at: FROM + 3000, kind: 'instruction', task: 1 },
  { role: 'agent', text: 'Shipped yesterday', at: FROM + 3000, task: 2 },
  { role: 'agent', text: 'Used click', at: FROM + 3000, kind: 'action', task: 2 },
  { role: 'agent', text: SAID, at: FROM + 4000, task: 1 },
  { role: 'agent', text: 'Done: 3 invoices filed', at: TO, task: 1 },
  { role: 'agent', text: 'Used finish', at: TO, kind: 'action', task: 1 },
];

// node:sqlite recording every statement and every body fetched by key
function spying() {
  const sql = [], bodies = [];
  class Db extends DatabaseSync {
    prepare(q) {
      sql.push(q);
      const st = super.prepare(q);
      if (!/^SELECT body FROM/.test(q)) return st;
      return { get: (s, n) => { bodies.push(s + '#' + n); return st.get(s, n); } };
    }
  }
  return { sqlite: { DatabaseSync: Db }, sql, bodies };
}

test('record: every task inside [from, to] inclusive, ordered by time, ephemeral task numbers, no ids', async () => {
  const spy = spying();
  const logs = [];
  const before = fs.statSync(dbPath);
  const r = await createAsideRecorder({ dbPath, sqlite: spy.sqlite, log: (m) => logs.push(m) }).run({ from: FROM, to: TO });
  assert.deepEqual(r, { ok: true, messages: EXPECT });
  assert.deepEqual(leaks(r), []);
  for (const m of r.messages) assert.deepEqual(Object.keys(m).filter((k) => !['role', 'text', 'at', 'kind', 'task'].includes(k)), []);
  assert.deepEqual(spy.bodies.filter((k) => !k.startsWith(X) && !k.startsWith(Y)), [], 'no other task\'s body is read');
  assert.ok(!spy.bodies.includes(X + '#1') && !spy.bodies.includes(X + '#2') && !spy.bodies.includes(X + '#3') && !spy.bodies.includes(X + '#11'), 'neither history, pre-roll nor after-end is read: ' + spy.bodies);
  assert.ok(!spy.bodies.includes(Y + '#1'), 'Y\'s request from before the start is not read');
  assert.ok(spy.sql.every((q) => !/\bbody\b/.test(q) || /at >= \? AND at <= \?|session = \? AND seq = \?/.test(q)), 'every body read is bounded');
  assert.deepEqual(logs, ['aside-record 12 messages from 2 tasks'], 'the log has counts, not words');
  const after = fs.statSync(dbPath);
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs], 'Aside\'s file is untouched');
  assert.deepEqual(fs.readdirSync(tmp).filter((f) => /bayside/.test(f)), ['bayside.sqlite'], 'no copy, no journal');
});

test('checkpoints keep task numbers and defer only calls whose timing can still move', async () => {
  const spy = spying();
  const rec = createAsideRecorder({ dbPath, sqlite: spy.sqlite });
  const first = await rec.run({ from: FROM, since: FROM, to: FROM + 1600 });
  assert.deepEqual(first, { ok: true, pendingAt: FROM + 1000, messages: [EXPECT[0], EXPECT[1], EXPECT[2], EXPECT[4]] });
  spy.bodies.length = 0;
  const second = await rec.run({ from: FROM, since: first.pendingAt, to: FROM + 3500 });
  assert.deepEqual(second, { ok: true, messages: EXPECT.slice(2, 9) });
  assert.ok(!spy.bodies.includes(X + '#4'));
  const late = await rec.run({ from: FROM, since: FROM + 1500, to: TO });
  assert.deepEqual(late.messages, [EXPECT[4], ...EXPECT.slice(6)]);
});

test('record: the bounds are strict at both ends', async () => {
  const rec = createAsideRecorder({ dbPath });
  const r1 = await rec.run({ from: FROM + 1, to: TO - 1 });
  assert.deepEqual(r1.messages.map((m) => m.text), EXPECT.slice(2, 10).map((m) => m.text), 'edge rows fall out one ms inside');
  const r2 = await rec.run({ from: FROM - 1, to: FROM - 1 });
  assert.deepEqual(r2.messages, [{ role: 'person', text: 'PRE-ROLL command: record and file the invoices', at: FROM - 1, kind: 'instruction', task: 1 }], 'a window ending at the pre-roll is the only way to get it');
  const r3 = await rec.run({ from: TO, to: TO });
  assert.deepEqual(r3.messages.map((m) => m.text), ['Done: 3 invoices filed', 'Used finish']);
  const r4 = await rec.run({ from: FROM + 1500, to: FROM + 3000 });
  assert.deepEqual(r4.messages.map((m) => [m.task, m.text]), [[1, 'Check the shipping status'], [1, 'Shipped yesterday'], [1, 'Used click'], [2, 'Also attach the PDF']], 'numbers follow first write inside this window; same time: by task');
  assert.deepEqual(await rec.run({ from: TO + 100000, to: TO + 200000 }), { ok: true, messages: [] });
});

test('key fallback requires exactly one task with a matching command URL in an in-window tool result', async () => {
  const file = path.join(tmp, 'keys.sqlite');
  fixture(file);
  const db = new DatabaseSync(file);
  const add = db.prepare("INSERT INTO bayside_events VALUES (?, ?, 0, ?, 'message', ?)");
  const extensionId = 'a'.repeat(32), key = 'key:one';
  const url = `chrome-extension://${extensionId}/agent.html?cmd=open&key=key%3Aone&agent=aside`;
  const result = value => JSON.stringify({ message: { role: 'toolResult', content: [text('Opened "' + value + '"')] } });
  const run = () => createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, key, extensionId });
  try {
    add.run(X, 90, FROM - 1, result(url));
    add.run(Y, 91, FROM + 2, result(url.replace('one', 'one-more')));
    add.run(X, 92, FROM + 3, JSON.stringify(asst([text(url)])));
    assert.equal((await run()).code, 'unlinked');
    add.run(Y, 93, FROM + 4, result(url));
    const linked = await run();
    assert.ok(linked.ok);
    assert.deepEqual(linked.messages.map(m => m.text), EXPECT.filter(m => m.task === 2).map(m => m.text));
    add.run(X, 94, FROM + 5, result(url));
    assert.equal((await run()).code, 'unlinked');
  } finally { db.close(); }
});

test('record: the import fixture, multi task, and the manual import unchanged', async () => {
  const file = path.join(tmp, 'import.sqlite');
  const start = FROM, end = FROM + 60000;
  makeAsideDb(file, { start, after: end + 5000 });
  const r = await createAsideRecorder({ dbPath: file }).run({ from: start, to: end });
  assert.equal(r.ok, true);
  const a = r.messages.filter((m) => m.task === 1), b = r.messages.filter((m) => m.task === 2);
  assert.deepEqual(a.map(({ role, text, at, kind }) => ({ role, text, at, ...(kind ? { kind } : {}) })), [
    { role: 'agent', text: 'Opening the invoices page', at: start + 2000 },
    { role: 'agent', text: 'Used read_file', at: start + 2000, kind: 'action' },
    { role: 'agent', text: 'Used repl', at: start + 3000, kind: 'action' },
    { role: 'agent', text: 'Used repl', at: start + 4000, kind: 'action' },
    { role: 'agent', text: 'Used repl', at: start + 5000, kind: 'action' },
    { role: 'agent', text: 'Used read_file', at: start + 5050, kind: 'action' },
    { role: 'agent', text: 'Used repl', at: start + 6000, kind: 'action' },
    { role: 'person', text: 'Also attach the PDF', at: start + 7000, kind: 'instruction' },
    { role: 'agent', text: SAID, at: start + 8000 },
    { role: 'agent', text: 'Done: 3 invoices filed', at: start + 9000 },
  ], 'every tool with its own time, also where the agent spoke; no pre-roll request');
  assert.deepEqual(b.map((m) => m.text), ['B-SECRET-ASK in the window', 'B-SECRET-REPLY in the window', SAID]);
  assert.deepEqual(SECRETS.filter((s) => JSON.stringify(a).includes(s)), [], 'nothing private of the task leaks');
  assert.ok(!JSON.stringify(r).includes('B-SECRET-REQUEST'), 'B\'s request from before the start is not read');
  const times = r.messages.map((m) => m.at);
  assert.deepEqual(times, [...times].sort((x, y) => x - y), 'one timeline');
  const o = await openAsideDb({ dbPath: file });
  try { assert.deepEqual(readAsideTask(o.db, { session: A, from: start, to: end, maxSeq: 19, before: true }).messages, EXPECTED(start), 'the manual import reads as before'); } finally { o.db.close(); }
});

test('record: tool calls spread to the task\'s next event, clipped to the recording; one exact session on request', async () => {
  const file = path.join(tmp, 'spread.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  const ins = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  ins.run(X, 1, FROM + 1000, 'message', JSON.stringify(asst([text('Working'), call('a'), call('b'), call('c'), call('d')])));
  ins.run(X, 2, FROM + 1400, 'turnEnd', JSON.stringify({ kind: 'turnEnd' }));
  ins.run(X, 3, TO - 100, 'message', JSON.stringify(asst([call('e'), call('f')])));
  ins.run(X, 4, TO + 5000, 'message', JSON.stringify(toolResult('f')));
  ins.run(Y, 1, TO - 40, 'message', JSON.stringify(asst([call('g'), call('h')])));
  db.close();
  const rec = createAsideRecorder({ dbPath: file });
  const r = await rec.run({ from: FROM, to: TO });
  assert.deepEqual(r.messages.map((m) => [m.task, m.text, m.at - FROM]), [
    [1, 'Working', 1000], [1, 'Used a', 1000], [1, 'Used b', 1100], [1, 'Used c', 1200], [1, 'Used d', 1300],
    [1, 'Used e', 59900], [1, 'Used f', 59950], [2, 'Used g', 59960], [2, 'Used h', 59980],
  ], 'next event at the turn end; clipped to the end; no next row: up to the end');
  const y = await rec.run({ from: FROM, to: TO, session: Y });
  assert.deepEqual(y.messages.map((m) => [m.task, m.text, m.at - FROM]), [[1, 'Used g', 59960], [1, 'Used h', 59980]], 'only that session, numbered 1');
  assert.deepEqual(await rec.run({ from: FROM, to: TO, session: 'taskNONE99' }), { ok: true, messages: [] });
  assert.deepEqual((await rec.run({ from: FROM, to: TO, session: null })).messages, r.messages, 'null: every task');
  for (const session of ['abc', 'has space!', 'x'.repeat(65), "a' OR 1=1 --", 5, {}, X.slice(0, -1) + '%']) assert.equal((await rec.run({ from: FROM, to: TO, session })).code, 'bad_request', String(session));
  const main = await createAsideRecorder({ dbPath }).run({ from: FROM, to: TO, session: Y });
  assert.deepEqual(main.messages, EXPECT.filter((m) => m.task === 2).map((m) => ({ ...m, task: 1 })));
  assert.deepEqual(leaks(main), []);
});

test('record: rows Aside writes after the task list was taken are not read', async () => {
  const file = path.join(tmp, 'growing.sqlite');
  fixture(file);
  class Db extends DatabaseSync {
    prepare(q) {
      if (/ORDER BY at DESC/.test(q)) { const w = new DatabaseSync(file); w.prepare('INSERT INTO bayside_events VALUES (?, 99, 0, ?, ?, ?)').run(X, FROM + 5000, 'input', JSON.stringify(user('LATE-SECRET'))); w.close(); }
      return super.prepare(q);
    }
  }
  const r = await createAsideRecorder({ dbPath: file, sqlite: { DatabaseSync: Db } }).run({ from: FROM, to: TO });
  assert.deepEqual(r.messages, EXPECT);
});

test('record: bad windows, missing or foreign files, too many tasks, a failing read, one at a time', async () => {
  const spy = spying();
  const rec = createAsideRecorder({ dbPath, sqlite: spy.sqlite });
  for (const w of [{}, { from: FROM }, { from: 'x', to: TO }, { from: String(FROM), to: String(TO) }, { from: NaN, to: TO }, { from: FROM, to: Infinity }, { from: -Infinity, to: TO }, { from: TO, to: FROM }, { from: -5, to: 10 }, { from: FROM, to: FROM + MAX_SPAN_MS + 1 }, { from: null, to: null }]) {
    const r = await rec.run(w);
    assert.deepEqual([r.ok, r.code, r.messages], [false, 'bad_request', []], JSON.stringify(w));
  }
  assert.deepEqual(await rec.run(undefined).then((r) => r.code), 'bad_request');
  assert.deepEqual(spy.sql, [], 'nothing opened for a bad window');
  assert.equal(readAsideRecording(null, { from: TO, to: FROM }).code, 'bad_request');

  assert.equal((await createAsideRecorder({ dbPath: path.join(tmp, 'nope.sqlite') }).run({ from: FROM, to: TO })).code, 'no_file');
  assert.ok(!fs.existsSync(path.join(tmp, 'nope.sqlite')), 'a missing file is not created');
  assert.equal((await createAsideRecorder({ dbPath, sqlite: {} }).run({ from: FROM, to: TO })).code, 'no_sqlite');
  const other = path.join(tmp, 'other.sqlite');
  makeAsideDb(other, { columns: 'session TEXT, seq INTEGER, ts INTEGER, type TEXT, payload TEXT' });
  assert.equal((await createAsideRecorder({ dbPath: other }).run({ from: FROM, to: TO })).code, 'schema');
  const junk = path.join(tmp, 'junk.sqlite');
  fs.writeFileSync(junk, 'not a database at all '.repeat(200));
  assert.equal((await createAsideRecorder({ dbPath: junk }).run({ from: FROM, to: TO })).code, 'error');

  class Broken extends DatabaseSync { prepare(q) { if (/ORDER BY at DESC/.test(q)) throw new Error('disk I/O error'); return super.prepare(q); } }
  const logs = [];
  const broken = await createAsideRecorder({ dbPath, sqlite: { DatabaseSync: Broken }, log: (m) => logs.push(m) }).run({ from: FROM, to: TO });
  assert.deepEqual([broken.ok, broken.code, broken.messages], [false, 'error', []]);
  assert.ok(!JSON.stringify(broken).includes('disk I/O'), 'no raw error text');
  assert.deepEqual(logs, ['aside-record failed: error']);

  const many = path.join(tmp, 'many.sqlite');
  const db = new DatabaseSync(many);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT)');
  for (let i = 0; i <= 50; i++) db.prepare('INSERT INTO bayside_events VALUES (?, 1, 0, ?, ?, ?)').run('task' + String(i).padStart(6, '0'), FROM + i, 'input', JSON.stringify(user('x' + i)));
  db.close();
  const tooMany = await createAsideRecorder({ dbPath: many }).run({ from: FROM, to: TO });
  assert.deepEqual([tooMany.ok, tooMany.code, tooMany.messages], [false, 'too_many', []]);

  const slow = createAsideRecorder({ dbPath });
  const first = slow.run({ from: FROM, to: TO });
  assert.equal(slow.busy, true);
  assert.equal((await slow.run({ from: FROM, to: TO })).code, 'busy');
  assert.deepEqual(await first, { ok: true, messages: EXPECT });
  assert.equal(slow.busy, false);
});

test('record: on overflow the newest messages are kept, the final answer included, within one native message', async () => {
  const file = path.join(tmp, 'big.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  const ins = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  ins.run(X, 1, FROM, 'input', JSON.stringify(user('FIRST ask')));
  for (let i = 0; i < 300; i++) ins.run(X, i + 2, FROM + 1 + i, 'message', JSON.stringify(asst([text('"\\'.repeat(1900) + i), call('repl')])));
  ins.run(X, 400, FROM + 500, 'message', JSON.stringify(asst([text('FINAL answer'), call('finish')])));
  ins.run(Y, 1, FROM + 400, 'message', JSON.stringify(asst([{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }])));
  db.close();
  const r = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO });
  assert.equal(r.ok, true);
  assert.equal(r.truncated, true);
  assert.deepEqual(r.messages.slice(-2).map((m) => m.text), ['FINAL answer', 'Used finish']);
  assert.ok(!r.messages.some((m) => m.text === 'FIRST ask'), 'the oldest is dropped');
  assert.ok(r.messages.length > 50 && r.messages.length < 600, String(r.messages.length));
  assert.ok(!r.messages.some((m) => m.task === 2), 'an event over the per-event cap is skipped');
  const wire = Buffer.byteLength(JSON.stringify({ type: 'aside-record', id: 'x'.repeat(40), ...r }));
  assert.ok(wire < 1024 * 1024, 'one native message: ' + wire);

  const lots = path.join(tmp, 'lots.sqlite');
  const d2 = new DatabaseSync(lots);
  d2.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  const i2 = d2.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  d2.exec('BEGIN');
  for (let i = 0; i < CHAT_PER_RECORDING + 10; i++) i2.run(X, i + 1, FROM + i, 'message', JSON.stringify(asst([text('m' + i)])));
  d2.exec('COMMIT');
  d2.close();
  const r2 = await createAsideRecorder({ dbPath: lots }).run({ from: FROM, to: TO });
  assert.equal(r2.messages.length, CHAT_PER_RECORDING);
  assert.equal(r2.truncated, true);
  assert.equal(r2.messages.at(-1).text, 'm' + (CHAT_PER_RECORDING + 9));
  assert.equal(r2.messages[0].text, 'm10');
});

test('recordMessages: text and the tools of the same event, each at its time; nothing else', () => {
  const ev = (kind, body) => ({ kind, body: JSON.stringify(body) });
  assert.deepEqual(recordMessages(ev('message', asst([thinking, text('Hi'), call('a'), call('bad name;rm'), call('a'), call('b')])), 7, 3), [
    { role: 'agent', text: 'Hi', at: 7, task: 3 }, { role: 'agent', text: 'Used a', at: 7, kind: 'action', task: 3 },
    { role: 'agent', text: 'Used a', at: 7, kind: 'action', task: 3 }, { role: 'agent', text: 'Used b', at: 7, kind: 'action', task: 3 }], 'no later time: all at the message\'s');
  assert.deepEqual(recordMessages(ev('message', asst([text('Hi'), call('a'), call('b'), call('c')])), 100, 1, 160).map((m) => m.at), [100, 100, 120, 140], 'spread evenly in order up to the next event');
  assert.deepEqual(recordMessages(ev('message', asst([call('a'), call('b')])), 100, 1, 50).map((m) => m.at), [100, 100], 'a next event earlier than this one: no spread');
  assert.deepEqual(recordMessages(ev('message', toolResult('a')), 1, 1), []);
  assert.deepEqual(recordMessages(ev('input', { message: { role: 'system-message', content: 'x' } }), 1, 1), []);
  assert.deepEqual(recordMessages({ kind: 'input', body: '{bad' }, 1, 1), []);
  assert.deepEqual(recordMessages(ev('turnStart', { message: { role: 'user', content: 'x' } }), 1, 1), []);
  assert.equal(recordMessages(ev('input', user('y'.repeat(100001))), 1, 1)[0].text.length, 100000);
  const exact = '  code\r\n\n\n\tline  \n';
  assert.equal(recordMessages(ev('input', user(exact)), 1, 1)[0].text, exact);
  assert.equal(detailMessages(ev('message', asst([text(exact)])), 1, 1)[0].text, exact);
});

const turnStart = (id) => ({ kind: 'turnStart', turnId: id });
const turnEnd = (id) => ({ kind: 'turnEnd', turnId: id, status: 'done' });
const lifecycle = { kind: 'input', message: { role: 'system-message', kind: 'tab_lifecycle', content: [text('LIFECYCLE-SECRET')] } };
const T = 'taskTAIL0001', U = 'taskUUUU0005';
function tailDb(file, sessions) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  const ins = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  db.exec('BEGIN');
  for (const [session, list] of Object.entries(sessions)) list.forEach(([at, kind, body], i) => ins.run(session, i + 1, at, kind, JSON.stringify(body)));
  db.exec('COMMIT');
  db.close();
}
const TAIL = [
  [FROM - 90000, 'input', user('HISTORY-SECRET older ask')],
  [FROM - 90000, 'turnStart', turnStart('t0')],
  [FROM - 80000, 'message', asst([text('HISTORY reply')])],
  [FROM - 79990, 'turnEnd', turnEnd('t0')],
  [FROM - 1, 'input', user('PRE-ROLL command: record and file the invoices')],
  [FROM - 1, 'turnStart', turnStart('t1')],
  [FROM + 1000, 'message', asst([text('IN-WINDOW working'), call('repl')])],
  [FROM + 1100, 'message', toolResult('repl')],
  [TO, 'message', asst([call('navigate')])],
  [TO + 1000, 'message', asst([thinking, text('Checking the totals'), call('repl'), call('read_file')])],
  [TO + 1500, 'message', toolResult('repl')],
  [TO + 2000, 'input', lifecycle],
  [TO + 3000, 'message', asst([thinking, text('Done: 3 invoices filed')])],
  [TO + 3010, 'turnEnd', turnEnd('t1')],
  [TO + 3200, 'input', lifecycle],
  [TO + 5000, 'input', user('NEXT-SECRET follow-up')],
  [TO + 5000, 'turnStart', turnStart('t2')],
  [TO + 6000, 'message', asst([text('NEXT-TURN-SECRET reply')])],
  [TO + 6010, 'turnEnd', turnEnd('t2')],
];
const TAIL_EXPECT = [
  { role: 'agent', text: 'Checking the totals', at: TO + 1000, task: 1 },
  { role: 'agent', text: 'Used repl', at: TO + 1000, kind: 'action', task: 1 },
  { role: 'agent', text: 'Used read_file', at: TO + 1250, kind: 'action', task: 1 },
  { role: 'agent', text: 'Done: 3 invoices filed', at: TO + 3000, kind: 'result', task: 1 },
];
const tailLeaks = (x) => [...SECRET_WORDS, 'IN-WINDOW', 'NEXT', 'navigate', T, U, 'LIFECYCLE'].filter((s) => JSON.stringify(x).includes(s));

test('tail: only the linked task\'s reply after Stop to the end of the same turn; no window, history or next turn', async () => {
  const file = path.join(tmp, 'tail.sqlite');
  tailDb(file, { [T]: TAIL, [U]: [[FROM + 10, 'turnStart', turnStart('u1')], [TO + 1000, 'message', asst([text('U-SECRET other task reply')])]] });
  const spy = spying();
  const logs = [];
  const r = await createAsideRecorder({ dbPath: file, sqlite: spy.sqlite, log: (m) => logs.push(m) }).run({ from: FROM, to: TO, session: T, tailTo: TO + 60000 });
  assert.deepEqual(r, { ok: true, messages: TAIL_EXPECT, done: true });
  assert.deepEqual(tailLeaks(r), []);
  assert.deepEqual(spy.bodies, [T + '#12', T + '#13', T + '#11', T + '#10'], 'only the tail up to turnEnd: the system input checked, the messages by key');
  assert.ok(spy.sql.every((q) => !/SELECT body/.test(q) || /session = \? AND seq = \?/.test(q)), 'every body read is by key');
  assert.deepEqual(logs, ['aside-record tail 4 messages from 1 tasks (done)']);
  const o = await openAsideDb({ dbPath: file });
  try {
    assert.deepEqual(readAsideTail(o.db, { to: TO, tailTo: TO + 60000, session: U }), { ok: true, messages: [{ role: 'agent', text: 'U-SECRET other task reply', at: TO + 1000, task: 1 }], done: false }, 'the other task only by its own id');
    assert.deepEqual(readAsideTail(o.db, { to: TO + 3010, tailTo: TO + 60000, session: T }), { ok: true, messages: [], done: true }, 'a turn ended by Stop: nothing, not the next turn');
    assert.deepEqual(readAsideTail(o.db, { to: TO + 3200, tailTo: TO + 60000, session: T }), { ok: true, messages: [], done: true }, 'after the turn end, before the next ask');
    assert.deepEqual(readAsideTail(o.db, { to: TO + 999, tailTo: TO + 60000, session: T }).messages, TAIL_EXPECT, 'strictly after Stop');
    assert.deepEqual(readAsideTail(o.db, { to: TO + 1000, tailTo: TO + 60000, session: T }).messages, TAIL_EXPECT.slice(3), 'a row at Stop belongs to the recording');
    assert.deepEqual(readAsideTail(o.db, { to: TO, tailTo: TO + 60000, session: 'taskNONE99' }), { ok: true, messages: [], done: true }, 'no such task: nothing to wait for');
  } finally { o.db.close(); }
});

test('tail: the turn ends at turnEnd only, or at a new turn or the person\'s next message; never at results or system messages', async () => {
  const file = path.join(tmp, 'tail-ends.sqlite');
  const open = [[FROM, 'input', user('PRE-ROLL ask')], [FROM, 'turnStart', turnStart('a')], [FROM + 10, 'message', asst([text('IN-WINDOW')])]];
  tailDb(file, {
    taskRESULTS1: [...open, [TO + 10, 'message', toolResult('repl')], [TO + 20, 'input', lifecycle], [TO + 30, 'message', { kind: 'message', message: { role: 'system-message', content: [text('SYSTEM-SECRET')] } }], [TO + 40, 'message', asst([text('Still going'), call('repl')])]],
    taskNEXTUSER: [...open, [TO + 10, 'message', asst([text('Almost')])], [TO + 20, 'input', user('NEXT-SECRET steer')], [TO + 30, 'message', asst([text('NEXT-SECRET answer')])]],
    taskNEWTURN1: [...open, [TO + 10, 'message', asst([text('Last words')])], [TO + 20, 'turnStart', turnStart('b')], [TO + 30, 'message', asst([text('NEXT-SECRET turn')])]],
    taskUNKNOWN1: [[FROM, 'input', user('PRE-ROLL ask')], [FROM, 'turnBegin', { kind: 'turnBegin' }], [TO + 10, 'message', asst([text('NEXT-SECRET')])]],
    taskODDINPUT: [...open, [TO + 10, 'message', asst([text('Before')])], [TO + 20, 'input', { kind: 'input', message: { role: 'human', content: 'NEXT-SECRET' } }], [TO + 30, 'message', asst([text('NEXT-SECRET after')])]],
    taskNOTURNS1: [[FROM + 10, 'message', asst([text('IN-WINDOW')])], [TO + 10, 'message', asst([text('Reply')])], [TO + 20, 'turnEnd', turnEnd('x')], [TO + 30, 'message', asst([text('NEXT-SECRET')])]],
  });
  const rec = createAsideRecorder({ dbPath: file });
  const get = (session) => rec.run({ from: FROM, to: TO, session, tailTo: TO + 60000 });
  const a = await get('taskRESULTS1');
  assert.deepEqual(a, { ok: true, messages: [{ role: 'agent', text: 'Still going', at: TO + 40, task: 1 }, { role: 'agent', text: 'Used repl', at: TO + 40, kind: 'action', task: 1 }], done: false }, 'still open: no result yet');
  assert.deepEqual(tailLeaks(a), []);
  const b = await get('taskNEXTUSER');
  assert.deepEqual(b, { ok: true, messages: [{ role: 'agent', text: 'Almost', at: TO + 10, kind: 'result', task: 1 }], done: true });
  assert.deepEqual(await get('taskNEWTURN1'), { ok: true, messages: [{ role: 'agent', text: 'Last words', at: TO + 10, kind: 'result', task: 1 }], done: true });
  assert.deepEqual(await get('taskNOTURNS1'), { ok: true, messages: [], done: true }, 'no turnStart before Stop: fail closed');
  assert.deepEqual(await get('taskUNKNOWN1'), { ok: true, messages: [], done: true }, 'unknown markers are not a turn');
  assert.deepEqual(await get('taskODDINPUT'), { ok: true, messages: [{ role: 'agent', text: 'Before', at: TO + 10, kind: 'result', task: 1 }], done: true }, 'an input of unknown shape ends the tail');
});

// What the person asked while the task worked, and Aside answers in a turn of its own after the one that ran at Stop.
const asks = (words, requestId, mode = 'followUp') => ({ ...user(words), requestId, mode });
const begins = (turnId, requestId, inputSeq) => ({ kind: 'turnStart', turnId, requestId, ...(inputSeq && { inputSeq }) });
const QUESTION = [
  [FROM - 1, 'input', asks('PRE-ROLL compare the pages', 'r1', 'prompt')],
  [FROM - 1, 'turnStart', begins('t1', 'r1', 1)],
  [FROM + 1000, 'input', asks('Which page came first?', 'r2')],
  [TO + 3000, 'message', asst([text('Result: both pages compared')])],
  [TO + 3010, 'turnEnd', turnEnd('t1')],
];
const ANSWER = [
  [TO + 3030, 'turnStart', begins('t2', 'r2', 3)],
  [TO + 3100, 'input', { ...lifecycle, mode: 'notice', requestId: 'r3', quiet: true }],
  [TO + 7600, 'message', asst([thinking, text('The tide page came first')])],
  [TO + 12000, 'message', asst([text('Anything else?')])],
  [TO + 12010, 'turnEnd', turnEnd('t2')],
];
const LATER = [
  [TO + 13000, 'input', asks('NEXT-SECRET new work', 'r4', 'prompt')],
  [TO + 13010, 'turnStart', begins('t3', 'r4', 11)],
  [TO + 14000, 'message', asst([text('NEXT-SECRET reply')])],
];
const RESULT = { role: 'agent', text: 'Result: both pages compared', at: TO + 3000, kind: 'result', task: 1 };
const ANSWERS = [{ role: 'agent', text: 'The tide page came first', at: TO + 7600, task: 1 }, { role: 'agent', text: 'Anything else?', at: TO + 12000, task: 1 }];

test('tail: the turn that answers what the person asked before Stop belongs to it; no later request does', async () => {
  const file = path.join(tmp, 'tail-question.sqlite');
  const at = (rows, n, change) => rows.map((r, i) => i === n ? change(r) : r);
  const before = QUESTION.slice(0, 3), work = [[TO + 4000, 'turnStart', begins('t9', 'r9', 6)], [TO + 5000, 'message', asst([text('NEXT-SECRET reply')])], [TO + 6000, 'turnEnd', turnEnd('t9')]];
  tailDb(file, {
    taskANSWERED: [...QUESTION, ...ANSWER, ...LATER],
    taskNOTURN01: QUESTION,
    taskUNRELATE: [...QUESTION, ...work],
    taskAFTERSTP: [...at(QUESTION, 2, () => [FROM + 1000, 'message', asst([text('IN-WINDOW')])]), [TO + 3020, 'input', asks('NEXT-SECRET after Stop', 'r9')], [TO + 3030, 'turnStart', begins('t9', 'r9', 6)], [TO + 5000, 'message', asst([text('NEXT-SECRET reply')])]],
    taskSTEERED1: [...at(QUESTION, 2, ([t, k]) => [t, k, asks('Also the tide', 'r2', 'steer')]), ...work],
    taskBYREQID1: [...QUESTION, ...at(ANSWER, 0, ([t, k]) => [t, k, begins('t2', 'r2')]), ...LATER],
    taskNOTSAID1: [...QUESTION, ...at(ANSWER, 0, ([t, k]) => [t, k, turnStart('t2')])],
    taskTWOASKS1: [...before, [FROM + 2000, 'input', asks('And the second?', 'r5')], ...QUESTION.slice(3),
      ...ANSWER, [TO + 12020, 'turnStart', begins('t5', 'r5', 4)], [TO + 15000, 'message', asst([text('The domains page')])], [TO + 15010, 'turnEnd', turnEnd('t5')], [TO + 15020, 'turnStart', turnStart('t6')], [TO + 15030, 'message', asst([text('NEXT-SECRET')])]],
  });
  const spy = spying(), rec = createAsideRecorder({ dbPath: file, sqlite: spy.sqlite });
  const get = (session, ms = 60000, o = {}) => rec.run({ from: FROM, to: TO, session, tailTo: TO + ms, ...o });
  assert.deepEqual(await get('taskANSWERED'), { ok: true, messages: [RESULT, ...ANSWERS], done: true });
  assert.ok(!spy.bodies.some(b => b === 'taskANSWERED#3' || b === 'taskANSWERED#11'), 'neither question is read, only which turn it began');
  assert.deepEqual((await get('taskANSWERED', 60000, { detail: true })).messages.map(m => [m.text, m.kind]),
    [[RESULT.text, 'result'], ['THINKING-SECRET', 'thinking'], [ANSWERS[0].text, undefined], [ANSWERS[1].text, undefined]], 'the result of the task stays its result');
  assert.deepEqual(await get('taskANSWERED', 2000), { ok: true, messages: [], done: false });
  assert.deepEqual(await get('taskANSWERED', 8000), { ok: true, messages: [RESULT, ANSWERS[0]], done: false, closedAt: TO + 3010 }, 'the answer is on its way');
  assert.deepEqual(await get('taskNOTURN01', 12000), { ok: true, messages: [RESULT], done: false, closedAt: TO + 3010 });
  assert.deepEqual(await get('taskNOTURN01', 14000), { ok: true, messages: [RESULT], done: true }, 'no turn came: the end');
  for (const task of ['taskUNRELATE', 'taskAFTERSTP', 'taskSTEERED1', 'taskNOTSAID1']) {
    assert.deepEqual(await get(task), { ok: true, messages: [RESULT], done: true }, task);
  }
  assert.deepEqual((await get('taskBYREQID1')).messages, [RESULT, ...ANSWERS], 'an Aside that names only the request');
  assert.deepEqual((await get('taskTWOASKS1')).messages.map(m => m.text), [RESULT.text, ...ANSWERS.map(m => m.text), 'The domains page']);
  assert.equal((await get('taskTWOASKS1')).done, true);
});

test('tail: hard cap at Stop + 180 s, tool spread clipped to the limit, a newly arriving reply is read on the next ask', async () => {
  const file = path.join(tmp, 'tail-grow.sqlite');
  tailDb(file, { [T]: TAIL.slice(0, 11), [U]: [[FROM, 'turnStart', turnStart('u')], [TO + MAX_TAIL_MS - 1, 'message', asst([text('Late but in')])], [TO + MAX_TAIL_MS + 1, 'message', asst([text('TOO-LATE-SECRET')])], [TO + MAX_TAIL_MS + 2, 'turnEnd', turnEnd('u')]] });
  const rec = createAsideRecorder({ dbPath: file });
  const capped = await rec.run({ from: FROM, to: TO, session: U, tailTo: TO + 10 * MAX_TAIL_MS });
  assert.deepEqual(capped, { ok: true, messages: [{ role: 'agent', text: 'Late but in', at: TO + MAX_TAIL_MS - 1, task: 1 }], done: false }, 'nothing past Stop + 180 s, the end there unseen');
  const early = await rec.run({ from: FROM, to: TO, session: T, tailTo: TO + 1200 });
  assert.deepEqual(early, { ok: true, messages: [TAIL_EXPECT[0], TAIL_EXPECT[1], { ...TAIL_EXPECT[2], at: TO + 1100 }], done: false }, 'tools spread up to the limit');
  const w = new DatabaseSync(file);
  const ins = w.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  TAIL.slice(11).forEach(([at, kind, body], i) => ins.run(T, 12 + i, at, kind, JSON.stringify(body)));
  w.close();
  assert.deepEqual(await rec.run({ from: FROM, to: TO, session: T, tailTo: TO + 4000 }), { ok: true, messages: TAIL_EXPECT, done: true }, 'the reply that arrived since');
});

test('tail: needs the recording\'s own task (session or unique key), a valid limit; overflow keeps the result', async () => {
  const file = path.join(tmp, 'tail-key.sqlite');
  const extensionId = 'b'.repeat(32), key = 'key:tail';
  const url = `chrome-extension://${extensionId}/agent.html?cmd=open&key=key%3Atail&agent=aside`;
  const opened = { kind: 'message', message: { role: 'toolResult', content: [text('Opened "' + url + '"')] } };
  tailDb(file, { [T]: [...TAIL.slice(0, 7), [FROM + 1050, 'message', opened], ...TAIL.slice(7)], [U]: [[FROM, 'turnStart', turnStart('u')], [TO + 100, 'message', asst([text('U-SECRET')])]] });
  const spy = spying();
  const rec = createAsideRecorder({ dbPath: file, sqlite: spy.sqlite });
  for (const w of [{ tailTo: TO + 1 }, { tailTo: TO + 1, session: null }, { tailTo: TO - 1, session: T }, { tailTo: NaN, session: T }, { tailTo: String(TO + 1), session: T }, { tailTo: null, session: T }, { tailTo: Infinity, session: T }, { tailTo: TO + 1, session: 'bad id!' }]) {
    const r = await rec.run({ from: FROM, to: TO, ...w });
    assert.deepEqual([r.ok, r.code, r.messages], [false, 'bad_request', []], JSON.stringify(w));
  }
  assert.deepEqual(spy.sql, [], 'no panel tail: nothing opened without the task');
  const linked = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, key, extensionId, tailTo: TO + 60000 });
  assert.deepEqual(linked, { ok: true, messages: TAIL_EXPECT, done: true });
  assert.equal((await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, key: 'key:other', extensionId, tailTo: TO + 60000 })).code, 'unlinked');
  assert.equal((await createAsideRecorder({ dbPath: file }).run({ from: TO + 1, to: TO + 2, key, extensionId, tailTo: TO + 60000 })).code, 'unlinked', 'the key must be in the window');

  const big = path.join(tmp, 'tail-big.sqlite');
  const rows = [[FROM, 'turnStart', turnStart('z')]];
  for (let i = 0; i < CHAT_PER_RECORDING + 10; i++) rows.push([TO + 1 + i, 'message', asst([text('m' + i)])]);
  rows.push([TO + 5000, 'message', asst([text('"\\'.repeat(1900) + 'huge')])], [TO + 5001, 'message', asst([{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }])]);
  rows.push([TO + 6000, 'message', asst([text('FINAL answer'), call('finish')])], [TO + 6001, 'turnEnd', turnEnd('z')], [TO + 7000, 'message', asst([text('NEXT-SECRET')])]);
  tailDb(big, { [T]: rows });
  const r = await createAsideRecorder({ dbPath: big }).run({ from: FROM, to: TO, session: T, tailTo: TO + MAX_TAIL_MS });
  assert.equal(r.truncated, true);
  assert.equal(r.done, true);
  assert.equal(r.messages.length, CHAT_PER_RECORDING);
  assert.deepEqual(r.messages.slice(-2), [{ role: 'agent', text: 'FINAL answer', at: TO + 6000, kind: 'result', task: 1 }, { role: 'agent', text: 'Used finish', at: TO + 6000, kind: 'action', task: 1 }]);
  assert.ok(!r.messages.some((m) => m.text.startsWith('x')) && !r.messages.some((m) => m.text === 'm0'), 'oversized event skipped, the oldest dropped');
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'aside-record', id: 'x'.repeat(40), ...r })) < 1024 * 1024);
});

// The bridge: hello says whether Aside's file exists; the extension's native aside-record is answered; no socket
// client reaches it.
test('host: hello carries asideAvailable; native aside-record answered; sockets cannot ask for it', { timeout: 60000 }, async () => {
  const run = async (asideDb, body) => {
    const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovasrech-'));
    const hostDir = path.join(hostRoot, 'agent');
    const steer = fs.mkdtempSync(path.join(os.tmpdir(), 'ovasrecs-'));
    const proc = spawn(process.execPath, [path.join(root, 'tests/aside-host.mjs'), 'chrome-extension://olplfnonafpagchbloonfimafnjienhj/'],
      { env: Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: hostDir, OFFVIEW_ASIDE_DB: asideDb, OFFVIEW_TEST_ASIDE: steer }), stdio: ['pipe', 'pipe', 'inherit'] });
    try {
      const dec = nativeDecoder();
      const got = [];
      proc.stdout.on('data', (c) => got.push(...dec.push(c)));
      const wait = async (pred) => { for (let i = 0; i < 1200; i++) { const m = got.find(pred); if (m) return m; await sleep(25); } return null; };
      const send = (m) => proc.stdin.write(encodeNative(m));
      await body({ got, wait, send, hostDir, steer });
    } finally {
      await stopProcs([proc]);
      removeDir(hostRoot);
      removeDir(steer);
    }
  };
  await run(dbPath, async ({ got, wait, send, hostDir, steer }) => {
    const hello = await wait((x) => x.type === 'hello');
    assert.equal(hello.asideAvailable, true);
    send({ type: 'aside-record', id: 7, from: FROM, to: TO });
    const m = await wait((x) => x.type === 'aside-record' && x.id === 7);
    assert.deepEqual(m, { type: 'aside-record', id: 7, ok: true, messages: EXPECT });
    send({ type: 'aside-record', id: 8, from: 'x', to: TO });
    assert.equal((await wait((x) => x.type === 'aside-record' && x.id === 8)).code, 'bad_request');
    send({ type: 'aside-record', id: 9, from: FROM, to: TO, session: Y });
    assert.deepEqual((await wait((x) => x.type === 'aside-record' && x.id === 9)).messages.map((m) => [m.task, m.text]), [[1, 'Check the shipping status'], [1, 'Shipped yesterday'], [1, 'Used click']]);
    const log = fs.readFileSync(path.join(hostDir, 'host.log'), 'utf8');
    assert.match(log, /aside-record 12 messages from 2 tasks/);
    assert.ok(!log.includes('invoices') && !log.includes(X), 'the log has counts, not words or ids');
    assert.ok(!fs.existsSync(path.join(steer, 'asked.jsonl')), 'no window is shown');

    const offview = new Offview({ dir: hostDir, client: 'cli', timeoutMs: 3000 });
    const pend = offview.call('aside.record', { from: FROM, to: TO }).catch((e) => e);
    const fwd = await wait((x) => x.type === 'req' && x.req?.cmd === 'aside.record');
    assert.ok(fwd, 'a socket command goes to the extension\'s router as any other');
    send({ type: 'res', id: fwd.id, json: JSON.stringify({ v: 1, id: null, ok: false, error: { code: 'unknown_command', message: 'no' } }) });
    await pend;
    assert.equal(got.filter((x) => x.type === 'aside-record').length, 3, 'the bridge read nothing for it');
  });
  await run(path.join(tmp, 'absent.sqlite'), async ({ wait, send }) => {
    const hello = await wait((x) => x.type === 'hello');
    assert.equal(hello.asideAvailable, false);
    send({ type: 'aside-record', id: 1, from: FROM, to: TO });
    const m = await wait((x) => x.type === 'aside-record' && x.id === 1);
    assert.deepEqual([m.ok, m.code, m.messages], [false, 'no_file', []]);
  });
});

// Detail mode ({ detail: true }): what Aside shows the person expanded. The explicit task's own opening request (and
// its visible intro before Record) stamped at Record with opening: true; never signatures, redacted reasoning, tool
// code or arguments beyond allowlisted titles, results, system messages or typed values.
const shown = (t) => ({ type: 'thinking', thinking: t, thinkingSignature: 'SIGNATURE-SECRET' });
const hidden = { type: 'thinking', thinking: 'REDACTED-SECRET', redacted: true, thinkingSignature: 'SIGNATURE-SECRET' };
const redactedBlock = { type: 'redacted_thinking', data: 'REDACTED-SECRET' };
const repl = (title) => ({ type: 'toolCall', name: 'repl', arguments: { title, code: 'CODE-SECRET await page.fill("#pw", "hunter2")' } });
const typed = { type: 'toolCall', name: 'type', arguments: { text: 'TYPED-SECRET hunter2', ref: 'e12' } };
const todos = { type: 'toolCall', name: 'write_todos', arguments: { todos: [{ content: 'Open the invoices page', status: 'in_progress' }, { content: 'File three invoices', status: 'pending' }], merge: 'ARGS-SECRET' } };
const ask = { type: 'toolCall', name: 'ask_user', arguments: { question: 'Which month?\nJanuary or February', options: ['ARGS-SECRET'] } };
const OPENER = 'Record this:\nfile the invoices\n\n  - all three\nthanks';
const D = 'taskDETAIL01';
const DETAIL = [
  [FROM - 90000, 'input', user('HISTORY-SECRET older ask')],
  [FROM - 90000, 'turnStart', turnStart('t0')],
  [FROM - 80000, 'message', asst([text('HISTORY reply')])],
  [FROM - 79990, 'turnEnd', turnEnd('t0')],
  [FROM - 5000, 'input', user(OPENER)],
  [FROM - 5000, 'turnStart', turnStart('t1')],
  [FROM - 4000, 'message', asst([shown('Intro reasoning summary'), text('I will record this first.'), repl('Open Offview'), todos])],
  [FROM - 3900, 'message', toolResult('repl')],
  [FROM - 3800, 'input', lifecycle],
  [FROM - 3000, 'input', user('STEER-SECRET also cc finance')],
  [FROM - 2000, 'message', asst([text('PRESTEER-SECRET reply')])],
  [FROM + 1000, 'message', asst([shown('Looking at the list\nthen the totals'), hidden, redactedBlock, text('Line one\nLine two'), repl('Open the invoices page'), typed, ask])],
  [FROM + 1100, 'message', toolResult('repl')],
  [FROM + 2000, 'input', user('January,\nplease')],
  [FROM + 3000, 'message', asst([{ type: 'toolCall', name: 'repl', arguments: { code: 'CODE-SECRET' } }, { type: 'image', data: 'IMAGE-SECRET' }])],
  [TO, 'message', asst([text('Filed.')])],
  [TO + 1000, 'message', asst([shown('Checking after Stop'), text('Done: 3 invoices filed'), repl('Close the tabs')])],
  [TO + 1500, 'turnEnd', turnEnd('t1')],
  [TO + 2000, 'message', asst([text('NEXT-SECRET')])],
];
const DETAIL_WINDOW = [
  { role: 'agent', text: 'Looking at the list\nthen the totals', at: FROM + 1000, kind: 'thinking', task: 1 },
  { role: 'agent', text: 'Line one\nLine two', at: FROM + 1000, task: 1 },
  { role: 'agent', text: 'Open the invoices page', at: FROM + 1000, kind: 'action', task: 1 },
  { role: 'agent', text: 'Used type', at: FROM + 1033, kind: 'action', task: 1 },
  { role: 'agent', text: 'Which month?\nJanuary or February', at: FROM + 1066, kind: 'question', task: 1 },
  { role: 'person', text: 'January,\nplease', at: FROM + 2000, kind: 'instruction', task: 1 },
  { role: 'agent', text: 'Used repl', at: FROM + 3000, kind: 'action', task: 1 },
  { role: 'agent', text: 'Filed.', at: TO, task: 1 },
];
const DETAIL_OPENING = [
  { role: 'person', text: 'Record this:\nfile the invoices\n\n  - all three\nthanks', at: FROM, kind: 'instruction', task: 1, opening: true },
  { role: 'agent', text: 'Intro reasoning summary', at: FROM, kind: 'thinking', task: 1, opening: true },
  { role: 'agent', text: 'I will record this first.', at: FROM, task: 1, opening: true },
  { role: 'agent', text: 'Open Offview', at: FROM, kind: 'action', task: 1, opening: true },
  { role: 'agent', text: '- Open the invoices page\n- File three invoices', at: FROM, kind: 'checklist', task: 1, opening: true },
];
const detailLeaks = (x) => [...SECRET_WORDS, 'SIGNATURE', 'REDACTED', 'CODE-SECRET', 'TYPED', 'IMAGE', 'STEER', 'NEXT', 'thinkingSignature', 'e12', 'in_progress', D].filter((s) => JSON.stringify(x).includes(s));

test('detail checkpoints read the opening once and place whole calls only when their clock is final', async () => {
  const file = path.join(tmp, 'detail-checkpoint.sqlite');
  const bash = { type: 'toolCall', name: 'bash', arguments: { title: 'Show progress', command: 'echo Ready' } };
  const output = { message: { role: 'toolResult', toolName: 'bash', toolCallId: 'test', content: [text('Ready')] } };
  tailDb(file, { [D]: [...DETAIL.slice(0, 11),
    [FROM + 100, 'message', asst([shown('Plan'), bash, todos, ask, text('Waiting')])],
    [FROM + 400, 'message', output],
    [FROM + 500, 'message', asst([call('read_file'), repl('Continue')])],
    [FROM + 700, 'input', user('Go ahead')],
  ] });
  const rec = createAsideRecorder({ dbPath: file });
  const read = (since, to) => rec.run({ from: FROM, session: D, detail: true, since, to: FROM + to });
  assert.deepEqual((await read(FROM, 10)).messages, DETAIL_OPENING);
  const one = await read(FROM + 10, 200);
  assert.equal(one.pendingAt, FROM + 100);
  const timed = r => r.messages.map(m => [m.kind, m.at - FROM, m.text]);
  assert.deepEqual(timed(one), [['thinking', 100, 'Plan'], ['action', 100, 'Show progress'], ['command', 100, 'echo Ready']]);
  const two = await read(one.pendingAt, 600);
  assert.equal(two.pendingAt, FROM + 500);
  assert.deepEqual(timed(two), [...timed(one), ['checklist', 200, DETAIL_OPENING.at(-1).text], ['question', 300, ask.arguments.question],
    [undefined, 300, 'Waiting'], ['output', 400, 'Ready']]);
  const three = await read(two.pendingAt, 750);
  assert.deepEqual(timed(three), [['action', 600, 'Continue'], ['instruction', 700, 'Go ahead']]);
  assert.deepEqual((await read(undefined, 750)).messages, [...DETAIL_OPENING, ...two.messages, ...three.messages]);
  assert.deepEqual(detailLeaks([one, two, three]), []);
});

test('detail: explicit task gets its own opening request and visible intro at Record, then the window with shown reasoning, plans, questions, titles', async () => {
  const file = path.join(tmp, 'detail.sqlite');
  tailDb(file, { [D]: DETAIL, [Y]: [[FROM + 1500, 'input', user('Y-SECRET other task')]] });
  const logs = [];
  const r = await createAsideRecorder({ dbPath: file, log: (m) => logs.push(m) }).run({ from: FROM, to: TO, session: D, detail: true });
  assert.deepEqual(r, { ok: true, messages: [...DETAIL_OPENING, ...DETAIL_WINDOW] });
  assert.deepEqual(detailLeaks(r), []);
  assert.ok(!JSON.stringify(r).includes('Y-SECRET'), 'only the explicit task');
  assert.deepEqual(logs, ['aside-record 13 messages from 1 tasks'], 'counts, not words');
  for (const m of r.messages) assert.deepEqual(Object.keys(m).filter((k) => !['role', 'text', 'at', 'kind', 'task', 'opening'].includes(k)), []);
  const plain = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, session: D });
  assert.deepEqual(plain, await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, session: D, detail: false }), 'detail: false is the ordinary mode');
  assert.ok(!plain.messages.some((m) => m.opening || m.kind === 'thinking' || m.kind === 'question' || m.kind === 'plan'), 'ordinary mode unchanged: no opening, reasoning, plans or questions');
  assert.deepEqual(plain.messages.map((m) => m.text), ['Line one\nLine two', 'Used repl', 'Used type', 'Used ask_user', 'January,\nplease', 'Used repl', 'Filed.']);
});

test('detail: no opening for the panel (all tasks) or the key fallback; window only, every task', async () => {
  const file = path.join(tmp, 'detail-key.sqlite');
  const extensionId = 'c'.repeat(32), key = 'key:detail';
  const url = `chrome-extension://${extensionId}/agent.html?cmd=open&key=key%3Adetail&agent=aside`;
  const opened = { kind: 'message', message: { role: 'toolResult', content: [text('Opened "' + url + '"')] } };
  tailDb(file, { [D]: [...DETAIL.slice(0, 11), [FROM + 500, 'message', opened], ...DETAIL.slice(11)], [Y]: [[FROM + 1500, 'input', user('Other task ask')]] });
  const viaKey = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, key, extensionId, detail: true });
  assert.deepEqual(viaKey, { ok: true, messages: DETAIL_WINDOW });
  const panel = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, detail: true });
  assert.ok(panel.ok && !panel.messages.some((m) => m.opening));
  assert.deepEqual(panel.messages.filter((m) => m.task === 1), DETAIL_WINDOW);
  assert.deepEqual(panel.messages.filter((m) => m.task === 2).map((m) => m.text), ['Other task ask']);
  assert.deepEqual(detailLeaks(viaKey), []);
});

test('detail: the opening fails closed and stays bound to the turn running at Record', async () => {
  const file = path.join(tmp, 'detail-closed.sqlite');
  const idle = 'taskIDLE0001', bare = 'taskBARE0001', inside = 'taskINSIDE01', sysonly = 'taskSYSONLY1';
  tailDb(file, {
    [idle]: [[FROM - 9000, 'input', user('HISTORY-SECRET done ask')], [FROM - 9000, 'turnStart', turnStart('a')], [FROM - 8000, 'message', asst([text('HISTORY reply')])], [FROM - 7000, 'turnEnd', turnEnd('a')], [FROM + 10, 'message', asst([text('In window')])]],
    [bare]: [[FROM - 9000, 'input', user('HISTORY-SECRET no markers')], [FROM + 10, 'message', asst([text('In window')])]],
    [inside]: [[FROM - 9000, 'input', user('HISTORY-SECRET earlier')], [FROM - 9000, 'turnEnd', turnEnd('z')], [FROM, 'input', user('Record this now')], [FROM, 'turnStart', turnStart('b')], [FROM + 10, 'message', asst([text('In window')])]],
    [sysonly]: [[FROM - 9000, 'input', user('HISTORY-SECRET previous turn')], [FROM - 8000, 'turnEnd', turnEnd('y')], [FROM - 100, 'input', lifecycle], [FROM - 100, 'turnStart', turnStart('c')], [FROM + 10, 'message', asst([text('In window')])]],
  });
  const rec = createAsideRecorder({ dbPath: file });
  const get = (session) => rec.run({ from: FROM, to: TO, session, detail: true });
  assert.deepEqual(await get(idle), { ok: true, messages: [{ role: 'agent', text: 'In window', at: FROM + 10, task: 1 }] }, 'the turn ended before Record: no opening');
  assert.deepEqual(await get(bare), { ok: true, messages: [{ role: 'agent', text: 'In window', at: FROM + 10, task: 1 }] }, 'no turn marker: no opening');
  assert.deepEqual(await get(inside), { ok: true, messages: [{ role: 'person', text: 'Record this now', at: FROM, kind: 'instruction', task: 1 }, { role: 'agent', text: 'In window', at: FROM + 10, task: 1 }] }, 'an opener inside the window is the window\'s own message');
  assert.deepEqual(await get(sysonly), { ok: true, messages: [{ role: 'agent', text: 'In window', at: FROM + 10, task: 1 }] }, 'a turn started by a system message: no person opening, never the previous turn\'s');
  const empty = await createAsideRecorder({ dbPath: path.join(tmp, 'detail.sqlite') }).run({ from: FROM - 100, to: FROM - 50, session: D, detail: true });
  assert.deepEqual(empty, { ok: true, messages: DETAIL_OPENING.map((m) => ({ ...m, at: FROM - 100 })) }, 'a quiet window still carries the opening and its intro, stamped at Record');
  assert.equal(empty.messages[0].text, OPENER, 'a quiet window still carries the opening');
  assert.ok(empty.messages.every((m) => m.opening && m.at === FROM - 100));
  assert.deepEqual(detailLeaks(empty), []);
});

test('detail: tail after Stop keeps shown reasoning and titles to the end of the same turn, final text is the result', async () => {
  const file = path.join(tmp, 'detail-tail.sqlite');
  tailDb(file, { [D]: DETAIL });
  const r = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, session: D, tailTo: TO + 60000, detail: true });
  assert.deepEqual(r, { ok: true, done: true, messages: [
    { role: 'agent', text: 'Checking after Stop', at: TO + 1000, kind: 'thinking', task: 1 },
    { role: 'agent', text: 'Done: 3 invoices filed', at: TO + 1000, kind: 'result', task: 1 },
    { role: 'agent', text: 'Close the tabs', at: TO + 1000, kind: 'action', task: 1 },
  ] });
  const plain = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, session: D, tailTo: TO + 60000 });
  assert.deepEqual(plain.messages.map((m) => [m.text, m.kind]), [['Done: 3 invoices filed', 'result'], ['Used repl', 'action']], 'ordinary tail unchanged');
});

test('detail: an interrupted closing turn keeps progress without reporting it as the answer', async () => {
  const file = path.join(tmp, 'interrupted-tail.sqlite');
  const progress = [TO + 10, 'message', asst('Checking one more reference.')];
  const open = [[FROM, 'turnStart', turnStart('t')], progress];
  const closed = [TO + 40, 'turnEnd', turnEnd('t')];
  tailDb(file, {
    cancelled: [...open, [TO + 20, 'turnEnd', { ...turnEnd('t'), status: 'cancelled' }]],
    stopped: [...open, [TO + 20, 'input', user('Never mind.')], [TO + 30, 'message', asst('Other reply')], closed],
    restarted: [...open, [TO + 20, 'turnStart', turnStart('next')], [TO + 30, 'message', asst('Other reply')]],
    unfinished: [...open, [TO + 20, 'message', asst([repl('Read the second source')])], closed],
    oversized: [...open, [TO + 20, 'message', asst('x'.repeat(MAX_BODY))], closed],
    toolUse: [...open, [TO + 20, 'message', { message: { role: 'assistant', stopReason: 'toolUse',
      content: [text('I will check again.'), repl('Verify')] } }], closed],
    completed: [...open, [TO + 20, 'message', asst('It opened on Monday.')], closed],
  });
  const rec = createAsideRecorder({ dbPath: file });
  const read = session => rec.run({ from: FROM, to: TO, session, detail: true, trace: true, tailTo: TO + MAX_TAIL_MS });
  for (const session of ['cancelled', 'stopped', 'restarted', 'unfinished', 'oversized', 'toolUse']) {
    const { done, messages } = await read(session);
    assert.equal(done, true);
    assert.equal(messages[0].text, 'Checking one more reference.');
    assert.ok(!messages.some(m => m.kind === 'result' || m.text === 'Other reply'), session);
  }
  assert.deepEqual((await read('completed')).messages.map(m => m.kind), [undefined, 'result']);
});

test('detail: a bad flag is refused before opening; overflow keeps the opening and the final answer', async () => {
  const spy = spying();
  const rec = createAsideRecorder({ dbPath, sqlite: spy.sqlite });
  for (const detail of ['true', 1, null, {}, 0]) assert.equal((await rec.run({ from: FROM, to: TO, session: X, detail })).code, 'bad_request', String(detail));
  assert.deepEqual(spy.sql, [], 'nothing opened');

  const big = path.join(tmp, 'detail-big.sqlite');
  const rows = [[FROM - 10, 'input', user('Record this: the big one')], [FROM - 10, 'turnStart', turnStart('z')]];
  for (let i = 0; i < MAX_INTRO + 5; i++) rows.push([FROM - 9 + i / 100, 'message', asst([text('intro ' + i)])]);
  for (let i = 0; i < CHAT_PER_RECORDING + 10; i++) rows.push([FROM + 1 + i, 'message', asst([shown('t' + i)])]);
  rows.push([TO - 1, 'message', asst([text('FINAL answer')])]);
  tailDb(big, { [D]: rows });
  const r = await createAsideRecorder({ dbPath: big }).run({ from: FROM, to: TO, session: D, detail: true });
  assert.equal(r.truncated, true);
  assert.equal(r.messages.length, CHAT_PER_RECORDING);
  assert.deepEqual(r.messages.filter((m) => m.opening).map((m) => m.text), ['Record this: the big one', ...Array.from({ length: MAX_INTRO }, (_, i) => 'intro ' + i)], 'opening kept, intro bounded');
  assert.equal(r.messages.at(-1).text, 'FINAL answer');
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'aside-record', id: 'x'.repeat(40), ...r })) < 1024 * 1024);
});

test('detailMessages: content order, shown summaries only, allowlisted titles, plans and questions; nothing else', () => {
  const ev = (kind, body) => ({ kind, body: JSON.stringify(body) });
  const ms = detailMessages(ev('message', asst([shown('  why\r\nthis  '), hidden, redactedBlock, text('a'), text('b'), repl('  Open\n the\tpage  '), repl(''), repl('x'.repeat(300)), typed, todos, ask, call('bad name;rm'), { type: 'toolCall', name: 'write_todos', arguments: { todos: 'ARGS-SECRET' } }, { type: 'toolCall', name: 'ask_user', arguments: {} }])), 100, 2, 190);
  assert.deepEqual(ms.map((m) => [m.kind ?? '', m.text.length > 60 ? m.text.length : m.text, m.at]), [
    ['thinking', '  why\r\nthis  ', 100], ['', 'a\nb', 100], ['action', 'Open the page', 100], ['action', 'Used repl', 111], ['action', 200, 122],
    ['action', 'Used type', 133], ['checklist', '- Open the invoices page\n- File three invoices', 145], ['question', 'Which month?\nJanuary or February', 156],
    ['action', 'Used ask_user', 178],
  ]);
  assert.deepEqual(detailLeaks(ms), []);
  assert.deepEqual(detailMessages(ev('message', toolResult('repl')), 1, 1), []);
  assert.deepEqual(detailMessages(ev('message', { message: { role: 'system-message', content: [text('SYSTEM-SECRET')] } }), 1, 1), []);
  assert.deepEqual(detailMessages(ev('input', lifecycle), 1, 1), []);
  assert.deepEqual(detailMessages(ev('input', user('a\n\nb')), 1, 1), [{ role: 'person', text: 'a\n\nb', at: 1, kind: 'instruction', task: 1 }]);
  assert.deepEqual(detailMessages({ kind: 'message', body: '{bad' }, 1, 1), []);
});

test('expanded bash, skill and error rows allow only reviewed fields and protect paths, credentials and output', async () => {
  const file = path.join(tmp, 'terminal.sqlite');
  const result = (toolName, content, details, isError = false) => ({ message: { role: 'toolResult', toolCallId: 'call-1', toolName, content: [text(content)], details, isError } });
  tailDb(file, { [D]: [
    [FROM + 1, 'message', asst([{ type: 'toolCall', name: 'bash', id: 'call-1', arguments: { title: 'Print the requested line', command: 'echo READY --token HIDDEN-SAMPLE', env: 'HIDDEN-ENV' } }])],
    [FROM + 2, 'message', result('bash', 'READY\n\n\n[powershell] current cwd changed to C:\\Users\\HIDDEN-OWNER\nAPI_KEY=HIDDEN-KEY', { runtime: 'HIDDEN-DETAIL' })],
    [FROM + 3, 'message', result('read_file', 'HIDDEN-READ', { skillName: 'Offview Record This', skillIcon: 'HIDDEN-ICON' })],
    [FROM + 4, 'message', result('repl', 'HIDDEN-PAGE', {}, true)],
    [FROM + 5, 'message', result('untrusted', 'HIDDEN-RAW', { skillName: 'HIDDEN-SKILL' })],
  ] });
  const rec = createAsideRecorder({ dbPath: file });
  const opts = { from: FROM, to: TO, session: D };
  const resultRows = await rec.run({ ...opts, detail: true });
  assert.deepEqual(resultRows.messages.map(m => m.kind), ['action', 'command', 'output', 'action', 'action']);
  assert.doesNotMatch(JSON.stringify(resultRows), /HIDDEN-|call-1/);
  assert.match(resultRows.messages[2].text, /READY\n\n\n\[powershell\] current cwd changed to \[local file\]/);
  assert.equal(resultRows.messages[3].text, 'Used Offview Record This skill');
  assert.deepEqual((await rec.run(opts)).messages.map(m => m.text), ['Used bash']);
});


test('detail: string content, and tools then text keep their order in time', () => {
  const ev = (body) => ({ kind: 'message', body: JSON.stringify(body) });
  assert.deepEqual(detailMessages(ev(asst('Plain\nstring reply')), 5, 1), [{ role: 'agent', text: 'Plain\nstring reply', at: 5, task: 1 }]);
  const ms = detailMessages(ev(asst([repl('First'), repl('Second'), text('After both'), shown('Then this'), repl('Third')])), 100, 1, 160);
  assert.deepEqual(ms.map((m) => [m.text, m.at]), [['First', 100], ['Second', 120], ['After both', 120], ['Then this', 120], ['Third', 140]]);
  const sorted = ms.map((m, i) => ({ m, i })).sort((a, b) => a.m.at - b.m.at || a.i - b.i).map((x) => x.m.text);
  assert.deepEqual(sorted, ms.map((m) => m.text), 'sorting by time keeps the content order');
  assert.deepEqual(detailMessages(ev(asst(42)), 1, 1), []);
});

test('detail: opening, intro, window share one count, byte and scan budget, also against a hostile intro', async () => {
  const file = path.join(tmp, 'detail-hostile.sqlite');
  const many = Array.from({ length: 5000 }, (_, i) => repl('t'.repeat(150) + i));
  const rows = [[FROM - 100, 'input', user('Record this: hostile')], [FROM - 100, 'turnStart', turnStart('h')], [FROM - 90, 'message', asst(many)]];
  for (let i = 0; i < MAX_INTRO; i++) rows.push([FROM - 80 + i, 'message', asst([text('"\\'.repeat(1900) + 'big intro ' + i)])]);
  for (let i = 0; i < CHAT_PER_RECORDING + 10; i++) rows.push([FROM + 1 + i, 'message', asst([text('w' + i)])]);
  rows.push([TO - 1, 'message', asst([text('FINAL answer')])]);
  tailDb(file, { [D]: rows });
  const r = await createAsideRecorder({ dbPath: file }).run({ from: FROM, to: TO, session: D, detail: true });
  const open = r.messages.filter((m) => m.opening);
  assert.equal(r.truncated, true);
  assert.equal(open[0].text, 'Record this: hostile');
  assert.ok(open.length <= MAX_OPENING, String(open.length));
  assert.ok(Buffer.byteLength(JSON.stringify(open)) <= MAX_OPENING_BYTES, 'opening bytes bounded');
  assert.ok(r.messages.length <= CHAT_PER_RECORDING);
  assert.equal(r.messages.at(-1).text, 'FINAL answer');
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'aside-record', id: 'x'.repeat(40), ...r })) < 1024 * 1024);

  const scan = path.join(tmp, 'detail-scan.sqlite');
  const huge = 'y'.repeat(1000 * 1000);
  const s = [[FROM - 100, 'input', user('Record this: scan')], [FROM - 100, 'turnStart', turnStart('s')]];
  for (let i = 0; i < MAX_INTRO; i++) s.push([FROM - 80 + i, 'message', asst([text(huge)])]);
  for (let i = 0; i < 20; i++) s.push([FROM + 1 + i, 'message', asst([text(huge)])]);
  s.push([TO - 1, 'message', asst([text('FINAL answer')])]);
  tailDb(scan, { [D]: s });
  const spy = spying();
  const q = await createAsideRecorder({ dbPath: scan, sqlite: spy.sqlite }).run({ from: FROM, to: TO, session: D, detail: true });
  assert.equal(q.truncated, true);
  assert.equal(q.messages.at(-1).text, 'FINAL answer');
  assert.ok(spy.bodies.length * 1000 * 1000 <= MAX_SCAN + 2 * 1000 * 1000, 'bodies parsed stay within one scan budget: ' + spy.bodies.length);
});
