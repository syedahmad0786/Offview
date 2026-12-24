// The main task and every helper as a part of its own: what the bridge reads for each from Aside's files, how it is
// stored and protected, and what a reader gets. Example content only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAsideRecorder } from '../agent/aside-record.mjs';
import { callToken } from '../agent/task-text.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { agentsOf, keepNumbers, protectedAgents, rowParts, storedAgents, tabAgents, usersOf } from '../extension/core/agent-parts.js';
import { buildSession } from '../extension/core/session.js';
import { chatOf, maskChat } from '../extension/core/conversation.js';
import { asideFiles } from './aside-files.mjs';
import { removeDir } from './agent-fakes.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));
function files(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-parts-')), aside = asideFiles(dir);
  t.after(() => { aside.close(); removeDir(dir); });
  const rec = createAsideRecorder({ dbPath: path.join(dir, 'bayside.sqlite') }), from = Date.now() - 60000;
  return { ...aside, from, run: o => rec.run({ from, to: Date.now() + 1000, session: 'taskMAIN01', detail: true, trace: true, linkCalls: true, parts: true, ...o }) };
}
const steps = (id, ...calls) => calls.map(([name, args = {}], i) => ({ id: `${id}-${i}`, name, arguments: args }));

test('bridge: each agent has its title, model, state, turns, times and what it was told', async t => {
  const f = files(t);
  f.session('taskMAIN01', { title: 'Compare two kettles', model: { provider: 'anthropic', modelId: 'claude-opus-5-6', thinkingLevel: 'high' } });
  f.session('helperONE1', { parent: 'taskMAIN01', call: 'c1', title: 'Price check' });
  f.session('helperTWO2', { parent: 'taskMAIN01', call: 'c2', title: '' });
  f.person('taskMAIN01', 'Record this: compare them');
  f.turn('taskMAIN01');
  f.spawn('taskMAIN01', 'c1');
  await wait(3);
  f.spawn('taskMAIN01', 'c2');
  const one = 'taskMAIN01/helperONE1';
  const told = f.person(one, 'Find the price of the blue kettle');
  const begun = f.turn(one);
  f.agent(one, 'It costs 40.');
  const ended = f.turn(one, false);
  f.write('helperTWO2', 'turnStart', {});
  const r = await f.run({ report: true });
  const [main, first, second] = r.agents;
  assert.deepEqual([main.id, main.parentId, main.title, main.model, main.effort, main.state, main.endedAt, main.inputs], [1, null, 'Compare two kettles', 'claude-opus-5-6', 'high', 'active', undefined, undefined]);
  assert.deepEqual(first, { id: 2, parentId: 1, kind: 'aside', call: callToken('c1'), title: 'Price check', state: 'complete', turns: [{ from: begun, to: ended }],
    inputs: [{ at: told, text: 'Find the price of the blue kettle' }], startedAt: first.startedAt, endedAt: ended, missing: ['model', 'effort', 'color'] });
  assert.ok(first.startedAt <= told);
  assert.deepEqual([second.id, second.state, second.missing], [3, 'active', ['title', 'model', 'effort', 'inputs', 'color']], 'a helper that has said nothing is there, and what is not stored is named');
  assert.doesNotMatch(JSON.stringify(r.agents), /helperONE1|taskMAIN01|"c1"/);
  assert.ok(!r.messages.some(m => m.actor && m.role === 'person'), 'what a helper was told is not a request of the person');
  assert.equal((await f.run({ report: true, parts: false })).agents, undefined);
});

test('bridge: a state it does not know is left out; a failed or stopped turn is said', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  const state = async body => { f.write('taskMAIN01', 'turnStart', {}); f.write('taskMAIN01', 'turnEnd', body); return (await f.run({ report: true })).agents[0]; };
  assert.equal((await state({ status: 'failed' })).state, 'failed');
  assert.equal((await state({ status: 'cancelled' })).state, 'stopped');
  const odd = await state({ status: 'parked' });
  assert.equal(odd.state, undefined);
  assert.ok(odd.missing.includes('state'));
});

