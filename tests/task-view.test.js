import test from 'node:test';
import assert from 'node:assert/strict';
import { REST_MS, LAYOUT, bandOverTime, taskLayout } from '../extension/stage/task-view.js';
import { COUNT_MS, DWELL_MS, slotsOverTime } from '../extension/core/task-slots.js';
import { workedAt } from '../extension/stage/chat-pane.js';
import { agentAt, agentsOf, commandTitle, modelName, tabsOf, tabUsers } from '../extension/core/task-agents.js';
import { blocksHtml, chatBlocks } from '../extension/core/chat-blocks.js';

const cross = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test('every part has a place of its own inside the picture, however many tabs and agents', () => {
  const columns = new Set();
  for (const slots of [0, 1, 2, 3]) for (const agents of [1, 2, 4, 5, 9, 30]) for (const tabs of [0, 1, 4, 6, 7, 18, 19, 40, 48, 49, 100, 300]) {
    const at = taskLayout({ slots, tabs, agents: Array.from({ length: agents }, (_, i) => i < 3) }), name = `${slots} slots, ${tabs} tabs, ${agents} agents`;
    assert.deepEqual([at.slots.length, at.cells.length], [slots, tabs], name);
    assert.ok(at.agents.length >= Math.min(agents, 3), name + ': the agents at work are listed');
    const boxes = [at.chat, at.agentsHead, ...at.agents, at.tabsHead, ...at.slots, ...at.cells].filter(Boolean);
    for (const b of boxes) assert.ok(b.w > 0 && b.h > 0 && b.x >= 0 && b.y >= 0 && b.x + b.w <= LAYOUT.W + .01 && b.y + b.h <= LAYOUT.H, name + ' ' + JSON.stringify(b));
    boxes.forEach((a, i) => boxes.slice(i + 1).forEach(b => assert.ok(!cross({ ...a, w: a.w - .01 }, b), name + ' overlaps ' + JSON.stringify([a, b]))));
    for (const b of at.slots) assert.ok(b.w >= 640, 'a large tab stays readable');
    columns.add(JSON.stringify([at.chat, at.agentsHead, at.slots[0]?.x]));
  }
  assert.equal(columns.size, 2, 'the columns never move');
});

const agents = [{ id: 1, start: 0, end: null }, { id: 2, start: 11000, end: 40000 }, { id: 3, start: 12000, end: 30000 }];
const tabs = [{ tabId: 1, start: 0 }, { tabId: 2, start: 1000 }, { tabId: 3, start: 12000, agents: [{ id: 2, from: 12000, to: 40000 }] }, { tabId: 4, start: 13000, agents: [{ id: 3, from: 13000, to: 30000 }] }, { tabId: 5, start: 20000, agents: [{ id: 1, from: 20000 }] }, { tabId: 6, start: 21000, agents: [{ id: 1, from: 21000 }] }];
const act = [{ ts: 500, tabId: 1 }, { ts: 1500, tabId: 2 }, { ts: 2500, tabId: 1 }, { ts: 3500, tabId: 2 }, { ts: 20500, tabId: 5 }, { ts: 21500, tabId: 6 }];
const slots = (end = 60000, known = Infinity) => slotsOverTime({ start: 0, end, agents: agents.filter(a => a.start <= known).map(a => ({ ...a, end: a.end <= known ? a.end : null })), tabs: tabs.filter(t => t.start <= known), act: act.filter(a => a.ts <= known) });
const shown = (list, T) => list.findLast(x => x.t <= T)?.slots.map(s => [s.agent, s.tabId]);

test('each agent at work has its own large tab, the main agent first', () => {
  const list = slots();
  assert.deepEqual(shown(list, 25000).slice(1), [[2, 3], [3, 4]]);
  assert.equal(shown(list, 25000)[0][0], 1);
  assert.deepEqual(shown(list, 59000), [[1, 6], [1, 5]], 'then the main agent, with its tab before this one');
});

test('a tab takes no large place before it has a page', () => {
  const list = slotsOverTime({ start: 0, end: 60000, agents: agents.slice(0, 1), tabs: [{ tabId: 1, start: 0 }, { tabId: 2, start: 5000 }, { tabId: 3, start: 25000 }], act: [{ ts: 1000, tabId: 1 }, { ts: 6000, tabId: 2 }, { ts: 22000, tabId: 3 }, { ts: 23000, tabId: 2 }] });
  assert.deepEqual([24000, 40000].map(T => shown(list, T)), [[[1, 2], [1, 1]], [[1, 3], [1, 2]]]);
});

