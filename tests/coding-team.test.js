import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { callToken } from '../agent/task-text.mjs';
import { readCodingSession } from '../agent/coding-record.mjs';
import { teamSaid } from '../agent/coding-team.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { key, thread, writeLog } from './coding-fixture.mjs';

// The form Claude Code 2.1.358 writes for a helper with a name (agent teams).
const from = 1780000000000, to = from + 5000, token = 'd'.repeat(64);
const start = { sessionId: 's' + from, recording: true, startedAt: from, reused: false, token };
const FARE = 'afare-helper-6e70d7a910a9155c', SEAT = 'aseat-helper-43d96f3fd4caecef';
const letter = (by, text, more = '') => `<teammate-message teammate_id="${by}"${more} summary="Note">\n${text}\n</teammate-message>`;

async function team(t, fill, { metas = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-team-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: path.join(root, '.claude') }, logs = { main: [] };
  const put = (who, ms, role, content, more) => (logs[who] ||= []).push({ timestamp: new Date(from + ms).toISOString(), type: role, sessionId: thread, uuid: who + ms,
    message: { role, content, ...(role === 'assistant' && { stop_reason: 'tool_use' }) }, ...(who !== 'main' && { isSidechain: true, agentId: who }), ...more });
  const say = (who, ms, text) => put(who, ms, 'assistant', [{ type: 'text', text }]);
  const end = (who, ms, text) => { say(who, ms, text); logs[who].at(-1).message.stop_reason = 'end_turn'; };
  const use = (who, ms, id, name, input, result = 'ok', more) => {
    put(who, ms, 'assistant', [{ type: 'tool_use', id, name, input }]);
    put(who, ms + 5, 'user', [{ type: 'tool_result', tool_use_id: id, content: result }], { sourceToolAssistantUUID: who + ms, ...more });
  };
  const spawn = (ms, id, child, name, prompt) => {
    use('main', ms, id, 'Agent', { name, description: 'Check it', prompt }, 'Spawned', { toolUseResult: { status: 'teammate_spawned', agentId: child, agent_id: child, name, teammate_id: name + '@session-1' } });
    put(child, ms + 10, 'user', letter('team-lead', prompt));
  };
  const send = (who, ms, to, message) => use(who, ms, 'send' + who + ms, 'SendMessage', { to, summary: 'Note', message, recipient: to, content: message });
  const record = () => use('main', -20, 'start', 'Bash', { command: 'offview start Fares' }, JSON.stringify(start));
  fill({ put, say, end, use, spawn, send, record });
  const file = await writeLog(env, 'claude', logs.main), dir = path.join(path.dirname(file), thread, 'subagents');
  await mkdir(dir, { recursive: true });
  const names = { [FARE]: 'fare-helper', [SEAT]: 'seat-helper' };
  for (const [who, rows] of Object.entries(logs)) if (who !== 'main') {
    await writeFile(path.join(dir, `agent-${who}.jsonl`), rows.map(r => JSON.stringify(r) + '\n').join(''));
    await writeFile(path.join(dir, `agent-${who}.meta.json`), JSON.stringify(metas[who] || { agentType: names[who], name: names[who], taskKind: 'in_process_teammate', spawnDepth: 0 }));
  }
  return more => readCodingSession({ kind: 'claude', from, to, key, recording: start.sessionId, log: callToken(thread), ...more }, env);
}
const told = r => r.agents?.map(a => [a.title, a.inputs?.map(m => m.text)]);
const words = (r, task) => r.messages.filter(m => m.task === task && !m.trace?.tool).map(m => [m.kind, m.text]);