test('bridge: a step has its end, its outcome, its counts and the pictures shown; a reply has its start', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  f.turn('taskMAIN01');
  f.write('taskMAIN01', 'message', { message: { role: 'assistant', durationMs: 2000, stopReason: 'stop', content: [{ type: 'text', text: 'Reading' }] } }, f.from + 5000);
  const made = steps('s', ['read_file', { path: 'notes/a.txt' }], ['edit_file'], ['bash', { title: 'Run it', command: 'ls' }], ['read_file', { path: 'b' }], ['web_search', { query: 'kettles' }], ['mystery']);
  f.agent('taskMAIN01', '', made);
  await wait(20);
  f.result('taskMAIN01', 's-0', 'read_file');
  f.result('taskMAIN01', 's-1', 'edit_file', { details: { diff: '--- a\n+++ b\n@@ -1 +1,2 @@\n-old\n+new\n+more\n same' } });
  f.result('taskMAIN01', 's-2', 'bash', { error: true });
  f.result('taskMAIN01', 's-3', 'read_file', { details: { skillName: 'Shop helper' } });
  const last = f.result('taskMAIN01', 's-4', 'web_search', { content: [{ type: 'image', data: 'PRIVATE', mimeType: 'image/png' }, { type: 'file', name: 'C:\\Users\\someone\\list.pdf' }] });
  const r = await f.run({ report: true });
  const by = n => r.messages.find(m => m.trace?.call === callToken('s-' + n) && m.trace.tool);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(n => [by(n).ok, by(n).did]), [
    [true, { read: 1 }], [true, { edited: 1, added: 2, removed: 1 }], [false, undefined], [true, { skills: 1 }], [true, { searches: 1 }], [undefined, undefined]]);
  assert.equal(by(4).endedAt, last);
  assert.deepEqual([by(0).approx, by(5).endedAt], [undefined, undefined]);
  assert.deepEqual(by(4).files, [{ kind: 'image' }, { kind: 'file', name: 'list.pdf' }]);
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE|someone/);
  assert.deepEqual([r.messages[0].at - r.messages[0].startedAt, r.messages[0].text], [2000, 'Reading']);
  const rows = asideRows(r.messages, false, 'aside');
  assert.deepEqual(rows.find(m => m.did?.edited).did, { edited: 1, added: 2, removed: 1 });
});

test('bridge: a helper keeps its number from the checkpoints to Stop, also when helpers launch helpers', async t => {
  const f = files(t);
  for (const [id, parent, call] of [['taskMAIN01'], ['helperZZZ1', 'taskMAIN01', 'c1'], ['helperINN2', 'helperZZZ1', 'c2'], ['helperAAA3', 'taskMAIN01', 'c3']]) f.session(id, { parent, call, title: id.slice(6) });
  f.turn('taskMAIN01');
  f.spawn('taskMAIN01', 'c1'); await wait(3);
  f.spawn('helperZZZ1', 'c2'); await wait(3);
  f.spawn('taskMAIN01', 'c3');
  for (const id of ['helperZZZ1', 'helperINN2', 'helperAAA3']) f.agent(id, 'I am ' + id.slice(6));
  const named = r => [r.agents.slice(1).map(a => [a.id, a.parentId, a.title]), r.messages.filter(m => m.actor && !m.trace).map(m => [m.task, m.actor.id, m.actor.parentId, m.text])];
  const live = named(await f.run({ since: f.from, live: true })), stop = named(await f.run({ report: true }));
  assert.deepEqual(stop, live);
  assert.deepEqual(stop[0], [[2, 1, 'ZZZ1'], [3, 2, 'INN2'], [4, 1, 'AAA3']]);
});

test('a helper listed late by Aside does not take the number another one already has', async t => {
  const f = files(t);
  f.session('taskMAIN01');
  f.turn('taskMAIN01');
  f.spawn('taskMAIN01', 'c1'); await wait(3);
  f.spawn('taskMAIN01', 'c2');
  f.session('helperBBB2', { parent: 'taskMAIN01', call: 'c2', title: 'Second' });
  f.agent('helperBBB2', 'I am second');
  const first = keepNumbers(await f.run({ since: f.from, live: true }), undefined);
  const known = storedAgents(first.agents);
  f.session('helperAAA1', { parent: 'taskMAIN01', call: 'c1', title: 'First' });
  f.session('helperCCC3', { parent: 'helperAAA1', call: 'c3', title: 'Inner' });
  f.spawn('helperAAA1', 'c3');
  for (const id of ['helperAAA1', 'helperCCC3']) f.agent(id, 'I am ' + id);
  const raw = await f.run({ report: true });
  assert.equal(raw.agents.find(a => a.title === 'Second').id, 3, 'the read numbers them by launch time');
  const later = keepNumbers(raw, known);
  assert.deepEqual(later.agents.map(a => [a.id, a.parentId, a.title]), [[1, null, 'Task taskMAIN01'], [2, 1, 'Second'], [3, 1, 'First'], [4, 3, 'Inner']]);
  const said = r => r.messages.filter(m => m.actor && !m.trace).map(m => [m.text, m.task, m.actor.id, m.actor.parentId]);
  assert.deepEqual(said(first), [['I am second', 2, 2, 1]]);
  assert.deepEqual(said(later).sort(), [['I am helperAAA1', 3, 3, 1], ['I am helperCCC3', 4, 4, 3], ['I am second', 2, 2, 1]]);
  assert.deepEqual(keepNumbers(raw, storedAgents(later.agents)), later, 'and so does every later read');
});

