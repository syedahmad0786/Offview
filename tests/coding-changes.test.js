import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCodingSession } from '../agent/coding-record.mjs';
import { callToken } from '../agent/task-text.mjs';
import { fixtureLog, key, startId, thread, writeLog } from './coding-fixture.mjs';

const from = 1780000000000, to = from + 500, recording = 's' + from;
const timestamp = ms => new Date(from + ms).toISOString();
const changes = res => res.messages.flatMap(m => m.change || []);
const bytes = value => Buffer.byteLength(JSON.stringify(value));

async function session(t, kind, rows, history = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-changes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: root, CODEX_HOME: root };
  const start = { recording: true, sessionId: recording, startedAt: from, reused: false };
  const pair = fixtureLog(kind, start).filter(r => r.payload?.call_id === startId ||
    r.message?.content?.[0]?.id === startId || r.message?.content?.[0]?.tool_use_id === startId);
  await writeLog(env, kind, [...history, ...pair, ...rows]);
  return async fields => {
    const res = await readCodingSession({ kind, from, to, key, recording, code: true, ...fields }, env);
    assert.doesNotMatch(JSON.stringify(res), /OMIT/);
    return res;
  };
}

const file = '/home/OMIT-user/project/planets/summary.js';
function claude(id, ms, name, input, toolUseResult) {
  const uuid = 'OMIT-assistant-' + id;
  const use = { type: 'tool_use', id, name, input: { extra: 'OMIT-ARGS', ...input } };
  const result = { type: 'tool_result', tool_use_id: id, content: 'OMIT-RECEIPT' };
  return [
    { timestamp: timestamp(ms), type: 'assistant', sessionId: thread, uuid, message: { role: 'assistant', content: [use] } },
    { timestamp: timestamp(ms + 4), type: 'user', sessionId: thread, sourceToolAssistantUUID: uuid,
      message: { role: 'user', content: [result] }, toolUseResult: { originalFile: 'OMIT-ORIGINAL', userModified: false, ...toolUseResult } },
  ];
}
const edit = (id, ms = 10, patch = [{ oldStart: 1, newStart: 1, lines: ['-before', '+after'] }]) =>
  claude(id, ms, 'Edit', { file_path: file, old_string: 'before', new_string: 'after', replace_all: false },
    { filePath: file, oldString: 'before', newString: 'after', replaceAll: false, structuredPatch: patch });
const write = (id, ms, content, path = file) => claude(id, ms, 'Write', { file_path: path, content },
  { type: 'create', filePath: path, content, originalFile: null, structuredPatch: [] });
const update = '*** Update File: planets/summary.js\n@@ OMIT-ANCHOR\n-before\n+after';
const diff = '@@ -1 +1 @@\n-before\n+after\n';
function codex(id, ms = 10, body = update, changes = { [file]: { type: 'update', unified_diff: diff, move_path: null } }) {
  return [
    { timestamp: timestamp(ms), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: id,
      id: 'OMIT-item-' + id, status: 'completed', input: `*** Begin Patch\n${body}\n*** End Patch` } },
    { timestamp: timestamp(ms + 4), type: 'event_msg', payload: { type: 'item_completed',
      item: { type: 'FileChange', id, status: 'completed', changes, stderr: 'OMIT-STDERR' } } },
  ];
}

