import { HOST_NAME } from './protocol.js';
import { asideConsent, setConsent } from './consent.js';
import { asideRows } from './aside-chat.js';
import { studioOnly } from '../core/conversation.js';
import { keepNumbers, rowParts } from '../core/agent-parts.js';

const promptUrl = () => chrome.runtime.getURL('aside-permission.html');
const timeout = 5000;

function shortConnection(request) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(HOST_NAME);
    const timer = setTimeout(() => finish(null), timeout);
    function finish(value) {
      clearTimeout(timer);
      port.disconnect();
      if (value) resolve(value);
      else reject(new Error('Aside bridge unavailable'));
    }
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      finish(null);
    });
    port.onMessage.addListener((m) => {
      if (request ? m.type === 'aside-record' : ['hello', 'status'].includes(m.type)) finish(m);
    });
    if (request) port.postMessage({ ...request, id: 1 });
  });
}

let prompting;
export async function promptAside(bridge) {
  if (prompting || await asideConsent() !== null) return;
  prompting = (async () => {
    const available = bridge.connected() ? bridge.asideAvailable() : (await shortConnection()).asideAvailable;
    if (!available || await asideConsent() !== null) return;
    if ((await chrome.tabs.query({ url: promptUrl() })).length) return;
    await chrome.windows.create({ url: promptUrl(), type: 'popup', width: 510, height: 390 });
  })().finally(() => { prompting = null; });
  return prompting;
}

export async function answerAside(msg, sender) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || sender.url !== promptUrl() ||
      typeof msg.allow !== 'boolean' || await asideConsent() !== null) return { ok: false };
  await setConsent({ asideChat: msg.allow });
  return { ok: true };
}

export const TURN_MS = 180000;

// The linked task's turn state for a running "Record this" recording (core/task-end.js); null when it cannot be known.
// { unsure: true } when no answer came in time: asked again, it can come. stop: asked for the agent's Stop, which
// decides by it whether the recording goes on; it goes before other reads.
export async function asideTurn(bridge, startedAt, task, stop = false) {
  if (!task || await asideConsent() !== true) return null;
  const request = { type: 'aside-record', from: startedAt, to: Date.now(), session: task, turn: true, ...(stop && { stop }) };
  const reply = await (bridge.connected() ? bridge.asideRequest(request, stop ? 2500 : 2000) : shortConnection(request)).catch(() => null);
  if (reply?.ok) return reply.turn || null;
  return LASTING.has(reply?.code) ? null : { state: 'unknown', at: null, unsure: true };
}

// Before Start, when other Aside tasks record: is this task in one of their recordings already? null when Aside's list
// cannot say, also after asking again: a recording too many is named and can be deleted, one that never began is lost.
export async function sameTask(bridge, session, activeParents) {
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, 500));
    const now = Date.now();
    const link = await bridge.asideRequest({ type: 'aside-record', from: now, to: now, session, activeParents }, 3000).catch(() => null);
    if (link?.ok) return link;
    if (LASTING.has(link?.code)) return null;
  }
  return null;
}

const FAILED = {
  off: 'Aside’s task log is off in Offview Settings', no_file: 'Aside’s files were not found on this computer',
  schema: 'the layout of Aside’s files is not one Offview knows', unlinked: 'no Aside task matched this recording',
  unknown: 'this task was not found in Aside’s files', slow: 'Aside’s files took too long to read', late: 'Aside’s files took too long to read',
  bridge: 'the Offview bridge did not answer', busy: 'the Offview bridge was busy', no_sqlite: 'the bridge needs Node 22.13 or later',
};
const LASTING = new Set(['no_file', 'schema', 'no_sqlite', 'unlinked', 'bad_request']);

// What the recording's row says of its Aside chat (agent/aside-tabs.js asideNotice): what was read and what was not.
// until: how far the checkpoints had read, when Stop could read nothing.
export function chatReport(result, until) {
  if (!result) return { missing: FAILED.off };
  if (result.code || result.unknown) return { ...(until && !result.unknown && { until }), missing: FAILED[result.unknown ? 'unknown' : result.code] || 'Aside’s files could not be read' };
  const { helpers, reply, truncated, introTruncated, windowTruncated } = result;
  return { ...(helpers?.read && { helpers: helpers.read }), ...(helpers?.missing && { helpersMissing: helpers.missing }),
    ...(helpers?.working && { helpersWorking: true }), ...(truncated && (!introTruncated || windowTruncated) && { cut: true }), ...(reply && { reply }) };
}

