// The library's files (agent/library.mjs), the typed-word tags a take-away file may carry (core/typed-tags.js) and
// the rows an imported file may bring (safe/handover.js). The browser side runs in tests/e2e/agent-library.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import '../extension/shared/detect.js';
import { crc32 } from '../agent/backup.mjs';
import { installedStamp } from '../agent/browser.mjs';
import { begin, clearProfile, sweep } from '../agent/keeper.mjs';
import { askLong, awaitSaved, checkId, endLibrary, inboxFolder, libraryRoot, lockLibrary, readPackage, reserveId, savedTaskFile, sendFile, serveLibrary, writePackage } from '../agent/library.mjs';
import { privateDir, profileFolder, publicStatus, readRecord, savingNote, writeRecord } from '../agent/tasks.mjs';
import { restrictToUser } from '../agent/winacl.mjs';
import { createFold, encodeRecord, MAGIC, memoryReader, scan } from '../extension/core/safe-format.js';
import { tagUse } from '../extension/core/typed-tags.js';
import { ACCEPTED_KEY, cleanTyped, createHandover, createJobs, fileSession, importedRecord } from '../extension/safe/handover.js';

const D = globalThis.ABX.detect;
const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovlib-'));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true }); // Offview refuses a folder others can read
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const task = (more = {}) => ({ id: 's1766457114000042', instance: 'a'.repeat(64), owner: 'b'.repeat(64), key: 'c'.repeat(64), startedAt: 1766457114000, profile: 'temp', ...more });
function packed(bytes) {
  return {
    name: 'p-' + '0'.repeat(24) + '.abx', bytes: bytes.length, crc: crc32(bytes), records: 3, version: '1.1.0',
    counts: { tabs: 1, steps: 1, pages: 0, chunks: 0, blobs: 0, lanes: 0, gops: 0, chat: 0 }, chat: { source: 'none', tabId: null, pending: false }, state: 'complete',
    private: { typed: { v: 1, h: ['AAAAAAAAAAA'] }, typedKey: 'k'.repeat(43), startedBy: { agent: 'offview', via: 'native' } },
  };
}
const reader = bytes => async (name, offset, length) => bytes.subarray(offset, offset + length).toString('base64');

test('a recording ID is checked before it names a file, and reserved once', t => {
  const root = libraryRoot(temp(t));
  for (const bad of ['', 's1', '../s1766457114000042', 's1766457114000042/x', 's17664571140000421', 7, null]) assert.throws(() => checkId(bad), { code: 'bad_request' });
  assert.equal(checkId('s1766457114000'), 's1766457114000', 'an older ID without the three digits');
  assert.equal(reserveId(root, 's1766457114000042'), true);
  assert.equal(reserveId(root, 's1766457114000042'), false, 'the second browser to draw it starts again');
  assert.equal(reserveId(root, 's1766457114000043'), true);
  assert.throws(() => reserveId(root, '../escape'), { code: 'bad_request' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'ids')).mode & 0o777, 0o700);
});

test('a start that draws a taken ID is undone and made again', async () => {
  const calls = [];
  const ids = ['s1766457114000042', 's1766457114000042', 's1766457114001007'];
  const client = {
    start: async () => { const sessionId = ids.shift(); calls.push('start ' + sessionId); return { recording: true, sessionId, startedAt: 1766457114000 }; },
    stop: async ({ id }) => { calls.push('stop ' + id); },
  };
  const browser = {
    control: { client: () => client, evaluate: async expression => { calls.push(expression.includes('ABX.handover.clear') ? 'clear' : 'evaluate'); } },
    pipe: { send: async method => (method === 'Target.getTargets' ? { targetInfos: [] } : { targetId: 't' }) },
  };
  const taken = new Set(['s1766457114000042']);
  const started = {};
  let refused = 0;
  await begin(browser, started, 'Name', false, { reserve: id => (taken.has(id) && refused++ < 2 ? false : true) });
  assert.equal(started.id, 's1766457114001007');
  assert.deepEqual(calls, ['start s1766457114000042', 'stop s1766457114000042', 'clear', 'start s1766457114000042', 'stop s1766457114000042', 'clear', 'start s1766457114001007']);
});

