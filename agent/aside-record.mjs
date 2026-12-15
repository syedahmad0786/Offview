// The Aside chat of a live recording (docs/CONVERSATION.md). At checkpoints and Stop on an opted-in recording, the
// extension sends the bridge { type: 'aside-record', id, from, to } on its own native port; socket clients
// (CLI, MCP, SDK) have no command that reaches this. The bridge then reads Aside's file read-only (agent/aside-chat.mjs)
// for the tasks inside [from, to] inclusive, or just the linked task and, at Stop, its verified helpers.
// An explicitly linked turn can also supply its own opening in detail mode.
// Legacy mode keeps the person's messages and the agent's text at their event's time, and the name of every tool the agent called
// (also when the same message has text), one message per call. Tool calls carry no time of their own: the calls of one
// message are spread evenly, in their order, from that message's time up to the task's next event (only its time is
// read), clipped to the recording's end. Each message carries task: 1, 2, ... in the order the tasks first wrote in
// the window, never a session id.
// Bounded: rows scanned, body characters parsed, messages and the reply's bytes. On overflow the newest messages are
// kept (the final answer survives) and truncated is set.
import path from 'node:path';
import { openAsideDb, listAsideTasks, asideDbPath, ASIDE_SESSION, parse, cap, textOf, toolsOf, personText, MAX_EVENTS, MAX_BYTES, MAX_TASKS } from './aside-chat.mjs';
import { CHAT_PER_RECORDING } from '../extension/core/conversation.js';
import { traceUsage } from '../extension/core/trace-facts.js';
import { TOOL_NAME, callToken, shortLine, terminalText, pageSource, fileSource, searchSource } from './task-text.mjs';

export const MAX_SPAN_MS = 7 * 24 * 3600 * 1000;   // longest window read
export const MAX_BODY = 1024 * 1024;               // characters of one event parsed at most
export const MAX_SCAN = 32 * 1024 * 1024;          // characters of all events parsed at most

const fail = (code, reason) => ({ ok: false, code, reason, messages: [] });

function callSpan(at, until, count) {
  if (count < 2) return 0;
  const end = typeof until === 'function' ? until() : until;
  if (end === null) return null;
  return Number.isFinite(end) && end > at ? end - at : 0;
}

// One event -> its messages in order (text, then one per tool call). until: when the task's next event happened
// (clipped by the caller); the calls are spread over [at, until). Pure: exported for tests.
export function recordMessages({ kind, body }, at, task, until = at) {
  const b = parse(body);
  if (!b) return [];
  if (kind === 'input') {
    const text = personText(b);
    return text ? [{ role: 'person', text: cap(text), at, kind: 'instruction', task }] : [];
  }
  if (kind !== 'message') return [];
  const m = b.message;
  if (!m || m.role !== 'assistant') return [];
  const out = [];
  const text = textOf(m.content).trim();
  if (text) out.push({ role: 'agent', text: cap(text), at, task });
  const names = toolsOf(m.content);
  const span = callSpan(at, until, names.length);
  for (const [k, name] of names.entries()) {
    if (k && span === null) break;
    out.push({ role: 'agent', text: 'Used ' + name, at: at + Math.floor(k * span / names.length), kind: 'action', task });
  }
  return out;
}

const args = (p) => p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments) ? p.arguments : {};
const PAGE_TOOLS = new Set(['navigate', 'open_url', 'web_fetch', 'fetch_url']);
const SEARCH_TOOLS = new Set(['web_search', 'search_web']);
function traceOf(p, a) {
  const call = callToken(p.id);
  let source = null;
  if (p.name === 'read_file') source = fileSource(a.path);
  else if (PAGE_TOOLS.has(p.name)) source = pageSource(a.url);
  else if (SEARCH_TOOLS.has(p.name)) source = searchSource(a.query);
  return { tool: p.name, ...(call ? { call } : {}), ...(source ? { sources: [source] } : {}) };
}

