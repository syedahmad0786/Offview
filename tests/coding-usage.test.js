import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCodingSession } from '../agent/coding-record.mjs';
import { callToken } from '../agent/task-text.mjs';
import { fixtureLog, key, lateText, prompt, startId, thread, writeLog } from './coding-fixture.mjs';

const from = 1780000000000, to = from + 500, tailTo = to + 1000;
const started = { recording: true, sessionId: 's' + from, startedAt: from, reused: false };
const timestamp = ms => new Date(from + ms).toISOString();
const model = 'claude-sonnet-4-6';
const usage = { input_tokens: 20, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  output_tokens_details: { thinking_tokens: 10 } };
const tokens = rows => rows.reduce((sum, r) => sum + (r.trace?.usage?.tokens || 0), 0);
const measured = rows => rows.filter(r => r.trace?.usage);
const boundary = (name, fields) => ({ role: 'agent', task: 1, at: name === 'start' ? from : to,
  text: name === 'start' ? 'Start recording' : 'Stop recording', kind: 'trace', trace: { usage: { boundary: name, ...fields } } });

async function reader(t, kind, rows) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: root, CODEX_HOME: root };
  await writeLog(env, kind, rows);
  return async fields => {
    const res = await readCodingSession({ kind, from, to, key, recording: started.sessionId, usage: true, ...fields }, env);
    assert.doesNotMatch(JSON.stringify(res), new RegExp(`OMIT|${thread}|${startId}|${key}|${started.sessionId}`));
    return res;
  };
}

const claude = (ms, id, content, extra = {}) => ({ timestamp: timestamp(ms), sessionId: thread,
  type: 'assistant', uuid: `OMIT-assistant-${ms}`, requestId: `OMIT-request-${id}`,
  message: { role: 'assistant', model, id: `OMIT-message-${id}`, usage, content: [content], ...extra } });
const use = (ms, id, name = 'Read', input, response = id) => claude(ms, response, { type: 'tool_use', name, id, input });
const result = (ms, id, extra) => ({ timestamp: timestamp(ms), sessionId: thread, type: 'user', ...extra,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'checked' }] } });
const text = (ms, id, text, extra) => claude(ms, id, { type: 'text', text }, extra);

function claudeLog() {
  const fixture = fixtureLog('claude', started);
  const [start, receipt] = fixture.filter(r => r.message?.content?.[0]?.id === startId || r.message?.content?.[0]?.tool_use_id === startId);
  const rows = [fixture.find(r => r.message?.content === prompt)];
  const pair = (ms, id, block) => {
    rows.push(text(ms - 1, id, 'Checking the counts.'), claude(ms, id, block));
  };
  pair(-10, 'start', start.message.content[0]);
  rows.push({ ...receipt, sourceToolAssistantUUID: rows.at(-1).uuid });
  for (let i = 1; i <= 4; i++) {
    const id = 'OMIT-call-' + i;
    pair(20 * i, id, { type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } });
    rows.push(result(20 * i + 7, id));
  }
  pair(200, 'stop', fixture.at(-1).message.content[0]);
  rows.push(result(550, 'stop'), text(900, 'answer', lateText, { stop_reason: 'end_turn' }),
    { type: 'cost-state', sessionId: thread, hasUnknownModelCost: false, totalCostUSD: 0.00357,
      modelUsage: { [model]: { inputTokens: 140, outputTokens: 210, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.00357 } } });
  return rows;
}

test('Claude: count each response once, only at tools, boundaries and the same-turn late reply', async t => {
  const read = await reader(t, 'claude', claudeLog());
  const { messages } = await read();
  assert.equal(messages[0].text, prompt);
  assert.deepEqual(measured(messages), [boundary('start', { model, tokens: 50 }),
    ...Array.from({ length: 4 }, (_, i) => ({ role: 'agent', at: from + 20 * (i + 1), kind: 'action', text: 'Used Bash', task: 1,
      trace: { tool: 'Bash', call: callToken('OMIT-call-' + (i + 1)), usage: { model, tokens: 50, elapsedMs: 7 } } })),
    boundary('stop', { model, tokens: 50 })]);
  const tail = await read({ tailTo });
  assert.deepEqual(tail.messages, [{ role: 'agent', at: from + 900, kind: 'result', task: 1, text: lateText,
    trace: { usage: { model, tokens: 50, sessionCostUSD: 0.00357 } } }]);
  assert.equal(tokens([...messages, ...tail.messages]), 350);
  assert.equal(tail.done, true);
});

