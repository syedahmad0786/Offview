import assert from 'node:assert/strict';
import test from 'node:test';
import { createProtectedSceneWindow, ProtectedSceneError } from '../extension/core/protected-agent-scene.js';
import { renderProtectedAgentVideo } from '../extension/core/protected-agent-video.js';

const el = (id, tagName, childNodes = [], attributes = {}) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });
const url = 'https://example.test/project?token=NeverPaintThis';
const meta = (timestamp, href = url) => ({ type: 4, timestamp, data: { href, width: 960, height: 600 } });
const snapshot = (timestamp, children) => ({ type: 2, timestamp, data: { node: { id: 1, type: 0, childNodes: [
  el(2, 'html', [el(3, 'head', [el(4, 'title', [text(5, 'Secret browser title')])]), el(6, 'body', children)]),
] } } });
const inc = (timestamp, source, data) => ({ type: 3, timestamp, data: { ...data, source } });
const tab = { tabId: 1, navs: [], firstUrl: url };
const chunk = (pageId, events) => ({ tabId: 1, pageId, events });
const textIn = scene => scene.rows.map(r => r.text).join('\n');

test('projects recorded body state and interactions without carrying raw document data to the painter', () => {
  const detect = globalThis.ABX.detect;
  const key = detect.newTypedKey();
  const typed = { key, h: detect.typedHashes(key, 'ready') };
  const snapshotData = snapshot(10, [
    el(7, 'h1', [text(8, 'Pipeline overview')]),
    el(9, 'p', [text(10, 'Build in progress. '), text(11, 'jane'), el(12, 'span', [text(13, '@example.test')])]),
    el(14, 'p', [text(15, 'ready Confidential'), el(29, 'span', [text(30, ' ')])]),
    el(31, 'p', [text(32, 'Project')]),
    el(16, 'input', [], { value: 'Secret typed value' }),
    el(17, 'textarea', [text(18, 'Secret typed child')]),
    el(19, 'div', [text(20, 'Secret rich editor')], { contenteditable: 'true' }),
    el(21, 'div', [text(22, 'Secret hidden panel')], { hidden: '' }),
    el(23, 'a', [text(24, 'Read documentation')], { href: 'https://third-party.test/SecretUrl' }),
    el(25, 'img', [], { src: 'https://third-party.test/SecretImage', alt: 'Secret alt label' }),
    el(26, 'p', [text(27, 'Visit https://third-party.test/SecretLink and continue.')]),
  ]);
  const frame = createProtectedSceneWindow([chunk('abc', [meta(9), snapshotData,
    inc(20, 0, { texts: [{ id: 10, value: 'Build complete. ' }], removes: [{ id: 31, parentId: 6 }],
      adds: [{ parentId: 6, nextId: 9, node: el(28, 'p', [text(33, 'Automation finished')]) }] }),
    inc(21, 2, { x: 50, y: 100, type: 2 }), inc(22, 3, { id: 1, y: 200 }),
    inc(23, 5, { id: 16, text: 'Secret incrementally typed value' }),
  ])], tab, {}, { typed, terms: ['Confidential Project'] });
  assert.equal(frame(8).coverage, 'unavailable');
  const before = frame(11);
  assert.equal(before.site, 'example.test');
  assert.match(textIn(before), /Pipeline overview\nBuild in progress\. \[redacted\]/);
  assert.match(textIn(before), /Read documentation\nVisit \[redacted\] and continue/);
  assert.doesNotMatch(JSON.stringify(before), /Secret|@example|ready|Confidential|Project|third-party|token=/);
  const after = frame(25);
  assert.match(textIn(after), /Automation finished\nBuild complete/);
  assert.equal(after.scroll, 200);
  assert.deepEqual(after.click, { x: 50, y: 100, ts: 21 });
  assert.equal(after.scrolling, true);
  assert.doesNotMatch(JSON.stringify(after), /Secret|NeverPaint|third-party/);
});

