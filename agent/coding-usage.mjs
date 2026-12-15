import { safeModel } from '../extension/core/trace-facts.js';
import { callToken } from './task-text.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const amount = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
const identifier = s => typeof s === 'string' && s.length > 0 && s.length <= 256;
const isTool = e => e.trace?.tool || e.control;
const isText = e => e.kind === 'result' || !e.kind && typeof e.text === 'string';

function enrich(e, fields) {
  if (!Object.keys(fields).length) return;
  e.trace ||= {};
  Object.assign(e.trace.usage ||= {}, fields);
}

function charge(scope, { items, model, tokens, costUSD, at }) {
  const tools = items.filter(isTool);
  const steps = tools.length ? tools.filter(e => scope.visible.has(e)) : [items.find(e => isText(e) && scope.visible.has(e))];
  const first = steps[0];
  if (!first) return;
  const common = {};
  if (safeModel(model, scope.ids)) common.model = model;
  if (tools.length > 1 && (count(tokens) || amount(costUSD))) common.shared = true;
  const bill = {};
  if (count(tokens)) bill.tokens = tokens;
  if (amount(costUSD)) bill.costUSD = costUSD;
  for (const step of steps) {
    const fields = step === first ? { ...common, ...bill } : common;
    if (!step.control) enrich(step, fields);
    else if (step === first && Object.keys(bill).length) {
      const boundary = step.control.verb;
      if (scope.tail === (boundary === 'stop' && at > scope.to)) {
        scope.controls[boundary] = { kind: 'trace', text: boundary === 'start' ? 'Start recording' : 'Stop recording',
          trace: { usage: { boundary, ...fields } } };
      }
    }
  }
  return first;
}

function durations({ rows, calls }, { from, to, visible, kind }) {
  const times = new Map();
  function record(id, at, start, end, typed = false) {
    const call = calls.get(id);
    if (!call?.trace?.call || !visible.has(call) || at < call.at) return;
    start ??= call.at;
    if (!count(start) || !count(end) || start < from || end > to || end < call.at || end < start) return;
    const prev = times.get(call);
    if (prev?.typed && !typed) return;
    times.set(call, { typed, elapsedMs: prev?.typed === typed ? null : end - start });
  }
  for (const { row, at, linked } of rows) {
    if (!(at >= from && at <= to)) continue;
    if (kind === 'claude') {
      for (const e of linked) {
        if (e.result && (row.sourceToolUseID == null || row.sourceToolUseID === e.result) &&
            (e.uuid == null || e.uuid === calls.get(e.result)?.uuid)) record(e.result, at, null, at);
      }
      continue;
    }
    const p = row.payload;
    if (row.type === 'response_item' && (p?.type === 'function_call_output' || p?.type === 'custom_tool_call_output')) {
      record(p.call_id, at, null, at);
    }
    if (row.type !== 'event_msg' || p?.type !== 'item_completed') continue;
    const item = p.item;
    if (!['CommandExecution', 'FileChange', 'McpToolCall', 'DynamicToolCall'].includes(item?.type) ||
        !['completed', 'failed', 'declined'].includes(item.status) || !count(p.started_at_ms)) continue;
    const name = calls.get(item.id)?.trace?.tool;
    if (item.type === 'CommandExecution' && !['exec_command', 'shell', 'shell_command'].includes(name) ||
        item.type === 'FileChange' && name !== 'apply_patch') continue;
    if (p.started_at_ms !== p.completed_at_ms) record(item.id, at, p.started_at_ms, p.completed_at_ms, true);
  }
  for (const [call, { elapsedMs }] of times) if (elapsedMs != null) enrich(call, { elapsedMs });
}

const keys = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'];
function counters(usage) {
  const values = [usage?.input_tokens, usage?.output_tokens, usage?.cache_read_input_tokens ?? 0, usage?.cache_creation_input_tokens ?? 0];
  return values.every(count) && count(values.reduce((a, b) => a + b)) ? values : null;
}

function tally(totals, name, values) {
  const prior = totals.get(name) || [0, 0, 0, 0];
  totals.set(name, prior.map((n, i) => n + values[i]));
}

const proof = totals => callToken(JSON.stringify([...totals].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));

export function helperProof(helpers) {
  const totals = new Map();
  for (const helper of helpers) {
    if (!helper.counters?.size) return;
    for (const [model, values] of helper.counters) tally(totals, model, values);
  }
  if (totals.size) return proof(totals);
}

function sessionCost(state, totals, helperProof) {
  if (state?.hasUnknownModelCost !== false || !amount(state.totalCostUSD) || !state.modelUsage ||
      [...totals.keys()].some(model => !Object.hasOwn(state.modelUsage, model))) return;
  const extra = new Map();
  let sum = 0, tokens = 0;
  for (const [model, entry] of Object.entries(state.modelUsage)) {
    const values = totals.get(model);
    if (!amount(entry?.costUSD) || !keys.every(key => count(entry[key]))) return;
    const diff = keys.map((key, i) => entry[key] - (values?.[i] ?? 0));
    if (!diff.every(count)) return;
    if (!values || diff.some(Boolean)) extra.set(model, diff);
    tokens += keys.reduce((n, key) => n + entry[key], 0);
    sum += entry.costUSD;
  }
  if (extra.size ? proof(extra) !== helperProof : helperProof) return;
  if (Math.abs(sum - state.totalCostUSD) <= Number.EPSILON * Math.max(1, sum)) {
    return { sessionCostUSD: state.totalCostUSD, ...(helperProof && { sessionTokens: tokens }) };
  }
}

