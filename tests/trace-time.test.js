import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';
import { agentTrace } from '../extension/core/agent-trace.js';
import { compareRuns, projectRun } from '../extension/core/compare-runs.js';
import { buildReplayOverview, buildSession } from '../extension/core/session.js';
import { buildSkill } from '../extension/core/skill.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { sopOptions } from '../extension/core/names.js';
import { traceFacts } from '../extension/core/trace-facts.js';
import { traceProblems } from '../extension/core/trace-problems.js';
import { traceMeasure } from '../extension/core/trace-time.js';
import { handoffModel } from '../extension/handoff/model.js';
import { detailMessages, readAsideRecording } from '../agent/aside-record.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { asideTime, codingTime, helperTime } from './time-fixture.mjs';
import { traceFixture } from './trace-fixture.mjs';

const { detect } = globalThis.ABX;
const sum = (rows, field) => rows.reduce((n, row) => n + (row[field] || 0), 0);

test('step clocks do not charge overlaps twice, a second time for a command, or for rendering after Stop', () => {
  const model = buildSession(codingTime());
  const { steps, time } = agentTrace(model);
  assert.equal(model.end - model.start, 9000);
  assert.deepEqual(steps.map(s => s.durationMs), [1000, 1400, 1700, 300, 0, 0]);
  assert.equal(steps.at(-1).afterMs, 3000);
  assert.equal(time.ms, 6000);
  assert.equal(time.gapMs, 3000);
  assert.deepEqual(time.tools.map(t => [t.name, t.ms]), [['Read', 1700], ['Other steps', 1000], ['Bash', 300]]);
  assert.deepEqual(time.groups.map(g => [g.first, g.last]), [[0, 0], [1, 3], [4, 4], [5, 5]]);
  for (const list of [time.groups, time.tools]) {
    assert.equal(sum(list, 'ms') + time.gapMs, time.ms);
    assert.equal(sum(list, 'tokens'), 1469);
  }
  assert.equal(sum(steps.map(s => s.usage), 'tokens'), time.tokens);
  assert.equal(time.counted, 5);
  assert.equal(time.tokens, 1469);
  assert.equal(traceMeasure(time.costUSD, 'usd'), '$0.00357');
  assert.deepEqual(time.models, ['sample-4']);
  const guide = buildSopMarkdown(model);
  assert.match(guide, /6 s recorded · 6 Trace steps · 1,469 tokens logged on 5 steps · sample-4 · \$0\.00357 reported/);
  assert.doesNotMatch(guide, /Start recording|Stop recording/);
});

test('a clip has its own time and token totals, never an inherited session price or time after Stop', () => {
  const dump = codingTime(), model = buildSession(dump);
  const range = { from: model.start + 3500, to: model.start + 4180 };
  const t = agentTrace(model, range).time;
  assert.deepEqual([t.ms, t.gapMs, t.tools[0].ms, t.tokens], [680, 500, 180, 730]);
  assert.equal(t.costUSD, undefined);
  const late = { from: model.start + 6500, to: model.end };
  assert.match(buildSopMarkdown(model, { range: late }), /0 ms recorded · 1 Trace step · 83 tokens/);
  assert.doesNotMatch(buildSopMarkdown(model, { range: late }), /\$|1,469/);
  dump.session.trim = { from: model.start + 500, to: model.end };
  const trimmed = agentTrace(buildSession(dump));
  assert.equal(trimmed.time.tokens, 1348);
  assert.equal(trimmed.time.costUSD, undefined);
  assert.equal(trimmed.steps.some(s => s.usage?.boundary === 'start'), false);
});