test('live preview: a metered read cannot reuse an unmetered stamp or replace the final Stop read', async t => {
  const read = await reader(t, 'claude', claudeLog().slice(0, -5));
  const plain = await read({ preview: true, usage: false });
  assert.ok(plain.stamp);
  const current = await read({ preview: true, stamp: plain.stamp });
  assert.notEqual(current.stamp, plain.stamp);
  assert.equal(tokens(current.messages), 250);
  assert.deepEqual(await read({ preview: true, stamp: current.stamp }), { ok: true, unchanged: true });
  assert.deepEqual((await read({ stamp: current.stamp })).messages, current.messages);
});

test('Claude: cache counts, parallel tools, exact cost, and visible commentary; no thinking or control replay', async t => {
  const rows = claudeLog().slice(0, 4);
  const extra = { ...usage, cache_read_input_tokens: 12, cache_creation_input_tokens: 3 };
  const both = [claude(10, 'both', { type: 'thinking', thinking: 'check', signature: 'OMIT-signature' }),
    text(11, 'both', 'Checking.'), use(12, 'OMIT-a', 'Read', { file_path: 'src/a.js' }, 'both'),
    use(13, 'OMIT-b', 'Read', {}, 'both')];
  for (const r of both) { r.message.usage = extra; r.costUSD = 0.002; }
  const read = await reader(t, 'claude', [...rows, ...both, result(23, 'OMIT-b'), result(26, 'OMIT-a'),
    use(30, 'mark', 'mcp__offview__offview_mark'), text(40, 'comment', 'All clear.'),
    use(50, 'wrong-stop', 'Bash', { command: 'offview stop --session-key unrelated' })]);
  const { messages } = await read();
  assert.deepEqual(measured(messages).map(r => r.trace.usage), [
    { boundary: 'start', model, tokens: 50 },
    { model, tokens: 65, costUSD: 0.002, elapsedMs: 14, shared: true },
    { model, elapsedMs: 10, shared: true }, { model, tokens: 50 },
  ]);
  assert.deepEqual(measured(messages)[1].trace.sources, [{ kind: 'file', value: 'src/a.js' }]);
  assert.equal(measured(messages).at(-1).text, 'All clear.');
});

test('Claude: aggregate cost requires exact whole-session coverage and no individual charges', async t => {
  for (const change of [
    rows => rows.unshift(text(-600, 'earlier', 'OMIT-earlier')),
    rows => rows.splice(8, 0, { ...text(28, 'side', 'OMIT-side'), isSidechain: true }),
    rows => { rows.at(-1).hasUnknownModelCost = true; },
    rows => { rows.at(-1).modelUsage[model].inputTokens++; },
    rows => { delete rows.at(-1).sessionId; },
    rows => { rows.at(-1).sessionId = 'other'; },
    rows => { rows.at(-2).costUSD = 0.00051; },
    rows => { rows.at(-2).message.model = '/home/OMIT-user/model'; },
    rows => { rows.splice(-2, 0, { ...rows[0], timestamp: timestamp(800) }); },
    rows => rows.push(text(1100, 'other', 'OMIT-other')),
  ]) {
    const rows = claudeLog();
    change(rows);
    const read = await reader(t, 'claude', rows);
    const { messages } = await read({ tailTo });
    assert.ok(!messages.some(m => m.trace?.usage?.sessionCostUSD != null));
  }
});

test('Claude: cache creation and reads must match the corresponding session counters', async t => {
  const rows = claudeLog();
  rows.at(-2).message.usage = { ...usage, cache_creation_input_tokens: 6, cache_read_input_tokens: 14 };
  Object.assign(rows.at(-1).modelUsage[model], { cacheCreationInputTokens: 6, cacheReadInputTokens: 14 });
  const read = await reader(t, 'claude', rows);
  assert.deepEqual((await read({ tailTo })).messages[0].trace.usage, { model, tokens: 70, sessionCostUSD: 0.00357 });
});

