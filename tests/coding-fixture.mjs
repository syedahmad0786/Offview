import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';

export const thread = '22a0121d-d624-4180-96b4-79f7196cbb50';
export const otherThread = '4fb37010-0849-4bfc-b68d-6cc775ae762a';
export const key = 'my-synthetic-task';
export const startId = 'call_test_start';
export const finalText = 'The comparison passed. See [Mars](https://atlas.example/mars).';
export const lateText = 'Here is the [verified comparison](https://atlas.example/mars).';
export const prompt = 'Compare the recorded planet counts.';
export const reason = 'The source table has the exact count.';
export const terminalOut = 'All checks passed.';
const edition = '2026-12-11T08-15-00';

export function fixtureLog(kind, start, { id = thread, cli = kind === 'claude', late, sessionKey = key } = {}) {
  const events = [];
  const ts = offset => new Date(start.startedAt + offset).toISOString();
  const push = (offset, event) => events.push({ timestamp: ts(offset), ...event });
  const response = JSON.stringify(start, null, 2);
  const cmd = `node /home/OMIT-USER/offview.mjs --session-key ${sessionKey} start`;
  if (kind === 'claude') {
    const say = (at, role, content, more, extra) => push(at, { type: role, sessionId: id, uuid: `row-${at}`, isSidechain: false, message: { role, content, ...more }, ...extra });
    const text = (at, text, stop_reason = 'tool_use') => say(at, 'assistant', [{ type: 'text', text }], { stop_reason });
    const call = (at, name, input, id) => say(at, 'assistant', [{ type: 'tool_use', id, name, input }], { stop_reason: 'tool_use' });
    const result = (at, tool_use_id, content, extra) => say(at, 'user', [{ type: 'tool_result', tool_use_id, content }], null, extra);
    say(-5000, 'user', 'OMIT-OLD');
    text(-4000, 'OMIT-PREVIOUS', 'end_turn');
    say(-500, 'user', prompt);
    call(-10, cli ? 'Bash' : 'mcp__offview__offview_start', cli ? { command: cmd } : { sessionKey }, startId);
    result(5, startId, cli ? response : [{ type: 'text', text: response }], { sourceToolAssistantUUID: 'row--10' });
    text(20, 'I will check the comparison rules.');
    call(35, 'Skill', { skill: 'orbit', args: 'OMIT-SKILL-ARGS' }, 's');
    result(40, 's', 'Launching skill: orbit');
    say(45, 'user', 'OMIT-SKILL-BODY', null, { isMeta: true, sourceToolUseID: 's' });
    say(50, 'assistant', [{ type: 'thinking', thinking: reason, signature: 'OMIT-SIGNATURE' }]);
    call(70, 'Read', { file_path: '/home/OMIT-USER/planets/table.txt' }, 'f');
    result(80, 'f', 'OMIT-FILE');
    call(100, 'WebSearch', { query: 'moons of Mars' }, 'q');
    call(120, 'WebFetch', { url: 'https://atlas.example/mars', prompt: 'OMIT-PROMPT' }, 'p');
    result(130, 'p', 'OMIT-PAGE');
    call(140, 'Bash', { command: 'npm test --prefix /home/OMIT-USER/projects', description: 'Run the checks' }, 'b');
    result(160, 'b', terminalOut + '\n/home/OMIT-USER/logs');
    say(165, 'assistant', [{ type: 'text', text: 'OMIT-CHILD' }], null, { isSidechain: true });
    text(185, finalText, 'end_turn');
    call(200, cli ? 'Bash' : 'mcp__offview__offview_stop', cli ? { command: `offview stop --session-key ${sessionKey}` } : { sessionKey }, 'stop');
    if (late) text(late, lateText, 'end_turn');
  } else {
    const item = (at, type, fields) => push(at, { type: 'response_item', payload: { type, ...fields } });
    const event = (at, type, fields) => push(at, { type: 'event_msg', payload: { type: 'item_completed', item: { type, ...fields } } });
    const say = (at, text, phase) => item(at, 'message', { role: 'assistant', content: [{ type: 'output_text', text }], phase });
    const call = (at, name, args, call_id, namespace) => item(at, 'function_call', { name, call_id, namespace, arguments: JSON.stringify(args) });
    const result = (at, call_id, output) => item(at, 'function_call_output', { call_id, output });
    push(-2000, { type: 'session_meta', payload: { id, cwd: '/home/OMIT-USER' } });
    item(-900, 'message', { role: 'user', content: [{ type: 'input_text', text: 'OMIT-ENVIRONMENT' }] });
    event(-500, 'UserMessage', { content: [{ type: 'text', text: prompt }] });
    item(-400, 'message', { role: 'user', content: [{ type: 'input_text', text: '<skill>\n<name>orbit</name>\n<path>/home/OMIT-USER/orbit/SKILL.md</path>\nOMIT-BODY' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['skills.selected_skill_instructions'] } });
    call(-10, cli ? 'exec_command' : 'offview_start', cli ? { cmd } : { sessionKey }, startId, cli ? undefined : 'mcp__offview');
    result(5, startId, cli ? 'Chunk ID: x\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n' + response :
      [{ type: 'input_text', text: 'Wall time: 0.2 seconds\nOutput:' }, { type: 'input_text', text: response }]);
    say(20, 'I will compare the counts.', 'commentary');
    item(50, 'reasoning', { summary: [{ type: 'summary_text', text: reason }], encrypted_content: 'OMIT-BLOB', content: 'OMIT-RAW' });
    call(70, 'exec_command', { cmd: 'cat /home/OMIT-USER/planets/table.txt' }, 'read');
    event(75, 'CommandExecution', { id: 'read', parsed_cmd: [{ type: 'read', name: 'table.txt', path: 'planets/table.txt' }], aggregated_output: 'OMIT-FILE' });
    result(80, 'read', 'OMIT-FILE');
    item(100, 'web_search_call', { action: { type: 'search', query: 'moons of Mars', queries: ['moons of Mars'] } });
    item(120, 'web_search_call', { action: { type: 'open_page', url: 'https://atlas.example/mars' } });
    call(140, 'exec_command', { cmd: 'npm test --prefix /home/OMIT-USER/projects', env: 'OMIT-ENV' }, 'test');
    result(160, 'test', 'Chunk ID: 532\nWall time: 0.02 seconds\nProcess exited with code 0\nOutput:\n' + terminalOut + '\n/home/OMIT-USER/logs');
    say(185, finalText, 'final_answer');
    call(200, cli ? 'exec_command' : 'offview_stop', cli ? { cmd: `offview stop --session-key ${sessionKey}` } : { sessionKey }, 'stop', cli ? undefined : 'mcp__offview');
    if (late) say(late, lateText, 'final_answer');
  }
  return events;
}

export async function writeLog(env, kind, rows, id = thread) {
  const file = kind === 'claude' ? path.join(env.CLAUDE_CONFIG_DIR, 'projects', '-project', `${id}.jsonl`) :
    path.join(env.CODEX_HOME, 'sessions', '2026', '12', '11', `rollout-${edition}-${id}.jsonl`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
  return file;
}