test('Claude teammates: name, instruction, messages between them and report; the program’s notices are no words', async t => {
  const fill = ({ put, say, end, spawn, send, record }) => {
    put('main', -100, 'user', 'Compare the fares.');
    record();
    spawn(100, 'c1', FARE, 'fare-helper', 'Check the fares.');
    spawn(110, 'c2', SEAT, 'seat-helper', 'Check the seats.');
    say(FARE, 300, 'I look at the fares.');
    send(SEAT, 400, 'fare-helper', 'Two seats are left.');
    put(FARE, 500, 'user', letter('seat-helper', 'Two seats are left.', ' color="green"'));
    send(FARE, 600, 'team-lead', 'Three fares were found.');
    put(FARE, 650, 'user', letter('team-lead', '{"type":"shutdown_request","reason":"OMIT"}'));
    put(FARE, 660, 'user', letter('team-lead', '{"type":"task_assignment","subject":"Sunday","description":"Look at Sunday too."}'));
    end('main', 700, 'I wait for them.');
    put('main', 800, 'user', 'Another Claude session sent a message:\n' + letter('fare-helper', 'Three fares were found. OMIT') + '\n\n' + letter('seat-helper', '{"type":"idle_notification","from":"OMIT"}'));
    send('main', 900, 'fare-helper', 'Thank you.');
    say('main', 1000, 'Both are back.');
  };
  const r = await (await team(t, fill))();
  assert.equal(r.ok, true, r.code);
  assert.deepEqual(told(r), [[undefined, undefined], ['fare-helper: Check it', ['Check the fares.', 'From seat-helper: Two seats are left.', 'Sunday\nLook at Sunday too.']], ['seat-helper: Check it', ['Check the seats.']]]);
  assert.deepEqual(words(r, 1), [['instruction', 'Compare the fares.'], ['result', 'I wait for them.'], [undefined, 'Both are back.']]);
  assert.deepEqual(words(r, 2), [[undefined, 'I look at the fares.'], ['result', 'Three fares were found.']]);
  assert.deepEqual(words(r, 3), [[undefined, 'To fare-helper: Two seats are left.']]);
  assert.ok(r.messages.some(m => m.task === 1 && m.text === 'Wrote to fare-helper'));
  assert.doesNotMatch(JSON.stringify(r), /OMIT/);
  const other = await (await team(t, fill, { metas: { [FARE]: { taskKind: 'in_process_teammate', name: 'another' }, [SEAT]: { name: 'seat-helper', toolUseId: 'c9' } } }))();
  assert.ok(other.ok && other.messages.every(m => m.task === 1), 'a log whose own note names another helper or another call is not taken');
});

test('Claude teammates: one of an earlier task stays out until a message of this one reaches it', async t => {
  const earlier = ({ put, say, end, spawn, record }) => {
    put('main', -9000, 'user', 'An earlier task. OMIT');
    spawn(-8900, 'c1', FARE, 'fare-helper', 'OMIT earlier instruction');
    say(FARE, -8000, 'OMIT earlier work');
    end('main', -7000, 'OMIT earlier reply');
    put('main', -100, 'user', 'Now the hotels.');
    record();
    say(FARE, 100, 'OMIT still busy with the earlier task');
    say('main', 200, 'I look at hotels.');
  };
  const quiet = await (await team(t, earlier))();
  assert.ok(quiet.ok && !quiet.agents && quiet.messages.every(m => m.task === 1));
  assert.doesNotMatch(JSON.stringify(quiet), /OMIT/);
  const r = await (await team(t, all => {
    earlier(all);
    all.send('main', 1000, 'fare-helper', 'Look at hotels too.');
    all.say(FARE, 1100, 'OMIT the last of the earlier task');
    all.put(FARE, 1150, 'user', letter('seat-helper', 'OMIT from an earlier mate'));
    all.put(FARE, 1200, 'user', letter('team-lead', 'Look at hotels too.'));
    all.send(FARE, 1300, 'team-lead', 'Two hotels are free.');
  }))();
  assert.deepEqual(told(r), [[undefined, undefined], ['fare-helper', ['Look at hotels too.']]]);
  assert.deepEqual(words(r, 2), [['result', 'Two hotels are free.']]);
  assert.deepEqual(asideRows(r.messages, false, 'claude').filter(m => m.task === 2).map(m => m.text), ['Two hotels are free.'], 'its lane hangs on the message, which is in the recording');
  assert.doesNotMatch(JSON.stringify(r), /OMIT/);
  for (const together of [false, true]) {
    const waited = await (await team(t, all => {
      earlier(all);
      all.send('main', 1000, 'fare-helper', 'Look at hotels too.');
      const older = letter('team-lead', 'OMIT an order of the earlier task'), own = letter('team-lead', 'Look at hotels too.');
      if (together) all.put(FARE, 1200, 'user', older + '\n\n' + own);
      else { all.put(FARE, 1100, 'user', older); all.send(FARE, 1150, 'team-lead', 'OMIT its report'); all.put(FARE, 1200, 'user', own); }
      all.send(FARE, 1300, 'team-lead', 'Two hotels are free.');
    }))();
    assert.deepEqual([told(waited)[1], words(waited, 2)], [['fare-helper', ['Look at hotels too.']], [['result', 'Two hotels are free.']]], 'an older order that waited for it stays out');
    assert.doesNotMatch(JSON.stringify(waited), /OMIT/);
  }
  const unread = await (await team(t, all => { earlier(all); all.send('main', 1000, 'fare-helper', 'Look at hotels too.'); all.say(FARE, 1100, 'OMIT the last of the earlier task'); }))();
  assert.ok(unread.ok && !unread.agents);
  assert.doesNotMatch(JSON.stringify(unread), /OMIT/);
});

