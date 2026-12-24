import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { endedEarly, recordTerminal } from '../agent/terminal.mjs';
import { socketThere, terminalAgent } from '../agent/terminal-sources.mjs';
import { callToken } from '../agent/task-text.mjs';
import { outputOf, termRow, terminalsOf } from '../extension/core/terminal.js';
import { claudeStandIn, codexStandIn, grokStandIn, session } from './terminal-fixture.mjs';

const KEY = 'sk-madeup-A1b2C3d4E5f6G7h8I9j0K1l2';
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await delay(25); } throw new Error('Timed out: ' + what); };

function begin(env, more = {}) {
  const rows = [], states = [];
  const rec = recordTerminal({ env, from: Date.now(), append: async (list, state) => { for (const r of list) { const kept = termRow(r); assert.ok(kept, 'a row the recording takes: ' + JSON.stringify(r)); rows.push(kept); } states.push(state); }, ...more });
  const list = async () => Promise.all(terminalsOf(rows).list.map(async t => ({ cmd: t.cmd, actor: t.actor, code: t.code, ended: t.end != null, begun: !!t.begun, cwd: t.cwd, call: t.call, out: await outputOf(t), text: (await outputOf(t)).map(o => o.text).join('') })));
  return { rec, rows, states, list };
}
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the agent and its session are taken from what the start command was given', () => {
  assert.deepEqual(terminalAgent(null, { CLAUDE_CODE_SESSION_ID: session }), { kind: 'claude', log: callToken(session) });
  assert.deepEqual(terminalAgent(null, { GROK_SESSION_ID: session }), { kind: 'grok', log: callToken(session) });
  assert.deepEqual(terminalAgent({ kind: 'codex', log: 'x' }, {}), { kind: 'codex', log: 'x' });
  assert.equal(terminalAgent(null, {}), null);
});

for (const [name, make] of [['Claude Code', claudeStandIn], ['Grok Build', grokStandIn]]) {
  test(`${name}: every command with its words, output, time, result and helper`, async t => {
    const dir = scratch(t), agent = make(dir), before = agent.run('sleep 100; echo end');
    before.write('from before\n');
    const old = agent.run('echo old');
    old.write('OLD\n');
    old.end();
    await delay(30);
    const { rec, list, rows } = begin(agent.env);
    const one = agent.run(`curl -H "Authorization: Bearer ${KEY}"`);
    one.write('first ' + KEY.slice(0, 11));
    await delay(120);
    one.write(KEY.slice(11) + '\n\x1b[32mgreen\x1b[0m\n');
    const back = agent.run('serve', { background: true });
    back.write('listening\n');
    await delay(150);
    before.write('still here\n');
    await delay(500);
    one.end(3);
    agent.helper?.('helper-1');
    await delay(500);
    const two = agent.run('ls', { helper: 'helper-1', launch: 'toolu_launch' });
    two.write('a b\n');
    await delay(600);
    two.end();
    back.write('bye\n');
    back.end(1);
    await until(async () => (await list()).filter(c => c.ended).length === 3, 'three ends');
    const report = await rec.stop();
    assert.equal(report.state, 'recorded');
    const got = Object.fromEntries((await list()).map(c => [c.cmd.split(' ')[0].replace(';', ''), c]));
    assert.deepEqual(Object.keys(got).sort(), ['curl', 'ls', 'serve', 'sleep']);
    assert.equal(got.curl.text, 'first [secret]\n\x1b[32mgreen\x1b[0m\n');
    assert.deepEqual([got.curl.code, got.curl.actor, got.curl.cwd, got.curl.call], [3, 1, 'orbit', callToken(one.call)]);
    assert.deepEqual([got.serve.text, got.serve.code], ['listening\nbye\n', 1]);
    assert.deepEqual([got.ls.text, got.ls.code, got.ls.actor], ['a b\n', 0, 2]);
    assert.equal(got.sleep.text, 'still here\n', 'only what was printed during the recording');
    assert.ok(got.sleep.begun && !got.sleep.ended);
    assert.ok(!JSON.stringify(rows).includes(KEY.slice(0, 11)) && !JSON.stringify(rows).includes('OLD'));
    assert.ok(got.curl.out.every(o => !o.late));
  });
}

