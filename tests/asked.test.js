import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCodingSession } from '../agent/coding-record.mjs';
import { codingRows } from '../extension/agent/coding-record.js';
import { asideRows } from '../extension/agent/aside-chat.js';
import { otherThread, thread, writeLog } from './coding-fixture.mjs';

const from = 1780000000000, to = from + 60000, id = 's' + from, REQUEST = 'Offview this: compare the opening hours of two museums and tell me which one is open longer on Friday.';
const QUESTION = 'I need Offview for that. It makes a private folder in your account.\n\nMay I install it?';
// turns: [who, text] with who: person, agent, end (a turn ended), clear, run (a command and its output)
async function opening(t, kind, turns, name = 'Museum hours') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offview-asked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') }, claude = kind === 'claude', rows = [];
  let ms = -100000, n = 0;
  const at = () => new Date(from + (ms += 500)).toISOString();
  const add = {
    person: text => rows.push(claude ? { type: 'user', sessionId: thread, timestamp: at(), message: { role: 'user', content: text } } : { type: 'event_msg', timestamp: at(), payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } }),
    agent: text => {
      rows.push(claude ? { type: 'assistant', sessionId: thread, timestamp: at(), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } } : { type: 'response_item', timestamp: at(), payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] } });
      if (!claude) rows.push({ type: 'event_msg', timestamp: at(), payload: { type: 'task_complete' } });
    },
    clear: () => claude && rows.push({ type: 'user', sessionId: thread, timestamp: at(), message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } }),
    run: ([command, output], begin) => {
      const call = 'c' + ++n, when = begin ?? at(), done = begin ? new Date(from + 5).toISOString() : at();
      rows.push(claude ? { type: 'assistant', sessionId: thread, timestamp: when, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', id: call, input: { command } }] } } : { type: 'response_item', timestamp: when, payload: { type: 'function_call', name: 'exec_command', call_id: call, arguments: JSON.stringify({ cmd: command }) } });
      rows.push(claude ? { type: 'user', sessionId: thread, timestamp: done, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: output }] } } : { type: 'response_item', timestamp: done, payload: { type: 'function_call_output', call_id: call, output: 'Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n' + output } });
    },
  };
  for (const [who, what] of turns) add[who](what);
  add.run(['offview start "Museum hours"', JSON.stringify({ id, browser: 'agent', recording: true })], new Date(from - 20).toISOString());
  await writeLog(env, kind, rows);
  const reply = await readCodingSession({ kind, from, to, recording: id, name, usage: true, code: true }, env);
  assert.equal(reply.ok, true, reply.code);
  const kept = codingRows(asideRows(reply.messages, true, kind), { from, to });
  assert.ok(kept.every(m => m.ts === from));
  assert.equal(kept.filter(m => m.opening).length, 1);
  assert.ok(kept[0].opening);
  return kept.map(m => [m.role, m.text]);
}

for (const kind of ['claude', 'codex']) {
  test(`${kind}: after the agent's one question the conversation begins with the task, not with "yes"`, async t => {
    const task = [['person', REQUEST], ['agent', QUESTION], ['person', 'yes']];
    assert.deepEqual(await opening(t, kind, [['person', 'What is the capital of Peru?'], ['agent', 'Lima.'], ...task]), task, 'and nothing before it');
    const two = [['person', REQUEST], ['agent', QUESTION], ['person', 'Yes please'], ['agent', 'Installed. May agents record in their own browser?'], ['person', 'ok']];
    assert.deepEqual(await opening(t, kind, [['person', 'Hello'], ['agent', 'Hi, what can I do?'], ...two]), two);
    const named = [['person', 'Compare the museum opening hours for Friday, please.'], ['agent', 'Shall I record it?'], ['person', 'yes']];
    assert.deepEqual(await opening(t, kind, named, 'Compare museum hours'), named, 'the task Start was given');
    const used = [['person', 'Look up when the two big museums in Amsterdam are open on Friday and write it down for me.'], ['agent', 'Offview needs one answer first: may agents record?'], ['person', 'yes']];
    assert.deepEqual(await opening(t, kind, [used[0], ['run', ['offview start "Friday"', '{"ok":false}']], ...used.slice(1)]), used, 'the request that led to Offview');
  });

  test(`${kind}: nothing older gets in`, async t => {
    const yes = [['person', 'yes']];
    for (const [why, turns] of Object.entries({
      'an earlier task that ended with an offer': [['person', 'Write a letter to my landlord about the broken heating in the kitchen, polite but clear.'], ['agent', 'Here it is. Shall I also record something with Offview?']],
      'an earlier task that was recorded': [['person', REQUEST], ['run', ['offview start "Museum hours"', '{"id":"s1779999999999","browser":"agent","recording":true}']], ['run', ['offview stop', '{"saved":true}']], ['agent', 'Done. Shall I do the same for Saturday?']],
      ...(kind === 'claude' && { 'before /clear': [['person', REQUEST], ['agent', QUESTION], ['clear']] }),
      'an earlier task whose recording left no answer in the log': [['person', REQUEST], ['run', ['offview start "Museum hours" > o.json', '']], ['run', ['offview stop > s.json', '']], ['agent', 'Done. Shall I do the same for Saturday?']],
      'no person before': [['agent', QUESTION]],
    })) assert.deepEqual(await opening(t, kind, [...turns, ...yes]), yes, why);
    const short = [['person', 'compare two museums']];
    for (const [why, turns] of Object.entries({
      'nothing was asked': [['person', 'Offview is broken on my laptop, please find out why it does not start and tell my colleague Nora.'], ['agent', 'Fixed.']],
      'other requests in between': [['person', REQUEST], ['agent', 'Not possible today.'], ['person', 'thanks'], ['agent', 'You are welcome.'], ['person', 'what is the capital of Peru?'], ['agent', 'Lima.']],
      'a task that was called off': [['person', REQUEST], ['agent', QUESTION], ['person', 'no, forget it'], ['agent', 'All right.']],
    })) assert.deepEqual(await opening(t, kind, [...turns, ...short], 'Two cities'), short, why);
    const own = [['person', 'Now find the three cheapest trains from Utrecht to Berlin on Friday morning and compare their travel times.']];
    assert.deepEqual(await opening(t, kind, [['person', REQUEST], ['agent', QUESTION], ...own]), own, 'a request of its own is the request');
    assert.deepEqual(await opening(t, kind, [['person', 'Hello'], ['agent', 'Hi?'], ['person', 'Offview this please']]), [['person', 'Offview this please']]);
  });
}
