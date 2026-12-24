// What an agent's commands printed, as saved with a recording. Rows live in the recording's step store like chat rows
// (kind 'term', tabId 0), so they are journalled, sealed, handed over, trimmed and deleted with it. Pure.
//
//   { op: 'open', run, ts, agent, call?, actor?, cmd?, cwd?, begun? }  a command started (begun: before the recording)
//   { op: 'call', run, ts, call?, actor?, cmd?, cwd? }                 what it is, when known only later; the latest wins
//   { op: 'out',  run, ts, n, z, late?, before?, whole? }              output: z is base64 of gzipped JSON [[ms after ts, text], ...]
//   { op: 'end',  run, ts, code? }                                     it ended; code only when the agent said it
//   { op: 'gap',  ts, to?, reason, agent }                             a time when nothing was read
//
// late { from, to }: the text is whole, its times are not known. before: it belongs in front of what is there.
// whole: it takes the place of everything the command printed until then.
import { actorName } from './agent-lanes.js';

export const TERM_BYTES = 32 * 1024 * 1024;   // of z in one recording
export const ROW_TEXT = 64 * 1024;
export const TERM_AGENTS = Object.freeze({ claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build' });
export const TERM_REASONS = Object.freeze({
  permission: 'Nobody has allowed terminals to be recorded on this computer.',
  permission_off: 'Recording terminals was switched off while this was running.',
  strict: 'Strict privacy is on for this recording.',
  unknown_agent: 'Offview does not know which agent session started this recording.',
  not_found: 'Offview did not find where this agent keeps what its commands print. An update of the agent may have moved it.',
  no_server: 'Codex does not share its commands here. Only interactive codex does, not codex exec.',
  early: 'Output that may be from before this recording was left out.',
  lost: 'The connection to the agent was lost.',
  limit: 'The recording holds as much terminal output as it can keep.',
  unsaved: 'Offview could not save the last of it.',
  stopped: 'Offview was not running.',
  cut: 'Output without exact times at the edge of a cut was taken out.',
});
const RUN = /^[a-f0-9]{24}$/, CALL = /^[a-f0-9]{24}$/, OPS = new Set(['open', 'call', 'out', 'end', 'gap']);
const time = v => Number.isFinite(v) && v > 0;
const short = (v, n) => typeof v === 'string' && v ? v.slice(0, n) : undefined;

export const isTerm = s => !!s && s.kind === 'term';
export const terminalName = agent => TERM_AGENTS[agent] || 'Agent';

function actorOf(a) {
  if (!a || !Number.isSafeInteger(a.id) || a.id < 2 || a.id > 500) return;
  return { id: a.id, parentId: Number.isSafeInteger(a.parentId) && a.parentId >= 1 && a.parentId < a.id ? a.parentId : 1,
    ...(Object.hasOwn(TERM_AGENTS, a.kind) && { kind: a.kind }), ...(CALL.test(a.call) && { call: a.call }) };
}

// One row as it may be stored, or null. Nothing else in it is kept.
export function termRow(r) {
  if (!r || !OPS.has(r.op) || !time(r.ts)) return null;
  const base = { tabId: 0, ts: r.ts, kind: 'term', op: r.op };
  if (r.op === 'gap') return Object.hasOwn(TERM_REASONS, r.reason) ? { ...base, reason: r.reason, ...(time(r.to) && { to: r.to }), ...(Object.hasOwn(TERM_AGENTS, r.agent) && { agent: r.agent }) } : null;
  if (!RUN.test(r.run)) return null;
  base.run = r.run;
  if (r.op === 'end') return { ...base, ...(Number.isInteger(r.code) && { code: r.code }) };
  if (r.op === 'out') {
    if (!Number.isSafeInteger(r.n) || r.n < 0 || typeof r.z !== 'string' || !r.z || r.z.length > 4 * ROW_TEXT) return null;
    return { ...base, n: r.n, z: r.z, ...(time(r.late?.from) && time(r.late?.to) && { late: { from: r.late.from, to: r.late.to } }),
      ...(r.before === true && { before: true }), ...(r.whole === true && { whole: true }) };
  }
  if (r.op === 'open' && !Object.hasOwn(TERM_AGENTS, r.agent)) return null;
  const actor = actorOf(r.actor), cmd = short(r.cmd, 16384), cwd = short(r.cwd, 200);
  return { ...base, ...(r.op === 'open' && { agent: r.agent }), ...(CALL.test(r.call) && { call: r.call }), ...(actor && { actor }),
    ...(cmd && { cmd }), ...(cwd && { cwd }), ...(r.begun === true && { begun: true }) };
}

// The command line cut at &&, ||, ;, | and line ends, each piece as its words; quoted text and $(...) stay whole. Good
// enough to know a command by its name in bash and PowerShell; null for what it cannot follow.
const RUNS = '\0'; // marks a word that runs a command of its own
function pieces(cmd) {
  const out = [{ words: [], piped: false }];
  let word = null, quote = '', depth = 0;
  const close = () => { if (word !== null) out.at(-1).words.push(word); word = null; };
  const cut = piped => { close(); out.push({ words: [], piped }); };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], next = cmd[i + 1];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === '\\' && (next === '"' || next === '$')) word += cmd[++i];
      else if (quote === '"' && (c === '$' && next === '(' || c === '`')) word += c + RUNS;
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '$' && next === '(') { depth++; i++; word = (word ?? '') + '$(' + RUNS; }
    else if (c === '`' && next === '\n') { i++; close(); }
    else if (c === '`' && !depth) word = (word ?? '') + c + RUNS;
    else if (depth) { if (c === '(') depth++; if (c === ')') depth--; word += c; }
    else if (c === '\\' && /[\s"'\\]/.test(next ?? '')) { i++; if (next !== '\n') word = (word ?? '') + next; }
    else if (c === '<' && next === '<') return null;
    else if (c === '(') word = (word ?? '') + c + RUNS;
    else if (c === '&' && (cmd[i - 1] === '>' || next === '>')) word = (word ?? '') + c;
    else if (c === '\n' || c === ';') cut(false);
    else if (c === '&' || c === '|') { const two = next === c; if (two) i++; if (c === '&' && !two && !out.at(-1).words.length && word === null) continue; cut(c === '|' && !two); }
    else if (/\s/.test(c)) close();
    else word = (word ?? '') + c;
  }
  if (quote || depth) return null;
  close();
  return out.filter(p => p.words.length);
}
const TOKEN = /^(?:\$env:)?OFFVIEW_TASK_TOKEN(?:=|$)/i;
const OWN = new Set(['start', 'status', 'say', 'stop', 'export']);
const QUIET = new Set(['cd', 'pushd', 'popd', 'set-location', 'export', 'set', 'unset']), PIPED = new Set(['tee', 'cat', 'jq', 'head', 'tail', 'grep']);
const nameOf = word => (word ?? '').split(/[\\/]/).at(-1).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');