test('Claude Code: a file that is gone at once is still read, and nothing is changed on the way', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list } = begin(agent.env);
  const seen = [];
  for (let i = 0; i < 20; i++) {
    const c = agent.run('echo ' + i);
    c.write(i + '\n');
    seen.push(fs.statSync(c.file).nlink, fs.readdirSync(agent.tasks).length);
    await delay(20);
    c.end();
    await delay(5);
  }
  await until(async () => (await list()).filter(c => c.ended).length === 20, 'twenty ends');
  await rec.stop();
  assert.deepEqual((await list()).map(c => [c.cmd, c.text]), Array.from({ length: 20 }, (_, i) => ['echo ' + i, i + '\n']));
  assert.ok(seen.every(n => n === 1), 'one name for the file, one file in the folder');
});

test('Claude Code: a command whose file was never seen comes from its log, with its times named as unknown', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list } = begin(agent.env);
  await delay(100);
  const c = agent.run('echo fast', { unseen: true });
  c.write('fast\n');
  c.end();
  await until(async () => (await list()).some(x => x.ended), 'its end');
  await rec.stop();
  const got = await list();
  assert.deepEqual(got.map(x => [x.cmd, x.text, x.code]), [['echo fast', 'fast\n', 0]]);
  assert.ok(got[0].out.every(o => o.late));
});

test('Claude Code: a command the main agent only asked for never takes the output of a helper, whose log can come late', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list, rows } = begin(agent.env);
  const first = agent.run('echo first');
  first.write('first\n');
  await delay(600);
  first.end();
  agent.launch('toolu_a');
  agent.launch('toolu_b');
  const main = agent.run('visit sights', { asked: true });
  await delay(400);
  const a = agent.run('visit trains', { helper: 'aaa', launch: 'toolu_a', late: true });
  await delay(150);
  a.told();
  const b = agent.run('visit dinner', { helper: 'bbb', launch: 'toolu_b', late: true });
  await delay(150);
  b.told();
  b.write('dinner page\n');
  await delay(700);
  a.write('trains page\n');
  b.end();
  await delay(300);
  a.end();
  await delay(300);
  main.begin();
  main.write('sights page\n');
  await delay(900);
  main.end();
  await until(async () => (await list()).filter(c => c.ended).length === 4, 'four ends');
  await rec.stop();
  assert.deepEqual((await list()).map(c => [c.cmd, c.text]).sort(), [['echo first', 'first\n'], ['visit dinner', 'dinner page\n'], ['visit sights', 'sights page\n'], ['visit trains', 'trains page\n']]);
  assert.equal(rows.filter(r => r.op === 'call' && r.cmd).length, 4, 'no command was given to an output and taken back');
});

test('Claude Code: a teammate’s command belongs to the call that launched it, though its own files do not name it', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list, rows } = begin(agent.env);
  await delay(100);
  agent.launch('toolu_mate');
  const c = agent.run('echo fares', { helper: 'afare-helper-6e70d7a910a9155c' });
  c.write('fares\n');
  await delay(300);
  agent.mate('toolu_mate', 'afare-helper-6e70d7a910a9155c');
  await delay(400);
  c.end();
  await until(async () => (await list()).some(x => x.ended), 'its end');
  await rec.stop();
  assert.deepEqual((await list()).map(x => [x.cmd, x.text]), [['echo fares', 'fares\n']]);
  assert.deepEqual(rows.findLast(r => r.actor)?.actor, { id: 2, parentId: 1, kind: 'claude', call: callToken('toolu_mate') });
});

test('Claude Code: teammates’ commands stand under the right one, also when the answers to their launches come long after', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, rows } = begin(agent.env);
  await delay(100);
  agent.launch('toolu_fares');
  agent.launch('toolu_hotels');
  // the one launched second has the first command
  const hotels = agent.run('echo hotels', { helper: 'ahotel-helper-1' });
  hotels.write('hotels\n');
  await until(() => rows.some(r => r.cmd === 'echo hotels'), 'the first command');
  const fares = agent.run('echo fares', { helper: 'afare-helper-1' });
  fares.write('fares\n');
  await until(() => rows.some(r => r.cmd === 'echo fares'), 'the second command');
  hotels.end();
  await until(() => rows.some(r => r.op === 'end'), 'an end');
  agent.mate('toolu_fares', 'afare-helper-1');
  agent.mate('toolu_hotels', 'ahotel-helper-1');
  await until(() => rows.filter(r => r.actor?.call).length === 2, 'both calls');
  fares.end();
  await rec.stop();
  const chat = [{ actor: { id: 2, call: callToken('toolu_fares') } }, { actor: { id: 3, call: callToken('toolu_hotels') } }];
  assert.deepEqual(terminalsOf(rows, { chat }).list.map(x => [x.cmd, x.actor]).sort(), [['echo fares', 2], ['echo hotels', 3]]);
});

