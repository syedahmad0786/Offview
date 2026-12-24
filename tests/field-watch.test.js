import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/recorder.js';

const { createFieldWatch } = globalThis.ABX.rec;
const field = (value, more) => ({ localName: 'input', type: 'text', isConnected: true, value, matches: () => false, ...more });
const text = (value) => ({ text: value, isChecked: false });

test('a value set without an event is found, once it differs from what the recording shows', () => {
  const w = createFieldWatch({ clock: () => 0 });
  const box = field('hello', { localName: 'textarea', type: 'textarea' });
  w.note(box, 'hello');
  assert.deepEqual(w.changed(true), []);
  box.value = '';
  assert.deepEqual(w.changed(true), [[box, text('')]]);
  w.note(box, '');
  assert.deepEqual(w.changed(true), []);
  w.note(box, undefined); // what the recording shows is not known: written again even though it is empty
  assert.deepEqual(w.changed(true), [[box, text('')]]);
});

test('password fields are never read; buttons, files, hidden fields and lists with several choices are not watched', () => {
  const w = createFieldWatch({ clock: () => 0 });
  const secret = { localName: 'input', type: 'password', isConnected: true, get value() { throw new Error('read'); } };
  w.note(secret, '');
  assert.deepEqual(w.changed(true), []);
  for (const type of ['button', 'file', 'hidden', 'image', 'reset', 'select-multiple', 'submit']) w.note(field('x', { type }), '');
  assert.equal(w.size, 1);
});

test('on a page with many fields only the ones typed into are read until a whole pass has been repaid', () => {
  let now = 0, reads = 0;
  const w = createFieldWatch({ clock: () => now });
  const make = (value) => ({ localName: 'input', type: 'text', isConnected: true, matches: () => false, get value() { reads++; now += 0.01; return value; } });
  const fields = Array.from({ length: 5000 }, () => make('a'));
  for (const f of fields) w.note(f, 'a');
  w.touch(fields[7]);
  w.changed();
  assert.equal(reads, 5000);
  reads = 0;
  for (let i = 0; i < 50; i++) w.changed();
  assert.equal(reads, 50);
  now += 900; // the pass took 50 ms: the next is a second later
  w.changed();
  assert.equal(reads, 51);
  now += 200;
  w.changed();
  assert.equal(reads, 5051);
});

test('a field that left the page is forgotten, and a new full snapshot starts over', () => {
  const w = createFieldWatch({ clock: () => 0 });
  const gone = field('a', { isConnected: false });
  w.note(gone, 'b');
  w.touch(gone);
  assert.deepEqual(w.changed(true), []);
  assert.equal(w.size, 0);
  const kept = field('a');
  w.note(kept, 'a');
  w.touch(kept);
  w.reset();
  assert.equal(w.size, 0);
  w.note(kept, 'a'); // the snapshot has it again: it still counts as typed into
  w.changed();
  kept.value = '';
  assert.deepEqual(w.changed(), [[kept, text('')]]);
});

test('a tick or a choice set by script is found, and written as the input event the replay reads', () => {
  const w = createFieldWatch({ clock: () => 0 });
  const tick = field('on', { type: 'checkbox', checked: false });
  const list = field('a', { localName: 'select', type: 'select-one', options: [{ value: 'a' }, { value: 'b' }], selectedIndex: 0 });
  w.note(tick, false);
  w.note(list, 'a');
  assert.deepEqual(w.changed(true), []);
  tick.checked = true;
  list.value = 'b';
  list.selectedIndex = 1;
  assert.deepEqual(w.changed(true), [[tick, { text: 'on', isChecked: true }], [list, text('b')]]);
  w.sync(tick);
  w.sync(list);
  assert.deepEqual(w.changed(true), []);
});

test('a choice that shares its value with an earlier option is not written: the replay would pick the earlier one', () => {
  const w = createFieldWatch({ clock: () => 0 });
  const list = field('x', { localName: 'select', type: 'select-one', options: [{ value: 'x' }, { value: 'x' }], selectedIndex: 1 });
  w.note(list, undefined);
  assert.deepEqual(w.changed(true), []);
  w.note(list, 'other'); // the replay shows another value: the shared one is nearer than that
  assert.deepEqual(w.changed(true), [[list, text('x')]]);
});

test('an action brings the next whole pass forward, but not before the last one is repaid', () => {
  let now = 0;
  const w = createFieldWatch({ clock: () => now });
  const el = { localName: 'input', type: 'text', isConnected: true, matches: () => false, get value() { now += 5; return 'new'; } };
  w.note(el, 'old');
  assert.equal(w.changed().length, 1);
  now += 50;
  assert.equal(w.changed(false, true).length, 0);
  now += 60;
  assert.equal(w.changed().length, 0);
  assert.equal(w.changed(false, true).length, 1);
});

test('a text field that became a checkbox is followed as a tick', () => {
  const w = createFieldWatch({ clock: () => 0 });
  const el = field('');
  w.note(el, '');
  Object.assign(el, { type: 'checkbox', value: 'on', checked: true });
  assert.deepEqual(w.changed(true), [[el, { text: 'on', isChecked: true }]]);
});

test('a field the page marks to be left out, also after it was noted, is followed like any other', () => {
  const w = createFieldWatch({ clock: () => 0 });
  const el = field('typed');
  w.note(el, '');
  el.matches = (s) => /\.rr-ignore/.test(s) && /\.rr-block \*/.test(s);
  assert.deepEqual(w.changed(true), [[el, { text: 'typed', isChecked: false }]]);
});
