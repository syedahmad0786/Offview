import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { callToken } from '../agent/task-text.mjs';
import { readCodingSession } from '../agent/coding-record.mjs';
import { MAX_BYTES } from '../agent/aside-chat.mjs';
import { key, thread, otherThread, writeLog } from './coding-fixture.mjs';
import { childIds, helperLogs, sibling, spawn } from './helper-fixture.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { buildSession } from '../extension/core/session.js';
import { agentTrace } from '../extension/core/agent-trace.js';
import { traceProblems } from '../extension/core/trace-problems.js';
import { recordedOrder } from '../extension/core/recorded-order.js';
import { projectRun } from '../extension/core/compare-runs.js';
import { storedAgents } from '../extension/core/agent-parts.js';
import { agentsOf } from '../extension/core/task-agents.js';
import { fileSession } from '../extension/safe/handover.js';

const from = 1780000000000, to = from + 1600;
const start = { sessionId: 's' + from, recording: true, startedAt: from, reused: false };
async function setup(t, kind, alter) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-helpers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: path.join(root, '.claude'), CODEX_HOME: path.join(root, '.codex') };
  const dir = await helperLogs(env, kind, start, alter);
  return { dir, read: extra => readCodingSession({ kind, from, to, key, recording: start.sessionId, log: callToken(thread), ...extra }, env) };
}

