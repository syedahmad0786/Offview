import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { callToken } from '../agent/task-text.mjs';
import { readCodingSession } from '../agent/coding-record.mjs';
import { MAX_BYTES } from '../agent/aside-chat.mjs';
import { key, thread, otherThread } from './coding-fixture.mjs';
import { childIds, helperLogs, sibling, spawn } from './helper-fixture.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { buildSession } from '../extension/core/session.js';
import { agentTrace } from '../extension/core/agent-trace.js';
import { traceProblems } from '../extension/core/trace-problems.js';
import { recordedOrder } from '../extension/core/recorded-order.js';
import { projectRun } from '../extension/core/compare-runs.js';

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
    assert.doesNotMatch(JSON.stringify(reply), new RegExp(['OMIT', thread, otherThread, sibling, ...childIds, ...spawn].join('|')));
    assert.deepEqual((await read({ log: undefined })).messages, reply.messages);
    assert.deepEqual((await read({ tailTo: to + 2000 })).messages, []);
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
      main.find(r => isCall(r, 0)).timestamp = new Date(from - 1).toISOString();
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
    assert.deepEqual(all.steps.slice(0, 2).map(s => [s.launched, s.title]), [[2, 'Started Helper 1'], [3, 'Started Helper 2']]);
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
    assert.deepEqual(planned.filter(run => run.card).slice(-3).map(run => run.card.title), ['Helper 2', 'Helper 1', 'Main agent']);
    const hidden = buildSession({ ...dump, session: { ...dump.session, chatHidden: true } });
    assert.equal(agentTrace(hidden), null);
    assert.doesNotMatch(JSON.stringify(hidden.chat), /seats|fare|prices|call/);
    assert.deepEqual(traceProblems(hidden), []);
  });
}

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
