// What each agent of an Aside task was: the main task and every helper as a part of its own, from Aside's own task
// list (state.db) and events. Only what Aside stores is said; what it does not is named in `missing`. Read-only.
import { cap, parse, personSaid } from './aside-chat.mjs';

const MAX_TURNS = 40;                  // the newest turns of one agent
const MAX_INPUTS = 20;                 // messages one agent was given
const MAX_INPUT = 20000;               // characters of one of them
const MAX_PARTS_BYTES = 190 * 1024;    // all agents as sent; with MAX_BYTES of messages the reply stays under the native port's 1 MB
const MAX_BODY = 1024 * 1024;
const LONGEST_MS = 7 * 24 * 3600 * 1000;

const EDITS = new Set(['edit_file', 'write_file', 'apply_patch']);
const SEARCHES = new Set(['web_search', 'search_web']);

function changedLines(diff) {
  let added = 0, removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { added, removed };
}

const FILES = /^(?:image|file|document|audio|video)$/;
// Pictures and files of a message, in their order: what they are and their name when Aside keeps one, never the data.
export function filesOf(content) {
  if (!Array.isArray(content)) return [];
  return content.filter(p => FILES.test(p?.type)).slice(0, 20).map(p => {
    const name = [p.name, p.filename, p.fileName].find(n => typeof n === 'string' && n.trim());
    return { kind: p.type === 'image' ? 'image' : 'file', ...(name && { name: name.split(/[\\/]/).pop().slice(0, 200) }) };
  });
}

// A tool's result, kept by its call until the message that made the call is read (events are read newest first).
export function noteResult(results, m, at) {
  const diff = m.details?.diff;
  results.set(m.toolCallId, { at, ok: typeof m.isError === 'boolean' ? !m.isError : undefined, skill: !!m.details?.skillName,
    ...(typeof diff === 'string' && diff && { lines: changedLines(diff) }), files: filesOf(m.content) });
}

// One step: when it ended, whether it worked, and its counts for a line such as "Edited 2 files +198 -6".
export function stepPart(call, result, { at, estimated }) {
  const did = result?.ok === false ? null
    : call.name === 'read_file' ? result?.skill ? { skills: 1 } : { read: 1 }
    : EDITS.has(call.name) ? { edited: 1, ...result?.lines }
    : call.name === 'bash' ? { commands: 1 }
    : SEARCHES.has(call.name) ? { searches: 1 } : null;
  return { ...(result && { endedAt: Math.max(at, result.at) }), ...(estimated && { approx: true }), ...(result?.ok !== undefined && { ok: result.ok }),
    ...(did && { did }), ...(result?.files.length && { files: result.files }) };
}

export const replyStart = (m, at) => Number.isSafeInteger(m.durationMs) && m.durationMs > 0 && m.durationMs <= LONGEST_MS ? at - m.durationMs : null;

const STATES = { done: 'complete', completed: 'complete', complete: 'complete', failed: 'failed', error: 'failed', errored: 'failed',
  stopped: 'stopped', cancelled: 'stopped', canceled: 'stopped', aborted: 'stopped', interrupted: 'stopped' };
const word = (value, max) => typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, max) : undefined;

// people: [{ id, parentId, session, stream, call?, at }], the main task first; at: when it was launched.
export function readParts(db, state, { from, to }, people) {
  const row = state.prepare('SELECT * FROM sessions WHERE id = ? LIMIT 1');
  const markers = db.prepare("SELECT kind, at, CASE WHEN length(body) <= 4096 THEN body END AS body FROM bayside_events WHERE session = ? AND kind IN ('turnStart', 'turnEnd') AND at <= ? ORDER BY seq DESC LIMIT ?");
  const inputs = db.prepare(`SELECT at, CASE WHEN length(body) <= ${MAX_BODY} THEN body END AS body FROM bayside_events WHERE session = ? AND kind = 'input' AND at <= ? ORDER BY seq LIMIT 200`);
  const parts = people.map(({ id, parentId, session, stream, call, at }) => {
    const s = row.get(session) || {}, model = parse(s.model) || {};
    const marks = markers.all(stream, to, MAX_TURNS * 2).reverse();
    const turns = [];
    for (const m of marks) {
      const when = Number(m.at);
      if (m.kind === 'turnStart') {
        if (turns.length && turns.at(-1).to === undefined) turns.pop();   // it never said when it ended
        turns.push({ from: Math.max(from, when) });
      }
      else if (turns.length && turns.at(-1).to === undefined) {
        if (when < from) turns.pop();
        else turns.at(-1).to = when;
      }
    }
    const last = marks.at(-1);
    const status = last?.kind === 'turnEnd' ? word(parse(last.body)?.status, 40) : undefined;
    const told = [];
    let cut = false;
    if (parentId !== null) for (const r of inputs.all(stream, to)) {
      const said = personSaid(parse(r.body));
      if (!said) { cut ||= r.body === null; continue; }
      const text = cap(said);
      if (told.length >= MAX_INPUTS) { cut = true; break; }
      cut ||= text.length > MAX_INPUT;
      told.push({ at: Math.max(from, Number(r.at)), text: text.slice(0, MAX_INPUT) });
    }
    const part = {
      title: word(s.title, 200), model: word(model.modelId ?? model.id, 100), effort: word(model.thinkingLevel, 40),
      state: last?.kind === 'turnStart' ? 'active' : STATES[status?.toLowerCase()] || (/^(?:errored|failed)$/i.test(s.status) ? 'failed' : undefined),
      turns: turns.length ? turns : undefined, inputs: told.length ? told : undefined,
    };
    const known = Object.fromEntries(Object.entries(part).filter(([, v]) => v !== undefined));
    const missing = [...Object.keys(part).filter(k => part[k] === undefined && (k !== 'inputs' || parentId !== null)), 'color'];
    return { id, parentId, kind: 'aside', ...(call && { call }), ...known, startedAt: Math.max(from, at ?? turns[0]?.from ?? from),
      ...(last?.kind === 'turnEnd' && Number(last.at) >= from && { endedAt: Number(last.at) }), ...(cut && { inputsCut: true }), missing };
  });
  fit(parts);
  return parts;
}

// What a helper was told, as [{ at, text }], cut to what one reply can carry.
export function told(said) {
  const cut = said.length > MAX_INPUTS || said.some(m => m.text.length > MAX_INPUT);
  return { ...(said.length && { inputs: said.slice(0, MAX_INPUTS).map(m => ({ at: m.at, text: m.text.slice(0, MAX_INPUT) })) }), ...(cut && { inputsCut: true }) };
}

// Too much for one reply: what the last helpers were told goes first, then their older turns.
export function fit(parts) {
  const size = part => Buffer.byteLength(JSON.stringify(part)) + 1;
  let bytes = parts.reduce((sum, part) => sum + size(part), 0);
  const shrink = change => {
    for (let i = parts.length - 1; i >= 0 && bytes > MAX_PARTS_BYTES; i--) {
      bytes -= size(parts[i]);
      change(parts[i]);
      bytes += size(parts[i]);
    }
  };
  shrink(part => { if (part.inputs) { part.inputs = part.inputs.slice(0, 1); part.inputsCut = true; } });
  shrink(part => { if (part.inputs) { delete part.inputs; part.inputsCut = true; } });
  shrink(part => { if (part.turns) part.turns = part.turns.slice(-5); });
}
