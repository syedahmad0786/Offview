// The Task view as lanes of a clean export: the whole task as one video without its waits, for a person to watch, and
// again uncut; and each subagent alone with its conversation and its tabs, uncut and on the recording's clock. What the index says of them and of the agents is here too. Pure.
import { agentsOf, tabUsers } from './task-agents.js';
import { asideTranscript, chatHidden, studioOnly } from './conversation.js';
import { taskParts } from './task-waits.js';

const STEP = new Set(['action', 'command', 'output']);
const WORTH_MS = 5000; // less than this left out is not worth a second file
export const ANSWER_MS = 4500; // a video that ends with an answer keeps its last picture so long that it can be read

// When all of a task has been said: at Stop, or with a reply that came after it. Never past a trim.
export const taskStop = model => Math.min(Math.max(model.end, model.session?.endedAt || 0, (model.said || model.chat || []).at(-1)?.ts || 0), model.session?.trim?.to ?? Infinity);

// The end of a video: that of the recording, and longer when the last answer came just before it.
export function taskEnd(end, rows) {
  const answer = (rows || []).findLast(m => m.role === 'agent' && !studioOnly(m) && !STEP.has(m.intent) && m.ts <= end);
  return end + Math.max(0, Math.min(ANSWER_MS, (answer?.ts ?? -Infinity) + ANSWER_MS - end));
}

const conversation = model => asideTranscript(model.said || model.chat || []);
const within = (model, to) => Math.min(to, model.session?.trim?.to ?? Infinity);
const pagesOf = (model, hidden) => model.tabs.filter(t => t.kind !== 'screen' && !t.emptyReplay && !t.errorOnly && !hidden.has(t.tabId));

// -> { lanes, skipped }, each lane { tabId: null, kind: 'task', part: 'short' | 'whole' | 'agent', agent, order, title, from, to }
// short: parts, what plays of the recording. It is there only when that is less than the whole, which then says full.
export function taskLanes(model, { hidden = [], chat = true } = {}) {
  const said = conversation(model), none = { lanes: [], skipped: [] };
  if (!said.length || !pagesOf(model, new Set(hidden)).length || !(model.end > model.start)) return none;
  const skip = reason => ({ lanes: [], skipped: [{ tabId: null, kind: 'task', reason }] });
  if (chatHidden(model.session)) return skip('conversation-hidden');
  if (!chat) return skip('chat-left-out');
  const stop = taskStop(model);
  const whole = { tabId: null, kind: 'task', part: 'whole', title: model.session?.name || 'Task', from: model.start, to: within(model, taskEnd(stop, said)) }, lanes = [whole];
  const parts = taskParts(model, whole);
  if (parts.reduce((ms, p) => ms + (p.later || 0), 0) >= WORTH_MS) lanes.unshift({ ...whole, part: 'short', parts }), whole.full = true;
  let order = 0;
  for (const a of agentsOf(model, said)) {
    if (a.parentId == null) continue;
    const from = Math.max(model.start, a.start), end = Math.min(stop, a.end ?? stop);
    if (end - from >= 100) lanes.push({ tabId: null, kind: 'task', part: 'agent', agent: a.id, order: ++order, title: a.title, from, to: within(model, taskEnd(end, a.rows)) });
  }
  return { lanes, skipped: [] };
}

const at = (ms, start) => Math.max(0, Math.round(ms - start));

// The agents for the index, and who used each tab when. Words are the protected ones; clean gives them the export's own
// rule. Nothing is said of what the recording does not tell, nor of what lies outside a trimmed one.
export function indexAgents(model, startedAt, clean = text => text) {
  if (chatHidden(model.session)) return { agents: [], users: new Map() };
  const said = conversation(model), known = model.tabs.some(t => t.agents?.length);
  if (!said.length && !model.agents?.length) return { agents: [], users: new Map() };
  const { start } = model, end = taskStop(model), over = a => a.end != null && a.end <= end;
  const agents = agentsOf(model, said).filter(a => a.start < end && !(a.end <= start && a.end != null)).map(a => ({ id: a.id, parentId: a.parentId, ...(a.kind && { kind: a.kind }), title: clean(a.title), ...(a.model && { model: clean(a.model) }),
    state: a.end == null || over(a) ? a.state : 'active', startedMs: at(Math.max(start, a.start), startedAt), ...(over(a) && { endedMs: at(a.end, startedAt) }) }));
  const users = new Map();
  for (const [tabId, list] of known ? model.tabs.map(t => [t.tabId, t.agents]) : tabUsers(model, said)) {
    const spans = (list || []).filter(u => u.from < end && !(u.to != null && u.to <= start));
    if (spans.length) users.set(tabId, spans.map(u => ({ id: u.id, fromMs: at(Math.max(start, u.from), startedAt), ...(u.to != null && { toMs: at(Math.min(end, u.to), startedAt) }) })));
  }
  return { agents, users };
}

// Which tabs a Task video shows large, and when: from the view's own slots, [{ t, slots: [{ agent, tabId }] }].
export function largeSpans(slots, from, to) {
  const open = new Map(), out = [], since = new Map();
  const close = (key, t) => {
    const s = open.get(key); open.delete(key);
    if (t <= s.from || t <= from || s.from >= to) return;
    const span = { tabId: s.tabId, ...(s.agent != null && { agent: s.agent }), from: Math.max(from, s.from), to: Math.min(to, t) };
    since.set(span, s.from);
    out.push(span);
  };
  for (const { t, slots: now } of slots) {
    const keys = new Set(now.map(s => s.agent + ':' + s.tabId));
    for (const key of [...open.keys()]) if (!keys.has(key)) close(key, t);
    for (const s of now) if (!open.has(s.agent + ':' + s.tabId)) open.set(s.agent + ':' + s.tabId, { tabId: s.tabId, agent: s.agent, from: t });
  }
  for (const key of [...open.keys()]) close(key, to);
  return out.sort((a, b) => since.get(a) - since.get(b));
}