test('Claude: Edit uses only validated hunks at call time; Write creates plus lines, not an extra tool', async t => {
  const lines = [' OMIT-A', ' start', ' one', '-before', '+after', '+inserted', ' two', ' three', ' OMIT-B', ' four', ' five',
    '-gone', ' six', ' seven', ' OMIT-C', '\\ No newline at end of file'];
  const rows = edit('OMIT-id', 30, [{ oldStart: 2, newStart: 8, oldLines: 13, newLines: 13, lines, signature: 'OMIT-SIG' }]);
  const add = write('create', 60, 'first\r\n\r\nthird\r\n', 'C:\\users\\OMIT-user\\planets\\new.js');
  add[1].message.content[0].is_error = false;
  const read = await session(t, 'claude', [...rows, ...add]);
  const res = await read();
  assert.deepEqual(res.messages, [
    { role: 'agent', at: from + 30, task: 1, kind: 'action', text: 'Used Edit', trace: { tool: 'Edit', call: callToken('OMIT-id') },
      change: { file: 'planets/summary.js', op: 'update', hunks: [
        { oldStart: 3, newStart: 9, lines: [' start', ' one', '-before', '+after', '+inserted', ' two', ' three'] },
        { oldStart: 9, newStart: 16, lines: [' four', ' five', '-gone', ' six', ' seven'] },
      ] } },
    { role: 'agent', at: from + 60, task: 1, kind: 'action', text: 'Used Write', trace: { tool: 'Write', call: callToken('create') },
      change: { file: 'planets/new.js', op: 'add', hunks: [{ oldStart: 0, newStart: 1, lines: ['+first', '+', '+third'] }] } },
  ]);
  assert.equal(res.truncated, undefined);
  for (const code of [undefined, false, 1, 'true']) {
    assert.deepEqual((await read({ code })).messages, res.messages.map(({ change, ...m }) => m));
  }
});

test('Claude: missing, ambiguous, conflicting or modified evidence never authorizes code; problem markers survive', async t => {
  const bad = [
    r => { r.sourceToolAssistantUUID = 'wrong'; }, r => { r.sourceToolUseID = 'wrong'; }, r => { r.isSidechain = true; },
    r => { r.toolUseResult.filePath = '/another/project/planets/summary.js'; }, r => { r.toolUseResult.userModified = true; },
    r => { r.toolUseResult.newString = 'other'; }, r => { r.toolUseResult.oldString = 'other'; },
    r => { r.toolUseResult.replaceAll = true; }, r => { r.toolUseResult.type = 'create'; }, r => { r.timestamp = timestamp(9); },
    r => { r.message.content[0].is_error = 'false'; }, r => { r.message.content[0].tool_use_id = 'wrong'; },
    r => { r.message.content.push({ type: 'tool_result', tool_use_id: 'other' }); }, r => { delete r.toolUseResult; },
    r => { r.message.content[0].is_error = true; }, r => { r.message.content[0].is_error = true; r.toolDenialKind = 'user-rejected'; },
  ].flatMap((change, n) => {
    const [use, result] = edit(`invalid-${n}`);
    change(result);
    return [use, result];
  });
  const [use, result] = edit('duplicate');
  const repeated = edit('twice');
  const conflict = write('modified', 35, 'OMIT-WRITE');
  conflict[1].toolUseResult.content = 'other';
  const read = await session(t, 'claude', [...bad, ...conflict, use, result, use, ...repeated, repeated[1], edit('no-result')[0]]);
  const res = await read();
  assert.equal(res.ok, true);
  assert.deepEqual(changes(res), []);
  assert.deepEqual(res.messages.filter(m => m.trace?.outcome).map(m => [m.at, m.text]), [[from + 14, 'Error'], [from + 14, 'Refused']]);
  assert.deepEqual(res, await read({ code: false }));
});

test('Codex: only listed, successfully applied files, in patch order with one tool and no deletion body', async t => {
  const body = `${update}\n*** Add File: planets/new.js\n+new\n*** Delete File: planets/old.js
*** Update File: planets/previous.js
*** Move to: planets/current.js
@@
-before
+after`;
  const prefix = '/home/OMIT-user/project/planets/';
  const [use, result] = codex('OMIT-patch', 25, body, {
    [prefix + 'previous.js']: { type: 'update', move_path: prefix + 'current.js', unified_diff: diff },
    [prefix + 'old.js']: { type: 'delete', content: 'OMIT-DELETED' },
    [prefix + 'new.js']: { type: 'add', content: 'new\n' },
    [file]: { type: 'update', unified_diff: '@@ -1,5 +1,5 @@ OMIT-HEADER\n OMIT-A\n one\n two\n-before\n+after\n three\n@@ -20,0 +21 @@\n+extra\n' },
  });
  const read = await session(t, 'codex', [use, result,
    { ...use, payload: { type: 'custom_tool_call_output', call_id: use.payload.call_id, output: 'OMIT-OUTPUT' } }]);
  const res = await read();
  assert.deepEqual(changes(res), [
    { file: 'planets/summary.js', op: 'update', hunks: [
      { oldStart: 2, newStart: 2, lines: [' one', ' two', '-before', '+after', ' three'] },
      { oldStart: 20, newStart: 21, lines: ['+extra'] },
    ] },
    { file: 'planets/new.js', op: 'add', hunks: [{ oldStart: 0, newStart: 1, lines: ['+new'] }] },
    { file: 'planets/old.js', op: 'delete', hunks: [], hidden: 'unavailable' },
    { file: 'planets/current.js', op: 'move', hunks: [{ oldStart: 1, newStart: 1, lines: ['-before', '+after'] }] },
  ]);
  const [first, ...extra] = res.messages.map(({ change, ...m }) => m);
  assert.deepEqual(first, { role: 'agent', at: from + 25, task: 1, kind: 'action', text: 'Used apply_patch',
    trace: { tool: 'apply_patch', call: callToken('OMIT-patch') } });
  assert.deepEqual(extra, Array(3).fill({ role: 'agent', at: first.at, task: 1, kind: 'action', text: 'Changed a file' }));
  assert.deepEqual((await read({ code: false })).messages, [first]);
});

