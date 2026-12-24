// The person's import of an Aside task's chat (docs/CONVERSATION.md, "Aside: import the task chat"), on a synthetic
// Aside file (tests/aside-fixture.mjs) with a stand-in for the bridge's window: nothing is read before the person's
// Import, nothing is read or written after a cancel, a timeout or an error, and no agent surface reaches it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openAsideDb, listAsideTasks, readAsideTask, asideMessages, asideDbPath, MAX_TASKS } from '../agent/aside-chat.mjs';
import { createAsideImporter, taskLabels, windowText } from '../agent/aside-import.mjs';
import { askPerson, dialogCommand, cleanLabel } from '../agent/aside-dialog.mjs';
import { encodeNative, nativeDecoder, mac } from '../agent/wire.mjs';
import { importAside, asideRows, asideDest, sameDest, keptWindow, fromStudio } from '../extension/agent/aside-chat.js';
import { validateRequest, BY_NAME, COMMANDS } from '../extension/agent/protocol.js';
import { chatSameKey, writeChatRows } from '../extension/db.js';
import { sameRecording } from '../extension/core/video-spool-files.js';
import { toRequest } from '../agent/offview.mjs';
import { toolList } from '../agent/mcp.mjs';
import { Offview } from '../agent/client.mjs';
import { stopProcs, removeDir } from './agent-fakes.mjs';
import { A, B, SAID, SECRETS, EXPECTED, makeAsideDb } from './aside-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const START = Date.UTC(2026, 11, 11, 10, 0, 0);
const END = START + 60000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovaside-'));
const dbPath = path.join(tmp, 'bayside.sqlite');
makeAsideDb(dbPath, { start: START, after: END + 5000 });
const DEST = { id: 's1000', name: 'March invoices', startedAt: START, endedAt: END, before: true };
const BEFORE_LINE = 'Also added: that task\'s request from just before the recording started.';
const leaks = (x) => SECRETS.filter((s) => JSON.stringify(x).includes(s)).concat(JSON.stringify(x).includes('B-SECRET') ? ['B-SECRET'] : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
test.after(() => removeDir(tmp));

// node:sqlite that records every statement, so a test can tell whether any message body was read
function counting() {
  const sql = [];
  class Db extends DatabaseSync { prepare(q) { sql.push(q); return super.prepare(q); } }
  return { sqlite: { DatabaseSync: Db }, sql, bodyReads: () => sql.filter((q) => /\bbody\b/.test(q)).length };
}

test('listing: the tasks of the window from metadata alone, oldest first; read-only', async () => {
  const c = counting();
  const o = await openAsideDb({ dbPath, sqlite: c.sqlite });
  assert.equal(o.ok, true);
  try {
    assert.throws(() => o.db.exec('DELETE FROM bayside_events'), /readonly|read-only/i, 'opened read-only');
    const l = listAsideTasks(o.db, { from: START, to: END });
    assert.deepEqual(l, { ok: true, tasks: [
      { session: A, first: START + 2000, last: START + 9200, count: 12, maxSeq: 19 },
      { session: B, first: START + 2500, last: START + 8000, count: 3, maxSeq: 4 },
    ] });
    assert.equal(c.bodyReads(), 0, 'no body read: ' + c.sql.join(' ; '));
    assert.deepEqual(listAsideTasks(o.db, { from: END + 60000, to: END + 70000 }).tasks, []);
    assert.equal(listAsideTasks(o.db, { from: END, to: START }).code, 'bad_request');
  } finally { o.db.close(); }
});

test('listing: more than MAX_TASKS tasks in the window -> none offered, the window never opens', async () => {
  const file = path.join(tmp, 'many.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT)');
  const ins = db.prepare('INSERT INTO bayside_events VALUES (?, 1, 0, ?, ?, ?)');
  for (let i = 0; i <= MAX_TASKS; i++) ins.run('task' + String(i).padStart(6, '0'), START + 1000 + i, 'input', JSON.stringify({ message: { role: 'user', content: 'x' + i } }));
  db.close();
  const c = counting();
  const asked = [];
  const imp = createAsideImporter({ dbPath: file, sqlite: c.sqlite, ask: async (s) => { asked.push(s); return { choice: 0 }; } });
  const r = await imp.run(DEST);
  assert.deepEqual([r.ok, r.code, r.messages], [false, 'truncated', []]);
  assert.match(r.reason, /More than 50 Aside tasks/);
  assert.deepEqual(asked, []);
  assert.equal(c.bodyReads(), 0);
});

test('reading: only the chosen task, up to the frozen seq, inside the window, plus the request just before it', async () => {
  const o = await openAsideDb({ dbPath });
  try {
    const a = readAsideTask(o.db, { session: A, from: START, to: END, maxSeq: 19, before: true });
    assert.deepEqual(a, { ok: true, messages: EXPECTED(START) });
    assert.deepEqual(leaks(a), []);
    assert.deepEqual(readAsideTask(o.db, { session: A, from: START, to: END, maxSeq: 19 }).messages, EXPECTED(START).slice(1), 'without before, not the earlier request');
    const b = readAsideTask(o.db, { session: B, from: START, to: END, maxSeq: 4, before: true });
    assert.deepEqual(b.messages.map((m) => m.text), ['B-SECRET-REQUEST before the start', 'B-SECRET-ASK in the window', 'B-SECRET-REPLY in the window', SAID]);
    assert.deepEqual(readAsideTask(o.db, { session: A, from: START, to: END, maxSeq: 15, before: true }).messages.map((m) => m.text), EXPECTED(START).slice(0, 4).map((m) => m.text), 'rows past the frozen seq are not read');
    for (const session of [undefined, 'abc', 'has space!', 'x'.repeat(65), "a' OR 1=1 --"]) assert.equal(readAsideTask(o.db, { session, from: START, to: END, maxSeq: 19 }).code, 'bad_request');
    assert.equal(readAsideTask(o.db, { session: A, from: START, to: END }).code, 'bad_request', 'no upper bound, no read');
  } finally { o.db.close(); }
});

test('import: the person picks a task in the window, then and only then its rows are read', async () => {
  const c = counting();
  const asked = [];
  const logs = [];
  const imp = createAsideImporter({ dbPath, sqlite: c.sqlite, log: (m) => logs.push(m), ask: async (spec) => { asked.push({ spec, bodyReads: c.bodyReads() }); return { choice: spec.choices.findIndex((l) => l.endsWith('…' + A.slice(-4))) }; } });
  const before = fs.statSync(dbPath);
  const r = await imp.run({ ...DEST, name: 'March invoices\u202Eevil\u0007' });
  assert.deepEqual(r, { ok: true, messages: EXPECTED(START), source: { first: START + 2000, last: START + 9200, count: 12 } });
  assert.deepEqual(leaks(r), []);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].bodyReads, 0, 'nothing read before the answer');
  const { spec } = asked[0];
  assert.equal(spec.timeoutMs, 60000);
  assert.equal(spec.choices.length, 2);
  assert.match(spec.choices[0], /^\d\d:\d\d:\d\d – \d\d:\d\d:\d\d · 12 events · task …AA01$/);
  assert.match(spec.choices[1], /· 3 events · task …BB02$/);
  assert.match(spec.text, /“March invoices evil”/, 'control and bidi characters are not shown');
  assert.ok(spec.text.split('\n').includes(BEFORE_LINE), 'the pre-start request is disclosed on its own line');
  assert.ok(spec.text.split('\n').includes('Cancel, closing this window or waiting 60 seconds imports nothing.'));
  const narrow = [];
  const r2 = await createAsideImporter({ dbPath, ask: async (sp) => { narrow.push(sp.text); return { choice: 0 }; } }).run({ ...DEST, before: false });
  assert.deepEqual(r2.messages, EXPECTED(START).slice(1), 'no before: the earlier request is neither read nor offered');
  assert.ok(!narrow[0].includes('just before'));
  assert.ok(c.bodyReads() > 0);
  assert.deepEqual(logs, ['aside-import 6 messages'], 'the log has counts, not words');
  const after = fs.statSync(dbPath);
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs], 'Aside\'s file is untouched');
  assert.deepEqual(fs.readdirSync(tmp).filter((f) => /bayside/.test(f)), ['bayside.sqlite'], 'no copy, no journal');
});