test('Claude: an ordinary helper that is continued with a message, in the same task and from an earlier one', async t => {
  const id = 'a89eb5a31feb712dd', ordinary = { metas: { [id]: { toolUseId: 'c1', name: 'fare-helper' } } };
  const fill = (before, to) => ({ put, use, end, say, send, record }) => {
    const launch = ms => { use('main', ms, 'c1', 'Agent', { name: 'fare-helper', description: 'Check it' }, 'Launched', { toolUseResult: { status: 'async_launched', agentId: id } });
      put(id, ms + 10, 'user', before ? 'OMIT earlier instruction' : 'Check the fares.'); end(id, ms + 20, before ? 'OMIT earlier work' : 'Three fares.'); };
    if (before) { put('main', -9000, 'user', 'OMIT'); launch(-8900); end('main', -7000, 'OMIT'); }
    put('main', -100, 'user', 'Now the hotels.');
    record();
    if (!before) launch(100);
    send('main', 1000, to, 'Look at hotels too.');
    put(id, 1010, 'user', 'The coordinator sent a message while you were working:\nLook at hotels too.\n\nAddress this before completing your current task.', { isMeta: true, origin: { kind: 'coordinator' } });
    put(id, 1020, 'user', 'OMIT the program’s own words', { isMeta: true });
    end(id, 1300, 'Two hotels are free.');
  };
  for (const to of ['fare-helper', id]) {
    const again = await (await team(t, fill(true, to), ordinary))();
    assert.deepEqual([told(again)[1], words(again, 2)], [['fare-helper', ['Look at hotels too.']], [['result', 'Two hotels are free.']]]);
    const same = await (await team(t, fill(false, to), ordinary))();
    assert.deepEqual([told(same)[1], words(same, 2)], [['fare-helper: Check it', ['Check the fares.', 'Look at hotels too.']], [['result', 'Three fares.'], ['result', 'Two hotels are free.']]]);
    assert.doesNotMatch(JSON.stringify([again, same]), /OMIT/);
  }
});

test('Claude teammates: the recording’s access code is hidden in a name, an instruction and a message', async t => {
  const r = await (await team(t, ({ put, spawn, send, record }) => {
    put('main', -100, 'user', 'Compare the fares.');
    record();
    spawn(100, 'c1', FARE, 'fare-helper ' + token, 'Use ' + token);
    send(FARE, 300, 'seat-helper', 'It is ' + token);
    send(FARE, 400, 'team-lead', 'I used ' + token);
    send('main', 500, 'fare-helper', 'Ask again');
  }, { metas: { [FARE]: { taskKind: 'in_process_teammate', name: 'fare-helper ' + token } } }))();
  assert.equal(r.agents.length, 2);
  assert.deepEqual(words(r, 2), [[undefined, 'To seat-helper: It is [private]'], ['result', 'I used [private]']]);
  assert.doesNotMatch(JSON.stringify(r), new RegExp(token));
});

test('Claude teammates: a letter that wakes the main agent is no request of the person, and nothing after it is Stop’s reply', async t => {
  const fill = late => ({ put, end, spawn, send, record }) => {
    put('main', -100, 'user', 'Compare the fares.');
    record();
    spawn(100, 'c1', FARE, 'fare-helper', 'Check the fares.');
    send(FARE, 600, 'team-lead', 'Three fares were found.');
    end('main', 700, 'I wait.');
    put('main', 800, 'user', 'Another Claude session sent a message:\n' + letter('fare-helper', 'Three fares were found.'));
    if (!late) end('main', 5100, 'All finished.');
    put('main', 5200, 'user', 'Another Claude session sent a message:\n' + letter('fare-helper', 'One more.'));
    end('main', 5300, 'OMIT a later turn');
  };
  const tail = await (await team(t, fill(false)))({ tailTo: to + 60000 });
  assert.deepEqual([tail.done, tail.messages.map(m => m.text)], [true, ['All finished.']]);
  const none = await (await team(t, fill(true)))({ tailTo: to + 60000 });
  assert.deepEqual([none.done, none.messages], [true, []]);
});

test('a person’s words stay theirs, in either log', () => {
  assert.equal(teamSaid('What does <teammate-message teammate_id="a">x</teammate-message> mean?'), undefined);
  assert.equal(teamSaid('Check the fares.', true), undefined);
  assert.deepEqual(teamSaid(letter('team-lead', 'Go on.')), [{ end: true }]);
  assert.deepEqual(teamSaid(letter('team-lead', 'Go on.'), true), [{ kind: 'instruction', text: 'Go on.' }]);
});
