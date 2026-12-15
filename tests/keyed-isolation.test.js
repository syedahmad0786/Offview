import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createRouter } from '../extension/agent/router.js';
import { validateRequest } from '../extension/agent/protocol.js';
import { keyTag, grantHandle, HANDLE_RE } from '../extension/core/authority.js';
import { editGrants, grantedTo, joinSources, movedGrants } from '../extension/core/grants.js';
import { portableRow } from '../extension/core/safe-format.js';
import { portableDump } from '../extension/db.js';
import { fakeDeps } from './agent-fakes.mjs';
import { toRequest } from '../agent/offview.mjs';

// regression: a record made with a key stays its key's alone, also after it was restored from a file that holds no key.
const req = (cmd, args = {}, agent = 'aside') => ({ v: 1, id: 'r', cmd, args, agent });
const native = { via: 'native' };
const subtle = (globalThis.crypto || webcrypto).subtle;
const secret = (byte) => subtle.importKey('raw', new Uint8Array(32).fill(byte), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

async function bench() {
  const s = await secret(7);
  const { deps, db } = fakeDeps({ keyTag: (k) => keyTag(s, k) });
  return { deps, db, r: createRouter(deps), tag: (k) => keyTag(s, k) };
}
// the row a restore brings back: the crash-safe copy kept keyed and keyTag, never the key
const restored = async (tag, key, extra = {}) => portableRow({ id: 'rec1', startedAt: 1000, endedAt: 2000, name: 'Task', startedBy: { agent: 'aside', via: 'native', callerKey: key, keyed: true, keyTag: await tag(key) }, ...extra });

test('the key tag is an HMAC under this browser\'s secret: stable, different per key and per secret, never the key', async () => {
  const a = await secret(1), b = await secret(2);
  const t = await keyTag(a, 'task-key');
  assert.equal(t, await keyTag(a, 'task-key'));
  assert.notEqual(t, await keyTag(a, 'task-key2'));
  assert.notEqual(t, await keyTag(b, 'task-key'), 'another browser (another secret) gets another tag');
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(t.includes('task-key'), false);
});

test('a keyed record restored without its key refuses every other caller and lets the original key back in', async () => {
  const { r, db, tag } = await bench();
  const row = await restored(tag, 'owner-key');
  assert.equal(row.startedBy.callerKey, undefined, 'the file holds no key');
  assert.deepEqual([row.startedBy.keyed, typeof row.startedBy.keyTag], [true, 'string']);
  db.sessions.set('rec1', row);
  // same agent name, no key: before regression this was legacy name ownership and got in
  let res = await r.handle(req('recording.get', { id: 'rec1' }), native);
  assert.equal(res.error?.code, 'not_found', 'no key, same name');
  res = await r.handle(req('recording.get', { id: 'rec1', sessionKey: 'someone-else' }), native);
  assert.equal(res.error?.code, 'not_found', 'another key');
  res = await r.handle(req('recordings.list', {}), native);
  assert.equal(JSON.stringify(res.result).includes('rec1'), false, 'not listed to a keyless caller');
  res = await r.handle(req('recordings.list', { sessionKey: 'owner-key' }), native);
  assert.equal(JSON.stringify(res.result).includes('rec1'), true, 'listed to the original key');
  res = await r.handle(req('recording.get', { id: 'rec1', sessionKey: 'owner-key' }), native);
  assert.equal(res.ok, true, 'the original key proves itself against the tag: ' + JSON.stringify(res.error));
  res = await r.handle(req('recording.get', { id: 'latest', sessionKey: 'owner-key' }), native);
  assert.equal(res.result?.id ?? res.result?.sessionId ?? res.result?.recording?.id, 'rec1', 'latest finds it too');
});

test('a keyed record whose tag is lost (another browser, an import) fails closed to every agent caller', async () => {
  const { r, db } = await bench();
  db.sessions.set('rec1', { id: 'rec1', startedAt: 1000, endedAt: 2000, startedBy: { agent: 'aside', via: 'native', keyed: true } });
  for (const args of [{}, { sessionKey: 'owner-key' }, { sessionKey: 'x' }]) {
    assert.equal((await r.handle(req('recording.get', { id: 'rec1', ...args }), native)).error?.code, 'not_found', JSON.stringify(args));
  }
});

test('name ownership stays only for records marked as never having had a key', async () => {
  const { r, db } = await bench();
  db.sessions.set('old', { id: 'old', startedAt: 1000, endedAt: 2000, startedBy: { agent: 'aside', via: 'native', keyed: false } });
  assert.equal((await r.handle(req('recording.get', { id: 'old' }), native)).ok, true);
  assert.equal((await r.handle(req('recording.get', { id: 'old' }, 'other'), native)).error?.code, 'not_found');
  assert.equal((await r.handle(req('recording.get', { id: 'old', sessionKey: 'k' }), native)).error?.code, 'not_found');
});

test('a record from before the marker, with neither key nor marker (an old sealed copy), fails closed to every agent caller', async () => {
  const { r, db } = await bench();
  db.sessions.set('pre', { id: 'pre', startedAt: 1000, endedAt: 2000, startedBy: { agent: 'aside', via: 'native' } });
  for (const [args, agent] of [[{}, 'aside'], [{ sessionKey: 'k' }, 'aside'], [{}, 'other']]) {
    assert.equal((await r.handle(req('recording.get', { id: 'pre', ...args }, agent), native)).error?.code, 'not_found', JSON.stringify([args, agent]));
  }
  const listed = await r.handle(req('recordings.list', {}), native);
  assert.equal(JSON.stringify(listed.result).includes('"pre"'), false, 'not listed by name');
  // a new keyless start is marked, so its name owns it
  const id = (await r.handle(req('start', { scope: 'tabs', tabIds: [11] }), native)).result.sessionId;
  assert.equal(db.sessions.get(id)?.startedBy?.keyed ?? db.started.at(-1).startedBy.keyed, false);
});

test('a file keeps the keyed marker and drops the tag; the crash-safe row keeps both and never the key', async () => {
  const session = { id: 's', startedAt: 1, startedBy: { agent: 'aside', via: 'page', callerKey: 'KEY-1', keyed: true, keyTag: 'TAG-1' } };
  const file = portableDump({ format: 'afr-session', version: 2, session, chunks: [] });
  assert.deepEqual(file.session.startedBy, { agent: 'aside', via: 'page', keyed: true });
  // a record from before the marker existed is marked by its key
  const old = portableDump({ format: 'afr-session', version: 2, session: { id: 'o', startedBy: { agent: 'a', callerKey: 'K' } }, chunks: [] });
  assert.deepEqual(old.session.startedBy, { agent: 'a', keyed: true });
  const plain = portableDump({ format: 'afr-session', version: 2, session: { id: 'p', startedBy: { agent: 'a' } }, chunks: [] });
  assert.deepEqual(plain.session.startedBy, { agent: 'a' }, 'a record without a key is not marked');
  assert.deepEqual(portableRow(session).startedBy, { agent: 'aside', via: 'page', keyed: true, keyTag: 'TAG-1' });
  assert.deepEqual(portableRow({ id: 'o', startedBy: { agent: 'a', callerKey: 'K' } }).startedBy, { agent: 'a', keyed: true });
});

test('tabs.grant: the owner names another task by its public handle, never its key; revoke takes it back', async () => {
  const { r, db, deps } = await bench();
  const grants = [];
  const HA = 'task-' + 'A'.repeat(22), HB = 'task-' + 'B'.repeat(22);
  deps.grantTabs = async (o) => { grants.push(o); return o.to === HA ? { error: 'bad_to' } : { sessionId: o.sessionId, granted: !o.revoke, tabIds: o.tabIds || null }; };
  const r2 = createRouter(deps);
  assert.equal(validateRequest(req('tabs.grant', { sessionKey: 'a' })).ok, false, 'to is required');
  assert.equal((await r2.handle(req('tabs.grant', { to: HB }), native)).error.code, 'bad_request', 'only a keyed owner grants');
  assert.equal((await r2.handle(req('tabs.grant', { sessionKey: 'a', to: HB }), native)).ok, false, 'nothing live for the caller');
  const id = (await r2.handle(req('start', { sessionKey: 'a', scope: 'tabs', tabIds: [11] }), native)).result.sessionId;
  // a key is not a handle: it is refused before anything reaches the recorder
  const n = grants.length;
  for (const to of ['b', 'other-task-key-12345678', 'task-short']) {
    const res = await r2.handle(req('tabs.grant', { sessionKey: 'a', to }), native);
    assert.equal(res.error?.code, 'bad_request', to);
    if (to.length > 8) assert.equal(JSON.stringify(res).includes(to), false, 'the refused key is not echoed');
  }
  assert.equal(grants.length, n);
  assert.equal((await r2.handle(req('tabs.grant', { sessionKey: 'a', to: HA }), native)).error.code, 'bad_request', 'not to itself');
  let res = await r2.handle(req('tabs.grant', { sessionKey: 'a', to: HB, tabIds: [11] }), native);
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.deepEqual(grants.at(-1), { sessionId: id, callerKey: 'a', agent: 'aside', to: HB, tabIds: [11], revoke: false });
  res = await r2.handle(req('tabs.grant', { sessionKey: 'a', to: HB, revoke: true }), native);
  assert.deepEqual([res.ok, grants.at(-1).revoke, grants.at(-1).tabIds], [true, true, null]);
  assert.equal((await r2.handle(req('tabs.grant', { sessionKey: 'b', to: HA }), native)).ok, false, 'another key cannot grant a\'s tabs');
  assert.deepEqual(toRequest(['grant-tabs', HB, '--tab-ids', '11,12', '--revoke']).args, { to: HB, tabIds: [11, 12], revoke: true });
  void db;
});

test('the grant handle: derived from the key under the browser secret, apart from the tag, and shown only as the owner field', async () => {
  const a = await secret(1), b = await secret(2);
  const h = await grantHandle(a, 'task-key-123456');
  assert.match(h, HANDLE_RE);
  assert.equal(h, await grantHandle(a, 'task-key-123456'), 'stable for a key');
  assert.notEqual(h, await grantHandle(a, 'task-key-1234567'));
  assert.notEqual(h, await grantHandle(b, 'task-key-123456'), 'another browser, another handle');
  assert.equal(h.includes('task-key'), false);
  assert.equal((await keyTag(a, 'task-key-123456')).startsWith(h.slice(5)), false, 'not a prefix of the key tag');
  // the owner sees its own handle in start and status; nothing else carries the key
  const s = await secret(7);
  const { deps, db } = fakeDeps({ keyTag: (k) => keyTag(s, k) });
  const r = createRouter(deps);
  const start = await r.handle(req('start', { sessionKey: 'owner-key-1', scope: 'tabs', tabIds: [11] }), native);
  const id = start.result.sessionId;
  db.sessions.get(id).startedBy.handle = h;
  const st = await r.handle(req('status', { sessionKey: 'owner-key-1' }), native);
  assert.equal(st.result.startedBy.handle, h, JSON.stringify(st.result.startedBy));
  assert.equal(JSON.stringify(st).includes('owner-key-1'), false);
});

test('grants: tab sets, all tabs with exceptions, revoke of some tabs keeps the rest', () => {
  const H = 'task-' + 'B'.repeat(22), O = 'task-' + 'C'.repeat(22);
  let g = editGrants([], H, [1, 2], false, 1);
  assert.deepEqual(g, [{ to: H, tabIds: [1, 2], at: 1 }]);
  assert.deepEqual(editGrants(g, H, [2], true), [{ to: H, tabIds: [1], at: 1 }]);
  assert.deepEqual(editGrants(g, H, [1, 2], true), []);
  // all tabs, then take tab 2 back: tab 1 and every other tab stay granted
  g = editGrants([{ to: O, tabIds: [9], at: 0 }], H, null, false, 1);
  g = editGrants(g, H, [2], true);
  const owner = { grants: g };
  assert.deepEqual([1, 2, 3].map((t) => grantedTo(owner, H, t)), [true, false, true]);
  assert.equal(grantedTo(owner, O, 9), true, 'another handle\'s grant untouched');
  // granting tab 2 again lifts the exception; granting all again clears it
  assert.equal(grantedTo({ grants: editGrants(g, H, [2], false, 2) }, H, 2), true);
  assert.deepEqual(editGrants(g, H, null, false, 3).find((x) => x.to === H), { to: H, tabIds: null, at: 3 });
  assert.deepEqual(editGrants(g, H, null, true).map((x) => x.to), [O]);
  assert.equal(grantedTo({ grants: g }, null, 1), false, 'no handle, no grant');
  assert.equal(grantedTo({ personGrant: true }, null, 1), true, 'the person\'s Share');
});

test('grants: a replaced tab keeps its joins and grants under the new id; a dependent unkeyed holder is no source', () => {
  const H = 'task-' + 'B'.repeat(22);
  const s = { joined: { 5: ['sA'], 6: ['sA'] }, grants: [{ to: H, tabIds: [5, 7] }, { to: 'task-' + 'C'.repeat(22), tabIds: null, except: [5] }] };
  const m = movedGrants(s, 5, 50);
  assert.deepEqual(m.joined, { 50: ['sA'], 6: ['sA'] });
  assert.deepEqual(m.grants.map((g) => g.tabIds || g.except), [[50, 7], [50]]);
  assert.equal(movedGrants(s, 99, 100), null);
  assert.deepEqual(joinSources(['sA'], true), ['sA'], 'beside a keyed owner the unkeyed holder holds by its leave');
  assert.deepEqual(joinSources([], true), ['unkeyed']);
  assert.deepEqual(joinSources([], false), []);
});