test('a package is whole only with its manifest, and is checked against it before the library takes it in', async t => {
  const dir = temp(t);
  const root = libraryRoot(dir);
  const bytes = Buffer.concat([Buffer.from(MAGIC), Buffer.alloc(7 * 1024 * 1024, 7)]);
  assert.equal(readPackage(root, task().id), null, 'nothing yet');
  const manifest = await writePackage(root, task({ gap: { reason: 'early_action' } }), packed(bytes), reader(bytes));
  const folder = inboxFolder(root, task().id);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['manifest.json', 'private.json', 'recording.abx']);
  if (process.platform !== 'win32') {
    for (const name of fs.readdirSync(folder)) assert.equal(fs.statSync(path.join(folder, name)).mode & 0o777, 0o600, name);
    assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  }
  assert.equal(manifest.recording.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(manifest.v, 1);
  assert.equal(manifest.gap.reason, 'early_action');
  assert.ok(!JSON.stringify(manifest).includes('c'.repeat(64)), 'the manifest holds no key');
  const pack = readPackage(root, task().id);
  assert.equal(pack.private.key, 'c'.repeat(64));
  assert.deepEqual(pack.private.typed, { v: 1, h: ['AAAAAAAAAAA'] });
  assert.deepEqual(readRecord(path.join(folder, 'private.json')).startedBy, { agent: 'offview', via: 'native' });

  // a changed byte, a changed key, another recording's manifest, a newer format
  const file = path.join(folder, 'recording.abx');
  const flipped = Buffer.from(bytes);
  flipped[100] ^= 1;
  fs.writeFileSync(file, flipped);
  assert.throws(() => readPackage(root, task().id), { code: 'damaged' });
  fs.writeFileSync(file, bytes);
  writeRecord(path.join(folder, 'private.json'), { ...pack.private, key: 'd'.repeat(64) });
  assert.throws(() => readPackage(root, task().id), { code: 'damaged' });
  writeRecord(path.join(folder, 'private.json'), { v: 1, id: task().id, owner: task().owner, key: task().key, ...packed(bytes).private });
  assert.ok(readPackage(root, task().id));
  writeRecord(path.join(folder, 'manifest.json'), { ...manifest, v: 2 });
  assert.throws(() => readPackage(root, task().id), { code: 'unavailable', message: /newer Offview/ });
  writeRecord(path.join(folder, 'manifest.json'), { ...manifest, id: 's1766457114000043' });
  assert.throws(() => readPackage(root, task().id), { code: 'damaged' });
});

test('a copy that does not match the recording never becomes a package', async t => {
  const root = libraryRoot(temp(t));
  const bytes = Buffer.from('ABXSAFE1 some records');
  await assert.rejects(writePackage(root, task(), { ...packed(bytes), crc: 1 }, reader(bytes)), /does not match/);
  await assert.rejects(writePackage(root, task(), { ...packed(bytes), bytes: bytes.length + 5 }, reader(bytes)), /does not match/);
  await assert.rejects(writePackage(root, task(), packed(bytes), async () => { throw new Error('Browser disconnected.'); }), /disconnected/);
  assert.ok(!fs.existsSync(path.join(inboxFolder(root, task().id), 'manifest.json')));
  assert.equal(readPackage(root, task().id), null, 'without a manifest there is no package');
  // the next try starts from a clean folder
  await writePackage(root, task(), packed(bytes), reader(bytes));
  assert.ok(!fs.existsSync(path.join(inboxFolder(root, task().id), 'recording.abx.part')));
});

test('saved means the library wrote the task file for this very handover; a refusal is passed on', async t => {
  let unlock;
  t.after(() => unlock?.()); // before the folder is removed: hooks run in this order, and Windows keeps a folder with an open file
  const dir = temp(t);
  const root = libraryRoot(dir);
  unlock = lockLibrary(root);
  assert.throws(() => lockLibrary(root), { code: 'busy' });
  const folder = inboxFolder(root, task().id);
  fs.mkdirSync(folder, { recursive: true });
  writeRecord(path.join(folder, 'refused.json'), { v: 1, reason: 'damaged', note: 'The copy does not match what was sent.' });
  await assert.rejects(awaitSaved(dir, task()), { code: 'damaged', message: /does not match/ });
  fs.rmSync(folder, { recursive: true });
  writeRecord(savedTaskFile(root, task().id), { v: 1, id: task().id, instance: 'f'.repeat(64), state: 'saved', saved: { sha256: 'x', bytes: 1, at: 1 } });
  await assert.rejects(awaitSaved(dir, task()), { code: 'conflict' }, 'another recording with this ID is not ours');
  writeRecord(savedTaskFile(root, task().id), { v: 1, id: task().id, instance: task().instance, state: 'saved', saved: { sha256: 'x', bytes: 1, at: 1 } });
  assert.equal((await awaitSaved(dir, task())).state, 'saved');
  await assert.rejects(awaitSaved(dir, task({ id: 's1766457114000099' }), { timeoutMs: 1 }), { code: 'timeout' });
});

test('status shows why a handover failed and never a key', () => {
  const status = publicStatus({ ...task(), lastActivity: 5, state: 'failed', failure: { reason: 'damaged', note: 'No.' }, handover: { stage: 'packed' }, address: 'ws://x' });
  assert.deepEqual(status.failure, { reason: 'damaged', note: 'No.' });
  assert.ok(!JSON.stringify(status).includes('c'.repeat(64)) && !('address' in status) && !('owner' in status));
});

