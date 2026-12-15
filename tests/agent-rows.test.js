import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentRows } from '../extension/ui/agent-rows.js';
import { sessionHealth } from '../extension/core/health.js';

const NOW = new Date(2026, 11, 11, 3, 20, 0).getTime();
const live = (o) => ({ open: true, attached: true, lastHeartbeatAt: NOW - 1000, blank: 'ok', ...o });
const OK = sessionHealth({ sessionId: 's2', recording: true, tabs: [live({ tabId: 1 }), live({ tabId: 2 })] }, NOW);
const DEGRADED = sessionHealth({ sessionId: 's1', recording: true, tabs: [live({ tabId: 3 }), live({ tabId: 4, lastHeartbeatAt: NOW - 60000 })] }, NOW);
const FAILING = sessionHealth({ sessionId: 's3', recording: true, tabs: [live({ tabId: 5, attached: false, detachedAt: NOW - 30000 })] }, NOW);

test('agent rows: one row per live recording, oldest first, with tab count, elapsed time and start time', () => {
  const rows = agentRows({ recordings: [
    { sessionId: 's2', agent: 'aside', via: 'page', startedAt: NOW - 61000, tabs: 2, health: OK },
    { sessionId: 's1', agent: 'aside', via: 'page', startedAt: NOW - 125000, tabs: 1, health: DEGRADED },
  ] }, NOW);
  assert.deepEqual(rows.map((r) => r.sessionId), ['s1', 's2']);
  assert.deepEqual(rows.map((r) => r.name), ['aside', 'aside']);
  assert.equal(rows[0].meta, '1 tab \u00b7 2:05 \u00b7 started 03:17:55');
  assert.equal(rows[1].meta, '2 tabs \u00b7 1:01 \u00b7 started 03:18:59');
  assert.notEqual(rows[0].meta, rows[1].meta, 'two recordings by one agent can be told apart');
});

test('agent rows: health in words; the health block only when something is wrong', () => {
  const rows = agentRows({ recordings: [
    { sessionId: 'a', agent: 'aside', startedAt: NOW - 3000, tabs: 2, health: OK },
    { sessionId: 'b', agent: 'codex', startedAt: NOW - 2000, tabs: 2, health: DEGRADED },
    { sessionId: 'c', agent: 'claude', startedAt: NOW - 1000, tabs: 1, health: FAILING },
  ] }, NOW);
  assert.deepEqual(rows.map((r) => [r.state, r.stateText]), [['ok', 'Recording'], ['degraded', 'Needs attention'], ['failing', 'Not recording']]);
  assert.equal(rows[0].health, null);
  assert.equal(rows[1].health, DEGRADED);
  assert.equal(rows[2].health, FAILING);
});

test('agent rows: a missing, failed or malformed reply gives no rows and never throws', () => {
  for (const reply of [null, undefined, 'x', {}, { error: 'unknown cmd' }, { recordings: 'no' }, { error: 'x', recordings: [{ sessionId: 's', startedAt: NOW }] }]) {
    assert.deepEqual(agentRows(reply, NOW), []);
  }
  const rows = agentRows({ recordings: [null, { sessionId: '', startedAt: NOW }, { sessionId: 'x' }, { sessionId: 'ok', startedAt: NOW - 500 }] }, NOW);
  assert.deepEqual(rows.map((r) => r.sessionId), ['ok']);
});

test('agent rows: an unnamed agent, a long name, missing health and a stopped health all stay calm', () => {
  const rows = agentRows({ recordings: [
    { sessionId: 'a', agent: null, startedAt: NOW - 4000, tabs: -3, health: null },
    { sessionId: 'b', agent: '  ' + 'x'.repeat(90) + '  ', startedAt: NOW - 3000, tabs: 1.5, health: { error: 'No response' } },
    { sessionId: 'c', agent: 'a\n b', startedAt: NOW - 2000, tabs: 0, health: sessionHealth({ sessionId: 'c', recording: false }, NOW) },
  ] }, NOW);
  assert.equal(rows[0].name, 'Agent');
  assert.equal(rows[1].name.length, 40);
  assert.equal(rows[2].name, 'a b');
  for (const r of rows) { assert.equal(r.state, 'ok'); assert.equal(r.health, null); assert.match(r.meta, /^0 tabs /); }
});

test('agent rows: nothing but the listed fields reaches a row (no key, no address)', () => {
  const [row] = agentRows({ recordings: [{ sessionId: 's9', agent: 'aside', startedAt: NOW - 1000, tabs: 1, health: OK,
    callerKey: 'KEY-SECRET', sessionKey: 'KEY-SECRET', startedBy: { callerKey: 'KEY-SECRET' }, url: 'https://bank.example.com/' }] }, NOW);
  assert.deepEqual(Object.keys(row).sort(), ['health', 'keyed', 'meta', 'name', 'sessionId', 'shared', 'state', 'stateText', 'warn']);
  assert.equal(JSON.stringify(row).includes('KEY-SECRET'), false);
  assert.equal(JSON.stringify(row).includes('bank.example'), false);
});

test('agent rows: a recording that holds tabs from before its start says so; one that does not stays quiet', () => {
  const rows = agentRows({ recordings: [
    { sessionId: 'a', agent: 'aside', startedAt: NOW - 4000, tabs: 0, preexisting: 0, health: OK },
    { sessionId: 'b', agent: 'aside', startedAt: NOW - 3000, tabs: 3, preexisting: 1, health: OK },
    { sessionId: 'c', agent: 'aside', startedAt: NOW - 2000, tabs: 9, preexisting: 8, health: OK },
    { sessionId: 'd', agent: 'aside', startedAt: NOW - 1000, tabs: 2, preexisting: 'https://x.example/', health: OK },
    { sessionId: 'e', agent: 'aside', startedAt: NOW - 500, tabs: 2, health: OK },
  ] }, NOW);
  assert.deepEqual(rows.map((r) => r.warn), ['', 'Includes 1 tab that was open before this recording started', 'Includes 8 tabs that were open before this recording started', '', '']);
  assert.match(rows[0].meta, /^0 tabs /, 'a recording with no tab yet shows its count');
  assert.match(rows[2].meta, /^9 tabs /);
});

test('agent rows: a keyed recording offers the person\'s Share toggle; an unkeyed one does not', () => {
  const rows = agentRows({ recordings: [
    { sessionId: 'k', agent: 'aside', startedAt: NOW - 3000, tabs: 1, keyed: true, shared: false },
    { sessionId: 's', agent: 'aside', startedAt: NOW - 2000, tabs: 1, keyed: true, shared: true },
    { sessionId: 'u', agent: 'aside', startedAt: NOW - 1000, tabs: 1, shared: true },
  ] }, NOW);
  assert.deepEqual(rows.map((r) => [r.keyed, r.shared]), [[true, false], [true, true], [false, false]]);
});
