import { HOST_NAME } from './protocol.js';
import { asideConsent, setConsent } from './consent.js';
import { asideRows } from './aside-chat.js';
import { studioOnly } from '../core/conversation.js';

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

export async function recordAside(session, bridge, write, task, { tail = false, checkpoint } = {}) {
  if (!session || session.discardedAt || session.trim || (!tail && session.sourceRevision) || session.asideChat === false || await asideConsent() !== true) return;
  const { id, startedAt: from } = session;
  if (checkpoint && session.endedAt) return;
  const to = checkpoint ? Date.now() - 1000 : session.endedAt;
  if (!(from > 0 && to >= from && to <= Date.now())) return;
  const owner = session.startedBy;
  if (owner && (!owner.callerKey || owner.agent !== 'aside' || owner.via !== 'page')) return;
  if (owner && checkpoint && !task) return;
  if (tail && (!owner || session.stopReason !== 'agent')) return;
  const tailTo = Math.min(Date.now(), to + TURN_MS);
  const request = { type: 'aside-record', from, to, detail: true, trace: true, linkCalls: true, usage: true,
    ...(checkpoint ? { since: checkpoint.asideSince ?? from } : {}),
    ...(tail ? { tailTo } : {}),
    ...(owner ? task ? { session: task } : { key: owner.callerKey, extensionId: chrome.runtime.id } : {}) };
  const reply = await (bridge.connected() ? bridge.asideRequest(request, timeout) : shortConnection(request));
  if (await asideConsent() !== true) return;
  if (!reply.ok) return { code: reply.code || 'skipped', pending: tail && tailTo < to + TURN_MS };
  if (tail && !reply.done && tailTo < to + TURN_MS) return { pending: true };
  const rows = asideRows(reply.messages, false, owner && !tail && !checkpoint && 'aside').filter(m => tail ? m.role === 'agent' && m.at > to && m.at <= tailTo : m.at >= from && m.at <= to)
    .map(m => ({ ts: m.at, role: m.role, text: m.text, intent: m.kind, task: m.task, ...(m.actor && { actor: m.actor }), ...(m.trace && { trace: m.trace }),
      ...(task && m.opening && m.role === 'person' && m.at === from ? { opening: true } : {}) }));
  const reconcileAside = !checkpoint && !tail;
  if (owner && reconcileAside && session.stopReason === 'agent') {
    const main = rows.filter(m => m.task === 1 && !studioOnly(m));
    const last = main.at(-1);
    const control = last?.intent === 'action' && last.trace?.tool === 'repl' && last.text === 'Stop Offview';
    const answer = control ? main.at(-2) : last;
    if (answer?.role === 'agent' && !answer.intent && /^Result:\s+\S/.test(answer.text)) {
      answer.intent = 'result';
      if (control) last.intent = 'trace';
    }
  }
  const result = !rows.length && !reconcileAside ? { ok: true } : await write({ sessionId: id, rows, src: 'aside', agent: 'aside', sameText: true, live: !!checkpoint,
    reconcileAside,
    guard: s => s.startedAt === from && s.endedAt === session.endedAt && s.sourceRevision === session.sourceRevision && !s.trim && !s.discardedAt });
  if (checkpoint && result.ok) checkpoint.asideSince = Math.max(from, Math.min(to - 1000, reply.pendingAt ?? to));
  return { added: result.added || 0, linked: !!owner, code: result.code, pending: tail && result.changed, truncated: !!(reply.truncated || result.truncated),
    ...(reply.introTruncated && { introTruncated: true, windowTruncated: !!(reply.windowTruncated || result.truncated) }) };
}