test('import: cancel, timeout, an error or no window -> zero body reads, nothing returned', async () => {
  const answers = [
    [async () => ({ code: 'denied', reason: 'The import was cancelled. Nothing was imported.' }), 'denied'],
    [async () => ({ code: 'expired', reason: 'Nobody answered within 60 seconds. Nothing was imported.' }), 'expired'],
    [async () => ({ code: 'no_confirm', reason: 'no window' }), 'no_confirm'],
    [async () => { throw new Error('boom'); }, 'no_confirm'],
    [async () => ({ choice: 7 }), 'denied'],
    [async () => ({ choice: '0' }), 'denied'],
    [async () => null, 'denied'],
  ];
  for (const [ask, code] of answers) {
    const c = counting();
    const r = await createAsideImporter({ dbPath, sqlite: c.sqlite, ask }).run(DEST);
    assert.deepEqual([r.ok, r.code, r.messages], [false, code, []], String(ask));
    assert.match(r.reason, /Nothing was imported|no window/);
    assert.equal(c.bodyReads(), 0, code + ': ' + c.sql.join(' ; '));
  }
});

test('import: one window at a time; bad, empty and ambiguous requests never open one', async () => {
  let release;
  const asked = [];
  const imp = createAsideImporter({ dbPath, ask: (s) => { asked.push(s); return new Promise((r) => { release = r; }); } });
  const first = imp.run(DEST);
  await sleep(50);
  assert.equal(imp.busy, true);
  const second = await imp.run(DEST);
  assert.deepEqual([second.ok, second.code], [false, 'busy']);
  release({ code: 'denied', reason: 'The import was cancelled. Nothing was imported.' });
  assert.equal((await first).code, 'denied');
  assert.equal(asked.length, 1);
  assert.equal(imp.busy, false);

  for (const d of [null, {}, { ...DEST, startedAt: 'x' }, { ...DEST, endedAt: START - 1 }, { ...DEST, id: 5 }]) assert.equal((await imp.run(d)).code, 'bad_request');
  assert.equal((await imp.run({ ...DEST, startedAt: END + 60000, endedAt: END + 70000 })).code, 'none');
  assert.equal((await createAsideImporter({ dbPath: path.join(tmp, 'nope.sqlite'), ask: () => asked.push(1) }).run(DEST)).code, 'no_file');
  assert.equal(asked.length, 1);
  assert.ok(!fs.existsSync(path.join(tmp, 'nope.sqlite')), 'a missing file is not created');

  const t = (session, first = START, count = 2) => ({ session, first, last: first + 1000, count, maxSeq: 9 });
  assert.deepEqual(taskLabels([t('aaaaaa1234'), t('bbbbbb1234')]).map((l) => l.slice(-14)), ['task …aaaa1234', 'task …bbbb1234'], 'the same last 4: longer ends');
  assert.equal(taskLabels([t('x0000000000001234'), t('y0000000000001234')]), null, 'still the same: nothing offered');
  const file = path.join(tmp, 'twins.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT)');
  for (const s of ['x0000000000001234', 'y0000000000001234']) db.prepare('INSERT INTO bayside_events VALUES (?, 1, 0, ?, ?, ?)').run(s, START + 10, 'input', '{}');
  db.close();
  const amb = await createAsideImporter({ dbPath: file, ask: () => asked.push(1) }).run(DEST);
  assert.equal(amb.code, 'ambiguous');
  assert.equal(asked.length, 1);
});

test('import: rows Aside writes while the window is open are not read', async () => {
  const file = path.join(tmp, 'growing.sqlite');
  makeAsideDb(file, { start: START, after: END + 5000 });
  const imp = createAsideImporter({ dbPath: file, ask: async (spec) => {
    const w = new DatabaseSync(file);
    w.prepare('INSERT INTO bayside_events VALUES (?, 99, 0, ?, ?, ?)').run(A, START + 9500, 'input', JSON.stringify({ message: { role: 'user', content: [{ type: 'text', text: 'LATE-SECRET written after the window opened' }] } }));
    w.close();
    return { choice: 0 };
  } });
  const r = await imp.run(DEST);
  assert.deepEqual(r.messages, EXPECTED(START));
});

