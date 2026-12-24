// Where three coding agents already put what their commands print, read while it is printed. Offview only reads: it
// adds nothing to a command, changes no setting, makes no second name for a file, and answers no question an agent asks.
//
//   Claude Code   a file per command, tasks/<id>.output in the session's folder; gone again when the command ends
//   Grok Build    a file per command, terminal/call_<id>.log in the session's folder; helpers have folders of their own
//   Codex         its own local server, which interactive codex starts; a second listener gets the same notices
//
// Each source reports through on:
//   open(key, { ts, call?, helper? })    a command started
//   data(key, bytes | text, { ts, late? })
//   named(key, { call?, cmd?, cwd?, helper? })
//   close(key, { ts, code? })            code only when the agent says it
//   helper(id, { call?, parent? })       a helper the agent launched
//   partial(reason, ts)                  some of what a command printed is left out
//   state('waiting' | 'reading' | 'lost', reason?)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import WebSocketServer from './vendor/ws.cjs';
import { textOf } from './aside-chat.mjs';
import { codingClient } from './coding-client.mjs';
import { SPAWNED } from './coding-team.mjs';
import { callToken } from './task-text.mjs';

const MAX_LOG = 64 * 1024 * 1024;     // of an agent's own log read back when a recording starts
const CHUNK = 256 * 1024;
const TURN = 2;                       // chunks of one file read in a turn: hiding keys in them takes time the recording needs too
const shell = new Set(['Bash', 'PowerShell', 'Monitor']);

// Which agent started this recording, and the digest of its session: the same one its chat log is found by.
export function terminalAgent(coding, env = process.env) {
  const known = coding?.log ? coding : codingClient('offview', env);
  if (known?.log) return { kind: known.kind, log: known.log };
  if (env.GROK_SESSION_ID && !env.CLAUDE_CODE_SESSION_ID && !env.CODEX_THREAD_ID) return { kind: 'grok', log: callToken(env.GROK_SESSION_ID) };
  return null;
}

const list = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const owned = stat => process.platform === 'win32' || stat.uid === process.getuid();

// New whole lines of a growing JSON Lines file.
function lines(file) {
  let at = 0, rest = Buffer.alloc(0);
  return () => {
    const out = [];
    let fd;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || !owned(stat) || stat.size <= at) return out;
      if (at === 0 && stat.size > MAX_LOG) at = stat.size - MAX_LOG;
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(stat.size - at, MAX_LOG));
      const n = fs.readSync(fd, buf, 0, buf.length, at);
      at += n;
      const all = Buffer.concat([rest, buf.subarray(0, n)]), end = all.lastIndexOf(10) + 1;
      rest = all.subarray(end);
      for (const line of all.toString('utf8', 0, end).split('\n')) {
        if (!line) continue;
        try { out.push(JSON.parse(line)); } catch {}
      }
    } catch {} finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
    return out;
  };
}

// A growing output file, opened once and read on from where the last read ended. The name may go; what was opened stays.
function growing(file, start = 0) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !owned(stat)) throw new Error('Not a file of this account.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const buf = Buffer.alloc(CHUNK);
  let at = start;
  return {
    // -> whether there may be more
    read(take, most) {
      for (let i = 0; i < most; i++) {
        const n = fs.readSync(fd, buf, 0, CHUNK, at);
        if (!n) return false;
        at += n;
        take(Buffer.from(buf.subarray(0, n)));
      }
      return true;
    },
    gone: () => { try { return fs.fstatSync(fd).nlink === 0 || !fs.existsSync(file); } catch { return true; } },
    close: () => { try { fs.closeSync(fd); } catch {} },
  };
}

