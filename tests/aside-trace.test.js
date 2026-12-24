import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createAsideRecorder, detailMessages } from '../agent/aside-record.mjs';
import { CHAT_PER_RECORDING } from '../extension/core/conversation.js';
import { removeDir } from './agent-fakes.mjs';
import { A, SECRETS, makeAsideDb } from './aside-fixture.mjs';

const FROM = Date.UTC(2026, 11, 12, 9, 0, 0);
const TO = FROM + 60000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovastrace-'));
test.after(() => removeDir(tmp));

const S = 'taskTRACE001', O = 'taskOTHER002';
const token = (id) => createHash('sha256').update(id).digest('hex').slice(0, 24);
const text = (t) => ({ type: 'text', text: t });
const user = (t) => ({ kind: 'input', message: { role: 'user', content: [text(t)] } });
const asst = (content) => ({ kind: 'message', message: { role: 'assistant', content } });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const result = (id, toolName, content, details = {}, isError = false) => ({ kind: 'message', message: { role: 'toolResult', toolCallId: id, toolName, content: [text(content)], details, isError } });
const turnStart = (id) => ({ kind: 'turnStart', turnId: id });
const turnEnd = (id) => ({ kind: 'turnEnd', turnId: id, status: 'done' });
const shown = (t) => ({ type: 'thinking', thinking: t, thinkingSignature: 'SIGNATURE-HIDDEN' });

function db(file, sessions) {
  const d = new DatabaseSync(file);
  d.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  const ins = d.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  d.exec('BEGIN');
  for (const [session, list] of Object.entries(sessions)) list.forEach(([at, kind, body], i) => ins.run(session, i + 1, at, kind, JSON.stringify(body)));
  d.exec('COMMIT');
  d.close();
}
function spying() {
  const sql = [];
  class Db extends DatabaseSync { prepare(q) { sql.push(q); return super.prepare(q); } }
  return { sqlite: { DatabaseSync: Db }, sql };
}

const IDS = ['toolu_SKILL_RAW_1', 'call_BASH_RAW_2|fc_9', 'call_REPL_RAW_3', 'call_NAV_RAW_4', 'call_SEARCH_RAW_5', 'call_TYPE_RAW_6', 'call_TODO_RAW_7', 'call_ASK_RAW_8', 'call_INTRO_RAW_0', 'call_TAIL_RAW_9', 'call_EMPTY_RAW_10'];
const FORBIDDEN = ['HIDDEN', 'hunter2', 'alice', 'Bearer', 'session=', 'utm_', '#frag', 'pw@', 'user:', 'arguments', 'toolCallId', 'thinkingSignature', 'details', S, O, ...IDS, 'RAW'];
const leaks = (x) => FORBIDDEN.filter((s) => JSON.stringify(x).includes(s));

