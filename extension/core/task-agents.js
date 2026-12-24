// Who worked in a task: the main agent and each subagent, with name, model, state and time, as known at a moment of the
// recording. From model.agents where the recorder kept it, and from the chat rows otherwise. Pure.
import { actorId, actorName } from './agent-lanes.js';
import { hideHome } from './aside-display.js';
import { studioOnly } from './conversation.js';

export const AGENT_COLORS = 8;

export const rowsOf = (chat, id) => (chat || []).filter(m => actorId(m) === id && !studioOnly(m));

const same = m => [m.ts, actorId(m), m.intent || '', m.text].join('\n');
const tracesOf = model => new Map((model.traceRows || []).filter(m => m.trace).map(m => [same(m), m.trace]));

// A command as a step's title, for an agent that gives none: "Ran git status", without paths, addresses and options.
export function commandTitle(command) {
  const words = String(command || '').replace(/^\s*(?:cd\s+\S+\s*&&\s*)?(?:\w+=\S*\s+)*/, '').split(/\s+/);
  const name = (words[0] || '').replace(/^['"]|['"]$/g, '').split(/[\\/]/).at(-1), next = words[1] || '';
  return !/^[\w.+-]{1,40}$/.test(name) ? 'Ran a command' : 'Ran ' + name + (/^[a-z][\w.:-]{1,30}$/i.test(next) ? ' ' + next : '');
}

// The rows of one agent with each tool call as one step: its title, its command, when its result came and whether it
// worked. What starts a subagent is left out, because the subagent has a line of its own.
function steps(rows, traces, launches) {
  const out = [], calls = new Map();
  for (const m of rows) {
    const trace = traces.get(same(m)), call = trace?.call, step = call && calls.get(call);
    if (call && launches.has(call)) continue;
    if (step && m.intent === 'command') {
      step.command = m;
      if (/^Used \S+$/.test(step.text)) step.text = commandTitle(m.text);
    }
    else if (step && (m.intent === 'output' || trace.outcome)) {
      step.endedAt ??= m.ts;
      step.ok ??= trace.outcome ? false : trace.succeeded ? true : undefined;
    } else {
      const row = call && (m.intent === 'action' || m.intent === 'command') ? { ...m } : m;
      if (row !== m) calls.set(call, row);
      if (row.intent === 'command' && row !== m) Object.assign(row, { intent: 'action', command: m, text: commandTitle(m.text) });
      out.push(row);
    }
  }
  return out;
}

// Who used a tab, for recordings that do not say: the agent whose command names the page's address while the tab goes
// there. An address that two agents name at that moment decides nothing. -> Map(tabId -> [{ id, from }])
export function tabUsers(model, chat = model.chat) {
  const traces = tracesOf(model), calls = new Map();
  for (const m of chat || []) {
    const trace = traces.get(same(m));
    if (!trace?.call) continue;
    const key = actorId(m) + trace.call, c = calls.get(key) || { id: actorId(m), from: m.ts, to: null, pages: new Set() };
    calls.set(key, c);
    if (m.intent === 'output' || trace.outcome) c.to = m.ts;
    for (const url of [...(trace.sources || []).filter(s => s.kind === 'page').map(s => s.value), ...(m.intent === 'command' ? m.text.match(/https?:\/\/[^\s'"<>|;)]+/g) || [] : [])]) if (plainPage(url)) c.pages.add(plainPage(url));
  }
  return usersOfTabs([...calls.values()], model.tabs);
}

export const plainPage = url => { try { const u = new URL(url); return u.host + decodeURI(u.pathname).replace(/\/$/, ''); } catch { return null; } };

// calls: [{ id, from, to, pages: Set }]; tabs: [{ tabId, start, navs, openedFrom }]. A tab opened from a page (a link)
// belongs to the agent that had that page's tab.
export function usersOfTabs(calls, tabs) {
  const users = new Map();
  for (const tab of tabs) for (const nav of tab.navs || []) {
    const page = plainPage(nav.url), ids = new Set(calls.filter(c => c.pages.has(page) && c.from <= nav.ts && nav.ts <= (c.to ?? Infinity)).map(c => c.id));
    if (ids.size !== 1) continue;
    const [id] = ids, list = users.get(tab.tabId) || [];
    if (list.at(-1)?.id !== id) users.set(tab.tabId, [...list, { id, from: list.length ? nav.ts : Math.min(tab.start, nav.ts) }]);
  }
  for (const tab of tabs.filter(t => t.openedFrom != null).sort((a, b) => a.start - b.start)) {
    const by = users.get(tab.openedFrom)?.findLast(u => u.from <= tab.start), own = users.get(tab.tabId);
    if (by && !(own?.[0].from <= tab.start)) users.set(tab.tabId, [{ id: by.id, from: tab.start }, ...(own || []).filter((u, i) => i || u.id !== by.id)]);
  }
  return users;
}

// The agents of a model in the order they started: [{ id, parentId, title, model, effort, color, start, end, state, rows }].
// state and end are how it ended; agentAt says what was known at a moment.
export function agentsOf(model, chat = model.chat) {
  const told = new Map((model.agents || []).map(a => [a.id, a]));
  const ids = new Set([...told.keys(), ...(chat || []).map(actorId)]), traces = tracesOf(model);
  const launches = new Map((chat || []).filter(m => m.actor?.call).map(m => [m.actor.call, m.actor.id]));
  const started = new Map((chat || []).flatMap(m => { const id = launches.get(traces.get(same(m))?.call); return id == null ? [] : [[id, m.ts]]; }).reverse());
  const list = [...ids].map(id => {
    const a = told.get(id) || {}, own = rowsOf(chat, id), said = steps(own, traces, launches), inputs = (a.inputs || []).map(m => ({ ts: m.at, role: 'person', intent: 'instruction', text: m.text }));
    const rows = inputs.length ? [...inputs, ...said].sort((x, y) => x.ts - y.ts) : said, actor = rows.find(m => m.actor)?.actor;
    const result = rows.findLast(m => m.intent === 'result');
    const parentId = a.parentId !== undefined ? a.parentId : actor?.parentId ?? null;
    const start = a.startedAt ?? started.get(id) ?? rows[0]?.ts ?? model.start;
    const end = a.endedAt ?? (parentId != null && result && rows.at(-1) === result ? result.ts : null);
    return { id, parentId, kind: a.kind || actor?.kind || own.find(m => m.src)?.src || '', title: a.title || (parentId == null ? model.session?.name || actorName(id) : actorName(id)), model: modelName(a.model || own.map(m => traces.get(same(m))?.usage?.model).find(Boolean)), effort: a.effort || '',
      start, end, state: a.state && a.state !== 'active' ? a.state : end != null ? 'complete' : 'active', turns: a.turns || null, rows };
  }).sort((a, b) => (a.parentId != null) - (b.parentId != null) || a.start - b.start || a.id - b.id);
  let n = 0;
  for (const a of list) a.color = a.parentId == null ? null : n++ % AGENT_COLORS;
  return list;
}

// An agent at T: null before it started; { state, workedMs }. Time worked is the time of its turns, never past T.
export function agentAt(a, T) {
  if (T < a.start) return null;
  const over = a.end != null && T >= a.end;
  const turns = a.turns?.length ? a.turns : [{ from: a.start, to: a.end ?? Infinity }];
  const workedMs = turns.reduce((ms, t) => ms + Math.max(0, Math.min(T, t.to ?? Infinity) - t.from), 0);
  return { state: over ? a.state === 'active' ? 'complete' : a.state : 'active', workedMs };
}

// The tabs an agent worked in: tab.agents where the recorder kept it. known: false when nothing says who used the tabs.
export function tabsOf(model, id) {
  const tabs = model.tabs.filter(t => t.kind !== 'screen');
  const known = tabs.some(t => t.agents?.length);
  return { known, tabs: known ? tabs.filter(t => t.agents?.some(a => a.id === id)) : [] };
}

// A model's name as people write it: claude-opus-5-6 is Claude Opus 5.6. A name already written so stays. One run from a
// file in the person's own folder does not name that folder.
export function modelName(id) {
  if (!id || !/^[a-z0-9.-]+$/.test(id)) return hideHome(id);
  const parts = id.replace(/-20\d{6}$/, '').split('-'), words = [];
  for (const p of parts) {
    if (/^\d{1,2}$/.test(p) && /^\d/.test(words.at(-1) || '')) words.push(words.pop() + '.' + p);
    else words.push(p === 'gpt' ? 'GPT' : p[0].toUpperCase() + p.slice(1));
  }
  return words.join(' ').replace(/^GPT /, 'GPT-');
}

export function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return (h ? h + 'h ' : '') + (m ? m % 60 + 'm ' : '') + s % 60 + 's';
}
