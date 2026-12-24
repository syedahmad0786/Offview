import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { addTyped, fitRow, fittedAgents, HIDDEN_ROOM, hideRefusal, rowBytes, HOSTS_KEPT, INPUTS_FLOOR, ROW_ROOM, TYPED_MAX } from '../extension/core/session-row.js';
import { storedAgents } from '../extension/core/agent-parts.js';

// Chrome keeps a stored row above 64 KB as a file of its own, and the commit of such a row can hang for good while a
// recording is busy. serialize writes the format the browser stores. A row that was read and is written back takes
// more than a new one (its lists are stored with a number beside each entry), so both are measured.
const INLINE = 64 * 1024;
const stored = (row) => Math.max(serialize(row).length, serialize(deserialize(serialize(row))).length);
const newTags = (n) => Array.from({ length: n }, () => randomBytes(8).toString('base64url'));
const hosts = (n, name = 'Example shop') => Array.from({ length: n }, (_, i) => ({ host: `shop-${i}.example.com`, name: name + ' ' + i, iconId: i, interactions: 500 - i, tabs: 3 }));
const helpers = (n, letters, word = 'Look up the price of item 4711 and report it. ', turns = 4) => storedAgents([{ id: 1, kind: 'aside', title: 'Main task', startedAt: 1798064663669 },
  ...Array.from({ length: n }, (_, i) => ({ id: i + 2, parentId: 1, kind: 'aside', title: 'Helper ' + i, state: 'running', startedAt: 1798064663669 + i,
    turns: Array.from({ length: turns }, (_, k) => ({ from: 1798064663669 + k * 1000, to: 1798064663669 + k * 1000 + 500 })),
    inputs: [{ at: 1798064663669 + i, text: (i + ' ' + word.repeat(Math.ceil(letters / word.length))).slice(0, letters) }] }))],
  text => text.replace(/4711/g, '[number]'));
const session = (more = {}) => ({ id: 's1798064663669995', name: 'A long task', startedAt: 1798064663669, version: 2, typed: { v: 1, h: [] },
  scope: { mode: 'tabs', tabIds: Array.from({ length: 40 }, (_, i) => 100000 + i), descendants: Array.from({ length: 400 }, (_, i) => 200000 + i), removed: [], shared: [], baseline: [7, 8, 9], follow: [], followOpeners: true },
  hosts: hosts(12), aliases: {}, blurNodes: [], activity: Array(48).fill(3), health: { state: 'ok', problems: [], at: 1798064663669 }, ...more });
// the recorder's own way of writing: every change of the row goes through fitRow (db.js editSessionRecord)
const write = (row, patch) => fitRow({ ...row, ...patch });
const type = (row, count, by = 37) => {
  for (let i = 0; i < count; i += by) row = write(row, addTyped(row, newTags(by)));
  return row;
};

test('the size counted for a row is what the browser stores, never less', () => {
  for (const [what, row] of [
    ['tags', { typed: { v: 1, h: newTags(3000), overflow: true } }],
    ['sites with names outside Latin-1', { hosts: hosts(60, 'Магазин электроники') }],
    ['helpers', { agents: helpers(8, 3000) }],
    ['a long dash makes its whole text two bytes a character', { agents: helpers(8, 3000, 'Look up the price — of item 4711. ') }],
    ['everything', session({ typed: { v: 1, h: newTags(900) }, hosts: hosts(60), agents: helpers(4, 1000), aliases: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [300000 + i, 100000 + i])) })],
  ]) {
    const [counted, real] = [rowBytes(row), stored(row)];
    assert.ok(counted >= real && counted <= real * 1.15, `${what}: counted ${counted}, stored ${real}`);
  }
  // an icon is stored apart from the row and takes no room in it
  assert.ok(rowBytes({ hosts: [{ host: 'a.example', favicon: 'data:image/png;base64,' + 'A'.repeat(4000) }] }) < 100);
});

test('the counts that once filled a row are more than the browser stores inline', () => {
  assert.ok(stored(session({ typed: { v: 1, h: newTags(5000), overflow: true } })) > INLINE);
  // 4,000 tags fit when the row is new (13 bytes a tag) and no longer once it was read and written back (16)
  const four = session({ typed: { v: 1, h: newTags(4000), overflow: true } });
  assert.ok(serialize(four).length < INLINE && stored(four) > INLINE);
});