test('Claude: malformed counters, opaque models and unpaired results cannot authorize measurements', async t => {
  const [opening, ...start] = claudeLog().slice(0, 4);
  const bad = ['OMIT'.repeat(10), thread, '/home/OMIT/model', 'C:/OMIT/model', 'OMIT/../model', 'a'.repeat(101)];
  const rows = bad.map((model, i) => text(10 + i, i, 'Notice', { usage: { ...usage, input_tokens: -1 }, model }));
  const read = await reader(t, 'claude', [opening, ...start, ...rows,
    use(40, 'a'), result(50, 'a', { sourceToolAssistantUUID: 'wrong' }),
    use(60, 'b'), result(65, 'b', { sourceToolUseID: 'wrong' }),
    use(70, 'c'), result(69, 'c'), use(80, 'd'), result(501, 'd'),
    use(90, 'e'), use(91, 'e'), result(95, 'e'),
    text(110, 'ok', 'Zero.', { usage: { input_tokens: 0, output_tokens: 0 } })]);
  const { messages } = await read();
  assert.ok(!messages.some(m => m.trace?.usage?.elapsedMs != null || m.text === 'Notice' && m.trace?.usage));
  assert.deepEqual(messages.at(-1).trace.usage, { model, tokens: 0 });
});

const codex = (ms, type, payload) => ({ timestamp: timestamp(ms), type, payload });
const item = (ms, type, fields) => codex(ms, 'response_item', { type, ...fields });
const count = (ms, total_tokens, last = 330) => codex(ms, 'event_msg', { type: 'token_count', info: {
  total_token_usage: { total_tokens, cached_input_tokens: 85, reasoning_output_tokens: 10 },
  last_token_usage: { total_tokens: last }, costUSD: 99 } });
const call = (ms, call_id) => item(ms, 'function_call', { name: 'exec_command', call_id, arguments: '{"cmd":"npm test"}' });
const output = (ms, call_id) => item(ms, 'function_call_output', { call_id, output: 'checked' });
const completed = (ms, type, id, start, end) => codex(ms, 'event_msg', { type: 'item_completed',
  started_at_ms: from + start, completed_at_ms: from + end, item: { id, type, status: 'completed' } });
const context = codex(-400, 'turn_context', { model: 'offline-fixture', turn_id: 'OMIT-turn' });

function codexLog() {
  const fixture = fixtureLog('codex', started, { late: 900 });
  const pair = fixture.filter(r => r.payload?.call_id === startId);
  return [fixture[0], context, ...pair, count(8, 330),
    call(20, 'OMIT-a'), completed(31, 'CommandExecution', 'OMIT-a', 21, 29), output(34, 'OMIT-a'), count(35, 660),
    item(50, 'custom_tool_call', { name: 'apply_patch', status: 'completed', call_id: 'OMIT-b', input: 'OMIT-patch' }),
    completed(61, 'FileChange', 'OMIT-b', 51, 59), item(62, 'custom_tool_call_output', { call_id: 'OMIT-b' }), count(63, 990),
    call(75, 'OMIT-c'), output(85, 'OMIT-c'), count(86, 1320),
    fixture.at(-2), output(550, 'stop'), count(600, 1650), fixture.at(-1), count(910, 1980)];
}

test('Codex: cumulative counters, typed durations, late Stop and final answer account for exactly six responses', async t => {
  const read = await reader(t, 'codex', codexLog());
  const { messages } = await read();
  const fields = { model: 'offline-fixture', tokens: 330 };
  assert.deepEqual(measured(messages).map(r => r.trace.usage), [{ boundary: 'start', ...fields },
    { ...fields, elapsedMs: 8 }, { ...fields, elapsedMs: 8 }, { ...fields, elapsedMs: 10 }]);
  assert.deepEqual((await read({ tailTo: to + 50 })).messages, []);
  assert.deepEqual((await read({ tailTo: to + 150 })).messages, []);
  const tail = await read({ tailTo });
  assert.equal(tail.done, true);
  assert.deepEqual(tail.messages, [boundary('stop', fields),
    { role: 'agent', at: from + 900, kind: 'result', task: 1, text: lateText, trace: { usage: fields } }]);
  assert.equal(tokens([...messages, ...tail.messages]), 1980);
});

test('Codex: a same-millisecond command completion uses the observed call-to-output interval', async t => {
  const log = codexLog();
  const event = log.find(r => r.payload?.item?.type === 'CommandExecution');
  event.payload.started_at_ms = event.payload.completed_at_ms;
  const read = await reader(t, 'codex', log);
  const { messages } = await read();
  assert.equal(messages.find(m => m.trace?.tool === 'exec_command').trace.usage.elapsedMs, 14);
});

