// A walkthrough is no longer than its recording, however many tabs were worked in at the same time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit } from '../extension/core/edit-list.js';
import { applyDirection, directStory } from '../extension/core/story.js';
import { recordedOrder } from '../extension/core/recorded-order.js';
import { byWeight, leftCard, mostThatFit } from '../extension/core/cut-budget.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const MIN = 120000;
// n tabs open for two minutes; the agent clicks in each in turn, so that no tab has a quiet stretch
function parallel(n, { every = 300, tabs = n, chat = null } = {}) {
  const lanes = Array.from({ length: n }, (_, i) => lane(i + 1, `part${i + 1}.example`, { toMs: MIN })), steps = [];
  for (let t = 1000, i = 0; t < MIN - 1000; t += every, i++) steps.push(step(t, 1 + i % tabs, 'Clicked item ' + i));
  return timeline({ durationMs: MIN, lanes, steps, ...(chat && { conversation: chat }) });
}
const clipsOf = s => s.edit.segments.filter(x => !x.card), lanesIn = list => new Set(list.map(x => x.lane));

test('twelve tabs clicked in at the same time for two minutes: no longer than two minutes, with every tab from its start to its end', () => {
  const tl = parallel(12), s = directStory(tl), clips = clipsOf(s);
  assert.equal(s.ok, true, s.errors.join('; '));
  assert.ok(s.durationMs <= MIN && s.durationMs > MIN * .7, `${s.durationMs} ms`);
  assert.equal(lanesIn(clips).size, 12);
  for (const n of lanesIn(clips)) {
    const mine = clips.filter(c => c.lane === n), work = tl.steps.filter(x => x.lane === n);
    assert.ok(mine[0].from <= work[0].t && mine.at(-1).to > work.at(-1).t, 'its first look and its last state');
    assert.ok(mine.every((c, i) => !i || c.from >= mine[i - 1].to), 'in its own order, nothing twice');
    assert.ok(mine.every(c => c.to - c.from >= 1000), 'long enough to be seen');
  }
  assert.match(s.warnings.join(' '), /has \d+ of \d+ moments\. The task video shows the tabs together\./);
  assert.ok(!s.why.some(w => /nothing happening/.test(w.text)), 'work that is left out is not called a wait');
  assert.deepEqual(directStory(tl), s, 'the same recording gives the same cut');
});