// ---------- the typed-word tags a file may carry ----------
const key = 'S0VZS0VZS0VZS0VZS0VZS0VZS0VZS0VZS0VZS0VZS0U';
const tagged = (...values) => [...new Set(values.flatMap(v => D.typedHashes(key, v)))];
const markers = new Set(D.typedHashes(key, 'filler words').filter(t => D.typedHashes(key, 'other thing').includes(t)));
const keptFor = (tags, ...texts) => { const use = tagUse(D, key, tags); for (const t of texts) use.add(t); return use.tags(); };
const LONG = 'Dear Margarethe, the quarterly figures for the Lisbon office arrived late because the courier lost the first envelope near Porto, so please forgive the delay and read the attached summary before Thursday.';

test('only tags that match text in the file are kept', () => {
  const tags = tagged('Zanzibar Quokka', 'Marmalade Zeppelin', '+1 (555) 010-7788', 'tulip', LONG);
  const kept = keptFor(tags, 'You searched Zanzibar Quokka today', 'call 555 010 7788 now', 'nothing else here');
  for (const tag of tagged('Zanzibar Quokka')) assert.ok(kept.includes(tag), 'a word in the file keeps its tags');
  for (const tag of tagged('Marmalade Zeppelin').filter(t => !markers.has(t))) assert.ok(!kept.includes(tag), 'a word that is only in what was left out has no tag in the file');
  for (const tag of tagged('tulip').filter(t => !markers.has(t))) assert.ok(!kept.includes(tag));
  const long = tagged(LONG).filter(t => !markers.has(t) && !tagged('Zanzibar Quokka', '+1 (555) 010-7788').includes(t));
  assert.ok(!kept.some(t => long.includes(t)), 'nothing of the long note, not even the mark that one was typed');
  assert.ok(kept.length < tags.length);
  assert.deepEqual(keptFor(tags, 'no typed word at all').length, 0, 'with no match, not even the markers');
  assert.deepEqual(keptFor([], 'Zanzibar'), []);
  assert.deepEqual(tagUse(D, null, tags).tags(), []);
  tagUse(D, null, tags).addAll({ a: ['x'] });
});

test('every kind of tag a typed value gets is found again where that value is in the file', () => {
  const values = ['Zanzibar', 'Zanzibar Quokka', 'Round Two Tester', 'the', 'sunny afternoon', '5550107788', '555 010 7788', '+44 20 7946 0958', 'anna.k@example.test',
    'Ünïcödé Straße', 'a b c', 'O\u2019Brien-Smythe', LONG, LONG + ' ' + LONG.split(' ').reverse().join(' ')];
  for (const value of values) {
    const all = D.typedHashes(key, value);
    const kept = new Set(keptFor(tagged(...values), value));
    for (const tag of all) assert.ok(kept.has(tag), 'missing a tag of ' + JSON.stringify(value.slice(0, 30)));
  }
  // inside a longer text, in an object, and after a line break
  const use = tagUse(D, key, tagged(...values));
  use.addAll({ steps: [{ label: 'Typed “Round Two Tester” in Search' }], events: [{ data: { text: 'Hello\nZanzibar Quokka!' } }] });
  const got = new Set(use.tags());
  for (const tag of tagged('Round Two Tester', 'Zanzibar Quokka')) assert.ok(got.has(tag));
});

test('the kept tags blur exactly what all the tags blurred, in the text they were kept for', () => {
  const tags = tagged('Zanzibar Quokka', 'Marmalade Zeppelin', 'Round Two Tester', '5550107788', 'the', 'invoice', LONG);
  const texts = ['Zanzibar Quokka booked the ferry', 'Round, Two. Tester and the invoice', 'call 555 010 7788 or 5550107788', 'The Quokka is not Zanzibar', LONG,
    'Preface. ' + LONG.split(' ').slice(3, 20).join(' ') + ' and more', 'plain text with nothing typed', 'Zeppelin over Zanzibar'];
  const kept = keptFor(tags, ...texts.filter(t => !t.includes('Zeppelin')));
  for (const strict of [false, true]) {
    for (const text of texts.filter(t => !t.includes('Zeppelin'))) {
      const full = D.findAll(text, { typed: { key, h: tags }, typedStrict: strict, names: false });
      const less = D.findAll(text, { typed: { key, h: kept }, typedStrict: strict, names: false });
      assert.deepEqual(less, full, text.slice(0, 40));
      assert.equal(D.redactLongTyped(text, { key, h: kept }), D.redactLongTyped(text, { key, h: tags }));
    }
  }
  const leftOut = D.findAll('Zeppelin over Marmalade Zeppelin', { typed: { key, h: kept }, typedStrict: true, names: false }).filter(m => m.kind === 'typed');
  assert.deepEqual(leftOut, [], 'the file\'s tags cannot confirm a word that was left out');
  assert.ok(D.findAll('Marmalade Zeppelin', { typed: { key, h: tags }, typedStrict: true, names: false }).some(m => m.kind === 'typed'));
});