// "offview start" for a command line that only runs Offview's own bookkeeping, else null: what is drawn folded.
export function ownCommand(cmd) {
  const own = [];
  for (const { words: all, piped } of pieces(String(cmd ?? '')) || []) {
    // only what hands Offview its own token may run something to get it
    const set = all[/^export$/i.test(all[0]) ? 1 : 0] ?? '';
    if (all.some(w => w.includes(RUNS) && !(w === set && TOKEN.test(w))) && !(TOKEN.test(all[0]) && all[1] === '=')) return null;
    const words = [...all];
    while (/^(?:\$env:)?[A-Za-z_]\w*=/i.test(words[0] ?? '')) words.shift();
    if (!words.length || /^\$env:\w+$/i.test(words[0]) && words[1] === '=') continue;
    let name = nameOf(words.shift());
    if (QUIET.has(name) || piped && PIPED.has(name)) continue;
    if (['node', 'bun', 'npx', 'bunx'].includes(name)) { while (words[0]?.startsWith('-')) words.shift(); name = nameOf(words.shift()).replace(/\.mjs$|@[\w.-]+$/, ''); }
    if (name !== 'offview' || !OWN.has(words[0])) return null;
    if (own.at(-1) !== words[0]) own.push(words[0]);
  }
  return own.length ? 'offview ' + own.join(', ') : null;
}