test('a row never passes what the browser stores inline, however much is typed', () => {
  const full = type(session(), 6000);
  assert.equal(full.typed.h.length, TYPED_MAX);
  assert.equal(full.typed.overflow, true);
  assert.ok(stored(full) < INLINE, 'stored ' + stored(full));
  // what is typed again adds nothing, and a row with room does not say overflow
  const some = type(session(), 74);
  assert.deepEqual(addTyped(some, some.typed.h.slice(0, 20)).typed, { v: 1, h: some.typed.h });
  assert.deepEqual(addTyped(session({ typed: undefined }), newTags(3)), {});
});

test('a row filled with everything at once over a long task stays inline at every write', () => {
  let row = session();
  let largest = 0;
  const check = () => { largest = Math.max(largest, stored(row)); assert.ok(stored(row) < INLINE, 'stored ' + stored(row)); };
  for (let hour = 0; hour < 12; hour++) {
    for (let step = 0; step < 20; step++) {
      row = type(row, 50);
      check();
      row = write(row, { hosts: hosts(30 + hour * 40 + step, 'Магазин электроники') });
      check();
      row = write(row, { agents: helpers(1 + hour, 2500 + step * 100) });
      check();
      row = write(row, { aliases: { ...row.aliases, [300000 + hour * 100 + step]: 100000 + step }, health: { state: 'degraded', problems: ['tab_closed_uncaptured'], at: 1798064663669 + step } });
      check();
    }
  }
  assert.ok(largest > 50000, 'the row was really full: ' + largest);
  assert.equal(row.hosts.length, HOSTS_KEPT);
  assert.deepEqual(row.hosts.map(h => h.host), hosts(HOSTS_KEPT).map(h => h.host), 'the most used sites are the ones kept');
  assert.equal(row.typed.overflow, true);
  assert.ok(row.agents.slice(1).every(a => a.inputsCut === true), 'every helper whose prompt was cut says so');
  assert.equal(row.agents.length, 13);
  assert.ok(row.agents.every(a => a.id && (a.id === 1 || a.turns.length === 4)), 'only the prompts were cut');
});

test('what may be a secret takes the place of ordinary words in a full list and is the last to go', () => {
  const words = (n) => newTags(n).map(x => '~' + x);
  let row = session({ typed: { v: 2, secrets: 0, h: [] } });
  const add = (tags) => { row = write(row, addTyped(row, tags)); assert.ok(stored(row) < INLINE, 'stored ' + stored(row)); };
  const early = newTags(5), late = newTags(200);
  add(words(40)); add(early); add(words(4000));
  assert.deepEqual([row.typed.h.length, row.typed.overflow, row.typed.secrets, row.typed.h.slice(0, 5)], [TYPED_MAX, true, 5, early]);
  for (const x of late) add([x]);
  add(words(50));
  const all = [...early, ...late];
  assert.deepEqual([row.typed.h.length, row.typed.secrets, row.typed.h.slice(0, 205)], [TYPED_MAX, 205, all]);
  // a row that must shrink gives up ordinary words and then all it can of the prompts before it gives up one of these
  row = write(row, { agents: helpers(12, 6000), aliases: Object.fromEntries(Array.from({ length: 3400 }, (_, i) => [300000 + i, 100000 + i])) });
  assert.ok(stored(row) < INLINE, 'stored ' + stored(row));
  assert.deepEqual(row.typed.h.slice(0, 205), all);
  assert.ok(row.typed.h.length < TYPED_MAX);
  // a word that turns out to be one moves to the front; a recording from before the count keeps its order
  assert.deepEqual(addTyped({ typed: { v: 2, secrets: 1, h: ['a', 'b', 'c'] } }, ['c', '~a', '~d']).typed, { v: 2, secrets: 2, h: ['a', 'c', 'b', 'd'] });
  assert.deepEqual(addTyped({ typed: { v: 2, h: ['a'] } }, ['~b', 'c']).typed, { v: 2, h: ['a', 'b', 'c'] });
});