const ROWS = [
  [FROM - 90000, 'input', user('HISTORY-HIDDEN older ask')],
  [FROM - 90000, 'turnStart', turnStart('t0')],
  [FROM - 80000, 'turnEnd', turnEnd('t0')],
  [FROM - 5000, 'input', user('Record this: file the invoices')],
  [FROM - 5000, 'turnStart', turnStart('t1')],
  [FROM - 4000, 'message', asst([text('Reading the skill first.'), call('call_INTRO_RAW_0', 'read_file', { path: '/home/alice/skills/offview-record/SKILL.md' })])],
  [FROM - 3900, 'message', result('call_INTRO_RAW_0', 'read_file', 'HIDDEN-SKILL-BODY', { skillName: 'Offview Record This', skillIcon: 'HIDDEN-ICON' })],
  [FROM + 1000, 'message', asst([shown('Plan the run'), text('Opening the invoices page'),
    call('toolu_SKILL_RAW_1', 'read_file', { path: 'C:\\Users\\alice\\skills\\invoices\\SKILL.md', offset: 'HIDDEN-OFFSET' }),
    call('call_BASH_RAW_2|fc_9', 'bash', { title: 'List the downloads', command: 'curl -H "Authorization: Bearer HIDDEN-TOKEN" https://user:hunter2@example.com/x', env: 'HIDDEN-ENV' }),
    call('call_REPL_RAW_3', 'repl', { title: 'Open the invoices page', code: "await page.goto('https://bank.example/HIDDEN-REPL-URL'); await page.fill('#pw', 'hunter2')", url: 'https://bank.example/HIDDEN-REPL-ARG' })])],
  [FROM + 1100, 'message', result('toolu_SKILL_RAW_1', 'read_file', 'HIDDEN-SKILL-BODY-2', { skillName: 'Invoices' })],
  [FROM + 1200, 'message', result('call_BASH_RAW_2|fc_9', 'bash', 'READY shown-output password=hunter2', { runtime: 'HIDDEN-DETAIL' })],
  [FROM + 1300, 'message', result('call_REPL_RAW_3', 'repl', 'HIDDEN-PAGE-DUMP', {}, true)],
  [FROM + 2000, 'message', asst([
    call('call_NAV_RAW_4', 'navigate', { url: 'https://pw@example.com/invoices?session=HIDDEN-Q&utm_x=1#frag-HIDDEN', title: 'HIDDEN-NAV-TITLE' }),
    call('call_SEARCH_RAW_5', 'web_search', { query: '  march   invoices\nnorthwind ', filters: 'HIDDEN-FILTER' }),
    call('call_TYPE_RAW_6', 'type', { text: 'HIDDEN-TYPED hunter2', ref: 'HIDDEN-REF' }),
    call('call_TODO_RAW_7', 'write_todos', { todos: [{ content: 'File three invoices', status: 'HIDDEN-STATUS' }] }),
    call('call_EMPTY_RAW_10', 'write_todos', { todos: [] }),
    call(undefined, 'repl', { code: 'HIDDEN-CODE' }),
    call('call_ASK_RAW_8', 'ask_user', { question: 'Which month?', options: ['HIDDEN-OPTION'] }),
    { type: 'toolCall', id: 'HIDDEN-BAD', name: 'bad name;rm', arguments: {} }])],
  [FROM + 3000, 'input', user('March, please')],
  [TO, 'message', asst([text('Filed.')])],
  [TO + 1000, 'message', asst([text('Done: 3 invoices filed'), call('call_TAIL_RAW_9', 'read_file', { path: 'notes/summary.md' })])],
  [TO + 1500, 'turnEnd', turnEnd('t1')],
];
const file = path.join(tmp, 'trace.sqlite');
db(file, { [S]: ROWS, [O]: [[FROM + 1500, 'input', user('Other task HIDDEN')]] });
const opts = { from: FROM, to: TO, session: S, detail: true };
const strip = (messages) => messages.filter((m) => m.kind !== 'trace').map(({ trace, ...m }) => m);
const traced = (messages) => messages.filter((m) => m.trace);

test('trace is off by default, refused when malformed, and ignored without detail', async () => {
  const rec = createAsideRecorder({ dbPath: file });
  const plain = await rec.run(opts);
  assert.deepEqual(await rec.run({ ...opts, trace: false }), plain, 'trace: false is the ordinary detail mode');
  assert.ok(!JSON.stringify(plain).includes('"trace"'), 'no trace field or row without the flag');
  for (const detail of [undefined, false]) {
    const legacy = await rec.run({ from: FROM, to: TO, session: S, ...(detail === undefined ? {} : { detail }) });
    assert.deepEqual(await rec.run({ from: FROM, to: TO, session: S, detail, trace: true }), legacy, 'trace needs detail: ' + detail);
    assert.ok(!JSON.stringify(legacy).includes('"trace"'));
  }
  const tail = { from: FROM, to: TO, session: S, tailTo: TO + 60000 };
  assert.deepEqual(await rec.run({ ...tail, trace: true }), await rec.run(tail), 'ordinary tail unchanged');
  const spy = spying();
  const guarded = createAsideRecorder({ dbPath: file, sqlite: spy.sqlite });
  for (const trace of ['true', 1, null, {}, 0]) {
    const r = await guarded.run({ ...opts, trace });
    assert.deepEqual([r.ok, r.code, r.reason, r.messages], [false, 'bad_request', 'The trace flag is not valid.', []], String(trace));
  }
  assert.deepEqual(spy.sql, [], 'nothing opened for a bad flag');
});

