import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAsideRecorder, MAX_BODY, MAX_SCAN } from '../agent/aside-record.mjs';
import { MAX_BYTES, MAX_EVENTS, MAX_TASKS } from '../agent/aside-chat.mjs';
import { callToken } from '../agent/task-text.mjs';
import { CHAT_PER_RECORDING } from '../extension/core/conversation.js';
import { removeDir } from './agent-fakes.mjs';

const root = 'sessionROOT', left = 'sessionLEFT', right = 'sessionRIGHT', nested = 'sessionNESTED';
const from = 1000, to = 61000, extensionId = 'a'.repeat(32), key = 'recording-key';
const opts = { from, to, session: root, detail: true, trace: true, linkCalls: true };
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const spawn = id => call(id, 'subagent', { action: 'spawn', prompt: 'OMIT-args', taskId: 'OMIT-task' });
const answer = content => ({ role: 'assistant', content });
const input = content => ({ role: 'user', content });
const result = (toolCallId, toolName, content) => ({ role: 'toolResult', toolCallId, toolName, content, isError: false });
const link = (id, parent, toolCallId) => [id, parent, { type: 'subagent', toolCallId, taskId: 'OMIT-id' }];
const actor = (id, parentId, raw) => ({ id, parentId, kind: 'aside', call: callToken(raw) });

function fixture(t, events, links) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-helpers-'));
  t.after(() => removeDir(dir));
  const dbPath = path.join(dir, 'bayside.sqlite'), state = path.join(dir, 'state.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE bayside_events (session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq)); BEGIN');
  const insert = db.prepare('INSERT INTO bayside_events VALUES (?, ?, ?, ?, ?)');
  for (const [session, rows] of Object.entries(events)) {
    rows.forEach(([at, message], i) => insert.run(session, i + 1, at,
      typeof message === 'string' ? message : message.role === 'user' ? 'input' : 'message', JSON.stringify({ message })));
  }
  db.exec('COMMIT');
  db.close();
  if (links) {
    const meta = new DatabaseSync(state);
    meta.exec('CREATE TABLE sessions (id TEXT, parent_id TEXT, trigger TEXT)');
    const add = meta.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
    for (const [id, parent, trigger] of links) add.run(id, parent, typeof trigger === 'string' ? trigger : JSON.stringify(trigger));
    meta.close();
  }
  const opens = [], files = [], reads = [], logs = [];
  class Spy extends DatabaseSync {
    constructor(file, options) { super(file, options); opens.push([path.basename(file), options.readOnly]); files.push(this); }
    prepare(sql) {
      const stmt = super.prepare(sql);
      if (!/^SELECT body FROM/.test(sql)) return stmt;
      return { get(session, seq) { reads.push([session, seq]); return stmt.get(session, seq); } };
    }
  }
  const rec = createAsideRecorder({ dbPath, sqlite: { DatabaseSync: Spy }, log: s => logs.push(s) });
  const run = async options => {
    const reply = await rec.run({ ...opts, ...options });
    assert.ok(files.every(f => !f.isOpen), 'every file a read opened is closed again');
    return reply;
  };
  return { run, opens, reads, logs, state };
}

test('state uses bare child IDs while a linked turn writes exact nested event streams', async t => {
  const a = `${root}/${left}`, b = `${root}/${right}`;
  const intro = [[1, input('Record this')], [2, 'turnStart'], ...Array.from({ length: 10 }, (_, i) => [3 + i, answer('Checking')]),
    [20, answer([spawn('one'), spawn('two')])], ...Array.from({ length: 7 }, (_, i) => [21 + i, answer('Waiting')]),
    [29, input('OMIT-earlier')], ...Array.from({ length: 6 }, (_, i) => [30 + i, answer('OMIT-earlier')])];
  const f = fixture(t, {
    [root]: [...intro, [from + 200, answer('Done')]],
    [a]: [[25, answer('OMIT-old')], [from + 1, input('OMIT-prompt')], [from + 2, answer([call('left', 'repl', { title: 'First board' })])]],
    [b]: [[from + 3, answer([call('right', 'repl', { title: 'Second board' })])], [to + 1, answer('OMIT-late')]],
    [left]: [[from + 2, answer('OMIT-bare')]],
    [`other01/${right}`]: [[from + 4, answer('OMIT-sibling')]],
  }, [link(left, root, 'one'), link(right, root, 'two')]);
  const result = await f.run();
  assert.deepEqual(result.messages.filter(m => m.actor).map(m => [m.at, m.text, m.actor.parentId, m.trace.tool]),
    [[from + 2, 'First board', 1, 'repl'], [from + 3, 'Second board', 1, 'repl']]);
  assert.doesNotMatch(JSON.stringify(result), /OMIT-|sessionLEFT|sessionRIGHT|sessionROOT/);
  assert.ok(f.reads.every(([id]) => [root, a, b].includes(id)));
  assert.equal((await f.run({ session: a })).code, 'bad_request');
  assert.equal((await f.run({ session: b, tailTo: to + 10 })).code, 'bad_request');
  const before = f.reads.length;
  assert.equal((await f.run({ session: left, activeParents: [root] })).child, true);
  assert.equal((await f.run({ session: left, activeParents: ['other01'] })).child, false);
  assert.equal(f.reads.length, before);
});

