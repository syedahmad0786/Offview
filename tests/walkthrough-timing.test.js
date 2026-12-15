import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit, sourceTime } from '../extension/core/edit-list.js';
import { asideFrame } from '../extension/core/aside-display.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const ask = 'Record this: compare the three local park towers, find out which one was built most recently and tell me its height and opening year. Keep the source page open and close the other two tabs for me.';
const intro = 'I will look at the local board first, compare the dates, then open the record and verify the height and the opening year for you.';
const titles = ['Check nearby sources', 'Read the task notes', 'Verify the site index', 'Read the schedule', 'Open the local bulletin'];
const task = (rows) => rows.map(m => ({ t: 0, src: 'aside', task: 1, role: 'agent', ...m }));
const opening = (question, reply) => task([
  { role: 'person', kind: 'instruction', text: question }, { text: reply },
  ...titles.map(text => ({ kind: 'action', text })),
]);
const movie = (conversation, extra = {}, fps = 15) => {
  const tl = timeline({ lanes: [lane(1, 'park.test')], steps: [step(0, 1, 'Open', 'nav')], changing: [], conversation, ...extra });
  const c = compileEdit({ offviewEdit: 1, cards: { task: true }, fps }, tl);
  assert.deepEqual(c.errors, []);
  return c;
};

for (const fps of [15, 30]) {
  test(`a wrapped opening shares the reading view without rushing its titles at ${fps} fps`, () => {
    const rows = opening(ask, intro);
    const c = movie(rows, {}, fps);
    const [request, reply, page] = c.items;
    assert.deepEqual(c.chat.map(m => m.text), rows.map(m => m.text));
    assert.equal(request.asideThrough, 1);
    assert.ok(request.frames >= 2 * fps);
    assert.equal(asideFrame(reply, 0, fps).through, 2);
    assert.equal(asideFrame(reply, reply.frames - 2 * fps, fps).through, 4);
    assert.equal(asideFrame(reply, reply.frames - fps, fps).through, 7);
    assert.ok(reply.frames >= 6 * fps);
    assert.equal(page.lane, 1);
    assert.ok(page.outFrame < 9 * fps);
    const longer = movie(opening(ask + ' OK?', intro + ' I will also compare nearby parks.'), {}, fps);
    assert.ok(longer.items[2].outFrame < 10 * fps);
  });

  test(`short scroll after a result keeps its lane, motion and last in-range sample at ${fps} fps`, () => {
    for (const [gap, tail] of [[21, 252], [14, 272]]) {
      const t = 10000, end = t + tail;
      const chat = task([{ t, kind: 'result', text: 'Result: ' + 'All done. '.repeat(24) }]);
      const c = movie(chat, { durationMs: end, lanes: [lane(1, 'forum.test'), lane(2, 'notes.test')],
        steps: [step(0, 1, 'Open', 'nav'), step(4000, 2, 'Check notes'), step(t + gap, 1, 'Scroll', 'scroll')],
        gestures: [{ lane: 1, t: t + gap }] }, fps);
      assert.deepEqual(c.items.map(i => i.lane || i.kind), [1, 2, 'card', 1]);
      const [reply, last] = c.items.slice(-2);
      assert.equal(reply.frames, 8 * fps);
      assert.deepEqual([last.from, last.to, last.speed], [t, end, 1]);
      const times = Array.from({ length: last.frames }, (_, i) => sourceTime(last, i, fps));
      assert.equal(times[0], t);
      assert.ok(times[1] >= t + gap && times[1] < end - 1);
      assert.equal(times.at(-1), end - 1);
      assert.ok(last.frames >= fps / 2 && last.frames < fps);
    }
  });
}

test('a tall request, deliberate line breaks and a later introduction retain independent reading time', () => {
  for (const rows of [opening(ask.repeat(3), intro), opening(ask, 'First.\nThen check the dates.'), opening(ask, intro.repeat(4)),
    opening(('W'.repeat(16) + ' ').repeat(13), 'Check the dates.'),
    task([{ role: 'person', text: ask }, { t: 1, text: intro }]), task([{ role: 'person', text: ask }, { kind: 'question', text: intro }])]) {
    const [request] = movie(rows).items;
    assert.ok(request.frames >= 109);
  }
});

test('short messages still get two seconds each, and titles that displace the intro get separate time', () => {
  const small = movie(opening('Check it.', 'On it.'));
  assert.deepEqual(small.items.slice(0, 2).map(i => i.frames), [30, 60]);
  const rows = opening(ask, intro);
  rows[2].text = 'Verify the source of each opening date. '.repeat(10);
  const [, reply] = movie(rows).items;
  assert.equal(reply.frames, 107);
  assert.equal(movie(rows, { lanes: [], steps: [] }).items[0].frames, 109);
});

test('clicks, changed pages, unresolved work and ambiguous gestures keep their full lead and hold', () => {
  const result = task([{ t: 5000, kind: 'result', text: 'Result: Checked.' }]);
  const scroll = step(5020, 1, 'Read', 'scroll'), click = step(5020, 1, 'Confirm');
  for (const extra of [
    { steps: [click] }, { steps: [scroll, click] }, { steps: [click, scroll] },
    { changing: [{ lane: 1, fromMs: 5110, toMs: 5110 }] },
    { conversation: task([{ t: 5000, text: 'Checking another page.' }]) },
    { gestures: [{ lane: 1, t: 5080 }] }, { steps: [], gestures: [{ lane: 1, t: 5020 }] },
    { changing: undefined }, { steps: [step(5020, 1, 'New page', 'nav')] },
    { steps: [step(5020, 2, 'First view', 'scroll')] },
  ]) {
    const c = movie(result, { durationMs: 5250, lanes: [lane(1, 'park.test'), lane(2, 'new.test')],
      ...extra, steps: [step(0, 1, 'Open', 'nav'), ...(extra.steps || [scroll])] });
    const last = c.items.at(-1);
    assert.ok(last.frames >= 33);
    assert.equal(sourceTime(last, last.frames - 1, c.fps), 5249);
  }
  assert.equal(movie(result).items.at(-1).kind, 'card');
});
