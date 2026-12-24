import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codingEvents } from '../agent/coding-events.mjs';
import { pageUses } from '../agent/coding-pages.mjs';
import { usersOfTabs } from '../extension/core/task-agents.js';
import { slotsOverTime, withUsers } from '../extension/core/task-slots.js';

const T = 1780000000000, iso = ms => new Date(T + ms).toISOString();
const claude = {
  call: (ms, id, name, input) => ({ type: 'assistant', timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }),
  back: (ms, id) => ({ type: 'user', timestamp: iso(ms), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }),
};
const uses = (kind, ...logs) => pageUses(kind, logs.map((rows, i) => ({ id: i + 1, rows, events: codingEvents(kind, rows) }))).map(u => ({ ...u, from: u.from - T, to: u.to && u.to - T }));
const users = (list, tabs) => [...usersOfTabs(list.map(u => ({ ...u, pages: new Set(u.pages) })), tabs)].map(([tab, who]) => [tab, who.map(u => [u.id, u.from])]);
const tab = (tabId, start, ...navs) => ({ tabId, start, navs: navs.map(([ts, url]) => ({ ts, url })) });
const { call, back } = claude;

// A real run on Windows: each agent wrote a script and ran it, and both ran at the same time.
const main = [call(0, 'w', 'Write', { file_path: 'C:\\s\\shop.mjs', content: "await page.goto('https://shop.test/products', x)" }), back(10, 'w'),
  call(6000, 'r', 'Bash', { command: 'cd "C:/s" && node shop.mjs 2>&1 | tail -40' }), back(28000, 'r')];
const helper = [call(500, 'w2', 'Write', { file_path: 'C:\\s\\wiki.mjs', content: "await page.goto('https://wiki.test/wiki/Dress')" }), back(510, 'w2'),
  call(1000, 'r2', 'Bash', { command: 'cd "C:/s" && node wiki.mjs' }), back(8000, 'r2')];

test('a tab belongs to the agent whose script names its page, while both run', () => {
  const list = uses('claude', main, helper);
  assert.deepEqual(list, [{ id: 1, from: 6000, to: 28000, pages: ['shop.test/products'] }, { id: 2, from: 1000, to: 8000, pages: ['wiki.test/wiki/Dress'] }]);
  const tabs = [tab(1, 0, [7000, 'https://shop.test/products']), tab(2, 3000, [3100, 'https://wiki.test/wiki/Dress#top']),
    { ...tab(3, 20000, [20100, 'https://shop.test/product/3']), openedFrom: 1 }, tab(4, 21000, [21100, 'https://other.test/'])];
  assert.deepEqual(users(list, tabs), [[1, [[1, 0]]], [2, [[2, 3000]]], [3, [[1, 20000]]]], 'a tab that a link opened goes with the tab of the link; what nobody names is nobody’s');
});

test('two agents that name a page at that moment, and a script named by both, decide nothing', () => {
  const shared = [call(1000, 'r2', 'Bash', { command: 'node shop.mjs' }), back(9000, 'r2')];
  assert.deepEqual(users(uses('claude', main, shared), [tab(1, 5000, [7000, 'https://shop.test/products'])]), []);
  assert.deepEqual(users(uses('claude', main, shared), [tab(1, 3000, [3500, 'https://shop.test/products'])]), [[1, [[2, 3000]]]], 'before the other one ran it');
});

test('a script made in a shell, changed later, and a command in the background', () => {
  const rows = [call(0, 'a', 'Bash', { command: "cat > go.mjs <<'EOF'\npage.goto(\"https://a.test/One\")\nEOF" }), back(10, 'a'), call(100, 'b', 'Edit', { file_path: '/x/go.mjs', old_string: 'x', new_string: "goto('https://a.test/Two')" }), back(110, 'b'),
    call(200, 'c', 'Bash', { command: 'node go.mjs', run_in_background: true }), back(210, 'c')];
  const last = uses('claude', rows).at(-1);
  assert.deepEqual([last.pages, last.to], [['a.test/One', 'a.test/Two'], null]);
});

test('a command that writes a large text costs no time', () => {
  for (const text of ['89504e47'.repeat(12500), 'a.'.repeat(50000), '<p>x</p> > '.repeat(20000), '-'.repeat(100000)]) {
    const rows = [call(0, 'a', 'Bash', { command: `printf '${text}' > https.png; node go.mjs https://a.test/One` }), back(10, 'a')], t = performance.now();
    assert.deepEqual(uses('claude', rows).map(u => u.pages), [['a.test/One']]);
    const ms = performance.now() - t;
    assert.ok(ms < 1500, text.slice(0, 8) + ' ' + ms);
  }
});

test('Codex: a script from a patch', () => {
  const item = (ms, payload) => ({ type: 'response_item', timestamp: iso(ms), payload });
  const rows = [item(0, { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p', status: 'completed', input: "*** Begin Patch\n*** Add File: s/wiki.mjs\n+goto('https://wiki.test/wiki/Dress')\n*** End Patch" }),
    item(100, { type: 'function_call', name: 'exec_command', call_id: 'r', arguments: JSON.stringify({ cmd: 'node s/wiki.mjs' }) }), item(900, { type: 'function_call_output', call_id: 'r', output: 'ok' })];
  assert.deepEqual(uses('codex', rows), [{ id: 1, from: 100, to: 900, pages: ['wiki.test/wiki/Dress'] }]);
});

test('a tab nobody is known to use is the main agent’s only when no other agent was at work as it began', () => {
  const agents = [{ id: 1, start: 0, end: null }, { id: 2, start: 1000, end: 50000 }], used = { tabId: 2, start: 2000, agents: [{ id: 2, from: 2000 }] };
  const at = (start, list = agents) => slotsOverTime({ tabs: [{ tabId: 1, start }, used], act: [], agents: list, start: 0, end: 60000 }).findLast(s => s.t <= 40000).slots.map(s => [s.agent, s.tabId]);
  assert.deepEqual(at(3000), [[2, 2], [null, 1]], 'after those of the known agents');
  assert.deepEqual(at(500), [[1, 1], [2, 2]]);
  assert.deepEqual(withUsers([{ tabId: 1, start: 51000 }, { tabId: 3, start: 3000 }, used], agents, 1).map(t => t.agents?.[0].id), [1, undefined, 2]);
});
