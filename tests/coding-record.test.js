import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, appendFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { codingClient } from '../agent/coding-client.mjs';
import { readCodingSession } from '../agent/coding-record.mjs';
import { callToken } from '../agent/task-text.mjs';
import { agentTrace } from '../extension/core/agent-trace.js';
import { buildSession } from '../extension/core/session.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { buildScenePlan } from '../extension/core/export-scenes.js';
import { codingTarget } from '../extension/agent/coding-record.js';
import { mergeConsent } from '../extension/agent/consent.js';
import { asideRows } from '../extension/agent/aside-chat.js';
import { fixtureLog, writeLog, key, thread, otherThread, prompt, reason, startId, finalText, lateText, terminalOut } from './coding-fixture.mjs';

const from = 1780000000000, to = from + 500;
const started = { recording: true, sessionId: 's' + from, startedAt: from, reused: false, startedBy: { agent: 'test', via: 'native' } };
const request = { from, to, key, recording: started.sessionId };
async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-coding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { CODEX_HOME: path.join(root, '.codex'), CLAUDE_CONFIG_DIR: path.join(root, '.claude') };
}

test('clients pass only the local agent identity and digests, never a project path or raw ids', () => {
  assert.deepEqual(codingClient('cli', { CLAUDE_CODE_SESSION_ID: thread }), { kind: 'claude', log: callToken(thread) });
  assert.deepEqual(codingClient('cli', { CODEX_THREAD_ID: thread }), { kind: 'codex', log: callToken(thread) });
  assert.deepEqual(codingClient('codex-mcp-client', {}, { threadId: thread, callId: startId }), { kind: 'codex', log: callToken(thread), call: callToken(startId) });
  assert.equal(codingClient('cli', {}), undefined);
  const req = { cmd: 'start', client: 'mcp', coding: { kind: 'claude', log: callToken(thread), path: 'OMIT' } };
  assert.deepEqual(codingTarget(req), { kind: 'claude', log: callToken(thread) });
  assert.equal(codingTarget({ ...req, coding: { kind: 'claude', log: thread } }), undefined);
  assert.equal(codingTarget({ ...req, cmd: 'status' }), undefined);
  assert.equal(codingTarget({ ...req, client: null }), undefined);
});

test('permission choices are initially absent, independent and reversible', () => {
  const first = mergeConsent(null, { enabled: true, asideChat: true });
  assert.equal(first.claudeChat, undefined);
  assert.equal(first.codexChat, undefined);
  const ok = mergeConsent(first, { claudeChat: true, codexChat: false });
  assert.equal(ok.claudeChat, true);
  assert.equal(ok.codexChat, false);
  const next = mergeConsent(ok, { codexChat: true });
  assert.equal(next.claudeChat, true);
  assert.equal(next.codexChat, true);
  assert.equal(mergeConsent(next, { claudeChat: false }).claudeChat, false);
});

test('the CLI can inherit its key without logging it; commentary at Stop is not a final answer', async t => {
  const env = await setup(t);
  const kind = 'claude';
  const rows = fixtureLog(kind, started).filter(r => r.message?.content?.[0]?.text !== finalText);
  for (const row of rows) {
    const input = row.message?.content?.[0]?.input;
    if (input?.command) input.command = input.command.replace(`--session-key ${key}`, '').trim();
  }
  assert.ok(!JSON.stringify(rows).includes(key));
  await writeLog(env, kind, rows);
  const res = await readCodingSession({ ...request, kind, log: callToken(thread) }, env);
  assert.equal(res.messages[0].text, prompt);
  const comment = res.messages.find(m => m.text === 'I will check the comparison rules.');
  assert.ok(comment);
  const model = buildSession({ session: { id: request.recording, startedAt: from, endedAt: to }, tabs: [], chunks: [],
    steps: [{ kind: 'chat', src: kind, task: 1, role: 'agent', ts: comment.at, text: comment.text, intent: comment.kind }] });
  assert.deepEqual(agentTrace(model).replies, []);
});