test('linked Stop follows exact Aside spawns across siblings and generations, never their prompts or read results', async t => {
  const a = 'OMIT-a|fc_a', b = 'OMIT-b', read = 'OMIT-read';
  const f = fixture(t, {
    [root]: [
      [from, input('Review the report')],
      [1010, result('OMIT-link', 'repl', `chrome-extension://${extensionId}/agent.html?cmd=open&key=${key}`)],
      [1020, answer([spawn(a)])], [1030, answer([spawn(b)])], [to, answer('Finished')],
    ],
    [left]: [
      [from - 1, answer('OMIT-before')], [1021, input('OMIT-raw prompt')], [1022, answer('Checking')],
      [1030, answer([call(read, 'read_file', { path: '/home/OMIT-user/docs/report.txt' })])],
      [1031, result(read, 'read_file', 'OMIT-file')], [1040, answer([spawn(b)])],
      [1050, answer([call('OMIT-cli', 'bash', { title: 'Read notes', command: 'cat notes.md' })])],
      [1051, result('OMIT-cli', 'bash', 'OMIT-shell file')],
      [1052, answer([call('OMIT-type', 'type', { text: 'OMIT-typed' })])],
      [1053, result('OMIT-unknown', 'bash', 'OMIT-unmatched')], [to + 1, answer('OMIT-after')],
    ],
    [right]: [[1035, answer('Proofread')], [to, answer('Ready')]],
    [nested]: [[1041, input('OMIT-child input')], [1042, answer('Verified')]],
    sessionOTHER: [[1034, answer('OMIT-unrelated')]],
  }, [link(right, root, b), link(nested, left, b), link(left, root, a), link('sessionOTHER', root, 'OMIT-a')]);
  const reply = await f.run();
  assert.equal(reply.ok, true);
  assert.deepEqual(f.opens, [['bayside.sqlite', true], ['state.db', true]]);
  assert.deepEqual(reply.messages.map(m => [m.at, m.task, m.text]), [
    [from, 1, 'Review the report'], [1020, 1, 'Used subagent'], [1022, 2, 'Checking'],
    [1030, 1, 'Used subagent'], [1030, 2, 'Used read_file'], [1035, 3, 'Proofread'],
    [1040, 2, 'Used subagent'], [1042, 4, 'Verified'], [1050, 2, 'Read notes'],
    [1050, 2, 'cat notes.md'], [1052, 2, 'Used type'], [to, 1, 'Finished'], [to, 3, 'Ready'],
  ]);
  const actors = [null, undefined, actor(2, 1, a), actor(3, 1, b), actor(4, 2, b)];
  for (const m of reply.messages) {
    assert.deepEqual(m.actor, actors[m.task]);
    if (m.task !== 1) assert.equal(m.role, 'agent');
  }
  assert.deepEqual(reply.messages[4].trace, { tool: 'read_file', call: callToken(read), sources: [{ kind: 'file', value: 'docs/report.txt' }] });
  assert.doesNotMatch(JSON.stringify([reply, f.logs]), /OMIT|session[A-Z]|toolCallId|arguments|recording-key/);
  assert.ok(!f.reads.some(([s, n]) => s === 'sessionOTHER' || s === left && [1, 2, 11].includes(n)));
  assert.deepEqual(await f.run({ session: undefined, key, extensionId }), reply);
});