test('Claude Code: the command of a helper of an earlier task belongs to the message that woke it', async t => {
  const agent = claudeStandIn(scratch(t)), id = 'afare-helper-6e70d7a910a9155c', ago = ms => Date.now() - ms;
  agent.mate('toolu_mate', id, ago(9000));
  agent.say('assistant', 'Done.', ago(8000));
  agent.say('user', 'Now the hotels.', ago(1000));
  const { rec, list, rows } = begin(agent.env);
  await delay(100);
  for (const n of [1, 2]) agent.say('assistant', [{ type: 'tool_use', id: 'toolu_send' + n, name: 'SendMessage', input: { to: 'fare-helper', message: 'Look at hotels.' } }]);
  await delay(100);
  const c = agent.run('echo hotels', { helper: id });
  c.write('hotels\n');
  await delay(700);
  c.end();
  await until(async () => (await list()).some(x => x.ended), 'its end');
  await rec.stop();
  assert.deepEqual(rows.findLast(r => r.actor)?.actor, { id: 2, parentId: 1, kind: 'claude', call: callToken('toolu_send1') });
});

test('Claude Code: two helpers whose output begins alike lose nothing, and a command keeps its name when a helper starts right after it', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list } = begin(agent.env);
  agent.launch('toolu_a');
  const long = agent.run('long job', { helper: 'aaa', launch: 'toolu_a' }), short = agent.run('short job', { helper: 'bbb', launch: 'toolu_b' });
  long.write('start\n');
  short.write('start\n');
  await delay(700);
  short.end();
  await delay(700);
  long.write('the end\n');
  await delay(300);
  long.end();
  await until(async () => (await list()).filter(c => c.ended).length === 2, 'both ends');
  const main = agent.run('serve pages');
  await delay(200);
  const next = agent.run('other job', { helper: 'aaa' });
  main.write('ready\n');
  await until(async () => (await list()).some(c => c.cmd === 'serve pages' && c.text === 'ready\n'), 'its name while it runs');
  next.end();
  await rec.stop();
  const got = Object.fromEntries((await list()).map(c => [c.cmd, c.text]));
  assert.deepEqual([got['long job'], got['short job'], got['serve pages']], ['start\nthe end\n', 'start\n', 'ready\n']);
});

test('Claude Code: with helpers about, a typed password is hidden at once, silent commands get their names, and so does one just before Stop', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list, rows } = begin(agent.env);
  agent.launch('toolu_a');
  const db = agent.run('mysql -u ada -pKestrel-9174 shop');
  await delay(120);
  db.write('using Kestrel-9174 for ada\n');
  await delay(300);
  db.end();
  await until(async () => (await list()).some(c => c.ended), 'its end');
  const one = agent.run('touch a'), two = agent.run('touch b', { helper: 'bbb', launch: 'toolu_a' });
  await delay(200);
  one.end();
  await delay(150);
  two.end();
  await until(async () => (await list()).filter(c => c.ended && c.cmd).length === 3, 'both silent commands named');
  const last = agent.run('offview stop');
  await delay(150);
  await rec.stop();
  const got = await list();
  assert.ok(last && !JSON.stringify([rows, got]).includes('Kestrel'));
  assert.deepEqual(got.map(c => [c.cmd, c.actor]), [['mysql -u ada -p[secret] shop', 1], ['touch a', 1], ['touch b', 2], ['offview stop', 1]]);
});

