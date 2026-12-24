// Which pages the commands of each agent name, so a tab can be given to the agent that opened it: addresses in the
// command, and in a script it runs that an agent of this task wrote. Read at Stop, never stored.
import { plainPage } from '../extension/core/task-agents.js';
import { parse } from './aside-chat.mjs';

const MAX_PAGES = 100;
const pagesIn = text => [...new Set((String(text).slice(0, 262144).match(/https?:\/\/[^\s'"`<>|;,)\\]+/g) || []).map(plainPage).filter(Boolean))].slice(0, MAX_PAGES);
const base = file => String(file).split(/[\\/]/).at(-1);
const shell = args => args.cmd ?? (Array.isArray(args.command) ? args.command.join(' ') : args.command);

function* callsOf(kind, row) {
  if (kind === 'claude') {
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) for (const p of row.message.content) if (p?.type === 'tool_use') yield { id: p.id, args: p.input || {} };
  } else if (row.type === 'response_item') {
    const p = row.payload;
    if (p?.type === 'function_call') yield { id: p.call_id, args: parse(p.arguments) || {} };
    if (p?.type === 'custom_tool_call' && typeof p.input === 'string') yield { id: p.call_id, args: { patch: p.input } };
  }
}

// What a call wrote into files: [[name, text]].
function written({ file_path, content, new_string, patch }, command) {
  if (typeof file_path === 'string') return [[base(file_path), content ?? new_string ?? '']];
  if (patch) return patch.split(/^\*\*\* (?:Add|Update) File: /m).slice(1).map(s => [base(s.split(/\r?\n/, 1)[0]), s]);
  // a page's own > in a text a command writes looks like a file too: those names are never run
  return command ? [...new Set([...command.matchAll(/(?:>|\btee\s+(?:-a\s+)?)\s*["']?([^\s"'|;&<>]+\.\w{1,8})(?=["'\s;&|)]|$)/g)].map(m => base(m[1])))].slice(0, 20).map(name => [name, command]) : [];
}

// agents: [{ id, rows, events }] of one task -> [{ id, from, to, pages }], to: null while it runs or in the background.
export function pageUses(kind, agents) {
  const calls = [], files = new Map();
  for (const agent of agents) {
    const times = new Map(agent.events.filter(e => e.id).map(e => [e.id, e]));
    for (const row of agent.rows) {
      const at = Date.parse(row.timestamp);
      if (at) for (const { id, args } of callsOf(kind, row)) {
        const command = shell(args), e = times.get(id);
        for (const [name, text] of written(args, typeof command === 'string' ? command : '')) files.set(name, [...files.get(name) || [], { at, pages: pagesIn(text) }]);
        if (typeof command === 'string' || typeof args.url === 'string') calls.push({ id: agent.id, from: at, to: e?.background ? null : e?.endedAt ?? null, command: command || '', url: args.url || '' });
      }
    }
  }
  return calls.map(({ command, url, ...call }) => {
    const names = new Set(command.match(/(?<![\w.-])[\w.-]+\.\w{1,8}\b/g) || []);
    return { ...call, pages: [...new Set([...pagesIn(command), ...pagesIn(url), ...[...names].flatMap(n => (files.get(n) || []).filter(f => f.at <= call.from).flatMap(f => f.pages))])] };
  }).filter(c => c.pages.length);
}