test('reader: fails soft with a clear reason (no file, no node:sqlite, another layout, junk)', async () => {
  const noSqlite = await openAsideDb({ dbPath, sqlite: {} });
  assert.deepEqual([noSqlite.ok, noSqlite.code], [false, 'no_sqlite']);
  assert.match(noSqlite.reason, /Node 22\.13 or later/);
  const other = path.join(tmp, 'other.sqlite');
  makeAsideDb(other, { columns: 'session TEXT, seq INTEGER, ts INTEGER, type TEXT, payload TEXT' });
  const schema = await openAsideDb({ dbPath: other });
  assert.deepEqual([schema.ok, schema.code], [false, 'schema']);
  assert.match(schema.reason, /tested with Aside 2\.26\.1211\.747; missing: at, kind, body/);
  const empty = path.join(tmp, 'empty.sqlite');
  fs.writeFileSync(empty, Buffer.alloc(0));
  assert.match((await openAsideDb({ dbPath: empty })).reason, /the bayside_events table/);
  const junk = path.join(tmp, 'junk.sqlite');
  fs.writeFileSync(junk, 'not a database at all, just text '.repeat(200));
  assert.equal((await openAsideDb({ dbPath: junk })).code, 'error');
  for (const f of [other, empty, junk]) {
    const r = await createAsideImporter({ dbPath: f, ask: () => { throw new Error('never asked'); } }).run(DEST);
    assert.equal(r.ok, false);
    fs.rmSync(f);
  }
  assert.equal(asideDbPath({}), path.join(os.homedir(), '.aside', 'u', '0', 'bayside.sqlite'));
  assert.equal(asideDbPath({ OFFVIEW_ASIDE_DB: 'x/y.sqlite' }), path.resolve('x/y.sqlite'));
});

test('reader: mapping, caps, and a reply budgeted as the bridge sends it', async () => {
  const ev = (at, kind, body) => ({ at, kind, body: JSON.stringify(body) });
  const asst = (content) => ({ message: { role: 'assistant', content } });
  const msgs = asideMessages([
    ev(1, 'message', asst([{ type: 'toolCall', name: 'repl' }])),
    ev(2, 'message', asst([{ type: 'toolCall', name: 'bad name;rm -rf' }, { type: 'toolCall', name: 'click' }])),
    ev(3, 'message', asst([{ type: 'text', text: 'x'.repeat(5000) }, { type: 'toolCall', name: 'repl' }])),
    ev(4, 'message', asst([{ type: 'toolCall', name: 'repl' }])),
    ev(5, 'input', { message: { role: 'user', content: [{ type: 'image', data: 'AAAA' }] } }),
    ev(6, 'message', { message: { role: 'user', content: [{ type: 'text', text: 'not an input event' }] } }),
    ev(Number.NaN, 'input', { message: { role: 'user', content: [{ type: 'text', text: 'no time' }] } }),
    { at: 7, kind: 'input', body: '{not json' },
  ]);
  assert.deepEqual(msgs.map((m) => [m.at, m.role, m.kind, m.text.length > 100 ? m.text.length : m.text]), [
    [1, 'agent', 'action', 'Used repl, click'], [3, 'agent', undefined, 5000], [4, 'agent', 'action', 'Used repl'],
  ]);
  const file = path.join(tmp, 'quotes.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT)');
  const ins = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  for (let i = 0; i < 300; i++) ins.run(A, i + 1, 1000 + i, 'message', JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: '"\\'.repeat(1900) + i }] } }));
  db.close();
  const r = await createAsideImporter({ dbPath: file, ask: async () => ({ choice: 0 }) }).run({ ...DEST, startedAt: 1000, endedAt: 2000 });
  assert.equal(r.truncated, true);
  assert.ok(r.messages.length > 50 && r.messages.length < 300, String(r.messages.length));
  const wire = Buffer.byteLength(JSON.stringify({ type: 'aside-import', id: 'x'.repeat(40), ...r }));
  assert.ok(wire < 1024 * 1024, 'one native message: ' + wire);
});

