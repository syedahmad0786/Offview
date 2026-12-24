import { readdir, open, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHAT_PER_RECORDING, hideAccess } from '../extension/core/conversation.js';
import { cap, MAX_BYTES, MAX_EVENTS, MAX_TASKS, parse } from './aside-chat.mjs';
import { MAX_BODY, MAX_SCAN, MAX_TAIL_MS, validWindow } from './aside-record.mjs';
import { changeBudget } from './coding-changes.mjs';
import { codingEvents } from './coding-events.mjs';
import { askedBefore } from './asked.mjs';
import { pageUses } from './coding-pages.mjs';
import { codingUsage, helperProof } from './coding-usage.mjs';
import { fit, told } from './aside-parts.mjs';
import { heardAt, woken } from './coding-team.mjs';
import { claudeChild, claudeChildren, codexChild, helperName, launches } from './coding-helpers.mjs';
import { callToken } from './task-text.mjs';

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const files = {
  claude: new RegExp(`^(${uuid})\\.jsonl$`, 'i'),
  codex: new RegExp(`^rollout-.+?-(${uuid})(?:_${uuid})?\\.jsonl$`, 'i'),
};
const MAX_REPLY = 1000000;   // the native port takes 1 MB
const fail = code => ({ ok: false, code, messages: [] });

async function* candidates(dir, kind, log, depth = 0) {
  const leaf = depth === (kind === 'claude' ? 1 : 3);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (leaf && entry.isFile()) {
      const match = files[kind].exec(entry.name);
      if (match && (!log || log === callToken(match[1]))) yield { file, id: match[1] };
    } else if (!leaf && entry.isDirectory() && (kind === 'claude' || /^\d{2,4}$/.test(entry.name))) {
      yield* candidates(file, kind, log, depth + 1);
    }
  }
}

async function transcript({ file, id, agent }, kind, size, usage) {
  const start = Math.max(0, size - MAX_SCAN);
  const handle = await open(file, 'r');
  const buf = Buffer.alloc(size - start);
  let bytesRead;
  try { ({ bytesRead } = await handle.read(buf, 0, buf.length, start)); }
  finally { await handle.close(); }
  const body = buf.toString('utf8', 0, bytesRead);
  const lines = body.slice(start ? body.indexOf('\n') + 1 : 0, body.lastIndexOf('\n') + 1).split('\n');
  if (usage) usage.complete = start === 0 && bytesRead === size && body.endsWith('\n') && lines.length <= MAX_EVENTS;
  const rows = [];
  for (const line of lines.slice(-MAX_EVENTS)) {
    if (!line) continue;
    const row = line.length <= MAX_BODY && parse(line);
    if (!row || typeof row !== 'object') {
      if (usage) usage.complete = false;
      continue;
    }
    if (kind === 'claude') {
      if (row.sessionId !== id) {
        if (usage && (row.sessionId != null || row.type === 'assistant' || row.type === 'cost-state')) usage.complete = false;
        continue;
      }
      if (agent) {
        if (row.agentId !== agent || row.isSidechain !== true) {
          if (usage && row.type === 'assistant') usage.complete = false;
          continue;
        }
        delete row.agentId;
        delete row.isSidechain;
        row.helper = true;
      } else if (row.agentId || row.isSidechain) {
        if (usage && row.type === 'assistant') usage.complete = false;
        continue;
      }
    }
    rows.push(row);
  }
  return rows;
}

function matchesStart(event, { from, recording, key, call }) {
  const r = event.response;
  if (event.control?.verb !== 'start' || call && callToken(event.id) !== call || r?.recording !== true) return false;
  if (event.control.key != null && event.control.key !== key) return false;
  // Offview's own browser answers with the recording's id alone; a person's browser says whether it was joined.
  return r.sessionId === undefined ? r.id === recording && r.browser === 'agent' :
    r.sessionId === recording && r.startedAt === from && r.reused === false;
}

const START_MS = 120000;   // a start whose command answered before it was done (in the background) is at most this old
// While a session runs another agent's program, a recording that no command of its own started is that agent's.
// One sent to the background may run at any time after.
const runsOther = (events, from) => events.some(e => e.agent && e.at <= from && (e.background || !(e.endedAt < from)));

