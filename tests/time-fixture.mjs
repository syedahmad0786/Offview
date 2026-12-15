import { DatabaseSync } from 'node:sqlite';
import { readCodingSession } from '../agent/coding-record.mjs';
import { readAsideRecording } from '../agent/aside-record.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { fixtureLog, key, thread } from './coding-fixture.mjs';
import { helperLogs } from './helper-fixture.mjs';
import { traceFixture } from './trace-fixture.mjs';

export function asideTime() {
  const dump = traceFixture();
  const { id, startedAt: from, endedAt: to } = dump.session;
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
  const save = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  let seq = 0;
  function write(t, kind, message) {
    save.run('taskMoon01', ++seq, from + t, kind, JSON.stringify({ kind, message }));
  }
  function assistant(t, durationMs, content) {
    write(t, 'message', { role: 'assistant', model: 'gpt-6.2-sol', responseId: `private-id-${t}`, durationMs,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { total: 0 } }, content });
  }
  const call = (name, args) => ({ type: 'toolCall', name, id: `private-call-${seq}`, arguments: args });
  write(0, 'input', { role: 'user', content: 'Check the moon counts for Venus and Mars, then compare them.' });
  assistant(900, 832, [call('repl', { title: 'Check Venus' })]);
  assistant(5300, 1070, [call('web_search', { query: 'moons of Mars and Venus' })]);
  assistant(9000, 1450, [call('repl', { title: 'Check Mars' })]);
  assistant(15100, 2050, [call('bash', { title: 'Compare the counts', command: 'echo 2' })]);
  assistant(17400, 560, [{ type: 'text', text: 'Venus has no moons. Mars has two.' }]);
  const response = readAsideRecording(db, { from, to, session: 'taskMoon01', trace: true, detail: true, usage: true });
  db.close();
  dump.steps = dump.steps.filter(s => s.kind !== 'chat');
  for (const m of asideRows(response.messages)) dump.steps.push({ sessionId: id, ts: m.at, kind: 'chat', role: m.role, intent: m.kind,
    tabId: 0, src: 'aside', task: m.task, text: m.text, trace: m.trace });
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}

export function codingTime() {
  const start = 1780000000000, id = 'moon-test';
  const dump = { format: 'afr-session', version: 1, session: { id, startedAt: start, endedAt: start + 6000 },
    tabs: [], chunks: [], steps: [] };
  function row(ms, intent, text, usage, tool) {
    dump.steps.push({ sessionId: id, ts: start + ms, tabId: 0, src: 'claude', task: 1, kind: 'chat', text,
      role: intent === 'instruction' ? 'person' : 'agent', intent, ...(usage && { trace: { tool, usage: { model: 'sample-4', ...usage } } }) });
  }
  row(0, 'instruction', 'Check the counts');
  row(0, 'trace', 'Start recording', { tokens: 121, boundary: 'start' });
  row(1000, 'action', 'Check the results', { tokens: 410, elapsedMs: 1400, shared: true }, 'Read');
  row(1000, 'action', 'Run the tests', { elapsedMs: 1700, shared: true }, 'Bash');
  row(1000, 'command', 'node test.js');
  row(4000, 'action', 'Read the report', { tokens: 730, elapsedMs: 300 }, 'Read');
  row(6000, 'trace', 'Stop recording', { tokens: 125, boundary: 'stop' });
  row(9000, 'result', 'All tests passed.', { tokens: 83, sessionCostUSD: 0.0035700000000000003 });
  return dump;
}

export async function helperTime(dir, kind, omitProof = false) {
  const from = 1780000000000, to = from + 1600, recording = 's' + from;
  const env = { CLAUDE_CONFIG_DIR: dir, CODEX_HOME: dir };
  const start = { sessionId: recording, recording: true, startedAt: from, reused: false };
  await helperLogs(env, kind, start, (main, children) => {
    if (kind === 'claude') {
      main.splice(0, 2);
      const final = main.pop();
      const stop = fixtureLog(kind, start).at(-1);
      stop.timestamp = new Date(from + 1400).toISOString();
      final.timestamp = new Date(from + 1900).toISOString();
      main.push(stop, final);
      const entry = (n, tokenCount, costUSD) => ({ inputTokens: tokenCount - n * 10, outputTokens: n * 10,
        cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD });
      main.push({ type: 'cost-state', sessionId: thread, hasUnknownModelCost: false, totalCostUSD: 0.06,
        modelUsage: { lead: entry(4, 400, 0.01), 'reader-1': entry(3, 600, 0.02), 'reader-2': entry(4, 1200, 0.03) } });
    }
    for (const [i, rows] of [main, ...children].entries()) {
      const model = i ? 'reader-' + i : 'lead';
      const n = 100 * (i + 1);
      if (kind === 'claude') {
        for (const r of rows) if (r.type === 'assistant') {
          const id = r.message.content[0].name === 'Agent' ? 'same-response' : r.timestamp;
          Object.assign(r.message, { id, model, usage: { input_tokens: n - 10, output_tokens: 10 } });
        }
      } else {
        const skip = rows[0].payload?.subagent_history_start_ordinal || 0;
        const own = rows.splice(Math.max(skip, 1));
        const event = (type, payload, timestamp = own[0].timestamp) => rows.push({ type, payload, timestamp, ordinal: rows.length });
        const counter = (total, timestamp) => event('event_msg', { type: 'token_count',
          info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: n } } }, timestamp);
        event('turn_context', { model });
        let total = 2000;
        counter(total);
        for (const r of own) {
          event(r.type, r.payload, r.timestamp);
          const p = r.payload;
          if (r.type === 'response_item' && (p.type === 'function_call' || p.type === 'web_search_call' || p.role === 'assistant')) {
            counter(total += n, r.timestamp);
          }
        }
      }
    }
  });
  const request = { kind, from, to, key, recording, usage: true };
  const result = await readCodingSession(request, env);
  const tail = await readCodingSession({ ...request, log: result.log, tailTo: to + 500, helperProof: omitProof ? undefined : result.helperProof }, env);
  const steps = asideRows([...result.messages, ...tail.messages], true, kind).map(({ at, kind: intent, ...m }) =>
    ({ ...m, intent, kind: 'chat', src: kind, ts: at, tabId: 0 }));
  return { session: { name: 'Train fares and availability', id: recording, startedAt: from, endedAt: to }, chunks: [], tabs: [], steps };
}