test('ambiguous calls, ambiguous children, wrong parent, malformed links and taskId guesses are not evidence', async t => {
  const calls = [spawn('duplicate'), spawn('duplicate'), spawn('two'), spawn('other-parent'), spawn('guess'),
    call('not-spawn', 'subagent', { action: 'message' }), call('not-tool', 'repl', { action: 'spawn' }),
    spawn('one-id'), spawn('another-id'), spawn('wrong-trigger'), spawn('cycle'), spawn('valid')];
  const links = [
    link('child01', root, 'duplicate'), link('child02', root, 'two'), link('child03', root, 'two'),
    link('child04', 'other01', 'other-parent'), ['child05', root, { type: 'subagent', taskId: 'guess' }],
    link('child06', root, 'not-spawn'), link('child07', root, 'not-tool'), ['child08', root, '{'],
    link('child09', root, 'one-id'), link('child09', root, 'another-id'),
    ['child10', root, { type: 'manual', toolCallId: 'wrong-trigger' }], link(root, root, 'cycle'),
    link('child11', root, 'valid'),
  ];
  const events = Object.fromEntries(links.map(([id]) => [id, [[to, answer('OMIT')]]]));
  events[root] = [[from, answer(calls)]];
  events.child11 = [[to, answer('Matched')]];
  const f = fixture(t, events, links);
  const reply = await f.run();
  assert.deepEqual(reply.messages.filter(m => m.actor), [{ role: 'agent', text: 'Matched', at: to, task: 2, actor: actor(2, 1, 'valid') }]);
  assert.deepEqual(f.reads, [[root, 1], ['child11', 1]]);
});

test('parallel Aside spawns use the message clock and exclude earlier helper history', async t => {
  const f = fixture(t, {
    [root]: [[1100, answer([spawn('one'), spawn('two')])], [4000, answer('Done')]],
    [left]: [[1030, answer('OMIT')], [2400, answer('One')]],
    [right]: [[1101, answer('Two')]],
  }, [link(left, root, 'one'), link(right, root, 'two')]);
  const reply = await f.run();
  assert.deepEqual(reply.messages.map(m => [m.task, m.at]), [[1, 1100], [1, 1100], [3, 1101], [2, 2400], [1, 4000]]);
});

test('only complete linked detail traces expand; the panel omits known helpers, not other tasks', async t => {
  const f = fixture(t, {
    [root]: [[from, 'turnStart'], [1010, answer([spawn('start')])], [to + 1, answer('Tail')], [to + 2, 'turnEnd']],
    [left]: [[1020, input('OMIT')], [1030, answer('Helper')], [to + 1, answer('OMIT')]],
    [right]: [[1040, answer('Other')]],
  }, [link(left, root, 'start')]);
  for (const options of [{ detail: false }, { trace: false }, { linkCalls: false }, { since: from }]) {
    assert.deepEqual((await f.run(options)).messages.map(m => m.text), ['Used subagent']);
  }
  assert.deepEqual((await f.run({ tailTo: to + 10 })).messages.map(m => m.text), ['Tail']);
  assert.ok(f.opens.every(([name]) => name === 'bayside.sqlite'));
  assert.deepEqual((await f.run({ session: null })).messages.map(m => m.text), ['Used subagent', 'Other']);
  assert.deepEqual((await f.run()).messages.map(m => m.text), ['Used subagent', 'Helper']);
});

test('only the linked turn can supply an opening spawn; helper history and embedded files stay out', async t => {
  const f = fixture(t, {
    [root]: [[900, input('Record this')], [901, 'turnStart'], [902, answer([spawn('start')])]],
    [left]: [[903, input('OMIT')], [904, 'turnStart'], [905, answer('OMIT')],
      [from, answer('Already running')], [to, answer([call('OMIT', 'bash', { command: 'cat <<END\nOMIT\nEND' })])]],
  }, [link(left, root, 'start')]);
  const reply = await f.run();
  assert.deepEqual(reply.messages.map(m => [m.task, m.at, m.text]), [
    [1, from, 'Record this'], [1, from, 'Used subagent'], [2, from, 'Already running'], [2, to, 'Used bash'],
  ]);
  assert.doesNotMatch(JSON.stringify(reply), /OMIT/);
});