test('Claude Code: a password is in no saved row when the log names it after the output', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list, rows } = begin(agent.env), P = 'Kestrel-9174', Q = 'Osprey-3381';
  agent.launch('toolu_a');
  const open = agent.run(`db --password ${P} shop`, { helper: 'aaa', launch: 'toolu_a', late: true });
  open.write('using Kes');
  await delay(90);
  open.write('trel-9174 for ada\nand Kestrel-');
  await delay(150);
  open.told();
  await delay(700);
  open.write('9174 again\n');
  open.end();
  await until(async () => (await list()).some(c => c.ended), 'the first end');
  // gone before its words are known
  const brief = agent.run(`PGPASSWORD=${Q} psql`, { helper: 'aaa', launch: 'toolu_a', late: true });
  brief.write(`${Q} is wrong\n`);
  await delay(120);
  brief.told();
  brief.end();
  // more than one row at once
  const long = agent.run('mysql -uada -pHeron-20417 shop', { helper: 'aaa', launch: 'toolu_a', late: true });
  long.write('Heron-20417 ' + 'row of the table\n'.repeat(6000) + 'Heron-20417\n');
  await delay(60);
  long.told();
  await delay(1200);
  long.end();
  await until(async () => (await list()).filter(c => c.ended).length === 3, 'three ends');
  await rec.stop();
  const got = await list(), all = JSON.stringify([rows, got]);
  assert.ok(!/Kestrel|trel-9174|Osprey|Heron/.test(all));
  assert.deepEqual(got.map(c => c.cmd), ['db --password [secret] shop', 'PGPASSWORD=[secret] psql', 'mysql -uada -p[secret] shop']);
  assert.deepEqual(got.slice(0, 2).map(c => c.text), ['using [secret] for ada\nand [secret] again\n', '[secret] is wrong\n']);
  assert.ok(got[2].text === '[secret] ' + 'row of the table\n'.repeat(6000) + '[secret]\n');
});

test('Claude Code: two equal commands of two helpers keep their own output', async t => {
  const agent = claudeStandIn(scratch(t)), { rec, list } = begin(agent.env);
  const a = agent.run('date', { helper: 'aaa', launch: 'toolu_a' }), b = agent.run('date', { helper: 'bbb', launch: 'toolu_b' });
  a.write('one o clock\n');
  b.write('two o clock\n');
  await delay(500);
  b.end();
  a.end();
  await until(async () => (await list()).filter(c => c.cmd).length === 2, 'both named');
  await rec.stop();
  const got = await list();
  assert.equal(new Set(got.map(c => c.actor)).size, 2);
  assert.deepEqual(got.map(c => [c.call, c.text]).sort(), [[callToken(a.call), 'one o clock\n'], [callToken(b.call), 'two o clock\n']].sort());
});

test('Codex: a listener only; what the feed leaves out is filled in at the end and says so', { skip: process.platform === 'win32' }, async t => {
  const agent = await codexStandIn(scratch(t));
  t.after(() => agent.close());
  const save = agent.unsaved();
  const { rec, list, rows } = begin(agent.env);
  await delay(600);
  assert.equal(rec.report().state, 'starting');
  save();
  await until(() => agent.joined() && rec.report().state === 'recorded', 'joined');
  agent.ask();
  const one = agent.run('make');
  one.write('head ', { silent: true });
  one.write('of it ' + KEY.slice(0, 9), { silent: true });
  one.write(KEY.slice(9) + '\nsecond\n');
  await delay(100);
  one.write('third\n');
  await delay(50);
  one.end(2);
  const quick = agent.run('true && echo hi');
  quick.write('hi\n', { silent: true });
  quick.end(0);
  agent.helper('child-1');
  await until(() => agent.asked.some(m => m.method === 'thread/resume' && m.params.threadId === 'child-1'), 'the helper joined');
  await delay(50);
  const two = agent.run('ls', { thread: 'child-1' });
  two.write('x\n', { silent: true });
  two.end(0);
  await until(async () => (await list()).filter(c => c.ended).length === 3, 'three ends');
  assert.equal((await rec.stop()).state, 'recorded');
  const got = await list();
  assert.deepEqual(got.map(c => [c.cmd, c.code, c.actor, c.cwd, c.text]), [['make', 2, 1, 'orbit', 'head of it [secret]\nsecond\nthird\n'], ['true && echo hi', 0, 1, 'orbit', 'hi\n'], ['ls', 0, 2, 'orbit', 'x\n']]);
  assert.deepEqual(got[0].out.map(o => !!o.late), [true, false, false]);
  assert.ok(!JSON.stringify(rows).includes(KEY.slice(0, 9)));
  assert.deepEqual([...new Set(agent.asked.map(m => m.method))].sort(), ['initialize', 'initialized', 'thread/loaded/list', 'thread/read', 'thread/resume'], 'nothing else is ever sent');
  assert.ok(!agent.asked.some(m => m.id === 'approval-1'), 'a question for the person is not answered');
});