// Where in this log the recording was started: { index, rank } or null, { ambiguous } when two answers name it. Rank 0: the
// start's own answer says it. Where that is not in the log (sent to a file, cut, run by a script), a session known by its
// id (request.log, from the environment of the start itself) needs a command that was running at that moment: a session
// that only left its id behind has none. 1: a start, 2: a script that says nothing of one, 3: a start in the background.
function startOf(events, request) {
  const { from, log, call, key } = request;
  const exact = [...events.keys()].filter(i => matchesStart(events[i], request));
  if (exact.length) return exact.length > 1 ? { ambiguous: true } : { index: exact[0], rank: 0 };
  if (!log || call) return null;
  const starts = events.filter(e => e.control?.verb === 'start' && e.at <= from && (e.control.key == null || e.control.key === key) && e.response?.recording !== true);
  const running = e => e.at <= from && e.endedAt >= from, other = runsOther(events, from);
  const lists = [starts.filter(running), ...(other ? [] : [events.filter(e => e.shell && !e.control && running(e)),
    starts.filter(e => e.background && !e.failed && from - e.at < START_MS).slice(-1)])];
  const rank = lists.findIndex(list => list.length === 1);
  return rank < 0 ? null : { index: events.indexOf(lists[rank][0]), rank: rank + 1 };
}

// A start answer in the log holds the browser's private address and the task token. The words around them stay.
function withoutAccess(value, events, started) {
  const secrets = events.flatMap(({ control, response }) => control?.verb !== 'start' || !response ? [] :
    [response.address, response.token].filter(s => typeof s === 'string' && s.length >= 32)).concat([...events.filter(e => e.control?.verb === 'start'), ...started].flatMap(e => e.secrets || []));
  const json = hideAccess(secrets.reduce((s, secret) => s.replaceAll(JSON.stringify(secret).slice(1, -1), '[private]'), JSON.stringify(value)));
  return JSON.parse(json);
}

// The turns before a person's message, one with each call (agent/asked.mjs).
function turnsBefore(events, at) {
  let said = events[at].text;
  return () => {
    let question = '', used = false;
    for (let i = at - 1; i >= 0; i--) {
      const e = events[i];
      if (e.cleared || e.control?.verb === 'stop' || e.control?.verb === 'start' && !e.failed && e.response?.ok !== false) return { closed: true };
      if (e.kind === 'instruction' && !question && e.text === said) { at = i; continue; }   // Codex may log one message twice
      if (e.kind === 'instruction') { at = i; said = e.text; return { text: e.text, question, used }; }
      used ||= !!e.control;
      if (!question && e.text && (!e.kind || e.kind === 'result')) question = e.text;
    }
    return null;
  };
}