test('Codex: a direct MCP call still needs its ID, and late read classification suppresses the body', async t => {
  const env = await setup(t);
  const kind = 'codex';
  const rows = fixtureLog(kind, started);
  delete rows.find(r => r.payload?.name === 'offview_start').payload.namespace;
  const read = rows.find(r => r.payload?.name === 'exec_command');
  read.payload.arguments = JSON.stringify({ cmd: 'inspect planets/table.txt' });
  const [classification] = rows.splice(rows.findIndex(r => r.payload?.item?.type === 'CommandExecution'), 1);
  rows.push(classification);
  rows.splice(rows.indexOf(read), 0, { ...read, timestamp: new Date(to + 1000).toISOString(),
    payload: { ...read.payload, call_id: 'later', name: 'OMIT' } });
  await writeLog(env, kind, rows);
  const linked = { ...request, ...codingClient('codex-mcp-client', {}, { threadId: thread, callId: startId }) };
  const res = await readCodingSession(linked, env);
  assert.equal(res.messages.at(-1).text, finalText);
  assert.ok(res.messages.some(m => m.trace?.sources?.[0]?.value === 'planets/table.txt'));
  assert.doesNotMatch(JSON.stringify(res), /OMIT/);
  assert.equal((await readCodingSession({ ...linked, call: callToken('another') }, env)).ok, false);
});