test('window: text is cleaned; each platform\'s helper from a fixed path, data never through a shell', () => {
  assert.equal(cleanLabel('a\u202Eb\u200Bc\u0000d\u2066e\nf\u00ADg', 60), 'a b c d e f g');
  assert.equal(cleanLabel('x'.repeat(100), 10), 'x'.repeat(9) + '…');
  assert.match(windowText({ name: '\u202E'.repeat(3) + 'Ok', startedAt: START, endedAt: END }), /^Add the chat of one Aside task to the Offview recording\n“Ok”, /);
  const text = windowText({ ...DEST, name: 'x'.repeat(500) });
  for (const [platform, exists] of [['win32', () => true], ['darwin', () => true], ['linux', (p) => p === '/usr/bin/zenity']]) {
    const c = dialogCommand({ title: 'T', text, choices: ['a'], timeoutMs: 60000 }, { platform, env: { SystemRoot: 'C:\\Windows' }, exists });
    const shown = platform === 'linux' ? c.args.find((a) => a.startsWith('--text=')).slice(7) : c.env.OFFVIEW_DIALOG_TEXT;
    assert.deepEqual(shown.split('\n').slice(2), ['Pick the task that did this work, then Import. Its messages from that time are added.', BEFORE_LINE, 'Cancel, closing this window or waiting 60 seconds imports nothing.'], platform + ': every sentence whole');
    assert.match(shown.split('\n')[1], /^“x{59}…”, /, platform + ': the name is capped, not the sentences');
  }
  const spec = { title: 'T', text: 'Recording “<b>Bold</b> & co”', choices: ['10:00:00 – 10:01:00 · 3 messages · task …AAAA', 'two\u202E'], timeoutMs: 60000 };
  const all = () => true;
  const win = dialogCommand(spec, { platform: 'win32', env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\evil' }, exists: all });
  assert.equal(win.bin, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(win.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
  const script = Buffer.from(win.args[5], 'base64').toString('utf16le');
  assert.ok(!script.includes('AAAA') && !script.includes('Bold'), 'the data is not in the script');
  assert.match(script, /\$f\.ActiveControl = \$no/, 'Cancel has the focus');
  assert.match(script, /\$ok\.Enabled = \$false/, 'Import needs a choice first');
  assert.equal(win.env.OFFVIEW_DIALOG_CHOICES, '1. 10:00:00 – 10:01:00 · 3 messages · task …AAAA\n2. two');
  assert.equal(win.env.OFFVIEW_DIALOG_TIMEOUT_MS, '59000', 'the window closes itself before the host\'s deadline');
  assert.deepEqual(['choice 1', 'cancel', 'timeout', 'choice 9', 'error', '', 'choice 1\r\n'].map((o) => win.parse(o, 0)), [1, 'cancel', 'timeout', 'cancel', 'error', 'error', 1]);
  assert.deepEqual([1, null, -1].map((c) => win.parse('choice 1', c)), ['error', 'error', 'error'], 'a failed or killed helper\'s output is not taken');
  const mac = dialogCommand(spec, { platform: 'darwin', env: {}, exists: all });
  assert.equal(mac.bin, '/usr/bin/osascript');
  assert.ok(!mac.args.join(' ').includes('AAAA'));
  assert.match(mac.args[1], /default items \{item 1 of c\}/);
  assert.equal(mac.env.OFFVIEW_DIALOG_CHOICES.split('\n')[0], '0. Import nothing', 'the list starts on a row that imports nothing');
  assert.deepEqual(['pick 2. two', 'pick 0. Import nothing', 'cancel', 'pick 9. x', 'garbage'].map((o) => mac.parse(o, 0)), [1, 'cancel', 'cancel', 'cancel', 'error']);
  assert.deepEqual([1, null].map((c) => mac.parse('pick 2. two', c)), ['error', 'error']);
  const linux = dialogCommand(spec, { platform: 'linux', env: { PATH: '/home/x/bin' }, exists: (p) => p === '/usr/bin/zenity' });
  assert.equal(linux.bin, '/usr/bin/zenity');
  assert.ok(linux.args.includes('--text=Recording “&lt;b&gt;Bold&lt;/b&gt; &amp; co”'), 'not Pango markup');
  assert.ok(linux.args.includes('--timeout=59'));
  assert.deepEqual(linux.args.slice(linux.args.indexOf('--') + 1, linux.args.indexOf('--') + 3), ['0', 'Import nothing'], 'zenity\'s cursor starts on a row that imports nothing');
  assert.deepEqual([['2', 0], ['0', 0], ['', 0], ['', 1], ['', 5], ['', 255]].map(([o, c]) => linux.parse(o, c)), [1, 'cancel', 'cancel', 'cancel', 'timeout', 'error']);
  assert.equal(dialogCommand(spec, { platform: 'linux', env: { PATH: '/home/x/bin' }, exists: (p) => p === '/home/x/bin/zenity' }), null, 'never a helper from PATH');
  assert.equal(dialogCommand(spec, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, exists: () => false }), null);
});

test('window: the host\'s deadline kills a helper that hangs; no helper -> no_confirm', async () => {
  const fake = (onSpawn) => (bin, args, opts) => {
    const handlers = {};
    const child = { kills: [], stdout: { on: (e, f) => { handlers.data = f; } }, on: (e, f) => { handlers[e] = f; }, kill: (s) => { child.kills.push(s); setTimeout(() => handlers.close?.(null), 5); } };
    onSpawn(child, handlers, { bin, args, opts });
    return child;
  };
  const spec = { title: 'T', text: 'x', choices: ['a', 'b'], timeoutMs: 300 };
  const opts = { platform: 'linux', env: {}, exists: (p) => p === '/usr/bin/zenity' };
  let seen;
  const hang = await askPerson(spec, { ...opts, spawnFn: fake((c, h, s) => { seen = { c, s }; }) });
  assert.equal(hang.code, 'expired');
  assert.deepEqual(seen.c.kills, ['SIGKILL']);
  assert.equal(seen.s.opts.shell, false);
  const picked = await askPerson(spec, { ...opts, spawnFn: fake((c, h) => setTimeout(() => { h.data('2\n'); h.close(0); }, 10)) });
  assert.deepEqual(picked, { choice: 1 });
  const cancelled = await askPerson(spec, { ...opts, spawnFn: fake((c, h) => setTimeout(() => h.close(1), 10)) });
  assert.equal(cancelled.code, 'denied');
  const broken = await askPerson(spec, { ...opts, spawnFn: fake((c, h) => setTimeout(() => h.error(new Error('ENOENT')), 10)) });
  assert.equal(broken.code, 'no_confirm');
  const thrown = await askPerson(spec, { ...opts, spawnFn: () => { throw new Error('EACCES'); } });
  assert.equal(thrown.code, 'no_confirm', 'a spawn that throws is no window, not a crash');
  const none = await askPerson(spec, { platform: 'linux', env: {}, exists: () => false });
  assert.equal(none.code, 'no_confirm');
  assert.match(none.reason, /zenity/);
});

test('window: the real helper on this computer never answers by itself', { timeout: 30000 }, async () => {
  // The window's own timer is set a second before the host's deadline (OFFVIEW_DIALOG_TIMEOUT_MS), and starting PowerShell with
  // Windows Forms can take most of that second on a busy runner, so the wall clock alone cannot say which of the two
  // closed it. Here the helper gets its timer with 5 s to spare, and the test watches the process itself: it must end
  // with exit 0 and a last line "timeout" (its own timer closed the window), never killed at the host's deadline.
  let out = '', ended = null, own = null;
  const exited = new Promise((resolve) => {
    globalThis.__asideHelperExit = resolve;
  });
  const spawnFn = (bin, args, opts) => {
    own = opts?.env?.OFFVIEW_DIALOG_TIMEOUT_MS;
    const env = own ? { ...opts.env, OFFVIEW_DIALOG_TIMEOUT_MS: '10000' } : opts?.env;
    const child = spawn(bin, args, { ...opts, env });
    child.stdout?.on('data', (c) => { out += c; });
    child.on('close', (code, signal) => { ended = { code, signal }; globalThis.__asideHelperExit?.(ended); });
    return child;
  };
  const t0 = Date.now();
  const r = await askPerson({ title: 'Offview test', text: 'Nobody answers this', choices: ['a', 'b'], timeoutMs: 15000 }, { spawnFn });
  const ms = Date.now() - t0;
  assert.ok(!('choice' in r), JSON.stringify(r));
  assert.ok(['expired', 'no_confirm', 'denied'].includes(r.code), JSON.stringify(r));
  console.log('# real window on ' + process.platform + ': ' + r.code + ' after ' + ms + ' ms');
  if (process.platform === 'win32') {
    assert.equal(own, '14000', 'the product gives its window a second less than the host\'s deadline');
    assert.equal(r.code, 'expired', 'the Windows Forms window opened and closed itself: ' + JSON.stringify(r));
    const how = ended || await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 5000))]);
    assert.deepEqual([how?.code, how?.signal, out.trim().split(/\r?\n/).pop()], [0, null, 'timeout'],
      'by its own timer, not killed at the host\'s deadline: ' + JSON.stringify({ ms, how, out: out.slice(-200) }));
    assert.ok(ms >= 10000 && ms < 15000, 'after its own 10 s timer and before the host\'s deadline: ' + ms);
  }
  delete globalThis.__asideHelperExit;
});