function responseUsage(out, m, seen, task) {
  const calls = out.filter(row => row.trace?.tool);
  const first = calls[0] || out.find(row => !row.kind);
  if (!first) return;
  const key = typeof m.responseId === 'string' && m.responseId && `${task}:${m.responseId}`;
  const tokens = m.usage?.totalTokens;
  const usage = traceUsage({ model: m.model, responseMs: m.durationMs,
    ...(Number.isSafeInteger(tokens) && tokens > 0 && !seen.has(key) && { tokens }) });
  if (!usage) return;
  if (calls.length > 1) usage.shared = true;
  if (key && usage.tokens) seen.add(key);
  first.trace = { ...first.trace, usage };
  for (const call of calls.slice(1)) call.trace.usage = traceUsage({ model: usage.model, shared: true });
}

export function detailMessages({ kind, body }, at, task, until = at, trace = false, linkCalls = false, { callIds, actor, seen, final } = {}) {
  const b = parse(body);
  if (!b) return [];
  if (kind === 'input') {
    const text = personText(b);
    return text ? [{ role: 'person', text: cap(text), at, kind: 'instruction', task }] : [];
  }
  if (kind !== 'message') return [];
  const m = b.message;
  if (m?.role === 'toolResult' && typeof m.toolCallId === 'string' && m.toolCallId) {
    const out = [];
    const call = trace && linkCalls && callToken(m.toolCallId);
    const skill = m.toolName === 'read_file' && shortLine(m.details?.skillName);
    if (skill) out.push({ role: 'agent', text: `Used ${skill} skill`, at, kind: 'action', task, ...(trace ? { trace: { skill, call: callToken(m.toolCallId) } } : {}) });
    if (m.toolName === 'bash' && !actor) {
      const text = terminalText(textOf(m.content));
      if (text) out.push({ role: 'agent', text, at, kind: 'output', task,
        ...(call && { trace: { call, ...(m.isError === false && { succeeded: true }) } }) });
    }
    if (m.isError === true && m.toolName !== 'write_todos') {
      const refused = /^(?:permission denied|(?:the )?user (?:denied|declined|rejected)\b)/i.test(textOf(m.content).trim());
      out.push({ role: 'agent', text: refused ? 'Refused' : 'Error', at, kind: 'action', task,
        ...(call && { trace: { call, outcome: refused ? 'refused' : 'error' } }) });
    }
    return out;
  }
  if (!m || m.role !== 'assistant') return [];
  const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
  if (!Array.isArray(content)) return [];
  const calls = content.filter((p) => p && p.type === 'toolCall' && typeof p.name === 'string' && TOOL_NAME.test(p.name)).length;
  const span = callSpan(at, until, calls);
  const out = [];
  let k = 0, now = at, said = [];
  const flush = () => { const t = said.join('\n').trim(); if (t) out.push({ role: 'agent', text: cap(t), at: now, task }); said = []; };
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string') { said.push(p.text); continue; }
    flush();
    if (p.type === 'thinking' && p.redacted !== true && typeof p.thinking === 'string' && p.thinking.trim()) {
      out.push({ role: 'agent', text: cap(p.thinking), at: now, kind: 'thinking', task });
    }
    if (p.type !== 'toolCall' || typeof p.name !== 'string' || !TOOL_NAME.test(p.name)) continue;
    if (k && span === null) break;
    now = at + Math.floor(k++ * span / calls);
    const a = args(p);
    if (callIds && p.name === 'subagent' && a.action === 'spawn') now = at;
    const first = out.length;
    const push = (kind, text) => { if (text) out.push({ role: 'agent', text, at: now, kind, task }); };
    if (p.name === 'bash') {
      push('action', shortLine(a.title));
      if (!actor || typeof a.command === 'string' && !/<<|[\r\n]|\bapply_patch\b/.test(a.command)) push('command', terminalText(a.command));
    } else if (p.name === 'ask_user' && typeof a.question === 'string') {
      push('question', cap(a.question));
    } else if (p.name === 'write_todos' && Array.isArray(a.todos)) {
      const items = a.todos.filter(t => typeof t?.content === 'string' && t.content.trim()).map(t => '- ' + t.content);
      push('checklist', cap(items.join('\n')));
    } else if (p.name !== 'read_file' && p.name !== 'write_todos') {
      push('action', (p.name === 'repl' && shortLine(a.title)) || 'Used ' + p.name);
    }
    if (!trace) continue;
    const facts = traceOf(p, a);
    if (callIds && facts.call) {
      const spawn = p.name === 'subagent' && a.action === 'spawn' && !callIds.has(facts.call);
      callIds.set(facts.call, spawn ? p.id : null);
    }
    if (out.length > first) {
      out[first].trace = facts;
      if (linkCalls && facts.call && out[first + 1]?.kind === 'command') out[first + 1].trace = { call: facts.call };
    } else out.push({ kind: 'trace', text: 'Used ' + p.name, role: 'agent', at: now, task, trace: facts });
  }
  flush();
  if (trace && seen) responseUsage(out, m, seen, task);
  if (final && (!m.stopReason || m.stopReason === 'stop')) {
    const reply = out.findLast(row => !row.kind);
    if (reply) reply.kind = 'result';
  }
  return out;
}