test('trace: opening and window keep every visible row, one primary trace per call, linked skill result', async () => {
  const rec = createAsideRecorder({ dbPath: file });
  const plain = await rec.run(opts);
  const r = await rec.run({ ...opts, trace: true });
  assert.equal(r.ok, true);
  assert.deepEqual(strip(r.messages), plain.messages, 'visible rows, text, kinds, times and order unchanged');
  assert.deepEqual(leaks(r), []);
  const rows = r.messages.map((m) => [m.at - FROM, m.kind ?? '', m.text, m.trace ?? null, m.opening ?? false]);
  assert.deepEqual(rows, [
    [0, 'instruction', 'Record this: file the invoices', null, true],
    [0, '', 'Reading the skill first.', null, true],
    [0, 'trace', 'Used read_file', { tool: 'read_file', call: token('call_INTRO_RAW_0'), sources: [{ kind: 'file', value: 'offview-record/SKILL.md' }] }, true],
    [0, 'action', 'Used Offview Record This skill', { skill: 'Offview Record This', call: token('call_INTRO_RAW_0') }, true],
    [1000, 'thinking', 'Plan the run', null, false],
    [1000, '', 'Opening the invoices page', null, false],
    [1000, 'trace', 'Used read_file', { tool: 'read_file', call: token('toolu_SKILL_RAW_1'), sources: [{ kind: 'file', value: 'invoices/SKILL.md' }] }, false],
    [1033, 'action', 'List the downloads', { tool: 'bash', call: token('call_BASH_RAW_2|fc_9') }, false],
    [1033, 'command', 'curl -H "[secret]', null, false],
    [1066, 'action', 'Open the invoices page', { tool: 'repl', call: token('call_REPL_RAW_3') }, false],
    [1100, 'action', 'Used Invoices skill', { skill: 'Invoices', call: token('toolu_SKILL_RAW_1') }, false],
    [1200, 'output', 'READY shown-output [secret]', null, false],
    [1300, 'action', 'Error', null, false],
    [2000, 'action', 'Used navigate', { tool: 'navigate', call: token('call_NAV_RAW_4'), sources: [{ kind: 'page', value: 'https://example.com/invoices', partial: true }] }, false],
    [2142, 'action', 'Used web_search', { tool: 'web_search', call: token('call_SEARCH_RAW_5'), sources: [{ kind: 'search', value: 'march invoices northwind' }] }, false],
    [2285, 'action', 'Used type', { tool: 'type', call: token('call_TYPE_RAW_6') }, false],
    [2428, 'checklist', '- File three invoices', { tool: 'write_todos', call: token('call_TODO_RAW_7') }, false],
    [2571, 'trace', 'Used write_todos', { tool: 'write_todos', call: token('call_EMPTY_RAW_10') }, false],
    [2714, 'action', 'Used repl', { tool: 'repl' }, false],
    [2857, 'question', 'Which month?', { tool: 'ask_user', call: token('call_ASK_RAW_8') }, false],
    [3000, 'instruction', 'March, please', null, false],
    [60000, '', 'Filed.', null, false],
  ]);
  const calls = traced(r.messages).filter((m) => m.trace.tool);
  assert.equal(calls.length, 11, 'one primary row per valid call, none for the invalid name');
  const tokens = calls.map((m) => m.trace.call).filter(Boolean);
  assert.equal(new Set(tokens).size, tokens.length, 'no call is traced twice');
  assert.ok(tokens.every((t) => /^[0-9a-f]{24}$/.test(t)));
  const skills = r.messages.filter((m) => m.trace?.skill);
  assert.equal(skills.length, 2);
  for (const skill of skills) {
    assert.equal(calls.filter((m) => m.trace.call === skill.trace.call).map((m) => m.trace.tool).join(), 'read_file', 'the skill result links to exactly its read_file call');
    assert.ok(!('tool' in skill.trace));
  }
  assert.ok(r.messages.filter((m) => m.kind === 'command' || m.kind === 'output' || m.text === 'Error').every((m) => !m.trace), 'commands, outputs and errors are not counted again');
  for (const m of r.messages) {
    assert.deepEqual(Object.keys(m).filter((k) => !['role', 'text', 'at', 'kind', 'task', 'opening', 'trace'].includes(k)), []);
    if (m.kind === 'trace') assert.deepEqual(Object.keys(m).filter((k) => k !== 'opening'), ['kind', 'text', 'role', 'at', 'task', 'trace']);
    if (!m.trace) continue;
    assert.deepEqual(Object.keys(m.trace).filter((k) => !['tool', 'skill', 'call', 'sources'].includes(k)), []);
    for (const s of m.trace.sources ?? []) assert.deepEqual(Object.keys(s).filter((k) => !['kind', 'value', 'partial'].includes(k)), []);
  }
  assert.ok(!traced(r.messages).some((m) => m.trace.tool === 'repl' && m.trace.sources), 'no source guessed for repl, not even from a url argument');
});