test('Codex: of a command that ran before Start, only what it prints from then on is kept', { skip: process.platform === 'win32' }, async t => {
  const agent = await codexStandIn(scratch(t));
  t.after(() => agent.close());
  const talks = agent.run('talks'), silent = agent.run('silent');
  for (const run of [talks, silent]) run.write('FROM BEFORE\nhalf a li');
  await delay(600);
  const { rec, rows, list } = begin(agent.env);
  await until(() => rows.filter(r => r.op === 'open').length === 2, 'both known');
  talks.write('ne\nfirst\nsecond\n');
  await delay(50);
  talks.write('third\n');
  // begun after Start, and told of only at its end
  await delay(500);
  const quick = agent.run('quick');
  quick.write('all of it\n', { silent: true });
  for (const run of [talks, silent, quick]) run.end();
  await until(async () => (await list()).filter(c => c.ended).length === 3, 'three ends');
  await rec.stop();
  assert.deepEqual((await list()).map(c => [c.cmd, c.begun, c.text]).sort(), [['quick', false, 'all of it\n'], ['silent', true, ''], ['talks', true, 'first\nsecond\nthird\n']]);
  assert.ok(!(await list()).some(c => /BEFORE|half/.test(c.text)));
});

test('Codex: a line printed again does not hide what came between, and what cannot be told apart leaves a gap', { skip: process.platform === 'win32' }, async t => {
  for (const [sofar, text, gap] of [[all => all, 'tick\nRESULT\ntick\n', false], [() => undefined, '', true], [() => 'something else', '', true]]) {
    const agent = await codexStandIn(scratch(t));
    t.after(() => agent.close());
    agent.tells.sofar = sofar;
    const run = agent.run('watch');
    run.write('tick\n');
    await delay(600);
    const { rec, rows, list } = begin(agent.env);
    await until(() => rows.some(r => r.op === 'open'), 'known');
    run.write('tick\n');
    await delay(50);
    run.write('RESULT\n', { silent: true });
    run.write('tick\n', { silent: true });
    run.end();
    await until(async () => (await list()).some(c => c.ended), 'its end');
    const report = await rec.stop();
    assert.deepEqual((await list()).map(c => c.text), [text]);
    assert.deepEqual([rows.some(r => r.op === 'gap' && r.reason === 'early'), report.reason], gap ? [true, 'early'] : [false, undefined]);
  }
});

test('Codex: a key that began before Start is not kept by its second half', { skip: process.platform === 'win32' }, async t => {
  for (const cut of [3, 12, 40]) {
    const agent = await codexStandIn(scratch(t)), key = '-----BEGIN ' + 'PRIVATE KEY-----\nTWFkZXVwIGtleQ==\nbW9yZSBtYWRlIHVw\n-----END PRIVATE KEY-----\n';
    t.after(() => agent.close());
    const run = agent.run('cat key');
    run.write(key.slice(0, cut));
    await delay(600);
    const { rec, rows, list } = begin(agent.env);
    await until(() => rows.some(r => r.op === 'open'), 'known');
    run.write(key.slice(cut));
    await delay(50);
    run.write('after\n');
    run.end();
    await until(async () => (await list()).some(c => c.ended), 'its end');
    await rec.stop();
    assert.deepEqual((await list()).map(c => c.text), ['after\n'], 'cut at ' + cut);
  }
});

test('a password given to a command is hidden where a later command prints it', async t => {
  const agent = grokStandIn(scratch(t)), { rec, list } = begin(agent.env), P = 'Zebra-made-9up';
  const one = agent.run(`sshpass -p ${P} ssh h`);
  one.end();
  await until(async () => (await list()).some(c => c.ended), 'the first');
  const two = agent.run('cat trace');
  two.write(`+ ssh h ${P}\n`);
  two.end();
  await until(async () => (await list()).filter(c => c.ended).length === 2, 'the second');
  await rec.stop();
  assert.deepEqual((await list()).map(c => [c.cmd, c.text]), [['sshpass -p [secret] ssh h', ''], ['cat trace', '+ ssh h [secret]\n']]);
});

