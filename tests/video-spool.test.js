import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportJobKey } from '../extension/core/video-spool.js';

const input = () => ({
  model: {
    session: { id: 'same-id', startedAt: 1234, endedAt: 5678, blurNodes: [] },
    tabs: [{ tabId: 1, events: [{ type: 2, timestamp: 1234, data: { textContent: 'old' } }] }],
    steps: [{ tabId: 1, ts: 1235, kind: 'click' }],
  },
  settings: { replayOffline: true, privateSites: ['example.test'] },
  blur: { terms: ['secret'], site: new Set(['two', 'one']) },
  job: { range: { from: 1234, to: 5678 }, fps: 30, tabIds: [1], captions: true },
  plan: { dt: 1000 / 30, frames: 133, scenes: [{ tabId: 1, frames: 133 }] },
  cfg: { codec: 'avc1.640028', width: 1920, height: 1080, framerate: 30 },
  version: '1.0.0',
});

test('video checkpoint identity binds replay content, plan, codec and privacy options', async () => {
  const original = input();
  const key = await exportJobKey(original);
  assert.match(key, /^[a-f0-9]{64}$/);
  original.blur.site = new Set(['one', 'two']);
  assert.equal(await exportJobKey(original), key);
  for (const update of [
    (x) => { x.model.tabs[0].events[0].data.textContent = 'different'; },
    (x) => { x.model.session.blurNodes.push({ tabId: 1, nodeId: 5 }); },
    (x) => { x.settings.privateSites.push('another.test'); },
    (x) => { x.blur.terms.push('custom blur'); },
    (x) => { x.job.range.from++; },
    (x) => { x.job.fps = 15; },
    (x) => { x.plan.scenes[0].tabId = 9; },
    (x) => { x.cfg.codec = 'avc1.42e028'; },
    (x) => { x.version = '2.0.0'; },
  ]) {
    const changed = input();
    update(changed);
    assert.notEqual(await exportJobKey(changed), key);
  }
});

test('overview replay requires a source revision, and revealed or online jobs never resume', async () => {
  const x = input();
  x.model.tabs[0].events = [];
  assert.equal(await exportJobKey(x), null);
  x.recordingRevision = 'revision-a';
  const key = await exportJobKey(x);
  assert(key);
  x.recordingRevision = 'revision-b';
  assert.notEqual(await exportJobKey(x), key);
  for (const flag of ['unblurred', 'showPrivate', 'separate']) {
    x.job[flag] = true;
    assert.equal(await exportJobKey(x), null);
    delete x.job[flag];
  }
  x.settings.replayOffline = false;
  assert.equal(await exportJobKey(x), null);
});

test('a page replay revision cannot resume an export that includes screen pixels', async () => {
  const x = input();
  x.recordingRevision = 'page-revision';
  assert.ok(await exportJobKey(x));
  x.model.tabs.push({ tabId: -1, kind: 'screen', events: [] });
  assert.equal(await exportJobKey(x), null);
});
