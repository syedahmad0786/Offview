import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screenStep, pickMarkerLane, screenFocusAt } from '../extension/core/screen-steps.js';

test('screen steps carry the lane id and an honest label, never page data', () => {
  assert.deepEqual(screenStep('marker', -2, 'deploy done', 5), { tabId: -2, ts: 5, kind: 'marker', verb: 'Marker', target: 'deploy done', context: '', label: 'Marker: deploy done', url: '', title: '' });
  assert.equal(screenStep('marker', -1, '', 1).label, 'Marker');
  assert.equal(screenStep('screen', -1, 'PowerShell', 1).label, 'Started capturing PowerShell');
  assert.equal(screenStep('screen-end', -1, '', 1).label, 'Stopped capturing a screen');
  assert.equal(screenStep('away', -1, 'x', 1).label, 'Left the browser');
});

test('pickMarkerLane prefers a live whole-screen lane, then the newest window', () => {
  const lanes = [
    { laneId: -1, surface: 'window', startedAt: 10, state: 'live' },
    { laneId: -2, surface: 'monitor', startedAt: 5, state: 'live' },
    { laneId: -3, surface: 'window', startedAt: 20, state: 'live' },
  ];
  assert.equal(pickMarkerLane(lanes).laneId, -2);
  assert.equal(pickMarkerLane(lanes.filter((l) => l.surface === 'window')).laneId, -3);
  assert.equal(pickMarkerLane([{ laneId: -1, surface: 'monitor', state: 'ended' }]), null);
  assert.equal(pickMarkerLane([]), null);
});

test('screenFocusAt: away holds until back, a marker holds for a while, an ended lane lets go', () => {
  const steps = [
    { tabId: -1, ts: 1000, kind: 'away' },
    { tabId: -1, ts: 5000, kind: 'back' },
    { tabId: -2, ts: 9000, kind: 'marker' },
    { tabId: -2, ts: 30000, kind: 'marker' },
    { tabId: -2, ts: 31000, kind: 'screen-end' },
  ];
  assert.equal(screenFocusAt(steps, 500), null);
  assert.equal(screenFocusAt(steps, 3000).laneId, -1);
  assert.equal(screenFocusAt(steps, 6000), null);
  assert.equal(screenFocusAt(steps, 12000).laneId, -2);
  assert.equal(screenFocusAt(steps, 9000 + 8001), null);
  assert.equal(screenFocusAt(steps, 30500).laneId, -2);
  assert.equal(screenFocusAt(steps, 31500), null);
  assert.equal(screenFocusAt([{ tabId: 0, ts: 1, kind: 'marker' }], 2), null);
});

test('an away lane resumes after a temporary marker unless the lane ended or the browser returned', () => {
  const steps = [{ kind: 'away', tabId: -1, ts: 0 }, { kind: 'marker', tabId: -2, ts: 10 }];
  assert.equal(screenFocusAt(steps, 20, 10).laneId, -2);
  assert.equal(screenFocusAt(steps, 21, 10).laneId, -1);
  assert.equal(screenFocusAt([...steps, { kind: 'back', tabId: -1, ts: 15 }], 21, 10), null);
  assert.equal(screenFocusAt([...steps, { kind: 'screen-end', tabId: -1, ts: 15 }], 21, 10), null);
});