// Folders whose files are commands. look() finds new ones at once through the system's own notice, and by looking.
function commandFiles(name, on, { from }) {
  const dirs = new Map(), files = new Map(), before = new Map();
  let first = true;
  function look(dir) {
    const { info } = dirs.get(dir);
    for (const entry of list(dir)) {
      const file = path.join(dir, entry.name);
      if (!name.test(entry.name) || !entry.isFile() || files.has(file)) continue;
      try {
        const { size, birthtimeMs } = fs.lstatSync(file);
        // there before the recording: it counts only when it still prints, and only what it prints from now on
        if (first) before.set(file, size);
        const had = before.get(file);
        if (had !== undefined && size <= had) continue;
        files.set(file, { reader: growing(file, had), last: Date.now() });
        on.open(file, { ts: had !== undefined ? Date.now() : Math.min(Date.now(), Math.max(from, birthtimeMs || Date.now())), id: entry.name.replace(/\.[^.]+$/, ''), ...info, ...(had !== undefined && { begun: true }) });
      } catch {}
    }
  }
  return {
    get size() { return dirs.size; },
    add(dir, info = {}) {
      if (dirs.has(dir) || !fs.existsSync(dir)) return false;
      let watch;
      dirs.set(dir, { info });
      try { watch = fs.watch(dir, { persistent: false }, () => { look(dir); for (const [file, f] of files) if (f && !f.more) take(file, f); }); watch.on('error', () => {}); } catch {}
      dirs.get(dir).watch = watch;
      look(dir);
      return true;
    },
    started() { first = false; },
    look() { for (const dir of dirs.keys()) look(dir); },
    read,
    done(file) { const f = files.get(file); if (f) { take(file, f, 64); f.reader.close(); files.set(file, null); } },
    behind: file => !!files.get(file)?.more,
    open: () => [...files].filter(([, f]) => f).map(([file, f]) => ({ file, gone: f.reader.gone(), quiet: Date.now() - f.last })),
    present: () => [...dirs.keys()].some(dir => fs.existsSync(dir)),
    close() { for (const { watch } of dirs.values()) watch?.close(); for (const f of files.values()) f?.reader.close(); files.clear(); dirs.clear(); },
  };
  function take(file, f, most = TURN) {
    try { f.more = f.reader.read(bytes => { f.last = Date.now(); on.data(file, bytes, { ts: f.last }); }, most); } catch { f.more = false; }
  }
  function read(most) { for (const [file, f] of files) if (f) take(file, f, most); }
}