test('trace: checkpoints place a call\'s trace only once its clock is final, and agree with one full read', async () => {
  const rec = createAsideRecorder({ dbPath: file });
  const read = (since, to, trace = true) => rec.run({ ...opts, since, to: FROM + to, trace });
  const one = await read(FROM + 10, 1050);
  assert.equal(one.pendingAt, FROM + 1000);
  assert.equal(one.pendingAt, (await read(FROM + 10, 1050, false)).pendingAt, 'the same deferral as without trace');
  assert.deepEqual(one.messages.map((m) => [m.at - FROM, m.kind ?? '', m.trace?.tool ?? '']), [[1000, 'thinking', ''], [1000, '', ''], [1000, 'trace', 'read_file']]);
  const two = await read(one.pendingAt, 2500);
  assert.equal(two.pendingAt, FROM + 2000);
  assert.deepEqual(strip(two.messages), (await read(one.pendingAt, 2500, false)).messages);
  const three = await read(two.pendingAt, 60000);
  assert.equal(three.pendingAt, undefined);
  const full = await rec.run({ ...opts, trace: true });
  const window = full.messages.filter((m) => !m.opening);
  assert.deepEqual([...two.messages.filter((m) => m.at < FROM + 2000), ...three.messages], window, 'checkpoints add up to the full read');
  assert.deepEqual(leaks([one, two, three]), []);
});

test('trace: the tail after Stop traces its calls and keeps the final text as the result', async () => {
  const rec = createAsideRecorder({ dbPath: file });
  const tail = { ...opts, tailTo: TO + 60000 };
  const r = await rec.run({ ...tail, trace: true });
  assert.deepEqual(r, { ok: true, done: true, messages: [
    { role: 'agent', text: 'Done: 3 invoices filed', at: TO + 1000, kind: 'result', task: 1 },
    { kind: 'trace', text: 'Used read_file', role: 'agent', at: TO + 1000, task: 1, trace: { tool: 'read_file', call: token('call_TAIL_RAW_9'), sources: [{ kind: 'file', value: 'notes/summary.md' }] } },
  ] });
  assert.deepEqual(strip(r.messages), (await rec.run(tail)).messages);
});

test('trace sources: file paths keep one folder and the name, never roots, homes, traversal or secrets', () => {
  const ev = (args) => ({ kind: 'message', body: JSON.stringify(asst([call('c', 'read_file', args)])) });
  const source = (p) => detailMessages(ev({ path: p }), 1, 1, 1, true)[0].trace.sources?.[0]?.value ?? null;
  const cases = [
    ['/home/alice/skills/offview-record/SKILL.md', 'offview-record/SKILL.md'],
    ['C:\\Users\\alice\\Desktop\\plan.txt', 'Desktop/plan.txt'],
    ['C:\\Users\\alice\\plan.txt', 'plan.txt'],
    ['/Users/alice/plan.txt', 'plan.txt'],
    ['/home/alice', null],
    ['~/notes.md', 'notes.md'],
    ['D:\\plan.txt', 'plan.txt'],
    ['/root/plan.txt', 'plan.txt'],
    ['./docs//guide.md', 'docs/guide.md'],
    ['plan.txt', 'plan.txt'],
    ['../../etc/passwd', null],
    ['docs/../secrets.txt', null],
    ['/home/alice/.ssh/id_rsa', null],
    ['/srv/app/.env', null],
    ['/srv/app/.env.local', null],
    ['/srv/certs/server.pem', null],
    ['/srv/app/api-token.txt', null],
    ['/srv/.aws/credentials', null],
    ['reports/jane.doe@example.com.pdf', 'reports/jane.doe@example.com.pdf'],
    ['reports/Q3 $1,200.pdf', 'reports/Q3 $1,200.pdf'],
    ['file:///C:/x/plan.txt', 'x/plan.txt'],
    ['\\\\server\\share\\plan.txt', 'share/plan.txt'],
    ['bad\nname.txt', null],
    ['', null],
  ];
  assert.deepEqual(cases.map(([p]) => [p, source(p)]), cases);
  for (const args of [{}, { path: 42 }, { path: ['x'] }, { file: 'plan.txt' }]) assert.deepEqual(detailMessages(ev(args), 1, 1, 1, true)[0].trace, { tool: 'read_file', call: token('c') });
});