test('a reader of sealed files passes over the records only a take-away file has', async () => {
  const parts = [MAGIC, ...[
    encodeRecord({ t: 'offview', v: { format: 1 } }), encodeRecord({ t: 'session', v: { id: 's1', startedAt: 1, endedAt: 2 } }),
    encodeRecord({ t: 'typed', v: { v: 1, h: ['AAAAAAAAAAA'], key } }), encodeRecord({ t: 'about', v: { omitted: [] } }), encodeRecord({ t: 'end', n: 4, rev: '' }),
  ].flat()];
  const bytes = Buffer.concat(parts);
  const fold = createFold();
  const summary = await scan(memoryReader(bytes), bytes.length, fold.add);
  assert.ok(summary.ended && !summary.damaged);
  assert.equal(fold.state.session.id, 's1');
  assert.ok(!('typed' in fold.state.session));
});

// ---------- what the library remembers, and what a file may bring ----------
function library({ notes = {}, rows = {}, owed = [] } = {}) {
  const store = { [ACCEPTED_KEY]: structuredClone(notes) };
  const storage = { get: async key => ({ [key]: structuredClone(store[key]) }), set: async obj => { Object.assign(store, structuredClone(obj)); } };
  const handover = createHandover({ storage, getSession: async id => rows[id] || null, purgeOwed: async id => owed.includes(id) });
  return { handover, notes: () => store[ACCEPTED_KEY] };
}
const ID = 's1766457114000042', MINE = 'a'.repeat(64), OTHER = 'f'.repeat(64);

test('the library takes each recording in once and never writes over another', async () => {
  assert.equal(await library().handover.state(ID, MINE), 'new');
  assert.equal(await library({ notes: { [ID]: { instance: MINE, state: 'importing' } } }).handover.state(ID, MINE), 'new', 'an attempt that never wrote its rows took nothing in');
  assert.equal(await library({ notes: { [ID]: { instance: MINE, state: 'importing' } }, rows: { [ID]: { id: ID } } }).handover.state(ID, MINE), 'saved', 'its rows are there: only the note was not finished');
  assert.equal(await library({ notes: { [ID]: { instance: MINE, state: 'saved' } }, rows: { [ID]: { id: ID } } }).handover.state(ID, MINE), 'saved');
  assert.equal(await library({ notes: { [ID]: { instance: MINE, state: 'saved' } } }).handover.state(ID, MINE), 'saved', 'saved once is never taken in again, whatever happened to it since');
  assert.equal(await library({ notes: { [ID]: { instance: MINE, state: 'deleted' } } }).handover.state(ID, MINE), 'deleted');
  assert.equal(await library({ rows: { [ID]: { id: ID, handover: { instance: MINE } } } }).handover.state(ID, MINE), 'saved', 'the notes were lost, the row still says whose it is');
  for (const held of [{ notes: { [ID]: { instance: OTHER, state: 'saved' } } }, { notes: { [ID]: { instance: OTHER, state: 'deleted' } } },
    { rows: { [ID]: { id: ID } } }, { rows: { [ID]: { id: ID, handover: { instance: OTHER } } } }, { owed: [ID] }]) {
    await assert.rejects(library(held).handover.state(ID, MINE), { code: 'conflict' });
  }
});

test('deleting a recording the library took in leaves the note that it was taken in', async () => {
  const taken = library({ notes: { [ID]: { instance: MINE, state: 'saved', at: 5 } } });
  await taken.handover.deleted(ID);
  assert.equal(taken.notes()[ID].state, 'deleted');
  assert.equal(taken.notes()[ID].instance, MINE);
  assert.equal(await taken.handover.state(ID, MINE), 'deleted', 'a repeated handover does not bring it back');
  // a person's own browser has no such notes and gets none
  const personal = library();
  await personal.handover.deleted('s1766457114000');
  assert.deepEqual(personal.notes(), {});
});

test('the session row in a file holds no proof of a key and nothing only this library knows', () => {
  const row = fileSession({
    id: ID, name: 'Task', startedAt: 1, endedAt: 2, typed: { v: 1, h: ['AAAAAAAAAAA'] }, handover: { at: 1, instance: MINE }, openedAt: 9, restoredAt: 9, safe: {},
    startedBy: { agent: 'offview', via: 'native', keyed: true, keyTag: 'proof', handle: 'task-abc', callerKey: 'secret-key' }, chatSource: { v: 1, source: 'page', tabId: 3, site: 'chat.example.test' }, chatHidden: true,
  });
  assert.deepEqual(row.startedBy, { agent: 'offview', via: 'native', keyed: true });
  for (const gone of ['typed', 'handover', 'openedAt', 'restoredAt', 'safe']) assert.ok(!(gone in row), gone);
  assert.deepEqual(row.chatSource, { v: 1, source: 'page', tabId: 3, site: 'chat.example.test' }, 'a seam\'s own fields stay');
  assert.equal(row.chatHidden, true);
  assert.ok(!JSON.stringify(row).includes('secret-key'));
});

