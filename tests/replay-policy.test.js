import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isReplayOffline, offlineEvents } from '../extension/stage/replay-policy.js';

test('replay mode is derived from one setting and shared default', () => {
  assert.equal(isReplayOffline(), globalThis.ABX.privacy.DEFAULT_SETTINGS.replayOffline);
  assert.equal(isReplayOffline({ replayOffline: true }), true);
  assert.equal(isReplayOffline({ replayOffline: false }), false);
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