test('more tabs than fit: some are seen well, and the picture and the answer name the others', () => {
  const s = directStory(parallel(80, { every: 200 }));
  assert.ok(s.ok && s.durationMs <= MIN, `${s.durationMs}`);
  const shown = lanesIn(clipsOf(s)), card = s.edit.segments.findLast(x => x.card).card, missing = 80 - shown.size;
  assert.ok(missing > 0 && shown.size > 10);
  assert.equal(card.title, missing + ' more tabs');
  assert.equal(s.warnings.join(' ').match(/lane \d+ \(/g).length, missing);
});

test('work that already fits, a cut that keeps everything and an order given clip by clip stay as they are', () => {
  const calm = timeline({ durationMs: MIN, lanes: [lane(1, 'a.example', { toMs: MIN }), lane(2, 'b.example', { toMs: MIN })], steps: [step(5000, 1, 'Clicked A'), step(5500, 2, 'Clicked B')] });
  assert.ok(!directStory(calm).warnings.length);
  const tl = parallel(12), kept = directStory(tl, { waits: 'keep' });
  assert.ok(kept.durationMs > 10 * MIN);
  const own = applyDirection({ offviewDirection: 1, sequence: directStory(tl).beats.map(b => b.id) }, tl);
  assert.ok(own.durationMs > 10 * MIN && !own.warnings.some(w => /moments/.test(w)));
  const dropped = applyDirection({ offviewDirection: 1, drop: [3] }, tl);
  assert.ok(dropped.ok && dropped.durationMs <= MIN && !lanesIn(clipsOf(dropped)).has(3));
});

const talk = n => Array.from({ length: n }, (_, i) => ({ t: Math.round(i * (MIN - 2000) / n), lane: 13, role: i ? 'agent' : 'person', kind: i ? i === n - 1 ? 'result' : 'reply' : 'instruction', src: 'aside', task: 1, text: `Message ${i}: ` + 'the next part of the list is open and I look at it. '.repeat(2) }));
test('the same with a conversation: no longer than the recording, every message in its order, the answer last', () => {
  const chat = talk(30), tl = parallel(12, { chat });
  const c = compileEdit({ offviewEdit: 1, cards: { task: true } }, tl);
  assert.equal(c.ok, true, c.errors.join('; '));
  assert.ok(c.durationMs <= MIN, `${c.durationMs}`);
  const cards = c.items.filter(i => i.kind === 'card' && i.asideThrough != null);
  let read = 0;
  for (const x of cards) { assert.equal(x.asideFrom, read); read = x.asideThrough; }
  assert.equal(read, 30, 'no message is lost');
  assert.equal(cards[0].asideThrough, 1, 'the request stands alone');
  assert.equal(new Set(c.items.filter(i => i.kind === 'clip').map(i => i.lane)).size, 12);
  assert.match(c.warnings.join(' '), /moments/);
  const short = recordedOrder(parallel(2, { every: 30000 }), chat.slice(0, 3));
  assert.equal(short.note, undefined, 'what fits is as before');
});

test('a conversation that is only a little too long keeps its reading time', () => {
  for (const [minutes, count, letters, tabs] of [[2, 20, 150, 1], [5, 60, 150, 1], [10, 100, 200, 3], [30, 300, 300, 4]]) {
    const end = minutes * 60000, name = `${minutes} min, ${count} messages`;
    const lanes = Array.from({ length: tabs }, (_, i) => lane(i + 1, `part${i + 1}.example`, { toMs: end }));
    const conversation = Array.from({ length: count }, (_, i) => ({ t: Math.round(i * (end - 2000) / count), lane: 9, role: i ? 'agent' : 'person', kind: i ? i === count - 1 ? 'result' : 'reply' : 'instruction', src: 'aside', task: 1, text: `${i} `.padEnd(letters, 'some words ') }));
    const c = compileEdit({ offviewEdit: 1, cards: { task: true } }, timeline({ durationMs: end, lanes, steps: lanes.map((l, i) => step(5000 + i * 9000, l.lane, 'Clicked')), conversation }));
    assert.equal(c.ok, true, c.errors.join('; '));
    assert.ok(c.durationMs <= end && c.durationMs > end * .85, `${name}: ${c.durationMs}, the time is used`);
    const cards = c.items.filter(i => i.kind === 'card' && i.asideThrough != null), alone = cards.filter(i => i.asideThrough - i.asideFrom === 1 && i.frames / c.fps >= 3);
    assert.ok(alone.length > count * .5, `${name}: ${alone.length} of ${count} stand alone and long enough`);
    assert.ok(cards.every(i => i.asideThrough - i.asideFrom <= 4), `${name}: a few in a row, not a wall of words`);
    assert.deepEqual(cards.map(i => i.asideFrom), [0, ...cards.slice(0, -1).map(i => i.asideThrough)]);
  }
});

test('a long recording with many busy tabs is one whole walkthrough, inside what one video holds', () => {
  const HOUR = 3600000, lanes = Array.from({ length: 12 }, (_, i) => lane(i + 1, `part${i + 1}.example`, { toMs: HOUR })), steps = [];
  for (let t = 1000, i = 0; t < HOUR - 1000; t += 2000, i++) steps.push(step(t, 1 + i % 12, 'Clicked item ' + i));
  for (const conversation of [null, talk(30)]) {
    const tl = timeline({ durationMs: HOUR, lanes, steps, ...(conversation && { conversation }) });
    const s = conversation ? compileEdit({ offviewEdit: 1, cards: { task: true } }, tl) : directStory(tl);
    assert.equal(s.ok, true, s.errors.join('; '));
    assert.equal(s.partial, undefined);
    assert.ok(s.durationMs <= 1800000, `${s.durationMs}`);
  }
});

test('a tab ticked by hand comes first when not every tab fits', () => {
  const tl = parallel(80, { every: 200 }), shown = lanesIn(clipsOf(directStory(tl))), missing = tl.lanes.map(l => l.lane).filter(n => !shown.has(n)).slice(0, 3);
  assert.equal(missing.length, 3);
  assert.deepEqual(missing.filter(n => !lanesIn(clipsOf(directStory({ ...tl, keep: missing }))).has(n)), []);
});

test('of every tab its last state, its first look, then the middle; tabs that were worked in first', () => {
  const shots = [1, 1, 1, 1, 1, 2, 2].map((n, i) => ({ lane: n, i }));
  assert.deepEqual(byWeight(shots, new Set([2])).map(s => s.i), [6, 5, 4, 0, 2, 1, 3]);
  for (const k of [0, 1, 7]) assert.equal(mostThatFit(7, n => n <= k), k);
  assert.deepEqual(leftCard([1, 2, 3, 4, 5, 6].map(n => ({ site: n + '.example' }))), { title: '6 more tabs', text: '1.example, 2.example, 3.example, 4.example and 2 more', ms: 2500 });
});