test('a missing, unreadable or incompatible sibling database leaves the parent intact', async t => {
  const f = fixture(t, { [root]: [[from, answer([spawn('start')])], [to, answer('Done')]] });
  const parent = await f.run({ linkCalls: false });
  assert.deepEqual(await f.run(), parent);
  assert.equal(fs.existsSync(f.state), false);
  const db = new DatabaseSync(f.state);
  db.exec('CREATE TABLE sessions (id TEXT)');
  db.close();
  assert.deepEqual(await f.run(), parent);
  fs.writeFileSync(f.state, 'not a database'.repeat(50));
  assert.deepEqual(await f.run(), parent);
});

test('task IDs are local, contiguous and capped across the tree', async t => {
  const events = { [root]: [] }, links = [];
  for (let i = 0; i < MAX_TASKS; i++) {
    events[root].push([from + i, answer([spawn('call' + i)])]);
    events['helper' + i] = [[to, answer('Here')]];
    links.push(link('helper' + i, root, 'call' + i));
  }
  const reply = await fixture(t, events, links).run();
  assert.equal(reply.truncated, true);
  assert.deepEqual(reply.messages.filter(m => m.actor).map(m => m.actor.id), Array.from({ length: MAX_TASKS - 1 }, (_, i) => i + 2));
});

test('the parent, helper and nested helper share the message budget; dropped spawns cannot leave orphans', async t => {
  const events = {
    [root]: [[from, answer([spawn('outer')])], [to, answer('Final')]],
    [left]: [[1010, answer([spawn('inner')])], ...Array.from({ length: CHAT_PER_RECORDING }, (_, i) => [1020 + i, answer('m' + i)])],
    [nested]: [[to, answer('OMIT')]],
  };
  const f = fixture(t, events, [link(left, root, 'outer'), link(nested, left, 'inner')]);
  const reply = await f.run();
  assert.equal(reply.truncated, true);
  assert.equal(reply.messages.length, CHAT_PER_RECORDING);
  assert.equal(reply.messages.at(-1).text, 'Final');
  assert.equal(reply.messages[1].text, 'm2');
  assert.ok(!f.reads.some(([s]) => s === nested));
});

test('the event scan limit does not restart at each helper', async t => {
  const f = fixture(t, {
    [root]: [[from, answer([spawn('outer')])], ...Array(20).fill([1010, answer('')])],
    [left]: [[from, answer('Too old')], ...Array(MAX_EVENTS - 10).fill([1020, input('')]), [to, answer('Newest')]],
  }, [link(left, root, 'outer')]);
  const reply = await f.run();
  assert.equal(reply.truncated, true);
  assert.deepEqual(reply.messages.map(m => m.text), ['Used subagent', 'Newest']);
});

test('helper actors count against serialized bytes, and oversized rows and shared scan limits still apply', async t => {
  const chunk = 'x'.repeat(MAX_BODY - 256);
  const scanned = { ...answer(chunk.slice(0, 4096)), padding: chunk.slice(4096) };
  const f = fixture(t, {
    [root]: [[from, answer([spawn('a')])], ...Array.from({ length: 16 }, (_, i) => [1010 + i, scanned])],
    [left]: [[from, answer('OMIT')], ...Array.from({ length: 20 }, (_, i) => [1040 + i, scanned]), [to, answer('y'.repeat(MAX_BODY))]],
  }, [link(left, root, 'a')]);
  const reply = await f.run();
  assert.equal(reply.truncated, true);
  assert.ok(reply.messages.some(m => m.actor));
  assert.doesNotMatch(JSON.stringify(reply), /OMIT|yyy/);
  assert.ok((f.reads.length - 1) * chunk.length <= MAX_SCAN);

  const full = await fixture(t, {
    [root]: [[from, answer([spawn('a')])], ...Array.from({ length: 16 }, (_, i) => [1010 + i, answer(chunk)])],
    [left]: [[1040, answer('OMIT')]],
  }, [link(left, root, 'a')]).run();
  assert.equal(full.truncated, true);
  assert.ok(full.messages.some(m => m.text.length === 100000 && m.text.endsWith('… [cut]')));
  assert.ok(Buffer.byteLength(JSON.stringify(full.messages)) <= MAX_BYTES);
  assert.doesNotMatch(JSON.stringify(full), /OMIT/);

  const large = await fixture(t, {
    [root]: [[from, answer([spawn('a')])], [to, answer('Result')]],
    [left]: Array.from({ length: 180 }, (_, i) => [1020 + i, answer('🙂'.repeat(2000))]),
  }, [link(left, root, 'a')]).run();
  assert.equal(large.truncated, true);
  assert.equal(large.messages.at(-1).text, 'Result');
  assert.ok(Buffer.byteLength(JSON.stringify(large.messages)) <= MAX_BYTES);
});