test('an imported file is untrusted: its rows take the new ID, grant nothing, and malformed ones are left out', () => {
  const NEW = 's1766457114000042-k3';
  assert.deepEqual(importedRecord({ t: 'tab', v: { sessionId: 'other', tabId: 4, url: 'https://a.test/', callerKey: 'k', token: 't' } }, NEW), { t: 'tab', v: { sessionId: NEW, tabId: 4, url: 'https://a.test/' } });
  assert.deepEqual(importedRecord({ t: 'step', k: 12, v: { id: 99, sessionId: 'other', ts: 5, kind: 'click', sessionKey: 'k' } }, NEW), { t: 'step', k: 12, v: { sessionId: NEW, ts: 5, kind: 'click' } });
  assert.deepEqual(importedRecord({ t: 'chunk', v: { sessionId: 'x', pageId: 'p1', seq: 0, tabId: 4, t0: 1, t1: 2 } }, NEW).v.sessionId, NEW);
  assert.deepEqual(importedRecord({ t: 'lane', v: { sessionId: 'x', laneId: -1, tabId: 4, kind: 'tab' } }, NEW).v, { sessionId: NEW, laneId: -1, tabId: 4, kind: 'tab' });
  assert.deepEqual(importedRecord({ t: 'gop', v: { sessionId: 'x', laneId: -1, t0: 5 } }, NEW).v.sessionId, NEW);
  for (const bad of [{ t: 'tab', v: { tabId: 'four' } }, { t: 'step', k: 'x', v: { ts: 5 } }, { t: 'step', k: 1, v: { ts: '5' } }, { t: 'chunk', v: { pageId: 5, seq: 0, t0: 1, t1: 2 } },
    { t: 'chunk', v: { pageId: 'p', seq: 0.5, t0: 1, t1: 2 } }, { t: 'blob', v: { hash: 7 } }, { t: 'lane', v: { laneId: 'a' } }, { t: 'gop', v: { laneId: -1, t0: NaN } },
    { t: 'session', v: { id: 'x' } }, { t: 'typed', v: { h: [] } }, { t: 'offview', v: {} }, { t: 'end', n: 3 }, { t: 'tab', v: [1] }, { t: 'tab', v: null }, { t: 'void', k: ['p', 1] }, { t: 'dropChat', k: [1] }]) {
    assert.equal(importedRecord(bad, NEW), null, JSON.stringify(bad));
  }
  assert.deepEqual(cleanTyped({ v: 1, h: ['AAAAAAAAAAA', 5, 'x', 'with space!!', 'BBBBBBBBBBB'], overflow: true, key: 'k' }), { v: 1, h: ['AAAAAAAAAAA', 'BBBBBBBBBBB'], overflow: true });
  assert.deepEqual(cleanTyped(null), { v: 2, h: [] });
});

test('an unnamed profile is deleted once its recording is in the library; a named one and an unfinished one are kept', t => {
  const root = path.join(temp(t), 'browsers');
  const make = (name, active) => {
    const folder = path.join(root, name);
    fs.mkdirSync(path.join(folder, 'data', 'Default'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'data', 'Default', 'Cookies'), 'sign-ins');
    fs.writeFileSync(path.join(folder, 'keeper.log'), '{}\n');
    if (active) writeRecord(path.join(folder, 'active.json'), { id: ID, state: 'failed' });
    return folder;
  };
  const done = make('1'.repeat(64) + '.temp'), failed = make('2'.repeat(64) + '.temp', true), named = make('3'.repeat(64) + '.named');
  for (const folder of [done, failed, named]) clearProfile(folder);
  assert.ok(!fs.existsSync(path.join(done, 'data')), 'the browser profile of a finished unnamed task is gone');
  if (process.platform === 'linux') {
    // Chrome keeps the page cache of a profile under the settings folder in the same place under the cache folder
    const home = temp(t), config = path.join(home, '.config'), cache = path.join(home, '.cache');
    const under = path.join(config, 'offview', 'agent', 'browsers', '5'.repeat(64) + '.temp');
    const twin = path.join(cache, 'offview', 'agent', 'browsers', '5'.repeat(64) + '.temp', 'data'), kept = path.join(cache, 'offview', 'other');
    for (const folder of [path.join(under, 'data'), path.join(twin, 'Offview', 'Cache'), kept]) fs.mkdirSync(folder, { recursive: true });
    clearProfile(under, { XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cache });
    assert.ok(!fs.existsSync(twin) && !fs.existsSync(path.join(under, 'data')), 'and its page cache');
    assert.ok(fs.existsSync(kept));
  }
  assert.ok(fs.existsSync(path.join(done, 'keeper.log')), 'its log stays for a day');
  assert.ok(fs.existsSync(path.join(failed, 'data', 'Default', 'Cookies')), 'the original of a failed handover is kept');
  assert.ok(fs.existsSync(path.join(named, 'data', 'Default', 'Cookies')), 'a named profile keeps its sign-ins');
  // a day later the small folder goes too; nothing else does
  const old = new Date(Date.now() - 25 * 3600000);
  for (const folder of [done, failed, named]) fs.utimesSync(folder, old, old);
  const fresh = make('4'.repeat(64) + '.temp');
  fs.rmSync(path.join(fresh, 'data'), { recursive: true });
  // the folder start makes today for an unnamed profile, a day after its task ended
  const made = profileFolder(root);
  assert.match(path.basename(made), /^[a-f0-9]{32}\.temp$/);
  fs.utimesSync(made, old, old);
  sweep(root);
  assert.ok(!fs.existsSync(done) && !fs.existsSync(made));
  assert.ok(fs.existsSync(failed) && fs.existsSync(named) && fs.existsSync(fresh));
});