test('worker side: the destination is the kept part of this generation of the recording; written only if still so', async () => {
  const session = { id: 's1000', name: 'March invoices', startedAt: START, endedAt: END, sourceRevision: 'gen-1' };
  const run = async (reply, { at = session, current = session, connected = true, timeoutMs, addChat } = {}) => {
    const calls = [], writes = [];
    const r = await importAside(at, {
      connected: () => connected,
      call: async (dest, ms) => { calls.push({ dest, ms }); return typeof reply === 'function' ? reply() : reply; },
      getSession: async () => current,
      addChat: addChat || (async (o) => { writes.push(o); return o.guard(current) ? { ok: true, added: o.rows.length - 1, duplicates: 1 } : { ok: false, code: 'conflict', changed: true }; }),
    }, timeoutMs ? { timeoutMs } : undefined);
    return { r, calls, writes };
  };
  const ok = { type: 'aside-import', id: 1, ok: true, messages: EXPECTED(START) };
  let x = await run(ok);
  assert.deepEqual(x.r, { state: 'done', added: 5, duplicates: 1, found: 6 });
  assert.deepEqual(x.calls[0].dest, { id: 's1000', name: 'March invoices', startedAt: START, endedAt: END, before: true }, 'the bridge gets no generation');
  const w = x.writes[0];
  assert.deepEqual([w.sessionId, w.src, w.agent, w.sameText, w.live, typeof w.guard], ['s1000', 'aside', 'aside', true, false, 'function']);
  assert.deepEqual(w.rows.map((m) => [m.ts - START, m.role]), [[0, 'person'], [2000, 'agent'], [3000, 'agent'], [7000, 'person'], [8000, 'agent'], [9000, 'agent']], 'the request is placed at the start');

  // a trimmed recording: only the kept part, and no earlier request when the opening was cut away
  const trimmed = { ...session, trim: { from: START + 2500, to: START + 8500 } };
  x = await run({ ok: true, messages: EXPECTED(START).filter((m) => m.at >= START + 2500 && m.at <= START + 8500) }, { at: trimmed, current: trimmed });
  assert.deepEqual(x.calls[0].dest, { id: 's1000', name: 'March invoices', startedAt: START + 2500, endedAt: START + 8500, before: false });
  assert.deepEqual(x.writes[0].rows.map((m) => m.ts - START), [3000, 7000, 8000]);
  assert.deepEqual(keptWindow({ startedAt: 100, endedAt: 900, trim: { from: 210, to: 520 } }), { from: 210, to: 520, openingTrimmed: true });
  assert.deepEqual(keptWindow({ startedAt: 100, endedAt: 900, trim: { from: 50, to: 520 } }), { from: 100, to: 520, openingTrimmed: false });
  assert.equal(asideDest({ ...session, trim: { from: START - 10, to: END - 100 } }).before, true, 'an end trim keeps the earlier request');

  // changed before the write: deleted, discarded, trimmed, deleted and imported again under the same id and start
  for (const current of [null, { ...session, discardedAt: 1 }, { ...session, trim: { from: START + 5, to: END } }, { ...session, sourceRevision: 'gen-2' }, { ...session, id: 'other' }, { ...session, endedAt: END + 1 }]) {
    x = await run(ok, { current });
    assert.deepEqual([x.r.state, x.r.code, x.writes.length], ['failed', 'conflict', 0], JSON.stringify(current));
  }
  // replaced between that check and the write: the write's own transaction refuses
  x = await run(ok, { addChat: async (o) => (o.guard({ ...session, sourceRevision: 'gen-2' }) ? { ok: true, added: 6 } : { ok: false, code: 'conflict', changed: true }) });
  assert.deepEqual([x.r.state, x.r.code, x.r.added], ['failed', 'conflict', 0]);

  const nothing = [
    [run({ ok: false, code: 'denied', reason: 'The import was cancelled. Nothing was imported.' }), 'skipped', 'denied'],
    [run({ ok: false, code: 'expired', reason: 'Nobody answered within 60 seconds.' }), 'skipped', 'expired'],
    [run({ ok: false, code: 'truncated', reason: 'More than 50' }), 'failed', 'truncated'],
    [run({ ok: false, code: 'schema', reason: 'layout' }), 'failed', 'schema'],
    [run(() => { throw new Error('The bridge is not connected'); }), 'failed', 'no_bridge'],
    [run(() => new Promise(() => {}), { timeoutMs: 50 }), 'failed', 'timeout'],
    [run(ok, { connected: false }), 'skipped', 'no_bridge'],
    [run(ok, { at: { ...session, endedAt: undefined } }), 'skipped', 'live'],
    [run(ok, { at: { ...session, sourceRevision: undefined } }), 'skipped', 'saving'],
  ];
  for (const [p, state, code] of nothing) {
    const y = await p;
    assert.deepEqual([y.r.state, y.r.code, y.r.added, y.writes.length], [state, code, 0, 0], JSON.stringify(y.r));
    assert.ok(y.r.reason);
  }
  assert.equal((await importAside({ ...session, discardedAt: 1 }, {})).code, 'not_found');
  assert.equal(sameDest(session, asideDest(session)), true);
  assert.deepEqual(asideRows([{ role: 'system', text: 'x', at: 1 }, { role: 'person', text: '', at: 1 }, { role: 'agent', text: 'ok', at: 'soon' }, { role: 'agent', text: 'y', at: 5, kind: 'nonsense' }, null]), [{ role: 'agent', text: 'y', at: 5 }]);
  assert.equal(chatSameKey('agent', ' a\n\tb '), chatSameKey('agent', 'a b'));
});

