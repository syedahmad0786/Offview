import test from 'node:test';
import assert from 'node:assert/strict';
import { lightState, scrolledIds, steadyPause } from '../extension/stage/replay-state.js';

const node = (id, attributes = {}, childNodes = []) => ({ id, type: 2, tagName: 'div', attributes, childNodes });
const events = () => [
  { type: 2, timestamp: 1, data: { node: node(1, {}, [node(2, { rr_scrollTop: 40 }), node(3)]) } },
  { type: 3, timestamp: 2, data: { source: 3, id: 5, x: 0, y: 10 } },
  { type: 3, timestamp: 3, data: { source: 0, adds: [{ parentId: 3, node: node(6, {}, [node(7, { rr_scrollLeft: 3 })]) }] } },
];

test('the elements a recording scrolled are known, also those that come later', () => {
  const list = events();
  assert.deepEqual([...scrolledIds(list)], [2, 5, 7]);
  list.push({ type: 3, timestamp: 4, data: { source: 3, id: 9, x: 0, y: 1 } });
  assert.deepEqual([...scrolledIds(list)], [2, 5, 7, 9]);
});

test('only an element that holds a scrolled one, or a style, is read before it is filled', () => {
  const read = [], kept = new Map([[2, 'scrolled']]);
  const replayer = { storeState: el => read.push(el.name), getMirror: () => ({ getNode: id => kept.get(id) }) };
  lightState(replayer, events());
  const el = (name, holds = [], styles = 0) => ({ name, nodeType: 1, localName: 'div', getElementsByTagName: () => ({ length: styles }), contains: n => holds.includes(n) });
  replayer.storeState(el('plain'));
  replayer.storeState(el('list', ['scrolled']));
  replayer.storeState(el('head', [], 1));
  replayer.storeState(null);
  assert.deepEqual(read, ['list', 'head']);
});

test('a style that is filled itself is not read; one inside the element that is filled is', () => {
  const read = [];
  const el = (name, children = []) => ({ name, nodeType: 1, localName: name, children, getElementsByTagName: () => children.filter(c => c.localName === 'style'), contains: () => false });
  const replayer = { storeState(node) { read.push(node.localName); for (const c of node.children) this.storeState(c); }, getMirror: () => ({ getNode: () => null }) };
  lightState(replayer, events());
  replayer.storeState(el('style'));
  assert.deepEqual(read, []);
  replayer.storeState(el('body', [el('style'), el('p')]));
  assert.deepEqual(read, ['body', 'style']);
  replayer.storeState(el('style'));
  assert.deepEqual(read, ['body', 'style'], 'the next element is a new start');
});

test('a step in a paused page leaves its pause class alone; playing and the page itself still change it', () => {
  const calls = [], names = new Set(['rrweb-paused', 'dark']);
  const classes = { add: (...all) => all.forEach(n => { calls.push('+' + n); names.add(n); }), remove: (...all) => all.forEach(n => { calls.push('-' + n); names.delete(n); }), contains: n => names.has(n), toggle() {} };
  class Root { get classList() { return classes; } }
  const root = new Root();
  let during = () => {};
  const replayer = { iframe: { contentDocument: { documentElement: root } }, pause() { root.classList.remove('rrweb-paused'); during(); root.classList.add('rrweb-paused'); return 'done'; } };
  steadyPause(replayer);
  assert.equal(replayer.pause(500), 'done');
  assert.deepEqual(calls, []);
  during = () => { root.classList.remove('dark'); names.delete('rrweb-paused'); };
  replayer.pause(900);
  assert.deepEqual([...names], ['rrweb-paused'], 'a class the page wrote over it is put back');
  calls.length = 0; during = () => {};
  replayer.pause();
  assert.deepEqual(calls, ['-rrweb-paused', '+rrweb-paused'], 'stopping a playing page works as before');
  assert.equal(Object.hasOwn(root, 'classList'), false);
});
