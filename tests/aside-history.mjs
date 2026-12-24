// A large Aside history: the two files of tests/aside-files.mjs with thousands of older tasks in them, so a read that
// looks through all of them shows. The sizes are those of a real one: 6,500 tasks, about 12,300 event streams, 3 GB.
import fs from 'node:fs';
import path from 'node:path';
import { asideFiles } from './aside-files.mjs';

export function largeHistory(folder, { tasks = 6500, gigabytes = 3.1 } = {}) {
  const files = asideFiles(folder), { events, state } = files;
  for (const db of [events, state]) db.exec('PRAGMA journal_mode = OFF; PRAGMA cache_size = -64000');
  const old = Math.floor(Date.now() / 1000) - 90 * 86400, helpers = Math.round(tasks * 0.9), streams = tasks + helpers;
  // every tenth column of a real row is long: instructions, tool state, permissions
  for (const column of ['permission', 'tool_state', 'system_prompt']) state.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT`);
  state.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${streams})
    INSERT INTO sessions (id, parent_id, title, trigger, status, created_at, updated_at, permission, tool_state, system_prompt)
    SELECT CASE WHEN i <= ${tasks} THEN printf('oldTASK%05d', i) ELSE printf('oldHELP%05d', i - ${tasks}) END,
      CASE WHEN i > ${tasks} THEN printf('oldTASK%05d', i - ${tasks}) END, printf('Old task %d', i),
      CASE WHEN i > ${tasks} THEN json_object('type', 'subagent', 'toolCallId', printf('call_%d', i)) ELSE '{"type":"user"}' END,
      'idle', ${old} + i * 60, ${old} + i * 60 + 50, printf('%.400c', 'p'), printf('%.1500c', 't'), printf('%.12000c', 's') FROM n;
    INSERT INTO session_tabs (session_id, ownership, source, target_id, url, data, created_at, updated_at)
    SELECT id, 'borrowed', 'attachment', 'OLD' || rowid, 'https://old.test/' || rowid, printf('%.2500c', 'd'), created_at, updated_at FROM sessions WHERE rowid % 120 = 0`);
  // Aside's own indexes, as on a real computer
  state.exec('CREATE INDEX sessions_parent ON sessions (parent_id); CREATE INDEX sessions_status ON sessions (status, updated_at); CREATE INDEX tabs_session ON session_tabs (session_id)');
  const size = 7900, each = Math.ceil(gigabytes * 1024 ** 3 / (streams * 8500));
  events.exec(`WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${streams}), e(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM e WHERE n < ${each})
    INSERT INTO bayside_events SELECT CASE WHEN i <= ${tasks} THEN printf('oldTASK%05d', i) ELSE printf('oldTASK%05d/oldHELP%05d', i - ${tasks}, i - ${tasks}) END,
      n, 0, (${old} + i * 60 + n) * 1000, CASE n WHEN 1 THEN 'turnStart' WHEN ${each} THEN 'turnEnd' ELSE 'message' END,
      json_object('message', json_object('role', 'assistant', 'content', printf('%.${size}c', 'x'))) FROM s CROSS JOIN e ORDER BY 1, 2;
    INSERT INTO bayside_sessions SELECT session, session, MAX(seq), 0 FROM bayside_events GROUP BY session`);
  for (const db of [events, state]) db.exec('PRAGMA journal_mode = WAL');
  // on the disk before a suite measures anything: gigabytes still being written out hold up every program that writes
  for (const name of ['bayside.sqlite', 'state.db']) {
    const file = fs.openSync(path.join(folder, name), 'r+');
    fs.fsyncSync(file);
    fs.closeSync(file);
  }
  return files;
}