test('helpers with long prompts leave room for typed words, and their prompts are cut to one length and marked', () => {
  // 12 helpers with 2,500 letters each are 123 KB stored: more than a row may take, with nothing else in it
  const many = helpers(12, 2500);
  assert.ok(stored({ agents: many }) > INLINE);
  let row = write(session(), { agents: many });
  assert.ok(stored(row) < INLINE);
  const lengths = new Set(row.agents.slice(1).flatMap(a => a.inputs.map(m => m.text.length)));
  assert.equal(lengths.size, 1, 'one length for all');
  assert.ok([...lengths][0] > 1200, 'as long as the row allows: ' + [...lengths][0]);
  assert.ok(row.agents.slice(1).every(a => a.inputsCut === true && a.inputs[0].text === many.find(b => b.id === a.id).inputs[0].text.slice(0, a.inputs[0].text.length)));
  assert.equal(row.agents[0].inputsCut, undefined, 'a part without a prompt is not marked');
  // typing then takes the prompts down to their floor before the first tag is refused
  row = type(row, 6000);
  assert.ok(row.typed.h.length > 2000, 'tags kept: ' + row.typed.h.length);
  assert.ok(stored(row) < INLINE);
  const kept = row.agents.flatMap(a => a.inputs || []).reduce((n, m) => n + m.text.length + (m.maskedText?.length || 0), 0);
  assert.ok(kept > INPUTS_FLOOR * 0.8 && kept <= INPUTS_FLOOR, 'prompts kept: ' + kept);
  // short prompts are left whole
  const few = write(type(session(), 500), { agents: helpers(3, 800) });
  assert.deepEqual(few.agents, helpers(3, 800));
  assert.equal(few.typed.overflow, undefined);
});

test('long prompts are cut without costing a single typed tag while they have more to give', () => {
  // four helpers with one prompt of 16,000 letters each, and 40 typed words: the prompts alone must make the room
  for (const [n, letters] of [[4, 16000], [6, 20000]]) {
    const h = newTags(40);
    const row = write(session({ typed: { v: 1, h } }), { agents: helpers(n, letters) });
    assert.ok(stored(row) < INLINE, 'stored ' + stored(row));
    assert.deepEqual(row.typed, { v: 1, h }, n + ' helpers: every tag is kept and the recording does not say overflow');
    assert.ok(row.agents.slice(1).every(a => a.inputsCut === true));
    const kept = row.agents.flatMap(a => a.inputs || []).reduce((sum, m) => sum + m.text.length + (m.maskedText?.length || 0), 0);
    assert.ok(kept > 3 * INPUTS_FLOOR, 'the prompts keep what the row has room for: ' + kept);
    // and the same when the row grows by another write, with the prompts still whole in it
    const grown = write({ ...session({ typed: { v: 1, h } }), agents: helpers(n, letters) }, { hosts: hosts(55) });
    assert.deepEqual(grown.typed, { v: 1, h });
  }
});

test('fifty helpers with every turn and the longest prompts still give a row that is stored inline', () => {
  const most = helpers(49, 20000, 'Look up the price — of item 4711. ', 40);
  assert.equal(most.length, 50);
  assert.ok(stored({ agents: most }) > 20 * INLINE);
  const row = type(write(session({ hosts: hosts(300, 'Магазин электроники') }), { agents: most }), 3000);
  assert.ok(stored(row) < INLINE, 'stored ' + stored(row));
  assert.ok(row.agents.length === 50 && row.agents.slice(1).every(a => a.inputsCut === true && a.turns.length === 8 && a.title));
  assert.equal(row.typed.overflow, true);
});

test('a row that was already too large is made small by its next write, newest tags first', () => {
  const h = newTags(5000);
  const old = session({ typed: { v: 1, h }, hosts: hosts(150) });
  assert.ok(stored(old) > INLINE);
  const next = write(old, { health: { state: 'ok', problems: [], at: 1 } });
  assert.ok(stored(next) < INLINE);
  assert.equal(next.typed.overflow, true);
  assert.deepEqual(next.typed.h, h.slice(0, next.typed.h.length));
  assert.ok(next.typed.h.length > 2500, 'tags kept: ' + next.typed.h.length);
  assert.equal(next.hosts.length, HOSTS_KEPT);
  assert.ok(ROW_ROOM < INLINE);
});