// The commands of a recording, oldest first: { run, agent, actor, call?, cmd, cwd?, start, end, code?, begun?, rows, late, cut }.
// end is null while nothing says it ended. Helpers carry the number the conversation gives them (core/agent-lanes.js),
// joined by the call that launched them.
export function terminalsOf(steps, { trim = null, chat = [] } = {}) {
  const runs = new Map(), gaps = [], numbers = new Map();
  for (const m of chat || []) if (m.actor?.call) numbers.set(m.actor.call, m.actor.id);
  const seen = new Set();
  for (const r of (steps || []).filter(isTerm).sort((a, b) => a.ts - b.ts || (a.n ?? 0) - (b.n ?? 0))) {
    if (r.op === 'gap') { gaps.push(r); continue; }
    let t = runs.get(r.run);
    if (!t) runs.set(r.run, t = { run: r.run, agent: null, actor: null, cmd: '', start: r.ts, end: null, rows: [] });
    if (r.op === 'open' || r.op === 'call') {
      if (r.op === 'open') { t.agent = r.agent; t.start = r.ts; }
      for (const k of ['call', 'cmd', 'cwd', 'begun', 'actor']) if (r[k] !== undefined) t[k] = r[k];
      if (r.op === 'call' && r.cmd) t.named = r.ts;
    } else if (r.op === 'end') { t.end = r.ts; if (r.code !== undefined) t.code = r.code; }
    else if (!seen.has(r.run + r.n)) { seen.add(r.run + r.n); t.rows.push(r); }
  }
  const from = trim?.from ?? -Infinity, to = trim?.to ?? Infinity;
  const list = [...runs.values()].filter(t => t.agent && t.start <= to && (t.end ?? Infinity) >= from);
  for (const t of list) {
    const helper = t.actor;
    t.actor = helper ? numbers.get(helper.call) ?? helper.id : 1;
    if (helper) t.parent = helper.parentId;
  }
  return { list: list.sort((a, b) => a.start - b.start), gaps };
}

// From the first command to the last thing one printed, inside the recording.
export function terminalSpan({ list }, session) {
  let from = Infinity, to = -Infinity;
  for (const t of list) {
    if (!t.begun) from = Math.min(from, t.start);
    to = Math.max(to, t.end ?? t.start, ...t.rows.map(r => r.late?.to ?? r.ts));
  }
  const begin = session?.startedAt ?? -Infinity, stop = session?.endedAt ?? Infinity;
  return to < begin || from > stop ? null : { from: Math.max(begin, from), to: Math.min(stop, to) };
}

// A cut to [from, to], to the moment: a row holds what was printed within a second, so the rows at its edges are written
// again with only what stays. Output whose times are not known may have been printed on either side of an edge: it goes
// as a whole, and a gap says so. keep(row) says which saved rows stay, add are the new ones.
export async function cutTerminal(steps, range) {
  const rows = [], add = [], gone = new Set(), id = r => r.run + ' ' + r.n, agents = new Map(steps.filter(r => isTerm(r) && r.op === 'open').map(r => [r.run, r.agent]));
  for (const r of steps) if (isTerm(r)) {
    if (r.op === 'out' && r.late && !within(r.late, range) && r.late.from <= range.to && r.late.to >= range.from) {
      const { sessionId, tabId, kind } = r, agent = agents.get(r.run);
      add.push({ ...(sessionId && { sessionId }), tabId, kind, op: 'gap', ts: Math.max(range.from, Math.min(r.late.to, range.to)), reason: 'cut', ...(agent && { agent }) });
    }
    const parts = r.op === 'out' && !r.late && r.ts <= range.to ? await inflate(r.z).catch(() => null) : null;
    const stay = parts?.filter(([dt]) => r.ts + dt >= range.from && r.ts + dt <= range.to);
    if (!parts?.length || stay.length === parts.length) { rows.push(r); continue; }
    gone.add(id(r));
    if (!stay.length) continue;
    const first = stay[0][0], row = { ...r, ts: r.ts + first, z: await deflate(stay.map(([dt, text]) => [dt - first, text])) };
    rows.push(row);
    add.push(row);
  }
  const kept = termInRange(rows, range);
  return { keep: r => !(r.op === 'out' && gone.has(id(r))) && kept(r), add };
}