test('bridge: a helper Stop had no room to read still has its own number and part; the reply fits the native port', async t => {
  const f = files(t);
  for (const [id, parent, call] of [['taskMAIN01'], ['helperAAA1', 'taskMAIN01', 'c1'], ['helperBBB2', 'helperAAA1', 'c2'], ['helperCCC3', 'taskMAIN01', 'c3']]) f.session(id, { parent, call, title: id.slice(6) });
  f.turn('taskMAIN01');
  f.spawn('taskMAIN01', 'c1'); await wait(3);
  f.spawn('helperAAA1', 'c2'); await wait(3);
  f.spawn('taskMAIN01', 'c3');
  f.agent('helperBBB2', 'Inner');
  for (let i = 0; i < 12; i++) f.agent('helperCCC3', '漢'.repeat(90000));
  const r = await f.run({ report: true });
  assert.equal(r.truncated, true);
  assert.deepEqual(r.agents.map(a => [a.id, a.parentId, a.title]), [[1, null, 'IN01'], [2, 1, 'AAA1'], [3, 2, 'BBB2'], [4, 1, 'CCC3']]);
  assert.deepEqual([...new Set(r.messages.filter(m => m.actor && !m.trace).map(m => m.task))], [4], 'the sibling’s rows keep its number though the inner helper was not read');

  for (let n = 4; n < 50; n++) {
    const id = 'helperMORE' + n;
    f.session(id, { parent: 'taskMAIN01', call: 'm' + n, title: '漢'.repeat(200) });
    f.spawn('taskMAIN01', 'm' + n);
    for (let i = 0; i < 3; i++) f.person(id, '"漢"'.repeat(4000));
    for (let i = 0; i < 45; i++) { f.turn(id); f.turn(id, false); }
  }
  const full = await f.run({ report: true });
  assert.equal(full.agents.length, 50);
  assert.ok(Buffer.byteLength(JSON.stringify(full)) < 1024 * 1024, 'bytes: ' + Buffer.byteLength(JSON.stringify(full)));
  assert.ok(full.agents.at(-1).inputsCut && full.agents.at(-1).turns.length);
});

test('a model is saved by its id, and never as a file in a folder of the person', () => {
  const kept = model => storedAgents([{ id: 1, title: 'Main', model }])[0].model;
  for (const id of ['claude-opus-5-6', 'gpt-6.2-sol', 'anthropic/claude-opus-5-6']) assert.equal(kept(id), id);
  for (const file of ['/home/ada/models/small.gguf', '/Users/ada/small.gguf', 'C:\\Users\\ada\\small.gguf', '~/models/small.gguf', 'file:///home/ada/small.gguf', 'home/ada/small.gguf']) assert.equal(kept(file), undefined, file);
});

