// The colour scheme given to a replay frame (extension/stage/replay-scheme.js), with a stand-in for the replay
// library: jumps pass over notes, a page is first built without a jump, and a running replay casts each event.
import test from 'node:test';
import assert from 'node:assert/strict';
import { holdScheme } from '../extension/stage/replay-scheme.js';

const T = 1000;
const note = (at, dark) => ({ type: 5, timestamp: T + at, data: { tag: 'abx-scheme', payload: { dark } } });
const page = [{ type: 4, timestamp: T, data: {} }, { type: 2, timestamp: T + 1, data: {} }];
function replay(events) {
  const handlers = {};
  const r = { iframe: { style: {} }, calls: [], on: (name, fn) => { handlers[name] = fn; }, play(offset) { this.calls.push(['play', offset]); return 'played'; }, pause(offset) { this.calls.push(['pause', offset]); return 'paused'; } };
  holdScheme(r, events);
  return { r, cast: (e) => handlers['event-cast'](e), rebuilt: (e) => handlers['fullsnapshot-rebuilded'](e), scheme: () => r.iframe.style.colorScheme };
}

test('a recording without a note is shown light, said on the frame itself', () => {
  const { r, rebuilt, scheme } = replay([...page, { type: 3, timestamp: T + 500, data: {} }]);
  assert.equal(scheme(), undefined, 'nothing is set before the page exists');
  rebuilt(page[1]);
  assert.equal(scheme(), 'light');
  assert.equal(r.pause(700), 'paused', 'the jump itself is untouched');
  assert.deepEqual(r.calls, [['pause', 700]]);
  assert.equal(scheme(), 'light');
});

test('a jump takes the last note before its time; going back takes the earlier one', () => {
  const { r, scheme } = replay([...page, note(1, false), { type: 3, timestamp: T + 2000, data: {} }, note(5000, true)]);
  r.pause(2500); assert.equal(scheme(), 'light');
  r.pause(5000); assert.equal(scheme(), 'light', 'a jump applies events strictly before its time');
  r.pause(5001); assert.equal(scheme(), 'dark');
  r.play(9000); assert.equal(scheme(), 'dark');
  r.pause(2500); assert.equal(scheme(), 'light');
  r.pause(); assert.equal(scheme(), 'light', 'a pause without a time changes nothing');
});

test('a page shown dark is dark from its first build, and a change arrives while playing', () => {
  const { rebuilt, cast, scheme } = replay([...page, note(1, true), note(4000, false)]);
  rebuilt(page[1]);
  assert.equal(scheme(), 'dark', 'the note written with the snapshot holds for it');
  cast({ type: 3, timestamp: T + 100, data: {} });
  assert.equal(scheme(), 'dark', 'other events leave the scheme alone');
  cast(note(4000, false));
  assert.equal(scheme(), 'light');
});

test('notes that arrive later are found, and a note that is not a plain flag counts as light', () => {
  const events = [...page, note(1, 'yes')];
  const { r, scheme } = replay(events);
  r.pause(100); assert.equal(scheme(), 'light');
  events.push(note(300, true));
  r.pause(400); assert.equal(scheme(), 'dark');
});