test('what Studio saved of its findings gives way first, and a final recording keeps its tags and prompts whole', () => {
  const found = Array.from({ length: 1000 }, (_, i) => ['names:' + i + ':' + 'k'.repeat(40), 'Anna Karenina ' + i]);
  assert.ok(stored({ pageDetections: found }) > INLINE, 'the list alone is more than a row may take');
  const h = newTags(1500);
  const final = session({ summarizedAt: 1798064700000, endedAt: 1798064690000, typed: { v: 1, h }, agents: helpers(4, 1500), hosts: hosts(70) });
  const saved = fitRow({ ...final, pageDetections: found }, { final: true });
  assert.ok(stored(saved) < INLINE, 'stored ' + stored(saved));
  assert.deepEqual([saved.typed, saved.agents, saved.hosts], [final.typed, final.agents, final.hosts]);
  assert.ok(saved.pageDetections.length > 100 && saved.pageDetections.length < 1000, 'kept ' + saved.pageDetections.length);
  assert.deepEqual(saved.pageDetections, found.slice(0, saved.pageDetections.length), 'the first found are the ones kept');
  // a list that fits is left alone
  assert.deepEqual(fitRow({ ...final, pageDetections: found.slice(0, 50) }, { final: true }).pageDetections, found.slice(0, 50));
  // nothing else of a final recording is touched, even where its row stays too large: 5,000 tags of an older version
  const older = session({ summarizedAt: 1, typed: { v: 1, h: newTags(5000), overflow: true } });
  assert.equal(fitRow(older, { final: true }), older);
  // while a recording runs the list gives way before sites' prompts and tags do
  const live = fitRow({ ...session({ typed: { v: 1, h }, agents: helpers(4, 1500) }), pageDetections: found });
  assert.deepEqual([live.typed, live.agents], [{ v: 1, h }, helpers(4, 1500)]);
  assert.ok(stored(live) < INLINE);
});

