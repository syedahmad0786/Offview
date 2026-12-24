// Timing file, guide and answer of a walkthrough whose drawn film was replaced by the one with real video.
import test from 'node:test';
import assert from 'node:assert/strict';
import { filmFacts, realSentence, realShots } from '../agent/film-facts.mjs';
import { walkthroughOmission } from '../extension/agent/walkthrough-omissions.js';
import { videoMap } from '../extension/core/walkthrough-report.js';

const clip = (lane, from, to, src) => ({ outFromMs: from, outToMs: to, srcFromMs: src, srcToMs: src + to - from, speed: 1, lane, site: 'shop.test' });
const clips = [clip(1, 0, 9000, 0), clip(2, 9000, 16000, 20000)];
const omitted = [{ lane: 2, outFromMs: 10000, outToMs: 14500, srcMs: 21000 }], held = [{ lane: 1, outFromMs: 4000, outToMs: 5000, srcMs: 3990 }];
const map = { clips, cards: [], omitted, held }, notice = walkthroughOmission(clips, { omitted, omittedMs: 4500 });
const guide = (more = {}) => { const m = { ...map, ...more }; return `# Shop\n\n${m.omitted.length ? `> ${notice}\n\n` : ''}1. Open the shop\n\n${videoMap(m, { durationMs: 16000, frames: 240, ...m }, { video: 'v.mp4', sidecar: 'v.json' })}`; };

test('a film that shows it all has nothing missing, whatever the drawn one lacked', () => {
  const all = filmFacts({ map, report: guide(), warnings: ['Kept.', notice] }, { filmed: [[0, 16000]], held: [], omitted: [], gaveWay: [] });
  assert.deepEqual([all.map.omitted, all.map.held, all.warnings], [[], undefined, ['Kept.']]);
  assert.equal(all.report, guide({ omitted: [], held: [] }));
});

test('what it lacks is named with its shot, its moment and its length, also where the drawn film had it', () => {
  // nothing of the page from 8 s to 11 s of the film, across two shots of two tabs
  const film = { filmed: [[0, 8000], [11000, 16000]], held: [[7000, 7500, 6990]], omitted: [[8000, 11000]], gaveWay: [] };
  const part = filmFacts({ map: { ...map, omitted: [], held: undefined }, report: guide({ omitted: [], held: [] }), warnings: ['Kept.'] }, film);
  const missing = [{ lane: 1, outFromMs: 8000, outToMs: 9000, srcMs: 8000 }, { lane: 2, outFromMs: 9000, outToMs: 11000, srcMs: 20000 }];
  assert.deepEqual([part.map.omitted, part.map.held], [missing, [{ lane: 1, outFromMs: 7000, outToMs: 7500, srcMs: 6990 }]]);
  assert.deepEqual(part.warnings, ['Kept.', 'The video is missing 3 seconds of page footage.']);
  assert.match(part.report, /^# Shop\n\n> The video is missing 3 seconds of page footage\.\n\n1\. Open the shop\n/);
  assert.equal(part.report.match(/^- Missing/gm).length, 2);
  assert.equal(part.report.match(/^- Held/gm).length, 1);
  assert.doesNotMatch(part.report, /No capture gaps/);
  const again = filmFacts({ map, report: guide(), warnings: [notice] }, film);
  assert.deepEqual([again.map.omitted, again.warnings], [missing, ['The video is missing 3 seconds of page footage.']]);
  assert.equal(again.report.match(/The video is missing/g).length, 1);
});

test('a shot counts as real when the film showed its video for half of it', () => {
  assert.equal(realShots(map, { filmed: [[0, 9000], [9000, 16000]] }), 2);
  assert.equal(realShots(map, { filmed: [[0, 4000], [11000, 16000]] }), 1);
  assert.equal(realShots(map, { filmed: [] }), 0);
});

test('a real picture that gave way to the rebuilt page is named, and is not missing', () => {
  const film = { filmed: [[0, 4000], [6000, 16000]], held: [], omitted: [], gaveWay: [[4000, 6000]] };
  const { map: out, report, warnings } = filmFacts({ map: { ...map, omitted: [], held: undefined }, report: guide({ omitted: [], held: [] }), warnings: [] }, film);
  assert.deepEqual([out.omitted, out.gaveWay, warnings], [[], [{ lane: 1, outFromMs: 4000, outToMs: 6000, srcMs: 4000 }], []]);
  assert.match(report, /^- Rebuilt page for a real picture that could not be had · lane 1 /m);
  assert.equal(realSentence(map, film), 'Real video: the shots show the real video of their tab. For 2 seconds the rebuilt page stands in for a real picture that could not be had.');
  assert.equal(realSentence(map, { ...film, filmed: [[0, 16000]], gaveWay: [] }), 'Real video: every shot shows the real video of its tab.');
  assert.match(realSentence(map, { ...film, filmed: [[0, 9000]], gaveWay: [] }), /^Real video: 1 of 2 shots/);
});
