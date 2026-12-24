// Aside's two local files as Aside writes them: bayside.sqlite (every task's events) and state.db (tasks, and the tabs
// each one owns). The layout of the tab list is as seen in Aside on Windows, 23 Dec 2026.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function asideFiles(folder, { tabs = true } = {}) {
  fs.mkdirSync(folder, { recursive: true });
  const events = new DatabaseSync(path.join(folder, 'bayside.sqlite')), state = new DatabaseSync(path.join(folder, 'state.db'));
  for (const db of [events, state]) db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF');
  events.exec(`CREATE TABLE bayside_events (session TEXT NOT NULL, seq INTEGER NOT NULL, epoch INTEGER NOT NULL, at INTEGER NOT NULL,
    kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session, seq)) WITHOUT ROWID;
    CREATE TABLE bayside_sessions (session TEXT PRIMARY KEY, tree TEXT, last_seq INTEGER, open INTEGER)`);
  state.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, trigger TEXT, status TEXT, browser_binding TEXT,
    created_at INTEGER, updated_at INTEGER, model TEXT)`);
  if (tabs) state.exec(`CREATE TABLE session_tabs (id INTEGER PRIMARY KEY, session_id TEXT, ownership TEXT, source TEXT, target_id TEXT,
    url TEXT, data TEXT, created_at INTEGER, updated_at INTEGER, UNIQUE (session_id, target_id))`);
  const seqs = new Map();
  const insert = events.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
  const last = events.prepare('INSERT INTO bayside_sessions VALUES (?, ?, ?, 1) ON CONFLICT (session) DO UPDATE SET last_seq = excluded.last_seq');
  function write(session, kind, body, at = Date.now()) {
    const seq = (seqs.get(session) || 0) + 1;
    seqs.set(session, seq);
    insert.run(session, seq, at, kind, JSON.stringify(body));
    last.run(session, session.split('/')[0], seq);
    return at;
  }
  const row = state.prepare('INSERT INTO sessions (id, parent_id, title, trigger, status, browser_binding, created_at, updated_at, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  return {
    events, state, write,
    session(id, { parent = null, call = null, title = 'Task ' + id, model = null } = {}) {
      const now = Math.floor(Date.now() / 1000);
      row.run(id, parent, title, JSON.stringify(parent ? { type: 'subagent', toolCallId: call } : { type: 'user', source: 'sidepanel' }),
        'running', '{}', now, now, model && JSON.stringify(model));
    },
    turn: (id, on = true) => write(id, on ? 'turnStart' : 'turnEnd', { kind: on ? 'turnStart' : 'turnEnd', turnId: 'turn', ...(!on && { status: 'done' }) }),
    person: (id, content, at) => write(id, 'input', { kind: 'input', mode: 'prompt', message: { role: 'user', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content } }, at),
    agent: (id, text, calls = [], at) => write(id, 'message', { kind: 'message', turnId: 'turn', message: { role: 'assistant', stopReason: calls.length ? 'toolUse' : 'stop',
      content: [...(text ? [{ type: 'text', text }] : []), ...calls.map(c => ({ type: 'toolCall', ...c }))] } }, at),
    spawn: (id, call) => write(id, 'message', { kind: 'message', message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: call, name: 'subagent', arguments: { action: 'spawn', prompt: 'Do the assigned part' } }] } }),
    // A step's result, as Aside writes it: whether it failed, an edit's diff, a picture.
    result: (id, call, name, { error = false, details, content = [] } = {}) => write(id, 'message', { kind: 'message', message: { role: 'toolResult', toolCallId: call, toolName: name, isError: error, details, content } }),
    close() { for (const db of [events, state]) if (db.isOpen) db.close(); },
  };
}
