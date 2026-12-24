export function helperActor({ actor, task }, kind) {
  if (!actor || !Number.isSafeInteger(task) || actor.id !== task || task > 50 ||
      !Number.isSafeInteger(actor.parentId) || actor.parentId < 1 || actor.parentId >= task ||
      actor.kind !== kind || !['claude', 'codex', 'aside'].includes(kind) ||
      typeof actor.call !== 'string' || !/^[a-f0-9]{24}$/.test(actor.call)) return;
  return { id: task, parentId: actor.parentId, kind, call: actor.call };
}

export const actorName = id => id > 1 ? `Subagent ${id - 1}` : 'Main agent';
export const actorId = m => m.actor?.id ?? 1;
export const speaker = (m, prev) => m.role === 'agent' &&
  (prev?.role !== 'agent' || actorId(m) !== actorId(prev) || prev?.change || m.change) ? actorName(actorId(m)) : '';

export function agentLanes(rows) {
  const helper = rows?.find(m => m.actor);
  if (!helper) return [];
  const lanes = new Map([[1, { id: 1, parentId: null, kind: helper.actor.kind, name: actorName(1), depth: 0 }]]);
  for (const m of rows) {
    const id = actorId(m);
    if (!lanes.has(id)) lanes.set(id, { ...m.actor, name: actorName(id) });
    const lane = lanes.get(id);
    lane.first ??= m.ts;
    lane.last = m.ts;
  }
  const byLaunch = [...lanes.values()].sort((a, b) => a.id - b.id);
  const launches = new Map();
  for (const m of rows) if (m.trace?.tool && m.trace.call) launches.set(`${actorId(m)}:${m.trace.call}`, m.ts);
  const ordered = [];
  function visit(lane, depth) {
    const start = launches.get(`${lane.parentId}:${lane.call}`);
    ordered.push({ ...lane, depth, ...(start != null && { start }) });
    for (const child of byLaunch) if (child.parentId === lane.id) visit(child, depth + 1);
  }
  for (const lane of byLaunch) if (!lanes.has(lane.parentId)) visit(lane, 0);
  return ordered;
}
