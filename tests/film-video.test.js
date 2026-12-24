import test from 'node:test';
import assert from 'node:assert/strict';
import { filmLog, oldPictureMs, videoForClips } from '../extension/core/film-video.js';

const video = (...parts) => ({ laneId: -9, endedAt: 60000, parts: parts.map(([from, to, kind, reason]) => ({ from, to, kind, ...(reason && { reason }) })), gaps: [] });
const at = (...ts) => ts.map(t => ({ ts: t, tabId: 1 }));
const clip = (from, to, tabId = 1) => ({ from, to, tabId });
const kinds = (tab, from, to) => (tab.video?.parts || []).filter(p => p.to > from && p.from < to).map(p => [p.kind, Math.max(p.from, from), Math.min(p.to, to)]);

test('a clip in which the video stands on an old picture shows the rebuilt page, all of it', () => {
  // the tab is filmed to 10 s; its last picture then stands until 30 s, while a click at 20 s changes the page
  const tab = { tabId: 1, video: video([0, 10000, 'video'], [10000, 30000, 'still'], [30000, 60000, 'video']) };
  const { tabs: [out], real, clips } = videoForClips([tab], [clip(4000, 6000), clip(19300, 21500), clip(40000, 42000)], at(5000, 20050, 41000));
  assert.deepEqual([real, clips], [2, 3]);
  assert.deepEqual(kinds(out, 19300, 21500), [], 'nothing of the video is left in it, so it does not change within');
  assert.deepEqual(kinds(out, 4000, 6000), [['video', 4000, 6000]]);
  assert.deepEqual(kinds(out, 40000, 42000), [['video', 40000, 42000]]);
  assert.ok(out.video.gaps.some(g => g.from <= 19300 && g.to >= 21500), 'the player knows of the gap');
  assert.deepEqual(kinds(tab, 19300, 21500), [['still', 19300, 21500]], 'the recording itself stays as it is');
});

test('a still picture of a page that did not change is right, and so is one that is late for a moment only', () => {
  const tab = { tabId: 1, video: video([0, 30000, 'still']) };
  assert.equal(videoForClips([tab], [clip(5000, 7000)], []).real, 1);
  assert.equal(videoForClips([tab], [clip(5000, 7000)], at(6800)).real, 1, 'old for 0.2 s');
  assert.equal(videoForClips([tab], [clip(5000, 7000)], at(3000)).real, 0, 'it had changed before the clip began');
  assert.equal(oldPictureMs(tab.video, [3000], 5000, 7000), 2000);
  assert.equal(oldPictureMs(tab.video, [6000], 5000, 7000), 1000);
});

test('no video, a gap, a tab with something hidden by hand and another tab\'s changes', () => {
  const plain = { tabId: 2 }, gap = { tabId: 1, video: video([0, 10000, 'video'], [10000, 20000, 'gap', 'password'], [20000, 30000, 'video']) };
  const r = videoForClips([gap, plain], [clip(12000, 14000), clip(1000, 3000, 2), clip(21000, 23000)], [{ ts: 22000, tabId: 2 }]);
  assert.deepEqual([r.real, r.clips, r.tabs[1]], [1, 3, plain]);
  assert.equal(r.tabs[0], gap, 'nothing to change: the same tab');
  const hidden = videoForClips([gap], [clip(1000, 3000)], [], () => false);
  assert.deepEqual([hidden.real, hidden.tabs[0]], [0, gap]);
});

test('a video that is wrong in every clip leaves none', () => {
  const tab = { tabId: 1, video: video([1000, 5000, 'still']) };
  const r = videoForClips([tab], [clip(0, 6000)], at(2000));
  assert.deepEqual([r.real, r.tabs[0].video], [0, undefined]);
});

test('the last picture of a page that failed to load is not at the start of the clip after it', () => {
  // the page fails at 1 s and is asked for again at 5 s; the video holds its picture until one of the next page at 6.2 s
  const tab = { tabId: 1, navs: [{ ts: 950 }, { ts: 5000 }], failed: [{ t0: 1000, t1: 5000, status: 429 }],
    video: { ...video([0, 900, 'video'], [900, 5050, 'still'], [5050, 6200, 'still', 'held'], [6200, 20000, 'video']), startedAt: 0, act: [1, 1, 0, 0, 0, 0, 1, 1, 1] } };
  const { tabs: [out], real } = videoForClips([tab], [clip(5000, 7000), clip(9000, 11000)], []);
  assert.equal(real, 1);
  assert.deepEqual(kinds(out, 5000, 7000), [], 'the rebuilt page, all of it');
  assert.deepEqual(kinds(out, 9000, 11000), [['video', 9000, 11000]]);
  const fine = videoForClips([{ ...tab, failed: [] }], [clip(5000, 7000)], []);
  assert.equal(fine.real, 1, 'a page that loaded keeps its video');
});

test('a film tells what it showed, picture by picture', () => {
  const { log, add } = filmLog(frame => frame * 100);
  for (const i of [0, 1, 2]) add('filmed', i);
  add('held', 3, 1, 2950.4); add('held', 4, 1, 3050);
  add('omitted', 5, 20);
  add('filmed', 25);
  assert.deepEqual(log, { filmed: [[0, 300], [2500, 2600]], held: [[300, 500, 2950]], omitted: [[500, 2500]], gaveWay: [] });
});