test('Codex: completed calls, custom output, commands and mismatched results do not prove an edit', async t => {
  const invalid = [
    (p, item) => { item.id = p.id; }, (p, item) => { item.type = 'CommandExecution'; },
    (p, item) => { item.status = 'failed'; }, (p, item) => { item.status = 'declined'; },
    (p, item) => { item.status = 'pending'; }, p => { p.status = 'failed'; }, p => { p.name = 'other'; },
    p => { p.type = 'function_call'; }, p => { p.namespace = 'mcp__other'; }, p => { p.input = p.input.replace('planets/', 'other/'); },
    p => { p.input = 'OMIT-RAW'; }, (p, item) => { item.changes[file].move_path = 'another.js'; },
    (p, item) => { item.changes[file].type = 'add'; }, (p, item) => { item.changes['other.js'] = { type: 'add', content: 'OMIT' }; },
    p => { p.type = 'function_call'; p.name = 'exec_command'; p.arguments = JSON.stringify({ cmd: `apply_patch <<EOF\n${p.input}\nEOF` }); },
  ].flatMap((change, n) => {
    const pair = codex(`invalid-${n}`);
    change(pair[0].payload, pair[1].payload.item);
    return pair;
  });
  const [use] = codex('unconfirmed');
  const output = { ...use, payload: { type: 'custom_tool_call_output', call_id: 'unconfirmed', output: 'OMIT-DONE' } };
  const [call, success] = codex('ambiguous');
  const failure = structuredClone(success);
  failure.payload.item.status = 'failed';
  const conflict = codex('conflict', 90, '*** Add File: planets/summary.js\n+one', { [file]: { type: 'add', content: 'OMIT-OTHER' } });
  const read = await session(t, 'codex', [...invalid, ...conflict, use, output, call, success, failure]);
  const res = await read();
  assert.deepEqual(changes(res), []);
  assert.deepEqual(res.messages.filter(m => m.trace?.outcome).map(m => m.trace.outcome), ['error', 'refused', 'error']);
  assert.deepEqual(res, await read({ code: false }));
});

test('Secret-looking or unsafe names and both ends of a move withhold the name and all content', async t => {
  const names = ['.env.local', 'prod.KEY', '.aws/config', '../public.js', 'id_ed25519', 'secret/hello.js'];
  const hidden = { file: 'Sensitive file', hunks: [], hidden: 'sensitive' };
  const read = await session(t, 'claude', names.flatMap((p, i) => write(String(i), 40, 'OMIT-CONTENT', p)));
  assert.deepEqual(changes(await read()), names.map(() => ({ ...hidden, op: 'add' })));
  const moves = [['safe.js', '.env'], ['confidential.key', 'safe.js']].flatMap(([a, b], i) => codex(String(i), 20,
    `*** Update File: ${a}\n*** Move to: ${b}\n@@\n-old\n+OMIT`,
    { [a]: { type: 'update', move_path: b, unified_diff: '@@ -1 +1 @@\n-old\n+OMIT\n' } }));
  const readMoves = await session(t, 'codex', moves);
  assert.deepEqual(changes(await readMoves()), Array(2).fill({ ...hidden, op: 'move' }));
});

