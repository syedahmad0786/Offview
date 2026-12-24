import { parse, textOf } from './aside-chat.mjs';
import { teamSaid, toldAgain } from './coding-team.mjs';
import { callToken, fileSource, pageSource, searchSource, shortLine, terminalText, TOOL_NAME } from './task-text.mjs';

const codexShell = new Set(['exec_command', 'shell_command', 'shell']);
const terminal = new Set(['Bash', 'PowerShell', ...codexShell]);
const questions = new Set(['AskUserQuestion', 'request_user_input', 'request_user_input_async']);
const denials = new Set(['user-rejected', 'permission-rule', 'automode-blocked']);
const reader = /(?:^|[\s;|&])(?:cat|bat|head|tail|less|more|sed|awk|rg|grep|Get-Content|gc|type|Select-String|curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b|(?:readFile|read_text|read_bytes|\.read\(|\.innerHTML|\.outerHTML)/i;
const commandOf = args => typeof args.cmd === 'string' ? args.cmd : typeof args.command === 'string' ? args.command :
  Array.isArray(args.command) && args.command.every(s => typeof s === 'string') ? args.command.at(-1) : '';
const terminalLine = s => terminalText(s).replace(/(^|[\s"'=])(?:[.\w-]+(?:\/|\\(?![nrt]\b)))+[.\w-]+/g, '$1[local file]');

function cliCall(command) {
  if (!command || !/offview/i.test(command) || /[;|<>\r\n]|&&/.test(command)) return;
  const words = [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
  if (words[0] === '&') words.shift();
  if (words[0] === 'env') words.shift();
  let key, verb;
  while (/^\w+=/.test(words[0])) {
    const assignment = words.shift();
    if (assignment.startsWith('OFFVIEW_SESSION_KEY=')) key = assignment.slice('OFFVIEW_SESSION_KEY='.length);
  }
  const base = word => word?.split(/[\\/]/).at(-1);
  if (/^(node|npx)(?:\.exe|\.cmd)?$/i.test(base(words[0]))) {
    words.shift();
    if (words[0] === '-y' || words[0] === '--yes') words.shift();
  }
  if (!/^offview(?:\.mjs|\.cmd|\.exe|@[a-z0-9.-]+)?$/i.test(base(words.shift()))) return;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--session-key') key = words[++i];
    else if (w.startsWith('--session-key=')) key = w.slice('--session-key='.length);
    else if (['--agent', '--timeout', '--dir', '--out'].includes(w)) i++;
    else if (!verb && !w.startsWith('-')) verb = w;
  }
  return { verb: verb === 'record' ? 'start' : verb === 'save' ? 'stop' : verb, key };
}

// The simple commands of a longer one: a chain, a pipe, a script of several lines, what $( ) runs. Only good enough to
// find which program is called: a name in quotes that holds one of these signs is cut there too.
function simple(command) {
  const out = [];
  let piece = '', quote = '';
  for (const c of command.replace(/\\\r?\n/g, ' ').replace(/"\$\(/g, '$(').replace(/\)"/g, ')')) {
    if (quote ? c === quote : c === '"' || c === "'") quote = quote ? '' : c;
    if (!quote && /[;|&\r\n(){}`]/.test(c)) { out.push(piece); piece = ''; } else piece += c;
  }
  return [...out, piece].map(p => p.replace(/\s\d?>.*$/, '').trim()).filter(Boolean);
}
const BEFORE = /^(?:(?:then|do|else|if|time|exec|command|nohup|sudo|export|env|\$)\s+|(?:timeout|gtimeout)\s+\S+\s+|\$?[\w:]+\s+=\s+|!\s*)/;
const RUNS = /^(?:(?:\S*[\\/])?(?:ba|z|da|k)?sh|(?:\S*[\\/])?(?:powershell|pwsh|cmd)(?:\.exe)?)\s(?:.*?\s)??(?:-\w*c|-Command|\/c)\s+(["'])([^]*)\1$/i;
const RUNNER = /^((?:\w+=\S*\s+)*)(?:\S*[\\/])?(?:(?:npx|bunx|bun|node)(?:\.exe|\.cmd)?|(?:pnpm|yarn)\s+(?:dlx|exec)|npm\s+(?:exec|x))\s+(?:-\S+\s+)*/i;
// Every program a command calls, with what follows it: what a shell is given with -c counts as part of the command.
function* called(command, depth = 0) {
  for (let piece of simple(command)) {
    const inner = RUNS.exec(piece);
    if (inner) { if (depth < 2) yield* called(inner[2], depth + 1); continue; }
    while (BEFORE.test(piece)) piece = piece.replace(BEFORE, '');
    piece = piece.replace(/\b(\w+)=(["'])([^"'\s]*)\2/g, '$1=$3').replace(/^(?:(?!OFFVIEW_SESSION_KEY=)\w+=(?:"[^"]*"|'[^']*'|[^\s"'])*\s+)+/, '');
    yield piece.replace(RUNNER, '$1');
  }
}
// A start inside a longer command, as { verb, key }.
function startIn(command) {
  if (/offview/i.test(command)) for (const piece of called(command)) {
    const call = cliCall(piece);
    if (call?.verb === 'start') return call;
  }
}
// Another agent's program: what it starts belongs to its own session, though it inherits this one's ID.
const AGENT = /^(?:claude|claude-code|codex|grok|gemini|gemini-cli|agy|cursor-agent|copilot|opencode|aider|qwen|goose|amp|droid|crush)$/i;
function runsAgent(command) {
  for (const piece of called(command)) {
    const program = piece.split(/\s/, 1)[0].replace(/["']/g, '').split(/[\\/]/).at(-1);
    if (AGENT.test(program.replace(/(?:\.exe|\.cmd|\.js|\.mjs|@[\w.-]+)$/i, ''))) return true;
  }
  return false;
}
const BACKGROUND = /(?:^|[^&>])&\s*(?:$|[\r\n;)])|\b(?:nohup|setsid|start-process|start-job)\b/i;

function tool(at, name, args, id, extra = {}) {
  if (typeof name !== 'string' || !TOOL_NAME.test(name)) return;
  let command = terminal.has(name) ? commandOf(args) : '';
  const offview = /^(?:mcp__offview__)?offview_(.+)$/.exec(name);
  const control = offview ? { verb: offview[1], key: args.sessionKey } : cliCall(command) || startIn(command);
  const shell = terminal.has(name) && { shell: true, ...(runsAgent(command) && { agent: true }),
    ...((args.run_in_background === true || BACKGROUND.test(command)) && { background: true }) };   // what coding-record.mjs looks for a start in
  if (control) return { at, control, id, uuid: extra.uuid, ...shell };
  if (/OFFVIEW_SESSION_KEY|--session-key\b|<<|(?:^|\s)apply_patch\b/i.test(command)) command = '';
  let source;
  const op = name.split('__').at(-1);
  if (['Read', 'read_file'].includes(op)) source = fileSource(args.file_path || args.path);
  else if (['WebFetch', 'web_fetch', 'open_url', 'navigate', 'fetch_url'].includes(op)) source = pageSource(args.url);
  else if (['WebSearch', 'web_search', 'search_web'].includes(op)) source = searchSource(args.query);
  const skill = name === 'Skill' && shortLine(args.skill);
  const call = callToken(id);
  const trace = { tool: name, ...(call && { call }), ...(skill && { skill }), ...(source && { sources: [source] }) };
  if (questions.has(name)) return { at, id, kind: 'question', text: 'Asked a question', trace, ...extra };
  const text = skill ? `Used ${skill} skill` : command && terminalLine(shortLine(args.description)) || `Used ${name}`;
  return { at, id, kind: 'action', text, trace, ...(command && { command }), ...shell, ...extra };
}

function* claude(row, at, edits) {
  const m = row.message, order = row.type === 'user' && row.isMeta && toldAgain(row);
  if (order) yield { at, kind: 'instruction', text: order };
  if (!m || row.isSidechain || row.isMeta || row.turnCompanion || row.isCompactSummary || row.agentId || row.type !== m.role) return;
  const blocks = Array.isArray(m.content) ? m.content : [];
  if (row.type === 'user') {
    const results = blocks.filter(p => p?.type === 'tool_result');
    const refused = results.length === 1 && (denials.has(row.toolDenialKind) ||
      row.toolDenialKind == null && row.toolUseResult === 'User rejected tool use');
    for (const r of results) {
      if (r.is_error != null && typeof r.is_error !== 'boolean') continue;
      const details = r.is_error ? { outcome: refused ? 'refused' : 'error' } : { output: textOf(r.content), succeeded: r.is_error === false };
      if (edits && results.length === 1 && (r.is_error === undefined || r.is_error === false) && row.toolDenialKind == null &&
          (row.sourceToolUseID == null || row.sourceToolUseID === r.tool_use_id)) details.receipt = row.toolUseResult;
      yield { at, result: r.tool_use_id, uuid: row.sourceToolAssistantUUID, ...details };
    }
    if (!results.length && !row.sourceToolUseID) {
      const text = textOf(m.content);
      if (/<command-name>\/clear</.test(text)) yield { at, end: true, cleared: true };
      const said = teamSaid(text, row.helper);
      if (said) for (const e of said) yield { at, ...e };
      else if (text && !/^<(?:command-name|local-command-|tool-use-|system-reminder|task-notification)/.test(text)) yield { at, kind: 'instruction', text };
    }
  } else if (row.type === 'assistant') {
    for (const p of blocks) {
      if (p?.type === 'text') yield { at, text: p.text, ...(m.stop_reason === 'end_turn' && { kind: 'result' }) };
      if (p?.type === 'thinking' && !p.redacted) yield { at, kind: 'thinking', text: p.thinking };
      if (p?.name === 'SubagentHandback' && typeof p.input?.message === 'string') yield { at, text: p.input.message, kind: 'result' };   // how a helper reports in auto mode
      else if (row.helper && p?.name === 'SendMessage' && typeof p.input?.message === 'string') {   // how a teammate reports, and speaks to another one
        const to = shortLine(p.input.to);
        yield to === 'team-lead' ? { at, text: p.input.message, kind: 'result' } : { at, text: `To ${to}: ${p.input.message}` };
      }
      else if (p?.type === 'tool_use') {
        const helps = p.name === 'Agent' || p.name === 'Task', mate = (helps || p.name === 'SendMessage') && shortLine(helps ? p.input?.name : p.input?.to);
        const title = helps && shortLine([p.input?.name, p.input?.description].filter(s => typeof s === 'string' && s.trim()).join(': '));   // the helper's name
        const call = tool(at, p.name, p.input || {}, p.id, { uuid: row.uuid, ...(title && { title }), ...(mate && { mate }),
          ...(mate && !helps && typeof p.input.message === 'string' && { letter: p.input.message, ...(!/^a[0-9a-f]{16}$/.test(mate) && { text: `Wrote to ${mate}` }) }) });
        if (edits && call?.trace?.call && (p.name === 'Edit' || p.name === 'Write')) edits.set(call, { input: p });
        yield call;
      }
    }
  }
}

// The answer of a start command, also where the shell or other commands wrote before or after it.
function startAnswer(output) {
  const whole = parse(output);
  if (whole) return whole;
  for (let from = output.indexOf('{'), n = 0; from >= 0 && n < 50; from = output.indexOf('{', from + 1), n++) {
    let depth = 0, quoted = false;
    for (let i = from; i < output.length; i++) {
      const c = output[i];
      if (quoted) { if (c === '\\') i++; else if (c === '"') quoted = false; continue; }
      if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && !--depth) {
        const answer = parse(output.slice(from, i + 1));
        if (answer?.recording === true) return answer;
        break;
      }
    }
  }
  return null;
}

const nonzero = code => Number.isSafeInteger(code) && code !== 0;
const truncated = /^(?:Warning: truncated output \(original token count: \d+\)\r?\n)?(?:Total output lines: \d+\r?\n\r?\n)?/;
const execHeader = /^(?:Chunk ID: [^\r\n]+\r?\n)?Wall time: \d+(?:\.\d+)? seconds\r?\nProcess exited with code (-?\d+)\r?\n(?:Original token count: \d+\r?\n)?Output:/;
const shellHeader = /^Exit code: (-?\d+)\r?\nWall time: \d+(?:\.\d+)? seconds\r?\nOutput:/;
function codexOutput(output) {
  const text = Array.isArray(output) ? output.filter(p => p?.type === 'input_text').map(p => p.text).join('\n') : output;
  if (typeof text !== 'string') return { output: '' };
  const header = execHeader.exec(text.replace(truncated, '')) || shellHeader.exec(text);
  if (header && nonzero(Number(header[1]))) return { outcome: 'error', shell: true };
  return { succeeded: header?.[1] === '0', output: text.replace(/^(?:Chunk ID: [^\n]+\n)?Wall time:[^\n]*\n(?:[^\n]*\n){0,5}?Output:\s*/, '') };
}

function* codex(row, at, edits) {
  const p = row.payload;
  if (!p) return;
  if (row.type === 'event_msg') {
    const item = p.type === 'item_completed' && p.item;
    if (item?.type === 'UserMessage') yield { at, kind: 'instruction', text: textOf(item.content) };
    if (p.type === 'user_message') yield { at, kind: 'instruction', text: p.message };
    if (p.type === 'task_complete' || p.type === 'turn_aborted') yield { at, end: true };
    if (item?.type === 'CommandExecution' && Array.isArray(item.parsed_cmd)) {
      const reads = item.parsed_cmd.filter(c => c?.type === 'read');
      if (reads.length) yield { at, read: item.id, sources: reads.map(c => fileSource(c.path)).filter(Boolean) };
    }
    const shell = item?.type === 'CommandExecution' || p.type === 'exec_command_end';
    if (shell || ['FileChange', 'McpToolCall', 'DynamicToolCall'].includes(item?.type)) {
      const { status, exit_code } = item || p;
      const time = Number.isSafeInteger(p.completed_at_ms) && p.completed_at_ms > 0 ? p.completed_at_ms : at;
      if (edits && item?.type === 'FileChange' && status === 'completed') yield { at: time, result: item.id, receipt: item };
      if (status === 'declined' || status === 'failed' || shell && nonzero(exit_code)) {
        yield { at: time, result: item ? item.id : p.call_id, outcome: status === 'declined' ? 'refused' : 'error', shell };
      } else if (shell && exit_code === 0) yield { at, passed: item ? item.id : p.call_id };
    }
    return;
  }
  if (row.type !== 'response_item') return;
  if (p.type === 'message' && Array.isArray(p.content)) {
    const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
    for (const [i, part] of p.content.entries()) {
      if (p.role === 'assistant' && part?.type === 'output_text') yield { at, text: part.text, ...(p.phase === 'final_answer' && { kind: 'result' }) };
      if (p.role === 'user' && kinds?.[i] === 'skills.selected_skill_instructions' && part?.type === 'input_text') {
        const match = /^<skill>\s*<name>([^<\n]+)<\/name>\s*<path>([^<\n]+)<\/path>/.exec(part.text);
        const skill = match && shortLine(match[1]);
        if (skill) yield { at, kind: 'action', text: `Used ${skill} skill`, trace: { skill }, selected: true };
      }
    }
  } else if (p.type === 'reasoning' && Array.isArray(p.summary)) {
    for (const s of p.summary) if (s?.type === 'summary_text') yield { at, kind: 'thinking', text: s.text };
  } else if (p.type === 'function_call') {
    const name = p.namespace ? `${p.namespace}__${p.name}` : p.name;
    yield tool(at, name, parse(p.arguments) || {}, p.call_id);
  } else if (p.type === 'function_call_output') {
    yield { at, result: p.call_id, ...codexOutput(p.output) };
  } else if (p.type === 'custom_tool_call') {
    const call = tool(at, p.name, {}, p.call_id);
    if (edits && call?.trace?.call && !p.namespace && p.name === 'apply_patch' && p.status === 'completed') edits.set(call, { input: p });
    yield call;
  } else if (p.type === 'web_search_call') {
    const a = p.action || {};
    const sources = a.type === 'search' ? [...new Set([a.query, ...(Array.isArray(a.queries) ? a.queries.slice(0, 16) : [])])].map(searchSource) :
      ['open_page', 'find'].includes(a.type) ? [pageSource(a.url)] : [];
    const event = tool(at, 'web_search', {}, p.id);
    if (sources.some(Boolean)) event.trace.sources = sources.filter(Boolean).slice(0, 16);
    yield event;
  }
}

export function codingEvents(kind, rows, edits, usage) {
  const events = [], calls = new Map(), problems = new Map();
  if (usage) usage.calls = calls;
  for (const row of rows) {
    const at = typeof row?.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    const linked = usage && [];
    if (usage) usage.rows.push({ row, at, linked });
    if (!Number.isFinite(at)) continue;
    for (const e of kind === 'claude' ? claude(row, at, edits) : codex(row, at, edits)) {
      if (!e) continue;
      if (e.id) calls.set(e.id, calls.has(e.id) ? null : e);
      if (e.passed) {
        const call = calls.get(e.passed);
        if (call?.command && e.at >= call.at) call.succeeded = true;
      } else if (e.read) {
        const call = calls.get(e.read);
        if (call?.command) {
          call.fileRead = true;
          if (e.sources.length) call.trace.sources = e.sources.slice(0, 16);
        }
      } else if (e.result) {
        const call = calls.get(e.result);
        if (!call || call.uuid && e.uuid && e.uuid !== call.uuid) continue;
        if (usage && kind === 'claude') linked.push(e);
        call.endedAt ??= at;
        const edit = edits?.get(call);
        if (edit) {
          if (edit.receipt || !e.receipt || e.at < call.at || e.uuid != null && e.uuid !== call.uuid) edits.delete(call);
          else { edit.receipt = e.receipt; edit.at = e.at; }
        }
        if (kind === 'codex' && e.receipt) continue;
        if (call.shell && typeof e.output === 'string') {
          call.secrets = e.output.match(/\b[a-f0-9]{64}\b/gi) || [];   // where this was the start: its token, also of an answer that was cut
          if (/^Process running with session ID/m.test(e.output)) call.background = true;
        }
        if (call.control) {
          if (call.control.verb !== 'start') continue;
          if (e.outcome) call.failed = true;
          else {
            call.response = startAnswer(e.output);
          }
          continue;
        }
        if (e.outcome) {
          if (!call.trace?.call || e.at < call.at || e.shell && !codexShell.has(call.trace.tool)) continue;
          const prior = problems.get(e.result);
          if (prior && (prior.outcome === e.outcome ? prior.at <= e.at : prior.outcome === 'refused')) continue;
          problems.set(e.result, e);
          events.push(e);
        } else if (call.command && !call.fileRead && !reader.test(call.command)) {
          events.push({ at, kind: 'output', text: terminalLine(e.output), result: e.result, succeeded: e.succeeded, trace: { call: call.trace.call } });
        }
      } else if (e.control || e.end || typeof e.text === 'string' && e.text.trim()) {
        linked?.push(e);
        events.push(e);
        if (e.command) events.push({ at, kind: 'command', text: terminalLine(e.command), trace: { call: e.trace.call } });
      }
    }
  }
  let from = -Infinity;
  return events.flatMap(e => {
    if (edits && e.id && calls.get(e.id) !== e) edits.delete(e);
    if (e.response?.recording === true && e.response.reused === false && Number.isSafeInteger(e.response.startedAt)) from = e.response.startedAt;
    else if (e.response?.recording === true && e.response.browser === 'agent') from = e.at;
    if (!e.result) return e;
    const call = calls.get(e.result), problem = problems.get(e.result);
    if (!problem) {
      if (call?.fileRead) return [];
      if (call?.succeeded || e.succeeded) e.trace.succeeded = true;
      return e;
    }
    if (!call || call.at < from || e !== problem) return [];
    return { at: e.at, kind: 'action', text: e.outcome === 'refused' ? 'Refused' : 'Error', trace: { outcome: e.outcome, call: call.trace.call } };
  });
}
