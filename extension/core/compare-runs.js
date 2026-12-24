import { agentTrace, browserTraceSteps, sourceLabel } from './agent-trace.js';
import { chatHidden } from './conversation.js';
import { exportPrivacyIssue } from './export-privacy.js';
import { conceal, displayName, maskedMessage } from './library-search.js';
import { privateModel } from './session.js';
import { handWords } from './studio-page.js';
import { traceProblems } from './trace-problems.js';

export function projectRun(model, options, isPrivate = () => false) {
  const { session, start, end } = model;
  const issue = exportPrivacyIssue(session, options);
  if (issue) throw new Error(issue.message);
  const opts = { ...options, terms: [...(options.terms || []), ...(session.blurNodes || []).map(n => n.text).filter(Boolean), ...handWords(session)] };
  const clean = s => conceal(s, opts);
  const safe = privateModel(model, isPrivate);
  const hidden = chatHidden(session);
  const trace = agentTrace(safe);
  const actions = trace?.steps.filter(s => !s.usageOnly) || browserTraceSteps(safe);
  const inventory = new Map();
  const fact = (kind, value, count) => {
    const text = clean(value);
    const key = JSON.stringify([kind, text]);
    const prev = inventory.get(key)?.count || 0;
    inventory.set(key, { kind, value: text, count: count ? prev + count : 1 });
    return text;
  };
  const steps = actions.map((s, i) => {
    const targets = s.sources.map(source => fact(source.kind, sourceLabel(source)));
    const tools = (s.tools || []).map(t => fact('tool', t.name, t.count));
    if (s.skill) targets.push(fact('skill', s.skill, 1));
    if (s.commandIndex != null) targets.push(maskedMessage((safe.traceRows || safe.chat)[s.commandIndex], opts));
    const title = maskedMessage({ text: s.title }, opts);
    return { t: s.ts - start, duration: (actions[i + 1]?.ts ?? end) - s.ts, tabId: s.tabId,
      title, tool: tools.join(', '), target: targets.join(' · ') };
  });
  const reply = trace?.replies.findLast(m => !m.actor);
  return { id: session.id, name: clean(displayName(session)), date: session.startedAt, duration: end - start,
    steps, facts: [...inventory.values()], problems: trace ? traceProblems(safe).length : null,
    hidden, reply: reply ? maskedMessage(reply, opts) : '' };
}

const shape = s => JSON.stringify([s.title, s.tool, s.target]);

function keys(s, partial) {
  if (!partial) return [shape(s)];
  const fields = [s.title, s.tool, s.target];
  return fields.flatMap((value, i) => {
    const next = fields[(i + 1) % 3];
    return value && next && value !== '•••' && next !== '•••' ? [JSON.stringify([i, value, next])] : [];
  });
}

function specific({ title, target }) {
  if (/[\p{L}\p{N}]/u.test(target)) return true;
  return /[\p{L}\p{N}]/u.test(title) && !/^(?:Used [\w.:-]+|Used •••|Changed a file|Checklist|Asked a question|Page recorded)$/.test(title);
}

function orderedPairs(a, b, partial) {
  const positions = new Map();
  for (const [j, s] of b.entries()) for (const key of keys(s, partial)) {
    if (!positions.has(key)) positions.set(key, { indices: [], used: 0 });
    positions.get(key).indices.push(j);
  }
  const tails = [];
  for (const [i, s] of a.entries()) {
    const candidates = [];
    for (const key of keys(s, partial)) {
      const match = positions.get(key);
      if (match && match.used < match.indices.length) candidates.push(match.indices[match.used++]);
    }
    for (const j of candidates.sort((x, y) => y - x)) {
      let lo = 0, hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tails[mid].j < j) lo = mid + 1;
        else hi = mid;
      }
      if (tails[lo]?.j !== j) tails[lo] = { i, j, previous: tails[lo - 1] };
    }
  }
  const pairs = [];
  for (let pair = tails.at(-1); pair; pair = pair.previous) pairs.push(pair);
  return pairs.reverse();
}

function inventory(a, b) {
  const facts = new Map();
  for (const [side, run] of Object.entries({ a, b })) {
    for (const { kind, value, count } of run.facts) {
      const key = JSON.stringify([kind, value]);
      if (!facts.has(key)) facts.set(key, { kind, value, a: 0, b: 0 });
      facts.get(key)[side] = count;
    }
  }
  return [...facts.values()];
}

export function compareRuns(first, second) {
  const a = first.steps, b = second.steps;
  const exact = orderedPairs(a, b, false);
  const little = !exact.some(p => specific(a[p.i])) || exact.length * 3 < Math.min(a.length, b.length);
  const rows = [], facts = inventory(first, second);
  if (little) return { little, rows, facts };
  let i = 0, j = 0;
  function gap(endA, endB) {
    while (i < endA) rows.push({ kind: 'removed', a: a[i++] });
    while (j < endB) rows.push({ kind: 'added', b: b[j++] });
  }
  for (const pair of [...exact, { i: a.length, j: b.length }]) {
    const left = i, right = j;
    if (left < pair.i && right < pair.j) {
      const matches = orderedPairs(a.slice(left, pair.i), b.slice(right, pair.j), true);
      for (const p of matches) {
        gap(left + p.i, right + p.j);
        const kind = shape(a[i]) === shape(b[j]) ? 'same' : 'changed';
        rows.push({ kind, a: a[i++], b: b[j++] });
      }
    }
    gap(pair.i, pair.j);
    if (i < a.length) rows.push({ kind: 'same', a: a[i++], b: b[j++] });
  }
  return { little, rows, facts };
}
