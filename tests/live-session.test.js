import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { liveSteps, liveSession } from '../extension/core/live-session.js';
import { agentTrace } from '../extension/core/agent-trace.js';
import { traceProblems } from '../extension/core/trace-problems.js';
import { readCodingSession } from '../agent/coding-record.mjs';
import { fixtureLog, key, thread, writeLog } from './coding-fixture.mjs';
import { callToken } from '../agent/task-text.mjs';

const row = (text, ts, src = 'post') => ({ kind: 'chat', role: 'agent', text, ts, mid: String(ts), src,
  ...(src === 'post' ? { intent: 'plan' } : { task: 1 }) });

test('a log result replaces a single posted echo; repeated actions and their timing survive', () => {
  const stored = [row('same plan', 1), row('some post', 2), row('already stored', 3, 'aside')];
  const preview = [row('same   plan', 4, 'claude'), row('same plan', 5, 'claude')];
  const before = structuredClone({ stored, preview });
  const rows = liveSteps(stored, { preview });
  assert.deepEqual(rows.map(r => [r.ts, r.intent]), [[2, 'plan'], [4, 'plan'], [5, undefined]]);
  assert.deepEqual(liveSteps(stored, { aside: true }), stored);
  assert.deepEqual({ stored, preview }, before);
});

test('live tab-only activity uses the first replayable page clock and private site labels', () => {
  const url = 'https://private.example/OMIT';
  const index = { session: { startedAt: 1 }, pages: [{ tabId: 1, t0: 2, t1: 6 }],
    tabs: [{ tabId: 1, url, title: 'OMIT' }],
    rows: [{ tabId: 1, ts: 1, kind: 'nav', verb: 'Went to', target: 'OMIT', url },
      { tabId: 1, ts: 5, kind: 'click', verb: 'Clicked', target: 'OMIT', url }] };
  const model = liveSession(index, {}, () => true, 50);
  const trace = agentTrace(model);
  assert.equal(model.start, 2);
  assert.equal(trace.steps[0].title, 'Page recorded');
  assert.equal(model.end, 50);
  assert.equal(trace.steps.at(-1).ts, 5);
  assert.doesNotMatch(JSON.stringify([trace, model.tabs[0].title, model.steps]), /OMIT/);
  assert.equal(agentTrace({ ...model, live: false }), null);
  assert.equal(index.tabs[0].title, 'OMIT');
});

test('the Live view leaves out the page of a hidden conversation', () => {
  const chatSource = { v: 1, source: 'page', tabId: 2, page: 'opened' };
  const tab = (tabId, title) => ({ tabId, title, url: 'https://a.example/' + title });
  const index = { session: { startedAt: 1, chatSource }, pages: [{ tabId: 1, t0: 2, t1: 6 }, { tabId: 2, t0: 2, t1: 6 }],
    tabs: [tab(1, 'work'), tab(2, 'OMIT')], rows: [{ tabId: 2, ts: 5, kind: 'click', verb: 'Clicked', target: 'OMIT' }] };
  assert.deepEqual(liveSession(index, {}, () => false, 50).tabs.map(t => t.tabId), [1, 2]);
  index.session.chatHidden = true;
  const model = liveSession(index, {}, () => false, 50);
  assert.deepEqual(model.tabs.map(t => t.tabId), [1]);
  assert.doesNotMatch(JSON.stringify([model.tabs, model.steps]), /OMIT/);
});

test('hidden conversations cannot feed live trace, its sources or its problem list', () => {
  const preview = [{ ...row('OMIT?', 200, 'codex'), intent: 'question', trace: { tool: 'Read' } }];
  const index = { session: { startedAt: 10, chatHidden: true }, rows: [], tabs: [], pages: [] };
  const model = liveSession(index, { preview }, () => false, 500);
  assert.equal(agentTrace(model), null);
  assert.deepEqual(traceProblems(model), []);
  assert.doesNotMatch(JSON.stringify(model), /OMIT/);
});

for (const kind of ['claude', 'codex']) test(`${kind} preview: complete lines only, changed file, permissions and exact Stop parity`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'offview-live-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir };
  const from = Date.now() - 5000, recording = 's' + from;
  const log = fixtureLog(kind, { recording: true, sessionId: recording, startedAt: from, reused: false });
  const file = await writeLog(env, kind, log.slice(0, -2));
  const request = { kind, key, recording, log: callToken(thread), from, to: from + 1000, code: true };
  const read = extra => readCodingSession({ ...request, preview: true, ...extra }, env);
  const first = await read();
  assert.ok(first.ok && first.stamp && first.messages.length);
  assert.deepEqual(await read({ stamp: first.stamp }), { ok: true, unchanged: true });
  assert.equal((await read({ stamp: first.stamp, key: 'other' })).code, 'unlinked');
  assert.equal((await read({ stamp: first.stamp, code: false })).unchanged, undefined);
  await appendFile(file, JSON.stringify(log.at(-2)));
  const partial = await read({ stamp: first.stamp });
  assert.deepEqual(partial.messages, first.messages);
  await appendFile(file, '\n');
  const full = await read({ stamp: partial.stamp });
  assert.equal(full.messages.length, first.messages.length + 1);
  assert.deepEqual(full.messages, (await readCodingSession(request, env)).messages);
  assert.equal((await read({ to: from + 60 })).stamp, undefined);
  assert.doesNotMatch(JSON.stringify(full), /OMIT|call_test_start|my-synthetic-task/);
});

test('the large place goes to the tab with the newest step, stays for a moment, and keeps what the person chose', async () => {
  const { ago, atWork } = await import('../extension/live-work.js');
  const tabs = [{ tabId: 1, start: 0 }, { tabId: 2, start: 5 }, { tabId: 3, start: 9000 }], steps = (...at) => new Map(at.map(([id, ts]) => [id, { ts }]));
  let was = atWork(tabs.slice(0, 2), steps([1, 100]), null, null, 1000);
  assert.deepEqual(was, { id: 1, since: 1000 });
  assert.equal(atWork(tabs, steps([1, 100], [2, 1500]), was, null, 2000), was, 'not at every step');
  was = atWork(tabs, steps([1, 100], [2, 1500]), was, null, 4000);
  assert.deepEqual(was, { id: 3, since: 4000 }, 'a tab that opened is newer than a step before it');
  assert.equal(atWork(tabs, steps([1, 100], [2, 9500]), was, 1, 9600).id, 1);
  assert.equal(atWork(tabs.slice(0, 2), steps([1, 100]), was, 3, 4100).id, 1, 'one that closed gives its place away at once');
  assert.equal(atWork([], new Map(), was, null, 5000), null);
  assert.deepEqual([500, 3500, 59999, 60000, 130000].map(ago), ['Live', '3 s ago', '59 s ago', '1 min ago', '2 min ago']);
});