// writeChatRows against a small in-memory IndexedDB: the guard is checked on the stored row inside the transaction
function memoryDb(sessions, steps = []) {
  let key = steps.length;
  const rows = steps.map((v, i) => ({ k: i + 1, v }));
  const req = (fn) => { const r = {}; queueMicrotask(() => { r.result = fn(); r.onsuccess?.({ target: r }); }); return r; };
  return {
    sessions, rows,
    transaction() {
      const tx = {};
      setTimeout(() => tx.oncomplete?.(), 30);
      tx.objectStore = (name) => name === 'sessions'
        ? { get: (id) => req(() => structuredClone(sessions.get(id))), put: (v) => req(() => sessions.set(v.id, v)) }
        : { add: (v) => req(() => rows.push({ k: ++key, v })), delete: (k) => req(() => rows.splice(rows.findIndex((r) => r.k === k), 1)),
          index: () => ({ openCursor: (id) => { const list = rows.filter((r) => r.v.sessionId === id); let i = 0; const r = {};
            const step = () => queueMicrotask(() => { const row = list[i++]; r.result = row ? { value: row.v, primaryKey: row.k, continue: step } : null; r.onsuccess?.(); });
            step(); return r; } }) };
      return tx;
    },
  };
}

test('Stop reconciles checkpoints with the final scrub, late say intent and newest rows at capacity', async () => {
  globalThis.IDBKeyRange ??= { only: (v) => v };
  const mem = memoryDb(new Map([['s1', { id: 's1', startedAt: START }]]));
  const row = (mid, text) => ({ ts: START + mid, mid: String(mid), kind: 'chat', role: 'agent', src: 'aside', task: 1, text });
  const first = [row(1, 'First'), row(2, 'Name'), row(3, 'Plan'), row(4, 'Working')];
  const save = (rows, live) => writeChatRows(mem, 's1', rows, { sameText: true, live, reconcileAside: !live, limit: 5 });
  await save(first, true);
  await writeChatRows(mem, 's1', [{ ...row(7, 'Plan'), src: 'post', task: undefined, intent: 'plan' }], { live: true });
  const final = await save([first[0], row(2, '•••'), ...first.slice(2), row(5, 'More'), row(6, 'Done')], false);
  assert.deepEqual([final.added, final.removed, final.duplicates, final.truncated], [4, 4, 1, true]);
  assert.deepEqual(mem.rows.map(({ v }) => [v.text, v.intent || '']).sort(), [['•••', ''], ['Plan', 'plan'], ['Working', ''], ['More', ''], ['Done', '']].sort());
});

test('an export of a finished recording outlives added messages, and nothing else', async () => {
  globalThis.IDBKeyRange ??= { only: (v) => v };
  const row = (i, extra = {}) => ({ sessionId: 's1', ts: START + i, mid: String(i), kind: 'chat', role: 'agent', src: 'post', text: 'Line ' + i, ...extra });
  const mem = memoryDb(new Map([['s1', { id: 's1', startedAt: START, endedAt: END, sourceRevision: 'one' }]]), [row(1, { src: 'import' })]);
  const now = () => mem.sessions.get('s1');
  await writeChatRows(mem, 's1', [row(2)]);
  const two = now().sourceRevision;
  await writeChatRows(mem, 's1', [row(3)]);
  assert.deepEqual(now().earlierRevisions, ['one', two]);
  assert.ok(['one', two, now().sourceRevision].every((r) => sameRecording(now(), r)));
  assert.equal(sameRecording(now(), 'other'), false);
  await writeChatRows(mem, 's1', [row(4, { src: 'import' })], { replace: true });
  assert.equal(now().earlierRevisions, undefined);
  assert.equal(sameRecording(now(), two), false);
});