// ---------- Claude Code ----------
const SETTLED_MS = 500;
function claude({ log, env, from, on }) {
  const uid = process.platform === 'win32' ? 'claude' : `claude-${process.getuid()}`;
  const roots = [...new Set([env.CLAUDE_CODE_TMPDIR, process.platform === 'win32' ? null : '/tmp', os.tmpdir()].filter(Boolean))].map(d => path.join(d, uid));
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const logs = new Map(), calls = new Map(), runs = new Map();
  const mates = [], named = new Map(), woke = new Set();
  let session = null, transcript = null, starts = false, crowd = false, turn = 0;
  const files = commandFiles(/^[A-Za-z0-9_-]{1,64}\.output$/, {
    open(file, { ts, id, begun }) {
      runs.set(file, { file, id, opened: Date.now(), begun, text: '' });
      on.open(file, { ts, begun });
      read();
      link();
    },
    data(file, bytes, at) {
      const run = runs.get(file);
      if (run && run.text.length < 32768) run.text += bytes.toString('latin1');
      on.data(file, bytes, at);
    },
  }, { from });

  function find() {
    for (const root of roots) for (const project of list(root)) {
      if (!project.isDirectory()) continue;
      const dir = path.join(root, project.name);
      for (const entry of list(dir)) if (entry.isDirectory() && callToken(entry.name) === log) {
        session = entry.name;
        files.add(path.join(dir, session, 'tasks'));
      }
    }
    if (!transcript) for (const project of list(projects)) for (const entry of project.isDirectory() ? list(path.join(projects, project.name)) : []) {
      if (entry.isFile() && entry.name.endsWith('.jsonl') && callToken(entry.name.slice(0, -6)) === log) {
        transcript = path.join(projects, project.name, entry.name.slice(0, -6));
        logs.set(transcript + '.jsonl', { next: lines(transcript + '.jsonl') });
      }
    }
  }
  function read() {
    if (transcript) for (const entry of list(path.join(transcript, 'subagents'))) {
      const match = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/.exec(entry.name), file = path.join(transcript, 'subagents', entry.name);
      if (match && entry.isFile() && !logs.has(file)) {
        logs.set(file, { next: lines(file), helper: match[1] });
        let call;
        try { call = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')).toolUseId; } catch {}
        on.helper(match[1], { ...(typeof call === 'string' && { call }) });
      }
    }
    for (const { next, helper } of logs.values()) for (const row of next()) note(row, helper);
  }
  const call = (id, more) => { if (typeof id === 'string') calls.set(id, Object.assign(calls.get(id) || { id }, more)); };
  // Which call a helper's lane hangs on, where its own files do not say it: the launch of a teammate, or the message
  // that woke a helper of an earlier turn (agent/coding-record.mjs decides the same for the conversation).
  function team(row, at, helper) {
    const content = Array.isArray(row.message?.content) ? row.message.content : [], result = row.toolUseResult;
    const answers = content.filter(p => p?.type === 'tool_result');
    if (row.type === 'user' && SPAWNED.has(result?.status) && typeof result.agentId === 'string' && answers.length === 1) {
      mates.push({ id: result.agentId, name: result.name ?? named.get(answers[0].tool_use_id), at });
      if (result.status === 'teammate_spawned' && typeof answers[0].tool_use_id === 'string') on.helper(result.agentId, { call: answers[0].tool_use_id });
    }
    if (helper) return;
    if (at <= from && !row.isMeta && (row.type === 'user' ? !answers.length && !/^<(?:command-name|local-command-|tool-use-|system-reminder|task-notification)/.test(textOf(row.message?.content)) : row.message?.stop_reason === 'end_turn')) { turn = at; woke.clear(); }
    if (row.type === 'assistant') for (const p of content) if (p?.name === 'Agent') named.set(p.id, p.input?.name);
    else if (p?.name === 'SendMessage' && typeof p.id === 'string') {
      const to = mates.findLast(m => m.id === p.input?.to || typeof m.name === 'string' && m.name === p.input?.to);
      if (to && to.at < turn && !woke.has(to.id)) { woke.add(to.id); on.helper(to.id, { call: p.id }); }
    }
  }
  function note(row, helper) {
    const at = Date.parse(row.timestamp);
    team(row, at, helper);
    if (!(at >= from - 60000)) return;
    if (row.type === 'call-started' && shell.has(row.name)) { starts = true; call(row.toolUseId, { began: at }); }
    const content = Array.isArray(row.message?.content) ? row.message.content : [];
    if (row.type === 'assistant') for (const p of content) {
      if (helper || p?.type === 'tool_use' && /^(Agent|Task)$/.test(p.name)) crowd = true;
      if (p?.type === 'tool_use' && shell.has(p.name) && typeof p.input?.command === 'string') {
        on.asked(p.input.command);
        call(p.id, { at, cmd: p.input.command, cwd: row.cwd, helper });
      }
    }
    if (row.type === 'user') for (const p of content) {
      if (p?.type !== 'tool_result' || !calls.has(p.tool_use_id)) continue;
      const result = row.toolUseResult, text = typeof p.content === 'string' ? p.content : '';
      if (typeof result?.backgroundTaskId === 'string') call(p.tool_use_id, { task: result.backgroundTaskId });
      else {
        const code = /^(?:Error: )?Exit code (\d{1,3})\b/.exec(text);
        call(p.tool_use_id, { done: at, code: code ? Number(code[1]) : p.is_error ? undefined : 0,
          said: typeof result?.stdout === 'string' ? result.stdout : text.replace(/^(?:Error: )?Exit code \d+\n?/, '') });
      }
    }
    if (row.type === 'queue-operation' && row.operation === 'enqueue' && typeof row.content === 'string') {
      const id = /^<task-notification>\s*<task-id>([\w-]+)<\/task-id>\s*(?:<tool-use-id>([\w-]+)<\/tool-use-id>)?/.exec(row.content);
      const status = id && /<status>(\w+)<\/status>/.exec(row.content)?.[1];
      if (status && calls.has(id[2])) {
        const code = /exit code (\d{1,3})\)?<\/summary>/.exec(row.content);
        call(id[2], { task: id[1], done: at, code: code ? Number(code[1]) : status === 'completed' ? 0 : undefined });
      }
    }
  }
  const held = run => Buffer.from(run.text, 'latin1').toString('utf8').trim().slice(0, 2000);
  const same = (run, c) => {
    const a = held(run), b = String(c.said ?? '').trim().slice(0, 2000);
    if (run.begun) return a.length > 8 && String(c.said ?? '').includes(a);
    // while the file is there, what it holds so far can also be the start of another command's output
    if (!run.gone) return !!a && a === b && ![...runs.values()].some(r => r !== run && !r.call && !r.closed && held(r) === a);
    return !!a && !!b && a.slice(0, Math.min(a.length, b.length)) === b.slice(0, Math.min(a.length, b.length));
  };
  // A command and its file are joined when only one can be meant: the file is named, the call began just before it
  // and nothing else did, or its result is what the file holds. Otherwise the output stands without its command.
  // The main agent's log says when a call really began: one it only asked for has no file yet. A helper's log says no
  // such thing and can come later than the helper's file, so with helpers about, both get a moment before time decides.
  function link(now) {
    for (const run of runs.values()) {
      if (run.call) continue;
      const free = [...calls.values()].filter(c => c.cmd && !c.run);
      let hit = free.find(c => c.task === run.id);
      if (!hit) {
        const near = free.filter(c => !c.task && !(starts && !c.helper && c.began == null && !c.done) && (c.began ?? c.at) <= run.opened + 50 && !(c.done < run.opened - 50) && (run.begun || c.began == null || run.opened - c.began < 5000));
        const began = near.filter(c => c.began != null);
        const rivals = [...runs.values()].filter(r => r !== run && !r.call && !r.closed && r.opened <= run.opened + 50), early = !now && crowd && Date.now() - run.opened < SETTLED_MS;
        const match = near.filter(c => c.done && same(run, c));
        if (match.length === 1) hit = match[0];
        // nothing was printed, so nothing can stand under the wrong command: the one that ended closest to the file
        else if (run.gone && !held(run)) hit = near.filter(c => c.done && !String(c.said ?? '').trim()).sort((a, b) => Math.abs(a.done - run.gone) - Math.abs(b.done - run.gone))[0];
        else if (early) continue;
        else if (!run.begun && !rivals.length && began.length === 1 && near.every(c => c === began[0] || c.at <= began[0].began)) hit = began[0];
        else if (near.length === 1 && !rivals.length) hit = near[0];
      }
      if (!hit) continue;
      hit.run = run;
      run.call = hit;
      on.named(run.file, { call: hit.id, cmd: hit.cmd, cwd: hit.cwd, helper: hit.helper });
    }
  }
  function settle(now) {
    for (const run of runs.values()) {
      if (run.closed) continue;
      const end = run.call?.done, gone = files.open().find(f => f.file === run.file)?.gone;
      if (!end && !gone || !now && files.behind(run.file)) continue;
      run.gone ??= Date.now();
      // the result reaches the log a moment after the file goes
      if (!end && Date.now() - run.gone < 3000) continue;
      files.done(run.file);
      run.closed = true;
      on.close(run.file, { ts: end || run.gone, ...(run.call?.code !== undefined && { code: run.call.code }) });
    }
  }
  // A command that left no file Offview could open: it ended before the computer got round to it, or Claude Code ran it
  // by itself. Its log has the words and both times, not when each line came.
  function unseen(now) {
    for (const c of calls.values()) {
      const began = c.began ?? c.at;
      if (c.run || c.task || !c.cmd || !c.done || !(began >= from)) continue;
      c.known ??= Date.now();
      if (!now && Date.now() - c.known < 1500) continue;
      const near = [...runs.values()].filter(r => !r.call && r.opened >= began - 100 && r.opened <= c.done + 100);
      if (near.some(r => !r.closed) && !now || near.some(r => r.text)) { c.known = Infinity; continue; }
      c.run = { key: 'log ' + c.id };
      on.open(c.run.key, { ts: began });
      on.named(c.run.key, { call: c.id, cmd: c.cmd, cwd: c.cwd, helper: c.helper });
      if (c.said) on.data(c.run.key, c.said.endsWith('\n') ? c.said : c.said + '\n', { ts: c.done, late: { from: began, to: c.done } });
      on.close(c.run.key, { ts: c.done, ...(c.code !== undefined && { code: c.code }) });
    }
  }
  return {
    find, ready: () => files.size > 0 || !!transcript,
    tick(slow) { if (slow) { if (!files.size || !transcript) find(); read(); } files.look(); files.read(); link(); settle(); if (slow) unseen(); },
    started: () => files.started(),
    missing: () => !files.size ? 'Claude Code has not made an output folder for this session yet.' : null,
    end() { read(); files.look(); files.read(64); link(true); settle(true); unseen(true); files.close(); },
  };
}

