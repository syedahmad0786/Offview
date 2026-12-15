import { chatHidden, codingRow, taskRow } from './conversation.js';
import { stepText } from './session.js';
import { pageSource } from './trace-facts.js';
import { traceTime } from './trace-time.js';
import { actorId, agentLanes } from './agent-lanes.js';

const pageSteps = new Set(['nav', 'spa', 'open', 'visit', 'click', 'type', 'select', 'key', 'toggle', 'scroll']);
const taskOf = m => m.task ? `task:${m.task}` : m.src || 'post';
const callOf = m => m.trace?.call && `${taskOf(m)}:${m.trace.call}`;

function legacyNames(m) {
  if (m.src !== 'aside' || m.intent !== 'action' || !m.text.startsWith('Used ')) return {};
  const label = m.text.slice(5);
  if (label.endsWith(' skill')) return { skill: label.slice(0, -6) };
  const tools = [];
  for (const word of label.split(', ')) {
    const hit = /^([a-zA-Z0-9_.:-]{1,64})(?: \((\d{1,5})×\))?$/.exec(word);
    if (!hit) return {};
    tools.push({ name: hit[1], count: Number(hit[2]) || 1 });
  }
  return { tools };
}

function chatSteps(model, inside, lanes) {
  const steps = [], requests = [], replies = new Set();
  const previous = new Map(), calls = new Map(), lastReply = new Map();
  const action = m => codingRow(m) && m.intent === 'action';
  const actions = model.chat.flatMap((m, i) => action(m) ? [i] : []);
  let next = 0, chatIndex = -1;
  const rows = model.traceRows || model.chat;
  for (const [i, m] of rows.entries()) {
    if (m.intent !== 'trace') chatIndex++;
    const index = action(m) ? actions[next++] : undefined;
    const task = taskOf(m), prior = previous.get(task);
    if (m.role === 'person') lastReply.delete(task);
    else if (m.intent === 'result') {
      replies.delete(lastReply.get(task));
      lastReply.set(task, m);
      if (inside(m)) replies.add(m);
    }
    if (!inside(m)) continue;
    const usage = taskRow(m) && m.role === 'agent' && m.trace?.usage;
    if (usage?.boundary) {
      steps.push({ ts: m.ts, task, title: usage.boundary === 'start' ? 'Start recording' : 'Stop recording', sources: [], usage, usageOnly: true,
        ...(lanes.length && { agentId: actorId(m) }) });
      continue;
    }
    previous.set(task, m);
    if (m.role === 'person') { requests.push(m); continue; }
    if (usage && (!m.intent || m.intent === 'plan' || m.intent === 'result')) {
      const reply = m.intent === 'result';
      steps.push({ ts: m.ts, task, title: reply ? 'Agent reply' : 'Agent message', sources: [], usage, usageOnly: true, reply,
        ...(lanes.length && { agentId: actorId(m), chatIndex }) });
      continue;
    }
    if (m.intent === 'result') continue;
    const facts = m.trace?.tool || m.trace?.skill || m.trace?.outcome ? m.trace : null;
    if (!facts && m.intent !== 'action' && m.intent !== 'command' && m.intent !== 'question' && m.intent !== 'checklist') continue;
    if (facts?.outcome || !facts && (m.text === 'Error' || m.text === 'Refused' || m.intent === 'command' && prior?.intent === 'action')) continue;
    const link = callOf(m);
    const call = link && calls.get(link);
    if (facts?.skill && !facts.tool && call?.tools?.some(t => t.name === 'read_file')) {
      call.skill = facts.skill;
      continue;
    }
    const names = facts ? { tools: facts.tool ? [{ name: facts.tool, count: 1 }] : [], skill: facts.skill } : legacyNames(m);
    const step = { ts: m.ts, task, title: m.intent === 'checklist' ? 'Checklist' : m.text, ...names, sources: facts?.sources || [], ...(usage && { usage }) };
    if (lanes.length) {
      step.agentId = actorId(m);
      if (m.intent !== 'trace') step.chatIndex = chatIndex;
    }
    const command = rows[i + 1];
    if (m.intent === 'action' && command?.intent === 'command' && command.role === 'agent' && command.ts === m.ts && command.src === m.src &&
        taskOf(command) === task && !command.trace?.tool && (!command.trace?.call || command.trace.call === m.trace?.call)) {
      step.commandIndex = i + 1;
    }
    if (model.chat[index]?.change) step.codeIndex = index;
    if (prior?.role === 'agent' && (!prior.intent || prior.intent === 'plan' || prior.intent === 'thinking')) {
      step.reason = { text: prior.text, hidden: prior.intent === 'thinking' };
    }
    if (link && facts?.tool) calls.set(link, calls.has(link) ? null : step);
    steps.push(step);
  }
  for (const lane of lanes) {
    const step = lane.call && calls.get(`task:${lane.parentId}:${lane.call}`);
    if (step) step.launched = lane.id;
  }
  return { steps, requests, replies: [...replies] };
}

