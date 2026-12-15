import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { fixtureLog, writeLog, thread, otherThread, prompt } from './coding-fixture.mjs';

export const sibling = '79471239-7261-4c69-9071-f819aad6f144';
export const childIds = ['ac2097f28d7ce368d', 'ad75d62708b1b624b'];
export const spawn = ['call_spawn_amber', 'call_spawn_teal'];

export const requestText = 'Compare train fares and check for three seats.';
export async function helperLogs(env, kind, start, alter = () => {}, scale = 1) {
  const claude = kind === 'claude', ids = claude ? childIds : [otherThread, sibling];
  const time = ms => new Date(start.startedAt + ms * scale).toISOString();
  const main = fixtureLog(kind, start).filter(r => Date.parse(r.timestamp) <= start.startedAt + 5 && !r.payload?.internal_chat_message_metadata_passthrough);
  for (const row of main) {
    if (row.message?.content === prompt) row.message.content = requestText;
    if (row.payload?.item?.type === 'UserMessage') row.payload.item.content[0].text = requestText;
  }
  const children = [];
  for (const [i, id] of ids.entries()) {
    const first = !i, at = first ? 100 : 200, done = first ? 1150 : 950;
    const call = spawn[i], file = first ? 'prices.csv' : 'seats.csv';
    const reason = first ? 'I’ll check the fare table.' : 'I’ll check the available seats.';
    const answer = first ? 'I couldn’t read the local fare table.' : 'Three seats are available.';
    const rows = [];
    if (claude) {
      const say = (ts, role, content, extra = {}) => ({
        timestamp: time(ts), type: role, sessionId: thread, uuid: `${i}-${ts}`,
        message: { role, content, stop_reason: role === 'assistant' && ts === done ? 'end_turn' : 'tool_use' }, ...extra,
      });
      const tool = (name, id, input) => [{ type: 'tool_use', name, id, input }];
      const result = (tool_use_id, is_error) => [{ type: 'tool_result', tool_use_id, content: 'OMIT-BODY', is_error }];
      main.push(say(at, 'assistant', tool('Agent', call, { prompt: 'OMIT-DELEGATION' })),
        say(done + 5, 'user', result(call), { sourceToolAssistantUUID: `${i}-${at}`, toolUseResult: { status: 'completed', agentId: id, content: 'OMIT-HANDBACK' } }));
      rows.push(say(at + 10, 'user', 'OMIT-DELEGATION'),
        say(at + 170, 'assistant', [{ type: 'text', text: reason }]),
        say(at + 390, 'assistant', tool('Read', 'shared-read', { file_path: `/work/${file}` })),
        say(at + 410, 'user', result('shared-read', first)),
        say(done, 'assistant', [{ type: 'text', text: answer }]));
      if (!first) rows.push(say(790, 'assistant', tool('WebSearch', 'q', { query: 'seat reservations' })));
      for (const r of rows) Object.assign(r, { isSidechain: true, agentId: id });
    } else {
      const item = (ts, type, fields) => ({ timestamp: time(ts), type: 'response_item', payload: { type, ...fields } });
      const event = (ts, thread_id, item) => ({ timestamp: time(ts), type: 'event_msg', payload: { type: 'item_completed', thread_id, item } });
      const say = (ts, text, phase) => item(ts, 'message', { role: 'assistant', content: [{ type: 'output_text', text }], phase });
      main.push(item(at, 'function_call', { name: 'spawn_agent', namespace: 'multi_agent_v1', call_id: call, arguments: '{"message":"OMIT-DELEGATION"}' }),
        event(at + 15, thread, { type: 'CollabAgentToolCall', tool: 'spawn_agent', id: call, sender_thread_id: thread, status: 'completed', receiver_thread_ids: [id] }),
        item(at + 20, 'function_call_output', { call_id: call, output: JSON.stringify({ agent_id: id }) }));
      const meta = { id, parent_thread_id: thread, source: { subagent: { thread_spawn: { parent_thread_id: thread } } } };
      rows.push({ timestamp: time(at + 10), type: 'session_meta', payload: meta });
      if (!first) {
        Object.assign(meta, { forked_from_id: thread, subagent_history_start_ordinal: 3 });
        rows.push({ timestamp: time(at + 10), type: 'session_meta', payload: { id: thread } }, say(at + 10, 'OMIT-COPIED-PARENT'));
      }
      rows.push(event(at + 30, id, { type: 'UserMessage', content: [{ type: 'text', text: 'OMIT-DELEGATION' }] }),
        say(at + 170, reason, 'commentary'),
        item(at + 390, 'function_call', { name: 'exec_command', call_id: 'shared-read', arguments: JSON.stringify({ cmd: `cat ${file}` }) }),
        event(at + 410, id, { type: 'CommandExecution', id: 'shared-read', parsed_cmd: [{ type: 'read', path: file }], exit_code: first ? 1 : 0 }),
        item(at + 415, 'function_call_output', { call_id: 'shared-read', output: 'OMIT-BODY' }),
        say(done, answer, 'final_answer'));
      if (!first) rows.push(item(790, 'web_search_call', { id: 'q', action: { type: 'search', query: 'seat reservations' } }));
      rows.forEach((r, ordinal) => { r.ordinal = ordinal; });
    }
    rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    children.push(rows);
  }
  const final = 'There’s room for three. The fare still needs checking.';
  const content = [{ type: claude ? 'text' : 'output_text', text: final }];
  main.push({ timestamp: time(1260), ...(claude ?
    { type: 'assistant', sessionId: thread, message: { role: 'assistant', content, stop_reason: 'end_turn' } } :
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content, phase: 'final_answer' } }) });
  main.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  alter(main, children);
  const root = await writeLog(env, kind, main);
  const dir = path.join(path.dirname(root), thread, 'subagents');
  if (claude) await mkdir(dir, { recursive: true });
  for (const [i, rows] of children.entries()) {
    if (claude) {
      const prefix = path.join(dir, 'agent-' + ids[i]);
      await writeFile(prefix + '.jsonl', rows.map(r => JSON.stringify(r) + '\n').join(''));
      await writeFile(prefix + '.meta.json', JSON.stringify({ toolUseId: spawn[i], description: 'OMIT-DESCRIPTION' }));
    } else await writeLog(env, kind, rows, ids[i]);
  }
  return dir;
}
