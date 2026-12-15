import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../extension/shared/detect.js';
import { buildSession, privateModel } from '../extension/core/session.js';
import { selectVideoModel } from '../extension/core/export-scenes.js';
import { guideCues, pictureFrame, timeNarration } from '../extension/core/narration.js';
import { exportJobKey } from '../extension/core/video-spool.js';
import { traceFixture } from './trace-fixture.mjs';

const D = globalThis.ABX.detect;
const clip = (tabId, from, to, frames, cardFrames = 0, opts = {}) => ({
  tabId, frames: frames + cardFrames, cardFrames, spans: [{ from, to, frames, ...opts }],
});
function cut(...scenes) {
  let frames = 0;
  for (const scene of scenes) { scene.outputFrame = frames; frames += scene.frames; }
  return { frames, scenes, dt: 100 };
}

test('guide on a director cut: openings trimmed to the first picture, no repeat on a revisit and no reasoning', () => {
  const m = buildSession(traceFixture());
  const t = m.start;
  const plan = cut(clip(41, t + 3100, t + 5300, 22, 30), clip(42, t + 12000, t + 18000, 60, 10), clip(41, t + 16000, t + 18000, 20));
  const cues = guideCues(m, plan, null, D, {});
  assert.deepEqual(cues.map(c => [c.text, c.frame]), [
    ['Opened Venus', 30], ['Clicked Show moons', 37], ['Opened Mars', 62], ['Clicked Show moons', 69],
  ]);
  const selected = selectVideoModel(m, [42]);
  assert.deepEqual(guideCues(selected, plan, { from: t + 10000, to: t + 18000 }, D, {}).map(c => c.text), ['Clicked Show moons']);
});

test('the bridge receives protected instructions even for revealed video, not notes, hidden tab values, inputs or trace text', () => {
  const m = buildSession(traceFixture());
  const key = D.newTypedKey(), h = D.typedHashes(key, 'CassowaryEcho');
  m.session.typed = { h };
  m.session.blurNodes = [{ tabId: 41, nodeId: 5, text: 'Orion Capsule' }];
  const step = (kind, target) => ({ ts: m.start + 4500, kind, tabId: 41, verb: 'Clicked', target });
  m.steps = [
    ...m.steps.slice(0, 2), step('click', 'Orion Capsule'),
    step('click', 'pat@example.org'), step('click', 'CassowaryEcho'), step('click', 'Borealis Secret'),
    step('note', 'Unlisted note'), step('chat', 'Hidden thoughts'), { ...step('click', 'Hidden site'), url: 'https://mail.example/' },
    { ...step('type', 'Search'), verb: 'Typed in', value: 'Never stored value' },
    ...m.steps.slice(2),
  ];
  const safe = privateModel(selectVideoModel(m, [41]), u => u.includes('mail.example'));
  const plan = cut(clip(null, m.start, m.end, 180));
  const words = opts => guideCues(safe, plan, null, D, opts).map(c => c.text).join(' | ');
  const text = words({ typed: { key, h }, terms: ['Borealis Secret'] });
  assert.doesNotMatch(text, /Orion|Capsule|pat@|Cassowary|Borealis|Hidden|Unlisted|Never stored|Mars|conventions/);
  assert.match(text, /Clicked an item/);
  assert.match(text, /Typed a value in Search/);
  assert.throws(() => words({}), /typed-text protection is unavailable/);
  m.session.typed.overflow = true;
  assert.throws(() => words({ typed: { key, h } }), /exceeded/);
});

test('natural speech holds the current frame through a tight cut, same-frame actions and a speed change', async () => {
  const plan = cut(clip(7, 0, 1000, 6, 2, { rate: 2, leadMs: 200 }), clip(8, 1000, 2000, 10, 3));
  const steps = [0, 200, 200, 1100].map((ts, i) => ({ tabId: i === 3 ? 8 : 7, ts, kind: 'click', verb: 'Clicked', target: 'option ' + i }));
  const cues = guideCues({ tabs: [], steps, start: 0 }, plan, null, D, {});
  const result = await timeNarration(plan, cues, 10, async () => 600);
  assert.deepEqual(result.timing.map(c => [c.frame, c.until]), [[3, 9], [9, 15], [15, 21], [25, 34]]);
  assert.equal(result.added, 13);
  assert.equal(plan.frames, 34);
  assert.equal(plan.scenes[1].outputFrame, 21);
  const span = plan.scenes[0].spans[0];
  const pictures = Array.from({ length: span.frames }, (_, i) => pictureFrame(span, i));
  assert.deepEqual(pictures, [0, ...Array(6).fill(1), ...Array(9).fill(2), 3, 4, 5]);
  assert.equal(pictureFrame(span, span.frames), 6);
});

test('no eligible steps fails rather than silently saving a video with no voice', () => {
  assert.throws(() => guideCues({ steps: [], tabs: [] }, cut(), null, D, {}), /no page steps/);
});

test('a narrated checkpoint cannot append another audio format or decoder configuration', async () => {
  const input = { model: buildSession(traceFixture()), job: { voice: 'local' }, cfg: { codec: 'avc1.640028' },
    plan: cut(clip(41, 0, 2000, 20)) };
  const key = (codec, bytes) => exportJobKey({ ...input, audio: {
    config: { codec, sampleRate: 48000, numberOfChannels: 1 }, description: new Uint8Array(bytes).buffer,
  } });
  const aac = await key('aac', [17, 136]);
  assert.ok(aac);
  assert.equal(await key('aac', [17, 136]), aac);
  assert.notEqual(await key('opus', [17, 136]), aac);
  assert.notEqual(await key('aac', [17, 144]), aac);
  assert.equal(await exportJobKey(input), null);
});