function addPages(model, steps, inside) {
  const first = new Map();
  const tabs = new Map(model.tabs.filter(t => t.kind !== 'screen' && !t.errorOnly).map(t => [t.tabId, t]));
  for (const s of model.steps) {
    if (!inside(s) || !tabs.has(s.tabId) || !pageSteps.has(s.kind)) continue;
    const source = pageSource(s.url, s.urlPartial);
    const key = `${s.tabId}:${s.url}`;
    if (source && !first.has(key)) first.set(key, s.ts);
    steps.push({ ts: s.ts, tabId: s.tabId, title: stepText(s), sources: source ? [source] : [] });
  }
  for (const tab of tabs.values()) {
    for (const p of [{ ts: tab.start, url: tab.firstUrl || tab.url, urlPartial: tab.firstUrlPartial }, ...(tab.navs || [])]) {
      const key = `${tab.tabId}:${p.url}`;
      if (!Number.isFinite(p.ts) || !inside(p) || first.get(key) <= p.ts) continue;
      const source = pageSource(p.url, p.urlPartial);
      if (!source) continue;
      first.set(key, p.ts);
      steps.push({ ts: p.ts, tabId: tab.tabId, title: 'Page recorded', sources: [source] });
    }
  }
}

export function browserTraceSteps(model) {
  const steps = [];
  addPages(model, steps, s => s.ts >= model.start && s.ts <= model.end);
  return steps.sort((a, b) => a.ts - b.ts);
}

function groupOf(source) {
  if (source.kind === 'page') return new URL(source.value).host;
  if (source.kind === 'file') return source.value.includes('/') ? source.value.split('/')[0] : 'Files';
  return 'Searches';
}

export function sourceLabel(source) {
  if (source.kind !== 'page') return source.value;
  const url = new URL(source.value);
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch {}
  return url.host + (path === '/' ? '' : path.replace(/[\u0000-\u001f]/g, ' '));
}

function recordUse(items, name, step, count = 1) {
  if (!items.has(name)) items.set(name, { name, count: 0, first: step.ts });
  items.get(name).count += count;
}

export function agentTrace(model, range = null, agentId = null) {
  if ((!model.chat?.length && !model.live) || chatHidden(model.session)) return null;
  const from = Math.max(model.start ?? -Infinity, range?.from ?? -Infinity);
  const to = Math.min(model.end ?? Infinity, range?.to ?? Infinity);
  const inside = m => m.ts >= from && m.ts <= to;
  const lanes = agentLanes(model.traceRows || model.chat);
  let { steps, requests, replies } = chatSteps(model, inside, lanes);
  addPages(model, steps, inside);
  steps.sort((a, b) => a.ts - b.ts);
  if (lanes.length) {
    for (const [i, step] of steps.entries()) {
      step.number = i + 1;
      const child = step.launched && lanes.find(l => l.id === step.launched);
      if (child) { child.step = step.number; child.start = step.ts; }
    }
    if (agentId) {
      requests = requests.filter(m => actorId(m) === agentId);
      replies = replies.filter(m => actorId(m) === agentId);
    }
  }
  const time = traceTime(model, { steps, requests, replies, lanes }, from, to, lanes.length && agentId);
  if (lanes.length && agentId) steps = steps.filter(s => s.agentId === agentId);
  const tools = new Map(), skills = new Map(), sources = new Map(), groups = new Map();
  for (const [index, step] of steps.entries()) {
    step.index = index;
    for (const tool of step.tools || []) recordUse(tools, tool.name, step, tool.count);
    if (step.skill) recordUse(skills, step.skill, step);
    for (const s of step.sources) {
      const key = `${s.kind}:${s.value}`;
      if (!sources.has(key)) {
        const name = groupOf(s);
        const group = `${s.kind}:${name}`;
        if (!groups.has(group)) groups.set(group, { kind: s.kind, name, items: [] });
        const source = { kind: s.kind, value: s.value, uses: [], cited: false };
        sources.set(key, source);
        groups.get(group).items.push(source);
      }
      sources.get(key).uses.push(index);
    }
  }
  const answers = replies.map(reply => {
    const matches = new Map();
    for (const hit of reply.text.matchAll(/\[[^\]\n]+\]\((https?:\/\/[^\s()]+)\)|(?:^|\s|<)(https?:\/\/[^\s<>()[\]]+)/gi)) {
      const dest = pageSource(hit[1] || hit[2].replace(/[.,;!?]+$/, ''));
      if (!dest || dest.partial) continue;
      const source = sources.get(`page:${dest.value}`);
      if (!source) continue;
      const use = source.uses.find(i => {
        const step = steps[i];
        return step.ts <= reply.ts && (!step.task || step.task === taskOf(reply)) &&
          step.sources.some(s => s.kind === 'page' && !s.partial && s.value === dest.value);
      });
      if (use == null) continue;
      source.cited = true;
      matches.set(source, { ...dest, step: use });
    }
    return { ...reply, sources: [...matches.values()] };
  });
  return { steps, requests, replies: answers, time, ...(lanes.length && { lanes }), sources: [...sources.values()], groups: [...groups.values()],
    tools: [...tools.values()], skills: [...skills.values()] };
}