test('unmetered sessions keep elapsed time; Map groups split at 12, with no invented tokens or cost', () => {
  for (const long of [false, true]) {
    const model = buildSession(traceFixture(long));
    const { steps, time } = agentTrace(model);
    assert.ok(steps.every(s => Number.isFinite(s.durationMs) && s.durationMs >= 0));
    assert.equal(sum(time.tools, 'ms') + time.gapMs, model.end - model.start);
    assert.equal(sum(time.groups, 'ms') + time.gapMs, model.end - model.start);
    assert.equal(time.groups.length, long ? 17 : 1);
    assert.deepEqual([time.tokens, time.costUSD], [undefined, undefined]);
    assert.doesNotMatch(buildSopMarkdown(model), /tokens logged|reported cost|\$/);
  }
});

test('an indexed replay keeps usage outside the current page, including the last Map group', () => {
  const dump = traceFixture(true);
  const { session, tabs, steps, chunks } = dump;
  const calls = steps.filter(s => s.trace?.tool);
  for (const [i, s] of calls.entries()) s.trace.usage = { tokens: i + 1, model: 'example-model' };
  const index = { session, pages: chunks, start: session.startedAt, end: session.endedAt };
  const indexed = agentTrace(buildReplayOverview(index, tabs, steps));
  assert.deepEqual(indexed.time, agentTrace(buildSession(dump)).time);
  assert.equal(indexed.time.tokens, 19900);
  assert.equal(indexed.time.groups.at(-1).tokens, 1564);
});

test('Aside SQLite: show response timings and model but not the all-zero usage placeholder', () => {
  const dump = asideTime(), model = buildSession(dump);
  const { steps, time } = agentTrace(model);
  assert.equal(steps.length, 9);
  assert.equal(steps[0].durationMs, 700);
  assert.deepEqual(steps[0].usage, { responseMs: 832, model: 'gpt-6.2-sol' });
  assert.equal(steps.filter(s => s.usage).length, 5);
  assert.deepEqual([time.ms, time.tokens, time.costUSD], [18000, undefined, undefined]);
  assert.equal(sum(time.tools, 'ms') + time.gapMs, 18000);
  assert.doesNotMatch(JSON.stringify(dump), /private-|totalTokens|costUSD/);
  assert.match(buildSopMarkdown(model), /18 s recorded · 9 Trace steps · gpt-6\.2-sol/);
});

test('Aside: a positive total belongs to one response, never to its hidden reasoning, every call or a duplicate', () => {
  const seen = new Set();
  const event = { kind: 'message', body: JSON.stringify({ message: { role: 'assistant', model: 'example-2',
    durationMs: 8241, responseId: 'private-id', usage: { totalTokens: 720, reasoning: 104, cost: { total: 0.01 } },
    content: [{ type: 'thinking', thinking: 'not a step' }, { type: 'text', text: 'Checking' },
      { type: 'toolCall', name: 'bash', arguments: { title: 'Test', command: 'node test.js' } }, { type: 'toolCall', name: 'read_file' }] } }) };
  const read = () => detailMessages(event, 1, 1, 10, true, true, { seen }).map(r => r.trace?.usage);
  assert.deepEqual(read(), [undefined, undefined, { tokens: 720, responseMs: 8241, model: 'example-2', shared: true },
    undefined, { model: 'example-2', shared: true }]);
  assert.ok(!read().some(u => u?.tokens != null));
  assert.ok(!detailMessages(event, 1, 1, 10, true, true).some(r => r.trace?.usage));
});

test('trace-only usage respects role, typed scrub and numeric limits, even for imported facts', () => {
  const trace = { usage: { model: 'sample-4', tokens: 100, elapsedMs: 202, costUSD: 0.002, responseId: 'discard' } };
  assert.deepEqual(traceFacts(trace, () => '[typed]').usage, { tokens: 100, elapsedMs: 202, costUSD: 0.002 });
  const row = { role: 'agent', at: 10, task: 1, text: 'Done', kind: 'result', trace };
  assert.ok(asideRows([row])[0].trace.usage);
  for (const patch of [{ task: 0 }, { role: 'person' }]) assert.equal(asideRows([{ ...row, ...patch }])[0].trace, undefined);
  for (const model of ['/private/folder', 'key@site.test', 'x'.repeat(160), '<model>', 'abc/../words']) {
    assert.equal(traceFacts({ usage: { model, tokens: 1.5, elapsedMs: -1, responseMs: Infinity, costUSD: '0.028', sessionCostUSD: -1 } }), undefined);
  }
  const dump = codingTime();
  const action = dump.steps.find(s => s.trace?.tool);
  action.trace.usage.costUSD = 0.01;
  assert.equal(agentTrace(buildSession(dump)).time.costUSD, 0.01);
  assert.equal(traceMeasure(1e-10, 'usd'), '$1.000e-10');
});

