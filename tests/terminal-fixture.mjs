// Stand-ins for the places where coding agents keep what their commands print, in the layouts seen with Claude Code
// 2.1.357, Grok Build 1.0.116 and codex-cli 0.180.0. The commands are made up here; nothing runs an agent.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import WebSocketServer from '../agent/vendor/ws.cjs';

export const session = '7f3a0c52-5a0e-4a54-9c1d-3b1d7f0e6a21';
const append = (file, ...rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join('')); };

export function claudeStandIn(dir, id = session) {
  const env = { CLAUDE_CODE_SESSION_ID: id, CLAUDECODE: '1', CLAUDE_CODE_TMPDIR: path.join(dir, 'tmp'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude') };
  const tasks = path.join(env.CLAUDE_CODE_TMPDIR, process.platform === 'win32' ? 'claude' : 'claude-' + process.getuid(), '-work', id, 'tasks');
  const log = path.join(env.CLAUDE_CONFIG_DIR, 'projects', '-work', id + '.jsonl');
  fs.mkdirSync(tasks, { recursive: true });
  append(log, { type: 'user', sessionId: id, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Build it.' } });
  let n = 0;
  return {
    env, tasks, log,
    launch: call => append(log, { type: 'assistant', sessionId: id, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: call, name: 'Agent', input: { description: 'Help' } }] } }),
    // a helper with a name of its own (a teammate): only the answer to its launch tells the call
    mate: (call, helper, at = Date.now()) => append(log, { type: 'user', sessionId: id, timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: 'Spawned' }] }, toolUseResult: { status: 'teammate_spawned', agentId: helper, name: 'fare-helper' } }),
    say: (type, content, at = Date.now()) => append(log, { type, sessionId: id, timestamp: new Date(at).toISOString(), message: { role: type, content, ...(type === 'assistant' && { stop_reason: Array.isArray(content) ? 'tool_use' : 'end_turn' }) } }),
    // -> { write(text), end(code, said) }; helper: the id of the helper that runs it; unseen: the
    // file is nowhere Offview looks; asked: only in the log so far, begin() starts it; late: its log row waits for told()
    run(cmd, { helper, background = false, started = true, launch, unseen = false, asked = false, late = false } = {}) {
      const call = 'toolu_' + ++n, task = 'b' + String(n).padStart(8, '0'), file = path.join(unseen ? dir : tasks, task + '.output');
      const to = helper ? path.join(log.slice(0, -6), 'subagents', `agent-${helper}.jsonl`) : log, at = () => new Date().toISOString();
      const row = (type, content, more) => ({ type, sessionId: id, ...(helper && { agentId: helper, isSidechain: true }), cwd: '/work/orbit', timestamp: at(), message: { role: type, content }, ...more });
      if (helper && !fs.existsSync(to)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ toolUseId: launch })); }
      const words = row('assistant', [{ type: 'tool_use', id: call, name: 'Bash', input: { command: cmd } }]);
      if (!late) append(to, words);
      let all = '';
      const begin = () => {
        if (started && !helper) append(log, { type: 'call-started', sessionId: id, timestamp: at(), toolUseId: call, name: 'Bash' });
        fs.writeFileSync(file, '');
      };
      if (!asked) begin();
      if (background) append(to, row('user', [{ type: 'tool_result', tool_use_id: call, content: 'Command running in background with ID: ' + task }], { toolUseResult: { stdout: '', stderr: '', backgroundTaskId: task } }));
      return {
        call, file, begin, told: () => append(to, words),
        write(text) { all += text; fs.appendFileSync(file, text); },
        end(code = 0) {
          if (background) return append(log, { type: 'queue-operation', operation: 'enqueue', sessionId: id, timestamp: at(),
            content: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${call}</tool-use-id>\n<status>${code ? 'failed' : 'completed'}</status>\n<summary>Background command "x" ${code ? 'failed with' : 'completed'} (exit code ${code})</summary>\n</task-notification>` });
          fs.rmSync(file);
          append(to, row('user', [{ type: 'tool_result', tool_use_id: call, content: code ? `Exit code ${code}\n${all}` : all.trimEnd(), is_error: code !== 0 }],
            { toolUseResult: code ? `Error: Exit code ${code}\n${all}` : { stdout: all.trimEnd(), stderr: '' } }));
        },
      };
    },
  };
}

export function grokStandIn(dir, id = session) {
  const home = path.join(dir, 'grok'), env = { GROK_SESSION_ID: id, GROK_HOME: home };
  const folder = child => path.join(home, 'sessions', '%2Fwork', child || id);
  const say = (child, update) => append(path.join(folder(child), 'updates.jsonl'), { timestamp_us: Date.now() * 1000, method: 'session/update', params: { sessionId: child || id, update } });
  fs.mkdirSync(path.join(folder(), 'terminal'), { recursive: true });
  let n = 0;
  return {
    env,
    helper(child) { fs.mkdirSync(path.join(folder(child), 'terminal'), { recursive: true }); say(null, { sessionUpdate: 'subagent_spawned', subagent_id: child, child_session_id: child, parent_session_id: id }); },
    run(cmd, { helper, background = false } = {}) {
      const call = 'call_' + ++n, file = path.join(folder(helper), 'terminal', call + '.log');
      say(helper, { sessionUpdate: 'tool_call', toolCallId: call, rawInput: { command: cmd } });
      fs.writeFileSync(file, '');
      if (background) say(helper, { sessionUpdate: 'tool_call_update', toolCallId: call, status: 'completed', rawOutput: { type: 'BackgroundTaskStarted', output_file: file } });
      return {
        call, file, write: text => fs.appendFileSync(file, text),
        end: (code = 0) => say(helper, background ? { sessionUpdate: 'background_tasks', tasks: [{ output_file: file, ended_at: new Date().toISOString(), exit_code: code, cwd: '/work/orbit' }] }
          : { sessionUpdate: 'tool_call_update', toolCallId: call, status: 'completed', rawOutput: { type: 'Bash', exit_code: code, signal: null, current_dir: '/work/orbit' } }),
      };
    },
  };
}

// Codex's local server with one session and one helper. asked: every message a listener sent.
export async function codexStandIn(dir, id = session) {
  const home = path.join(dir, 'codex'), socket = path.join(home, 'app-server-control', 'app-server-control.sock'), asked = [], clients = new Set();
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  const threads = new Map([[id, null]]), running = new Set();
  let saved = true;
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', ws => {
    clients.add(ws);
    ws.joined = new Set();
    ws.on('close', () => clients.delete(ws));
    ws.on('message', data => {
      const m = JSON.parse(data);
      asked.push(m);
      if (m.id === undefined) return;
      const answer = (result, error) => ws.send(JSON.stringify({ id: m.id, ...(error ? { error: { code: -32600, message: error } } : { result }) }));
      if (m.method === 'thread/loaded/list') return answer({ data: [...threads.keys()] });
      if (m.method === 'thread/read') return answer({ thread: { id: m.params.threadId, parentThreadId: threads.get(m.params.threadId) } });
      if (m.method === 'thread/resume') { if (!saved) return answer(null, 'no rollout found'); ws.joined.add(m.params.threadId); answer({}); for (const [thread, now] of running) if (thread === m.params.threadId) ws.send(JSON.stringify({ method: 'item/started', params: { threadId: thread, item: now() } })); return; }
      answer({});
    });
  });
  await new Promise(r => server.listen(socket, r));
  const tell = (threadId, method, params) => { for (const ws of clients) if (ws.joined.has(threadId)) ws.send(JSON.stringify({ method, params: { threadId, ...params } })); };
  let n = 0;
  const agent = {
    env: { CODEX_THREAD_ID: id, CODEX_HOME: home }, asked, socket,
    // what a listener is told of a running command: all it printed so far, or as an older Codex, nothing
    tells: { sofar: all => all },
    unsaved() { saved = false; return () => { saved = true; }; },
    joined: () => [...clients].some(ws => ws.joined.has(id)),
    helper(child) { threads.set(child, id); tell(id, 'item/completed', { item: { type: 'collabAgentToolCall', id: 'call_launch', tool: 'spawnAgent', receiverThreadId: child } }); for (const ws of clients) ws.send(JSON.stringify({ method: 'thread/started', params: { thread: { id: child } } })); },
    ask() { for (const ws of clients) ws.send(JSON.stringify({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId: id, itemId: 'call_9' } })); },
    run(cmd, { thread = id, cwd = '/work/orbit' } = {}) {
      const item = { type: 'commandExecution', id: 'call_c' + ++n, command: `/bin/bash -lc '${cmd}'`, commandActions: [{ type: 'unknown', command: cmd }], cwd, startedAtMs: Date.now() };
      let all = '';
      const now = [thread, () => ({ ...item, aggregatedOutput: agent.tells.sofar(all) })];
      running.add(now);
      tell(thread, 'item/started', { item });
      return {
        call: item.id,
        write(text, { silent = false } = {}) { all += text; if (!silent) tell(thread, 'item/commandExecution/outputDelta', { itemId: item.id, delta: text, emittedAtMs: Date.now() }); },
        end(code = 0) { running.delete(now); tell(thread, 'item/completed', { item: { ...item, aggregatedOutput: all, exitCode: code, durationMs: Date.now() - item.startedAtMs }, completedAtMs: Date.now() }); },
      };
    },
    close() { for (const ws of clients) ws.terminate(); wss.close(); server.close(); },
  };  return agent;
}
