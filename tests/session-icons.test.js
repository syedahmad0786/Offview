import assert from 'node:assert/strict';
import test from 'node:test';
import { get, listSessions, getAllBySession } from '../extension/db.js';
import { iconWriter, withIcons } from '../extension/core/session-icons.js';

const favicon = 'data:image/png;base64,YQ==';
const host = { host: 'site.test', favicon };
const session = { id: 's1', hosts: [host] };
const tab = { sessionId: session.id, tabId: 5, favicon };

test('old inline rows read without an icon lookup or migration', async () => {
  const req = result => {
    const r = { result };
    queueMicrotask(() => r.onsuccess());
    return r;
  };
  const db = { transaction: () => ({ objectStore: name => {
    if (name === 'sessions') return { get: () => req(session), getAll: () => req([session]) };
    if (name === 'tabs') return { index: () => ({ getAll: () => req([tab]) }) };
    assert.fail('unexpected store: ' + name);
  } }) };
  assert.deepEqual(await get(db, 'sessions', 's1'), session);
  assert.deepEqual(await listSessions(db), [session]);
  assert.deepEqual(await getAllBySession(db, 'tabs', 's1'), [tab]);
});

test('one copy per recording, reused across edits, tabs and hosts, not keyed by host name', () => {
  const rows = [];
  const pack = iconWriter(session.id, rows, row => rows.push(row));
  const stored = pack('sessions', session);
  const first = pack('tabs', tab);
  const second = pack('tabs', { ...tab, tabId: 6, favicon: favicon + 'b' });
  assert.equal(rows.length, 2);
  assert.equal(stored.hosts[0].iconId, first.iconId);
  assert.notEqual(first.iconId, second.iconId);
  const icons = new Map(rows.map(r => [r.iconId, r.favicon]));
  assert.deepEqual(withIcons('sessions', stored, icons), session);
  assert.deepEqual(withIcons('tabs', first, icons), tab);
  const edit = iconWriter(session.id, rows, () => assert.fail('rewrote an existing icon'));
  assert.deepEqual(edit('sessions', session), stored);
  assert.equal(withIcons('tabs', first, new Map()).favicon, '');
  assert.deepEqual(pack('tabs', { ...tab, favicon: '', iconId: 0 }), { ...tab, favicon: '' });
});
