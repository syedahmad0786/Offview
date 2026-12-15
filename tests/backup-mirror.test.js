// The extension side of the backup folder (extension/safe/backup.js) with a fake bridge and storage: off unless the
// person switched it on, deletes owed while the bridge is away go first on connect and are never restored, and
// only Settings can change the switch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackup, BACKUP_KEY, OWED_KEY } from '../extension/safe/backup.js';

const D1 = 'r-' + '1'.repeat(64), D2 = 'r-' + '2'.repeat(64);
globalThis.chrome = { runtime: { id: 'abx', getURL: (p) => 'chrome-extension://abx/' + p } };
// an empty Origin Private File System
Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: { getDirectory: async () => ({ getDirectoryHandle: async () => { throw Object.assign(new Error('nf'), { name: 'NotFoundError' }); } }) } });

function fakeStorage(init = {}, { broken = false } = {}) {
  const data = structuredClone(init);
  return {
    data,
    get: async (k) => { if (broken) throw new Error('unreadable'); return k in data ? { [k]: structuredClone(data[k]) } : {}; },
    set: async (o) => { await new Promise((r) => setTimeout(r, Math.random() * 3)); Object.assign(data, structuredClone(o)); },
  };
}
function fakeBridge(listing) {
  const b = { up: false, calls: [], connect: null };
  b.connected = () => b.up;
  b.onConnect = (fn) => { b.connect = fn; };
  b.call = async (op, args = {}) => {
    b.calls.push([op, args.dir || null, args.file || null]);
    if (op === 'list') return { ok: true, dirs: listing.filter((d) => !b.calls.some(([o, dir, f]) => o === 'remove' && dir === d.name && !f)) };
    if (op === 'info') return { ok: true, dir: '/backups', recordings: 0, bytes: 0 };
    return { ok: true };
  };
  return b;
}
const settle = () => new Promise((r) => setTimeout(r, 50));

test('missing or unreadable switch means off: nothing is copied or owed', async () => {
  for (const storage of [fakeStorage(), fakeStorage({}, { broken: true }), fakeStorage({ [BACKUP_KEY]: { enabled: 'yes' } }), fakeStorage({ [BACKUP_KEY]: true })]) {
    const bridge = fakeBridge([]);
    bridge.up = true;
    const m = createBackup({ bridge, storage });
    await m.sealed('id', D1, 's-abcdef.abx');
    await m.removed(D1);
    await m.sync([{ id: 'id', dirName: D1, file: 's-abcdef.abx' }]);
    await settle();
    assert.deepEqual(bridge.calls, []);
    assert.equal((await m.status()).enabled, false);
  }
});

test('a delete while the bridge is away is removed first on connect and never restored', async () => {
  const storage = fakeStorage({ [BACKUP_KEY]: { enabled: true } });
  const bridge = fakeBridge([{ name: D1, files: [{ name: 's-abcdef.abx', size: 100 }] }, { name: D2, files: [{ name: 's-bcdefg.abx', size: 100 }] }]);
  const m = createBackup({ bridge, storage, safe: () => ({ restoreMissing: async () => { throw new Error('nothing to restore'); } }) });
  await Promise.all([m.removed(D1), m.removed(D2), m.sealed('x', 'r-' + '3'.repeat(64), 's-cdefgh.abx')]);
  assert.deepEqual(Object.keys(storage.data[OWED_KEY].removes).sort(), [D1, D2], 'both deletes are owed, none lost to a concurrent write');
  assert.equal(storage.data[OWED_KEY].puts['r-' + '3'.repeat(64)], 's-cdefgh.abx');
  bridge.up = true;
  await bridge.connect();
  await settle();
  const first = bridge.calls.slice(0, 2);
  assert.deepEqual(first.map((c) => c[0]), ['remove', 'remove']);
  assert.deepEqual(first.map((c) => c[1]).sort(), [D1, D2]);
  assert.equal(bridge.calls.some(([op]) => op === 'get'), false, 'nothing is pulled back');
  assert.deepEqual(storage.data[OWED_KEY].removes, {});
});

test('deletes are honoured after the switch is turned off', async () => {
  const storage = fakeStorage({ [BACKUP_KEY]: { enabled: false }, [OWED_KEY]: { puts: {}, removes: {}, active: true } });
  const bridge = fakeBridge([]);
  bridge.up = true;
  const m = createBackup({ bridge, storage });
  await m.removed(D1);
  await settle();
  assert.deepEqual(bridge.calls, [['remove', D1, null]]);
});