test('after Stop the row stays small: what the recorder writes then is cut as it was while recording', () => {
  // The first summary at Stop makes the recording final for the row's rule, and the recorder writes on: a read of
  // the task half a minute later brings the helpers' prompts again, whole.
  const whole = helpers(6, 3000);
  let row = type(write(session(), { agents: whole }), 2000);
  assert.ok(row.agents.some(a => a.inputsCut), 'the prompts were cut while recording');
  const dbWrite = (cur, patch) => fitRow({ ...cur, ...patch }, { final: !!cur.summarizedAt });
  row = dbWrite(row, { summarizedAt: 1798064700000, endedAt: 1798064690000 });
  // written back whole, as it was before this repair: above what the browser stores inline
  assert.ok(stored(dbWrite(row, { agents: whole })) > INLINE);
  // written as the row can hold them: it fits, and the next read of the same task finds nothing to write
  const again = fittedAgents(row, whole);
  assert.ok(again.slice(1).every(a => a.inputsCut === true && whole.find(b => b.id === a.id).inputs[0].text.startsWith(a.inputs[0].text)));
  row = dbWrite(row, { agents: again });
  assert.ok(stored(row) < INLINE, 'stored ' + stored(row));
  assert.deepEqual(fittedAgents(row, whole), row.agents);
  // a helper that came late is taken in, and the row still fits
  const more = fittedAgents(row, helpers(7, 3000));
  assert.equal(more.length, 8);
  assert.ok(stored(dbWrite(row, { agents: more })) < INLINE, 'stored ' + stored(dbWrite(row, { agents: more })));
  // prompts that fit are left whole, final or not
  const small = dbWrite(type(write(session(), { agents: helpers(2, 500) }), 300), { summarizedAt: 1 });
  assert.deepEqual(fittedAgents(small, helpers(2, 500)), helpers(2, 500));
  const sw = fs.readFileSync(new URL('../extension/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /let agents = fittedAgents\(session, all\);/);
  assert.match(sw, /updateSession\(session\.id, \(cur\) => \(\{ agents: fittedAgents\(cur, all\) \}\)\)/);
  // tags that a late batch hands in after Stop take only the room that is there: the prompts no longer give way
  let late = dbWrite(type(write(session(), { agents: whole }), 1200), { summarizedAt: 1798064700000 });
  const before = stored(late);
  for (let i = 0; i < 30; i++) late = dbWrite(late, addTyped(late, newTags(50)));
  assert.ok(stored(late) < INLINE, 'stored ' + stored(late) + ' after 1,500 late tags, ' + before + ' at Stop');
  assert.equal(late.typed.overflow, true);
  // while recording with a full row, a read of the same task finds nothing to write either
  const full = type(write(session(), { agents: whole }), 2000);
  assert.deepEqual(write(full, { agents: fittedAgents(full, whole) }).agents, fittedAgents(full, whole));
  assert.match(sw, /hosts: sum\.hosts\.slice\(0, HOSTS_KEPT\)\.map\(/);
});

test('the recorder writes session rows only through the bounded path', () => {
  const read = (file) => fs.readFileSync(new URL('../extension/' + file, import.meta.url), 'utf8');
  assert.match(read('sw.js'), /updateSession\(sessionId, \(cur\) => addTyped\(cur, tags, overflow\)/);
  assert.doesNotMatch(read('sw.js'), /const TYPED_MAX\b/);
  assert.match(read('db.js'), /if \(store === 'sessions'\) result = fitRow\(result, \{ final: !!cur\?\.summarizedAt \}\);/);
});

test('a place hidden by hand fits whole or is refused, and the row stays inline', () => {
  const place = (i, texts, length, letter = 'ж') => ({ tabId: 7, nodeId: 100 + i, text: letter.repeat(80), words: Array.from({ length: texts }, (_, k) => (i + ' ' + k + ' ' + letter.repeat(length)).slice(0, length)) });
  const done = (more) => session({ endedAt: 1798064690000, summarizedAt: 1798064700000, ...more });
  const hide = (row, node) => {
    const after = { ...row, blurNodes: [...row.blurNodes, node] }, refused = hideRefusal(row, after);
    return { refused, row: refused ? row : fitRow(after, { final: !!row.summarizedAt }) };
  };
  // twenty places of 80 texts of 200 Cyrillic letters: none is stored, none in part
  for (const start of [done({}), done({ summarizedAt: undefined }), done({ typed: { v: 2, secrets: 0, h: newTags(900) }, agents: helpers(4, 1000), hosts: hosts(60) })]) {
    let row = start;
    for (let i = 0; i < 20; i++) { const got = hide(row, place(i, 80, 200)); assert.equal(got.refused, 'size'); row = got.row; }
    assert.deepEqual(row, start);
  }
  // twenty that a list can hold until it is full: each one stays word for word, and nothing else gives way
  const full = done({ typed: { v: 2, secrets: 0, h: newTags(2500) } });
  let row = full, kept = 0;
  for (let i = 0; i < 20; i++) {
    const node = place(i, 5, 90), got = hide(row, node);
    if (got.refused) assert.match(got.refused, /^(?:size|room)$/); else { kept++; assert.deepEqual(got.row.blurNodes.at(-1), node); }
    row = got.row;
    assert.ok(stored(row) < INLINE, 'stored ' + stored(row));
  }
  assert.ok(kept >= 6 && rowBytes(row.blurNodes) <= HIDDEN_ROOM, kept + ' places, ' + rowBytes(row.blurNodes));
  assert.deepEqual(row.typed, full.typed);
  // a row that ran full has no room, however small the place; Studio's own list gives way, and taking back always works
  const at = (bytes) => { let t = done({ name: '' }); return { ...t, name: 'n'.repeat(bytes - rowBytes(t)) }; };
  assert.equal(hide(at(ROW_ROOM - 60), place(1, 1, 60, 'a')).refused, 'room');
  assert.equal(hide(at(ROW_ROOM - 3000), place(1, 30, 200, 'a')).refused, 'size');
  assert.equal(hide({ ...at(ROW_ROOM - 3000), pageDetections: Array.from({ length: 200 }, (_, i) => ['names:' + i, 'x'.repeat(40)]) }, place(1, 5, 60, 'a')).refused, null);
  assert.equal(hide(session(), place(1, 1, 10)).refused, 'live');
  // the same place once more is a new entry, not one that stood there
  const twice = place(2, 60, 110, 'a'), once = hide(done({}), twice);
  assert.equal(once.refused, null);
  assert.equal(hide(once.row, twice).refused, 'size');
  assert.equal(hide(once.row, structuredClone(twice)).refused, 'size');
  assert.equal(hideRefusal({ blurNodes: [twice, twice] }, { ...done({}), blurNodes: [twice] }), null);
  // a recording that already holds more keeps every word of it, loses nothing else for it, and can still be edited
  const h = newTags(500), old = { typed: { v: 2, secrets: 0, h }, agents: helpers(4, 1500), blurNodes: Array.from({ length: 4 }, (_, i) => place(i, 80, 200, 'a')) };
  for (const before of [done(old), done({ ...old, summarizedAt: undefined })]) {
    const next = fitRow({ ...before, name: 'New name' }, { final: !!before.summarizedAt });
    assert.deepEqual([next.blurNodes, next.typed, next.agents, next.name], [before.blurNodes, before.typed, before.agents, 'New name']);
    assert.equal(hide(before, place(9, 1, 10)).refused, 'room');
    if (!before.summarizedAt) assert.deepEqual([addTyped(before, newTags(2)).typed.h.length, addTyped(before, newTags(2)).typed.overflow], [502, undefined]);
    assert.equal(hideRefusal(before, { ...before, blurNodes: before.blurNodes.slice(1) }), null);
  }
});
