// The tabs of one Aside task and its helpers, from Aside's own list (session_tabs in state.db, beside bayside.sqlite).
// The extension records them (extension/agent/aside-tabs.js). Only this task's addresses leave the bridge: another
// task that has one of them is said as shared: true, never which task or what else it has open. Read-only; the file
// is internal to Aside, so a layout this does not know is an answer, not an error.
import { ASIDE_SESSION, MAX_TASKS, parse } from './aside-chat.mjs';
import { callToken } from './task-text.mjs';

export const MAX_TABS = 400;
const MAX_TRIGGER = 1024 * 1024;
const QUIET_MS = 10 * 60 * 1000;   // a helper that has written nothing for this long is not taken for working

const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
const full = url => { try { return new URL(url).href; } catch { return url; } };   // as typed, until the page answers
const millis = at => Number(at) * (at > 1e11 ? 1 : 1000) || 0;   // Aside's tables hold seconds, its events milliseconds
const pick = (have, names) => names.find(n => have.has(n));

// From the main task down to this one, by the same links as taskTree; only the task itself when it is no helper.
export function pathFromMain(state, task) {
  const one = state.prepare('SELECT parent_id AS up, CASE WHEN length(trigger) <= ? THEN trigger END AS cause FROM sessions WHERE id = ?');
  const path = [task];
  while (path.length < MAX_TASKS) {
    const { up, cause } = one.get(MAX_TRIGGER, path[0]) || {}, launch = parse(cause);
    if (launch?.type !== 'subagent' || typeof launch.toolCallId !== 'string' || !launch.toolCallId) break;
    if (typeof up !== 'string' || !ASIDE_SESSION.test(up) || path.includes(up)) break;
    path.unshift(up);
  }
  return path;
}

// The task and every helper below it, by Aside's own parent links: [{ id, stream, call? }], the task first.
// stream: the name a helper's events may be stored under, parent/child (also the task's own, when a helper records).
export function taskTree(state, task, stream = task) {
  const tree = [{ id: task, stream }];
  const seen = new Set([task]);
  const children = state.prepare('SELECT id, CASE WHEN length(trigger) <= ? THEN trigger END AS cause FROM sessions WHERE parent_id = ? ORDER BY rowid DESC LIMIT ?');   // the newest, when there are too many
  for (const parent of tree) {
    for (const row of children.all(MAX_TRIGGER, parent.id, MAX_TASKS)) {
      const cause = parse(row.cause);
      if (cause?.type !== 'subagent' || typeof row.id !== 'string' || !ASIDE_SESSION.test(row.id) || seen.has(row.id)) continue;
      if (tree.length >= MAX_TASKS) return Object.assign(tree, { cut: true });
      seen.add(row.id);
      tree.push({ id: row.id, parent, stream: `${parent.stream}/${row.id}`, call: typeof cause.toolCallId === 'string' ? cause.toolCallId : '' });
    }
  }
  return tree;
}

const lastAt = events => {
  const last = events.prepare('SELECT at FROM bayside_events WHERE session = ? ORDER BY seq DESC LIMIT 1');
  return ({ id, stream }) => Math.max(0, ...[...new Set([id, stream])].map(s => Number(last.get(s)?.at) || 0));
};

// Where a helper's turn stood at a moment: { working } or { ended: when }.
export function helperTurn(events) {
  const marker = events.prepare("SELECT kind, at FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT 1");
  const last = lastAt(events);
  return (helper, to) => {
    const row = marker.get(helper.stream, to) || marker.get(helper.id, to);
    return { working: row?.kind === 'turnStart' && to - last(helper) < QUIET_MS, ended: row?.kind === 'turnEnd' && Number(row.at) || 0 };
  };
}

// Is a helper of this task still in its turn? working: how many are; until: when the last of the others ended.
// starter: the helper that records, which is said apart (recording): its own Stop does not wait for itself.
export function helpersNow(events, state, { session, stream, starter, to }) {
  const turn = helperTurn(events);
  let until = 0, working = 0, recording = false;
  for (const helper of taskTree(state, session, stream).slice(1)) {
    const now = turn(helper, to);
    if (now.working && helper.id === starter) recording = true;
    else if (now.working) working++;
    until = Math.max(until, now.ended);
  }
  return { working, until, recording };
}