function messagesFor(events, index, request, edits, usage, helpers, skip) {
  const { from, to, tailTo } = request;
  const tail = tailTo != null;
  const controls = usage && codingUsage(usage, events, index, request);
  const rows = [];
  const budget = edits && changeBudget();
  let done = false, truncated = false, final;
  const push = (e, at, opening = false, actor = null) => {
    if (!e.text) return;
    const task = actor ? actor.id : 1;
    const row = { role: e.kind === 'instruction' ? 'person' : 'agent', at, text: cap(e.text), task, ...(actor && { actor }),
      ...(e.kind && { kind: e.kind }), ...(e.trace && { trace: e.trace }), ...(opening && { opening: true }) };
    rows.push(row);
    const edit = edits?.get(e);
    if (edit?.receipt && edit.at <= to) for (const change of budget.take(edit)) {
      if (!row.change) row.change = change;
      else {
        const sibling = { role: 'agent', at, text: 'Changed a file', task, ...(actor && { actor }), kind: 'action', change };
        if (row.trace?.usage) {
          row.trace.usage.shared = true;
          const { model, elapsedMs } = row.trace.usage;
          sibling.trace = { usage: { model, elapsedMs, shared: true } };
        }
        rows.push(sibling);
      }
    }
  };
  if (!tail) {
    let begin = index - 1;
    while (begin >= 0 && !events[begin].end && events[begin].kind !== 'instruction' && events[begin].kind !== 'result') begin--;
    if (events[begin]?.kind === 'instruction') {
      const before = askedBefore(events[begin].text, turnsBefore(events, begin), request.name);
      for (const [i, m] of before.entries()) push({ text: m.text, ...(m.role === 'person' && { kind: 'instruction' }) }, from, !i);
      push(events[begin], from, !before.length);
      for (const e of events.slice(begin + 1, index)) if (e.selected) push(e, from);
    }
    if (controls?.start) push(controls.start, from);
  }
  for (const e of events.slice(index + 1)) {
    if (e.at > (tailTo ?? to)) continue;
    if (tail && e.at > to) {
      if (e.end || e.kind === 'instruction' || e.control?.verb === 'start') { done = true; break; }
      if (e.kind === 'result') { final = e; done = true; break; }
    } else if (!tail && e.at >= from && !e.control && !e.end && (!skip || e.result !== skip)) push(e, e.at);
  }
  if (controls?.stop && (!tail || done || tailTo === to + MAX_TAIL_MS)) push(controls.stop, to);
  if (final) push(final, final.at);
  for (const { actor, by, launch } of helpers) if (launch.at < from) push({ ...launch, kind: 'action' }, from, false, by);   // launched before Record: its step, at Record
  for (const { actor, events } of helpers) {
    for (const e of events) if (e.kind !== 'instruction' && !e.selected) push(e, e.at, false, actor);
  }
  if (helpers.length) rows.sort((a, b) => a.at - b.at);
  const keep = new Set(rows[0]?.opening ? [rows[0]] : []);
  const anchors = new Set(helpers.map(({ actor }) => `${actor.parentId}:${actor.call}`));
  if (anchors.size) for (const m of rows) if (m.trace?.tool && anchors.has(`${m.task}:${m.trace.call}`)) keep.add(m);
  let bytes = 0;
  for (const m of keep) bytes += Buffer.byteLength(JSON.stringify(m)) + 1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (keep.has(rows[i])) continue;
    bytes += Buffer.byteLength(JSON.stringify(rows[i])) + 1;
    if (keep.size >= CHAT_PER_RECORDING || bytes > MAX_BYTES) { truncated = true; break; }
    keep.add(rows[i]);
  }
  const messages = rows.filter(m => keep.has(m));
  if (truncated && final?.trace?.usage) delete final.trace.usage.sessionCostUSD;
  return { ok: true, messages, done, ...((truncated || budget?.truncated) && { truncated: true }) };
}

async function helperEvents(match, request, reserve, rollouts) {
  const { kind, from, to } = request;
  const { candidate: root, edits, starter } = match;
  // helpers launched before Record that work on: in the same message as Start, or earlier in that turn. The turn of a
  // helper that records may be over: its session waits for it.
  const opens = e => e.kind === 'instruction' || !starter && (e.kind === 'result' || e.end);
  const turn = Math.max(0, match.events.findLastIndex((e, i) => i <= match.index && opens(e)));
  const queue = [{ id: root.id, task: 1, rows: match.rows, all: match.events.slice(turn), start: Math.min(from, match.events[turn]?.at ?? from) }];
  const visited = new Set([root.id]);
  for (const parent of queue) {
    const links = launches(kind, parent.id, parent.rows, parent.all, parent.start, to);
    // those that still work have not reported back: Claude Code notes beside each one's log which call launched it
    for (const { child, call: id } of starter?.beside || []) {
      const call = id && parent.all.find(e => e.id === id && e.trace?.call);
      if (call && !links.some(l => l.child === child)) links.push({ child, call });
    }
    if (kind === 'claude') for (const link of woken(parent.rows, parent.all, to)) if (!links.some(l => l.child === link.child)) links.push(link);
    links.sort((a, b) => a.call.at - b.call.at);
    for (const link of links) {
      if (visited.size >= MAX_TASKS) return { agents: queue.slice(1), truncated: true };
      const { child, call, launch } = link;
      if (visited.has(child)) continue;
      visited.add(child);
      try {
        const file = kind === 'claude' ? await claudeChild(root, link, reserve) : await rollouts(child);
        if (!file) continue;
        const usage = request.usage === true ? { rows: [] } : undefined;
        let rows = file.rows;
        if (!rows) {
          const { size } = await stat(file.file);
          if (!reserve(size)) continue;
          rows = await transcript(file, kind, size, usage);
        }
        const title = launch ? link.name : helperName(kind, call, rows);
        if (kind === 'codex') rows = codexChild(rows, child, parent.id);
        const heard = codingEvents(kind, rows, edits, usage), first = launch ? heardAt(heard, call) : 0;
        if (first < 0) continue;
        const since = launch ? heard[first].at : call.at;
        const all = heard.slice(first).filter(e => e.at >= since && e.at <= to && !e.control && !e.end && (!starter?.by || e.result !== starter.by.id));
        const events = all.filter(e => e.at >= from);
        const inputs = all.filter(e => e.kind === 'instruction' && e.text?.trim()).map(e => ({ at: Math.max(from, e.at), text: cap(e.text) }));
        if (!events.some(e => e.text && e.kind !== 'instruction' && !e.selected)) continue;
        if (usage) codingUsage(usage, events, -1, { kind, from: since, to });
        const actor = { id: queue.length + 1, parentId: parent.task, kind, call: call.trace.call };
        queue.push({ id: child, task: actor.id, actor, by: parent.actor, launch: call, title, inputs, rows, all, events, start: call.at, counters: usage?.counters });
      } catch { continue; }
    }
  }
  return { agents: queue.slice(1) };
}