test('only Settings can change the switch', async () => {
  const storage = fakeStorage();
  const m = createBackup({ bridge: fakeBridge([]), storage });
  for (const sender of [null, { id: 'other', url: 'chrome-extension://abx/settings.html' }, { id: 'abx', url: 'chrome-extension://abx/library.html' }, { id: 'abx', url: 'https://evil.test/settings.html' }, { id: 'abx', url: 'chrome-extension://abx/settings.html.evil' }]) {
    const r = await m.set({ enabled: true }, sender);
    assert.match(r.error, /Only Offview Settings/);
  }
  assert.equal(storage.data[BACKUP_KEY], undefined);
  const r = await m.set({ enabled: true }, { id: 'abx', url: 'chrome-extension://abx/settings.html#agent' });
  assert.equal(r.enabled, true);
  assert.deepEqual(storage.data[BACKUP_KEY], { enabled: true });
  await m.set({ enabled: 'true' }, { id: 'abx', url: 'chrome-extension://abx/settings.html' });
  assert.deepEqual(storage.data[BACKUP_KEY], { enabled: false }, 'anything but true is off');
});

test('a delete whose remove fails stays owed and is still not restored', async () => {
  const storage = fakeStorage({ [BACKUP_KEY]: { enabled: true }, [OWED_KEY]: { puts: {}, removes: { [D1]: 1 }, active: true } });
  const bridge = fakeBridge([{ name: D1, files: [{ name: 's-abcdef.abx', size: 100 }] }]);
  const call = bridge.call;
  bridge.call = async (op, args) => { if (op === 'remove') { bridge.calls.push([op, args.dir, null]); throw new Error('disk busy'); } return call(op, args); };
  const m = createBackup({ bridge, storage });
  bridge.up = true;
  await bridge.connect();
  await settle();
  assert.ok(bridge.calls.some(([op]) => op === 'list'), 'the folder was listed');
  assert.equal(bridge.calls.some(([op]) => op === 'get' || op === 'stat'), false, 'nothing is pulled back');
  assert.ok(storage.data[OWED_KEY].removes[D1], 'still owed');
});

test('a delete is noted as owed before removed() resolves, whatever the folder does, and a failed note rejects', async () => {
  const storage = fakeStorage({ [BACKUP_KEY]: { enabled: true } });
  const bridge = fakeBridge([]);
  bridge.up = true;
  let release;
  const call = bridge.call;
  // the folder's own removal hangs: the caller must not wait for it, only for the note
  bridge.call = async (op, args) => { if (op === 'remove') await new Promise((r) => { release = r; }); return call(op, args); };
  const m = createBackup({ bridge, storage });
  await m.removed(D1);
  assert.ok(storage.data[OWED_KEY].removes[D1], 'owed as soon as removed() resolves');
  assert.equal(bridge.calls.some(([op]) => op === 'remove'), false, 'the folder has not answered yet');
  await settle();
  release();
  await settle();
  assert.deepEqual(storage.data[OWED_KEY].removes, {}, 'settled once the folder removed it');

  const full = fakeStorage({ [BACKUP_KEY]: { enabled: true } });
  full.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  const n = createBackup({ bridge: fakeBridge([]), storage: full });
  await assert.rejects(n.removed(D1), /quota/i, 'the engine must not delete its copies when the removal could not be noted');
  await assert.rejects(n.trimming(D1, { range: { from: 1, to: 2 } }), /quota/i);
});

test('a trim stays owed to the folder until a file sealed after it is there', async () => {
  const storage = fakeStorage({ [BACKUP_KEY]: { enabled: true } });
  const bridge = fakeBridge([]);
  const m = createBackup({ bridge, storage });
  const t1 = { dropIdleTabs: false, range: { from: 10, to: 20 } }, t2 = { dropIdleTabs: true, range: null };
  await m.trimming(D1, t1);
  assert.deepEqual(storage.data[OWED_KEY].trims[D1], [{ trim: t1, file: null }], 'noted before the trim is made');
  // the engine seals the trimmed recording and, straight after, the person trims again
  const sealed = m.sealed('x', D1, 's-bbbbbb.abx');
  const again = m.trimming(D1, t2);
  await Promise.all([sealed, again]);
  assert.deepEqual(storage.data[OWED_KEY].trims[D1], [{ trim: t1, file: 's-bbbbbb.abx' }, { trim: t2, file: null }], 'only the trim made before the seal is in that file');
  assert.equal(storage.data[OWED_KEY].puts[D1], 's-bbbbbb.abx', 'the bridge is away: the new file is owed');
  // however many trims are made while the bridge is away, none is forgotten
  for (let i = 0; i < 12; i++) await m.trimming(D1, { dropIdleTabs: false, range: { from: 10, to: 20 - i } });
  assert.equal(storage.data[OWED_KEY].trims[D1].length, 14);
  assert.deepEqual(storage.data[OWED_KEY].trims[D1][0], { trim: t1, file: 's-bbbbbb.abx' });
  // a delete forgets them
  await m.removed(D1);
  assert.equal(storage.data[OWED_KEY].trims[D1], undefined);

  // off and never switched on: nothing is noted
  const off = fakeStorage();
  const o = createBackup({ bridge: fakeBridge([]), storage: off });
  await o.trimming(D1, t1);
  await o.sealed('x', D1, 's-bbbbbb.abx');
  assert.equal(off.data[OWED_KEY], undefined);
});
