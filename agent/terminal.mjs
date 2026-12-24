// Records what an agent's commands print while a recording runs: finds the agent's own output (terminal-sources.mjs),
// hides known keys (terminal-hide.mjs) and hands rows to the recording (extension/core/terminal.js). When it cannot,
// it says so by name; it never gets in the way of the recording or of the agent.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ROW_TEXT, TERM_AGENTS, TERM_BYTES, TERM_REASONS } from '../extension/core/terminal.js';
import { hidePaths } from '../extension/core/aside-display.js';
import { createHider, hideBack, hideKeys, hideTyped, knownSecrets, typedKeys } from './terminal-hide.mjs';
import { openSource, terminalAgent } from './terminal-sources.mjs';
import { callToken } from './task-text.mjs';

const TEXT_MAX = 64 * 1024 * 1024; // characters of output in one recording: the same line again and again takes no room once compressed, but Studio reads all of it
const STOP_MS = 3000; // Stop never waits longer than this for the last output
const FAST_MS = 40, SLOW_MS = 400, SAVE_MS = 1000, STALL_MS = 2000, FIND_MS = 10000;

// The report of a recorder that was lost before Stop.
export function endedEarly(report) {
  if (!report || report.state === 'not_recorded') return report;
  const { note, ...rest } = report, why = 'The recorder ended before Stop.';
  // what was already missing stays the reason
  if (report.commands > 0 && report.reason) return { ...report, state: 'recorded', note: note + ' ' + why };
  return report.commands > 0 ? { ...rest, state: 'recorded', reason: 'stopped', note: 'Part of the live terminal output is missing. ' + why }
    : { ...rest, state: 'not_recorded', reason: 'stopped', note: `Live terminal output not recorded${report.name ? ' for ' + report.name : ''}. ${why}` };
}