test('an optional clipped introduction does not suppress simultaneous in-range helpers or extend Stop', async t => {
  const end = from + 451994, launch = from + 53673;
  for (const n of [20, 22]) {
    const events = {
      [root]: [[1, input('Record this comparison')], [2, 'turnStart'],
        ...Array.from({ length: n }, (_, i) => [3 + i, answer(i < 20 ? 'Intro' : 'OMIT-clipped')]),
        [launch, answer([spawn('first'), spawn('second')])],
        ...Array.from({ length: 36 }, (_, i) => [launch + 10 + i, answer([{ type: 'text', text: 'Step' }, call('p' + i, 'repl', {})])]),
        [end, answer('Answer')], ...Array.from({ length: 11 }, (_, i) => [end + 1 + i, answer('Closing ' + i)]), [end + 50, 'turnEnd']],
    };
    const models = ['claude-code/claude-sonnet-5-5', 'openai-codex/gpt-6.2-sol'];
    for (const [i, id] of [left, right].entries()) {
      events[`${root}/${id}`] = [[launch, input('OMIT-prompt')],
        ...Array.from({ length: i ? 40 : 26 }, (_, j) => [launch + j, { ...answer('Checked'), model: models[i] }]),
        [from + (i ? 382596 : 260899), 'turnEnd'], [end + 1, answer('OMIT-late')]];
    }
    const f = fixture(t, events, [link(left, root, 'first'), link(right, root, 'second')]);
    const options = { to: end, usage: true };
    const r = await f.run(options);
    assert.equal(r.messages.filter(m => !m.actor).length, 96);
    for (const [i, name] of ['first', 'second'].entries()) {
      const rows = r.messages.filter(m => m.task === i + 2);
      assert.equal(rows.length, i ? 40 : 26);
      assert.deepEqual(rows[0].actor, actor(i + 2, 1, name));
      assert.equal(rows[0].trace.usage.model, models[i]);
      assert.equal(rows[0].at, launch);
    }
    assert.equal(!!r.truncated, n > 20);
    assert.equal(!!r.introTruncated, n > 20);
    assert.ok(!r.windowTruncated);
    const tail = await f.run({ ...options, tailTo: end + 131228 });
    assert.equal(tail.done, true);
    assert.equal(tail.messages.length, 11);
    assert.ok(tail.messages.every(m => !m.actor));
    assert.doesNotMatch(JSON.stringify([r, tail]), /OMIT|sessionROOT|sessionLEFT|sessionRIGHT/);
  }
});

test('clipped opening spawns and truncated in-range data cannot authorize helper reads', async t => {
  const intro = [[1, input('Record this')], [2, 'turnStart'], [3, answer([spawn('before')])],
    ...Array.from({ length: 21 }, (_, i) => [4 + i, answer('Intro')])];
  for (const oversized of [false, true]) {
    const f = fixture(t, {
      [root]: [...intro, [from + 1, answer([spawn('during')])], [to, answer(oversized ? 'x'.repeat(MAX_BODY) : 'Done')]],
      [left]: [[to, answer('OMIT')]], [right]: [[to, answer('In range')]],
    }, [link(left, root, 'before'), link(right, root, 'during')]);
    const r = await f.run();
    assert.ok(r.truncated && r.introTruncated);
    assert.equal(r.windowTruncated, oversized);
    assert.ok(!f.reads.some(([id]) => id === left));
    assert.equal(f.reads.some(([id]) => id === right), !oversized);
  }
});
