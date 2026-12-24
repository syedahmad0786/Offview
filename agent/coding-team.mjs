// Claude Code's agent teams: a helper with a name of its own (a teammate) that lives on after its first task and is
// spoken to by messages. Its log lies beside the other helpers' and does not name the call that launched it.
import { parse, textOf } from './aside-chat.mjs';

export const SPAWNED = new Set(['completed', 'async_launched', 'teammate_spawned']);
const ID = /^[a-zA-Z0-9_-]{1,64}$/;

// A later message to an ordinary helper: a row of the program's own, with these words around it.
export function toldAgain(row) {
  if (row.helper && row.origin?.kind === 'coordinator') return /^The coordinator sent a message[^\n]*:\n([^]*?)(?:\n\nAddress this before completing your current task\.)?$/.exec(textOf(row.message?.content))?.[1];
}

// What a user row that agents wrote says, as events; undefined: a person wrote it. In a helper's log such a message is
// what it was told, by the main agent or by another teammate. In the main one it is no request of the person: what a
// helper said there is in its own log, and a new turn begins.
export function teamSaid(text, helper) {
  if (!/^(?:Another Claude session sent a message:\s*)?<(?:teammate|agent)-message[\s>]/.test(text)) return;
  if (!helper) return [{ end: true }];
  return [...text.matchAll(/<(teammate|agent)-message\b([^>]*)>\n?([^]*?)\n?<\/\1-message>/g)].flatMap(([, , head, body]) => {
    const notice = /^\s*\{/.test(body) && parse(body), by = /\bteammate_id="([^"]{1,200})"/.exec(head)?.[1];
    // the program's own notices (idle, shut down) are no words; a task handed over is
    const words = !notice?.type ? body : notice.type === 'task_assignment' ? [notice.subject, notice.description].filter(s => typeof s === 'string').join('\n') : '';
    return words.trim() ? [{ kind: 'instruction', text: by && by !== 'team-lead' ? `From ${by}: ${words}` : words, ...(by && by !== 'team-lead' && { mate: by }) }] : [];
  });
}

// Where a helper heard that message, or -1. Older letters can still wait for a busy one, so its words decide, and of two
// with the same words the later one: rather too little than something of an earlier task.
export function heardAt(events, call) {
  const plain = s => s.replace(/&(lt|gt|quot|amp);/g, (_, n) => ({ lt: '<', gt: '>', quot: '"', amp: '&' })[n]).replace(/\s+/g, ' ').trim();
  return call.letter ? events.findLastIndex(e => e.kind === 'instruction' && !e.mate && e.at >= call.at && plain(e.text) === plain(call.letter)) : -1;
}

// Helpers launched earlier that a message of these events woke again: { child, call, launch, name }, call: the message.
// What they did before it reached them belongs to an earlier task.
export function woken(rows, events, to) {
  const sent = events.filter(e => e.letter && e.mate && e.at <= to);
  if (!sent.length) return [];
  const launched = [], names = new Map();
  for (const row of rows) {
    const r = row.toolUseResult, at = Date.parse(row.timestamp);
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) for (const p of row.message.content) if (p?.name === 'Agent' && typeof p.input?.name === 'string') names.set(p.id, p.input.name);
    const [result, more] = row.type === 'user' && SPAWNED.has(r?.status) && Array.isArray(row.message?.content) ? row.message.content.filter(p => p?.type === 'tool_result') : [];
    if (result && !more && !result.is_error && ID.test(r.agentId)) launched.push({ at, child: r.agentId, launch: result.tool_use_id, name: r.name ?? names.get(result.tool_use_id) });
  }
  const out = new Map();
  for (const call of sent) {
    const found = launched.filter(l => l.at <= call.at && (l.child === call.mate || typeof l.name === 'string' && l.name === call.mate)).at(-1);
    if (found && !out.has(found.child)) out.set(found.child, { ...found, call });
  }
  return [...out.values()];
}