// The explicit task's own opening, stamped at Record (at: from, opening: true): the person's input that started the
// turn running at Record (the newest user input between the previous turn marker and that turn's turnStart), then the
// agent's visible intro of that same turn before Record (detail messages, up to the turn's next person input). Fail
// closed: nothing when the newest marker at or before from is not a turnStart, or that turn has no person input.
export const MAX_INTRO = 20;                       // intro events read at most
export const MAX_OPENING = 50;                     // opening messages kept at most
export const MAX_OPENING_BYTES = 128 * 1024;       // their serialized size at most
function openingOf(db, { session, from, trace = false, linkCalls, callIds }) {
  const marker = db.prepare("SELECT seq, kind FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT 1").get(session, from);
  if (!marker || marker.kind !== 'turnStart') return { messages: [], chars: 0 };
  const start = Number(marker.seq);
  const prev = db.prepare("SELECT MAX(seq) AS seq FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND seq < ?").get(session, start);
  const after = prev?.seq == null ? Number.MIN_SAFE_INTEGER : Number(prev.seq);
  const inputs = db.prepare("SELECT seq, at, length(body) AS len FROM bayside_events WHERE session = ? AND kind = 'input' AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT 50").all(session, after, start);
  const one = db.prepare('SELECT body FROM bayside_events WHERE session = ? AND seq = ?');
  let input = null, chars = 0;
  for (const r of inputs) {
    const len = Number(r.len) || 0;
    if (len > MAX_BODY || chars + len > MAX_SCAN) break;
    chars += len;
    const b = parse(one.get(session, r.seq)?.body);
    if (b?.message?.role === 'system-message') continue;
    if (b?.message?.role !== 'user') break;
    const text = personText(b);
    if (text && Number(r.at) < from) input = { m: { role: 'person', text: cap(text), at: from, kind: 'instruction', task: 1, opening: true }, seq: Number(r.seq), i: 0 };
    break;
  }
  if (!input) return { messages: [], chars };
  const out = [input];
  let truncated = false, bytes = Buffer.byteLength(JSON.stringify(input.m)) + 1;
  const rows = db.prepare("SELECT seq, kind, length(body) AS len FROM bayside_events WHERE session = ? AND kind IN ('input', 'message') AND seq > ? AND at < ? ORDER BY seq LIMIT ?").all(session, start, from, MAX_INTRO + 1);
  for (const [n, r] of rows.entries()) {
    if (n >= MAX_INTRO) { truncated = true; break; }
    const len = Number(r.len) || 0;
    if (len > MAX_BODY) { truncated = true; if (r.kind === 'input') break; continue; }
    if (chars + len > MAX_SCAN) { truncated = true; break; }
    chars += len;
    const b = one.get(session, r.seq)?.body;
    if (r.kind === 'input') { if (parse(b)?.message?.role !== 'system-message') break; continue; }
    let full = false;
    for (const [i, m] of detailMessages({ kind: 'message', body: b }, from, 1, from, trace, linkCalls, { callIds }).entries()) {
      const o = { ...m, opening: true }, size = Buffer.byteLength(JSON.stringify(o)) + 1;
      if (out.length >= MAX_OPENING || bytes + size > MAX_OPENING_BYTES) { full = true; break; }
      bytes += size;
      out.push({ m: o, seq: Number(r.seq), i });
    }
    if (full) { truncated = true; break; }
  }
  return { messages: out, truncated, chars, bytes };
}