// append(rows, state) -> saves rows in the recording. allowed() is asked before each new command.
export function recordTerminal({ coding, env = process.env, from, append, allowed = () => true, strict = false, known = [], limit = TERM_BYTES, textLimit = TEXT_MAX, log = () => {}, now = Date.now, stopMs = STOP_MS }) {
  const agent = terminalAgent(coding, env), kind = agent?.kind ?? null;
  const secrets = [...knownSecrets(env), ...known];
  const runs = new Map(), helpers = new Map();
  let state = 'waiting', reason = null, detail = null, rows = [], bytes = 0, chars = 0, commands = 0, saving = Promise.resolve(), failed = false;
  let source = null, timer = null, lastTurn = now(), lastSlow = 0, lastSave = 0, off = false, full = false, told = '', closed = false, ending = null;

  // an agent's own words about why, without a key, a path or its session's number: other tasks see it in status
  const tidy = words => words && hidePaths(hideKeys(words, { known: secrets })).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '[session]');
  // Not found yet is said as such only after a while: the first command makes the agent's folder.
  const starting = () => source && state !== 'reading' && now() - from < FIND_MS;
  const report = () => ({ ...(kind && { agent: kind, name: TERM_AGENTS[kind] }), state: state === 'reading' ? 'recorded' : starting() ? 'starting' : 'not_recorded',
    ...(state !== 'reading' && !starting() && { reason: reason || 'not_found', note: `Live terminal output not recorded${kind ? ' for ' + TERM_AGENTS[kind] : ''}. ${tidy(detail) || TERM_REASONS[reason || 'not_found']}` }),
    ...(state === 'reading' && reason && { note: `Part of the live terminal output is missing. ${tidy(detail) || TERM_REASONS[reason]}`, reason }), commands });

  function actorOf(id) {
    if (id === undefined) return;
    const h = helpers.get(id) || helper(id, {});
    return { id: h.n, parentId: h.parent === undefined ? 1 : helpers.get(h.parent)?.n ?? 1, kind, ...(h.call && { call: callToken(h.call) }) };
  }
  function helper(id, { call, parent }) {
    const h = helpers.get(id) || { n: helpers.size + 2, early: new Map() };
    if (call) h.call = call;
    if (parent !== undefined) h.parent = parent;
    helpers.set(id, h);
    // the answer to its launch can come after its first commands: whose those are is told again
    if (h.call) { for (const [run, ts] of h.early) rows.push({ op: 'call', run, ts, actor: actorOf(id) }); h.early.clear(); }
    return h;
  }
  function early({ id, opened }, by) { const h = helpers.get(by); if (h && !h.call) h.early.set(id, opened); }
  // A password given to a command is hidden in what is printed from then on, and in what waits to be saved: a command's
  // output can come before its words. An ordinary word would hide too much.
  function learned(value) {
    if (value.length < 8 || /^[a-z]+$/i.test(value) || secrets.includes(value)) return;
    secrets.push(value);
    for (const run of runs.values()) {
      run.hider.add(value);
      const kept = rows.filter(r => r.op === 'out' && r.run === run.id).map(r => ({ r, parts: JSON.parse(gunzipSync(Buffer.from(r.z, 'base64'))) }));
      if (!hideBack([...kept.flatMap(k => k.parts), ...run.parts], value)) continue;
      for (const { r, parts } of kept) { bytes -= r.z.length; r.z = pack(parts); bytes += r.z.length; }
    }
    for (const r of rows) if (r.cmd) r.cmd = r.cmd.replaceAll(value, '[secret]');
  }
  const pack = parts => gzipSync(JSON.stringify(parts)).toString('base64');
  const facts = ({ call, cmd, cwd, helper: by }) => (cmd && on.asked(cmd), {
    ...(call && { call: callToken(call) }), ...(by !== undefined && { actor: actorOf(by) }),
    ...(cmd && { cmd: hideKeys(hideTyped(cmd), { known: secrets }).slice(0, 16384) }), ...(cwd && { cwd: hidePaths(hideKeys(path.basename(cwd), { known: secrets })).slice(0, 200) }),
  });

  const on = {
    helper,
    state(next, why) { if (next === 'reading') { state = 'reading'; reason = detail = null; } else if (next === 'lost' && state === 'reading') { reason = 'lost'; detail = why; gap('lost', now()); } },
    partial(why, ts) { reason ||= why; gap(why, ts); },
    open(key, { ts, call, helper: by, begun }) {
      if (off || !permitted()) return;
      const run = { id: randomBytes(12).toString('hex'), hider: createHider({ known: secrets }), decoder: new TextDecoder(), parts: [], size: 0, n: 0, late: null, opened: ts };
      runs.set(key, run);
      commands++;
      state = 'reading';
      if (reason === 'not_found' || reason === 'no_server') reason = detail = null;
      rows.push({ op: 'open', run: run.id, ts, agent: kind, ...facts({ call, helper: by }), ...(begun && { begun: true }) });
      early(run, by);
    },
    // what a command line gives away is hidden from the moment it is known, whichever output it turns out to belong to
    asked(cmd) { typedKeys(cmd).forEach(learned); },
    named(key, what) { const run = runs.get(key); if (run) { rows.push({ op: 'call', run: run.id, ts: run.opened, ...facts(what) }); early(run, what.helper); } },   // true from its start, however late it is known
    data(key, piece, { ts, late, before, whole }) {
      const run = runs.get(key);
      if (!run || run.end || off || full) return;
      const text = typeof piece === 'string' ? piece : run.decoder.decode(piece, { stream: true });
      if (before || whole) {
        for (const part of cut(hideKeys(text, { known: secrets }))) row(run, ts, [[0, part]], { late, ...(before ? { before: true } : { whole: true }) });
        return;
      }
      late ||= ts - lastTurn > STALL_MS ? { from: lastTurn, to: ts } : undefined;
      add(run, run.hider.push(text), ts, late);
    },
    close(key, { ts, code }) {
      const run = runs.get(key);
      if (!run || run.end) return;
      add(run, run.hider.push(run.decoder.decode()) + run.hider.end(), ts);
      run.end = { op: 'end', run: run.id, ts, ...(code !== undefined && { code }) };   // saved after its last output, which waits like any other
    },
  };

  const cut = text => { const out = []; for (let i = 0; i < text.length;) { let end = Math.min(text.length, i + ROW_TEXT); if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--; out.push(text.slice(i, end)); i = end; } return out; };
  function add(run, text, ts, late) {
    if (!text) return;
    if (late ? !run.late : run.late) keep(run);
    for (const part of cut(text)) {
      if (run.size + part.length > ROW_TEXT) keep(run);
      run.late = late || null;
      run.parts.push([ts, part]);
      run.size += part.length;
    }
  }
  function keep(run) {
    if (!run.parts.length) return;
    const ts = run.parts[0][0];
    // pieces of one moment are one piece
    const parts = [];
    for (const [t, text] of run.parts) { const last = parts.at(-1); if (last && last[0] === t - ts) last[1] += text; else parts.push([t - ts, text]); }
    row(run, ts, parts, { late: run.late });
    run.parts = [];
    run.size = 0;
  }
  function row(run, ts, parts, more) {
    if (full) return;
    const z = pack(parts);
    chars += parts.reduce((n, p) => n + p[1].length, 0);
    if (bytes + z.length > limit || chars > textLimit) { full = true; reason = 'limit'; detail = null; return gap('limit', ts); }
    bytes += z.length;
    rows.push({ op: 'out', run: run.id, ts, n: run.n++, z, ...(more.late && { late: more.late }), ...(more.before && { before: true }), ...(more.whole && { whole: true }) });
  }
  function gap(why, ts, to) { rows.push({ op: 'gap', ts, ...(to && { to }), reason: why, ...(kind && { agent: kind }) }); }

  function permitted() {
    let yes = false;
    try { yes = allowed() === true; } catch {}
    if (yes || off) return yes;
    off = true;
    const was = state;
    state = was === 'reading' ? 'reading' : 'off';
    reason = was === 'reading' ? 'permission_off' : 'permission';
    detail = null;
    if (was === 'reading') { for (const run of runs.values()) { add(run, run.hider.end(), now()); keep(run); } gap('permission_off', now()); }
    source?.end();
    source = null;
    return false;
  }
  function save(force) {
    for (const [key, run] of runs) {
      if (run.parts.length && (force || now() - run.parts[0][0] >= SAVE_MS)) keep(run);
      if (run.end && !run.parts.length) { rows.push(run.end); runs.delete(key); }
    }
    const said = JSON.stringify(report());
    if (!rows.length && said === told) return;
    const batch = rows, status = report();
    rows = [];
    told = said;
    saving = saving.then(async () => {
      for (let i = 0; i < batch.length || i === 0; i += 32) {
        for (let attempt = 0; ; attempt++) {
          if (closed) return;
          try {
            const saved = await append(batch.slice(i, i + 32), status);
            if (saved === 'strict') refused();
            // the recording had ended already
            else if (saved === null && batch.length && state === 'reading') { reason = 'unsaved'; detail = null; }
            failed = false;
            break;
          } catch (error) {
            if (attempt === 2) {
              // kept, in order, for the next time
              if (!failed) log('terminal', { error: error.code || 'write_failed' });
              failed = true;
              rows = [...batch.slice(i), ...rows];
              return;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
          }
        }
      }
    });
  }
  // The recording itself does not take what commands print.
  function refused() {
    off = true;
    state = 'off';
    reason = 'strict';
    detail = null;
    source?.end();
    source = null;
  }
  function turn() {
    const t = now();
    try {
      if (source) {
        const slow = t - lastSlow >= SLOW_MS;
        if (slow) { lastSlow = t; if (!permitted()) return save(true); }
        source.tick(slow);
        const missing = source.missing();
        if (missing && state !== 'reading') { reason = kind === 'codex' ? 'no_server' : 'not_found'; detail = missing; }
        else if (!missing && state !== 'reading') { state = 'reading'; reason = detail = null; }
      }
      lastTurn = t;
      if (t - lastSave >= SAVE_MS / 2) { lastSave = t; if (state === 'reading' || t - from > FIND_MS || off) save(); }
    } catch (error) { log('terminal', { error: error.code || error.name }); }
  }

  if (strict) reason = 'strict';
  else if (!permitted()) { /* permitted() has named the reason */ }
  else if (!kind) reason = 'unknown_agent';
  else {
    source = openSource(agent, { env, from, on });
    if (!source) reason = 'unknown_agent';
    else {
      try { source.find(); source.tick(true); source.started(); } catch (error) { log('terminal', { error: error.code || error.name }); }
      turn();
      timer = setInterval(turn, FAST_MS);
      timer.unref();
    }
  }
  log('terminal', { agent: kind, state, reason });

  return {
    report,
    // Reads what is there now, saves it and stops looking. Commands still running stay without an end. A browser that
    // does not answer cannot hold up Stop: after stopMs the rest is given up, and the report says so.
    stop() { return ending ??= end(); },
  };

  async function end() {
    clearInterval(timer);
    try { source?.end(); } catch {}
    for (const run of runs.values()) add(run, run.hider.push(run.decoder.decode()) + run.hider.end(), now());
    save(true);
    source = null;
    const all = async () => { await saving; if (rows.length) { save(true); await saving; } return true; };
    let limit;
    const done = await Promise.race([all(), new Promise(resolve => { limit = setTimeout(resolve, stopMs, false); })]);
    clearTimeout(limit);
    closed = true;
    if ((!done || rows.length) && state === 'reading') { reason = 'unsaved'; detail = null; }
    log('terminal', { agent: kind, state, reason, commands, bytes, ...(!done && { gaveUp: true }) });
    return report();
  }
}