test('Missing or malformed patches never fall back to Write bodies, raw arguments or unprefixed lines', async t => {
  const writeUpdate = write('update', 100, 'OMIT-WHOLE-FILE');
  writeUpdate[1].toolUseResult.type = 'update';
  const read = await session(t, 'claude', [
    ...writeUpdate, ...edit('bad', 20, [{ lines: ['+OMIT\nanother'] }]), ...edit('plain', 30, [{ lines: [' OMIT'] }]),
    ...edit('no-start', 40, [{ oldStart: -5, newStart: 'OMIT', lines: ['-before', '+after'] }]),
  ]);
  const hidden = { file: 'planets/summary.js', op: 'update', hunks: [], hidden: 'unavailable' };
  assert.deepEqual(changes(await read()), [hidden, hidden, hidden, { file: hidden.file, op: 'update', hunks: [{ lines: ['-before', '+after'] }] }]);
  const readDiff = await session(t, 'codex', ['OMIT-HEADER\n+OMIT', '@@ -1,2 +1 @@\n-before\n+OMIT\n'].flatMap((unified_diff, i) =>
    codex(`bad-${i}`, 45, update, { [file]: { type: 'update', unified_diff } })));
  assert.deepEqual(changes(await readDiff()), [hidden, hidden]);
});

for (const [kind, pair] of [['claude', edit], ['codex', codex]]) {
  test(`${kind}: only matched in-window pairs count, never previous edits or the closing tail`, async t => {
    const history = Array.from({ length: 70 }, (_, i) => pair(`past-${i}`, -500 + i)).flat();
    const rows = [...pair('early', -1), ...pair('here', 100), ...pair('late-receipt', 499), ...pair('late', 501)];
    const read = await session(t, kind, rows, history);
    const res = await read();
    assert.equal(res.truncated, undefined);
    assert.deepEqual(res.messages.filter(m => m.change).map(m => m.at), [from + 100]);
    assert.deepEqual((await read({ tailTo: to + 60 })).messages, []);
    assert.equal((await read({ key: 'other' })).code, 'unlinked');
  });
}

test('Capped changes count actual UTF-8 JSON, include no context-only remnants and bound parsing', async t => {
  const escaped = '🪐"\\\t'.repeat(20);
  const read = await session(t, 'claude', [
    ...write('lines', 10, 'one\n'.repeat(5000) + 'OMIT'),
    ...write('bytes', 20, `${escaped}\n`.repeat(70)),
    ...edit('giant', 30, [{ lines: [' OMIT', '+' + 'x'.repeat(9000)] }]),
    ...edit('parser', 40, [{ lines: Array(5000).fill('+OMIT') }]),
  ]);
  const res = await read();
  const [lines, bySize, giant, parser] = changes(res);
  assert.equal(res.truncated, true);
  assert.equal(lines.hunks[0].lines.length, 80);
  assert.ok(bySize.hunks[0].lines.length < 70 && bytes(bySize) > 7900);
  for (const c of [lines, bySize, giant, parser]) assert.ok(c.truncated && bytes(c) <= 8192);
  for (const c of [giant, parser]) assert.ok(c.hidden === 'limit' && c.hunks.length === 0);
});

test('The recording cap covers all files in one tool and all changes across separate calls', async t => {
  const names = Array.from({ length: 70 }, (_, i) => `planets/file-${i}.js`);
  const read = await session(t, 'codex', codex('many', 20,
    names.map(n => `*** Add File: ${n}\n+one`).join('\n'), Object.fromEntries(names.map(n => [n, { type: 'add', content: 'one\n' }]))));
  const res = await read();
  assert.equal(res.truncated, true);
  assert.deepEqual(changes(res).map(c => c.file), names.slice(0, 64));
  assert.equal(res.messages.filter(m => m.trace?.tool).length, 1);
  const large = await session(t, 'claude', names.flatMap((n, i) => write(n, i + 10, '🪐'.repeat(2000), n)));
  const capped = await large();
  assert.equal(capped.truncated, true);
  assert.equal(capped.messages.length, names.length);
  assert.equal(changes(capped).length, 16);
  assert.ok(bytes(changes(capped)) <= 128 * 1024);
});