export function validWindow(from, to) {
  return typeof from === 'number' && typeof to === 'number' && Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to >= from && to - from <= MAX_SPAN_MS;
}

// Every task's chat inside [from, to] -> { ok, messages (oldest first), truncated? }. Walks the window newest first
// by key (no body in the sort), reading each body by its key, and stops at the first budget it reaches.
const validSession = (session) => session == null || (typeof session === 'string' && ASIDE_SESSION.test(session));

function tasksOf(db, { from, to, session }) {
  if (session === undefined) {
    const list = listAsideTasks(db, { from, to });
    if (!list.ok) return list.code === 'truncated' ? fail('too_many', 'More than 50 Aside tasks wrote during this recording, so no chat was added.') : list;
    return { ok: true, tasks: list.tasks };
  }
  const row = db.prepare("SELECT COUNT(*) AS count, MAX(seq) AS maxSeq FROM bayside_events WHERE session = ? AND kind IN ('input', 'message') AND at >= ? AND at <= ?").get(session, from, to);
  return { ok: true, tasks: row && Number(row.count) > 0 ? [{ session, maxSeq: Number(row.maxSeq) }] : [] };
}

async function openState(dbPath, sqlite) {
  try {
    const { DatabaseSync } = sqlite || await import('node:sqlite');
    return new DatabaseSync(path.join(path.dirname(dbPath), 'state.db'), { readOnly: true });
  } catch { return null; }
}

function panelTasks(state, tasks) {
  try {
    const known = state.prepare(`SELECT 1 FROM sessions WHERE id = ? AND parent_id IS NOT NULL
      AND CASE WHEN json_valid(trigger) THEN json_extract(trigger, '$.type') END = 'subagent' LIMIT 1`);
    return tasks.filter(t => !known.get(t.session));
  } catch { return tasks; }
}

function helperSessions(state, parent, budget) {
  const spawns = new Map();
  for (const { trace, at, opening } of parent.messages) {
    if (opening && parent.introTruncated) continue;
    const id = trace?.tool === 'subagent' && parent.callIds.get(trace.call);
    if (id) spawns.set(id, { call: trace.call, at });
  }
  if (!spawns.size) return [];
  const rows = state.prepare(`SELECT s.id, length(s.trigger) AS len, CASE WHEN length(s.trigger) <= ? THEN s.trigger END AS cause
    FROM sessions s WHERE s.parent_id = ? LIMIT ?`);
  const children = new Map();
  for (const row of rows.iterate(MAX_BODY, parent.session, MAX_EVENTS - budget.rows + 1)) {
    if (++budget.rows > MAX_EVENTS || row.len > MAX_BODY || (budget.chars += row.len) > MAX_SCAN) return null;
    const trigger = parse(row.cause);
    if (trigger?.type !== 'subagent' || !spawns.has(trigger.toolCallId)) continue;
    const valid = typeof row.id === 'string' && ASIDE_SESSION.test(row.id) && !children.has(trigger.toolCallId);
    children.set(trigger.toolCallId, valid ? row.id : null);
  }
  const result = [];
  for (const [id, spawn] of spawns) {
    const session = children.get(id);
    if (session) result.push({ session, ...spawn });
  }
  return result;
}

