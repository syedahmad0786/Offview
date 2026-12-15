export function traceMeasure(value, unit) {
  if (unit === 'tokens') return `${value.toLocaleString('en-US')} token${value === 1 ? '' : 's'}`;
  if (unit === 'usd') return '$' + (value > 0 && value < 1e-9 ? value.toExponential(3) :
    value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 9 }));
  const ms = Math.round(value);
  if (ms < 1000) return `${ms} ms`;
  const minutes = Math.floor(ms / 60000);
  return (minutes ? `${minutes}m ` : '') + `${ms % 60000 / 1000} s`;
}

function add(bucket, ms, tokens) {
  bucket.ms += ms;
  if (tokens != null) bucket.tokens = (bucket.tokens || 0) + tokens;
}

function wallTime(steps, lanes, start, end, stop) {
  const depths = new Map(lanes.map(l => [l.id, l.depth]));
  const edges = [], ms = new Map();
  let until = start;
  for (const [i, s] of steps.entries()) {
    if (s.ts > stop) s.afterMs = s.ts - stop;
    const next = s.reply && s.agentId > 1 ? s.ts : Math.min(steps[i + 1]?.ts ?? end, end);
    s.durationMs = s.usage?.elapsedMs ?? Math.max(0, next - s.ts);
    const finish = Math.min(end, s.ts + s.durationMs);
    if (!lanes.length) {
      ms.set(s, Math.max(0, finish - Math.max(s.ts, until)));
      until = Math.max(until, finish);
    } else if (finish > s.ts) {
      const depth = depths.get(s.agentId) || 0;
      edges.push({ at: s.ts, depth, s, begin: true }, { at: finish, depth, s });
    }
  }
  const active = [];
  let deepest = 0;
  for (const { at, depth, s, begin } of edges.sort((a, b) => a.at - b.at)) {
    const owner = active[deepest]?.values().next().value;
    if (owner) ms.set(owner, (ms.get(owner) || 0) + at - until);
    until = at;
    if (begin) {
      (active[depth] ??= new Set()).add(s);
      deepest = Math.max(deepest, depth);
    } else {
      active[depth].delete(s);
      while (deepest && !active[deepest]?.size) deepest--;
    }
  }
  return ms;
}

export function traceTime(model, { steps, requests, replies, lanes }, from, to, agentId) {
  const start = Number.isFinite(from) ? from : steps[0]?.ts ?? 0;
  const stop = model.session?.endedAt || model.end || steps.at(-1)?.ts || start;
  const end = Math.max(start, Math.min(to, stop));
  const totals = { ms: 0, groups: [], counted: 0 };
  const turns = [...requests, ...replies].map(m => m.ts).sort((a, b) => a - b);
  const tools = new Map(), models = new Set(), agents = new Map();
  const clock = wallTime(steps, lanes, start, end, stop);
  let i = -1, group, turn = 0, sessionCost, began = false, stopped = false;
  for (const s of steps) {
    if (agentId && s.agentId !== agentId) continue;
    i++;
    const u = s.usage || {};
    if (u.model) models.add(u.model);
    if (u.tokens != null) totals.counted++;
    if (u.costUSD != null) totals.costUSD = (totals.costUSD || 0) + u.costUSD;
    if (u.boundary === 'start') began = true;
    if (u.boundary === 'stop') stopped = true;
    if (s.reply && u.sessionCostUSD != null && (!lanes.length || s.agentId === 1)) sessionCost = u;
    if (s.reply && s.afterMs) totals.replyAfterMs = s.afterMs;
    const ms = clock.get(s) || 0;
    add(totals, ms, u.tokens);
    if (lanes.length && !agentId) {
      const id = s.agentId ?? 0;
      if (!agents.has(id)) agents.set(id, { id, name: lanes.find(l => l.id === id)?.name || 'Page activity', first: i, ms: 0 });
      add(agents.get(id), ms, u.tokens);
    }
    const single = u.boundary || s.reply;
    while (turns[turn] <= s.ts) turn++;
    if (single || !group || group.turn !== turn || i - group.first === 12) {
      group = { first: i, last: i, turn, ms: 0 };
      totals.groups.push(group);
    }
    s.group = group.first;
    group.last = i;
    add(group, ms, u.tokens);
    if (single) group = null;
    const name = s.tools?.length === 1 ? s.tools[0].name : s.tools?.length ? 'Multiple tools' :
      s.tabId != null ? 'Page activity' : 'Other steps';
    if (!tools.has(name)) tools.set(name, { name, first: i, ms: 0 });
    add(tools.get(name), ms, u.tokens);
  }
  if (sessionCost && !agentId && totals.costUSD == null && began && stopped && !model.session?.trim &&
      start === model.start && to === model.end) {
    const complete = lanes.length ? totals.tokens != null && sessionCost.sessionTokens === totals.tokens : sessionCost.sessionTokens == null;
    if (complete) totals.costUSD = sessionCost.sessionCostUSD;
  }
  totals.gapMs = agentId ? 0 : end - start - totals.ms;
  totals.ms += totals.gapMs;
  if (agents.size) totals.agents = [...agents.values()].sort((a, b) => a.id - b.id);
  totals.tools = [...tools.values()].sort((a, b) => b.ms - a.ms);
  totals.models = [...models];
  return totals;
}