test('stored agents are checked and protected like the chat; a hidden conversation hides them', () => {
  const clean = s => s.replace(/anna@shop\.test/g, '[email]');
  const list = [{ id: 1, parentId: null, title: 'Write to anna@shop.test', model: 'claude-opus-5-6', state: 'complete', startedAt: 5, turns: [{ from: 5, to: 9 }, { from: 'x' }], missing: ['color', 'secret'] },
    { id: 2, parentId: 1, call: 'a'.repeat(24), title: 'Helper', model: 'not a model', state: 'odd', startedAt: 6, inputs: [{ at: 6, text: 'Ask anna@shop.test' }, { text: 'no time' }] },
    { id: 3, parentId: 9, title: 'nobody launched it' }, { id: 2, parentId: 1 }, null];
  const agents = storedAgents(list, clean);
  assert.deepEqual(agents.map(a => [a.id, a.parentId, a.model, a.state, a.missing]), [[1, null, 'claude-opus-5-6', 'complete', ['color']], [2, 1, undefined, undefined, []]]);
  assert.deepEqual(agents[0].turns, [{ from: 5, to: 9 }]);
  assert.deepEqual([agents[1].inputs[0].text, agents[1].inputs[0].maskedText], ['Ask anna@shop.test', 'Ask [email]']);
  assert.deepEqual(storedAgents(list, clean, true)[1].inputs, [{ at: 6, text: 'Ask [email]' }]);
  assert.doesNotMatch(JSON.stringify([agentsOf({ agents }), protectedAgents(agents)]), /anna/);
  assert.equal(agentsOf({ agents }, { original: true })[0].title, 'Write to anna@shop.test');
  const hidden = agentsOf({ agents, chatHidden: true }, { original: true });
  assert.deepEqual([hidden[0].title, hidden[1].inputs[0].text, hidden[1].startedAt], ['[hidden]', '[hidden]', 6]);
  assert.deepEqual(agentsOf({}), []);
  const code = 'ovj-' + 'a'.repeat(32), offer = 'ovj-1b4e28ba2fa141d2883f0016d3cca427', ticket = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
  const [helper] = storedAgents([{ id: 1 }, { id: 2, parentId: 1, inputs: [{ at: 6, text: `Use your offer ${offer} within 30 minutes. Open agent.html?cmd=helper-page&offer=${offer}. Ticket ${ticket}.` }] }]).slice(1);
  assert.ok(!helper.inputs[0].text.includes(offer) && helper.inputs[0].text.includes(ticket), 'the code of an offer is never stored, another number stays');
  assert.doesNotMatch(JSON.stringify(storedAgents([{ id: 1, title: 'Use ' + code }, { id: 2, parentId: 1, inputs: [{ at: 6, text: `Your offer is ${code}, at ws://127.0.0.1:9222/${'b'.repeat(64)}` }] }])), /ovj-a|b{64}/, 'a handoff code or a private browser address is never stored');
  const [typed] = storedAgents([{ id: 1, title: 'Sign in with hunter22' }], t => t.replace('Sign', 'S'), false, t => t.replace('hunter22', '[password]'));
  assert.deepEqual([typed.title, typed.maskedTitle], ['Sign in with [password]', 'S in with [password]'], 'a typed password is in neither copy');
  assert.deepEqual(storedAgents(protectedAgents([null, { id: 1, inputs: [null], title: 4 }])).map(a => a.id), [1], 'a file can hold anything');
  assert.deepEqual(rowParts({ startedAt: -1, ok: 'yes', did: { read: 0, edited: 2, other: 5 }, files: [{ kind: 'script' }, { kind: 'image', name: 'anna@shop.test' }] }, clean), { did: { edited: 2 }, files: [{ kind: 'image', name: '[email]' }] });
});

test('the replay model has the agents, each tab’s users and each row’s parts', () => {
  const spans = [{ by: '', from: 10 }, { by: 'b'.repeat(24), from: 20, to: 30 }, { by: 'c'.repeat(24), from: 25 }];
  const agents = storedAgents([{ id: 1, title: 'Main' }, { id: 2, parentId: 1, call: 'b'.repeat(24) }]);
  const users = tabAgents(spans, agents, 31);
  assert.deepEqual(users, [{ id: 1, from: 10, to: 31 }, { id: 2, from: 20, to: 31 }, { by: 'c'.repeat(24), from: 25, to: 31 }]);
  assert.deepEqual(tabAgents(users, [...agents, { id: 3, call: 'c'.repeat(24) }]).at(-1), { id: 3, from: 25, to: 31 }, 'a helper numbered later');
  assert.deepEqual(usersOf({ agents: users }).map(u => u.id), [1, 2]);
  const row = { kind: 'chat', ts: 15, role: 'agent', intent: 'action', text: 'Used read_file', src: 'aside', task: 1, endedAt: 18, ok: true, did: { read: 1 }, files: [{ kind: 'image', name: 'a.png' }] };
  const chat = chatOf([row]);
  assert.deepEqual([chat[0].endedAt, chat[0].ok, chat[0].did, chat[0].files], [18, true, { read: 1 }, [{ kind: 'image', name: 'a.png' }]]);
  assert.deepEqual(maskChat(chat, { chatHidden: true })[0].files, [{ kind: 'image' }]);
  const session = { id: 's', startedAt: 10, endedAt: 40, agents };
  const m = buildSession({ session, steps: [row], tabs: [{ tabId: 1, url: 'https://a.test/', agents: users }],
    chunks: [{ tabId: 1, pageId: 'p', seq: 0, t0: 10, t1: 40, events: [{ type: 4, timestamp: 10, data: { width: 9, height: 9, href: 'https://a.test/' } }, { type: 2, timestamp: 11, data: { node: { type: 0, childNodes: [], id: 1 }, initialOffset: { left: 0, top: 0 } } }] }] });
  assert.deepEqual([m.agents.map(a => a.title), m.tabs[0].agents.map(a => a.id)], [['Main', undefined], [1, 2]]);
});