for (const kind of ['claude', 'codex']) {
  test(`${kind}: log messages keep whitespace and mark over-limit answers`, async t => {
    const env = await setup(t);
    const text = '    code\r\n\n\n\tmore  \n' + 'x'.repeat(5000);
    const rows = JSON.parse(JSON.stringify(fixtureLog(kind, started), (_, v) =>
      v === prompt ? text : v === finalText ? 'y'.repeat(100001) : v));
    await writeLog(env, kind, rows);
    const res = await readCodingSession({ ...request, kind }, env);
    const messages = asideRows(res.messages);
    assert.equal(messages[0].text, text);
    assert.equal(messages.at(-1).text.length, 100000);
    assert.ok(messages.at(-1).text.endsWith('… [cut]'));
  });

  for (const cli of [false, true]) test(`${kind} ${cli ? 'CLI' : 'MCP'}: matched recording, facts and guide, no tool payloads`, async t => {
    const env = await setup(t);
    const file = await writeLog(env, kind, fixtureLog(kind, started, { cli, late: 900 }));
    await appendFile(file, '{"timestamp":"unfinished');
    const other = { ...started, sessionId: 's-other' };
    await writeLog(env, kind, fixtureLog(kind, other, { id: otherThread, cli }), otherThread);
    const res = await readCodingSession({ ...request, kind }, env);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.log, callToken(thread));
    assert.doesNotMatch(JSON.stringify(res), new RegExp(`OMIT|${thread}|${startId}|${key}|offview_start|${started.sessionId}`));
    assert.equal(res.messages[0].text, prompt);
    assert.equal(res.messages[0].at, from);
    assert.equal(res.messages[0].opening, true);
    assert.equal(res.messages.at(-1).text, finalText);
    assert.match(res.messages.find(m => m.kind === 'output').text, /All checks passed\.\n\[local file\]/);
    const steps = asideRows(res.messages).map(m => ({ kind: 'chat', src: kind, task: m.task, role: m.role, text: m.text, intent: m.kind, ts: m.at, trace: m.trace }));
    const dump = { session: { id: request.recording, startedAt: from, endedAt: to }, steps, chunks: [], tabs: [] };
    const model = buildSession(dump), trace = agentTrace(model);
    assert.deepEqual(trace.sources.map(s => s.value), ['planets/table.txt', 'moons of Mars', 'https://atlas.example/mars']);
    assert.deepEqual(trace.skills.map(s => s.name), ['orbit']);
    assert.deepEqual(trace.steps.find(s => s.sources[0]?.kind === 'file').reason, { hidden: true, text: reason });
    assert.deepEqual(trace.tools.map(t => [t.name, t.count]), kind === 'claude'
      ? [['Skill', 1], ['Read', 1], ['WebSearch', 1], ['WebFetch', 1], ['Bash', 1]] : [['exec_command', 2], ['web_search', 2]]);
    assert.equal(trace.replies[0].sources[0].value, 'https://atlas.example/mars');
    assert.deepEqual([model.start, model.end], [from, to]);
    const guide = buildSopMarkdown(model);
    for (const word of [prompt, terminalOut, '## Sources', '## Tools and skills', 'orbit', 'table.txt', 'The comparison passed']) assert.ok(guide.includes(word), word);
    assert.doesNotMatch(guide, /OMIT|exact count|No steps/);
    const marked = buildSopMarkdown({ ...model, steps: [{ ts: from, kind: 'mark', target: 'Verify', whole: true }] });
    assert.ok(marked.includes('Verify') && marked.includes(terminalOut));
    assert.equal(marked.split(prompt).length, 2);
    const plan = buildScenePlan(model, { range: { from, to }, skip: true, fps: 15 });
    assert.ok(plan.frames >= 4 * 15);
    assert.ok(plan.scenes.every(s => s.tabId === null && s.spans.length === 0 && Number.isFinite(s.at)));
    const hidden = buildSession({ ...dump, session: { ...dump.session, chatHidden: true } });
    assert.equal(agentTrace(hidden), null);
    assert.doesNotMatch(buildSopMarkdown(hidden), /All checks|moons|table.txt|## Sources/);
    const tail = await readCodingSession({ ...request, kind, log: res.log, tailTo: from + 1300 }, env);
    assert.equal(tail.done, true);
    assert.deepEqual(tail.messages.map(m => m.text), [lateText]);
  });

  test(`${kind}: overlapping files, wrong task or key, quoted IDs, stale starts and unsuccessful pairs never bind`, async t => {
    const env = await setup(t);
    const read = fields => readCodingSession({ ...request, kind, ...fields }, env);
    const rows = fixtureLog(kind, started);
    const replacement = (a, b) => JSON.parse(JSON.stringify(rows).replaceAll(a, b));
    for (const bad of [fixtureLog(kind, { ...started, reused: true }), fixtureLog(kind, { ...started, recording: false }),
      fixtureLog(kind, { ...started, startedAt: from - 1 }), replacement(key, 'unrelated'),
      replacement('offview_start', 'not_a_start').filter(r => r.message?.content?.[0]?.type !== 'tool_use'),
      rows.filter(r => r.payload?.type !== 'function_call_output' && r.message?.content?.[0]?.type !== 'tool_result')]) {
      await writeLog(env, kind, bad);
      assert.equal((await read()).ok, false);
    }
    await writeLog(env, kind, rows);
    assert.equal((await read({ log: callToken(otherThread) })).ok, false);
    assert.equal((await read({ call: callToken('wrong-id') })).ok, false);
    await writeLog(env, kind, fixtureLog(kind, started, { id: otherThread }), otherThread);
    assert.equal((await read()).code, 'ambiguous');
    assert.equal((await read({ log: callToken(thread) })).ok, true);
  });

  test(`${kind}: a follow-up request closes the tail before any other answer`, async t => {
    const env = await setup(t);
    const rows = fixtureLog(kind, started, { late: 1000 });
    const next = rows.find(r => r.message?.content === prompt || r.payload?.item?.type === 'UserMessage');
    rows.splice(-1, 0, { ...next, timestamp: new Date(to + 100).toISOString() });
    await writeLog(env, kind, rows);
    const r = await readCodingSession({ ...request, kind, tailTo: to + 2000 }, env);
    assert.equal(r.done, true);
    assert.deepEqual(r.messages, []);
  });
}