function activeParent(state, child, parents) {
  if (!state || !child || !Array.isArray(parents) || !parents.length || parents.length > MAX_TASKS ||
      !parents.every(id => typeof id === 'string' && ASIDE_SESSION.test(id))) return false;
  const rows = state.prepare(`SELECT parent_id, CASE WHEN length(trigger) <= ? THEN trigger END AS cause
    FROM sessions WHERE id = ? AND parent_id IN (${parents.map(() => '?').join(',')}) LIMIT 2`).all(MAX_BODY, child, ...parents);
  const trigger = rows.length === 1 && parse(rows[0].cause);
  return trigger?.type === 'subagent' && typeof trigger.toolCallId === 'string' && !!trigger.toolCallId;
}

export function readAsideRecording(db, options, state = null) {
  const budget = { rows: 0, chars: 0, bytes: 0, count: 0 };
  const callIds = state && options.session ? new Map() : null;
  const root = readWindow(db, options, { state, callIds, budget });
  if (root.ok && !root.truncated && callIds?.size) readHelpers(db, options, state, root, callIds, budget);
  if (root.introTruncated) {
    root.windowTruncated = !!root.truncated;
    root.truncated = true;
  }
  return root;
}

function readHelpers(db, options, state, root, callIds, budget) {
  const parents = [{ session: options.session, stream: options.session, id: 1, messages: root.messages, introTruncated: root.introTruncated, callIds }];
  const seen = new Set([options.session]);
  try {
    const duplicate = state.prepare('SELECT 1 FROM sessions WHERE id = ? LIMIT 1 OFFSET 1');
    const exists = db.prepare('SELECT 1 FROM bayside_events WHERE session = ? LIMIT 1');
    for (const parent of parents) {
      if (root.truncated) break;
      const children = helperSessions(state, parent, budget);
      if (!children) { root.truncated = true; break; }
      for (const { session, call, at } of children) {
        if (seen.has(session) || duplicate.get(session)) continue;
        if (seen.size >= MAX_TASKS) { root.truncated = true; break; }
        seen.add(session);
        const actor = { id: parents.length + 1, parentId: parent.id, kind: 'aside', call };
        const callIds = new Map();
        const nested = `${parent.stream}/${session}`;
        const stream = exists.get(nested) ? nested : session;
        const child = readWindow(db, { ...options, session, from: at, opening: false }, { budget, actor, callIds, stream });
        if (child.messages.length) parents.push({ session, stream, id: actor.id, messages: child.messages, callIds });
        if (child.truncated) { root.truncated = true; break; }
      }
    }
  } catch { return; }
  if (parents.length > 1) root.messages = parents.flatMap(p => p.messages).sort((a, b) => a.at - b.at || a.task - b.task);
}

