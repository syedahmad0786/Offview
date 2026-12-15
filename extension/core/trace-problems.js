import { chatHidden } from './conversation.js';
import { isMinorStep, stepText } from './session.js';

const WAIT_MS = 30000;
const REPEATS = 3;
export const problemTypes = {
  error: { label: 'Tool error', icon: 'triangle-alert', rule: 'A tool reported an error.' },
  retry: { label: 'Retry', icon: 'rotate-ccw', rule: 'The next action matched the failed one.' },
  loop: { label: 'Loop', icon: 'refresh-cw', rule: `${REPEATS} identical steps with no recorded progress.` },
  wait: { label: 'Long wait', icon: 'clock', rule: `At least ${WAIT_MS / 1000}s between messages or steps.` },
  question: { label: 'Question', icon: 'message-square', rule: 'The agent asked the person a question.' },
  refused: { label: 'Refused', icon: 'ban', rule: 'A request was explicitly declined.' },
};
export const problemRule = p => p.kind === 'wait' ? `${Math.floor(p.duration / 1000)}s gap · ${problemTypes.wait.rule}` : problemTypes[p.kind].rule;

const task = row => row.task ?? row.src;
const asks = m => m.intent === 'question' || (!m.intent || m.intent === 'result' || m.intent === 'plan') && /\?\s*$/.test(m.text);
const declined = text => /^(?:no(?:,? thanks)?|deny|denied|reject(?:ed)?|declined?|cancel)[.!]?$/i.test(text.trim());
const failure = m => m.trace?.outcome || (m.intent === 'action' && !m.trace?.tool &&
  (m.text === 'Error' ? 'error' : m.text === 'Refused' ? 'refused' : null));

function action(m, next) {
  const paired = next?.intent === 'command' && m.ts === next.ts && task(m) === task(next) &&
    !next.trace?.tool && (!next.trace?.call || next.trace.call === m.trace?.call);
  const command = m.intent === 'command' ? m : paired ? next : null;
  const { tool, sources, call } = m.trace || {};
  const title = command?.text || m.text;
  const generic = !command && /^(?:Used [\w.:-]+|Changed a file)$/.test(title);
  const incomplete = !sources?.length && (generic || /\[(?:hidden|local file|secret)\]/i.test(title)) || sources?.some(s => s.partial);
  return { title, call, key: incomplete ? null : JSON.stringify([tool, title, sources]), paired: command === next && !!command };
}

export function traceProblems(model) {
  if ((!model.chat?.length && !model.live) || chatHidden(model.session)) return [];
  const rows = model.traceRows || model.chat, steps = model.steps || [];
  const markers = [], tasks = new Map(), calls = new Map();
  const multi = rows.some(m => m.actor);
  const stop = model.session?.endedAt ?? model.end;
  let lastAt, page, progress = 0;
  function tick(ts) {
    if (ts <= stop && ts - lastAt >= WAIT_MS) markers.push({ kind: 'wait', ts: lastAt + WAIT_MS, duration: ts - lastAt });
    lastAt = ts;
  }
  let i = 0, j = 0;
  while (i < rows.length || j < steps.length) {
    if (j < steps.length && (i === rows.length || steps[j].ts < rows[i].ts)) {
      const s = steps[j++];
      if (s.ts < model.start || s.ts > model.end || isMinorStep(s)) continue;
      tick(s.ts);
      progress++;
      const key = s.kind === 'click' && s.target && !s.urlPartial && JSON.stringify([s.tabId, s.url, s.context, s.target]);
      page = key && { key, count: page?.key === key ? page.count + 1 : 1 };
      if (page?.count === REPEATS) markers.push({ kind: 'loop', ts: s.ts, title: stepText(s), tabId: s.tabId });
      continue;
    }
    const m = rows[i++], { ts } = m;
    if (ts < model.start || ts > model.end || m.intent === 'thinking' || m.intent === 'checklist' || m.trace?.usage?.boundary) continue;
    tick(ts);
    page = null;
    const id = task(m), prev = tasks.get(id);
    const agent = multi ? { agentId: m.actor?.id ?? 1 } : null;
    if (m.role === 'person') {
      if (prev?.asked && declined(m.text)) markers.push({ kind: 'refused', ts, title: prev.asked, ...agent });
      tasks.delete(id);
      continue;
    }
    const link = m.trace?.call && `${id}:${m.trace.call}`;
    const kind = failure(m);
    if (kind) {
      const failed = link ? calls.get(link) : prev?.action;
      markers.push({ kind, ts, title: failed?.title, ...agent });
      tasks.set(id, { ...prev, failed: failed?.key });
    } else if (asks(m)) {
      markers.push({ kind: 'question', ts, title: m.text, ...agent });
      tasks.set(id, { asked: m.text });
    } else if (m.intent === 'command' && prev?.action?.paired && prev.ts === ts) {
      prev.action.paired = false;
    } else if (m.intent === 'action' || m.intent === 'command' || m.intent === 'trace') {
      const current = action(m, rows[i]);
      if (link) calls.set(link, calls.has(link) ? null : current);
      const count = current.key && prev?.progress === progress && prev.action?.key === current.key ? prev.count + 1 : 1;
      if (current.key && current.key === prev?.failed) markers.push({ kind: 'retry', ts, title: current.title, ...agent });
      if (count === REPEATS) markers.push({ kind: 'loop', ts, title: current.title, ...agent });
      tasks.set(id, { action: current, ts, count, progress });
    } else if (m.intent === 'output' && prev) {
      prev.count = 0;
    } else tasks.delete(id);
  }
  return markers;
}