test('the same line without end stops at a limit, and does not hold up the recorder', async t => {
  const agent = grokStandIn(scratch(t)), { rec, rows, list } = begin(agent.env, { textLimit: 3e6 }), run = agent.run('yes');
  let turns = 0;
  const clock = setInterval(() => { turns++; }, 20);
  t.after(() => clearInterval(clock));
  for (let i = 0; i < 8; i++) { run.write('the same line again\n'.repeat(50000)); await delay(100); }
  await until(() => rows.some(r => r.reason === 'limit'), 'limit');
  clearInterval(clock);
  assert.ok(turns > 10, 'other work goes on: ' + turns);
  run.end();
  assert.equal((await rec.stop()).reason, 'limit');
  const [{ text }] = await list();
  assert.ok(text.length > 2.8e6 && text.length <= 3e6, String(text.length));
});

test('the task token and the private address in a command leave one mark and nothing else', async t => {
  const agent = grokStandIn(scratch(t)), { rec, list } = begin(agent.env), token = 'ab12'.repeat(16);
  for (const cmd of [`$env:OFFVIEW_TASK_TOKEN="${token}"; offview stop s1`, `OFFVIEW_TASK_TOKEN=${token} offview stop`, `node w.mjs ws://127.0.0.1:4123/${token} open`]) agent.run(cmd).end();
  await until(async () => (await list()).filter(c => c.ended).length === 3, 'three ends');
  await rec.stop();
  assert.deepEqual((await list()).map(c => c.cmd).sort(), ['$env:OFFVIEW_TASK_TOKEN="[secret]"; offview stop s1', 'OFFVIEW_TASK_TOKEN=[secret] offview stop', 'node w.mjs [secret] open']);
});

test('it says by name when it cannot record, and why', async t => {
  const dir = scratch(t);
  const say = async (env, more) => { const { rec, rows } = begin(env, more); const r = await rec.stop(); assert.deepEqual(rows, []); return r; };
  const no = await say(claudeStandIn(dir).env, { allowed: () => false });
  assert.deepEqual([no.state, no.reason], ['not_recorded', 'permission']);
  assert.match(no.note, /^Live terminal output not recorded for Claude Code\. Nobody has allowed/);
  assert.match((await say({})).note, /^Live terminal output not recorded\. Offview does not know which agent/);
  assert.equal((await say({}, { allowed: () => false })).reason, 'permission', 'the person’s no comes first');
  assert.equal((await say({ CLAUDE_CODE_SESSION_ID: 'other', CLAUDE_CODE_TMPDIR: path.join(dir, 'none'), CLAUDE_CONFIG_DIR: path.join(dir, 'none') }, { from: Date.now() - 20000 })).reason, 'not_found');
  const exec = await say({ CODEX_THREAD_ID: 'other', CODEX_HOME: path.join(dir, 'none') }, { from: Date.now() - 20000 });
  assert.equal(exec.reason, 'no_server');
  assert.match(exec.note, /for Codex\. .*codex exec/);
  const strict = begin(claudeStandIn(path.join(dir, 's')).env, { append: async () => 'strict' });
  await until(() => strict.rec.report().reason === 'strict', 'strict');
  assert.equal((await strict.rec.stop()).state, 'not_recorded');
});

test('a recorder that was lost says so, and never that all was recorded', () => {
  const had = { agent: 'claude', name: 'Claude Code', state: 'recorded', commands: 3 };
  assert.deepEqual(endedEarly(had), { ...had, reason: 'stopped', note: 'Part of the live terminal output is missing. The recorder ended before Stop.' });
  for (const state of ['recorded', 'starting']) assert.deepEqual(endedEarly({ ...had, state, commands: 0 }), { ...had, commands: 0, state: 'not_recorded', reason: 'stopped', note: 'Live terminal output not recorded for Claude Code. The recorder ended before Stop.' });
  const full = { ...had, reason: 'limit', note: 'Part of the live terminal output is missing. The recording is full.' };
  assert.deepEqual(endedEarly(full), { ...full, note: full.note + ' The recorder ended before Stop.' });
  const no = { state: 'not_recorded', reason: 'permission', note: 'x', commands: 0 };
  assert.equal(endedEarly(no), no);
  assert.equal(endedEarly(undefined), undefined);
});

