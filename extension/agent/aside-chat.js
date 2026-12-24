// The person's import of an Aside task's chat into a recording (docs/CONVERSATION.md, "Aside: import the task chat").
// Started only by the person: Studio's Conversation pane (a runtime message the worker accepts from Studio's own
// top-level page) or "offview aside-import" at a terminal (the bridge's { type: 'aside-start' }). The worker resolves
// the recording from its own store, the native bridge shows its own window and reads the chosen task's rows only after
// the person's Import (agent/aside-import.mjs), and the rows are written through the same path as say (addChat: Strict applied,
// blurred when read) if the recording is still the one the window named. Messages
// already posted with say are not added twice. No agent command reaches this. Never throws.
// No chrome.* calls; the service worker passes them in.
import { chatRole, chatIntent, chatText, placeMessages, CHAT_PER_RECORDING } from '../core/conversation.js';
import { traceFacts } from '../core/trace-facts.js';
import { helperActor, actorName } from '../core/agent-lanes.js';
import { rowParts } from '../core/agent-parts.js';

// The host's messages, checked again: a role, words, a time; at most one recording's worth. A helper's rows need the
// message that launched it in the same list, except between checkpoints (live), where an earlier one had it.
export function asideRows(list, code = false, client, live = false) {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (out.length >= CHAT_PER_RECORDING) break;
    if (!m || typeof m !== 'object') continue;
    const role = chatRole(m.role);
    const raw = typeof m.text === 'string' ? m.text : '';
    const text = chatText(raw);
    const at = typeof m.at === 'number' && Number.isFinite(m.at) && m.at > 0 ? Math.round(m.at) : null;   // Aside's times are ms
    if (!role || !text || at == null) continue;
    const task = Number.isSafeInteger(m.task) && m.task > 0 ? m.task : null;
    const trace = task && role === 'agent' && traceFacts(m.trace);
    if (m.kind === 'trace' && !trace) continue;
    const kind = m.kind === 'trace' ? 'trace' : chatIntent(m.kind);
    const change = code && task && role === 'agent' && kind === 'action' && m.change;
    const actor = client && role === 'agent' && helperActor(m, client);
    if (m.actor && !actor) continue;
    out.push({ role, text, at, ...(kind ? { kind } : {}), ...(task ? { task } : {}), ...(m.opening === true ? { opening: true } : {}), ...(trace && { trace }), ...(change && { change }), ...(actor && { actor }), ...(client && rowParts(m)) });
  }
  if (live || !out.some(m => m.actor)) return out;
  const calls = new Map();
  return out.filter(m => {
    if (m.actor) {
      const launch = calls.get(`${m.actor.parentId}:${m.actor.call}`);
      if (!launch) return false;
      launch.text = `Started ${actorName(m.actor.id)}`;
    }
    if (m.trace?.tool && m.trace.call) calls.set(`${m.task}:${m.trace.call}`, m);
    return true;
  });
}

const NOT_CONNECTED = 'The Offview command-line bridge is not connected, and only it can read Aside\'s chat file. Install it (node agent/offview.mjs install) and turn Agent control on.';
// The person's answer plus the read: the bridge's window waits 60 s, the read and the reply a little more.
export const ASIDE_WAIT_MS = 90000;

// The kept part of a recording: its start and end, narrowed by a trim. openingTrimmed: the start was cut away.
export function keptWindow(s) {
  const t = s.trim;
  const trimmed = Number.isFinite(t?.from) && Number.isFinite(t?.to) && t.to > t.from;
  const from = trimmed ? Math.max(s.startedAt, t.from) : s.startedAt;
  const to = trimmed ? Math.min(s.endedAt, t.to) : s.endedAt;
  return { from, to: Math.max(from, to), openingTrimmed: trimmed && t.from > s.startedAt };
}

// The destination, from the recording's own row (never from the caller): what the bridge's window names, bound to
// the stored recording's generation (sourceRevision: a random id minted when it is sealed, imported or edited, so a
// recording deleted and imported again under the same id and start is a different one) and to its kept window.
// The request from just before the start is offered only when the start was not trimmed away.
export function asideDest(session) {
  const k = keptWindow(session);
  return { id: String(session.id), name: String(session.name || 'Untitled recording').slice(0, 200), startedAt: k.from, endedAt: k.to, before: !k.openingTrimmed, generation: session.sourceRevision };
}
// Still the recording the window named: checked before writing and again inside the write's own transaction.
export function sameDest(s, dest) {
  if (!s || s.discardedAt || String(s.id) !== dest.id || !s.endedAt || s.sourceRevision !== dest.generation) return false;
  const k = keptWindow(s);
  return k.from === dest.startedAt && k.to === dest.endedAt && !k.openingTrimmed === dest.before;
}