test('Codex: files from one patch share the tool clock, not duplicate tokens or tool uses', async t => {
  const log = codexLog();
  log.find(r => r.payload?.type === 'custom_tool_call').payload.input =
    '*** Begin Patch\n*** Add File: a.js\n+one\n*** Add File: b.js\n+two\n*** End Patch';
  log.find(r => r.payload?.item?.type === 'FileChange').payload.item.changes = {
    'a.js': { type: 'add', content: 'one\n' }, 'b.js': { type: 'add', content: 'two\n' } };
  const read = await reader(t, 'codex', log);
  const { messages } = await read({ code: true });
  const files = messages.filter(m => m.change);
  assert.deepEqual(files.map(m => m.trace?.tool), ['apply_patch', undefined]);
  assert.deepEqual(files.map(m => m.trace?.usage), [
    { model: 'offline-fixture', shared: true, tokens: 330, elapsedMs: 8 },
    { model: 'offline-fixture', shared: true, elapsedMs: 8 },
  ]);
});

test('Codex: baseline snapshots, repeated totals, commentary, parallel calls and an early Stop counter', async t => {
  const log = codexLog();
  const rows = [...log.slice(0, 2), count(-100, 3000, 500), ...log.slice(2, 4), count(6, 3000, 500), count(8, 3100, 100),
    item(10, 'message', { role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking.' }] }),
    count(12, 3150, 50), count(13, 3150, 50), call(20, 'a'), call(21, 'b'), output(25, 'b'), output(28, 'a'),
    count(30, 3250, 100), count(31, 3250, 100), log.at(-5), count(230, 3400, 150), ...log.slice(-2, -1), count(915, 3500, 100)];
  const read = await reader(t, 'codex', rows);
  const { messages } = await read();
  const model = 'offline-fixture';
  assert.deepEqual(measured(messages).map(r => r.trace.usage), [
    { model, boundary: 'start', tokens: 100 }, { model, tokens: 50 },
    { model, tokens: 100, shared: true, elapsedMs: 8 }, { model, shared: true, elapsedMs: 4 },
    { model, boundary: 'stop', tokens: 150 },
  ]);
  const tail = (await read({ tailTo })).messages;
  assert.deepEqual(measured(tail).map(r => r.trace.usage), [{ model, tokens: 100 }]);
});

test('Codex: no new steps from orphan outputs or timing; no stale totals, cross-turn or reset charges', async t => {
  const log = codexLog();
  const rows = [...log.slice(0, 4), count(7, 8000), output(10, 'orphan'), completed(13, 'CommandExecution', 'orphan', 10, 11),
    call(30, 'a'), completed(40, 'CommandExecution', 'a', 40, 38), count(45, 100), log.at(-5),
    codex(520, 'event_msg', { type: 'user_message', message: 'OMIT-next' }), count(600, 430), ...log.slice(-2)];
  const read = await reader(t, 'codex', rows);
  const { messages } = await read();
  assert.deepEqual(messages.map(r => r.kind), ['action', 'command']);
  assert.deepEqual(messages[0].trace.usage, { model: 'offline-fixture' });
  assert.deepEqual((await read({ tailTo })).messages, []);
});

for (const [kind, build] of [['claude', claudeLog], ['codex', codexLog]]) {
  test(`${kind}: usage requires exact opt-in and a linked recording; legacy command and output rows stay intact`, async t => {
    const read = await reader(t, kind, build());
    const legacy = await read({ usage: false });
    for (const usage of [1, undefined, 'true']) assert.deepEqual(await read({ usage }), legacy);
    assert.equal(measured(legacy.messages).length, 0);
    const plain = (await read()).messages.filter(m => !m.trace?.usage?.boundary).map(m => {
      if (m.trace?.usage) {
        delete m.trace.usage;
        if (!Object.keys(m.trace).length) delete m.trace;
      }
      return m;
    });
    assert.deepEqual(plain, legacy.messages);
    assert.equal((await read({ key: 'unrelated' })).code, 'unlinked');
    assert.equal((await read({ call: callToken('different') })).code, 'unlinked');
  });
}