test('control rows and log metadata do not reach conversation, skills, problem triggers or portable replay', () => {
  const dump = codingTime(), model = buildSession(dump);
  const plain = buildSession({ ...dump, steps: dump.steps.filter(r => r.intent !== 'trace').map(({ trace, ...r }) =>
    trace?.tool ? { ...r, trace: { tool: trace.tool } } : r) });
  assert.deepEqual(model.chat, plain.chat);
  assert.deepEqual(traceProblems(model), traceProblems(plain));
  const opts = sopOptions({}, model, detect);
  assert.deepEqual(buildSkill(model, { D: detect, opts }), buildSkill(plain, { D: detect, opts }));
  const { data } = handoffModel(model, { detect, opts, isPrivate: () => false });
  assert.doesNotMatch(JSON.stringify(data), /sample-4|costUSD|Start recording|Stop recording|1469/);
  assert.equal(data.trace.steps.length, 3);
  assert.equal(data.trace.time.ms, 6000);
  assert.doesNotMatch(buildSopMarkdown(model, { chat: false }), /Time and usage|sample-4|tokens logged/);
  dump.session.chatHidden = true;
  const hidden = buildSession(dump);
  assert.equal(agentTrace(hidden), null);
  assert.doesNotMatch(buildSopMarkdown(hidden), /Time and usage|sample-4|tokens logged/);
});

test('shared metering labels cannot connect unrelated runs or displace command targets', () => {
  const a = codingTime(), b = codingTime();
  for (const row of b.steps) if (row.intent === 'action' || row.intent === 'command') row.text = 'Different task: ' + row.text;
  const runs = [a, b].map(dump => projectRun(buildSession(dump), {}));
  assert.deepEqual(runs[0].steps.map(s => s.target), ['', 'node test.js', '']);
  assert.equal(runs[0].reply, 'All tests passed.');
  assert.equal(compareRuns(...runs).little, true);
  assert.equal(agentTrace(buildSession(a)).time.tokens, 1469);
});

for (const kind of ['claude', 'codex']) test(`${kind}: helper rollouts have independent counters and one wall clock`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'offview-metered-lanes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const model = buildSession(await helperTime(dir, kind));
  const { time } = agentTrace(model);
  assert.equal(time.ms, 1600);
  assert.equal(time.tokens, 2200);
  assert.deepEqual(time.agents.map(a => a.tokens), [400, 600, 1200]);
  assert.equal(sum(time.agents, 'ms') + time.gapMs, 1600);
  assert.equal(time.costUSD, kind === 'claude' ? 0.06 : undefined);
  for (const lane of time.agents) {
    const selected = agentTrace(model, null, lane.id);
    assert.equal(selected.time.ms, lane.ms);
    assert.equal(sum(selected.time.tools, 'ms'), lane.ms);
    assert.equal(selected.time.tokens, lane.tokens);
    assert.equal(sum(selected.time.groups, 'tokens'), lane.tokens);
    assert.ok(selected.steps.every(s => s.agentId === lane.id));
    assert.equal(selected.time.costUSD, undefined);
    assert.deepEqual(selected.time.models, [lane.id === 1 ? 'lead' : `reader-${lane.id - 1}`]);
  }
  const guide = buildSopMarkdown(model);
  assert.match(guide, /Main agent: .*400 tokens · Subagent 1: .*600 tokens · Subagent 2: .*1,200 tokens/);
  assert.doesNotMatch(guide, /OMIT|helperProof|sessionTokens/);
  if (kind === 'claude') {
    assert.equal(agentTrace(buildSession(await helperTime(dir, kind, true))).time.costUSD, undefined);
    assert.equal(agentTrace(model, { from: model.start + 1, to: model.end }).time.costUSD, undefined);
    model.traceRows.find(m => m.actor && m.trace?.usage).trace.usage.tokens++;
    assert.equal(agentTrace(model).time.costUSD, undefined);
  }
});

