import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCodingSession } from '../agent/coding-record.mjs';
import { callToken } from '../agent/task-text.mjs';
import { fixtureLog, key, startId, thread, writeLog } from './coding-fixture.mjs';

const from = 1780000000000, recording = 's' + from;
const timestamp = ms => new Date(from + ms).toISOString();
const claude = (ms, role, block, extra) => ({
  timestamp: timestamp(ms), sessionId: thread, type: role, message: { role, content: [block] }, ...extra,
});
const use = (ms, id, name, input) => claude(ms, 'assistant', { type: 'tool_use', id, name, input }, { uuid: `assistant-${ms}` });
const result = (ms, id, is_error, extra) => claude(ms, 'user', {
  type: 'tool_result', tool_use_id: id, is_error, content: 'OMIT-ANSWER-OR-ERROR',
}, extra);
const codex = (ms, type, fields) => ({ timestamp: timestamp(ms), type: 'response_item', payload: { type, ...fields } });
const call = (ms, call_id, name = 'exec_command', args = { cmd: 'npm test' }) =>
  codex(ms, 'function_call', { call_id, name, arguments: JSON.stringify(args) });
const output = (ms, call_id, output) => codex(ms, 'function_call_output', { call_id, output });
const completed = (ms, id, fields, extra) => ({
  timestamp: timestamp(ms), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id, ...fields }, ...extra },
});
const problem = (ms, id, outcome = 'error') => ({
  role: 'agent', at: from + ms, task: 1, kind: 'action', text: outcome === 'error' ? 'Error' : 'Refused', trace: { outcome, call: callToken(id) },
});

async function messages(t, kind, rows) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-problems-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: root, CODEX_HOME: root };
  const start = { recording: true, sessionId: recording, startedAt: from, reused: false };
  const pair = fixtureLog(kind, start).filter(r => r.payload?.call_id === startId ||
    r.message?.content?.[0]?.id === startId || r.message?.content?.[0]?.tool_use_id === startId);
  await writeLog(env, kind, [...pair, ...rows]);
  const res = await readCodingSession({ kind, from, to: from + 500, key, recording }, env);
  assert.equal(res.ok, true);
  assert.doesNotMatch(JSON.stringify(res), /OMIT/);
  return res.messages;
}

test('Claude: only a paired, explicit tool error is marked, once, at the result', async t => {
  const rows = await messages(t, 'claude', [
    use(-1, 'earlier', 'Read'), result(8, 'earlier', true),
    use(10, 'OMIT-id', 'Bash', { command: 'npm test' }),
    result(15, 'OMIT-id', true, { sourceToolAssistantUUID: 'unrelated' }),
    result(20, 'OMIT-id', true, { sourceToolAssistantUUID: 'assistant-10' }), result(21, 'OMIT-id', true),
    use(25, 'bad', 'Read'), result(27, 'bad', 'true'),
    use(30, 'other', 'Read'), result(32, 'other', true, { isSidechain: true }),
    use(35, 'duplicate', 'Read'), use(36, 'duplicate', 'Read'), result(38, 'duplicate', true),
    result(40, 'missing', true), use(45, 'stop', 'Bash', { command: 'offview stop' }), result(46, 'stop', true),
    use(50, 'mark', 'mcp__offview__offview_mark'), result(51, 'mark', true),
    use(55, 'late', 'Read'), result(501, 'late', true),
  ]);
  assert.deepEqual(rows.filter(m => m.trace?.outcome), [problem(20, 'OMIT-id')]);
  assert.ok(!rows.some(m => m.kind === 'output'));
});

test('Claude: refusal is explicit metadata, not prose or a generic interruption', async t => {
  const rows = await messages(t, 'claude', [
    use(10, 'a', 'Read'), result(15, 'a', true, { toolDenialKind: 'permission-rule' }),
    use(20, 'b', 'Read'), result(25, 'b', true, { toolDenialKind: 'user-rejected' }),
    use(30, 'c', 'Read'), result(35, 'c', true, { toolUseResult: 'User rejected tool use' }),
    use(40, 'd', 'Read'), result(45, 'd', true, { toolDenialKind: 'cancelled' }),
    use(50, 'e', 'Read'), claude(55, 'user', { type: 'tool_result', tool_use_id: 'e', is_error: true, content: 'Permission denied' }),
    use(60, 'f', 'Read'), result(65, 'f', true, { toolDenialKind: 'automode-blocked' }),
  ]);
  assert.deepEqual(rows.filter(m => m.trace?.outcome), [
    problem(15, 'a', 'refused'), problem(25, 'b', 'refused'), problem(35, 'c', 'refused'),
    problem(45, 'd'), problem(55, 'e'), problem(65, 'f', 'refused'),
  ]);
});

const header = code => `Chunk ID: 58a\nWall time: 0.3 seconds\nProcess exited with code ${code}\nOriginal token count: 8\nOutput:\n`;

