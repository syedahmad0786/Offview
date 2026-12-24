// The task chat from Aside (docs/CONVERSATION.md, "Aside: import the task chat"). Aside, a Chromium agent browser,
// writes every task's chat while it runs to its own SQLite file, ~/.aside/u/0/bayside.sqlite (Windows:
// %USERPROFILE%\.aside\u\0\bayside.sqlite), table bayside_events(session, seq, epoch, at, kind, body). That file is
// internal to Aside and undocumented: this reader was written against Aside 2.26.1211.747 (CLI 2.26.1206.512), checks
// the columns it needs before reading, and answers { ok: false, code, reason } instead of throwing when anything does
// not match, so an Aside update can stop it from finding the chat but never break a recording.
//
// Used only by the person's import (agent/aside-import.mjs): the bridge lists the tasks of the recording's window
// from metadata alone, and reads one task's rows only after the person chose it in the bridge's own window. The file
// is opened read-only (node:sqlite, loaded on demand so a Node without it fails soft) and never copied; nothing goes
// over the network. Kept: the person's messages, the agent's replies and the names of the tools it used. Dropped:
// thinking, tool arguments and code, tool results, every system message (agent_peers, site_skill, memory_recall,
// tab_lifecycle, ...) and every other session.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { chatText, CHAT_PER_RECORDING } from '../extension/core/conversation.js';

export const ASIDE_TESTED = '2.26.1211.747';
export const ASIDE_SESSION = /^[A-Za-z0-9_-]{6,64}$/;
const COLUMNS = ['session', 'seq', 'at', 'kind', 'body'];
export const MAX_EVENTS = 50000;            // events of the window read at most
export const MAX_BYTES = 800 * 1024;        // serialized messages; the reply stays under the native port's 1 MB per message
const TOOL = /^[A-Za-z0-9_.:-]{1,64}$/;

export function asideDbPath(env = process.env) {
  if (env.OFFVIEW_ASIDE_DB) return path.resolve(env.OFFVIEW_ASIDE_DB);
  return path.join(os.homedir(), '.aside', 'u', '0', 'bayside.sqlite');
}

// Every account of Aside on this computer (u/0, u/1, ...), the usual one first.
export function asideDbPaths(env = process.env) {
  const first = asideDbPath(env);
  if (env.OFFVIEW_ASIDE_DB) return [first];
  const root = path.join(os.homedir(), '.aside', 'u');
  let names = [];
  try { names = fs.readdirSync(root).filter(n => /^\d{1,3}$/.test(n)).sort((a, b) => a - b); } catch { /* not installed */ }
  return [...new Set([first, ...names.map(n => path.join(root, n, 'bayside.sqlite'))])].filter((f, i) => !i || fs.existsSync(f));
}

const fail = (code, reason) => ({ ok: false, code, reason, messages: [] });
export const parse = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch (e) { return null; } };
export const cap = chatText;
// Only the parts of type text; thinking, tool calls, tool results and images are never read.
export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
}
export function toolsOf(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((p) => p && p.type === 'toolCall' && typeof p.name === 'string' && TOOL.test(p.name)).map((p) => p.name);
}
// The person's own message from an input event: role "user" only (system-message inputs such as tab_lifecycle are
// Aside talking to the model); the event's context and after lists are never read.
export function personText(body) {
  const m = body && body.message;
  if (!m || m.role !== 'user') return '';
  const text = textOf(m.content);
  return text.trim() ? text : '';
}
const ATTACHED = /image|file|document|audio|video|attachment/i;
function attachedLine(content) {
  if (!Array.isArray(content)) return '';
  const types = content.map(p => typeof p?.type === 'string' && p.type !== 'text' && ATTACHED.test(p.type) ? p.type : '').filter(Boolean);
  const images = types.filter(t => /image/i.test(t)).length, files = types.length - images;
  const said = [images && `${images} ${images === 1 ? 'image' : 'images'}`, files && `${files} ${files === 1 ? 'file' : 'files'}`].filter(Boolean);
  return said.length ? `[${said.join(' and ')} attached]` : '';
}
// The same for a recording, with what was attached counted (never read), so a message with a picture does not look
// like one without.
export function personSaid(body) {
  const text = personText(body), attached = body?.message?.role === 'user' ? attachedLine(body.message.content) : '';
  return text && attached ? text + '\n' + attached : text || attached;
}
const used = (counts) => 'Used ' + [...counts].map(([name, n]) => (n > 1 ? name + ' (' + n + '×)' : name)).join(', ');

// Events (rows of { seq, at, kind, body }) in order -> [{ role, text, at, kind? }]. Pure: exported for tests.
export function asideMessages(events) {
  const out = [];
  let tools = null;   // consecutive assistant messages that only used tools, merged into one "Used ..." message
  const flush = () => { if (tools) { out.push({ role: 'agent', text: used(tools.counts), at: tools.at, kind: 'action' }); tools = null; } };
  for (const e of events) {
    const at = Number(e.at);
    if (!Number.isFinite(at)) continue;
    const body = parse(e.body);
    if (!body) continue;
    if (e.kind === 'input') {
      const text = personText(body);
      if (!text) continue;
      flush();
      out.push({ role: 'person', text: cap(text), at, kind: 'instruction' });
    } else if (e.kind === 'message') {
      const m = body.message;
      if (!m || m.role !== 'assistant') continue;   // toolResult and anything else: not the conversation
      const text = textOf(m.content);
      if (text.trim()) { flush(); out.push({ role: 'agent', text: cap(text), at }); continue; }
      const names = toolsOf(m.content);
      if (!names.length) continue;
      tools ||= { at, counts: new Map() };
      for (const n of names) tools.counts.set(n, (tools.counts.get(n) || 0) + 1);
    }
  }
  flush();
  return out;
}

