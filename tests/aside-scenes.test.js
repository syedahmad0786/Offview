import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directStory } from '../extension/core/story.js';
import { compileEdit } from '../extension/core/edit-list.js';
import { chatOf } from '../extension/core/conversation.js';
import { buildScenePlan } from '../extension/core/export-scenes.js';
import { storyForPlan, planFromStory } from '../extension/core/walkthrough-plan.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

test('a repeated Aside request is the title once, while an independent Task note remains in the cut', () => {
  const tl = timeline({ lanes: [lane(1, 'shop.test')], steps: [step(3000, 1, 'Review')],
    notes: [{ t: 300, title: 'Task', text: 'Check the orders' }],
    conversation: [{ role: 'person', t: 100, text: 'Check  the orders', src: 'aside' }, { role: 'agent', t: 6000, text: 'Done', src: 'aside' }] });
  const story = directStory(tl);
  assert.deepEqual(story.errors, []);
  assert.equal(story.titleNote, 300);
  assert.deepEqual(compileEdit(story.edit, tl).items.map(it => it.title || it.kind), ['Check the orders', 'clip', 'Aside task']);
  tl.notes[0].text = 'Check shipping dates too';
  assert.deepEqual(compileEdit(directStory(tl).edit, tl).items.map(it => it.title || it.kind), ['Aside task', 'Task', 'clip', 'Aside task']);
});

test('Aside cuts preserve chapter and result cards and captions with chat on or off', () => {
  const tl = timeline({
    lanes: [lane(1, 'shop.test')], steps: [step(2000, 1, 'Review'), step(8000, 1, 'Submit')],
    notes: [{ t: 2200, text: 'Look here' }, { t: 6000, title: 'Approval', text: 'Review together' }, { t: 9400, title: 'Result', text: 'Two sent' }],
    marks: [{ t: 8100, lane: 1, label: 'Signed' }],
    conversation: [{ role: 'person', t: 100, text: 'Review orders', src: 'aside' }, { role: 'agent', t: 9900, text: 'Done', src: 'aside' }],
  });
  for (const chatInVideo of [true, false]) {
    const story = directStory({ ...tl, chatInVideo });
    assert.deepEqual(story.errors, []);
    const cards = story.edit.segments.filter(s => s.card).map(s => s.card.title);
    assert.deepEqual(cards, chatInVideo ? ['Aside task', 'Approval', 'Result', 'Aside task'] : ['Approval', 'Result']);
    assert.deepEqual(story.edit.captions.items.map(c => c.text), ['Look here', 'Signed']);
  }
});

test('Aside full recording yields to screen focus, then returns after back and marker expiry', () => {
  const screenSteps = [{ ts: 5000, tabId: -1, kind: 'away' }, { ts: 8000, tabId: -1, kind: 'back' }, { ts: 10000, tabId: -1, kind: 'marker' }];
  const model = { start: 0, end: 20000, playStart: 0, act: [], screenSteps, steps: [{ ts: 0, tabId: 3, kind: 'click' }, ...screenSteps],
    tabs: [{ tabId: 3, events: [], navs: [], url: 'https://shop.test/' }, { tabId: -1, kind: 'screen', screen: {}, navs: [] }],
    chat: [{ role: 'person', ts: 0, src: 'aside', text: 'Review' }] };
  const plan = buildScenePlan(model, { range: { from: 0, to: model.end } });
  assert.deepEqual(plan.scenes.map(s => s.tabId), [3, -1, 3, -1, 3]);
});

test('a stored plan immediately echoed as a reply shows once, without joining masked words or different tasks', () => {
  const plan = { role: 'agent', kind: 'chat', ts: 11000, intent: 'plan', text: 'Check the orders' };
  const echo = { ...plan, intent: '', ts: 11500, text: 'Check  the orders' };
  assert.deepEqual(chatOf([plan, echo]).map(m => m.intent), ['plan']);
  assert.equal(chatOf([{ ...plan, task: 1 }, { ...echo, task: 2 }]).length, 2);
  assert.equal(chatOf([plan, echo].map(m => ({ ...m, text: 'Send [email]' }))).length, 2);
});

test('Aside scenes preserve a single page beat, keep the closing answer and carry times rather than words', () => {
  const tl = timeline({ lanes: [lane(1, 'shop.test')], steps: [step(2000, 1, 'Review'), step(4400, 1, 'Submit')] });
  tl.conversation = [
    { role: 'person', t: 100, text: 'Open the shop' },
    { role: 'agent', t: 3000, text: 'Reviewing orders' },
    { role: 'agent', t: 3200, text: 'Used repl', kind: 'action' },
    { role: 'agent', t: 5100, text: 'Orders approved' },
  ].map(m => ({ ...m, src: 'aside' }));
  const story = directStory(tl);
  assert.deepEqual(story.errors, []);
  const c = compileEdit(story.edit, tl);
  assert.deepEqual(c.items.map(i => i.asideAt ?? [i.from, i.to]), [100, [1300, 5900], 3000, 5100]);
  const plan = planFromStory(storyForPlan(c, { lanes: [{ lane: 1, tabId: 2 }], start: 100000, fps: c.fps }));
  assert.deepEqual(plan.scenes.flatMap(s => s.notes.map(n => n.asideAt)), [100100, 103000, 105100]);
  assert.equal(c.frames, plan.frames);
  assert.doesNotMatch(JSON.stringify([story.edit, plan]), /shop|Reviewing|approved/);
  const off = directStory({ ...tl, chatInVideo: false });
  assert.ok(off.ok && off.edit.segments.every(s => !s.card));
});

test('a linked task opens on the request and closes on real speech, never tool lines or posted counts', () => {
  const tl = timeline({ lanes: [lane(1, 'venus.test'), lane(2, 'mars.test')], steps: [step(3000, 1, 'Show'), step(9000, 2, 'Show')],
    notes: [{ t: 9800, title: 'Result', text: 'Counts' }],
    conversation: [
      { t: 150, kind: 'action', task: 1, text: 'Used repl' },
      { t: 500, role: 'person', text: 'Compare moons' },
      { t: 2700, kind: 'action', task: 1, text: 'Used repl' },
      { t: 4500, task: 1, text: 'Venus has none.' },
      { t: 8700, kind: 'action', task: 1, text: 'Used repl' },
      { t: 9700, kind: 'result', text: 'Counts' },
    ].map(m => ({ role: 'agent', src: 'aside', ...m })) });
  const cut = () => compileEdit(directStory(tl).edit, tl).items.map(i => i.asideAt ?? [i.from, i.to]);
  assert.deepEqual(cut(), [500, [2300, 4500], 4500, [8300, 10500], 4500]);
  tl.conversation.push({ role: 'agent', src: 'aside', t: 11200, task: 1, kind: 'result', text: 'Here is the video.' });
  assert.deepEqual(cut(), [500, [2300, 4500], 4500, [8300, 10500], 11200]);
  assert.deepEqual(compileEdit(directStory(tl).edit, tl).chat.map(m => m.text), ['Compare moons', 'Venus has none.', 'Here is the video.']);
});