// ---------- Grok Build ----------
function grok({ log, env, from, on }) {
  const root = path.join(env.GROK_HOME || path.join(os.homedir(), '.grok'), 'sessions');
  const sessions = new Map(), runs = new Map();
  const files = commandFiles(/^call_[\w-]{1,120}\.log$/, {
    open(file, { ts, id, helper, session, begun }) {
      runs.set(file, { id });
      on.open(file, { ts, call: id, helper, begun });
      const c = sessions.get(session)?.calls.get(id);
      if (c?.cmd) on.named(file, c);
    },
    data: (file, bytes, at) => on.data(file, bytes, at),
  }, { from });
  const fileOf = (s, id) => path.join(s.dir, 'terminal', id + '.log');

  function join(id, helper) {
    if (sessions.has(id) || !/^[\w-]{1,80}$/.test(id)) return;
    for (const place of list(root)) {
      const dir = path.join(root, place.name, id);
      if (!place.isDirectory() || !fs.existsSync(dir)) continue;
      sessions.set(id, { dir, helper, calls: new Map(), next: lines(path.join(dir, 'updates.jsonl')) });
    }
  }
  function find() {
    for (const place of list(root)) if (place.isDirectory()) for (const entry of list(path.join(root, place.name))) {
      if (entry.isDirectory() && callToken(entry.name) === log) join(entry.name);
    }
  }
  function read(now) {
    for (const [session, s] of sessions) {
      files.add(path.join(s.dir, 'terminal'), { helper: s.helper, session });
      for (const row of s.next()) {
        const u = row.params?.update, at = Number(row.timestamp_us) / 1000 || Number(row.timestamp) * 1000;
        if (!u || !(at >= from - 60000)) continue;
        if (u.sessionUpdate === 'subagent_spawned' && typeof u.child_session_id === 'string') {
          on.helper(u.child_session_id, { parent: s.helper });
          join(u.child_session_id, u.child_session_id);
        }
        if (u.sessionUpdate === 'background_tasks') for (const t of Array.isArray(u.tasks) ? u.tasks : []) {
          const id = typeof t?.output_file === 'string' ? path.basename(t.output_file, '.log') : null, end = Date.parse(t?.ended_at);
          if (id && end && s.calls.has(id)) s.calls.get(id).end ??= { ts: end, code: Number.isInteger(t.exit_code) ? t.exit_code : undefined, cwd: t.cwd };
        }
        if (!/^tool_call(?:_update)?$/.test(u.sessionUpdate) || typeof u.toolCallId !== 'string') continue;
        const c = s.calls.get(u.toolCallId) || { call: u.toolCallId, helper: s.helper }, file = fileOf(s, u.toolCallId);
        s.calls.set(u.toolCallId, c);
        const out = u.rawOutput, cmd = u.rawInput?.command ?? out?.command;
        if (typeof cmd === 'string' && !c.cmd) {
          c.cmd = cmd;
          if (runs.has(file)) on.named(file, c);
        }
        if (out?.type === 'Bash' && (u.status === 'completed' || u.status === 'failed')) c.end = { ts: at, code: Number.isInteger(out.exit_code) && !out.signal ? out.exit_code : undefined, cwd: out.current_dir };
      }
      for (const [id, c] of s.calls) if (c.end && runs.has(fileOf(s, id)) && !runs.get(fileOf(s, id)).closed && (now || !files.behind(fileOf(s, id)))) finish(fileOf(s, id), c);
    }
  }
  function finish(file, { end }) {
    files.done(file);
    runs.get(file).closed = true;
    if (typeof end.cwd === 'string') on.named(file, { cwd: end.cwd });
    on.close(file, { ts: end.ts, ...(end.code !== undefined && { code: end.code }) });
  }
  return {
    find, ready: () => sessions.size > 0,
    tick(slow) { if (!sessions.size && slow) find(); if (slow) read(); files.look(); files.read(); },
    started: () => files.started(),
    missing: () => sessions.size ? null : 'The files of this Grok Build session were not found.',
    end() { files.look(); files.read(64); read(true); files.close(); },
  };
}

