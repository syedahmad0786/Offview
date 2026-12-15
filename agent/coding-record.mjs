import { readdir, open, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHAT_PER_RECORDING } from '../extension/core/conversation.js';
import { cap, MAX_BYTES, MAX_EVENTS, MAX_TASKS, parse } from './aside-chat.mjs';
import { MAX_BODY, MAX_SCAN, MAX_TAIL_MS, validWindow } from './aside-record.mjs';
import { changeBudget } from './coding-changes.mjs';
import { codingEvents } from './coding-events.mjs';
import { codingUsage, helperProof } from './coding-usage.mjs';
import { claudeChild, codexChild, launches } from './coding-helpers.mjs';
import { callToken } from './task-text.mjs';

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const files = {
  claude: new RegExp(`^(${uuid})\\.jsonl$`, 'i'),
  codex: new RegExp(`^rollout-.+?-(${uuid})(?:_${uuid})?\\.jsonl$`, 'i'),
};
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
  return event.control?.verb === 'start' && (!call || callToken(event.id) === call) &&
    (event.control.key == null || event.control.key === key) &&
    r?.recording === true && r.sessionId === recording && r.startedAt === from && r.reused === false;
}

function messagesFor(events, index, request, edits, usage, helpers) {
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
      push(events[begin], from, true);
      for (const e of events.slice(begin + 1, index)) if (e.selected) push(e, from);
    }
    if (controls?.start) push(controls.start, from);
  }
  for (const e of events.slice(index + 1)) {
    if (e.at > (tailTo ?? to)) continue;
    if (tail && e.at > to) {
      if (e.end || e.kind === 'instruction' || e.control?.verb === 'start') { done = true; break; }
      if (e.kind === 'result') { final = e; done = true; break; }
    } else if (!tail && e.at >= from && !e.control && !e.end) push(e, e.at);
  }
  if (controls?.stop && (!tail || done || tailTo === to + MAX_TAIL_MS)) push(controls.stop, to);
  if (final) push(final, final.at);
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
  const { candidate: root, edits } = match;
  const queue = [{ id: root.id, task: 1, rows: match.rows, events: match.events.slice(match.index + 1), start: from }];
  const visited = new Set([root.id]);
  for (const parent of queue) {
    const links = launches(kind, parent.id, parent.rows, parent.events, parent.start, to);
    for (const link of links) {
      if (visited.size >= MAX_TASKS) return { agents: queue.slice(1), truncated: true };
      const { child, call } = link;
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
        if (kind === 'codex') rows = codexChild(rows, child, parent.id);
        const events = codingEvents(kind, rows, edits, usage).filter(e => e.at >= call.at && e.at <= to && !e.control && !e.end);
        if (!events.some(e => e.text && e.kind !== 'instruction' && !e.selected)) continue;
        if (usage) codingUsage(usage, events, -1, { kind, from: call.at, to });
        const actor = { id: queue.length + 1, parentId: parent.task, kind, call: call.trace.call };
        queue.push({ id: child, task: actor.id, actor, rows, events, start: call.at, counters: usage?.counters });
      } catch { continue; }
    }
  }
  return { agents: queue.slice(1) };
}

export async function readCodingSession(request, env = process.env) {
  const { kind, log, from, to, tailTo, recording } = request;
  if (!['claude', 'codex'].includes(kind) || !validWindow(from, to) || recording !== 's' + from ||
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
      if (mtimeMs < from - 1000) continue;
      if (!reserve(Math.min(size, MAX_SCAN))) return fail('truncated');
      files.push(Object.assign(candidate, { size, mtimeMs, ctimeMs }));
    }
    let stamp = request.preview && callToken(JSON.stringify([kind, recording, log, request.call, request.key, request.code, request.usage === true, files]));
    if (stamp && request.stamp === stamp) return { ok: true, unchanged: true };
    for (const candidate of files) {
      const usage = request.usage === true ? { rows: [] } : undefined;
      const rows = await transcript(candidate, kind, candidate.size, usage);
      if (!log && kind === 'codex' && rows[0]?.payload?.source?.subagent) {
        if (collectHelpers) candidate.rows = rows;
        continue;
      }
      if (rows.some(r => r.type === 'session_meta' && r.payload?.id !== candidate.id)) continue;
      const edits = request.code === true && tailTo == null ? new WeakMap() : undefined;
      const events = codingEvents(kind, rows, edits, usage);
      for (const [i, event] of events.entries()) {
        if (!matchesStart(event, request)) continue;
        if (match) return fail('ambiguous');
        if (stamp && events.some(e => e.at > to)) stamp = null;
        match = { candidate, events, rows, edits, usage, index: i };
      }
    }
    if (!match) return fail('unlinked');
    const helpers = collectHelpers ? await helperEvents(match, request, reserve, rollouts) : { agents: [] };
    const reply = messagesFor(match.events, match.index, request, match.edits, match.usage, helpers.agents);
    if (kind === 'claude' && helpers.agents.length && match.usage && !reply.truncated && !truncated && !helpers.truncated) {
      const proof = helperProof(helpers.agents);
      if (proof) reply.helperProof = proof;
    }
    return { ...reply, log: callToken(match.candidate.id),
      ...(stamp && { stamp }), ...((truncated || helpers.truncated) && { truncated: true }) };
  } catch (e) { return fail(e.code === 'ENOENT' ? 'unavailable' : 'error'); }
}