test('masks private sites and SPA paths using both recording and export policies', () => {
  const frame = createProtectedSceneWindow([chunk('abc', [meta(9), snapshot(10, [el(7, 'p', [text(8, 'Useful evidence')])])])],
    { ...tab, navs: [{ ts: 20, url: 'https://example.test/private/path' }] }, {}, {}, { privateSites: ['example.test/private'] });
  assert.match(textIn(frame(10)), /Useful evidence/);
  assert.deepEqual(frame(20), { coverage: 'masked', site: '', rows: [] });
  const privateURL = 'https://mail.google.com/mail/u/0/';
  const privateFrame = createProtectedSceneWindow([chunk('private', [meta(10, privateURL), snapshot(11, [el(7, 'p', [text(8, 'Inbox secret')])])])],
    { ...tab, firstUrl: privateURL }, {}, {});
  assert.deepEqual(privateFrame(15), { coverage: 'masked', site: '', rows: [] });
});

test('masks missing URL provenance and rejects unresolvable known DOM mutation order', () => {
  const snap = snapshot(10, [el(7, 'p', [text(8, 'Body')])]);
  assert.equal(createProtectedSceneWindow([chunk('p', [snap])], tab, {}, {})(12).coverage, 'masked');
  const invalid = inc(20, 0, { adds: [{ parentId: 6, nextId: 99, node: text(19, 'Cannot establish order') }] });
  const frame = createProtectedSceneWindow([chunk('p', [meta(9), snap, invalid])], tab, {}, {});
  assert.equal(textIn(frame(12)), 'Body');
  assert.throws(() => frame(20), ProtectedSceneError);
});

test('withholds unverifiable CSS-hidden text and enforces explicit saved manual masks', () => {
  const snap = snapshot(10, [el(7, 'article', [text(8, 'Sentence with intentionally confidential prose')]),
    el(9, 'p', [text(10, 'Unmasked evidence')])]);
  const masked = createProtectedSceneWindow([chunk('p', [meta(9), snap])], tab, {}, {}, null, [{ tabId: 1, nodeId: 7 }]);
  assert.match(textIn(masked(12)), /^\[redacted\]\nUnmasked evidence$/);
  snap.data.node.childNodes[0].childNodes[0].childNodes.push(el(20, 'style', [text(21, 'article { clip-path: inset(50%); }')]));
  const styled = createProtectedSceneWindow([chunk('p', [meta(9), snap])], tab, {}, {});
  assert.deepEqual(styled(12), { coverage: 'masked', site: '', rows: [] });
});

test('refuses unavailable recorded typed privacy and aborts before any output work', async () => {
  const state = { model: { session: { endedAt: 10, typed: { h: ['expected'] } } }, settings: {}, blur: {},
    loadWindow() { assert.fail('unexpected source read'); }, save() { assert.fail('unexpected delivery'); } };
  assert.equal((await renderProtectedAgentVideo(state)).reason, 'privacy-key');
  assert.deepEqual(await renderProtectedAgentVideo({ ...state, signal: AbortSignal.abort() }), { status: 'cancelled', reason: 'user' });
});

test('prices and amounts follow the person\'s setting; names are always scanned', () => {
  const snap = snapshot(10, [el(7, 'p', [text(8, 'Total due $1,240.00 to Dana Finch at dana@x.test')])]);
  const scene = (blur) => textIn(createProtectedSceneWindow([chunk('p', [meta(9), snap])], tab, {}, blur)(12));
  const off = scene({ amounts: false, names: false });
  assert.match(off, /\$1,240\.00/, 'off (the default): the price reads as in step text and video: ' + off);
  assert.doesNotMatch(off, /Dana Finch|dana@x\.test/, 'names and emails stay covered even with names off: ' + off);
  assert.match(scene({}), /\$1,240\.00/, 'no setting given: not blurred');
  const on = scene({ amounts: true });
  assert.doesNotMatch(on, /1,240/, 'the switch on: covered: ' + on);
});