// Opens Aside's file read-only and checks the layout. -> { ok: true, db } or a failure. The caller closes db.
// sqlite: { DatabaseSync } for tests; else node:sqlite, loaded only when needed.
export async function openAsideDb({ dbPath = asideDbPath(), sqlite = null } = {}) {
  if (!fs.existsSync(dbPath)) return fail('no_file', 'Aside\'s task database was not found on this computer (is Aside installed for this user?).');
  let DatabaseSync;
  try { ({ DatabaseSync } = sqlite || await import('node:sqlite')); } catch (e) { DatabaseSync = null; }
  if (typeof DatabaseSync !== 'function') return fail('no_sqlite', 'The Node.js that runs the Offview bridge (' + process.version + ') has no built-in SQLite; Node 22.13 or later is needed.');
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(db.prepare('PRAGMA table_info(bayside_events)').all().map((c) => c.name));
    const missing = COLUMNS.filter((c) => !cols.has(c));
    if (missing.length) { db.close(); return fail('schema', 'Aside\'s task database does not have the layout Offview knows (tested with Aside ' + ASIDE_TESTED + '; missing: ' + (cols.size ? missing.join(', ') : 'the bayside_events table') + '). An Aside update may have changed it.'); }
    return { ok: true, db };
  } catch (e) {
    try { db && db.close(); } catch (x) { /* closed */ }
    return fail('error', 'Aside\'s task database could not be read (' + String(e && (e.code || e.message) || e).slice(0, 120) + '). An Aside update may have changed it.');
  }
}

export const MAX_TASKS = 50;
// The Aside tasks with chat inside [from, to]: metadata only (no body is read). -> { ok, tasks: [{ session, first,
// last, count, maxSeq }] } oldest first, or { ok: false, code: 'truncated' } past MAX_TASKS (nothing listed then).
export function listAsideTasks(db, { from, to }) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return fail('bad_request', 'The recording\'s start and end are not valid.');
  const rows = db.prepare("SELECT session, MIN(at) AS first, MAX(at) AS last, COUNT(*) AS count, MAX(seq) AS maxSeq FROM bayside_events WHERE kind IN ('input', 'message') AND at >= ? AND at <= ? GROUP BY session ORDER BY first LIMIT ?").all(from, to, MAX_TASKS + 1);
  if (rows.length > MAX_TASKS) return fail('truncated', 'More than ' + MAX_TASKS + ' Aside tasks wrote during this recording, so none is offered. Nothing was imported.');
  const tasks = rows.filter((r) => typeof r.session === 'string' && ASIDE_SESSION.test(r.session))
    .map((r) => ({ session: r.session, first: Number(r.first), last: Number(r.last), count: Number(r.count), maxSeq: Number(r.maxSeq) }));
  return { ok: true, tasks };
}

// One task's chat: its rows with seq <= maxSeq (frozen when it was offered) inside [from, to], plus, with before, the
// person's last message at or before from (the request that started the work, placed at the start).
// -> { ok, messages, truncated? }
export function readAsideTask(db, { session, from, to, maxSeq, before = false }) {
  if (typeof session !== 'string' || !ASIDE_SESSION.test(session)) return fail('bad_request', 'The Aside session id is not valid.');
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || !Number.isFinite(maxSeq)) return fail('bad_request', 'The recording\'s start and end are not valid.');
  const earlier = before ? db.prepare("SELECT seq, at, kind, body FROM bayside_events WHERE session = ? AND kind = 'input' AND at <= ? AND seq <= ? ORDER BY seq DESC LIMIT 50").all(session, from, maxSeq) : [];
  const request = earlier.find((e) => personText(parse(e.body)));
  const rows = db.prepare("SELECT seq, at, kind, body FROM bayside_events WHERE session = ? AND kind IN ('input', 'message') AND at >= ? AND at <= ? AND seq <= ? ORDER BY seq LIMIT ?").all(session, from, to, maxSeq, MAX_EVENTS);
  const events = request && !rows.some((e) => e.seq === request.seq) ? [request, ...rows] : rows;
  const all = asideMessages(events);
  const messages = [];
  let bytes = 0, truncated = all.length > CHAT_PER_RECORDING || rows.length >= MAX_EVENTS;
  for (const m of all.slice(0, CHAT_PER_RECORDING)) {
    bytes += Buffer.byteLength(JSON.stringify(m)) + 1;   // as the bridge sends it: quotes and backslashes escaped
    if (bytes > MAX_BYTES) { truncated = true; break; }
    messages.push(m);
  }
  return { ok: true, messages, ...(truncated ? { truncated: true } : {}) };
}