// The addresses, among these, that a tab of another task also shows while that task works. Starts from the short list
// of open tabs, never from the list of tasks: that one holds everything Aside ever did.
function sharedAddresses(events, state, { owner, address, mine, from, addresses }) {
  const have = columns(state, 'sessions'), updated = have.has('updated_at') ? 'updated_at' : 'NULL';
  const one = state.prepare(`SELECT parent_id, ${updated} AS updated FROM sessions WHERE id = ?`);
  const last = lastAt(events), busy = new Map();
  const working = id => {
    const path = [id], row = one.get(id);
    if (row && millis(row.updated) >= from) return true;
    for (let up = row?.parent_id; up && path.length < MAX_TASKS && !path.includes(up); up = one.get(up)?.parent_id) path.unshift(up);
    return last({ id, stream: path.join('/') }) >= from;
  };
  const shared = new Set();
  for (const row of state.prepare(`SELECT ${owner} AS task, ${address} AS url FROM session_tabs`).iterate()) {
    const url = typeof row.url === 'string' && row.url.length <= 8192 ? full(row.url) : '';
    if (!addresses.has(url) || shared.has(url) || mine.has(row.task)) continue;
    if (!busy.has(row.task)) busy.set(row.task, working(row.task));
    if (busy.get(row.task)) shared.add(url);
  }
  return shared;
}

// -> { ok, tabs: [{ id, url, by, helper?, shared?, idle?, popup? }], last?, lent?, cut? } or { ok: false, code }. id is a digest of
// the browser's tab target, the same for as long as the tab lives. from: when the recording started. idle: the task had
// this tab before and has not touched it since. Aside marks a tab the person attached to the chat as borrowed: it is
// the person's, so it is only counted (lent, when the task has used it since). popup: opened by a page.
// last: { id, at } of the tab Aside wrote to last, unless several share that second.
// by: which of the task's agents have it, '' for the main one and a helper by the digest of the call that launched it.
export function readTaskTabs(events, state, { session, stream, from }) {
  const have = columns(state, 'session_tabs');
  const owner = pick(have, ['session_id', 'sessionId', 'session']), target = pick(have, ['target_id', 'targetId']);
  if (!owner || !target || !(have.has('url') || have.has('data'))) return { ok: false, code: 'schema' };
  const address = have.has('url') ? 'url' : "CASE WHEN json_valid(data) THEN json_extract(data, '$.url') END";
  const or = name => have.has(name) ? name : 'NULL';
  const read = state.prepare(`SELECT ${target} AS target, ${address} AS url, ${or('ownership')} AS ownership, ${or('source')} AS source, ${or('updated_at')} AS updated
    FROM session_tabs WHERE ${owner} = ? LIMIT ${MAX_TABS + 1}`);
  const tree = taskTree(state, session, stream);
  const tabs = [];
  let cut = !!tree.cut, lent = 0, last = null;
  for (const [n, task] of tree.entries()) {
    for (const row of read.all(task.id)) {
      if (tabs.length >= MAX_TABS) { cut = true; break; }
      const id = callToken(row.target);
      if (!id || typeof row.url !== 'string' || row.url.length > 8192 || !/^https?:/i.test(row.url)) continue;
      const idle = row.updated != null && millis(row.updated) + 999 < from, popup = row.source === 'popup';
      if (row.ownership === 'borrowed' && !popup) { if (!idle) lent++; continue; }
      const at = millis(row.updated);
      if (!idle && at && at >= (last?.at || 0)) last = { id: at === last?.at && id !== last.id ? null : id, at };
      const by = n ? callToken(task.call) : '', known = tabs.find(t => t.id === id);
      if (known) known.by.push(by);
      else tabs.push({ id, url: row.url, by: [by], ...(n && { helper: true }), ...(idle && { idle: true }), ...(popup && { popup: true }) });
    }
  }
  if (tabs.length) {
    const shared = sharedAddresses(events, state, { owner, address, from, mine: new Set(tree.map(t => t.id)), addresses: new Set(tabs.map(t => full(t.url))) });
    for (const tab of tabs) if (shared.has(full(tab.url))) tab.shared = true;
  }
  return { ok: true, tabs, ...(last?.id && { last }), ...(lent && { lent }), ...(cut && { cut: true }) };
}