for (const kind of ['claude', 'codex']) {
  test(`${kind}: cached live preview is main-only; Stop reads both linked helpers`, async t => {
    const { read } = await setup(t, kind);
    for (const log of [callToken(thread), undefined]) {
      const preview = await read({ log, preview: true });
      assert.ok(preview.stamp && preview.messages.length);
      assert.ok(preview.messages.every(m => m.task === 1 && !m.actor));
      assert.deepEqual(await read({ log, preview: true, stamp: preview.stamp }), { ok: true, unchanged: true });
      const saved = await read({ log, stamp: preview.stamp });
      assert.deepEqual(saved.messages.filter(m => !m.actor), preview.messages);
      assert.deepEqual([...new Set(saved.messages.map(m => m.task))], [1, 2, 3]);
    }
  });

  test(`${kind}: two helpers, same local read ID, reversed results, one clock`, async t => {
    const { read } = await setup(t, kind);
    const reply = await read();
    assert.ok(reply.ok);
    const helpers = reply.messages.filter(m => m.actor);
    assert.deepEqual(helpers.filter(m => m.kind === 'result').map(m => [m.task, m.at - from]), [[3, 950], [2, 1150]]);
    assert.deepEqual(helpers.filter(m => m.trace?.outcome).map(m => m.task), [2]);
    assert.deepEqual(helpers.flatMap(m => m.trace?.sources?.map(s => s.value) || []), ['work/prices.csv', 'work/seats.csv', 'seat reservations'].map(s => kind === 'codex' ? s.replace('work/', '') : s));
    assert.equal(helpers.every(m => m.role === 'agent'), true);
    for (const m of helpers) assert.deepEqual(m.actor, { kind, id: m.task, parentId: 1, call: callToken(spawn[m.task - 2]) });
    assert.deepEqual(reply.agents.map(a => a.inputs?.map(m => [m.at - from, m.text])), [undefined, ...[100, 200].map(at => [[at + (kind === 'claude' ? 10 : 30), 'OMIT-DELEGATION']])], 'what each was told is kept beside its rows, never among them');
    assert.doesNotMatch(JSON.stringify({ ...reply, agents: reply.agents.map(({ inputs, ...a }) => a) }), new RegExp(['OMIT', thread, otherThread, sibling, ...childIds, ...spawn].join('|')));
    assert.deepEqual((await read({ log: undefined })).messages, reply.messages);
    assert.deepEqual((await read({ tailTo: to + 2000 })).messages, []);
  });

  test(`${kind}: a helper has the name the program gave it, beside its rows; without one it has none`, async t => {
    const name = 'Trains to  Porto\nfor anna@shop.test';
    const { read } = await setup(t, kind, (main, children) => {
      if (kind === 'claude') main.find(m => m.message.content[0]?.id === spawn[0]).message.content[0].input.description = name;
      else children[0][0].payload.source.subagent.thread_spawn.agent_nickname = name;
    });
    const reply = await read();
    assert.deepEqual(reply.agents.map(({ inputs, ...a }) => a), [{ id: 1, parentId: null }, { id: 2, parentId: 1, call: callToken(spawn[0]), title: 'Trains to Porto for anna@shop.test' }, { id: 3, parentId: 1, call: callToken(spawn[1]) }]);
    assert.doesNotMatch(JSON.stringify(reply.messages), /Porto/);
    assert.equal((await read({ preview: true })).agents, undefined);
    const session = { id: start.sessionId, startedAt: from, endedAt: to, startedBy: { via: 'native', agent: kind, callerKey: key } };
    const list = storedAgents(reply.agents.map(a => ({ ...a, kind })), text => text.replace('anna@shop.test', '[email]'));
    const steps = asideRows(reply.messages, false, kind).map(m => ({ ...m, ts: m.at, kind: 'chat', tabId: 0, src: kind, intent: m.kind }));
    const shown = agentsOf(buildSession({ session: { ...session, agents: list }, steps, tabs: [], chunks: [] }));
    assert.deepEqual(shown.map(a => [a.id, a.title, a.rows.length > 0]), [[1, 'Main agent', true], [2, 'Trains to Porto for [email]', true], [3, 'Subagent 2', true]]);
    assert.deepEqual(list.map(a => a.kind), [kind, kind, kind]);
  });

  test(`${kind}: a helper launched in the same message as Start, or before it in that turn, keeps its words`, async t => {
    for (const early of [-5, -300]) {
      const { read } = await setup(t, kind, main => {
        main.find(r => kind === 'claude' ? r.message.content[0]?.id === spawn[0] : r.payload.type === 'function_call' && r.payload.call_id === spawn[0]).timestamp = new Date(from + early).toISOString();
        main.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      });
      const { messages, agents } = await read();
      assert.equal(agents.length, 3);
      assert.deepEqual(messages.filter(m => m.trace?.call === callToken(spawn[0]) && m.task === 1).map(m => m.at), [from], 'its launch is told once, at the start');
      assert.deepEqual(messages.filter(m => m.kind === 'result' && m.actor).map(m => m.text), ['Three seats are available.', 'I couldn’t read the local fare table.']);
    }
  });

  test(`${kind}: what a helper was told is stored without access codes and shown in its own part`, async t => {
    const token = 'd'.repeat(64), words = 'Check the fares for anna@shop.test. OFFVIEW_TASK_TOKEN=' + token;
    const { read } = await setup(t, kind, (main, children) => {
      const first = children[0].find(r => r.message?.content === 'OMIT-DELEGATION' || r.payload?.item?.type === 'UserMessage');
      if (kind === 'claude') first.message.content = words; else first.payload.item.content[0].text = words;
    });
    const reply = await read();
    assert.doesNotMatch(JSON.stringify(reply), new RegExp(token));
    assert.doesNotMatch(JSON.stringify(reply.messages), /Check the fares/);
    const list = storedAgents(reply.agents.map(a => ({ ...a, kind })), text => text.replace('anna@shop.test', '[email]'));
    const session = { id: start.sessionId, startedAt: from, endedAt: to, agents: list };
    const steps = asideRows(reply.messages, false, kind).map(m => ({ ...m, ts: m.at, kind: 'chat', tabId: 0, src: kind, intent: m.kind }));
    const shown = s => agentsOf(buildSession({ session: { ...session, ...s }, steps, tabs: [], chunks: [] })).find(a => a.id === 2).rows[0];
    assert.equal(shown().role, 'person');
    assert.match(shown().text, /^Check the fares for \[email\]\./);
    assert.doesNotMatch(shown({ chatHidden: true }).text, /fares/);
  });

  test(`${kind}: neither a matching time nor a helper file grants membership`, async t => {
    const { read } = await setup(t, kind, (main, children) => {
      if (kind === 'claude') {
        main.find(m => m.toolUseResult?.agentId === childIds[0]).sourceToolAssistantUUID = 'wrong';
        for (const r of children[1]) r.agentId = childIds[0];
      } else {
        main.find(m => m.payload.item?.id === spawn[0]).payload.item.status = 'failed';
        children[1][0].payload.parent_thread_id = otherThread;
      }
    });
    const { messages } = await read();
    assert.ok(messages.length > 1);
    assert.ok(messages.every(m => m.task === 1));
  });

  test(`${kind}: exclude calls outside the linked window, duplicate calls and copied history`, async t => {
    const { read } = await setup(t, kind, main => {
      const isCall = (r, i) => kind === 'claude' ? r.message.content[0]?.id === spawn[i] : r.payload.type === 'function_call' && r.payload.call_id === spawn[i];
      main.find(r => isCall(r, 0)).timestamp = new Date(from - 1000).toISOString();   // before the request that asked for the recording
      main.push(main.find(r => isCall(r, 1)));
    });
    assert.ok((await read()).messages.every(m => m.task === 1));
  });

  test(`${kind}: agent filters keep global step numbers and the video keeps the clock`, async t => {
    const { read } = await setup(t, kind);
    const { messages } = await read();
    const steps = asideRows(messages, true, kind).map(({ at, kind: intent, ...m }) =>
      ({ ...m, intent, kind: 'chat', src: kind, ts: at, tabId: 0 }));
    const dump = { session: { startedAt: from, endedAt: to }, chunks: [], tabs: [], steps };
    const model = buildSession(dump);
    const all = agentTrace(model);
    assert.deepEqual(all.lanes.map(l => [l.id, l.parentId, l.step, l.first - from, l.last - from]), [
      [1, null, undefined, 0, 1260], [2, 1, 1, 270, 1150], [3, 1, 2, 370, 950],
    ]);
    assert.deepEqual(all.steps.slice(0, 2).map(s => [s.launched, s.title]), [[2, 'Started Subagent 1'], [3, 'Started Subagent 2']]);
    const helper = agentTrace(model, null, 3);
    assert.deepEqual(helper.steps.map(s => s.number), [4, 5]);
    assert.deepEqual(helper.replies.map(m => m.text), ['Three seats are available.']);
    assert.equal(helper.steps[0].reason.text, 'I’ll check the available seats.');
    assert.equal(helper.tools.length, 2);
    assert.ok(helper.sources.every(s => !s.value.includes('prices')));
    assert.deepEqual(traceProblems(model).map(m => m.agentId), [2]);
    assert.match(projectRun(model, {}).reply, /room for three/);
    const noFinal = buildSession({ ...dump, steps: steps.filter(m => m.actor || m.intent !== 'result') });
    assert.equal(projectRun(noFinal, {}).reply, '');
    const chat = model.chat.map(m => ({ ...m, t: m.ts - from }));
    const planned = recordedOrder({ durationMs: to - from, lanes: [{ lane: 1, viewable: true, fromMs: 0 }] }, chat);
    assert.deepEqual(planned.filter(run => run.card).map(run => run.card.asideAt), chat.map(m => m.t));
    assert.deepEqual(planned.filter(run => run.card).slice(-3).map(run => run.card.title), ['Subagent 2', 'Subagent 1', 'Main agent']);
    const hidden = buildSession({ ...dump, session: { ...dump.session, chatHidden: true } });
    assert.equal(agentTrace(hidden), null);
    assert.doesNotMatch(JSON.stringify(hidden.chat), /seats|fare|prices|call/);
    assert.deepEqual(traceProblems(hidden), []);
  });
}