function claudeUsage(log, scope) {
  const replies = new Map(), requests = new Map(), totals = new Map();
  let exact = log.complete && (!scope.start || scope.single && !!scope.stop && !!scope.final);
  let state, answered = false;
  for (const { row, at, linked } of log.rows) {
    if (row.type === 'cost-state') {
      if (answered) state = row;
      continue;
    }
    if (answered && linked.some(e => e.kind === 'instruction')) exact = false;
    if (row.type !== 'assistant') continue;
    const m = row.message;
    if (!linked.length || !(at <= scope.until) || !identifier(m?.id)) {
      exact = false;
      continue;
    }
    if (answered) exact = false;
    if (linked.includes(scope.final)) answered = true;
    let reply = replies.get(m.id);
    if (!reply) {
      reply = { at, items: [], model: m.model, request: row.requestId };
      replies.set(m.id, reply);
      if (row.requestId != null) {
        const prior = requests.get(row.requestId);
        if (prior) prior.invalid = reply.invalid = true;
        if (!identifier(row.requestId)) reply.invalid = true;
        requests.set(row.requestId, reply);
      }
    }
    if (reply.model !== m.model || reply.request !== row.requestId) reply.invalid = true;
    if (m.usage != null) {
      const values = counters(m.usage);
      if (!values || reply.values && values.some((n, i) => n !== reply.values[i])) reply.invalid = true;
      else reply.values = values;
    }
    const cost = row.costUSD ?? m.costUSD ?? m.usage?.costUSD;
    if (cost != null) {
      if (!amount(cost) || reply.costUSD != null && reply.costUSD !== cost) reply.invalid = true;
      else reply.costUSD = cost;
    }
    for (const e of linked) reply.items.push(e);
  }
  for (const reply of replies.values()) {
    if (reply.invalid) { exact = false; continue; }
    reply.tokens = reply.values?.reduce((a, b) => a + b);
    const owner = charge(scope, reply);
    if (!owner || !reply.values || reply.costUSD != null || !safeModel(reply.model, scope.ids) || scope.start && !totals.size && owner !== scope.start) exact = false;
    if (exact) tally(totals, reply.model, reply.values);
  }
  if (exact && !scope.start) log.counters = totals;
  if (exact && answered) {
    const cost = sessionCost(state, totals, scope.helperProof);
    if (cost) enrich(scope.final, cost);
  }
}

function codexUsage({ rows }, scope) {
  let model, total, pending, output, started = !scope.start, stopped;
  function finish(at, tokens) {
    if (pending) charge(scope, { items: pending, model, at, tokens });
    pending = undefined;
    output = false;
  }
  for (const { row, linked, at } of rows) {
    if (!(at <= scope.until)) continue;
    const p = row.payload;
    if (stopped && (row.type === 'turn_context' || p?.type === 'task_started' || p?.role === 'user' ||
        linked.some(e => e.end || e.kind === 'instruction' || e.control?.verb === 'start'))) break;
    if (row.type === 'turn_context') {
      finish();
      model = p?.model;
    } else if (row.type === 'event_msg' && p?.type === 'token_count') {
      const next = p.info?.total_token_usage?.total_tokens;
      if (!count(next) || total === next) continue;
      if (next < total) { finish(); total = undefined; continue; }
      const delta = total == null ? next === p.info?.last_token_usage?.total_tokens ? next : undefined : next - total;
      total = next;
      finish(at, at < pending?.at(-1).at ? undefined : delta);
    } else if (linked.some(e => e.end || e.kind === 'instruction') || row.type === 'event_msg' && p?.type === 'task_started') {
      finish();
    } else if (row.type === 'response_item') {
      if (!started) started = linked.includes(scope.start);
      if (!started) continue;
      if (scope.stop && linked.includes(scope.stop)) stopped = true;
      if (p?.type === 'function_call_output' || p?.type === 'custom_tool_call_output') output = !!pending;
      for (const e of linked) {
        if (!isTool(e) && !isText(e)) continue;
        if (output) { finish(); total = undefined; }
        (pending ||= []).push(e);
      }
    }
  }
  finish();
}

export function codingUsage(log, events, index, { kind, key, from, to, tailTo, helperProof }) {
  const start = events[index], until = tailTo ?? to;
  const visible = new Set(), ids = new Set(log.calls.keys());
  const scope = { kind, start, visible, ids, from, to, until, helperProof, tail: tailTo != null, single: true, controls: {} };
  for (const { row } of log.rows) {
    for (const id of [row.uuid, row.requestId, row.sessionId, row.message?.id, row.payload?.id, row.payload?.turn_id]) {
      if (identifier(id)) ids.add(id);
    }
  }
  if (start && log.calls.get(start.id) === start) visible.add(start);
  for (let i = index + 1; i < events.length; i++) {
    const e = events[i];
    if (e.at < from || e.at > until) continue;
    if (e.kind === 'instruction' || e.end || e.control?.verb === 'start') {
      scope.single = false;
      if (scope.stop || e.at > to || e.control) break;
    }
    if (e.control?.verb === 'stop' && e.at <= to && (e.control.key == null || e.control.key === key) && log.calls.get(e.id) === e) {
      if (scope.stop !== undefined) {
        visible.delete(scope.stop);
        scope.stop = null;
      } else { scope.stop = e; visible.add(e); }
    } else if (e.kind === 'result' && (scope.stop || e.at > to)) {
      scope.final = e;
      visible.add(e);
      break;
    } else if (e.at <= to && !scope.stop && !e.control) {
      if (e.kind === 'result') scope.single = false;
      if (!e.id || log.calls.get(e.id) === e) visible.add(e);
    }
  }
  durations(log, scope);
  if (kind === 'claude') claudeUsage(log, scope);
  else codexUsage(log, scope);
  return scope.controls;
}