test('live checkpoints and a closing reply roll the newest automatic rows, not the opening or manual messages', async () => {
  globalThis.IDBKeyRange ??= { only: (v) => v };
  const row = (i, extra = {}) => ({ sessionId: 's1', ts: START + i, mid: String(i), kind: 'chat', role: 'agent', src: 'aside', task: 1, text: 'Line ' + i, ...extra });
  const opening = row(0, { opening: true, role: 'person', intent: 'instruction' });
  const manual = [row(1, { src: 'post', task: undefined }), row(2, { src: 'import', task: undefined }), row(3, { task: undefined })];
  const mem = memoryDb(new Map([['s1', { id: 's1', startedAt: START }]]), [opening, ...manual, row(6), row(4), row(5)]);
  const save = (rows, live = true) => writeChatRows(mem, 's1', rows, { sameText: true, live, limit: 7 });
  const ids = () => mem.rows.map(r => Number(r.v.mid)).sort((a, b) => a - b);
  const live = await save([row(5), row(7), row(-1), row(8)]);
  assert.deepEqual([live.added, live.removed, live.duplicates, live.truncated], [2, 2, 1, true]);
  assert.deepEqual(ids(), [0, 1, 2, 3, 6, 7, 8]);
  assert.ok(mem.sessions.get('s1').chatRev);
  assert.equal(mem.sessions.get('s1').chatTruncated, true);
  assert.equal(mem.sessions.get('s1').sourceRevision, undefined);
  assert.equal((await save([row(7), row(8)])).added, 0);
  assert.equal((await save([row(9, { task: undefined, src: 'post' })])).full, true);
  assert.deepEqual(ids(), [0, 1, 2, 3, 6, 7, 8]);
  Object.assign(mem.sessions.get('s1'), { endedAt: END, sourceRevision: 'sealed' });
  const tail = await save([row(9), row(10, { ts: START + 9 })], false);
  assert.deepEqual([tail.added, tail.removed, tail.truncated], [2, 2, true]);
  assert.deepEqual(ids(), [0, 1, 2, 3, 8, 9, 10]);
  assert.notEqual(mem.sessions.get('s1').sourceRevision, 'sealed');
  const final = await writeChatRows(mem, 's1', [], { reconcileAside: true });
  assert.equal(final.removed, 4);
  assert.deepEqual(ids(), [1, 2, 3]);
  assert.equal((await writeChatRows(mem, 's1', [row(100)], { live: true, limit: 3 })).full, true);
  assert.deepEqual(ids(), [1, 2, 3]);
});

test('Stop preserves the request marker and only takes over a posted echo if its matching row survives the cap', async () => {
  globalThis.IDBKeyRange ??= { only: (v) => v };
  const row = (i, extra = {}) => ({ sessionId: 's1', ts: START + i, mid: String(i), kind: 'chat', role: 'agent', src: 'aside', task: 1, text: 'Line ' + i, ...extra });
  const first = row(0, { role: 'person', intent: 'instruction' });
  const posted = row(5, { text: 'Line 1', src: 'post', task: undefined, intent: 'plan' });
  const mem = memoryDb(new Map([['s1', { id: 's1', startedAt: START }]]), [first, posted, row(2)]);
  const final = await writeChatRows(mem, 's1', [{ ...first, opening: true }, row(1), row(2), row(3), row(4)], { sameText: true, reconcileAside: true, limit: 3 });
  assert.equal(final.truncated, true);
  assert.deepEqual(mem.rows.map(r => r.v.mid).sort(), ['0', '4', '5']);
  assert.ok(mem.rows.find(r => r.v.mid === '0').v.opening);
  assert.deepEqual(mem.rows.find(r => r.v.mid === '5').v, posted);
});

test('a re-scrubbed opening still precedes its intro and a title still precedes its command at the same millisecond', async () => {
  globalThis.IDBKeyRange ??= { only: (v) => v };
  const row = (mid, ts, text, extra = {}) => ({ sessionId: 's1', ts, mid, kind: 'chat', role: 'agent', src: 'aside', task: 1, text, ...extra });
  const first = [row('a', START, 'Request', { role: 'person', opening: true }), row('b', START, 'Intro'),
    row('c', START + 1, 'Title', { intent: 'action' }), row('d', START + 1, 'echo ok', { intent: 'command' })];
  const mem = memoryDb(new Map([['s1', { id: 's1', startedAt: START }]]), first);
  await writeChatRows(mem, 's1', first.map(r => r.mid === 'a' || r.mid === 'c' ? { ...r, text: '•••' } : r), { reconcileAside: true });
  assert.deepEqual(mem.rows.map(r => r.v.mid), ['a', 'b', 'c', 'd']);
});

test('writeChatRows: the guard holds inside the transaction or nothing is written', async () => {
  globalThis.IDBKeyRange ??= { only: (v) => v };
  const base = { id: 's1', startedAt: START, endedAt: END, sourceRevision: 'gen-1' };
  const dest = asideDest(base);
  const row = { tabId: 0, ts: START, kind: 'chat', role: 'person', text: 'Hello', src: 'aside', mid: 'm1' };
  let mem = memoryDb(new Map([['s1', base]]));
  let r = await writeChatRows(mem, 's1', [row], { guard: (s) => sameDest(s, dest), sameText: true });
  assert.deepEqual([r.added, r.changed], [1, undefined]);
  assert.notEqual(mem.sessions.get('s1').sourceRevision, 'gen-1', 'the write mints a new generation');
  for (const stored of [{ ...base, sourceRevision: 'gen-2' }, { ...base, trim: { from: START + 1, to: END } }]) {
    mem = memoryDb(new Map([['s1', stored]]));
    r = await writeChatRows(mem, 's1', [row], { guard: (s) => sameDest(s, dest) });
    assert.deepEqual([r.added, r.changed, mem.rows.length], [0, true, 0], JSON.stringify(stored));
  }
});

test('Studio only: the worker takes the request from its own Studio page, top frame, current document', () => {
  const runtime = { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p };
  const good = { id: 'ext', url: 'chrome-extension://ext/viewer.html?id=s1000#t=3', frameId: 0, tab: { id: 4 }, documentId: 'D1', documentLifecycle: 'active' };
  assert.equal(fromStudio(good, runtime), true);
  for (const bad of [
    { ...good, id: 'other' }, { ...good, url: 'chrome-extension://other/viewer.html' }, { ...good, url: 'chrome-extension://ext/agent.html' },
    { ...good, url: 'chrome-extension://ext/settings.html' }, { ...good, url: 'https://ext/viewer.html' }, { ...good, frameId: 3 },
    { ...good, tab: undefined }, { ...good, documentLifecycle: 'prerender' }, { ...good, documentLifecycle: undefined }, { ...good, documentId: undefined },
    { ...good, url: 'not a url' }, null,
  ]) assert.equal(fromStudio(bad, runtime), false, JSON.stringify(bad));
});

