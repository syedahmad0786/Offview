import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isReplayOffline, offlineEvents } from '../extension/stage/replay-policy.js';

test('replay mode is derived from one setting and shared default', () => {
  assert.equal(isReplayOffline(), globalThis.ABX.privacy.DEFAULT_SETTINGS.replayOffline);
  assert.equal(isReplayOffline({ replayOffline: true }), true);
  assert.equal(isReplayOffline({ replayOffline: false }), false);
});

test('SVG style text without the HTML isStyle flag resolves stored images and blocks missing ones', () => {
  const ST = globalThis.ABX.styles;
  const url = 'https://assets.example/icon.png', data = 'data:image/png;base64,AA==';
  const css = `.icon{background:url(${url}),url(https://assets.example/missing.png)}`;
  const expected = `.icon{background:url("${data}"),url("")}`;
  const events = [
    { type: 2, data: { node: { id: 1, type: 2, tagName: 'style', isSVG: true, childNodes: [
      { id: 2, type: 3, textContent: css },
    ] } } },
    { type: 3, data: { source: 0, adds: [{ parentId: 1, node: { id: 3, type: 3, textContent: css } }] } },
    { type: 3, data: { source: 0, texts: [{ id: 2, value: css }, { id: 3, value: css }] } },
    { type: 5, data: { tag: ST.ASSET_TAG, payload: { url, _data: data } } },
  ];
  const [snapshot, addition, change] = offlineEvents(ST.applyPageAssets(events));
  assert.deepEqual(change.data.texts.map(t => t.value), [expected, expected]);
  assert.equal(snapshot.data.node.childNodes[0].textContent, expected);
  assert.equal(addition.data.adds[0].node.textContent, expected);
});

test('offline replay uses saved assets before dropping unresolved font and picture loads, including style mutations', () => {
  const ST = globalThis.ABX.styles;
  const saved = 'https://assets.example/logo.png', data = 'data:image/png;base64,AA==';
  const css = `background:URL(${saved}),url('//assets.example/missing');filter:url(#local)`;
  const expected = `background:url("${data}#abx-logo"),url("");filter:url(#local)`;
  const events = [
    { type: 2, data: { node: { childNodes: [
      { id: 1, tagName: 'style', attributes: { _cssText: `p{${css}}` } },
      { id: 2, isStyle: true, textContent: '@font-face{src:url("https://assets.example/miss.woff2")}' },
      { id: 3, tagName: 'video', attributes: { poster: saved } },
      { id: 4, tagName: 'image', attributes: { 'xlink:href': '//assets.example/missing' } },
      { id: 5, textContent: css },
    ] } } },
    { type: 3, data: { source: 0, attributes: [
      { id: 3, attributes: { poster: '//assets.example/missing', style: {
        background: [`url(${saved})`, 'important'], mask: 'url(https://assets.example/missing)', color: false,
      } } },
    ], texts: [{ id: 2, value: css }, { id: 5, value: css }] } },
    { type: 3, data: { source: 8, adds: [{ rule: `p{${css}}` }] } },
    { type: 3, data: { source: 13, set: { value: css } } },
    { type: 5, data: { tag: ST.ASSET_TAG, payload: { url: saved, _data: data } } },
  ];
  const original = structuredClone(events);
  const [snap, mutation, rules, set] = offlineEvents(ST.applyPageAssets(events));
  const [sheet, text, poster, image, label] = snap.data.node.childNodes;
  assert.equal(sheet.attributes._cssText, `p{${expected}}`);
  assert.equal(text.textContent, '@font-face{src:url("")}');
  assert.equal(poster.attributes.poster, data);
  assert.deepEqual(image.attributes, {});
  assert.equal(label.textContent, css);
  assert.equal(mutation.data.texts[0].value, expected);
  assert.equal(mutation.data.texts[1].value, css);
  assert.deepEqual(mutation.data.attributes[0].attributes, {
    poster: null, style: { background: [`url("${data}#abx-logo")`, 'important'], mask: 'url("")', color: false },
  });
  assert.equal(rules.data.adds[0].rule, `p{${expected}}`);
  assert.equal(set.data.set.value, expected);
  assert.deepEqual(events, original);
});