export async function recordAside(session, bridge, write, task, { tail = false, checkpoint, retry = false } = {}) {
  if (!session || session.discardedAt || session.trim || session.asideChat === false || await asideConsent() !== true) return;
  // sealed before the chat was read (Stop took very long): asked for again like any other late read
  if (!tail && !retry && session.sourceRevision) return session.startedBy && !checkpoint ? { code: 'late', retry: true } : undefined;
  const { id, startedAt: from } = session;
  if (checkpoint && session.endedAt) return;
  const to = checkpoint ? Date.now() - 1000 : session.endedAt;
  if (!(from > 0 && to >= from && to <= Date.now())) return;
  const owner = session.startedBy;
  if (owner && (!owner.callerKey || owner.agent !== 'aside' || owner.via !== 'page')) return;
  if (owner && checkpoint && !task) return;
  if (tail && (!owner || session.stopReason !== 'agent')) return;
  const tailTo = Math.min(Date.now(), to + TURN_MS);
  const request = { type: 'aside-record', from, to, detail: true, trace: true, linkCalls: true, usage: true, parts: true,
    ...(checkpoint ? { since: checkpoint.asideSince ?? from, live: true } : tail ? {} : { report: true }),
    ...(tail ? { tailTo } : {}),
    ...(owner ? task ? { session: task } : { key: owner.callerKey, extensionId: chrome.runtime.id } : {}) };
  const reply = await (bridge.connected() ? bridge.asideRequest(request, checkpoint ? 2000 : 4000) : shortConnection(request))
    .catch(e => { if (checkpoint || !owner) throw e; return { ok: false, code: 'bridge' }; });
  if (await asideConsent() !== true) return;
  if (!reply.ok) return { code: reply.code || 'skipped', pending: tail && tailTo < to + TURN_MS, ...(owner && !tail && !LASTING.has(reply.code) && { retry: true }) };
  // The closing reply is saved while an answer to what the person asked before Stop is still on its way.
  const waits = tail && !reply.done && tailTo < to + TURN_MS;
  if (waits && !(reply.closedAt > to)) return { pending: true };
  const upTo = waits ? reply.closedAt : tailTo;
  Object.assign(reply, keepNumbers(reply, session.agents));
  const helper = tail && reply.messages.some(m => m.actor);   // the helper that recorded says the closing words
  const rows = asideRows(reply.messages, false, owner && (!tail || helper) && 'aside', !!checkpoint || helper).filter(m => tail ? m.role === 'agent' && m.at > to && m.at <= upTo : m.at >= from && m.at <= to)
    .map(m => ({ ts: m.at, role: m.role, text: m.text, intent: m.kind, task: m.task, ...(m.actor && { actor: m.actor }), ...(m.trace && { trace: m.trace }), ...rowParts(m),
      ...(task && m.opening && m.role === 'person' && m.at === from ? { opening: true } : {}) }));
  const reconcileAside = !checkpoint && !tail;
  if (owner && reconcileAside && ['agent', 'task_ended'].includes(session.stopReason)) {
    const main = rows.filter(m => m.task === 1 && !studioOnly(m));
    const last = main.at(-1);
    const control = last?.intent === 'action' && last.trace?.tool === 'repl' && last.text === 'Stop Offview';
    const answer = control ? main.at(-2) : last;
    if (answer?.role === 'agent' && !answer.intent && /^Result:\s+\S/.test(answer.text)) {
      answer.intent = 'result';
      if (control) last.intent = 'trace';
    }
  }
  // What a checkpoint saved stays when Stop could not read that far back, or not that helper.
  const cut = reply.truncated && (!reply.introTruncated || reply.windowTruncated);
  const oldest = cut ? Math.min(...rows.filter(m => !m.opening).map(m => m.ts)) : -Infinity;
  const unread = cut || reply.helpers?.missing > 0;
  const covered = row => row.actor ? !unread : row.ts >= oldest;
  // Helpers this read did not cover keep what an earlier one knew of them.
  const agents = !tail && Array.isArray(reply.agents) && { list: reply.agents, partial: unread };
  const result = !rows.length && !reconcileAside ? { ok: true } : await write({ sessionId: id, rows, src: 'aside', agent: 'aside', sameText: true, live: !!checkpoint,
    reconcileAside: reconcileAside && (unread ? covered : true), ...(agents && { agents }), ...(reply.truncated && { truncated: true }),
    guard: s => s.startedAt === from && s.endedAt === session.endedAt && s.sourceRevision === session.sourceRevision && !s.trim && !s.discardedAt });
  if (checkpoint && result.ok) checkpoint.asideSince = Math.max(from, Math.min(to - 1000, reply.pendingAt ?? to));
  return { added: result.added || 0, linked: !!owner, code: result.code, pending: waits || tail && result.changed,
    ...(reply.unknown && !rows.length && { unknown: true }), ...(reply.helpers && { helpers: reply.helpers }), ...(tail && { reply: !reply.done ? reply.closedAt > to ? 'unanswered' : 'missing' : result.ok && rows.some(m => !m.intent || m.intent === 'result') ? 'saved' : 'none' }), truncated: !!(reply.truncated || result.truncated),
    ...(reply.introTruncated && { introTruncated: true, windowTruncated: !!(reply.windowTruncated || result.truncated) }) };
}