test('trace sources: only safe http(s) page URLs from allowlisted tools, credentials, query and fragment removed and marked partial', () => {
  const page = (name, args) => detailMessages({ kind: 'message', body: JSON.stringify(asst([call('c', name, args)])) }, 1, 1, 1, true)[0].trace.sources ?? null;
  const p = (url) => page('navigate', { url });
  assert.deepEqual(p('https://example.com/invoices'), [{ kind: 'page', value: 'https://example.com/invoices' }]);
  assert.deepEqual(p('http://example.com'), [{ kind: 'page', value: 'http://example.com/' }]);
  assert.deepEqual(p('https://user:hunter2@example.com/a'), [{ kind: 'page', value: 'https://example.com/a', partial: true }]);
  assert.deepEqual(p('https://example.com/a?token=hunter2'), [{ kind: 'page', value: 'https://example.com/a', partial: true }]);
  assert.deepEqual(p('https://example.com/a#section'), [{ kind: 'page', value: 'https://example.com/a', partial: true }]);
  assert.deepEqual(p('https://example.com/a?'), [{ kind: 'page', value: 'https://example.com/a', partial: true }]);
  assert.deepEqual(p('https://example.com/reset/' + 'Ab9_'.repeat(10)), [{ kind: 'page', value: 'https://example.com/', partial: true }], 'opaque token in the path');
  assert.deepEqual(p('https://example.com/u/jane.doe%40example.com/inbox'), [{ kind: 'page', value: 'https://example.com/u/jane.doe%40example.com/inbox' }], 'an email in the path is blur\'s to cover');
  assert.deepEqual(p('https://example.com/' + 'a/'.repeat(200)), [{ kind: 'page', value: 'https://example.com/', partial: true }], 'too long');
  for (const bad of ['ftp://example.com/x', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'chrome://settings', 'example.com/x', '', 42, null]) assert.equal(p(bad), null, String(bad));
  for (const name of ['open_url', 'web_fetch', 'fetch_url']) assert.deepEqual(page(name, { url: 'https://example.com/a' }), [{ kind: 'page', value: 'https://example.com/a' }], name);
  for (const name of ['repl', 'bash', 'click', 'navigate_back', 'type']) assert.equal(page(name, { url: 'https://example.com/a', code: "page.goto('https://example.com/b')", command: 'curl https://example.com/c' }), null, name);
  assert.equal(page('navigate', { href: 'https://example.com/a', link: 'https://example.com/b' }), null, 'only the url field');
});

test('trace sources: search queries come only from search tools\' query field, scrubbed', () => {
  const src = (name, args) => detailMessages({ kind: 'message', body: JSON.stringify(asst([call('c', name, args)])) }, 1, 1, 1, true)[0].trace.sources ?? null;
  assert.deepEqual(src('web_search', { query: 'northwind  invoices\n2026' }), [{ kind: 'search', value: 'northwind invoices 2026' }]);
  assert.deepEqual(src('search_web', { query: 'invoices for jane.doe@example.com' }), [{ kind: 'search', value: 'invoices for jane.doe@example.com' }]);
  assert.deepEqual(src('web_search', { query: 'api_key=hunter2 docs' }), [{ kind: 'search', value: '[secret]' }]);
  assert.deepEqual(src('web_search', { query: 'open /home/alice/notes.txt' }), [{ kind: 'search', value: 'open [local file]' }]);
  for (const args of [{ query: '' }, { query: '   ' }, { query: 'x'.repeat(301) }, { q: 'northwind' }, { query: ['northwind'] }]) assert.equal(src('web_search', args), null, JSON.stringify(args).slice(0, 40));
  assert.equal(src('search', { query: 'northwind' }), null, 'not an allowlisted search tool');
  assert.equal(src('find', { query: 'northwind' }), null);
});

