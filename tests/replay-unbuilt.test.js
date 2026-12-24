import test from 'node:test';
import assert from 'node:assert/strict';
import { nameUnbuilt } from '../extension/stage/replay-unbuilt.js';

// A page of plain objects: what the search for frames, videos and canvases asks of a document, with every full walk counted.
function page() {
  const walks = [], nodes = new Map(), on = {};
  const element = (localName, extra = {}) => ({ localName, ...extra });
  const root = (els) => ({ els, isConnected: true, adoptedStyleSheets: [], ownerDocument: { defaultView: { CSSStyleSheet: class { insertRule() {} } } },
    querySelectorAll(q) { if (q === '*') { walks.push(this); return this.els; } return this.els.filter((e) => q.split(', ').includes(e.localName)); } });
  const frame = () => { const marks = new Set(); return element('iframe', { contentDocument: null, hasAttribute: (n) => marks.has(n), toggleAttribute: (n) => (marks.has(n) ? marks.delete(n) : marks.add(n)), marks }); };
  const doc = root([]);
  const replayer = { iframe: { contentDocument: doc }, getMirror: () => ({ getNode: (id) => nodes.get(id) }), on: (name, fn) => { on[name] = fn; } };
  nameUnbuilt(replayer);
  return { doc, walks, nodes, on, root, frame, element, add: (...adds) => { on['event-cast']({ type: 3, data: { source: 0, adds } }); return Promise.resolve(); } };
}

test('changes inside a component do not search the whole page again', async () => {
  const p = page(), inside = p.root([p.frame()]), host = p.element('outer-part', { shadowRoot: inside });
  p.doc.els.push(host);
  p.nodes.set(5, host);
  p.on['fullsnapshot-rebuilded']();
  await null;
  assert.deepEqual(p.walks, [p.doc, inside]);
  assert.equal(inside.els[0].marks.size, 1, 'the frame in the component is named');
  assert.equal(inside.adoptedStyleSheets.length, 1);
  for (let i = 0; i < 10; i++) await p.add({ parentId: 5, node: { id: 10 + i, type: 2, tagName: 'p', isShadow: true } });
  assert.equal(p.walks.length, 2);

  const late = p.root([p.frame()]), other = p.element('late-part', { shadowRoot: late });
  p.doc.els.push(other);
  p.nodes.set(40, other);
  await p.add({ parentId: 1, node: { id: 40, type: 2, tagName: 'late-part', isShadowHost: true, childNodes: [] } });
  assert.deepEqual(p.walks.slice(2), [late], 'only the new component is searched');
  assert.equal(late.els[0].marks.size, 1);
});

test('a component that left the page is not looked at any more', async () => {
  const p = page(), gone = p.root([p.frame()]);
  p.doc.els.push(p.element('outer-part', { shadowRoot: gone }));
  p.on['fullsnapshot-rebuilded']();
  await null;
  gone.isConnected = false;
  await p.add({ parentId: 1, node: { id: 9, type: 2, tagName: 'p' } });
  let asked = 0;
  gone.querySelectorAll = () => { asked++; return []; };
  await p.add({ parentId: 1, node: { id: 10, type: 2, tagName: 'p' } });
  assert.equal(asked, 0);
});