export async function readCodingSession(request, env = process.env) {
  const { kind, log, from, to, tailTo, recording } = request;
  if (!['claude', 'codex'].includes(kind) || !validWindow(from, to) || !new RegExp('^s' + from + '(\\d{3})?$').test(recording) ||
      (tailTo != null && (!Number.isFinite(tailTo) || tailTo < to || tailTo > to + MAX_TAIL_MS))) return fail('bad_request');
  const dir = kind === 'claude' ? path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects') :
    path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const collectHelpers = !request.preview && tailTo == null;
  let match, scanned = 0, truncated = false;
  const reserve = size => {
    if (size > MAX_SCAN - scanned) { truncated = true; return false; }
    scanned += size;
    return true;
  };
  const filesById = new Map();
  const remember = file => filesById.set(file.id, filesById.has(file.id) ? null : file);
  const rollouts = async id => {
    if (log && !filesById.size) for await (const file of candidates(dir, kind)) remember(file);
    return filesById.get(id);
  };
  try {
    const files = [];
    for await (const candidate of candidates(dir, kind, log)) {
      if (collectHelpers && !log && kind === 'codex') remember(candidate);
      const { size, mtimeMs, ctimeMs } = await stat(candidate.file);
      if (!log && mtimeMs < from - 1000) continue;   // a session that waits for its helper writes nothing meanwhile
      if (!reserve(Math.min(size, MAX_SCAN))) return fail('truncated');
      files.push(Object.assign(candidate, { size, mtimeMs, ctimeMs }));
    }
    let stamp = request.preview && callToken(JSON.stringify([kind, recording, log, request.call, request.key, request.code, request.usage === true, files]));
    if (stamp && request.stamp === stamp) return { ok: true, unchanged: true };
    const known = [];
    for (const candidate of files) {
      const usage = request.usage === true ? { rows: [] } : undefined;
      let rows = await transcript(candidate, kind, candidate.size, usage);
      const parent = kind === 'codex' && rows[0]?.payload?.source?.subagent && (rows[0].payload.source.subagent.thread_spawn?.parent_thread_id || true);
      if (!log && parent) {
        if (collectHelpers) candidate.rows = rows;
        continue;
      }
      if (parent) rows = codexChild(rows, candidate.id, parent);
      else if (rows.some(r => r.type === 'session_meta' && r.payload?.id !== candidate.id)) continue;
      const edits = request.code === true && tailTo == null ? new WeakMap() : undefined;
      const events = codingEvents(kind, rows, edits, usage);
      const start = startOf(events, request);
      known.push({ candidate, events, rows, edits, usage, parent });
      if (!start) continue;
      if (match || start.ambiguous) return fail('ambiguous');
      match = { ...known.at(-1), ...start, started: [events[start.index]] };
    }
    // A helper started it: the chat is that of the session it works for, and the helper is a lane in it.
    if (match?.rank !== 0 && log && kind === 'claude' && known.length === 1) {
      const [main] = known, beside = await claudeChildren(main.candidate, from - 1000);
      let found = match ? [match] : [], other = runsOther(main.events, from);
      for (const helper of beside) {
        if (!reserve(helper.size)) continue;
        const events = codingEvents(kind, await transcript({ file: helper.file, id: main.candidate.id, agent: helper.child }, kind, helper.size));
        const start = startOf(events, request);
        other ||= runsOther(events, from);
        if (start?.ambiguous) return fail('ambiguous');
        if (start) found.push({ rank: start.rank, by: events[start.index] });
      }
      if (other) found = found.filter(f => f.rank < 2);
      if (match && !found.includes(match)) match = undefined;
      // all of them are this one session: where more than one could have started it, only that is not said
      const best = found.filter(f => f.rank === Math.min(...found.map(f => f.rank)));
      if (best.length > 1 && !best[0].rank) return fail('ambiguous');
      if (best.length > 1 || best[0]?.by) match = { ...main, started: best.flatMap(f => f.by || f.started), starter: { beside, ...(best.length === 1 && { by: best[0].by }) } };
    } else if (match?.parent) {
      const by = match.events[match.index];
      let main = match;
      for (let n = 0; main?.parent && n < MAX_TASKS; n++) {
        const file = typeof main.parent === 'string' && await rollouts(main.parent);
        const { size } = file ? await stat(file.file) : {};
        if (!file || !reserve(size)) { main = null; break; }
        const usage = request.usage === true ? { rows: [] } : undefined;
        let rows = await transcript(file, kind, size, usage);
        const parent = rows[0]?.payload?.source?.subagent?.thread_spawn?.parent_thread_id;
        if (parent) rows = codexChild(rows, file.id, parent);
        const edits = request.code === true && tailTo == null ? new WeakMap() : undefined;
        main = { candidate: file, events: codingEvents(kind, rows, edits, usage), rows, edits, usage, parent };
      }
      // without its session's log the helper's own chat stands alone
      if (main?.events.length) match = { ...main, starter: { by }, started: [by] };
    }
    if (!match) return fail('unlinked');
    if (match.starter) match.index = match.events.findLastIndex(e => e.at <= from);
    if (stamp && match.events.some(e => e.at > to)) stamp = null;
    const helpers = collectHelpers ? await helperEvents(match, request, reserve, rollouts) : { agents: [] };
    const start = !match.starter && match.events[match.index];
    const reply = messagesFor(match.events, match.index, request, match.edits, match.usage, helpers.agents, start?.id);
    if (kind === 'claude' && helpers.agents.length && match.usage && !reply.truncated && !truncated && !helpers.truncated) {
      const proof = helperProof(helpers.agents);
      if (proof) reply.helperProof = proof;
    }
    const parts = helpers.agents.map(({ actor: { id, parentId, call }, title, inputs }) => ({ id, parentId, call, ...(title && { title }), inputs }));
    const { messages, agents } = withoutAccess({ messages: reply.messages, agents: [{ id: 1, parentId: null }, ...parts] }, [...match.events, ...match.started], match.started);
    reply.messages = messages;
    if (parts.length) {
      reply.agents = agents.map(({ inputs, ...a }) => ({ ...a, ...(inputs && told(inputs)) }));   // cut after hiding: a code on the cut would stay in part
      fit(reply.agents);
      const uses = pageUses(kind, [{ id: 1, rows: match.rows, events: match.events }, ...helpers.agents.map(a => ({ id: a.actor.id, rows: a.rows, events: a.all }))]);
      // all of them or none: a tab is given to an agent only when no other one names its page
      if (!helpers.truncated && !truncated && Buffer.byteLength(JSON.stringify(uses)) < MAX_REPLY - Buffer.byteLength(JSON.stringify(reply))) reply.uses = uses;
    }
    return { ...reply, log: log || callToken(match.candidate.id),
      ...(stamp && { stamp }), ...((truncated || helpers.truncated) && { truncated: true }) };
  } catch (e) { return fail(e.code === 'ENOENT' ? 'unavailable' : 'error'); }
}