test('the fingerprint of the installed files changes with any file, whatever the version number says', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'core'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{"version":"1.1.0"}');
  fs.writeFileSync(path.join(dir, 'sw.js'), 'import "./core/a.js";');
  fs.writeFileSync(path.join(dir, 'core', 'a.js'), 'export const a = 1;');
  const first = installedStamp(dir);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(installedStamp(dir), first, 'the same files give the same fingerprint');
  const seen = new Set([first]);
  const changed = why => { const now = installedStamp(dir); assert.ok(!seen.has(now), why); seen.add(now); };
  fs.writeFileSync(path.join(dir, 'core', 'a.js'), 'export const a = 2;');
  changed('one changed character in a file the worker imports');
  fs.renameSync(path.join(dir, 'core', 'a.js'), path.join(dir, 'core', 'b.js'));
  changed('a renamed file');
  fs.writeFileSync(path.join(dir, 'core', 'empty.js'), '');
  changed('a new empty file');
  fs.rmSync(path.join(dir, 'core', 'empty.js'));
  fs.renameSync(path.join(dir, 'core', 'b.js'), path.join(dir, 'core', 'a.js'));
  fs.writeFileSync(path.join(dir, 'core', 'a.js'), 'export const a = 1;');
  fs.utimesSync(path.join(dir, 'sw.js'), new Date(0), new Date(0));
  assert.equal(installedStamp(dir), first, 'back to the first files, whatever their dates: the first fingerprint');
  const started = performance.now();
  assert.match(installedStamp(), /^[a-f0-9]{64}$/);
  assert.ok(performance.now() - started < 1000, 'cheap enough to check at every start');
});

test('a request the installed controller does not know is refused at once, with what to do', async t => {
  const dir = temp(t);
  const calls = privateDir(path.join(libraryRoot(dir), 'calls'));
  const file = path.join(calls, 'a'.repeat(32) + '.json');
  writeRecord(file, { v: 1, op: 'something-newer', args: {} });
  writeRecord(path.join(calls, 'b'.repeat(32) + '.json'), { v: 1, op: 'state', args: {} });
  const started = Date.now();
  await serveLibrary({ dir, idleMs: 600 });
  assert.ok(Date.now() - started < 5000, 'it leaves when it has nothing else to do');
  assert.ok(!fs.existsSync(file));
  const refused = readRecord(file.replace(/\.json$/, '.reply'));
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'unavailable');
  assert.match(refused.error.hint, /Update Offview/);
  assert.equal(readRecord(path.join(calls, 'b'.repeat(32) + '.reply')).result.open, false, 'a request it knows was answered');
  assert.ok(!fs.existsSync(path.join(libraryRoot(dir), 'controller.json')));
  lockLibrary(libraryRoot(dir))();
});

test('an answer whose caller was killed does not stay on disk; one that may still be read does', async t => {
  const dir = temp(t), calls = privateDir(path.join(libraryRoot(dir), 'calls'));
  const stale = 'f'.repeat(32) + '.reply', fresh = 'e'.repeat(32) + '.reply';
  for (const name of [stale, fresh]) writeRecord(path.join(calls, name), { ok: true, result: { text: 'words of a recording' } });
  const old = new Date(Date.now() - 3600000);
  fs.utimesSync(path.join(calls, stale), old, old);
  // things that are no answer, or cannot be removed as one, are left alone and do not stop the library
  const others = ['notes.reply', 'd'.repeat(32) + '.reply'];
  for (const name of others) { fs.mkdirSync(path.join(calls, name)); fs.utimesSync(path.join(calls, name), old, old); }
  const { promise, resolve, reject } = Promise.withResolvers();
  const served = serveLibrary({ dir }, resolve);
  served.catch(reject);
  await promise;
  try { assert.deepEqual(fs.readdirSync(calls).filter(name => name.endsWith('.reply')).sort(), [fresh, ...others].sort()); }
  finally { await endLibrary(dir); await served; }
});