for (const kind of ['claude', 'codex']) test(`${kind}: a helper of an earlier task that still works stays out, however the recording was asked for`, async t => {
  const { read } = await setup(t, kind, main => {
    const call = main.find(r => kind === 'claude' ? r.message.content[0]?.id === spawn[0] : r.payload.type === 'function_call' && r.payload.call_id === spawn[0]);
    const asked = Math.min(...main.filter(r => r.message?.role === 'user' || r.payload?.item?.type === 'UserMessage').map(r => Date.parse(r.timestamp)));
    const at = ms => new Date(asked + ms).toISOString();
    call.timestamp = at(100);
    main.push({ timestamp: at(150), ...(kind === 'claude' ? { type: 'assistant', sessionId: thread, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'The earlier answer.' }] } } :
      { type: 'event_msg', payload: { type: 'task_complete' } }) });
    main.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  });
  const { messages, agents } = await read();
  assert.deepEqual(agents.map(a => a.call), [undefined, callToken(spawn[1])]);
  assert.doesNotMatch(JSON.stringify(messages), /fare table/);
});

test('Claude: an access code on the cut of a long instruction is hidden whole', async t => {
  const token = 'd'.repeat(64);
  const { read } = await setup(t, 'claude', (_, children) => { children[0].find(r => r.message.content === 'OMIT-DELEGATION').message.content = 'x'.repeat(19930) + ' OFFVIEW_TASK_TOKEN=' + token; });
  const { agents } = await read();
  assert.equal(agents[1].inputs[0].text.length <= 20000, true);
  assert.doesNotMatch(agents[1].inputs[0].text, /d{8}/);
});

