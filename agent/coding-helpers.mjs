import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { MAX_BODY } from './aside-record.mjs';
import { parse } from './aside-chat.mjs';

const tools = {
  claude: new Set(['Agent', 'Task']),
  codex: new Set(['spawn_agent', 'multi_agent_v1__spawn_agent']),
};

export function launches(kind, parent, rows, events, from, to) {
  if (!events.some(e => tools[kind].has(e.trace?.tool))) return [];
  const calls = new Map(), receipts = new Map(), children = new Map(), outputs = new Map();
  for (const e of events) {
    if (!e.id) continue;
    calls.set(e.id, !calls.has(e.id) && e.trace?.call && tools[kind].has(e.trace.tool) && e.at >= from && e.at <= to ? e : null);
  }
  const record = (id, child, row) => {
    const call = calls.get(id), at = Date.parse(row.timestamp);
    if (!call || !(at >= call.at && at <= to)) return;
    if (!child || receipts.has(id)) receipts.set(id, null);
    else receipts.set(id, { call, child });
  };
  for (const row of rows) {
    if (kind === 'claude') {
      if (row.type !== 'user' || !Array.isArray(row.message?.content)) continue;
      const results = row.message.content.filter(r => r?.type === 'tool_result');
      for (const result of results) {
        const id = result.tool_use_id, receipt = row.toolUseResult;
        if (!calls.get(id)) continue;
        const success = results.length === 1 && (result.is_error == null || result.is_error === false) && row.toolDenialKind == null &&
          (row.sourceToolUseID == null || row.sourceToolUseID === id) &&
          (row.sourceToolAssistantUUID == null || row.sourceToolAssistantUUID === calls.get(id).uuid) &&
          ['completed', 'async_launched'].includes(receipt?.status) &&
          typeof receipt.agentId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(receipt.agentId);
        record(id, success && receipt.agentId, row);
      }
    } else {
      const p = row.payload, item = row.type === 'event_msg' && p?.type === 'item_completed' && p.item;
      if (row.type === 'response_item' && p?.type === 'function_call_output' && calls.get(p.call_id)) {
        const id = typeof p.output === 'string' && parse(p.output)?.agent_id;
        if (id) outputs.set(p.call_id, outputs.has(p.call_id) ? null : id);
      }
      if (item?.type !== 'CollabAgentToolCall' || item.tool !== 'spawn_agent') continue;
      const ids = item.receiver_thread_ids;
      const success = item.status === 'completed' && item.sender_thread_id === parent &&
        (p.thread_id == null || p.thread_id === parent) && Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string';
      record(item.id, success && ids[0], row);
    }
  }
  for (const [id, receipt] of receipts) {
    if (!receipt || outputs.has(id) && outputs.get(id) !== receipt.child) continue;
    if (children.has(receipt.child)) children.set(receipt.child, null);
    else children.set(receipt.child, receipt);
  }
  return [...children.values()].filter(Boolean).sort((a, b) => a.call.at - b.call.at);
}

export async function claudeChild(root, { child, call }, reserve) {
  const dir = path.join(path.dirname(root.file), root.id, 'subagents');
  const prefix = path.join(dir, `agent-${child}`);
  const file = prefix + '.jsonl';
  if (!(await lstat(path.dirname(dir))).isDirectory() || !(await lstat(dir)).isDirectory() || !(await lstat(file)).isFile()) return;
  const meta = prefix + '.meta.json';
  const info = await lstat(meta).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (info) {
    if (!info.isFile() || info.size > MAX_BODY || !reserve(info.size)) return;
    if (parse(await readFile(meta, 'utf8'))?.toolUseId !== call.id) return;
  }
  return { file, id: root.id, agent: child };
}

export function codexChild(rows, id, parent) {
  const meta = rows[0]?.type === 'session_meta' && rows[0].payload;
  if (meta?.id !== id || meta.source?.subagent?.thread_spawn?.parent_thread_id !== parent ||
      meta.parent_thread_id != null && meta.parent_thread_id !== parent) return [];
  const skip = meta.subagent_history_start_ordinal;
  if (meta.forked_from_id && (meta.forked_from_id !== parent || !Number.isSafeInteger(skip) || skip < 0)) return [];
  const own = skip == null ? rows.slice(1) : rows.slice(1).filter(r => r.ordinal >= skip);
  if (own.some(r => r.type === 'session_meta' || r.payload?.thread_id && r.payload.thread_id !== id)) return [];
  return own;
}