test('pieces of a package are asked for two at a time and written in order', async t => {
  const dir = temp(t), root = libraryRoot(dir);
  const bytes = Buffer.alloc(10 * 1024 * 1024 + 123);
  for (let i = 0; i < bytes.length; i += 4096) bytes.writeUInt32LE(i, i);
  let flying = 0, most = 0;
  const asked = [];
  // the later of two pieces arrives first
  const read = async (name, offset, length) => {
    asked.push(offset);
    most = Math.max(most, ++flying);
    await new Promise(resolve => setTimeout(resolve, asked.length % 2 ? 30 : 1));
    flying--;
    return bytes.subarray(offset, offset + length).toString('base64');
  };
  const manifest = await writePackage(root, task(), packed(bytes), read);
  assert.equal(most, 2);
  assert.deepEqual(asked, [0, 1, 2, 3].map(n => n * 3 * 1024 * 1024));
  assert.equal(manifest.recording.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(fs.readFileSync(readPackage(root, task().id).file).equals(bytes));
  // a piece that fails ends the copy, and nothing is left that looks like a package
  await assert.rejects(writePackage(root, task(), packed(bytes), async (name, offset) => { if (offset) throw new Error('gone'); return read(name, offset, 3 * 1024 * 1024); }), /gone/);
  assert.equal(readPackage(root, task().id), null);
});

test('a package goes in as a file the browser reads itself, or through the pipe when it is small or that way is closed', async t => {
  const dir = temp(t);
  const file = path.join(dir, 'recording.abx'), token = 'ab'.repeat(12);
  fs.writeFileSync(file, Buffer.alloc(5000, 7));
  const browser = (open) => {
    const sent = [], asked = [];
    return {
      sent, asked, show: false,
      pipe: { send: async (method, params, session, { timeout } = {}) => {
        sent.push([method, params, timeout]);
        if (!open) throw new Error('Not allowed');
        // a page that is held back: nothing asked of it is answered, and the pipe gives up at the limit it was given
        if (open === 'held' && session) return new Promise((resolve, reject) => setTimeout(reject, timeout, new Error('Browser command timed out.')));
        if (method === 'Target.createTarget') return { targetId: 't' };
        if (method === 'Target.attachToTarget') return { sessionId: 's' };
        if (method === 'Runtime.evaluate') return { result: params.returnByValue ? { value: true } : { objectId: 'input' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value: { pieces: 1, bytes: 5000 } } };
        return {};
      } },
      control: { evaluate: async (expression) => { asked.push(expression.replace(/"[A-Za-z0-9+/=]{100,}"/, '"…"')); return { value: true }; } },
    };
  };
  const small = browser(true);
  assert.equal(await sendFile(small, file, token), 'pipe');
  assert.equal(small.sent.length, 0, 'no page is opened for a small package');
  assert.match(small.asked[0], /ABX\.handover\.write\("abababababababababababab", 0, "…"\)/);
  const big = browser(true);
  assert.equal(await sendFile(big, file, token, { above: 1000 }), 'file');
  assert.deepEqual(big.sent.map(([method]) => method), ['Target.createTarget', 'Target.attachToTarget', 'Runtime.evaluate', 'Runtime.evaluate', 'DOM.setFileInputFiles', 'Runtime.callFunctionOn', 'Target.closeTarget']);
  // every step has a short limit of its own; only the copy may take longer
  assert.deepEqual(big.sent.map(([, , limit]) => limit), [3000, 3000, 3000, 3000, 3000, 5030, 3000]);
  assert.deepEqual(big.sent[0][1], { url: big.sent[0][1].url, background: true, hidden: true });
  assert.match(big.sent[0][1].url, /^chrome-extension:\/\/[a-p]{32}\/manifest\.json$/, 'a page of the extension that runs nothing');
  assert.deepEqual(big.sent[4][1], { files: [file], objectId: 'input' });
  assert.equal(big.asked.length, 0, 'nothing of it travels through the pipe');
  // the browser refuses: what was begun is discarded, and the pieces go through the pipe
  const closed = browser(false);
  assert.equal(await sendFile(closed, file, token, { above: 1000 }), 'pipe');
  assert.match(closed.asked[0], /ABX\.handover\.discard\("abababababababababababab"\)/);
  assert.match(closed.asked[1], /ABX\.handover\.write\(/);
  // with a window open, a tab that could show in it is never tried
  assert.deepEqual(closed.sent.map(([, params]) => params.hidden), [true, undefined]);
  // The page is held back by the browser and answers nothing (seen in a browser without a window): after the short
  // limit the package goes through the pipe, where it used to wait a minute for each call.
  const held = browser('held');
  const began = Date.now();
  assert.equal(await sendFile(held, file, token, { above: 1000, stepMs: 60 }), 'pipe');
  assert.ok(Date.now() - began < 1000, 'gave up after ' + (Date.now() - began) + ' ms');
  assert.deepEqual(held.sent.map(([method]) => method).filter((m, i, all) => m !== all[i - 1]), ['Target.createTarget', 'Target.attachToTarget', 'Runtime.evaluate', 'Target.closeTarget']);
  assert.ok(held.sent.every(([, , limit]) => limit === 60), 'no call to it waits longer than its limit');
  assert.match(held.asked[0], /ABX\.handover\.discard\("abababababababababababab"\)/);
  assert.match(held.asked[1], /ABX\.handover\.write\(/);
  const window = { ...browser(false), show: true };
  await sendFile(window, file, token, { above: 1000 });
  assert.deepEqual(window.sent.map(([, params]) => params.hidden), [true]);
});

test('long work is started once, says how far it is, keeps its result, and fails once', async () => {
  let clock = 1000;
  const { job, forget, jobs } = createJobs(() => clock);
  let step, finish, starts = 0;
  const work = (s) => { starts++; step = s; return new Promise((resolve, reject) => { finish = { resolve, reject }; }); };
  assert.deepEqual(job('pack:s1', work), { done: false, steps: 0, bytes: 0, quietMs: 0, ms: 0 });
  await Promise.resolve();
  step(); step(700);
  clock = 4000;
  assert.deepEqual(job('pack:s1', work), { done: false, steps: 2, bytes: 700, quietMs: 3000, ms: 3000 }, 'three seconds without a step');
  step();
  assert.equal(job('pack:s1', work).quietMs, 0);
  finish.resolve({ name: 'p-1.abx', bytes: 700 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(job('pack:s1', work), { done: true, value: { name: 'p-1.abx', bytes: 700 } });
  assert.deepEqual(job('pack:s1', work), { done: true, value: { name: 'p-1.abx', bytes: 700 } }, 'asked again after a lost answer: the same result');
  assert.equal(starts, 1, 'the work was done once');
  forget('pack:s1');
  assert.equal(jobs.size, 0);
  // work that fails says so once, with its own code, and may then start anew
  job('file:s1', work);
  await Promise.resolve();
  finish.reject(Object.assign(new Error('No finished recording with that ID.'), { code: 'not_found' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => job('file:s1', work), { code: 'not_found', message: 'No finished recording with that ID.' });
  assert.equal(job('file:s1', work).done, false);
  await Promise.resolve();
  assert.equal(starts, 3);
  // work under way is not forgotten
  forget('file:');
  assert.equal(jobs.size, 1);
});

test('work in the browser has failed only when it stands still, however long it takes', async () => {
  const answers = [];
  const control = { evaluate: async () => ({ value: answers.shift() }) };
  const going = (steps, quietMs = 0) => ({ done: false, steps, bytes: steps * 10, quietMs, ms: steps * 100 });
  // ten minutes of work in 600 askings: longer than any single call may take
  for (let i = 0; i < 600; i++) answers.push(going(i));
  answers.push({ done: true, value: { bytes: 5990 } });
  const told = [];
  assert.deepEqual(await askLong(control, 'ABX.handover.packing("s1")', { pollMs: 0, progress: p => told.push(p.steps) }), { bytes: 5990 });
  assert.equal(told.length, 600);
  // no step for five minutes: stalled
  answers.push(going(4, 1000), going(4, 299000), going(4, 300000));
  await assert.rejects(askLong(control, 'x', { pollMs: 0 }), { code: 'stalled', message: 'The browser made no progress for 300 seconds.' });
  // the worker restarted and began anew: allowed twice
  answers.length = 0;
  answers.push(going(50), going(3), going(60), going(2), going(70), { done: true, value: 'whole' });
  assert.equal(await askLong(control, 'x', { pollMs: 0 }), 'whole');
  answers.push(going(50), going(3), going(60), going(2), going(70), going(1));
  await assert.rejects(askLong(control, 'x', { pollMs: 0 }), { code: 'stalled' });
  // an error of the work itself comes through with its code
  const failing = { evaluate: async () => ({ error: { code: 'conflict', message: 'The library already holds another recording with this ID.' } }) };
  await assert.rejects(askLong(failing, 'x'), { code: 'conflict' });
});

test('status says how far the saving of an ended recording has come', () => {
  const base = { id: 's1766457114000042', startedAt: 1, lastActivity: 2, state: 'saving' };
  assert.equal(publicStatus(base).saving, undefined);
  assert.deepEqual(publicStatus({ ...base, handover: { stage: 'packing', steps: 12000, bytes: 30_400_000 } }).saving,
    { part: 'packing', steps: 12000, mb: 30.4, words: 'packing, 12000 parts, 30.4 MB' });
  assert.equal(savingNote({ stage: 'packed', doing: 'library', steps: 14, bytes: 42_000_000 }).words, 'the library is taking it in, 14 parts, 42 MB');
  assert.equal(savingNote({ stage: 'ended' }).words, 'ended, about to be packed');
  assert.equal(savingNote({ stage: 'confirmed' }), null);
  assert.equal(publicStatus({ ...base, state: 'failed', failure: { reason: 'error', note: 'x' }, handover: { stage: 'packing' } }).saving, undefined, 'a failed one says failed');
  assert.equal(publicStatus({ ...base, state: 'recording', handover: { stage: 'packing' } }).saving, undefined);
});