// ---------- Codex ----------
// The class is reached through the server's own options: the bundled file has one export.
const WebSocket = new WebSocketServer({ noServer: true }).options.WebSocket;
const CODEX_WAIT = 8000;

// Node cannot open this kind of socket on Windows. Codex brings its own way through: a program that passes bytes on.
function throughCodex(home) {
  const releases = path.join(home, 'packages', 'app-server-daemon', 'releases'), exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const file = list(releases).filter(e => e.isDirectory()).map(e => path.join(releases, e.name, 'bin', exe)).filter(f => fs.existsSync(f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!file) throw new Error('no codex');
  const child = spawn(file, ['app-server', 'proxy'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, CODEX_HOME: home } });
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.on('error', () => stream.destroy());
  child.stdin.on('error', () => {});
  stream.on('close', () => child.kill());
  return stream;
}

// Windows refuses to say anything about this kind of file, except that its folder lists it.
export function socketThere(socket, platform = process.platform) {
  try {
    if (platform === 'win32') return fs.readdirSync(path.dirname(socket)).includes(path.basename(socket));
    const stat = fs.statSync(socket);
    return stat.isSocket() && owned(stat);
  } catch { return false; }
}

function codex({ log, env, from, on }) {
  const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const socket = env.OFFVIEW_CODEX_SOCKET || path.join(home, 'app-server-control', 'app-server-control.sock');
  const waiting = new Map(), threads = new Map(), runs = new Map();
  let ws = null, id = 0, root = null, reason = null, open = false, asking = false, closed = false;

  // Only these three are ever sent. A question from Codex (may this command run?) is for the person and is not answered.
  function call(method, params) {
    return new Promise((resolve, reject) => {
      const n = ++id, timer = setTimeout(() => { waiting.delete(n); reject(new Error('Codex did not answer.')); }, CODEX_WAIT);
      waiting.set(n, m => { clearTimeout(timer); if (m.error) reject(new Error(String(m.error.message).slice(0, 200))); else resolve(m.result); });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  }
  function connect() {
    if (ws || closed) return;
    if (!socketThere(socket)) { reason = 'Codex has no local server here. codex exec does not start one.'; return; }
    const dial = () => process.platform === 'win32' || env.OFFVIEW_CODEX_PROXY ? throughCodex(home) : net.connect(fs.realpathSync(socket));
    ws = new WebSocket('ws://localhost/', { createConnection: dial, perMessageDeflate: false, handshakeTimeout: CODEX_WAIT, maxPayload: 256 * 1024 * 1024 });
    ws.on('error', () => {});
    ws.on('close', () => { ws = null; open = false; threads.clear(); for (const w of waiting.values()) w({ error: { message: 'closed' } }); waiting.clear(); if (!closed && root) { reason = 'Codex closed its local server.'; on.state('lost', reason); } });
    ws.on('message', data => {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m); waiting.delete(m.id); } else if (m.method && m.id === undefined) notice(m.method, m.params || {});
    });
    ws.on('open', async () => {
      try {
        await call('initialize', { clientInfo: { name: 'offview', title: 'Offview', version: '1' }, capabilities: null });
        ws.send(JSON.stringify({ method: 'initialized' }));
        open = true;
        await threadsNow();
      } catch (e) { reason = 'Codex’s local server did not accept a listener (' + e.message + ').'; }
    });
  }
  async function threadsNow() {
    if (!open || asking) return;
    asking = true;
    try {
      const { data = [] } = await call('thread/loaded/list', {});
      for (const t of data) {
        if (threads.has(t) || typeof t !== 'string') continue;
        const mine = callToken(t) === log;
        if (!mine && !root) continue;
        const { thread } = await call('thread/read', { threadId: t }).catch(() => ({}));
        const parent = thread?.parentThreadId;
        if (!mine && !(parent && threads.get(parent))) { if (thread && !parent) threads.set(t, null); continue; }
        // a thread can be joined once its first turn has been saved
        // known before the answer: what already runs is told in the same breath
        threads.set(t, { helper: mine ? undefined : t });
        const joined = await call('thread/resume', { threadId: t, excludeTurns: true }).then(() => true, e => { reason = 'Codex did not share this session (' + e.message + ').'; return false; });
        if (!joined) { threads.delete(t); continue; }
        if (mine) { root = t; reason = null; on.state('reading'); }
        else on.helper(t, { parent: parent === root ? undefined : parent });
      }
      if (!root && !data.some(t => callToken(t) === log)) reason = 'This Codex session does not use its local server. codex exec does not.';
    } catch {} finally { asking = false; }
  }
  // Codex may leave out how a command's output began, and tells the whole of it only at the end. A key could be cut in
  // two there, so the first line heard, and lines that look like the inside of a key file, wait for the whole text.
  function heard(key, run, text, ts) {
    run.heard += text;
    if (run.begun && run.had != null && inKey(run.had)) return;
    if (run.shown == null) {
      let at = 0;
      for (;;) {
        const end = run.heard.slice(at).search(/[\r\n]/);
        if (end < 0) return;
        const next = at + end + 1, line = /^[^\r\n]*/.exec(run.heard.slice(next))[0];
        at = next;
        if (next >= run.heard.length || /^\s*[A-Za-z0-9+/=]{24,}$/.test(line)) { if (next >= run.heard.length) return; continue; }
        break;
      }
      run.shown = at;
      run.first = ts;
      text = run.heard.slice(at);
    }
    if (text) on.data(key, text, { ts });
  }
  // Of a command that ran before the recording, what it had printed when Codex told of it (run.had) may be from before
  // Start. What came after that is not; only the rest of its line, or of a key file it stands in, goes with it. When the
  // whole does not begin with what was told, nothing but what was heard is certain, and a gap says that some is left out.
  const inKey = had => had.lastIndexOf('-----BEGIN') > had.lastIndexOf('-----END') || /-{1,5}(?:B|BE|BEG|BEGI)?$/.test(had);
  function sinceStart(run, whole, end) {
    if (whole === run.heard) return whole;
    if (run.had == null || !whole.startsWith(run.had)) { on.partial('early', end); return ''; }
    const after = whole.slice(run.had.length), rest = inKey(run.had) ? /^[^]*?-----END[^\r\n]*(?:\r\n?|\n)?/ : !run.had || /[\r\n]$/.test(run.had) ? /^/ : /^[^\r\n]*(?:\r\n?|\n)/;
    const cut = rest.exec(after);
    return cut ? after.slice(cut[0].length) : '';
  }
  function rest(key, run, whole, end) {
    if (run.begun) whole = sinceStart(run, whole, end);
    if (run.shown == null) { if (whole) on.data(key, whole, { ts: end, late: { from: run.began, to: end } }); return; }
    const shown = run.heard.slice(run.shown), at = whole.indexOf(shown);
    if (at >= 0) {
      if (at > 0) on.data(key, whole.slice(0, at), { ts: run.first, late: { from: run.began, to: run.first }, before: true });
      if (whole.length > at + shown.length) on.data(key, whole.slice(at + shown.length), { ts: end, late: { from: run.first, to: end } });
    } else if (whole.length > shown.length) on.data(key, whole, { ts: end, late: { from: run.began, to: end }, whole: true });
  }
  // Codex tells a new listener of commands that run already, and says when each began: to a few hundred ms.
  function start(item, thread, at, had) {
    const begun = at < from + 500, ts = begun ? Date.now() : at;
    runs.set(item.id, { heard: '', began: ts, begun, had });
    on.open(item.id, { ts, call: item.id, helper: thread.helper, ...(begun && { begun }) });
    on.named(item.id, { cmd: commandOf(item), cwd: item.cwd });
  }
  function notice(method, p) {
    const now = Date.now(), thread = threads.get(p.threadId);
    if (method === 'thread/started') return void threadsNow();
    if (!thread) return;
    const item = p.item, child = item?.newThreadId || item?.receiverThreadId || item?.receiverThreadIds?.[0];
    if (/^collab\w*ToolCall$/i.test(item?.type) && typeof child === 'string' && /spawn/i.test(item.tool)) on.helper(child, { call: item.id, parent: thread.helper });
    if (method === 'item/started' && item?.type === 'commandExecution') {
      if (!runs.has(item.id)) start(item, thread, item.startedAtMs || p.startedAtMs || now, item.aggregatedOutput);
    } else if (method === 'item/commandExecution/outputDelta' && runs.has(p.itemId)) {
      heard(p.itemId, runs.get(p.itemId), String(p.delta ?? ''), p.emittedAtMs || now);
    } else if (method === 'item/completed' && item?.type === 'commandExecution') {
      const whole = item.aggregatedOutput ?? '', end = p.completedAtMs || now;
      if (!runs.has(item.id)) {
        start(item, thread, item.startedAtMs || (item.durationMs != null ? end - item.durationMs : 0));
      }
      rest(item.id, runs.get(item.id), whole, end);
      runs.delete(item.id);
      on.close(item.id, { ts: end, ...(Number.isInteger(item.exitCode) && { code: item.exitCode }) });
    }
  }
  // Codex shows `/bin/bash -lc '...'`; the words inside are what was asked for
  const commandOf = item => item.commandActions?.length === 1 && typeof item.commandActions[0].command === 'string' ? item.commandActions[0].command : String(item.command || '');
  return {
    find: connect, ready: () => !!root,
    tick(slow) { if (slow) { connect(); void threadsNow(); } },
    started() {},
    missing: () => root && ws ? null : reason || 'Codex’s local server has not answered yet.',
    end() { closed = true; try { ws?.close(); setTimeout(() => ws?.terminate(), 500).unref(); } catch {} },
  };
}

const sources = { claude, grok, codex };
export const AGENTS = Object.freeze({ claude: 'Claude Code', grok: 'Grok Build', codex: 'Codex' });

export function openSource({ kind, log }, { env = process.env, from = Date.now(), on }) {
  const make = sources[kind];
  return make && log ? make({ log, env, from, on: { helper() {}, state() {}, partial() {}, ...on } }) : null;
}
