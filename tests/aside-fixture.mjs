// A synthetic Aside chat file (bayside.sqlite) with the shape Aside 2.26.1211.747 writes, for the Aside import tests.
// Two tasks: A (the recording's) and B (another task, never to leak). Words that must never reach a recording are
// marked SECRET; EXPECTED is what the reader must return for A, in order.
import { DatabaseSync } from 'node:sqlite';

export const A = 'taskAAAA01';
export const B = 'taskBBBB02';
export const SECRETS = ['SECRET', 'hunter2', 'OLDER-ASK', 'EARLY-REPLY', 'AFTER-END', 'agent_peers', 'memory_recall', 'site_skill', 'tab_lifecycle'];
export const SAID = 'Checking   the totals\nnow';            // also posted with say (other whitespace): added once
export const EXPECTED = (start) => [
  { role: 'person', text: 'Please file the March invoices for Northwind', at: start - 50000, kind: 'instruction' },
  { role: 'agent', text: 'Opening the invoices page', at: start + 2000 },
  { role: 'agent', text: 'Used repl (4×), read_file', at: start + 3000, kind: 'action' },
  { role: 'person', text: 'Also attach the PDF', at: start + 7000, kind: 'instruction' },
  { role: 'agent', text: SAID, at: start + 8000 },
  { role: 'agent', text: 'Done: 3 invoices filed', at: start + 9000 },
];

const peers = { role: 'system-message', kind: 'agent_peers', content: 'Other tasks: ' + B + ' "B-SECRET-ASK wire the money"', metadata: { digest: 'x' }, timestamp: 0 };
const skill = { role: 'system-message', kind: 'site_skill', content: 'SKILL-SECRET', metadata: {}, timestamp: 0 };
const memory = { role: 'system-message', kind: 'memory_recall', content: 'MEMORY-SECRET the person lives at 1 Secret Road', metadata: {}, timestamp: 0 };
const input = (text, at, extra = {}) => ({ kind: 'input', requestId: 'r', mode: 'prompt', from: 'headless', message: { role: 'user', content: [{ type: 'text', text }], timestamp: at }, context: [peers, skill], after: [memory], ...extra });
const lifecycle = (at) => ({ kind: 'input', message: { role: 'system-message', kind: 'tab_lifecycle', content: [{ type: 'text', text: 'TAB-LIFECYCLE-SECRET tab 7 closed' }], timestamp: at } });
const assistant = (content, at) => ({ kind: 'message', turnId: 't1', message: { role: 'assistant', api: 'x', provider: 'x', model: 'x', content, usage: {}, stopReason: 'toolUse', timestamp: at, durationMs: 900 } });
const thinking = { type: 'thinking', thinking: 'THINKING-SECRET I should use the password hunter2', thinkingSignature: 'sig' };
const call = (name, args) => ({ type: 'toolCall', id: 'call_1|fc_1', name, arguments: args });
const result = (name, text, at, isError = false) => ({ kind: 'message', turnId: 't1', message: { role: 'toolResult', toolCallId: 'call_1', toolName: name, content: [{ type: 'text', text }], details: {}, isError, timestamp: at } });

// start: the recording's start (ms); after: a time after the recording's end (ms)
export function makeAsideDb(file, { start, after, columns = null } = {}) {
  const db = new DatabaseSync(file);
  db.exec(columns ? 'CREATE TABLE bayside_events (' + columns + ')'
    : 'CREATE TABLE bayside_events (session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
  if (columns) { db.close(); return; }
  db.exec('CREATE TABLE bayside_sessions (session TEXT PRIMARY KEY, tree TEXT, last_seq INTEGER, open INTEGER)');
  const ins = db.prepare('INSERT INTO bayside_events (session, seq, epoch, at, kind, body) VALUES (?, ?, 0, ?, ?, ?)');
  const rows = { [A]: [
    [start - 95000, 'profile', { kind: 'profile', profile: 'PROFILE-SECRET' }],
    [start - 90000, 'input', input('OLDER-ASK please ignore', start - 90000)],
    [start - 80000, 'message', assistant([{ type: 'text', text: 'EARLY-REPLY before the recording' }], start - 80000)],
    [start - 50000, 'input', input('Please file the March invoices for Northwind', start - 50000)],
    [start - 20000, 'input', lifecycle(start - 20000)],
    [start + 1000, 'turnStart', { kind: 'turnStart', turnId: 't1' }],
    [start + 2000, 'message', assistant([thinking, { type: 'text', text: 'Opening the invoices page' }, call('read_file', { path: '/home/x/CODE-SECRET.txt' })], start + 2000)],
    [start + 2100, 'message', result('read_file', 'TOOLRESULT-SECRET password=hunter2', start + 2100)],
    [start + 3000, 'message', assistant([call('repl', { title: 'fill', code: "await page.fill('#pw', 'CODE-SECRET hunter2')" })], start + 3000)],
    [start + 3100, 'message', result('repl', 'TOOLRESULT-SECRET page text of the bank', start + 3100)],
    [start + 4000, 'message', assistant([call('repl', { code: 'CODE-SECRET' })], start + 4000)],
    [start + 5000, 'message', assistant([thinking, call('repl', { code: 'CODE-SECRET' }), call('read_file', { path: 'CODE-SECRET' })], start + 5000)],
    [start + 5100, 'message', result('repl', 'TOOLRESULT-SECRET error', start + 5100, true)],
    [start + 6000, 'message', assistant([call('repl', { code: 'CODE-SECRET' })], start + 6000)],
    [start + 7000, 'input', input('Also attach the PDF', start + 7000)],
    [start + 8000, 'message', assistant([{ type: 'text', text: SAID }], start + 8000)],
    [start + 9000, 'message', assistant([thinking, { type: 'text', text: 'Done: 3 invoices filed' }], start + 9000)],
    [start + 9100, 'turnEnd', { kind: 'turnEnd', turnId: 't1', status: 'done' }],
    [start + 9200, 'input', lifecycle(start + 9200)],
    [after, 'message', assistant([{ type: 'text', text: 'AFTER-END reply' }], after)],
    [after + 1000, 'input', input('AFTER-END ask', after + 1000)],
  ], [B]: [
    [start - 40000, 'input', input('B-SECRET-REQUEST before the start', start - 40000)],
    [start + 2500, 'input', input('B-SECRET-ASK in the window', start + 2500)],
    [start + 3500, 'message', assistant([{ type: 'text', text: 'B-SECRET-REPLY in the window' }], start + 3500)],
    [start + 8000, 'message', assistant([{ type: 'text', text: SAID }], start + 8000)],
  ] };
  for (const [session, list] of Object.entries(rows)) list.forEach(([at, kind, body], i) => ins.run(session, i + 1, at, kind, JSON.stringify(body)));
  db.close();
}