test('large tabs change seldom enough to be read', () => {
  const list = slots();
  for (let i = 1; i < list.length; i++) {
    if (list[i].slots.length !== list[i - 1].slots.length) assert.ok(i === 1 || list[i].t - list.slice(0, i).findLast((x, k) => !k || x.slots.length !== list[k - 1].slots.length).t >= COUNT_MS);
    else for (const [k, s] of list[i].slots.entries()) if (s.tabId !== list[i - 1].slots[k].tabId && s.agent === list[i - 1].slots[k].agent) assert.ok(s.since - list[i - 1].slots[k].since >= DWELL_MS || !s.earlier !== !list[i - 1].slots[k].earlier);
    assert.equal(new Set(list[i].slots.map(s => s.tabId)).size, list[i].slots.length, 'no tab twice');
  }
});

test('the large tabs depend only on what had happened by then', () => {
  for (const T of [600, 2000, 9000, 12500, 15000, 20600, 22000, 27000, 31000, 45000]) assert.deepEqual(shown(slots(), T), shown(slots(T, T), T), String(T));
});

test('a low slot follows the action no further than it must, and stays still while it is inside', () => {
  const band = bandOverTime([{ ts: 1, y: 100 }, { ts: 2, y: 500 }, { ts: 3, y: 450 }, { ts: 4, y: 790 }], 400, 800);
  assert.deepEqual(band, [{ t: -Infinity, y: 0 }, { t: 2, y: 190 }, { t: 4, y: 400 }, { t: 4 + REST_MS, y: 0 }]);
});

test('a tab that comes forward shows its top, or the place of an action just made', () => {
  const clicks = [{ ts: 1000, y: 780 }], at = (list, T) => list.findLast(b => b.t <= T).y;
  assert.equal(at(bandOverTime(clicks, 400, 800, { starts: [2000] }), 2000), 400, 'the click is a second old');
  assert.equal(at(bandOverTime(clicks, 400, 800, { starts: [60000] }), 60000), 0, 'the click is long over');
  const typing = bandOverTime(clicks, 400, 800, { acts: [3000, 6000, 9000] });
  assert.equal(at(typing, 12000), 400, 'typing keeps the place');
  assert.equal(at(typing, 9000 + REST_MS), 0);
  for (const T of [1000, 4999, 5000, 9000]) assert.equal(at(bandOverTime(clicks.filter(c => c.ts <= T), 400, 800, { acts: [3000, 6000].filter(t => t <= T) }), T), at(bandOverTime(clicks, 400, 800, { acts: [3000, 6000] }), T), 'nothing from the future at ' + T);
});

test('the time worked is never ahead of the clock', () => {
  const chat = [{ role: 'person', ts: 0 }, { role: 'agent', ts: 5000 }, { role: 'agent', ts: 80000 }, { role: 'person', ts: 90000 }, { role: 'agent', ts: 95000 }];
  assert.equal(workedAt(chat, 1, 7000), 'Working for 7s');
  assert.equal(workedAt(chat, 1, 80000), 'Worked for 1m 20s');
  assert.equal(workedAt(chat, 1, 200000), 'Worked for 1m 20s');
});

const actor = id => ({ actor: { id, parentId: 1, kind: 'aside', call: '0'.repeat(24) } });
const chat = [{ role: 'person', ts: 0, text: 'Go' }, { role: 'person', ts: 1000, text: 'Read it', ...actor(2) }, { role: 'agent', ts: 2000, text: 'Reading', ...actor(2) },
  { role: 'agent', ts: 3000, text: 'Looking', ...actor(3) }, { role: 'agent', ts: 20000, text: 'Found it', intent: 'result', ...actor(2) }, { role: 'agent', ts: 60000, text: 'Done', intent: 'result', ...actor(3) }];
const model = { start: 0, end: 90000, session: {}, agents: [{ id: 2, parentId: 1, title: 'Reader', model: 'Model A', state: 'failed', startedAt: 1000, endedAt: 21000, inputs: [{ at: 1000, text: 'Read the page' }] }], tabs: [] };