// When each command began and ended, for an index of the recording: { at, state, command, agent, code?, text? } in the
// order of time. state: start, then done, failed or ended (nothing says how). text(line) hides what must not be shown.
export function commandEvents(terminals, { from = -Infinity, to = Infinity, text = line => line } = {}) {
  const out = [];
  (terminals?.list || []).forEach((t, i) => {
    const line = (ownCommand(t.cmd) || t.cmd || '').split('\n')[0];
    const add = (at, state, more) => { if (at >= from && at <= to) out.push({ at, state, command: i + 1, agent: t.actor, ...more, ...(line && { text: text(line) }) }); };
    if (!t.begun) add(t.start, 'start');
    if (t.end != null) add(t.end, t.code === undefined ? 'ended' : t.code ? 'failed' : 'done', t.code !== undefined && { code: t.code });
  });
  return out.sort((a, b) => a.at - b.at || a.command - b.command);
}

// Which rows a cut to [from, to] keeps: what was printed inside it, and of those commands their names and ends.
const within = (late, { from, to }) => late.from >= from && late.to <= to;
export function termInRange(steps, { from, to }) {
  const inside = ts => ts >= from && ts <= to, runs = new Map(), kept = new Set(), stays = r => r.late ? within(r.late, { from, to }) : inside(r.ts);
  for (const r of steps) if (isTerm(r) && r.run) {
    const t = runs.get(r.run) || { start: Infinity, end: Infinity };
    if (r.op === 'open') t.start = r.ts;
    if (r.op === 'end') t.end = r.ts;
    if (r.op === 'out' && stays(r)) kept.add(r.run);
    runs.set(r.run, t);
  }
  for (const [run, t] of runs) if (inside(t.start) || inside(t.end) || t.start < from && t.end > to) kept.add(run);
  return r => r.op === 'gap' ? r.ts <= to && (r.to ?? r.ts) >= from : r.op === 'out' ? stays(r) : kept.has(r.run);
}

// One lane per agent and helper that ran commands: { key, agent, actor, name, start, end, runs }.
export function terminalLanes(terminals) {
  const lanes = new Map();
  for (const t of terminals?.list || []) {
    let lane = lanes.get(t.actor);
    if (!lane) lanes.set(t.actor, lane = { actor: t.actor, agent: t.agent, start: t.start, end: t.end, runs: [] });
    lane.runs.push(t);
    lane.end = t.end == null ? null : lane.end == null ? null : Math.max(lane.end, t.end);
  }
  return [...lanes.values()].sort((a, b) => a.actor - b.actor);
}
// Whose commands a lane shows: "Command output · Claude Code", "Command output · Subagent 1".
export const terminalLabel = lane => 'Command output · ' + (lane.actor > 1 ? actorName(lane.actor) : terminalName(lane.agent));
// A lane's own number where a tab number is asked for: no browser tab, tab video or chat can have it.
export const TERM_TAB = 1e9;
export const terminalTab = actor => TERM_TAB + actor;
export const isTerminalTab = id => Number.isSafeInteger(id) && id > TERM_TAB && id < TERM_TAB + 1000;

const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export async function inflate(z) {
  const stream = new Blob([b64(z)]).stream().pipeThrough(new DecompressionStream('gzip'));
  const parts = JSON.parse(await new Response(stream).text());
  return Array.isArray(parts) ? parts.filter(p => Number.isFinite(p?.[0]) && typeof p[1] === 'string') : [];
}