test('a waiting parent and two parallel helpers share the recording with page work and gaps', () => {
  const dump = codingTime(), from = dump.session.startedAt;
  const page = traceFixture(true);
  dump.tabs = page.tabs;
  dump.chunks = page.chunks;
  dump.chunks[0].t1 = dump.chunks[0].events.at(-1).timestamp = dump.session.endedAt;
  const call = 'a'.repeat(24);
  const action = (task, ms, elapsedMs) => ({
    ts: from + ms, task, role: 'agent', src: 'claude', kind: 'chat', intent: 'action', text: 'Check',
    ...(task > 1 && { actor: { id: task, kind: 'claude', parentId: 1, call } }),
    trace: { tool: task === 1 ? 'Agent' : 'Read', call, usage: { elapsedMs, tokens: task * 10 } },
  });
  dump.steps = [dump.steps[0], action(1, 500, 3500), action(2, 1800, 600), action(3, 2000, 100)];
  const model = buildSession(dump);
  const { time } = agentTrace(model);
  assert.deepEqual(time.agents.map(a => [a.name, a.ms, a.tokens]), [
    ['Page activity', 500, undefined], ['Main agent', 2900, 10], ['Subagent 1', 600, 20], ['Subagent 2', 0, 30],
  ]);
  assert.equal(time.gapMs, 2000);
  assert.equal(time.ms, 6000);
  assert.equal(time.tokens, 60);
  const selected = agentTrace(model, null, 3);
  assert.equal(selected.steps[0].durationMs, 100);
  assert.equal(selected.time.ms, 0);
});

test('Aside: a nested helper gets its own response count; the unassigned clock is not repeated in each lane', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT); CREATE TABLE sessions (id TEXT, parent_id TEXT, trigger TEXT)');
  const event = db.prepare('INSERT INTO bayside_events VALUES (?, ?, ?, ?, ?)');
  const link = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  const ids = ['taskROOT01', 'taskLEFT02', 'taskLEAF03'];
  event.run(ids[0], 0, 1000, 'input', JSON.stringify({ message: { role: 'user', content: 'Check availability' } }));
  ids.forEach((id, i) => {
    const call = `spawn-${i}`;
    const content = i === 2 ? 'Checked' : [{ type: 'toolCall', name: 'subagent', id: call, arguments: { action: 'spawn' } }];
    event.run(id, 1, 1100 + i * 100, 'message', JSON.stringify({ message: { role: 'assistant', content, responseId: 'same',
      usage: { totalTokens: 150 * (i + 1) }, model: 'example-2', durationMs: 45 } }));
    if (i < 2) link.run(ids[i + 1], id, JSON.stringify({ type: 'subagent', toolCallId: call }));
  });
  const result = readAsideRecording(db, { from: 1000, to: 1400, session: ids[0], detail: true, trace: true, linkCalls: true, usage: true }, db);
  db.close();
  const steps = asideRows(result.messages, false, 'aside').map(({ at, kind: intent, ...m }) =>
    ({ ...m, intent, kind: 'chat', src: 'aside', ts: at, tabId: 0 }));
  const model = buildSession({ session: { startedAt: 1000, endedAt: 1400 }, tabs: [], chunks: [], steps });
  const { time } = agentTrace(model);
  assert.deepEqual(time.agents.map(a => a.tokens), [150, 300, 450]);
  assert.equal(time.tokens, 900);
  assert.equal(sum(time.agents, 'ms') + time.gapMs, 400);
  assert.equal(agentTrace(model, null, 3).time.tokens, 450);
});