test('trace: detailMessages unchanged without the flag; trace rows share the count and byte budget', async () => {
  const body = JSON.stringify(ROWS[7][2]);
  const before = detailMessages({ kind: 'message', body }, 5, 1, 50);
  assert.deepEqual(before, detailMessages({ kind: 'message', body }, 5, 1, 50, false));
  assert.deepEqual(strip(detailMessages({ kind: 'message', body }, 5, 1, 50, true)), before);
  assert.ok(!JSON.stringify(before).includes('trace'));

  const big = path.join(tmp, 'trace-big.sqlite');
  const rows = [[FROM - 10, 'input', user('Record this: the big one')], [FROM - 10, 'turnStart', turnStart('z')]];
  for (let i = 0; i < CHAT_PER_RECORDING + 10; i++) rows.push([FROM + 1 + i, 'message', asst([call('id' + i, 'read_file', { path: 'docs/page' + i + '.md' })])]);
  rows.push([TO - 1, 'message', asst([text('FINAL answer')])]);
  db(big, { [S]: rows });
  const r = await createAsideRecorder({ dbPath: big }).run({ ...opts, trace: true });
  assert.equal(r.truncated, true);
  assert.ok(r.messages.length <= CHAT_PER_RECORDING);
  assert.equal(r.messages[0].text, 'Record this: the big one');
  assert.equal(r.messages.at(-1).text, 'FINAL answer');
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'aside-record', id: 'x'.repeat(40), ...r })) < 1024 * 1024);
});

test('trace on the shared Aside fixture: no secret, code, typed value or result reaches a message', async () => {
  const start = Date.UTC(2026, 11, 12, 8, 0, 0);
  const fixture = path.join(tmp, 'fixture.sqlite');
  makeAsideDb(fixture, { start, after: start + 120000 });
  const rec = createAsideRecorder({ dbPath: fixture });
  const o = { from: start, to: start + 60000, session: A, detail: true };
  const plain = await rec.run(o);
  const r = await rec.run({ ...o, trace: true });
  assert.deepEqual(strip(r.messages), plain.messages);
  const added = JSON.stringify([...r.messages.filter((m) => m.kind === 'trace'), ...traced(r.messages).map((m) => m.trace)]);
  assert.deepEqual(SECRETS.filter((s) => added.includes(s)), [], 'what trace adds carries no secret (detail mode already shows the fixture\'s reasoning)');
  assert.ok(!/TOOLRESULT|CODE|call_1|fc_1|hunter2|page\.fill|home/.test(added));
  assert.deepEqual(traced(r.messages).map((m) => [m.at - start, m.kind, m.trace.tool, m.trace.call, m.trace.sources ?? null]), [
    [2000, 'trace', 'read_file', token('call_1|fc_1'), null],
    [3000, 'action', 'repl', token('call_1|fc_1'), null],
    [4000, 'action', 'repl', token('call_1|fc_1'), null],
    [5000, 'action', 'repl', token('call_1|fc_1'), null],
    [5050, 'trace', 'read_file', token('call_1|fc_1'), null],
    [6000, 'action', 'repl', token('call_1|fc_1'), null],
  ], 'secret-bearing paths give no source');
});

test('commands, their output and searches are stored as they were; only what gives access is taken out', async () => {
  const { terminalText } = await import('../agent/task-text.mjs');
  assert.equal(terminalText('fixed in 4d03f3ee, order 10482, version 1.1.0'), 'fixed in 4d03f3ee, order 10482, version 1.1.0');
  for (const text of ['Budget £420 for the room. Contact: Nora Ellwood, nora@brightwater.test, +44 20 7946 0958', 'type "Email=nora@brightwater.test" type "People=14"', 'paid $1,240.00 to Northwind Traders Ltd']) assert.equal(terminalText(text), text);
  const hex = '9f2c4e8a1b7d3f60'.repeat(4), long = 'Kx9mV2pLq7Rt4Zw8Yb3N';
  for (const [text, gone] of [['ENCRYPTION_KEY=' + hex, hex], ['SENDGRID_KEY=' + long, long], ['API key created: ' + long, long], ["page.fill('#password', '" + long + "')", long], ["getByLabel('Password').fill('" + long + "')", long],
    ['Temporary password for nora:\n' + long, long], ['deploy --token \\\n  ' + long, long], ['htpasswd -b f nora ' + long, long], ['| nora | password | ' + long + ' |', long], ['curl -H "Authorization: Bearer HIDDEN-TOKEN-1234567890" https://x.test', 'HIDDEN'], ['login --password hunter2', 'hunter2'], ['card 4111 1111 1111 1111', '4111'], ['your code is 482913', '482913']]) assert.ok(!terminalText('nora@brightwater.test ' + text).includes(gone), text);
});