test('no agent surface: no router command, MCP tool, SDK method or argument lists, reads or answers an import', () => {
  const req = (cmd, args) => ({ v: 1, id: 'r1', cmd, args });
  for (const cmd of ['aside.import', 'chat.aside', 'aside.list', 'aside.tasks']) assert.equal(validateRequest(req(cmd, {})).error.code, 'unknown_command', cmd);
  for (const cmd of ['start', 'open']) {
    const v = validateRequest(req(cmd, { asideSession: A, ...(cmd === 'open' ? { url: 'https://example.com' } : {}) }));
    assert.equal(v.ok, false, cmd);
    assert.match(v.error.message, /asideSession is not a known argument/);
  }
  assert.deepEqual(COMMANDS.filter((c) => /aside/i.test(c.name + ' ' + (c.cli || ''))).map((c) => c.name), []);
  assert.deepEqual([...BY_NAME.keys()].filter((k) => /aside/i.test(k)), []);
  assert.deepEqual(toolList().filter((t) => /aside/i.test(JSON.stringify(t))).map((t) => t.name), []);
  assert.deepEqual(Object.getOwnPropertyNames(Offview.prototype).filter((k) => /aside/i.test(k)), []);
  const cliReq = toRequest(['aside-import']);
  assert.equal(cliReq.asideImport, 'latest');
  assert.ok(!('cmd' in cliReq), 'not a router command');
  assert.equal(toRequest(['aside-import', 's1000']).asideImport, 's1000');
  assert.throws(() => toRequest(['aside-import', 'a', 'b']), /one recording id/);
  assert.throws(() => toRequest(['aside-import', '--session', A]), /no options/);
  assert.throws(() => toRequest(['chat-aside', 's1000']), /Unknown command/);
});

// The bridge with a stand-in window (tests/aside-host.mjs): the extension's native request gets rows only after a
// pick; a socket client gets the extension's counts only, and only as the CLI.
test('host: native aside-import through the window; the socket\'s aside.import is CLI-only and forwarded as aside-start', { timeout: 120000 }, async () => {
  const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovasideh-'));
  const hostDir = path.join(hostRoot, 'agent');   // the host creates it (on Windows it must own it)
  const steer = fs.mkdtempSync(path.join(os.tmpdir(), 'ovasides-'));
  const proc = spawn(process.execPath, [path.join(root, 'tests/aside-host.mjs'), 'chrome-extension://olplfnonafpagchbloonfimafnjienhj/'],
    { env: Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: hostDir, OFFVIEW_ASIDE_DB: dbPath, OFFVIEW_TEST_ASIDE: steer }), stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    const dec = nativeDecoder();
    const got = [];
    proc.stdout.on('data', (c) => got.push(...dec.push(c)));
    const wait = async (pred) => { for (let i = 0; i < 2400; i++) { const m = got.find(pred); if (m) return m; await sleep(25); } return null; };
    proc.stdin.write(encodeNative({ type: 'hello', v: 1, version: 'test' }));
    const dest = { ...DEST };
    proc.stdin.write(encodeNative({ type: 'aside-import', id: 1, dest }));
    let m = await wait((x) => x.type === 'aside-import' && x.id === 1);
    assert.deepEqual([m.ok, m.code, m.messages], [false, 'denied', []], 'no answer file: cancel');
    fs.writeFileSync(path.join(steer, 'answer'), 'expire');
    proc.stdin.write(encodeNative({ type: 'aside-import', id: 2, dest }));
    assert.equal((await wait((x) => x.type === 'aside-import' && x.id === 2)).code, 'expired');
    fs.writeFileSync(path.join(steer, 'answer'), 'fail');
    proc.stdin.write(encodeNative({ type: 'aside-import', id: 3, dest }));
    assert.equal((await wait((x) => x.type === 'aside-import' && x.id === 3)).code, 'no_confirm');
    fs.writeFileSync(path.join(steer, 'answer'), 'pick ' + A);
    proc.stdin.write(encodeNative({ type: 'aside-import', id: 4, dest }));
    m = await wait((x) => x.type === 'aside-import' && x.id === 4);
    assert.equal(m.ok, true, JSON.stringify(m));
    assert.deepEqual(m.messages, EXPECTED(START));
    assert.deepEqual(leaks(m), []);
    const asked = fs.readFileSync(path.join(steer, 'asked.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(asked.length, 4);
    assert.match(asked[0].text, /“March invoices”/);
    const log = fs.readFileSync(path.join(hostDir, 'host.log'), 'utf8');
    assert.match(log, /aside-import denied[\s\S]*aside-import expired[\s\S]*aside-import no_confirm[\s\S]*aside-import 6 messages/);
    assert.ok(!log.includes('Northwind'), 'the log has counts, not words');

    // the socket: an MCP or SDK caller is refused; the CLI's request reaches the extension as aside-start
    const client = async (req) => {
      const offview = new Offview({ dir: hostDir, client: req.client, timeoutMs: 10000 });
      try { return { ok: true, result: await offview.call(req.cmd, req.args) }; } catch (e) { return { ok: false, code: e.code, message: e.message }; }
    };
    const mcp = await client({ cmd: 'aside.import', args: { id: 's1000' }, client: 'mcp' });
    assert.deepEqual([mcp.ok, mcp.code], [false, 'forbidden']);
    const none = await client({ cmd: 'aside.import', args: { id: 's1000' } });
    assert.equal(none.code, 'forbidden');
    assert.equal(got.filter((x) => x.type === 'aside-start').length, 0, 'nothing reached the extension');
    const cli = client({ cmd: 'aside.import', args: { id: 's1000' }, client: 'cli' });
    const start = await wait((x) => x.type === 'aside-start');
    assert.deepEqual(Object.keys(start).sort(), ['id', 'ref', 'type']);
    assert.equal(start.ref, 's1000');
    proc.stdin.write(encodeNative({ type: 'res', id: start.id, json: JSON.stringify({ v: 1, id: null, ok: true, result: { state: 'done', added: 5, duplicates: 1, found: 6 } }) }));
    const res = await cli;
    assert.deepEqual(res, { ok: true, result: { state: 'done', added: 5, duplicates: 1, found: 6 } });
  } finally {
    await stopProcs([proc]);
    removeDir(hostRoot);
    removeDir(steer);
  }
});
