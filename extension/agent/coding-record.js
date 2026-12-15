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

export async function readCodingTask(session, bridge, target, { tail = false, preview = false, stamp } = {}) {
  const { kind } = target;
  if (!session || (preview ? session.endedAt : !session.endedAt) || session.startedBy?.via !== 'native' || !bridge.connected() || session.discardedAt || session.trim ||
      !tail && session.sourceRevision || await codingConsent(kind) !== true) return;
  const { id, startedAt: from } = session;
  const to = preview ? Date.now() : session.endedAt;
  const tailTo = Math.min(Date.now(), to + TURN_MS);
  const code = !tail && !(preview && (session.codeHidden ?? session.settings?.hideCode));
  const request = { type: 'coding-record', ...target, recording: id, from, to, key: session.startedBy.callerKey, code, usage: true,
    ...(preview && { preview: true, stamp: digest(stamp) ? stamp : null }),
    ...(tail && { tailTo }) };
  let reply = await bridge.asideRequest(request, 5000);
  if (!preview && !tail && ['unavailable', 'unlinked'].includes(reply.code)) {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (await codingConsent(kind) !== true) return;
    reply = await bridge.asideRequest(request, 5000);
  }
  if (await codingConsent(kind) !== true) return;
  if (preview && reply.ok && reply.unchanged) return { unchanged: true };
  if (!reply.ok || !digest(reply.log) || target.log && reply.log !== target.log) return { code: reply.code || 'unlinked' };
  const messages = asideRows(reply.messages, code, !preview && !tail && kind);
  const final = tail && messages.find(m => m.kind === 'result' && m.at > to && m.at <= tailTo);
  if (final && tailTo < to + TURN_MS && tailTo - final.at < 500 &&
      (kind === 'codex' ? final.trace?.usage?.tokens == null : final.trace?.usage?.sessionCostUSD == null)) return { pending: true };
  const rows = messages.filter(m => {
    if (m.task !== 1 && !m.actor) return false;
    if (!tail) return m.at >= from && m.at <= to;
    if (m.role !== 'agent') return false;
    if (m.kind === 'trace') return m.at === to && m.trace.usage?.boundary === 'stop' && m.text === 'Stop recording';
    return m.kind === 'result' && m.at > to && m.at <= tailTo;
  })
    .map(m => ({ ts: m.at, role: m.role, text: m.text, intent: m.kind, task: m.task, ...(m.actor && { actor: m.actor }), ...(m.trace && { trace: m.trace }),
      ...(m.change && { change: m.change }), ...(m.opening && m.role === 'person' && m.at === from && { opening: true }) }));
  return { rows, log: reply.log, stamp: reply.stamp, truncated: !!reply.truncated, pending: tail && tailTo < to + TURN_MS, done: reply.done,
    ...(kind === 'claude' && !preview && !tail && digest(reply.helperProof) && { helperProof: reply.helperProof }) };
}

export async function recordCoding(session, bridge, write, target, tail = false) {
  const reply = await readCodingTask(session, bridge, target, { tail });
  if (!reply?.rows) return reply;
  const { rows } = reply, { kind } = target;
  const { id, startedAt: from, endedAt: to } = session;
  const result = rows.length ? await write({ sessionId: id, rows, src: kind, agent: kind, sameText: true,
    guard: s => s.startedAt === from && s.endedAt === to && s.sourceRevision === session.sourceRevision && !s.trim && !s.discardedAt }) : { ok: true };
  return { added: result.added || 0, linked: result.ok, code: result.code, truncated: !!reply.truncated, log: reply.log,
    ...(reply.helperProof && !result.truncated && { helperProof: reply.helperProof }),
    pending: reply.pending && (!reply.done || result.changed) };
}