function readWindow(db, { from, to, session = undefined, since, detail = false, opening: withOpening = true, trace = false, linkCalls, usage }, { state, budget, actor, callIds, stream }) {
  session ??= undefined;
  if (!validWindow(from, to)) return fail('bad_request', 'The recording\'s start and end are not valid.');
  if (!validSession(session)) return fail('bad_request', 'The Aside session id is not valid.');
  if (actor) session = stream;
  const list = tasksOf(db, { from, to, session });
  if (!list.ok) return list;
  if (state && session === undefined) list.tasks = panelTasks(state, list.tasks);
  const checkpoint = Number.isFinite(since);
  const opening = detail && withOpening && session !== undefined && (!checkpoint || since <= from)
    ? openingOf(db, { session, from, trace: !!trace, linkCalls, callIds }) : { messages: [], chars: 0, bytes: 0 };
  budget.chars += opening.chars;
  budget.bytes += opening.bytes || 0;
  budget.count += opening.messages.length;
  const intro = opening.truncated ? { introTruncated: true } : {};
  if (!list.tasks.length) return { ok: true, messages: opening.messages.map((f) => f.m), ...intro };
  if (checkpoint) from = Math.max(from, since);
  const seen = usage === true && new Set();
  const tasks = new Map(list.tasks.map((t, i) => [t.session, { n: actor?.id ?? i + 1, maxSeq: t.maxSeq }]));
  const toMessages = detail ? (ev, at, task, until) => detailMessages(ev, at, task, until, !!trace, linkCalls, { actor, callIds, seen }) : recordMessages;
  const keys = session === undefined
    ? db.prepare("SELECT session, seq, at, kind, length(body) AS len FROM bayside_events WHERE kind IN ('input', 'message') AND at >= ? AND at <= ? ORDER BY at DESC, seq DESC")
    : db.prepare("SELECT session, seq, at, kind, length(body) AS len FROM bayside_events WHERE session = ? AND kind IN ('input', 'message') AND at >= ? AND at <= ? ORDER BY at DESC, seq DESC");
  const one = db.prepare('SELECT body FROM bayside_events WHERE session = ? AND seq = ?');
  const next = db.prepare('SELECT at FROM bayside_events WHERE session = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 1');
  const found = [];
  let truncated = false, pendingAt = Infinity;
  for (const r of (session === undefined ? keys.iterate(from, to) : keys.iterate(session, from, to))) {
    if (++budget.rows > MAX_EVENTS) { truncated = true; break; }
    if (actor && r.kind !== 'message') continue;
    const t = tasks.get(r.session);
    const seq = Number(r.seq), at = Number(r.at);
    if (!t || !(seq <= t.maxSeq) || !(at >= from && at <= to)) continue;
    const len = Number(r.len) || 0;
    if (len > MAX_BODY) { truncated = true; continue; }
    if (budget.chars + len > MAX_SCAN) { truncated = true; break; }
    budget.chars += len;
    const row = one.get(r.session, r.seq);
    if (!row || typeof row.body !== 'string') continue;
    const ms = toMessages({ kind: r.kind, body: row.body }, at, t.n, () => {
      const after = Number(next.get(r.session, r.seq, t.maxSeq)?.at);
      if (checkpoint && !Number.isFinite(after)) {
        pendingAt = Math.min(pendingAt, at);
        return null;
      }
      return Math.min(Number.isFinite(after) ? after : to, to);
    });
    let full = false;
    for (let i = ms.length - 1; i >= 0; i--) {
      if (actor) ms[i].actor = actor;
      const size = Buffer.byteLength(JSON.stringify(ms[i])) + 1;   // as the bridge sends it
      if (budget.count >= CHAT_PER_RECORDING || budget.bytes + size > MAX_BYTES) { full = true; break; }
      budget.bytes += size;
      budget.count++;
      found.push({ m: ms[i], task: t.n, seq, i });
    }
    if (full) { truncated = true; break; }
  }
  for (const o of opening.messages) found.push({ ...o, task: 1 });
  found.sort((a, b) => a.m.at - b.m.at || a.task - b.task || a.seq - b.seq || a.i - b.i);
  return { ok: true, messages: found.map((f) => f.m), ...intro, ...(truncated ? { truncated: true } : {}), ...(Number.isFinite(pendingAt) ? { pendingAt } : {}) };
}