test('an agent is known from the recorder, or from what it said', () => {
  const agents = agentsOf(model, chat);
  assert.deepEqual(agents.map(a => [a.id, a.title, a.state, a.start, a.end]), [[1, 'Main agent', 'active', 0, null], [2, 'Reader', 'failed', 1000, 21000], [3, 'Subagent 2', 'complete', 3000, 60000]]);
  assert.equal(agentAt(agents[1], 999), null);
  assert.deepEqual(agentAt(agents[1], 6000), { state: 'active', workedMs: 5000 }, 'its failure is not known yet');
  assert.deepEqual(agentAt(agents[1], 50000), { state: 'failed', workedMs: 20000 });
});

test('a tab without a known agent is not given to one', () => {
  assert.deepEqual(tabsOf({ tabs: [{ tabId: 1 }] }, 1), { known: false, tabs: [] });
  assert.deepEqual(tabsOf({ tabs: [{ tabId: 1, agents: [{ id: 2 }] }, { tabId: 2, agents: [{ id: 1 }] }] }, 2).tabs.map(t => t.tabId), [1]);
});

test('a message keeps its headings, lists, tables and code, and every word goes through the blur', () => {
  const text = '# Plan\n\nFirst line\nsecond line\n\n- one\n  - two\n1. three\n\n```js\na < b\n```\n| A | B |\n|---|---|\n| 1 | 2 |\n> said';
  assert.deepEqual(chatBlocks(text).map(b => b.kind), ['h', 'p', 'list', 'code', 'table', 'quote']);
  const seen = [], html = blocksHtml(text, t => { seen.push(t); return '*'; });
  assert.deepEqual(seen, ['Plan', 'First line\nsecond line', 'one', 'two', 'three', 'a < b', 'A', 'B', '1', '2', 'said']);
  assert.ok(!/Plan|line|three|a <|said/.test(html));
});