test('offline projection handles snapshot and incremental image, link and frame attributes without changing the recording', () => {
  const url = 'https://assets.example/content';
  const embedded = 'data:image/png;base64,test';
  const events = [
    { type: 2, data: { node: { childNodes: [
      { id: 1, tagName: 'img', attributes: { src: url, srcset: url, width: '240' } },
      { id: 2, tagName: 'img', attributes: { src: url, rr_dataURL: embedded } },
      { id: 3, tagName: 'link', attributes: { rel: 'prefetch', href: url } },
      { id: 4, tagName: 'iframe', attributes: { src: url, srcdoc: `<img src="${url}">` } },
    ] } } },
    { type: 3, data: { source: 0, attributes: [
      { id: 1, attributes: { src: embedded } },
      { id: 3, attributes: { href: url } },
    ], adds: [{ node: { id: 5, tagName: 'source', attributes: { srcset: url } } }] } },
  ];
  const [snapshot, mutation] = offlineEvents(events);
  const [remote, saved, hint, frame] = snapshot.data.node.childNodes.map((n) => n.attributes);
  assert.match(remote.src, /^data:image\/gif/);
  assert.equal(remote.width, '240');
  assert.equal(remote['data-abx-offline-image'], '');
  assert.equal(remote.srcset, undefined);
  assert.deepEqual(saved, { src: embedded });
  assert.deepEqual(hint, {});
  assert.deepEqual(frame, {});
  assert.deepEqual(mutation.data.attributes.map((a) => a.attributes), [
    { src: embedded, 'data-abx-offline-image': null },
    { href: null },
  ]);
  assert.deepEqual(mutation.data.adds[0].node.attributes, {});
  assert.equal(events[0].data.node.childNodes[0].attributes.src, url);
});

test('a picture the recording does not have keeps the shape of its width and height attributes', () => {
  const src = 'https://assets.example/lazy.webp', embedded = 'data:image/png;base64,test';
  const shape = (value) => {
    const svg = decodeURIComponent(value).match(/^data:image\/svg\+xml,<svg [^>]* width="1" height="([\d.]+)"\/>$/);
    return svg ? +svg[1] : value.slice(0, 14);
  };
  const img = (id, attributes) => ({ id, tagName: 'img', attributes: { src, ...attributes } });
  const events = [
    { type: 2, data: { node: { childNodes: [
      img(1, { width: '990', height: '742' }), img(2, { width: '240' }), img(3, { width: '100%', height: '50' }),
      img(4, { width: '0', height: '50' }), img(5, { src: embedded, width: '10', height: '5' }), img(6, { width: 200, height: '50px' }),
    ] } } },
    { type: 3, data: { source: 0, adds: [{ node: img(7, { width: '300', height: '100' }) }], attributes: [
      { id: 1, attributes: { class: 'seen' } }, { id: 1, attributes: { height: '495' } }, { id: 2, attributes: { height: '120' } },
      { id: 5, attributes: { height: '10' } }, { id: 5, attributes: { src } }, { id: 1, attributes: { src: embedded } }, { id: 1, attributes: { width: '5' } },
      { id: 6, attributes: { width: null } },
    ] } },
  ];
  const [snapshot, mutation] = offlineEvents(events);
  assert.deepEqual(snapshot.data.node.childNodes.map(n => shape(n.attributes.src)),
    [742 / 990, 'data:image/gif', 'data:image/gif', 'data:image/gif', 'data:image/png', 0.25]);
  assert.equal(shape(mutation.data.adds[0].node.attributes.src), 100 / 300);
  assert.deepEqual(mutation.data.attributes.map(a => a.attributes.src && shape(a.attributes.src)),
    [undefined, 0.5, 0.5, undefined, 1, 'data:image/png', undefined, 'data:image/gif']);
});