test('a take-away file of a hidden conversation names no agent and holds nothing they were told', () => {
  const agents = [{ id: 1, parentId: null, kind: 'claude' }, { id: 2, parentId: 1, kind: 'claude', title: 'OMIT', maskedTitle: 'OMIT', inputs: [{ at: from, text: 'OMIT', maskedText: 'OMIT' }] }];
  assert.deepEqual(fileSession({ id: 's', chatHidden: true, agents }).agents, [{ id: 1, parentId: null, kind: 'claude' }, { id: 2, parentId: 1, kind: 'claude' }]);
  assert.deepEqual(fileSession({ id: 's', agents }).agents, agents);
});

test('Claude: a report handed back with a tool, as in auto mode, is that helper’s closing words', async t => {
  const report = 'Three fares were found. The cheapest is on Monday.';
  const { read } = await setup(t, 'claude', (_, children) => {
    const row = (ms, role, block) => ({ type: role, agentId: childIds[0], isSidechain: true, sessionId: thread, timestamp: new Date(from + ms).toISOString(), message: { role, content: [block], stop_reason: role === 'assistant' ? 'tool_use' : undefined } });
    children[0].splice(children[0].findIndex(r => r.message.stop_reason === 'end_turn'), 1,
      row(1150, 'assistant', { type: 'tool_use', name: 'SubagentHandback', id: 'back', input: { message: report } }),
      row(1160, 'user', { type: 'tool_result', tool_use_id: 'back', content: '{"success":true,"message":"OMIT"}' }));
  });
  const reply = await read(), own = reply.messages.filter(m => m.task === 2);
  assert.deepEqual([own.at(-1).kind, own.at(-1).text, own.at(-1).at - from], ['result', report, 1150]);
  assert.equal(reply.messages.filter(m => m.text === report).length, 1);
  assert.doesNotMatch(JSON.stringify(reply.messages), /OMIT|SubagentHandback/);
});

test('Claude: cross-wired sidecars and missing transcripts never add a lane', async t => {
  const { read, dir } = await setup(t, 'claude');
  await writeFile(path.join(dir, `agent-${childIds[0]}.meta.json`), JSON.stringify({ toolUseId: spawn[1] }));
  await rm(path.join(dir, `agent-${childIds[1]}.jsonl`));
  const reply = await read();
  assert.ok(reply.ok);
  assert.ok(reply.messages.every(m => m.task === 1));
});

test('Codex: a contradictory output or a fork with no history boundary cannot supply a helper', async t => {
  const { read } = await setup(t, 'codex', (main, children) => {
    main.find(r => r.payload.type === 'function_call_output' && r.payload.call_id === spawn[0]).payload.output = JSON.stringify({ agent_id: sibling });
    delete children[1][0].payload.subagent_history_start_ordinal;
  });
  assert.ok((await read()).messages.every(m => m.task === 1));
});

test('the coding tree shares one byte budget and keeps the launch with each retained answer', async t => {
  const { read } = await setup(t, 'claude', (_, children) => {
    for (const child of children) {
      const message = child[1];
      for (let i = 0; i < 150; i++) child.push({ ...message, timestamp: new Date(from + 700 + i).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(4000) }] } });
    }
  });
  const { messages, truncated } = await read();
  assert.equal(truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(messages)) <= MAX_BYTES);
  assert.equal(messages.filter(m => m.trace?.tool === 'Agent').length, 2);
  assert.deepEqual(messages.slice(-3).map(m => m.task), [3, 2, 1]);
});

test('Claude: a nested background launch keeps its real parent and shares the code permission', async t => {
  const id = 'a719ddf2902cc2110';
  const say = (agentId, ms, role, block, extra) => ({
    type: role, agentId, isSidechain: true, sessionId: thread, timestamp: new Date(from + ms).toISOString(),
    message: { role, content: [block] }, ...extra,
  });
  const { read, dir } = await setup(t, 'claude', (_, children) => {
    children[0].push(
      say(childIds[0], 600, 'assistant', { type: 'tool_use', name: 'Agent', id: 'bg', input: { prompt: 'OMIT' } }),
      say(childIds[0], 605, 'user', { type: 'tool_result', tool_use_id: 'bg' }, { toolUseResult: { agentId: id, status: 'async_launched' } }),
    );
  });
  const file = 'routes/early.js';
  const logs = [
    say(id, 610, 'user', { type: 'text', text: 'OMIT-DELEGATION' }),
    say(id, 650, 'assistant', { type: 'tool_use', name: 'Write', id: 'write', input: { file_path: file, content: 'first' } }),
    say(id, 660, 'user', { type: 'tool_result', tool_use_id: 'write' },
      { toolUseResult: { type: 'create', filePath: file, content: 'first', originalFile: null, structuredPatch: [] } }),
  ];
  await writeFile(path.join(dir, `agent-${id}.jsonl`), logs.map(r => JSON.stringify(r) + '\n').join(''));
  const { messages } = await read({ code: true });
  const edit = messages.find(m => m.task === 4);
  assert.deepEqual(edit.actor, { id: 4, parentId: 2, kind: 'claude', call: callToken('bg') });
  assert.equal(edit.change.file, file);
  assert.doesNotMatch(JSON.stringify((await read()).messages), /OMIT|first|early\.js/);
});