// The person's import (docs/CONVERSATION.md): ask the bridge, which shows its own window and reads the chosen task's
// rows only after the person's Import; write them only if the recording is still the one named in that window.
// session: the recording's row. deps: { connected(), call(dest, ms), getSession(id), addChat(o) }.
// -> { state: 'done'|'skipped'|'failed', reason?, code?, added, duplicates, found }. Never throws.
export async function importAside(session, deps, { timeoutMs = ASIDE_WAIT_MS } = {}) {
  const res = (state, reason, extra = {}) => ({ state, ...(reason ? { reason } : {}), added: 0, duplicates: 0, found: 0, ...extra });
  if (!session || !session.id || session.discardedAt) return res('failed', 'No such recording.', { code: 'not_found' });
  if (!Number.isFinite(session.startedAt)) return res('failed', 'The recording has no start time.', { code: 'error' });
  if (!session.endedAt) return res('skipped', 'Stop the recording first: the import adds an Aside task\'s chat to a finished recording.', { code: 'live' });
  if (!session.sourceRevision) return res('skipped', 'The recording is still being saved. Try again in a few seconds.', { code: 'saving' });
  if (!deps.connected()) return res('skipped', NOT_CONNECTED, { code: 'no_bridge' });
  const dest = asideDest(session);
  const { generation, ...shown } = dest;
  let reply;
  try {
    let timer;
    reply = await Promise.race([deps.call(shown, timeoutMs + 1000),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); })]).finally(() => clearTimeout(timer));
  } catch (e) {
    const timeout = /timeout|did not answer/i.test(String(e && e.message));
    return res('failed', timeout ? 'The bridge did not answer in time. Nothing was imported.' : NOT_CONNECTED, { code: timeout ? 'timeout' : 'no_bridge' });
  }
  if (!reply || reply.ok !== true) {
    const code = reply && typeof reply.code === 'string' ? reply.code.slice(0, 20) : 'error';
    const reason = reply && typeof reply.reason === 'string' ? reply.reason.slice(0, 300) : 'The task chat from Aside could not be read.';
    return res(['denied', 'expired', 'none', 'no_file'].includes(code) ? 'skipped' : 'failed', reason, { code });
  }
  const messages = asideRows(reply.messages);
  const truncated = reply.truncated || reply.messages?.length > CHAT_PER_RECORDING;
  const note = truncated ? 'Only the first ' + messages.length + ' messages fit.' : null;
  const conflict = () => res('failed', 'The recording changed or was deleted while the window was open. Nothing was imported.', { code: 'conflict', found: messages.length });
  const now = await Promise.resolve(deps.getSession(session.id)).catch(() => null);
  if (!sameDest(now, dest)) return conflict();
  if (!messages.length) return res('done', note, { found: 0 });
  const placed = placeMessages(messages, { start: dest.startedAt, end: dest.endedAt });
  let r;
  // guard: checked again inside the write's transaction, so nothing is added to a recording replaced meanwhile
  try { r = await deps.addChat({ sessionId: session.id, rows: placed.rows, ...(truncated && { truncated: true }), src: 'aside', live: false, agent: 'aside', sameText: true, guard: (s) => sameDest(s, dest) }); } catch (e) { r = { ok: false, message: String(e && e.message || e) }; }
  if (r && r.code === 'conflict' && r.changed) return conflict();
  if (!r || r.ok === false) return res('failed', String(r?.message || 'The recording did not take the messages.').slice(0, 300), { code: r?.code || 'error', found: messages.length });
  return res('done', note, { added: r.added || 0, duplicates: r.duplicates || 0, found: messages.length });
}

// Studio's request: only from this extension's own Studio page, its top frame and its current document. This tells
// which page asked; the bridge's window is what authorizes the import. runtime: chrome.runtime.
export function fromStudio(sender, runtime) {
  try {
    if (!sender || sender.id !== runtime.id || sender.frameId !== 0 || !sender.url || !sender.tab) return false;
    if (sender.documentLifecycle !== 'active' || typeof sender.documentId !== 'string') return false;
    const u = new URL(sender.url), own = new URL(runtime.getURL('viewer.html'));
    return u.protocol === own.protocol && u.host === own.host && u.pathname === own.pathname;
  } catch (e) {
    return false;
  }
}