function linkedSession(db, { from, to, key, extensionId }) {
  if (!/^[a-p]{32}$/.test(extensionId) || !key) return null;
  const prefix = 'chrome-extension://' + extensionId + '/agent.html?';
  const rows = db.prepare("SELECT session, length(body) AS len, CASE WHEN length(body) <= ? THEN body END AS body FROM bayside_events WHERE kind = 'message' AND at >= ? AND at <= ? AND instr(body, ?) > 0");
  let found = null, size = 0, n = 0;
  for (const row of rows.iterate(MAX_BODY, from, to, prefix)) {
    if (++n > MAX_EVENTS || (size += row.len) > MAX_SCAN || !row.body) return null;
    const msg = parse(row.body)?.message;
    if (msg?.role !== 'toolResult') continue;
    for (const [url] of textOf(msg.content).matchAll(/chrome-extension:\/\/[a-p]{32}\/agent\.html\?[^\s"'<>\\]+/g)) {
      if (!url.startsWith(prefix)) continue;
      const q = new URL(url).searchParams;
      if (!q.has('cmd') || (q.get('sessionKey') ?? q.get('key')) !== key) continue;
      if (found && found !== row.session) return null;
      found = row.session;
    }
  }
  return found;
}

export const MAX_TAIL_MS = 180000;

export function validTail(to, tailTo) {
  return typeof tailTo === 'number' && Number.isFinite(tailTo) && tailTo >= to;
}

export function readAsideTail(db, { to, tailTo, session, detail = false, trace = false, linkCalls, usage }) {
  if (typeof to !== 'number' || !Number.isFinite(to) || !validTail(to, tailTo)) return fail('bad_request', 'The recording\'s end and the reply\'s limit are not valid.');
  if (typeof session !== 'string' || !ASIDE_SESSION.test(session)) return fail('bad_request', 'The Aside session id is not valid.');
  const upper = Math.min(tailTo, to + MAX_TAIL_MS);
  const marker = db.prepare("SELECT kind FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT 1").get(session, to);
  if (!marker || marker.kind !== 'turnStart') return { ok: true, messages: [], done: true };
  const last = db.prepare('SELECT MAX(seq) AS seq FROM bayside_events WHERE session = ? AND at <= ?').get(session, to);
  const after = last?.seq == null ? Number.MIN_SAFE_INTEGER : Number(last.seq);
  const rows = db.prepare('SELECT seq, at, kind, length(body) AS len FROM bayside_events WHERE session = ? AND seq > ? AND at > ? AND at <= ? ORDER BY seq LIMIT ?')
    .all(session, after, to, upper, MAX_EVENTS + 1);
  const one = db.prepare('SELECT body FROM bayside_events WHERE session = ? AND seq = ?');
  let truncated = rows.length > MAX_EVENTS, done = false, end = Math.min(rows.length, MAX_EVENTS), chars = 0;
  for (let i = 0; i < end; i++) {
    const k = rows[i].kind;
    if (k === 'turnEnd' || k === 'turnStart') { done = true; end = i; break; }
    if (k !== 'input') continue;
    const len = Number(rows[i].len) || 0;
    if (len > MAX_BODY) { done = true; end = i; break; }
    if (chars + len > MAX_SCAN) { truncated = true; end = i; break; }
    chars += len;
    if (parse(one.get(session, rows[i].seq)?.body)?.message?.role !== 'system-message') { done = true; end = i; break; }
  }
  if (truncated && done) truncated = false;
  let expectReply = false;
  if (detail && done && rows[end].kind === 'turnEnd') {
    const closing = rows[end];
    if (closing.len > MAX_BODY || chars + closing.len > MAX_SCAN) truncated = true;
    else {
      chars += closing.len;
      const turn = parse(one.get(session, closing.seq)?.body);
      expectReply = !!turn && (turn.status === 'done' || turn.status === undefined);
    }
  }
  const found = [], seen = usage === true && new Set();
  let bytes = 0;
  for (let i = end - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.kind !== 'message') continue;
    const final = expectReply;
    expectReply = false;
    const len = Number(r.len) || 0;
    if (len > MAX_BODY) { truncated = true; continue; }
    if (chars + len > MAX_SCAN) { truncated = true; break; }
    chars += len;
    const row = one.get(session, r.seq);
    if (!row || typeof row.body !== 'string') continue;
    const at = Number(r.at), next = i + 1 < rows.length ? Number(rows[i + 1].at) : upper;
    const ev = { kind: 'message', body: row.body }, until = Math.min(Number.isFinite(next) ? next : upper, upper);
    const ms = detail ? detailMessages(ev, at, 1, until, !!trace, linkCalls, { seen, final }) : recordMessages(ev, at, 1, until);
    let full = false;
    for (let j = ms.length - 1; j >= 0; j--) {
      const size = Buffer.byteLength(JSON.stringify(ms[j])) + 17;
      if (found.length >= CHAT_PER_RECORDING || bytes + size > MAX_BYTES) { full = true; break; }
      bytes += size;
      found.push({ m: ms[j], seq: Number(r.seq), j });
    }
    if (full) { truncated = true; break; }
  }
  const legacyReply = !detail && done && found.find(f => !f.m.kind);
  if (legacyReply) legacyReply.m = { ...legacyReply.m, kind: 'result' };
  found.sort((a, b) => a.m.at - b.m.at || a.seq - b.seq || a.j - b.j);
  return { ok: true, messages: found.map((f) => f.m), done, ...(truncated ? { truncated: true } : {}) };
}

export function createAsideRecorder({ dbPath = asideDbPath(), sqlite = null, log = () => {} } = {}) {
  let busy = false;
  async function run({ from, to, session, key, extensionId, tailTo, since, detail, trace, linkCalls, usage, activeParents } = {}) {
    if (!validWindow(from, to)) return fail('bad_request', 'The recording\'s start and end are not valid.');
    if (detail !== undefined && typeof detail !== 'boolean') return fail('bad_request', 'The detail flag is not valid.');
    if (trace !== undefined && typeof trace !== 'boolean') return fail('bad_request', 'The trace flag is not valid.');
    if (linkCalls !== undefined && typeof linkCalls !== 'boolean') return fail('bad_request', 'The call link flag is not valid.');
    trace = detail === true && trace === true;
    const linked = session != null;
    if (!validSession(session)) return fail('bad_request', 'The Aside session id is not valid.');
    if (activeParents !== undefined) {
      const state = await openState(dbPath, sqlite);
      try { return { ok: true, child: activeParent(state, session, activeParents), messages: [] }; }
      catch { return fail('unavailable', 'Aside task linkage is unavailable.'); }
      finally { state?.close(); }
    }
    const tail = tailTo !== undefined;
    if (tail && (!validTail(to, tailTo) || (session == null && key == null))) return fail('bad_request', 'The reply after Stop needs a valid limit and the recording\'s own Aside task.');
    if (busy) return fail('busy', 'The Aside chat of another recording is being read.');
    busy = true;
    try {
      const opened = await openAsideDb({ dbPath, sqlite });
      if (!opened.ok) { log('aside-record failed: ' + opened.code); return opened; }
      let res, state;
      try {
        if (session == null && key != null) {
          session = linkedSession(opened.db, { from, to, key, extensionId });
          if (!session) return fail('unlinked', 'No unique Aside task matched this recording.');
        }
        if (!tail && !Number.isFinite(since) && trace && linkCalls) state = await openState(dbPath, sqlite);
        res = tail ? readAsideTail(opened.db, { to, tailTo, session, detail, trace, linkCalls, usage })
          : readAsideRecording(opened.db, { from, to, session, since, detail, opening: linked, trace, linkCalls, usage }, state);
      } catch (e) { res = fail('error', 'Aside\'s task database could not be read. An Aside update may have changed it.'); } finally {
        try { state?.close(); } catch {}
        try { opened.db.close(); } catch (e) { /* closed */ }
      }
      const limit = res.introTruncated ? (res.windowTruncated ? ' (intro and window truncated)' : ' (intro truncated)') : res.truncated ? ' (truncated)' : '';
      if (!Number.isFinite(since)) log('aside-record ' + (tail ? 'tail ' : '') + (res.ok ? res.messages.length + ' messages from ' + new Set(res.messages.map((m) => m.task)).size + ' tasks' + (tail ? (res.done ? ' (done)' : ' (open)') : '') + limit : 'failed: ' + res.code));
      return res;
    } finally {
      busy = false;
    }
  }
  return { run, get busy() { return busy; } };
}
