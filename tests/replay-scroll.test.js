// Scroll positions across a seek (stage/replay-scroll.js, stage/stage.js). The browser side, on a real recording, is
// tests/e2e/long-scroll.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { holdScroll, picturesIn } from '../extension/stage/replay-scroll.js';
import { Stage } from '../extension/stage/stage.js';

function panel(max = 1e6) {
  const root = { addEventListener(name, f) { this[name] = f; } };
  return { nodeType: 1, isConnected: true, scrollLeft: 0, scrollTop: 0, max, root, getRootNode: () => root,
    scrollTo({ left, top, behavior }) { assert.equal(behavior, 'instant'); this.scrollLeft = left; this.scrollTop = Math.min(top, this.max); } };
}
function replay(hold = holdScroll) {
  const nodes = new Map(), on = {};
  const page = panel();
  page.nodeType = 9;
  page.defaultView = { scrollX: 0, scrollY: 0, scrollTo({ left, top }) { this.scrollX = left; this.scrollY = top; } };
  nodes.set(1, page);
  hold({ getMirror: () => ({ getNode: (id) => nodes.get(id) || null }), on: (name, f) => { on[name] = f; } });
  const cast = (source, data) => on['event-cast']({ type: 3, data: { source, ...data } });
  return { nodes, page, cast, flush: () => on.flush(),
    build: (childNodes = [], top = 0) => on['fullsnapshot-rebuilded']({ data: { node: { type: 0, id: 1, childNodes }, initialOffset: { left: 0, top } } }) };
}

test('a seek ends with every panel and the page at the last recorded position', () => {
  const r = replay(), a = panel(), b = panel();
  r.nodes.set(2, a).set(3, b);
  r.build([{ id: 2, type: 2, attributes: { rr_scrollTop: 40 } }, { id: 3, type: 2 }], 12);
  r.cast(3, { id: 3, x: 5, y: 90 });
  r.flush();
  assert.deepEqual([a.scrollTop, b.scrollLeft, b.scrollTop, r.page.defaultView.scrollY], [40, 5, 90, 12]);
});

test('a panel that was moved takes the position it was written with, then later scrolls', () => {
  const r = replay(), a = panel();
  r.nodes.set(2, a);
  r.build([{ id: 2, type: 2, attributes: { rr_scrollTop: 40 } }]);
  r.cast(0, { adds: [{ node: { id: 2, type: 2, attributes: {} } }] });
  r.flush();
  assert.equal(a.scrollTop, 0);
  r.cast(0, { adds: [{ node: { id: 2, type: 2, attributes: { rr_scrollTop: 70 } } }] });
  r.flush();
  assert.equal(a.scrollTop, 70);
  r.cast(3, { id: 2, x: 0, y: 130 });
  r.flush();
  assert.equal(a.scrollTop, 130);
});

test('a position beyond the content is taken when a picture makes room for it', () => {
  const r = replay(), a = panel(300);
  r.nodes.set(2, a);
  r.build([{ id: 2, type: 2 }]);
  r.cast(3, { id: 2, x: 0, y: 900 });
  r.flush();
  assert.equal(a.scrollTop, 300);
  a.max = 2000;
  r.page.root.load();
  assert.equal(a.scrollTop, 900);
});

test('in playback a page scroll is left to glide and a panel is put in place', async () => {
  const r = replay(), a = panel();
  r.nodes.set(2, a);
  r.build([{ id: 2, type: 2 }]);
  r.flush();
  await null;
  r.cast(3, { id: 1, x: 0, y: 500 });
  r.cast(3, { id: 2, x: 0, y: 60 });
  await null;
  assert.deepEqual([r.page.defaultView.scrollY, a.scrollTop], [0, 60]);
});

test('a moved field gets the value typed after the move', () => {
  const r = replay(), field = { value: 'old', checked: false };
  r.nodes.set(2, field);
  r.build([{ id: 2, type: 2 }]);
  r.cast(5, { id: 2, text: 'before', isChecked: false });
  r.cast(0, { adds: [{ node: { id: 2, type: 2, attributes: { value: 'moved' } } }] });
  r.flush();
  assert.equal(field.value, 'old');
  r.cast(5, { id: 2, text: 'after', isChecked: true });
  r.flush();
  assert.deepEqual(field, { value: 'after', checked: true });
});

test('the offline HTML can carry the function as text', () => {
  const context = vm.createContext({ queueMicrotask() {} });
  const r = replay(vm.runInContext(`(${holdScroll})`, context)), a = panel();
  r.nodes.set(2, a);
  r.build([{ id: 2, type: 2, attributes: { rr_scrollTop: 40 } }]);
  r.flush();
  assert.equal(a.scrollTop, 40);
});

test('the second half of a split page build runs on a page that is laid out', () => {
  const st = Object.create(Stage.prototype), classes = new Set(['is-card']), seen = [];
  st.playing = false;
  st.o = { speed: 1 };
  const tile = { tab: { start: 0, end: 1000, events: [] }, tier: 'live', catchUp: { at: 1, to: 500, play: false },
    el: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } },
    r: { pause: () => seen.push(classes.has('is-card')), getCurrentTime: () => 500 } };
  st.stepCatchUp(tile, 500);
  assert.ok(seen.length && seen.every((hidden) => !hidden));
});

test('a drawn frame waits for new pictures once, then puts the panels in place', async () => {
  const load = {}, seen = new WeakSet();
  const waiting = { complete: false, addEventListener(name, f) { load[name] = f; } }, lazy = { complete: false, loading: 'lazy' }, done = { complete: true };
  let puts = 0;
  const r = { iframe: { contentDocument: { images: [waiting, lazy, done] } }, putScroll: () => { puts++; } };
  const ready = picturesIn(r, seen, 5000);
  await null;
  assert.equal(puts, 0);
  load.load();
  await ready;
  assert.equal(puts, 1);
  assert.equal(picturesIn(r, seen), null);
});