test('the socket of Codex is found by its name on Windows, where nothing else can be asked', async t => {
  const agent = await codexStandIn(scratch(t));
  t.after(() => agent.close());
  for (const platform of ['win32', 'linux']) {
    assert.equal(socketThere(agent.socket, platform), true, platform);
    assert.equal(socketThere(agent.socket + 'x', platform), false, platform);
    assert.equal(socketThere(path.join(agent.socket, 'none', 'x.sock'), platform), false, platform);
  }
});

test('switching it off ends the reading at once, and the limit is named', async t => {
  let on = true;
  const agent = grokStandIn(scratch(t)), { rec, rows, list } = begin(agent.env, { allowed: () => on, limit: 3000 });
  const one = agent.run('one');
  one.write('kept\n');
  await until(() => rows.some(r => r.op === 'out'), 'saved');
  on = false;
  await until(() => rows.some(r => r.reason === 'permission_off'), 'off');
  one.write('NOT THIS\n');
  await delay(500);
  assert.equal((await rec.stop()).reason, 'permission_off');
  assert.deepEqual((await list()).map(c => c.text), ['kept\n']);

  const more = grokStandIn(scratch(t)), full = begin(more.env, { limit: 3000 }), big = more.run('big');
  big.write(Array.from({ length: 4000 }, () => Math.random().toString(36)).join('\n'));
  await until(() => full.rows.some(r => r.reason === 'limit'), 'limit');
  const report = await full.rec.stop();
  assert.equal(report.state, 'recorded');
  assert.match(report.note, /^Part of the live terminal output is missing/);
  assert.ok(full.rows.reduce((a, r) => a + (r.z?.length || 0), 0) <= 3000);
});

test('a browser that does not answer cannot hold up Stop', async t => {
  for (const [append, name] of [[() => new Promise(() => {}), 'silent'], [async () => { throw new Error('busy'); }, 'refusing'], [async () => null, 'ended']]) {
    let calls = 0;
    const agent = grokStandIn(scratch(t)), rec = recordTerminal({ env: agent.env, from: Date.now(), stopMs: 700, append: () => { calls++; return append(); } });
    agent.run('x').write('y\n');
    await until(() => calls, name);
    const t0 = Date.now(), report = await rec.stop();
    assert.ok(Date.now() - t0 < 1500, `${name}: ${Date.now() - t0} ms`);
    assert.deepEqual([report.state, report.reason], ['recorded', 'unsaved'], name);
    assert.equal(await rec.stop(), report, 'and a second stop does nothing');
    const then = calls;
    await delay(900);
    assert.ok(calls <= then + 1, name + ' is left alone afterwards');
  }
});

test('a known secret is hidden in the name of the working folder too', async t => {
  const agent = codexStandIn(scratch(t)), codex = await agent, secret = 'made-up-folder-pass-9';
  t.after(() => codex.close());
  const { rec, rows } = begin({ ...codex.env, DB_PASSWORD: secret });
  await until(codex.joined, 'joined');
  const run = codex.run('ls', { cwd: '/work/' + secret });
  run.write('x\n');
  run.end();
  await until(() => rows.some(r => r.op === 'end'), 'end');
  await rec.stop();
  assert.ok(rows.some(r => r.cwd === '[secret]'), JSON.stringify(rows.map(r => r.cwd)));
  assert.ok(!JSON.stringify(rows).includes(secret));
});

test('a recording that cannot take the rows does not stop the reading or throw', async t => {
  const agent = grokStandIn(scratch(t));
  let fails = 3;
  const rows = [], rec = recordTerminal({ env: agent.env, from: Date.now(), append: async list => { if (fails-- > 0) throw new Error('busy'); rows.push(...list); } });
  const one = agent.run('x');
  one.write('y\n');
  await delay(1800);
  one.end();
  await rec.stop();
  assert.deepEqual([...new Set(rows.map(r => r.op))].sort(), ['call', 'end', 'open', 'out'], 'what could not be saved is saved later');
});
