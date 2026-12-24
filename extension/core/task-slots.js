// Which tabs the Task view shows large, from the start of a recording to its end. Each agent that works in a tab has one
// slot, the main agent the first; with fewer than two of them the second slot keeps the main agent's tab before this one.
// The slots change seldom, so a person can read: a tab stays at least DWELL_MS, their number at least COUNT_MS. Every
// entry is made only from what had happened by its time. Pure.
export const SLOTS = 3, DWELL_MS = 6000, COUNT_MS = 10000;

// The agent that used a tab at ts: the recorder's word for it, else the one given (null: not known).
export function agentIn(tab, ts, lead = 1) {
  const used = (tab?.agents || []).filter(a => a.from <= ts);
  return (used.findLast(a => !(a.to < ts)) || used.at(-1))?.id ?? lead;
}

// The same for a video of one agent alone, which may show no other agent's work: a tab is nobody's between the time its
// user left it and the time another agent has it. One that no other agent takes stays with its last user.
export function ownerOf(tab, ts) {
  const id = agentIn(tab, ts, null), uses = tab?.agents || [];
  return uses.some(a => a.id === id && a.from <= ts && !(a.to < ts)) || !uses.some(a => a.id !== id && a.from > ts) ? id : null;
}

// The tabs with their users: where nothing says whose a tab is, it is the main agent's when no other agent was at work
// as it began. The others stay without one, which is better than a wrong one.
export const withUsers = (tabs, agents, lead) => tabs.map(t => (t.agents?.length || agents.some(a => a.id !== lead && a.start <= t.start && !(a.end != null && a.end <= t.start)) ? t :
  { ...t, agents: [{ id: lead, from: t.start }] }));

// tabs: [{ tabId, start, closedAt, agents }]; act: [{ ts, tabId }] in time order; agents: agentsOf(model).
// quick: a second tab stands large at once, because it stands nowhere else.
// alone: only the lead's own time in a tab counts, so a tab of nobody known is not its.
// A tab nobody is known to use (withUsers) has the slot after theirs, with agent: null.
// -> [{ t, slots: [{ agent, tabId, since, earlier }] }]
export function slotsOverTime({ tabs, act, agents, start, end, lead = 1, alone = false, quick = false }) {
  if (!alone) tabs = withUsers(tabs, agents, lead);
  const byId = new Map(tabs.map(t => [t.tabId, t]));
  const uses = act.filter(a => byId.has(a.tabId) && a.ts >= byId.get(a.tabId).start).map(a => ({ t: a.ts, tabId: a.tabId }));
  const user = (tabId, t) => (alone ? ownerOf(byId.get(tabId), t) : agentIn(byId.get(tabId), t, null));
  for (const t of tabs) for (const at of [t.start, ...(t.agents || []).map(a => Math.max(t.start, a.from))]) uses.push({ t: at, tabId: t.tabId });
  uses.sort((a, b) => a.t - b.t);
  const times = new Set([start]);
  for (const u of uses) times.add(Math.max(start, u.t));
  for (const a of agents) if (a.id !== lead && a.end != null) times.add(a.end);
  if (alone) for (const t of tabs) for (const a of t.agents || []) if (a.to >= start) times.add(a.to + 1);
  const queue = [...times].filter(t => t <= end).sort((a, b) => a - b);
  const later = t => {
    const i = queue.findIndex(x => x >= t);
    if (t <= end && queue[i] !== t) queue.splice(i < 0 ? queue.length : i, 0, t);
  };
  const now = new Map(), before = new Map();   // agent -> the tab it works in, and the one before that
  const working = (id, t) => { const a = agents.find(x => x.id === id); return id === lead || (!!a && a.start <= t && !(a.end != null && a.end <= t)); };
  const out = [];
  let slots = [], counted = -Infinity, next = 0;
  while (queue.length) {
    const t = queue.shift();
    for (; next < uses.length && uses[next].t <= t; next++) {
      const { tabId } = uses[next], id = user(tabId, uses[next].t);
      if (now.get(id) !== tabId) { if (now.has(id)) before.set(id, now.get(id)); now.set(id, tabId); }
    }
    const want = [];
    const add = (agent, tabId, earlier) => {
      if (tabId != null && want.length < SLOTS && !want.some(w => w.tabId === tabId)) want.push({ agent, tabId, ...(earlier && { earlier }) });
    };
    const its = (id, tabId) => (tabId != null && user(tabId, t) === id ? tabId : null), last = id => its(id, now.get(id)) ?? its(id, before.get(id));
    const lost = s => user(s.tabId, t) !== s.agent; // another agent took the tab: what happens there is not this one's
    add(lead, last(lead));
    for (const a of agents) if (a.id !== lead && working(a.id, t)) add(a.id, last(a.id));
    if (!alone) add(null, last(null));
    if (want.length < 2) add(lead, its(lead, before.get(lead)), true);
    if (want.length < 2 && !alone) add(null, its(null, before.get(null)), true);
    if (want.length < 2) for (const a of agents) if (a.id !== lead && want.length < 2) add(a.id, last(a.id), true);
    if (!want.length) {
      if (slots.some(lost)) { slots = []; out.push({ t, slots }); }
      continue;
    }
    const alike = (w, s) => w.agent === s.agent && !w.earlier === !s.earlier;
    let result = slots;
    if (want.length !== slots.length || !want.every((w, i) => alike(w, slots[i]))) {
      if (slots.length && t - counted < COUNT_MS && !quick && !slots.some(lost)) later(counted + COUNT_MS);
      else {
        counted = t;
        result = want.map(w => ({ ...w, since: slots.find(s => s.tabId === w.tabId)?.since ?? t }));
      }
    }
    // A slot keeps its agent and takes that agent's next tab, once the one shown has stood long enough.
    if (result === slots) result = slots.map(s => {
      const w = want.find(x => alike(x, s));
      if (!w || w.tabId === s.tabId) return s;
      if (t - s.since < DWELL_MS && !lost(s)) { later(s.since + DWELL_MS); return s; }
      return { ...w, since: t };
    });
    // Two slots never show one tab: wait until the other one has moved on.
    if (new Set(result.map(s => s.tabId)).size < result.length) { later(t + 1000); continue; }
    if (result.length !== slots.length || result.some((s, i) => s !== slots[i])) { slots = result; out.push({ t, slots }); }
  }
  return out;
}
