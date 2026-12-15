// regression: a caller key (or any proof nonce or token) is authority on the agent surface, not recording content.
// Every path that writes rows to a file drops it, and every path that reads rows from a file ignores it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUTHORITY_FIELDS, withoutAuthority } from '../extension/core/authority.js';
import { portableDump } from '../extension/db.js';
import { MAGIC, encodeRecord, scan, memoryReader, portableRow, createFold } from '../extension/core/safe-format.js';

const KEY = 'task-key-7f3a9c';
const NONCE = 'ovx-0123456789abcdef0123456789abcdef';
const keyedRow = () => ({
  id: 's1', name: 'Keyed', startedAt: 1000, endedAt: 9000, typed: { h: ['x'] }, settings: { quality: 'balanced' },
  startedBy: { agent: 'aside', via: 'page', callerKey: KEY, proof: NONCE },
  autoExport: { sop: { state: 'done', by: { agent: 'aside', callerKey: KEY } } },
  token: NONCE, nonce: NONCE, sessionKey: KEY,
});
const noAuthority = (text) => !text.includes(KEY) && !text.includes(NONCE) && !AUTHORITY_FIELDS.some((f) => text.includes('"' + f + '"'));

test('withoutAuthority drops every authority field at any depth of plain rows and leaves the rest as it was', () => {
  const row = keyedRow();
  const out = withoutAuthority(row);
  assert.ok(noAuthority(JSON.stringify(out)), JSON.stringify(out));
  assert.deepEqual(out.startedBy, { agent: 'aside', via: 'page' });
  assert.deepEqual(out.autoExport, { sop: { state: 'done', by: { agent: 'aside' } } });
  assert.equal(out.name, 'Keyed');
  assert.equal(row.startedBy.callerKey, KEY, 'the row itself is not changed');
  assert.deepEqual(withoutAuthority([{ a: 1, callerKey: KEY }]), [{ a: 1 }]);
  const bytes = new Uint8Array([1, 2]);
  assert.equal(withoutAuthority({ z: bytes }).z, bytes, 'bytes are left as they are');
  assert.equal(withoutAuthority(null), null);
  assert.equal(withoutAuthority('x'), 'x');
});

test('the Library and raw export file holds no authority field in any row; page data is not touched', () => {
  const dump = {
    format: 'afr-session', version: 2, session: keyedRow(),
    tabs: [{ tabId: 3, url: 'https://a.test/', by: { callerKey: KEY } }],
    steps: [{ ts: 2000, kind: 'mark', label: 'Checkpoint', by: { agent: 'aside', callerKey: KEY, token: NONCE } }],
    chunks: [{ tabId: 3, pageId: 'p', seq: 0, events: [{ type: 2, data: { node: { attributes: { nonce: 'page-own-nonce', token: 'page-own-token' } } } }] }],
  };
  const file = JSON.stringify(portableDump(dump));
  const rows = JSON.stringify({ ...JSON.parse(file), chunks: [] });
  assert.ok(noAuthority(rows), rows);
  assert.ok(!file.includes(KEY), 'the caller key is nowhere in the file');
  assert.ok(file.includes('page-own-nonce') && file.includes('page-own-token'), 'a page\'s own attributes are recording content');
  const back = JSON.parse(file);
  assert.deepEqual(back.session.startedBy, { agent: 'aside', via: 'page', keyed: true }, 'who started it stays, and that it was keyed; the key does not');
  assert.equal(back.session.typed, undefined);
  assert.equal(back.session.settings, undefined);
  assert.equal(dump.session.startedBy.callerKey, KEY, 'the stored row is not changed');
});

test('the crash-safe and backup files hold no authority field, and a file that has one grants nothing on restore', async () => {
  assert.ok(noAuthority(JSON.stringify(portableRow(keyedRow()))));
  const join = (parts) => { const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
  // a file written by an older build, or by hand, that carries a key
  const bytes = join([MAGIC,
    ...encodeRecord({ t: 'session', v: keyedRow() }),
    ...encodeRecord({ t: 'tab', v: { tabId: 3, title: 'T', by: { callerKey: KEY } } }),
    ...encodeRecord({ t: 'step', k: 1, v: { ts: 2000, kind: 'mark', by: { agent: 'aside', callerKey: KEY } } }),
    ...encodeRecord({ t: 'end', n: 3 })]);
  const fold = createFold();
  await scan(memoryReader(bytes), bytes.length, fold.add);
  const s = fold.state;
  assert.deepEqual(s.session.startedBy, { agent: 'aside', via: 'page' });
  assert.ok(noAuthority(JSON.stringify({ session: s.session, tabs: [...s.tabs.values()], steps: [...s.steps.values()] })));
});