export async function deflate(parts) {
  const bytes = new Uint8Array(await new Response(new Blob([JSON.stringify(parts)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}

// Takes out of these rows what must not be kept, in place, and gives the rows it changed. A command prints in pieces and
// with colour codes in between, so what is searched is the text as it is read, over the edges of pieces and rows, in the
// order the replay has: spans(text) -> [[from, to], ...] in order. The codes stay. hide(text) then cleans each piece
// alone. Only the last rows are held at a time: a long log must not fill the memory.
// what the replay does not show (core/terminal-screen.js CODE), and a lone escape or control character
const CODES = /\x1b(?:\[[0-9;:?<=>]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -\/]*[0-OQ-WYZ\\`-~])|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const REACH = 1100; // no password that is looked for is longer, with the words before it
const HELD = 64 * 1024; // and never more than this with its codes: some programs print little else
function clean(held, spans) {
  const raw = held.flatMap(({ parts }) => parts.map((p) => p[1])).join('');
  const texts = []; // [where in what is read, where in raw, how many]
  let read = '', at = 0;
  const take = (to) => { if (to > at) { texts.push([read.length, at, to - at]); read += raw.slice(at, to); } };
  for (const m of raw.matchAll(CODES)) { take(m.index); at = m.index + m[0].length; }
  take(raw.length);
  const cuts = [];
  let t = 0;
  for (const [s, e] of spans(read)) {
    while (texts[t][0] + texts[t][2] <= s) t++;
    for (let k = t, first = true; k < texts.length && texts[k][0] < e; k++, first = false) {
      const [r, w, n] = texts[k];
      cuts.push([w + Math.max(0, s - r), w + Math.min(n, e - r), first]);
    }
  }
  if (!cuts.length) return;
  let end = 0, cut = 0;
  for (const row of held) row.parts = row.parts.map(([dt, text]) => {
    const from = end;
    end += text.length;
    let out = '', done = from;
    for (; cut < cuts.length && cuts[cut][0] < end; cut++) {
      const [s, e, first] = cuts[cut];
      out += text.slice(done - from, Math.max(done, s) - from) + (first && s >= from ? '••••••••' : '');
      done = Math.min(e, end);
      if (e > end) break;
    }
    if (done > from || out) row.differs = true;
    return [dt, out + text.slice(done - from)];
  });
}
export async function hideInOutput(rows, spans, hide) {
  const runs = new Map(), changed = [];
  for (const row of rows) if (isTerm(row) && row.op === 'out') runs.set(row.run, [...(runs.get(row.run) || []), row]);
  const finish = async ({ row, parts, differs }) => {
    const next = parts.map(([dt, text]) => { const out = hide(text); differs ||= out !== text; return [dt, out]; });
    if (differs) { row.z = await deflate(next); changed.push(row); }
  };
  for (const list of runs.values()) {
    list.sort((a, b) => a.ts - b.ts || a.n - b.n);
    const order = [];
    for (const row of list) if (!row.before) order.push(row);
    order.unshift(...list.filter((r) => r.before).reverse());
    const held = [];
    for (const row of order) {
      const parts = await inflate(row.z).catch(() => null);
      if (!parts) continue;
      const next = { row, parts, size: 0, raw: 0, differs: false };
      for (const [, text] of parts) { next.size += text.replace(CODES, '').length; next.raw += text.length; }
      if (!next.size) { await finish(next); continue; } // nothing to read in it, so it stands between nothing
      held.push(next);
      clean(held, spans);
      const rest = (k) => held.reduce((n, h, i) => n + (i ? h[k] : 0), 0);
      while (held.length > 1 && (rest('size') >= REACH || rest('raw') >= HELD)) await finish(held.shift());
    }
    for (const h of held) await finish(h);
  }
  return changed;
}

// What a command printed, in the order it is shown: [{ t, text, late? }], with whole and before already in their place.
export async function outputOf(t) {
  let out = [];
  for (const row of t.rows) {
    let parts;
    try { parts = await inflate(row.z); } catch { parts = []; }
    const events = row.late ? [{ t: row.late.to, text: parts.map(p => p[1]).join(''), late: row.late }] : parts.map(([dt, text]) => ({ t: row.ts + dt, text }));
    if (row.whole) out = events;
    else if (row.before) out = [...events, ...out];
    else out.push(...events);
  }
  return out;
}