// The start as agents really run it: part of a longer command, or in a script, with its answer sent elsewhere.
const agentStart = { id: started.sessionId, browser: 'agent', recording: true, address: 'ws://127.0.0.1:41000/' + 'b'.repeat(64), chat: { note: 'Read at Stop { }' } };
function chained(kind, command, output = JSON.stringify(agentStart, null, 2), change = () => {}) {
  const rows = fixtureLog(kind, started, { cli: true });
  for (const r of rows) {
    const p = r.message?.content?.[0];
    if (p?.id === startId) p.input.command = command;
    if (p?.tool_use_id === startId) p.content = output;
    if (r.payload?.call_id !== startId) continue;
    if (r.payload.type === 'function_call') r.payload.arguments = JSON.stringify({ cmd: command });
    else r.payload.output = 'Chunk ID: x\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n' + output;
  }
  change(rows);
  return rows;
}
const STARTS = ["cd /x && offview start 'Fix it'", "cd '/a b'; offview start \"Fix (a) b\" 2>&1 | tee start.txt", "FOO=1 BAR='a b' offview start Fix", 'npx -y offview@1.1.0 start Fix && npm test',
  '/usr/local/bin/node --no-warnings /opt/x/offview.mjs start Fix', "set -e\ncd /work\noffview start \\\n  'Fix it' --video on\nnpm run build", "bash -lc 'cd /x && offview start Fix'", 'OUT=$(offview start Fix); echo "$OUT"',
  'cd C:\\x && node C:\\y\\offview.mjs start Fix', 'if ! offview start Fix; then exit 1; fi', `OFFVIEW_SESSION_KEY=${key} offview start Fix && echo ok`];
const NO_STARTS = ["grep 'offview start' log.txt", 'echo "offview start" && ls', 'cat offview/start', 'cd /x && offview status', "git commit -m 'offview start'", `cd /x && offview start Fix --session-key another`];

