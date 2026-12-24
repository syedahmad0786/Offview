import { codingConsent, setConsent } from './consent.js';
import { asideRows } from './aside-chat.js';
import { TURN_MS } from './aside-record.js';

const kinds = ['claude', 'codex'];
const digest = value => typeof value === 'string' && /^[0-9a-f]{24}$/.test(value);
const promptUrl = kind => chrome.runtime.getURL(`aside-permission.html?agent=${kind}`);

export function codingTarget(req) {
  if (req?.cmd !== 'start' || !['mcp', 'cli'].includes(req.client) || !kinds.includes(req.coding?.kind)) return;
  const { kind, log, call } = req.coding;
  if (log != null && !digest(log) || call != null && !digest(call)) return;
  return { kind, ...(log && { log }), ...(call && { call }) };
}

export async function answerCoding({ kind, allow }, sender) {
  if (!kinds.includes(kind) || sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
      sender.url !== promptUrl(kind) || typeof allow !== 'boolean' || await codingConsent(kind) !== null) return { ok: false };
  await setConsent({ [kind + 'Chat']: allow });
  return { ok: true };
}

const ASK_MS = 5000;           // Stop waits no longer for the log
const LATE_ASK_MS = 300000;    // after Stop nobody waits
// what may be otherwise a moment later: no answer in time, a file held by another program, a log not written yet
const BUSY = new Set(['slow', 'error']), NOT_THERE = new Set(['unavailable', 'unlinked']);

// The log's messages as chat rows: those inside the recording, or with tailTo the closing reply after it.
export function codingRows(messages, { from, to, tailTo = null }) {
  return messages.filter(m => {
    if (m.task !== 1 && !m.actor) return false;
    if (tailTo == null) return m.at >= from && m.at <= to;
    if (m.role !== 'agent') return false;
    if (m.kind === 'trace') return m.at === to && m.trace.usage?.boundary === 'stop' && m.text === 'Stop recording';
    return m.kind === 'result' && m.at > to && m.at <= tailTo;
  })
    .map(m => ({ ts: m.at, role: m.role, text: m.text, intent: m.kind, task: m.task, ...(m.actor && { actor: m.actor }), ...(m.trace && { trace: m.trace }),
      ...(m.change && { change: m.change }), ...(m.opening && m.role === 'person' && m.at === from && { opening: true }) }));
}

// What a log says after Stop, as chat rows. null: the reply is there, but its usage is still being written.
export function closingRows(kind, reply, { from, to, tailTo, last }) {
  const messages = asideRows(reply.messages);
  const final = messages.find(m => m.kind === 'result' && m.at > to && m.at <= tailTo);
  if (final && !last && tailTo - final.at < 500 &&
      (kind === 'codex' ? final.trace?.usage?.tokens == null : final.trace?.usage?.sessionCostUSD == null)) return null;
  return codingRows(messages, { from, to, tailTo });
}

export async function readCodingTask(session, bridge, target, { tail = false, preview = false, late = false, stamp } = {}) {
  const { kind } = target;
  if (!session || (preview ? session.endedAt : !session.endedAt) || session.startedBy?.via !== 'native' || !bridge.connected('coding-record') || session.discardedAt || session.trim ||
      !tail && !late && session.sourceRevision || await codingConsent(kind) !== true) return;
  const { id, startedAt: from } = session;
  const to = preview ? Date.now() : session.endedAt;
  const tailTo = Math.min(Date.now(), to + TURN_MS);
  const code = !tail && !(preview && (session.codeHidden ?? session.settings?.hideCode));
  const request = { type: 'coding-record', ...target, recording: id, from, to, name: session.name, key: session.startedBy.callerKey, code, usage: true,
    ...(preview && { preview: true, stamp: digest(stamp) ? stamp : null }),
    ...(tail && { tailTo }) };
  const ask = () => bridge.asideRequest(request, late || tail ? LATE_ASK_MS : ASK_MS).catch(error => { if (preview || tail) throw error; return { ok: false, code: 'slow' }; });
  let reply = await ask();
  if (!preview && !tail && ['unavailable', 'unlinked'].includes(reply.code)) {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (await codingConsent(kind) !== true) return;
    reply = await ask();
  }
  if (await codingConsent(kind) !== true) return;
  if (preview && reply.ok && reply.unchanged) return { unchanged: true };
  if (!reply.ok || !digest(reply.log) || target.log && reply.log !== target.log) return { code: reply.code || 'unlinked', ...(!preview && !tail && (BUSY.has(reply.code) ? { retry: true, busy: true } : NOT_THERE.has(reply.code) && { retry: true })) };
  const rows = tail ? closingRows(kind, reply, { from, to, tailTo, last: tailTo === to + TURN_MS }) :
    codingRows(asideRows(reply.messages, code, !preview && kind), { from, to });
  if (!rows) return { pending: true };
  return { rows, ...(!preview && !tail && Array.isArray(reply.agents) && { agents: reply.agents, uses: reply.uses }), log: reply.log, stamp: reply.stamp, truncated: !!reply.truncated, pending: tail && tailTo < to + TURN_MS, done: reply.done,
    ...(kind === 'claude' && !preview && !tail && digest(reply.helperProof) && { helperProof: reply.helperProof }) };
}

// late: the whole chat, asked for again after Stop
export async function recordCoding(session, bridge, write, target, tail = false, late = false) {
  const reply = await readCodingTask(session, bridge, target, { tail, late });
  if (!reply?.rows) return reply;
  return saveCoding(session, write, target.kind, reply, late);
}

// What another process read of an ended recording's log (agent/chat-source.mjs), checked like an answer to this one.
export function wholeChat(session, write, kind, reply) {
  if (!kinds.includes(kind) || !reply?.ok || !Array.isArray(reply.messages)) return { added: 0 };
  const rows = codingRows(asideRows(reply.messages, true, kind), { from: session.startedAt, to: session.endedAt });
  return saveCoding(session, write, kind, { rows, ...(Array.isArray(reply.agents) && { agents: reply.agents, uses: reply.uses }), truncated: !!reply.truncated }, true);
}

async function saveCoding(session, write, kind, reply, late) {
  const { rows } = reply;
  const { id, startedAt: from, endedAt: to } = session;
  const result = rows.length ? await write({ sessionId: id, rows, ...(reply.agents && { agents: { list: reply.agents.map(a => ({ ...a, kind })), uses: reply.uses } }), ...(reply.truncated && { truncated: true }), src: kind, agent: kind, sameText: true,
    guard: s => s.startedAt === from && s.endedAt === to && (late || s.sourceRevision === session.sourceRevision) && !s.trim && !s.discardedAt }) : { ok: true };
  return { added: result.added || 0, linked: result.ok, code: result.code, truncated: !!(reply.truncated || result.truncated), log: reply.log,
    ...(reply.helperProof && !result.truncated && { helperProof: reply.helperProof }),
    pending: reply.pending && (!reply.done || result.changed) };
}