test('a model has the name people use, and a subagent starts with what it was told', () => {
  for (const [id, name] of [['claude-opus-5-6', 'Claude Opus 5.6'], ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5'], ['gpt-6.2-sol', 'GPT-6.2 Sol'], ['gpt-5', 'GPT-5'], ['Claude Opus 5.6', 'Claude Opus 5.6'], ['', ''], [undefined, ''], ['qwen/qwen3', 'qwen/qwen3'], ['/home/ada/models/small.gguf', '[local file]'], ['C:\\Users\\Ada Lovelace\\small.gguf', '[local file]']]) assert.equal(modelName(id), name);
  const reader = agentsOf(model, chat).find(a => a.id === 2);
  assert.deepEqual([reader.rows[0].role, reader.rows[0].text, reader.rows[0].ts], ['person', 'Read the page', 1000]);
});

test('a step without a title is named by its command, without paths, addresses and options', () => {
  for (const [command, title] of [['git status --short', 'Ran git status'], ['cd /work/shop && npm test -- --watch', 'Ran npm test'], ['KEY=1 /usr/local/bin/node visit.mjs ws://127.0.0.1:1/x', 'Ran node visit.mjs'], ['ls -la /home', 'Ran ls'], ['curl https://a.test/', 'Ran curl'], ['"$X" go', 'Ran a command'], ['', 'Ran a command']]) assert.equal(commandTitle(command), title);
});

test('places are no higher than the recording\'s pages', () => {
  const wide = taskLayout({ slots: 2, tabs: 4, ratio: 633 / 1280 }), usual = taskLayout({ slots: 2, tabs: 4, ratio: 800 / 1280 });
  assert.deepEqual([usual.slots.map(b => b.h), usual.small.pic], [[466, 466], 109]);
  assert.deepEqual([wide.slots.map(b => b.h), wide.small.pic], [[414, 414], 87]);
  assert.equal(wide.cells.at(-1).y + wide.cells.at(-1).h, LAYOUT.top + LAYOUT.height, 'the small tabs still end at the foot');
});

test('a tool call is one step, a subagent starts where it was started, and a tab belongs to the agent that opened it', () => {
  const call = n => String(n).padStart(24, '0'), sub = { actor: { id: 2, parentId: 1, kind: 'claude', call: call(9) } };
  const said = (ts, intent, text, trace, who) => ({ ts, role: 'agent', intent, text, ...who, ...(trace && { trace }) });
  const traceRows = [{ ts: 0, role: 'person', intent: 'instruction', text: 'Go' },
    said(1000, 'action', 'Read about it', { tool: 'Bash', call: call(1), usage: { model: 'claude-opus-5-6' } }), said(1000, 'command', 'visit https://a.test/One', { call: call(1) }), said(5000, 'output', 'Opened One', { call: call(1), succeeded: true }),
    said(6000, 'action', 'Started Subagent 1', { tool: 'Agent', call: call(9) }),
    said(6100, 'action', 'Look further', { tool: 'Bash', call: call(2) }), said(6100, 'command', 'visit https://a.test/Both https://a.test/Main', { call: call(2) }),
    said(7000, '', 'I look.', null, sub), said(7100, 'action', 'Look', { tool: 'Bash', call: call(3) }, sub), said(7100, 'command', "visit 'https://a.test/Both' https://a.test/S%C3%A9", { call: call(3) }, sub),
    said(9000, 'action', 'Error', { call: call(3), outcome: 'error' }, sub), said(9500, 'output', 'Opened', { call: call(2), succeeded: true })];
  const chat = traceRows.map(({ trace, ...m }) => m), tab = (tabId, ...navs) => ({ tabId, start: navs[0][0] + 50, navs: navs.map(([ts, url]) => ({ ts, url })) });
  const task = { start: 0, end: 10000, session: {}, chat, traceRows, tabs: [tab(1, [2000, 'https://a.test/One']), tab(2, [7500, 'https://a.test/Both']), tab(3, [8000, 'https://a.test/S\u00e9'], [8500, 'https://a.test/other'], [9200, 'https://a.test/Main#part']), tab(4, [9900, 'https://a.test/One'])] };
  const [main, helper] = agentsOf(task);
  assert.deepEqual(main.rows.map(m => [m.text, m.command?.text, m.endedAt, m.ok]), [['Go', undefined, undefined, undefined], ['Read about it', 'visit https://a.test/One', 5000, true], ['Look further', 'visit https://a.test/Both https://a.test/Main', 9500, true]]);
  assert.deepEqual([main.model, helper.start], ['Claude Opus 5.6', 6000]);
  assert.deepEqual(helper.rows.map(m => [m.text, m.endedAt, m.ok]), [['I look.', undefined, undefined], ['Look', 9000, false]]);
  assert.deepEqual([...tabUsers(task)], [[1, [{ id: 1, from: 2000 }]], [3, [{ id: 2, from: 8000 }, { id: 1, from: 9200 }]]], 'an address that two agents name, or named earlier, decides nothing');
});

test('one agent alone has a tab only while it is that agent\u2019s', () => {
  const shared = { tabId: 9, start: 0, agents: [{ id: 3, from: 0, to: 20000 }, { id: 2, from: 20000, to: 28000 }, { id: 3, from: 28000, to: 60000 }] };
  const of = (id, tabs) => slotsOverTime({ start: 0, end: 60000, lead: id, alone: true, agents: [{ id, start: 0, end: null }], tabs, act: [5000, 15000, 25000, 35000].map(ts => ({ ts, tabId: 9 })) });
  const large = (list, T) => shown(list, T) || [];
  assert.deepEqual([10000, 19999, 20000, 27999, 28000, 50000].map(T => large(of(2, [shared]), T)), [[], [], [[2, 9]], [[2, 9]], [], []]);
  assert.deepEqual([10000, 20000, 27999, 28000].map(T => large(of(3, [shared]), T)), [[[3, 9]], [], [], [[3, 9]]]);
  const own = { tabId: 8, start: 18000, agents: [{ id: 2, from: 18000, to: 60000 }] };
  assert.deepEqual([19000, 25000, 28000].map(T => large(of(2, [shared, own]), T)), [[[2, 8]], [[2, 9]], [[2, 8]]], 'at once, however short it stood there');
  const gap = { tabId: 9, start: 5000, agents: [{ id: 2, from: 5000, to: 9000 }, { id: 3, from: 13000, to: 60000 }] };
  assert.deepEqual([8999, 9001, 11000, 14000].map(T => large(of(2, [gap]), T)), [[[2, 9]], [], [], []], 'nor while it is not known whose it is');
  assert.deepEqual([9001, 14000].map(T => large(of(3, [gap]), T)), [[], [[3, 9]]]);
  assert.deepEqual([9001, 40000].map(T => large(of(2, [{ ...gap, agents: gap.agents.slice(0, 1) }]), T)), [[[2, 9]], [[2, 9]]], 'the last tab of an agent stays, because nobody else has it');
});