for (const kind of ['claude', 'codex']) {
  const read = (env, more) => readCodingSession({ ...request, kind, ...more }, env);
  const opening = r => [r.ok, r.messages.find(m => m.opening)?.text, r.messages.some(m => m.text === finalText)];

  test(`${kind}: a start inside a longer command is found by its answer, also when the session is not known`, async t => {
    const env = await setup(t);
    for (const command of STARTS) {
      await writeLog(env, kind, chained(kind, command, 'warming up { }\n' + JSON.stringify(agentStart, null, 2) + '\n> build\n{"done":true}'));
      const r = await read(env);
      assert.deepEqual(opening(r), [true, prompt, true], command);
      assert.doesNotMatch(JSON.stringify(r), /b{64}|warming up/, 'nothing of the start is in the chat');
    }
    for (const command of NO_STARTS) {
      await writeLog(env, kind, chained(kind, command));
      assert.equal((await read(env)).code, 'unlinked', command);
    }
    await writeLog(env, kind, chained(kind, STARTS[0]));
    await writeLog(env, kind, chained(kind, STARTS[0]).map(r => ({ ...r, ...(r.sessionId && { sessionId: otherThread }), ...(r.type === 'session_meta' && { payload: { ...r.payload, id: otherThread } }) })), otherThread);
    assert.equal((await read(env)).code, 'ambiguous', 'two that fit are none');
  });

  test(`${kind}: a start whose answer is not in the log needs its own session and a command running at that moment`, async t => {
    const env = await setup(t), log = callToken(thread);
    for (const [command, output] of [['cd /x && offview start Fix > start.json', ''], ['offview start Fix | jq -r .address', agentStart.address], ['./record.sh', 'started']]) {
      await writeLog(env, kind, chained(kind, command, output));
      const r = await read(env, { log });
      assert.deepEqual(opening(r), [true, prompt, true], command);
      assert.equal(r.log, log);
      assert.doesNotMatch(JSON.stringify(r), /b{64}|started/);
      assert.equal((await read(env)).code, 'unlinked', 'not without the session: ' + command);
      assert.equal((await read(env, { log: callToken(otherThread) })).ok, false, 'never from another one: ' + command);
    }
    for (const command of ['grok -p "Use offview start for this"', 'cd /x && npx codex exec "Record it"']) {
      await writeLog(env, kind, chained(kind, command, 'done'));
      assert.equal((await read(env, { log })).code, 'unlinked', 'another agent inherits the session ID, and its recording is not this chat: ' + command);
    }
    const own = (command, output, ms = -60000) => rows => {   // a command of this session a minute before
      const [call, result] = chained(kind, command, output).filter(r => r.message?.content?.[0]?.id === startId || r.message?.content?.[0]?.tool_use_id === startId || r.payload?.call_id === startId)
        .map(r => JSON.parse(JSON.stringify(r).replaceAll(startId, 'earlier').replaceAll('row--10', 'row-earlier')));
      call.timestamp = new Date(from + ms).toISOString();
      result.timestamp = new Date(from + ms + 2000).toISOString();
      if (call.uuid) call.uuid = 'row-earlier';
      rows.splice(rows.findIndex(r => Date.parse(r.timestamp) >= from - 500) + 1, 0, call, result);
    };
    for (const [first, output] of [['offview start Mine > a.json', ''], ['offview start Mine', 'offview: no browser']]) for (const command of ['grok -p "record it"', 'claude -p "record it"', null]) {
      const rows = chained(kind, command || 'true', 'done', own(first, output));
      await writeLog(env, kind, command ? rows : rows.filter(r => !JSON.stringify(r).includes(startId)));
      assert.equal((await read(env, { log })).code, 'unlinked', `an earlier start does not claim it: ${first}, then ${command}`);
    }
    for (const [first, output, more] of [['grok -p "record it" &', ''], ['nohup claude -p "record it" > out.txt', ''], ['codex exec "record it"', 'Process running with session ID 7'], ...(kind === 'claude' ? [['grok -p "record it"', 'Command running in background with ID: b1', { run_in_background: true }]] : [])]) {
      const rows = chained(kind, 'npm test', 'ok', own(first, output));
      if (more) Object.assign(rows.find(r => r.message?.content?.[0]?.id === 'earlier').message.content[0].input, more);
      await writeLog(env, kind, rows);
      assert.equal((await read(env, { log })).code, 'unlinked', 'another agent in the background: ' + first);
    }
    await writeLog(env, kind, chained(kind, 'cd ~/codex-tools && bash .claude/skills/shop/record.sh', 'started'));
    assert.equal((await read(env, { log })).ok, true, 'a folder with an agent’s name is no agent');
    const token = 'c'.repeat(64);
    for (const command of ['offview start Fix | jq -r .token', './record.sh']) {
      await writeLog(env, kind, JSON.parse(JSON.stringify(chained(kind, command, token)).replaceAll(terminalOut, 'The token is ' + token)));
      const r = await read(env, { log });
      assert.ok(r.ok && r.messages.some(m => /The token is/.test(m.text)));
      assert.doesNotMatch(JSON.stringify(r), /c{64}/, 'a token repeated later is hidden, though the answer was cut to it: ' + command);
    }
    const at = r => Date.parse(r.timestamp), quiet = rows => rows.splice(0, rows.length, ...rows.filter(r => at(r) < from - 10 || at(r) > from + 5));
    await writeLog(env, kind, chained(kind, './record.sh', 'started', quiet));
    assert.equal((await read(env, { log })).code, 'unlinked', 'a session that was doing nothing then is not it');
    await writeLog(env, kind, chained(kind, 'offview start Fix &', 'in the background', rows => { for (const r of rows) if (at(r) === from + 5) r.timestamp = new Date(from - 5).toISOString(); }));
    assert.deepEqual(opening(await read(env, { log })), [true, prompt, true], 'a start in the background');
    await writeLog(env, kind, chained(kind, STARTS[0], JSON.stringify({ ...agentStart, id: 's' + (from - 9000) })));
    assert.equal((await read(env, { log })).code, 'unlinked', 'the answer names another recording');
  });
}
