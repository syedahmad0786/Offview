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
import { openAsideDb, listAsideTasks, asideDbPaths, ASIDE_SESSION, parse, cap, textOf, toolsOf, personSaid, MAX_EVENTS, MAX_BYTES, MAX_TASKS } from './aside-chat.mjs';
import { CHAT_PER_RECORDING } from '../extension/core/conversation.js';
import { traceUsage } from '../extension/core/trace-facts.js';
import { helperTurn, helpersNow, pathFromMain, readTaskTabs, taskTree } from './aside-tabs.mjs';
import { filesOf, noteResult, readParts, replyStart, stepPart } from './aside-parts.mjs';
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
    const text = personSaid(b);
    return text ? [{ role: 'person', text: cap(text), at, kind: 'instruction', task }] : [];
  }
  if (kind !== 'message') return [];
  const m = b.message;
  if (!m || m.role !== 'assistant') return [];
  const out = [];
  const text = textOf(m.content);
  if (text.trim()) out.push({ role: 'agent', text: cap(text), at, task });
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

export function detailMessages({ kind, body }, at, task, until = at, trace = false, linkCalls = false, { callIds, actor, seen, final, results } = {}) {
  const b = parse(body);
  if (!b) return [];
  if (kind === 'input') {
    const text = personSaid(b), files = results && text ? filesOf(b.message.content) : [];
    return text ? [{ role: 'person', text: cap(text), at, kind: 'instruction', task, ...(files.length && { files }) }] : [];
  }
  if (kind !== 'message') return [];
  const m = b.message;
  if (m?.role === 'toolResult' && typeof m.toolCallId === 'string' && m.toolCallId) {
    const out = [];
    if (results) noteResult(results, m, at);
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
  const began = results ? replyStart(m, at) : null, begin = began === null ? {} : { startedAt: began };
  const flush = () => { const t = said.join('\n'); if (t.trim()) out.push({ role: 'agent', text: cap(t), at: now, task, ...(!k && begin) }); said = []; };
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string') { said.push(p.text); continue; }
    flush();
    if (p.type === 'thinking' && p.redacted !== true && typeof p.thinking === 'string' && p.thinking.trim()) {
      out.push({ role: 'agent', text: cap(p.thinking), at: now, kind: 'thinking', task, ...(!k && begin) });
    }
    if (p.type !== 'toolCall' || typeof p.name !== 'string' || !TOOL_NAME.test(p.name)) continue;
    if (k && span === null) break;
    now = at + Math.floor(k++ * span / calls);
    const a = args(p);
    if (callIds && p.name === 'subagent' && a.action === 'spawn') now = at;
    const first = out.length;
    const push = (kind, text) => { if (text) out.push({ role: 'agent', text, at: now, ...(kind && { kind }), task }); };
    if (p.name === 'bash') {
      push('action', shortLine(a.title));
      if (!actor || typeof a.command === 'string' && !/<<|[\r\n]|\bapply_patch\b/.test(a.command)) push('command', terminalText(a.command));
    } else if (p.name === 'ask_user' && typeof a.question === 'string') {
      push('question', cap(a.question));
    } else if (p.name === 'write_todos' && Array.isArray(a.todos)) {
      const items = a.todos.filter(t => typeof t?.content === 'string' && t.content.trim()).map(t => '- ' + t.content);
      push('checklist', cap(items.join('\n')));
    } else if (p.name === 'message_agent' && typeof a.message === 'string' && a.message.trim()) {
      // a helper's words to the task that launched it are its reply; the task's to a helper are a step
      push(actor ? undefined : 'action', cap((actor ? '' : 'Message to a helper: ') + a.message));
    } else if (p.name !== 'read_file' && p.name !== 'write_todos') {
      push('action', (p.name === 'repl' && shortLine(a.title)) || 'Used ' + p.name);
    }
    if (!trace) continue;
    const part = results && stepPart(p, results.get(p.id), { at: now, estimated: now !== at });
    const facts = traceOf(p, a);
    if (callIds && facts.call) {
      const spawn = p.name === 'subagent' && a.action === 'spawn' && !callIds.has(facts.call);
      callIds.set(facts.call, spawn ? p.id : null);
    }
    if (out.length > first) {
      out[first].trace = facts;
      Object.assign(out[first], part);
      if (linkCalls && facts.call && out[first + 1]?.kind === 'command') out[first + 1].trace = { call: facts.call };
    } else out.push({ kind: 'trace', text: 'Used ' + p.name, role: 'agent', at: now, task, trace: facts, ...part });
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
// askedAt: for a helper that records, when it was launched; its task's turn may have ended before Record.
export const MAX_INTRO = 20;                       // intro events read at most
export const MAX_OPENING = 50;                     // opening messages kept at most
export const MAX_OPENING_BYTES = 128 * 1024;       // their serialized size at most
function openingOf(db, { session, from, askedAt = from, trace = false, linkCalls, callIds }) {
  const marker = db.prepare("SELECT seq, kind FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT 1").get(session, askedAt);
  if (!marker || marker.kind !== 'turnStart') return { messages: [], chars: 0 };
  const start = Number(marker.seq);
  const prev = db.prepare("SELECT seq FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND seq < ? ORDER BY seq DESC LIMIT 1").get(session, start);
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
    const text = personSaid(b);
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

// Where to begin reading a stream for what was written from `from` on, found from its end: a task can have thousands of
// older events. Events are stamped a little out of order at most.
const OUT_OF_ORDER_MS = 60000;
function firstSeq(db, stream, from) {
  let seq = Number.MAX_SAFE_INTEGER;
  for (const row of db.prepare('SELECT seq, at FROM bayside_events WHERE session = ? ORDER BY seq DESC').iterate(stream)) {
    if (Number(row.at) < from - OUT_OF_ORDER_MS) break;
    seq = Number(row.seq);
  }
  return seq;
}

function tasksOf(db, { from, to, session }) {
  if (session === undefined) {
    const list = listAsideTasks(db, { from, to });
    if (!list.ok) return list.code === 'truncated' ? fail('too_many', 'More than 50 Aside tasks wrote during this recording, so no chat was added.') : list;
    return { ok: true, tasks: list.tasks };
  }
  const row = db.prepare("SELECT seq FROM bayside_events WHERE session = ? AND seq >= ? AND kind IN ('input', 'message') AND at >= ? AND at <= ? ORDER BY seq DESC LIMIT 1").get(session, firstSeq(db, session, from), from, to);
  return { ok: true, tasks: row ? [{ session, maxSeq: Number(row.seq) }] : [] };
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

// Is this task recorded already? child: it is a helper of a task that another agent of it records. same: the recording
// ones of these that have its own main task, when this is that main task or the recording agent itself.
function activeParent(state, session, parents) {
  if (!state || !session || !Array.isArray(parents) || !parents.length || parents.length > MAX_TASKS ||
      !parents.every(id => typeof id === 'string' && ASIDE_SESSION.test(id))) return { child: false };
  const path = pathFromMain(state, session), active = parents.filter(id => pathFromMain(state, id)[0] === path[0]);
  const child = path.length > 1 && active.some(id => id !== session), same = child ? [] : active;
  return { child, ...(same.length && { same }) };
}

const isHeld = e => [5, 6].includes(e?.errcode & 0xff);   // SQLITE_BUSY, SQLITE_LOCKED
// While Aside holds a file, half an answer would pass for the whole one and Stop would delete what was saved before: the
// read fails and is asked again. Any other error is a layout it does not know: the main task's chat stands alone.
const unlessHeld = e => { if (isHeld(e)) throw e; };

export function readAsideRecording(db, options, state = null, launches = new Map()) {
  const budget = { rows: 0, chars: 0, bytes: 0, count: 0 };
  const live = Number.isFinite(options.since);
  const callIds = (state || options.report) && options.session && !live ? new Map() : null;
  const stream = options.stream || options.session;
  let all = null;
  if (state && options.session && (callIds || options.live)) try { all = launchOrder(db, options, state, launches); } catch (e) { unlessHeld(e); }
  if (options.starter && all) options = { ...options, askedAt: branchAt(all, options) };
  const root = readWindow(db, options, { state, callIds, budget, stream });
  const people = [{ id: 1, parentId: null, session: options.session, stream }];
  if (live) {
    if (root.ok && state && options.session && options.live) {
      if (!all) return root;
      try { readLiveHelpers(db, options, root, budget, all); } catch (e) { unlessHeld(e); }
      addParts(db, options, state, root, all);
    }
    return root;
  }
  if (root.ok && callIds) {
    const read = new Set();
    if (state && !root.truncated && (callIds.size || all?.length > 1)) readHelpers(db, options, state, root, callIds, budget, read, people, all || []);
    if (state) {
      if (options.parts && all) numberByLaunch(root, people, all);
      addParts(db, options, state, root, people);
    }
    const helpers = options.report && helperReport(db, options, state, callIds, read);
    if (helpers) root.helpers = helpers;
  }
  if (root.introTruncated) {
    root.windowTruncated = !!root.truncated;
    root.truncated = true;
  }
  return root;
}

function addParts(db, options, state, root, people) {
  if (!options.parts) return;
  try { root.agents = readParts(db, state, options, people); } catch (e) { unlessHeld(e); }
}

// Rows read at Stop get the numbers the checkpoints gave, and people becomes every helper launched, read or not.
function numberByLaunch(root, people, all) {
  const numbers = new Map(all.map(p => [p.session, p.id]));
  if (!people.every(p => numbers.has(p.session))) return;
  const id = new Map(people.map(p => [p.id, numbers.get(p.session)]));
  root.messages = root.messages.map(m => m.actor ? { ...m, task: id.get(m.task), actor: { ...m.actor, id: id.get(m.actor.id), parentId: id.get(m.actor.parentId) } } : m)
    .sort((a, b) => a.at - b.at || a.task - b.task);
  people.splice(0, people.length, ...all);
}

const streamOf = (db, { id, stream }) => db.prepare('SELECT 1 FROM bayside_events WHERE session = ? LIMIT 1').get(stream) ? stream : id;

// The task and its helpers in the order they were launched: [{ id, parentId, session, stream, call?, at?, earlier? }].
// A helper counts once the message that launched it is found in its parent's own events. Numbered by launch time, so a number
// stays with its helper as more are launched; one launched earlier in the turn that was running at Record counts too.
// One that was at work at Record counts whenever it was launched, and so does a helper that records (starter), with the
// helpers launched in the same turn of its task.
// earlier: it was launched in an earlier turn.
// launches: launch times already found, kept by the caller between checkpoints.
function launchOrder(db, options, state, launches) {
  const helpers = taskTree(state, options.session, options.stream).slice(1).filter(h => h.call);
  const find = db.prepare(`SELECT at, CASE WHEN length(body) <= ${MAX_BODY} THEN body END AS body FROM bayside_events
    WHERE session = ? AND seq >= ? AND kind = 'message' AND at >= ? AND instr(body, ?) > 0 ORDER BY seq LIMIT 5`);
  const first = db.prepare('SELECT at FROM bayside_events WHERE session = ? ORDER BY seq LIMIT 1');
  const began = h => Number(first.get(streamOf(db, h))?.at) || options.from;
  const search = (h, from) => {
    if (launches.has(h.id)) return;
    const parent = streamOf(db, h.parent);
    const launch = find.all(parent, firstSeq(db, parent, from), from, JSON.stringify(h.call).slice(1, -1)).find(row => {
      const m = parse(row.body)?.message;
      return m?.role === 'assistant' && Array.isArray(m.content) &&
        m.content.some(p => p?.type === 'toolCall' && p.id === h.call && p.name === 'subagent' && args(p).action === 'spawn');
    });
    if (launch) launches.set(h.id, Number(launch.at));
  };
  let since = options.from;
  for (let h = helpers.find(h => h.id === options.starter); h?.parent; h = h.parent) {
    search(h, began(h) - OUT_OF_ORDER_MS);
    if (!launches.has(h.id)) launches.set(h.id, began(h));
    since = Math.min(options.from, launches.get(h.id) - 1);   // its turn can end in the same millisecond
  }
  const turn = db.prepare("SELECT kind, at FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT 1").get(options.stream || options.session, since);
  const earliest = turn?.kind === 'turnStart' ? Number(turn.at) : since, now = helperTurn(db);
  for (const h of helpers) if (!launches.has(h.id)) search(h, now(h, options.from).working ? Math.min(earliest, began(h) - OUT_OF_ORDER_MS) : earliest);
  const started = helpers.filter(h => launches.has(h.id)).sort((a, b) => launches.get(a.id) - launches.get(b.id) || (a.id < b.id ? -1 : 1));
  const numbers = new Map([[options.session, 1], ...started.map((h, i) => [h.id, i + 2])]);
  return [{ id: 1, parentId: null, session: options.session, stream: options.stream || options.session },
    ...started.map(h => ({ id: numbers.get(h.id), parentId: numbers.get(h.parent.id), session: h.id, stream: streamOf(db, h), call: callToken(h.call),
      at: launches.get(h.id), ...(launches.get(h.id) < earliest && { earlier: true }) }))
      .filter(p => p.parentId < p.id)];
}

// Just before the main task launched the branch of helpers that the recording one is in.
function branchAt(all, { starter, from }) {
  let p = all.find(p => p.session === starter);
  while (p?.parentId > 1) p = all.find(q => q.id === p.parentId);
  return Math.min(from, p ? p.at - 1 : from);
}

const actorOf = ({ id, parentId, call }) => id > 1 ? { id, parentId, kind: 'aside', call } : undefined;
// The step that launched a helper before Record, stamped at Record like the opening, unless the opening has it.
function addLaunch(messages, parent, call, from) {
  if (messages.some(m => m.task === parent.id && m.trace?.tool && m.trace.call === call)) return;
  const actor = actorOf(parent);
  messages.push({ role: 'agent', text: 'Used subagent', at: from, kind: 'action', task: parent.id, opening: true, trace: { tool: 'subagent', call }, ...(actor && { actor }) });
}

// While the task records: what its helpers said since the last checkpoint, from Record on.
function readLiveHelpers(db, options, root, budget, people) {
  for (const p of options.since <= options.from ? people.slice(1) : []) {
    if (p.at < options.from) addLaunch(root.messages, people.find(q => q.id === p.parentId), p.call, options.from);
  }
  for (const { id, parentId, session, stream, call, at } of people.slice(1)) {
    if (root.truncated) return;
    const child = readWindow(db, { ...options, session, from: Math.max(options.from, at), opening: false },
      { budget, actor: actorOf({ id, parentId, call }), callIds: new Map(), stream });
    root.messages.push(...child.messages);
    if (child.truncated) root.truncated = true;
    if (child.pendingAt < (root.pendingAt ?? Infinity)) root.pendingAt = child.pendingAt;
  }
  root.messages.sort((a, b) => a.at - b.at || a.task - b.task);
}

// What Stop could say of the task's helpers: how many were read, how many wrote in the recording and were not, and
// how many had not finished their turn. Absent when there were none.
function helperReport(db, { session, stream, starter, from, to }, state, callIds, read) {
  const launched = [...callIds.values()].filter(Boolean).length || (starter ? 1 : 0);
  try {
    if (!state) return launched ? { read: 0, missing: launched } : null;
    const wrote = db.prepare("SELECT 1 FROM bayside_events WHERE session = ? AND seq >= ? AND kind = 'message' AND at >= ? AND at <= ? LIMIT 1");
    const helpers = taskTree(state, session, stream).slice(1);
    const missing = helpers.filter(h => !read.has(h.id) && wrote.get(streamOf(db, h), firstSeq(db, streamOf(db, h), from), from, to)).length;
    const working = helpersNow(db, state, { session, stream, starter, to }).working > 0;
    return read.size || missing || working ? { read: read.size, missing, ...(working && { working: true }) } : null;
  } catch (e) {
    unlessHeld(e);
    return launched ? { read: read.size, missing: Math.max(0, launched - read.size) } : null;
  }
}

function readHelpers(db, options, state, root, callIds, budget, read, people, all) {
  // The opening shows what the turn running at Record had launched by then; these it does not.
  const before = all.filter(p => p.at < options.from && (options.starter || p.earlier))
    .map(p => ({ session: p.session, call: p.call, at: options.from, parent: all.find(q => q.id === p.parentId).session }));
  const parents = [{ session: options.session, stream: options.stream || options.session, id: 1, messages: root.messages, introTruncated: root.introTruncated, callIds }];
  const seen = new Set([options.session]);
  try {
    const duplicate = state.prepare('SELECT 1 FROM sessions WHERE id = ? LIMIT 1 OFFSET 1');
    const exists = db.prepare('SELECT 1 FROM bayside_events WHERE session = ? LIMIT 1');
    for (const parent of parents) {
      if (root.truncated) break;
      const children = helperSessions(state, parent, budget);
      if (!children) { root.truncated = true; break; }
      children.push(...before.filter(p => p.parent === parent.session && !children.some(c => c.session === p.session)));
      for (const { session, call, at } of children) {
        if (seen.has(session) || duplicate.get(session)) continue;
        if (seen.size >= MAX_TASKS) { root.truncated = true; break; }
        seen.add(session);
        addLaunch(parent.messages, parent, call, options.from);
        const actor = actorOf({ id: parents.length + 1, parentId: parent.id, call });
        const callIds = new Map();
        const nested = `${parent.stream}/${session}`;
        const stream = exists.get(nested) ? nested : session;
        const child = readWindow(db, { ...options, session, from: at, opening: false }, { budget, actor, callIds, stream });
        if (!child.truncated) read.add(session);
        if (child.messages.length || options.parts) {
          parents.push({ session, stream, ...actor, messages: child.messages, callIds });
          people.push({ id: actor.id, parentId: parent.id, session, stream, call, at });
        }
        if (child.truncated) { root.truncated = true; break; }
      }
    }
  } catch (e) {
    unlessHeld(e);
    read.clear();
    return;
  }
  if (parents.length > 1) root.messages = parents.flatMap(p => p.messages).sort((a, b) => a.at - b.at || a.task - b.task);
}

function readWindow(db, { from, to, session = undefined, since, askedAt, detail = false, opening: withOpening = true, trace = false, linkCalls, usage, parts }, { state, budget, actor, callIds, stream }) {
  session ??= undefined;
  if (!validWindow(from, to)) return fail('bad_request', 'The recording\'s start and end are not valid.');
  if (!validSession(session)) return fail('bad_request', 'The Aside session id is not valid.');
  if (session !== undefined && stream) session = stream;
  const list = tasksOf(db, { from, to, session });
  if (!list.ok) return list;
  if (state && session === undefined) list.tasks = panelTasks(state, list.tasks);
  const checkpoint = Number.isFinite(since);
  const opening = detail && withOpening && session !== undefined && (!checkpoint || since <= from)
    ? openingOf(db, { session, from, askedAt, trace: !!trace, linkCalls, callIds }) : { messages: [], chars: 0, bytes: 0 };
  budget.chars += opening.chars;
  budget.bytes += opening.bytes || 0;
  budget.count += opening.messages.length;
  const intro = opening.truncated ? { introTruncated: true } : {};
  if (!list.tasks.length) return { ok: true, messages: opening.messages.map((f) => f.m), ...intro };
  if (checkpoint) from = Math.max(from, since);
  const seen = usage === true && new Set(), results = parts && new Map();
  const tasks = new Map(list.tasks.map((t, i) => [t.session, { n: actor?.id ?? i + 1, maxSeq: t.maxSeq }]));
  const toMessages = detail ? (ev, at, task, until) => detailMessages(ev, at, task, until, !!trace, linkCalls, { actor, callIds, seen, results }) : recordMessages;
  const keys = session === undefined
    ? db.prepare("SELECT session, seq, at, kind, length(body) AS len FROM bayside_events WHERE kind IN ('input', 'message') AND at >= ? AND at <= ? ORDER BY at DESC, seq DESC")
    : db.prepare("SELECT session, seq, at, kind, length(body) AS len FROM bayside_events WHERE session = ? AND seq >= ? AND kind IN ('input', 'message') AND at >= ? AND at <= ? ORDER BY at DESC, seq DESC");
  const one = db.prepare('SELECT body FROM bayside_events WHERE session = ? AND seq = ?');
  const next = db.prepare('SELECT at FROM bayside_events WHERE session = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 1');
  const found = [];
  let truncated = false, pendingAt = Infinity;
  for (const r of (session === undefined ? keys.iterate(from, to) : keys.iterate(session, firstSeq(db, session, from), from, to))) {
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

// The tasks that can have written since `from`: at work, changed since, or with a tab open. Aside has an index for the
// first two; its events have none by time, and reading all of them is reading everything it ever did.
function recentTasks(state, from) {
  const have = new Set(state.prepare('PRAGMA table_info(sessions)').all().map(c => c.name));
  const found = new Set(), add = rows => { for (const r of rows) if (typeof r.id === 'string' && ASIDE_SESSION.test(r.id)) found.add(r.id); };
  const where = [have.has('status') && "status = 'running'", have.has('updated_at') && 'updated_at >= ' + Math.floor(from / 1000)].filter(Boolean);
  if (!where.length) return null;
  for (const w of where) add(state.prepare(`SELECT id FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE ${w}) LIMIT 500`).all());
  try { add(state.prepare('SELECT DISTINCT session_id AS id FROM session_tabs LIMIT 500').all()); } catch { /* an older layout */ }
  return found;
}

// The name a task's events are stored under when it is a helper: every task above it, then its own id.
function nestedName(state, session) {
  const parent = state.prepare('SELECT parent_id FROM sessions WHERE id = ?'), path = [session];
  for (let up = parent.get(session)?.parent_id; up && path.length < MAX_TASKS && !path.includes(up); up = parent.get(up)?.parent_id) path.unshift(up);
  return path.join('/');
}

// The one recent task whose own commands carried this recording's key.
function linkedSession(db, state, { from, to, key, extensionId }) {
  if (!/^[a-p]{32}$/.test(extensionId) || !key) return null;
  const prefix = 'chrome-extension://' + extensionId + '/agent.html?';
  const cols = "session, length(body) AS len, CASE WHEN length(body) <= ? THEN body END AS body", test = "kind = 'message' AND at >= ? AND at <= ? AND instr(body, ?) > 0";
  const one = db.prepare(`SELECT ${cols} FROM bayside_events WHERE session = ? AND seq >= ? AND ${test}`);
  const recent = state && recentTasks(state, from);
  function* rows() {
    if (!recent) return yield* db.prepare(`SELECT ${cols} FROM bayside_events WHERE ${test}`).iterate(MAX_BODY, from, to, prefix);
    for (const id of recent) {
      for (const name of new Set([id, nestedName(state, id)])) yield* one.iterate(MAX_BODY, name, firstSeq(db, name, from), from, to, prefix);
    }
  }
  let found = null, size = 0, n = 0;
  for (const row of rows()) {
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
  return found && found.split('/').pop();
}

export const MAX_TAIL_MS = 180000;

export function validTail(to, tailTo) {
  return typeof tailTo === 'number' && Number.isFinite(tailTo) && tailTo >= to;
}

// Messages the person sent during the turn that ran at Stop and that Aside keeps for a turn of their own: { seq -> request
// ID }. A turn says which message began it (inputSeq, requestId), and that alone makes a later turn an answer to one of
// them. Nothing else of the message is read.
const NEXT_TURN_MS = 10000;                        // Aside starts it within a moment of the end of the turn before
const field = (name) => `CASE WHEN json_valid(body) THEN json_extract(body, '$.${name}') END`;
function waitingQuestions(db, session, start, last) {
  const begun = db.prepare(`SELECT ${field('inputSeq')} AS input FROM bayside_events WHERE session = ? AND seq = ?`).get(session, start)?.input;
  const rows = db.prepare(`SELECT seq, ${field('requestId')} AS request FROM bayside_events WHERE session = ? AND kind = 'input' AND seq > ? AND seq <= ?
    AND length(body) <= ? AND ${field('mode')} = 'followUp' AND ${field('message.role')} = 'user' ORDER BY seq LIMIT 50`).all(session, Number.isSafeInteger(begun) && begun < start ? begun : start, last, MAX_BODY);
  return new Map(rows.map(r => [Number(r.seq), r.request]));
}
function questionOf(db, session, seq, questions) {
  const turn = db.prepare(`SELECT ${field('inputSeq')} AS input, ${field('requestId')} AS request FROM bayside_events WHERE session = ? AND seq = ?`).get(session, seq);
  return [...questions].find(([input, request]) => (turn?.input == null ? typeof request === 'string' && request && turn?.request === request : turn.input === input))?.[0];
}

// What the task said after Stop, to the end of the turn that ran then, and of the turns that answer what the person
// asked before Stop. done: there is no more. closedAt: when the last of these turns ended that has, while there is more.
export function readAsideTail(db, { to, tailTo, session, stream, detail = false, trace = false, linkCalls, usage, parts, actor }) {
  if (typeof to !== 'number' || !Number.isFinite(to) || !validTail(to, tailTo)) return fail('bad_request', 'The recording\'s end and the reply\'s limit are not valid.');
  if (typeof session !== 'string' || !ASIDE_SESSION.test(session)) return fail('bad_request', 'The Aside session id is not valid.');
  session = stream || session;
  const upper = Math.min(tailTo, to + MAX_TAIL_MS);
  const marker = db.prepare("SELECT seq, kind FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT 1").get(session, to);
  if (!marker || marker.kind !== 'turnStart') return { ok: true, messages: [], done: true };
  const last = db.prepare('SELECT seq FROM bayside_events WHERE session = ? AND at <= ? ORDER BY seq DESC LIMIT 1').get(session, to);
  const after = last?.seq == null ? Number.MIN_SAFE_INTEGER : Number(last.seq);
  const rows = db.prepare('SELECT seq, at, kind, length(body) AS len FROM bayside_events WHERE session = ? AND seq > ? AND at > ? AND at <= ? ORDER BY seq LIMIT ?')
    .all(session, after, to, upper, MAX_EVENTS + 1);
  const one = db.prepare('SELECT body FROM bayside_events WHERE session = ? AND seq = ?');
  let waiting, truncated = rows.length > MAX_EVENTS, done = false, end = Math.min(rows.length, MAX_EVENTS), chars = 0;
  let closing = -1, closed = -1, questions = null;   // the turn that ran at Stop ends at closing, the last one read at closed
  for (let i = 0; i < end; i++) {
    const k = rows[i].kind, between = questions !== null;
    if (k === 'turnEnd' && !between) {
      closed = i;
      if (closing < 0) closing = i;
      questions = waiting ??= waitingQuestions(db, session, Number(marker.seq), after);
      if (questions.size) continue;
    }
    if (k === 'turnStart' && between) {
      const asked = questionOf(db, session, rows[i].seq, questions);
      if (asked !== undefined) { waiting.delete(asked); questions = null; continue; }
    }
    if (k === 'turnEnd' || k === 'turnStart') { done = true; end = between ? closed : i; break; }
    if (k !== 'input' || between) continue;
    const len = Number(rows[i].len) || 0;
    if (len > MAX_BODY) { done = true; end = i; break; }
    if (chars + len > MAX_SCAN) { truncated = true; end = i; break; }
    chars += len;
    if (parse(one.get(session, rows[i].seq)?.body)?.message?.role !== 'system-message') { done = true; end = i; break; }
  }
  if (!done && questions && upper - Number(rows[closed].at) >= NEXT_TURN_MS) { done = true; end = closed; }
  if (truncated && done) truncated = false;
  let expectReply = false;
  if (detail && closing >= 0) {
    const marked = rows[closing];
    if (marked.len > MAX_BODY || chars + marked.len > MAX_SCAN) truncated = true;
    else {
      chars += marked.len;
      const turn = parse(one.get(session, marked.seq)?.body);
      expectReply = !!turn && (turn.status === 'done' || turn.status === undefined);
    }
  }
  const found = [], seen = usage === true && new Set(), results = parts && new Map();
  let bytes = 0;
  for (let i = end - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.kind !== 'message') continue;
    const final = expectReply && i < closing;
    if (final) expectReply = false;
    const len = Number(r.len) || 0;
    if (len > MAX_BODY) { truncated = true; continue; }
    if (chars + len > MAX_SCAN) { truncated = true; break; }
    chars += len;
    const row = one.get(session, r.seq);
    if (!row || typeof row.body !== 'string') continue;
    const at = Number(r.at), next = i + 1 < rows.length ? Number(rows[i + 1].at) : upper;
    const ev = { kind: 'message', body: row.body }, until = Math.min(Number.isFinite(next) ? next : upper, upper);
    const ms = detail ? detailMessages(ev, at, actor?.id ?? 1, until, !!trace, linkCalls, { seen, final, results, actor }) : recordMessages(ev, at, 1, until);
    let full = false;
    for (let j = ms.length - 1; j >= 0; j--) {
      if (actor) ms[j].actor = actor;
      const size = Buffer.byteLength(JSON.stringify(ms[j])) + 17;
      if (found.length >= CHAT_PER_RECORDING || bytes + size > MAX_BYTES) { full = true; break; }
      bytes += size;
      found.push({ m: ms[j], seq: Number(r.seq), j });
    }
    if (full) { truncated = true; break; }
  }
  const legacyReply = !detail && (done || closing >= 0) && found.find(f => !f.m.kind && (closing < 0 || f.seq < Number(rows[closing].seq)));
  if (legacyReply) legacyReply.m = { ...legacyReply.m, kind: 'result' };
  found.sort((a, b) => a.m.at - b.m.at || a.seq - b.seq || a.j - b.j);
  return { ok: true, messages: found.map((f) => f.m), done, ...(!done && closed >= 0 && { closedAt: Number(rows[closed].at) }), ...(truncated ? { truncated: true } : {}) };
}

const IN_USE = 'Aside is using its files.';
const unread = e => isHeld(e) ? fail('busy', IN_USE) : fail('error', 'Aside\'s task database could not be read. An Aside update may have changed it.');

// The closing reply of the agent that called Stop: the main task's, or a helper's when that one records.
function readTail(db, state, options, launches) {
  const people = options.starter && state ? launchOrder(db, options, state, launches) : [];
  const helper = people.find(p => p.session === options.starter);
  if (!helper) return readAsideTail(db, options);
  return { ...readAsideTail(db, { ...options, session: helper.session, stream: helper.stream, actor: actorOf(helper) }),
    agents: people.map(({ id, parentId, call }) => ({ id, parentId, call })) };
}

// Where the linked task's turn stands at `to`: its last turn marker (no message, body or other task is read).
// { state: 'running' | 'ended' | 'none', at }: the extension stops a "Record this" recording the task left running
// after its turn ended (extension/core/task-end.js). A task that ended its turn to wait for a helper is still running;
// once its helpers are done too, the turn counts as ended when the last of them was. unsure: Aside held the list of
// helpers at that moment, so whether one works is not known; asked again, it will be.
// starter: the helper that records. Its task runs while it works, but it is not one its own Stop waits for.
export function readTurnState(db, { session, stream = session, starter, to }, state = null) {
  const row = db.prepare("SELECT kind, at FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT 1").get(stream, to);
  const at = Number(row?.at);
  if (!row || !Number.isFinite(at)) return { state: 'none', at: null };
  let helpers = { working: 0, until: 0 }, unsure = false;
  // on any other error the main task's own turn decides
  try { if (state) helpers = helpersNow(db, state, { session, stream, starter, to }); } catch (e) { unsure = isHeld(e); }
  const { working, until, recording } = helpers;
  if (row.kind !== 'turnEnd' || working || recording || unsure) return { state: 'running', at, ...(working && { helpers: working }), ...(unsure && { unsure }) };
  return { state: 'ended', at: Math.max(at, until) };
}

// keep: the files stay open between reads (agent/aside-worker.mjs), so what was read is still at hand. SQLite shows
// each read what is stored by then.
export function createAsideRecorder({ dbPath, dbPaths = () => dbPath ? [dbPath] : asideDbPaths(), sqlite = null, log = () => {}, keep = false } = {}) {
  let busy = false;
  const held = new Map();
  const shut = (...dbs) => { if (!keep) for (const db of dbs) try { db?.close(); } catch {} };
  async function openEvents(file) {
    if (held.has(file)) return { ok: true, db: held.get(file) };
    const opened = await openAsideDb({ dbPath: file, sqlite });
    if (keep && opened.ok) held.set(file, opened.db);
    return opened;
  }
  async function stateOf(file) {
    if (held.has('state ' + file)) return held.get('state ' + file);
    const state = await openState(file, sqlite);
    if (keep && state) held.set('state ' + file, state);
    return state;
  }
  // The task whose chat holds this recording's own command, when only its key is known.
  async function taskOf(db, file, wanted) {
    const state = await stateOf(file);
    try { return linkedSession(db, state, wanted); } finally { shut(state); }
  }
  const homes = new Map(), launches = new Map();
  // What a recording of this task reads: { session, stream } (stream: the name its events are stored under). A helper's
  // are under parent/id, or under its own id alone; one that records is starter, and its main task is what is read.
  // whole: the read has room for more agents than this one.
  async function mainOf(db, file, session, whole) {
    const has = db.prepare('SELECT 1 FROM bayside_events WHERE session = ? LIMIT 1');
    const alone = has.get(session) ? { session, stream: session } : null;
    const state = alone && !whole ? null : await stateOf(file);
    if (!state) return alone;
    try {
      const path = pathFromMain(state, session), own = [nestedName(state, session), path.join('/'), session].find(name => has.get(name));
      if (!own) return null;
      const below = '/' + path.slice(1).join('/');
      const stream = path.length > 1 && [own.endsWith(below) ? own.slice(0, -below.length) : '', nestedName(state, path[0]), path[0]].find(name => name && has.get(name));
      return stream ? { session: path[0], stream, starter: session } : { session, stream: own };
    } finally { shut(state); }
  }
  // The account file that holds this task, else the usual one. known: whether any file had it.
  async function openHome(session, whole = true) {
    let first, held = false;
    const paths = homes.has(session) ? [homes.get(session)] : dbPaths();
    for (const file of paths) {
      const opened = await openEvents(file);
      if (session == null) return { ...opened, file };
      let known = false, main = null;
      try {
        main = opened.ok && await mainOf(opened.db, file, session, whole);
        known = !!main;
      } catch (e) { known = null; held ||= isHeld(e); /* could not be asked: read below */ }
      if (known) {
        homes.set(session, file);
        if (first?.ok) shut(first.db);
        return { ...opened, file, known, ...main };
      }
      if (first && opened.ok) shut(opened.db);
      first ||= { ...opened, file, known, session };
    }
    if (held && first.ok) {
      shut(first.db);
      return fail('busy', IN_USE);
    }
    return first;
  }
  // A question about one task that reads no message.
  async function ask(session, answer) {
    if (typeof session !== 'string' || !validSession(session)) return fail('bad_request', 'The Aside session id is not valid.');
    const opened = await openHome(session);
    if (!opened.ok) return opened;
    const state = await stateOf(opened.file);
    try { return { messages: [], ...answer(opened.db, state, opened) }; }
    catch (e) { return unread(e); }
    finally { shut(state, opened.db); }
  }
  async function run({ from, to, session, key, extensionId, tailTo, since, detail, trace, linkCalls, usage, activeParents, turn, tabs, live, report, parts } = {}) {
    if (!validWindow(from, to)) return fail('bad_request', 'The recording\'s start and end are not valid.');
    if (turn === true) return ask(session, (db, state, { session, stream, starter }) => ({ ok: true, turn: readTurnState(db, { session, stream, starter, to }, state) }));
    if (tabs === true) return ask(session, (db, state, { session, stream }) => state ? readTaskTabs(db, state, { session, stream, from }) : { ok: false, code: 'no_file' });
    if (detail !== undefined && typeof detail !== 'boolean') return fail('bad_request', 'The detail flag is not valid.');
    if (trace !== undefined && typeof trace !== 'boolean') return fail('bad_request', 'The trace flag is not valid.');
    if (linkCalls !== undefined && typeof linkCalls !== 'boolean') return fail('bad_request', 'The call link flag is not valid.');
    trace = detail === true && trace === true;
    parts = parts === true && trace && linkCalls === true;
    const linked = session != null;
    if (!validSession(session)) return fail('bad_request', 'The Aside session id is not valid.');
    if (activeParents !== undefined) return ask(session, (db, state) => ({ ok: true, ...activeParent(state, session, activeParents) }));
    const tail = tailTo !== undefined;
    if (tail && (!validTail(to, tailTo) || (session == null && key == null))) return fail('bad_request', 'The reply after Stop needs a valid limit and the recording\'s own Aside task.');
    if (busy) return fail('busy', 'The Aside chat of another recording is being read.');
    busy = true;
    try {
      let opened = await openHome(session, parts);
      if (!opened.ok) { log('aside-record failed: ' + opened.code); return opened; }
      let res, state;
      try {
        if (session == null && key != null) {
          session = await taskOf(opened.db, opened.file, { from, to, key, extensionId });
          for (const file of session ? [] : dbPaths().filter(f => f !== opened.file)) {
            const other = await openEvents(file);
            session = other.ok && await taskOf(other.db, file, { from, to, key, extensionId });
            if (session) { shut(opened.db); opened = { ...other, file }; break; }
            if (other.ok) shut(other.db);
          }
          if (!session) return fail('unlinked', 'No unique Aside task matched this recording.');
          Object.assign(opened, await mainOf(opened.db, opened.file, session, parts));
        }
        const { stream, starter } = opened;
        if ((!tail || starter) && trace && linkCalls && (live === true || !Number.isFinite(since))) state = await stateOf(opened.file);
        const recording = `${session}:${from}`, read = { session: opened.session || session, stream, starter };
        if (!launches.has(recording)) {
          if (launches.size > 20) launches.delete(launches.keys().next().value);
          launches.set(recording, new Map());
        }
        res = tail ? readTail(opened.db, state, { from, to, tailTo, ...read, detail, trace, linkCalls, usage, parts }, launches.get(recording))
          : readAsideRecording(opened.db, { from, to, ...read, since, detail, opening: linked, trace, linkCalls, usage, parts, live: live === true, report: report === true }, state, launches.get(recording));
        if (report === true && linked && res.ok && opened.known === false) res.unknown = true;
      } catch (e) { res = unread(e); } finally {
        shut(state, opened.db);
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