// A helper starts the recording and the session waits for it. deep: that helper was launched by another one.
async function helperStarts(t, kind, { deep = false, finished = false, busy = [], command = 'cd /x && offview start Shops', output } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-starter-')), claude = kind === 'claude';
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: path.join(root, '.claude'), CODEX_HOME: path.join(root, '.codex') };
  const ids = claude ? { main: thread, mid: 'amid01', rec: 'arec02', sib: 'asib03' } : { main: thread, mid: '11111111-7261-4c69-9071-f819aad6f144', rec: '22222222-7261-4c69-9071-f819aad6f144', sib: sibling };
  const logs = Object.fromEntries(Object.keys(ids).map(k => [k, []])), metas = {}, answer = JSON.stringify({ id: start.sessionId, browser: 'agent', recording: true, token: 'd'.repeat(64) });
  const at = ms => new Date(from + ms).toISOString();
  const put = (who, ms, role, content, more) => logs[who].push(claude ? { timestamp: at(ms), type: role, sessionId: thread, uuid: `${who}${ms}`, message: { role, content, stop_reason: 'tool_use' }, ...(who !== 'main' && { isSidechain: true, agentId: ids[who] }), ...more } : { timestamp: at(ms), ...content });
  const say = (who, ms, text) => put(who, ms, 'assistant', claude ? [{ type: 'text', text }] : { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text }] } });
  const ask = (who, ms, text) => put(who, ms, 'user', claude ? text : { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } });
  const run = (who, ms, id, command, done, output) => {
    put(who, ms, 'assistant', claude ? [{ type: 'tool_use', id, name: 'Bash', input: { command } }] : { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd: command }) } });
    put(who, done, 'user', claude ? [{ type: 'tool_result', tool_use_id: id, content: output }] : { type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: 'Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n' + output } });
  };
  const launch = (who, ms, child, name, end) => {
    const id = 'call_' + child;
    metas[child] = { toolUseId: id, description: name };
    if (claude) {
      put(who, ms, 'assistant', [{ type: 'tool_use', id, name: 'Agent', input: { description: name, prompt: 'OMIT-ARGS' } }]);
      if (end) put(who, end, 'user', [{ type: 'tool_result', tool_use_id: id, content: 'OMIT-BACK' }], { sourceToolAssistantUUID: `${who}${ms}`, toolUseResult: { status: 'completed', agentId: ids[child] } });
    } else {
      put(who, ms, '', { type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', namespace: 'multi_agent_v1', call_id: id, arguments: '{"message":"OMIT-ARGS"}' } });
      put(who, ms + 5, '', { type: 'event_msg', payload: { type: 'item_completed', thread_id: ids[who], item: { type: 'CollabAgentToolCall', tool: 'spawn_agent', id, sender_thread_id: ids[who], status: 'completed', receiver_thread_ids: [ids[child]] } } });
    }
  };
  if (!claude) for (const [who, up] of [['main'], ['mid', 'main'], ['rec', deep ? 'mid' : 'main'], ['sib', 'main']]) {
    put(who, -4000, '', { type: 'session_meta', payload: { id: ids[who], ...(up && { parent_thread_id: ids[up], source: { subagent: { thread_spawn: { parent_thread_id: ids[up], agent_nickname: { mid: 'Middle', rec: 'Recorder', sib: 'Sibling' }[who] } } } }) } });
  }
  ask('main', -3500, 'An earlier request');
  say('main', -3400, 'OMIT-EARLIER');
  ask('main', -3000, 'Record both shops');
  if (deep) launch('main', -2500, 'mid', 'Middle');
  launch(deep ? 'mid' : 'main', -2000, 'rec', 'Recorder', finished && 900);
  launch('main', -1900, 'sib', 'Sibling', 800);
  for (const who of ['rec', 'sib']) { ask(who, -1500, 'OMIT-ARGS'); say(who, -1000, 'OMIT-BEFORE'); }
  run('rec', -20, 'start', command, 10, output ?? answer);
  for (const [who, what] of busy) run(who, -30, 'busy-' + who, what, 20, 'ok');
  say('rec', 100, 'Shop two is open.');
  say('rec', 110, 'Token ' + 'd'.repeat(64));
  if (deep) say('mid', 150, 'Waiting for it.');
  say('sib', 200, 'Shop one is closed.');
  say('main', 300, 'Both are looking.');
  run('rec', 400, 'stop', 'offview stop', 700, '{"saved":true}');
  if (claude) {
    const file = await writeLog(env, kind, logs.main), dir = path.join(path.dirname(file), thread, 'subagents');
    await mkdir(dir, { recursive: true });
    for (const who of ['mid', 'rec', 'sib']) if (logs[who].length) {
      await writeFile(path.join(dir, `agent-${ids[who]}.jsonl`), logs[who].map(r => JSON.stringify(r) + '\n').join(''));
      await writeFile(path.join(dir, `agent-${ids[who]}.meta.json`), JSON.stringify(metas[who]));
    }
    await utimes(file, (from - 60000) / 1000, (from - 60000) / 1000);
  } else for (const who of Object.keys(ids)) if (who !== 'mid' || deep) await writeLog(env, kind, logs[who], ids[who]);
  const log = callToken(claude ? thread : ids.rec);
  return { log, read: more => readCodingSession({ kind, from, to: from + 1000, key, recording: start.sessionId, log, usage: true, ...more }, env) };
}

for (const kind of ['claude', 'codex']) {
  test(`${kind}: a recording that a helper starts has its session's chat, with that helper and the one beside it as lanes`, async t => {
    for (const finished of [true, false]) {
      const { read, log } = await helperStarts(t, kind, { finished });
      const r = await read();
      assert.equal(r.ok, true, r.code);
      assert.equal(r.log, log, 'it stays tied to the session that asked');
      const rows = asideRows(r.messages, false, kind);
      const name = m => r.agents.find(a => a.id === m.task)?.title || 'main';
      assert.deepEqual(rows.filter(m => m.kind !== 'action' && m.kind !== 'trace').map(m => [name(m), m.text]),
        [['main', 'Record both shops'], ['Recorder', 'Shop two is open.'], ['Recorder', 'Token [private]'], ['Sibling', 'Shop one is closed.'], ['main', 'Both are looking.']]);
      assert.deepEqual(rows.filter(m => /^Started/.test(m.text)).map(m => m.at), [from, from], 'both were launched before it began');
      assert.deepEqual(r.agents.map(a => a.inputs), [undefined, ...Array(2).fill([{ at: from, text: 'OMIT-ARGS' }])]);
      assert.doesNotMatch(JSON.stringify(r.messages), /OMIT|earlier/);
    }
  });

  test(`${kind}: and one launched by another helper keeps its place in the tree`, async t => {
    const { read } = await helperStarts(t, kind, { deep: true });
    const r = await read(), id = title => r.agents.find(a => a.title === title);
    assert.deepEqual([id('Middle').parentId, id('Recorder').parentId], [1, id('Middle').id]);
    assert.ok(asideRows(r.messages, false, kind).some(m => m.text === 'Shop two is open.'));
  });
}

for (const kind of ['claude', 'codex']) {
  test(`${kind}: what the others run at that moment changes nothing; another agent they run keeps its recording`, async t => {
    const lanes = async options => { const r = await (await helperStarts(t, kind, options)).read(); return r.ok ? r.agents?.map(a => a.title) : r.code; };
    const all = [undefined, 'Recorder', 'Sibling'];
    for (const busy of [[['sib', 'npm test']], [['main', 'npm test']], [['sib', 'npm test'], ['main', './wait.sh']]]) {
      assert.deepEqual(await lanes({ busy }), all, JSON.stringify(busy));
      assert.deepEqual(await lanes({ busy, command: 'offview start Shops > start.json', output: '' }), all, 'without the answer: ' + JSON.stringify(busy));
    }
    if (kind === 'codex') return;   // there each helper has an ID of its own
    assert.deepEqual(await lanes({ command: './record.sh', output: '', busy: [['sib', 'npm test']] }), all, 'which of them it was is not known, whose session it is');
    for (const busy of [[['main', 'grok -p "record it"']], [['sib', 'codex exec "record it"']]]) assert.equal(await lanes({ command: 'npm run lint', output: 'ok', busy }), 'unlinked', JSON.stringify(busy));
  });
}
