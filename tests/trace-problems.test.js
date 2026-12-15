import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detailMessages } from '../agent/aside-record.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { traceProblems, problemRule } from '../extension/core/trace-problems.js';
import { agentTrace } from '../extension/core/agent-trace.js';
import { buildSession } from '../extension/core/session.js';
import { traceFixture } from './trace-fixture.mjs';
import { planted, longReview, skyErrors } from './problem-fixture.mjs';

const agent = (ts, text, intent = 'action', trace, task = 1) => ({ ts, role: 'agent', text, intent, trace, task });
const run = (chat, steps = []) => traceProblems({ start: 0, end: 120000, chat, steps });
const times = model => traceProblems(model).map(p => [p.kind, p.ts - model.start]);

test('a long run flags only the planted events, one loop per run; control has no flags', () => {
  const m = buildSession(longReview());
  assert.deepEqual(times(m), planted);
  assert.equal(traceProblems(m).find(p => p.kind === 'wait').duration, 47000);
  assert.ok(traceProblems(m).every(p => problemRule(p).length > 10));
  assert.deepEqual(times(buildSession(traceFixture(true))), []);
});

test('Sky Atlas: both tool errors use the recorded source clock, not re-timed video positions', () => {
  const m = buildSession(skyErrors());
  const flags = traceProblems(m), at = kind => flags.filter(p => p.kind === kind).map(p => p.ts - m.start);
  assert.deepEqual(at('error'), [13238, 102578]);
  assert.deepEqual(at('wait'), [60190, 102070]);
  assert.deepEqual(at('retry'), []);
  assert.match(flags.at(-1).title, /Open Mars/);
});

test('wait starts 30 seconds into a gap, not after Stop, outside trim, or across a page step', () => {
  const chat = [agent(0, 'Start'), agent(29999, 'Next'), agent(59999, 'Third'), agent(91000, 'End')];
  assert.deepEqual(run(chat).map(p => p.ts), [59999, 89999]);
  assert.deepEqual(run(chat, [{ kind: 'click', ts: 34789 }, { kind: 'nav', ts: 70000 }]), []);
  assert.deepEqual(traceProblems({ start: 34000, end: 92000, chat, session: { endedAt: 70000 } }), []);
  assert.deepEqual(traceProblems({ start: 0, end: 92000, chat, session: { chatHidden: true } }), []);
  assert.deepEqual(traceProblems({ start: 0, end: 92000, steps: [{ ts: 0 }, { ts: 90000 }] }), []);
});

test('only identical, identifiable actions repeat, with no unrelated page or output progress', () => {
  const repeated = (text, opts) => [1, 2, 3, 4].map(ts => agent(ts, text, 'action', opts));
  for (const text of ['Used repl', 'Used Read', 'Used exec_command', 'Open [local file]']) assert.deepEqual(run(repeated(text)), []);
  const read = repeated('Used Read', { tool: 'Read', sources: [{ kind: 'file', value: 'docs/README.md' }] });
  assert.deepEqual(run(read).map(f => f.ts), [3]);
  read[2].trace = { tool: 'Read', sources: [{ kind: 'file', value: 'docs/GUIDE.md' }] };
  assert.deepEqual(run(read), []);
  const actions = repeated('Open queue');
  assert.deepEqual(run(actions, [{ kind: 'click', ts: 2.5, tabId: 1 }]), []);
  actions.splice(2, 0, agent(2, 'Progress', 'output'));
  assert.deepEqual(run(actions), []);
  const clicks = [1, 2, 3, 4].map(ts => ({ ts, tabId: 3, kind: 'click', target: 'Run', verb: 'Clicked' }));
  assert.deepEqual(run([agent(0, 'Open')], clicks), [{ kind: 'loop', ts: 3, title: 'Clicked Run', tabId: 3 }]);
  clicks[1].tabId = 4;
  assert.deepEqual(run([agent(0, 'Open')], clicks), []);
});

test('a terminal title and its command count as one step; commands must match for a retry', () => {
  const cmd = (ts, line) => [agent(ts, 'Run checks'), agent(ts, line, 'command')];
  const first = [...cmd(1, 'npm test'), agent(2, 'not passed', 'output'), agent(3, 'Error')];
  assert.deepEqual(run([...first, ...cmd(4, 'npm run build')]).map(p => p.kind), ['error']);
  assert.deepEqual(run([...first, ...cmd(4, 'npm test')]).map(p => p.kind), ['error', 'retry']);
  assert.deepEqual(run([...cmd(1, 'npm test'), ...cmd(2, 'npm test')]), []);
});

test('a result ID links only to the same task; failed tool results are not extra tools', () => {
  const call = 'c'.repeat(24);
  const messages = [
    agent(1, 'Inspect first', 'action', { tool: 'Read', call }),
    agent(2, 'Inspect second', 'action', { tool: 'Read', call }, 2),
    agent(3, 'Inspect third', 'action', { tool: 'Read', call: 'a'.repeat(24) }),
    agent(4, 'Error', 'action', { outcome: 'error', call }),
    agent(5, 'Inspect second', 'action', { tool: 'Read' }, 2),
    agent(6, 'Inspect first', 'action', { tool: 'Read' }),
  ];
  const chat = asideRows(messages.map(m => ({ ...m, kind: m.intent, at: m.ts })));
  const model = buildSession({ session: { startedAt: 1, endedAt: 6 }, tabs: [], chunks: [], steps:
    chat.map(m => ({ ...m, ts: m.at, intent: m.kind, kind: 'chat', src: 'claude' })) });
  assert.deepEqual(times(model), [['error', 3], ['retry', 5]]);
  assert.equal(traceProblems(model)[0].title, 'Inspect first');
  assert.equal(agentTrace(model).steps.length, 5);
});

test('explicit questions and refusals, not ordinary error-related prose, thinking, code or output', () => {
  const person = (ts, text) => ({ ts, text, task: 1, role: 'person', intent: 'instruction' });
  const chat = [agent(0, 'No errors', 'plan'), agent(1, 'Error', 'output'), agent(2, 'No?', 'thinking'),
    agent(3, 'Do we continue?', 'result'), person(4, 'Yes'), person(5, 'No'), agent(6, 'Which city?', 'question'), person(7, 'No.')];
  assert.deepEqual(run(chat).map(p => p.kind), ['question', 'question', 'refused']);
  const denied = { role: 'toolResult', toolName: 'repl', toolCallId: 'private', isError: true, content: 'User denied this request: private' };
  const [m] = detailMessages({ kind: 'message', body: JSON.stringify({ message: denied }) }, 1, 1);
  assert.equal(m.text, 'Refused');
  assert.equal(run([agent(1, m.text)])[0].kind, 'refused');
});