test('Codex: only canonical nonzero shell headers count, including text parts', async t => {
  const rows = await messages(t, 'codex', [
    call(10, 'OMIT-id'), output(15, 'OMIT-id', header(1) + 'OMIT-ERROR'),
    call(20, 'b'), output(25, 'b', [{ type: 'input_text', text: 'Wall time: 1 seconds\nProcess exited with code -1\nOutput:' },
      { type: 'input_text', text: 'OMIT-ERROR' }]),
    call(30, 'c', 'shell_command', { command: 'npm test' }), output(35, 'c', 'Exit code: 2\nWall time: 0.1 seconds\nOutput:\nOMIT-ERROR'),
    call(40, 'ok'), output(45, 'ok', header(0) + 'Process exited with code 3\nPermission denied'),
    call(50, 'log'), output(55, 'log', 'stderr:\n' + header(1)),
    call(60, 'not-shell', 'mcp__other__exec_command'), output(65, 'not-shell', header(2)),
    call(70, 'stop', 'exec_command', { cmd: 'offview stop' }), output(75, 'stop', header(1)),
    call(80, 'long'), output(85, 'long', 'Warning: truncated output (original token count: 49000)\nTotal output lines: 330\n\n' + header(3) + 'OMIT'),
  ]);
  assert.deepEqual(rows.filter(m => m.trace?.outcome), [problem(15, 'OMIT-id'), problem(25, 'b'), problem(35, 'c'), problem(85, 'long')]);
  assert.deepEqual(rows.find(m => m.at === from + 40).trace, { tool: 'exec_command', call: callToken('ok') });
  assert.equal(rows.find(m => m.at === from + 45).text, 'Process exited with code 3\nPermission denied');
});

test('Codex: a completed command joins its call, not its output; late read classification and duplicate evidence are safe', async t => {
  const rows = await messages(t, 'codex', [
    call(10, 'read'), output(15, 'read', 'OMIT-FILE'),
    completed(20, 'read', { parsed_cmd: [{ type: 'read', path: 'lib/a.js' }], exit_code: 1 }, { completed_at_ms: from + 14 }),
    call(25, 'both'), completed(30, 'both', { status: 'failed' }), output(31, 'both', header(4) + 'OMIT-ERROR'),
    call(35, 'deny'), output(36, 'deny', header(1) + 'OMIT-ERROR'), completed(40, 'deny', { status: 'declined', exit_code: 1 }),
    call(45, 'ok'), completed(50, 'ok', { exit_code: 0, status: 'completed', aggregated_output: header(1) }),
    call(55, 'bad'), completed(56, 'bad', { exit_code: '1' }), completed(57, 'missing', { exit_code: 1 }),
    call(60, 'control', 'offview_mark'), completed(61, 'control', { status: 'declined' }),
    call(65, 'legacy'), { timestamp: timestamp(70), type: 'event_msg', payload: { type: 'exec_command_end', call_id: 'legacy', exit_code: 127 } },
  ]);
  assert.deepEqual(rows.filter(m => m.trace?.outcome), [problem(14, 'read'), problem(30, 'both'), problem(40, 'deny', 'refused'), problem(70, 'legacy')]);
  assert.deepEqual(rows[0].trace.sources, [{ kind: 'file', value: 'lib/a.js' }]);
});

test('Codex: typed failures and declined edits omit details, controls and unrelated events', async t => {
  const rows = await messages(t, 'codex', [
    codex(10, 'custom_tool_call', { name: 'apply_patch', call_id: 'edit', input: 'OMIT-PATCH' }),
    completed(15, 'edit', { type: 'FileChange', status: 'declined', stderr: 'OMIT-ERROR' }),
    call(20, 'lookup', 'mcp__sample__lookup'), completed(25, 'lookup', { type: 'McpToolCall', status: 'failed', error: { message: 'OMIT' } }),
    call(30, 'tool', 'custom'), completed(35, 'tool', { type: 'DynamicToolCall', status: 'failed', error: 'OMIT' }),
    call(40, 'mark', 'mcp__offview__offview_mark'), completed(45, 'mark', { type: 'McpToolCall', status: 'failed' }),
    call(50, 'other'), completed(55, 'other', { type: 'Plan', status: 'failed' }),
  ]);
  assert.deepEqual(rows.filter(m => m.trace?.outcome), [problem(15, 'edit', 'refused'), problem(25, 'lookup'), problem(35, 'tool')]);
});

for (const [kind, name] of [['claude', 'AskUserQuestion'], ['codex', 'request_user_input'], ['codex', 'request_user_input_async']]) {
  test(`${name} records a labelled question but neither arguments nor answer`, async t => {
    const id = 'OMIT-id', args = { questions: [{ question: 'OMIT-QUESTION', options: ['OMIT-OPTION'] }] };
    const rows = await messages(t, kind, kind === 'claude' ? [use(10, id, name, args), result(15, id, false)] :
      [call(10, id, name, args), output(15, id, 'OMIT-ANSWER')]);
    assert.deepEqual(rows, [{ role: 'agent', task: 1, at: from + 10, kind: 'question', text: 'Asked a question', trace: { tool: name, call: callToken(id) } }]);
  });
}
