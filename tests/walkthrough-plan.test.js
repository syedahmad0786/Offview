// One walkthrough: the director's cut as the scene plan Studio's renderers play. The plan has the cut's
// clips and cards in its order, with the same number of frames each, at any frame rate and speed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directStory } from '../extension/core/story.js';
import { compileEdit } from '../extension/core/edit-list.js';
import { cutSummary, cutNote, checkCutSummary } from '../extension/core/export-cut.js';
import { lengthLine } from '../extension/core/export-length.js';
import { atSpeed, storyForPlan, planFromStory, planOutline, scenePlanOf, storyApplies, ownCard, storyAsk, storyTabs, wantsStory, withStory } from '../extension/core/walkthrough-plan.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const START = 1_700_000_000_000;
// two tabs: the shop works, waits 25 s while its page fills, works again; the supplier works meanwhile; a note and
// a conversation give cards before, between and after the clips
function recording() {
  const tl = timeline({ durationMs: 60000,
    lanes: [lane(1, 'shop.example'), lane(2, 'supplier.example'), { ...lane(3, 'Conversation', { viewable: false, flags: ['conversation'] }), kind: 'conversation' }],
    steps: [step(2000, 1, 'Clicked Search'), step(30000, 1, 'Clicked Open'), step(40000, 2, 'Clicked Quote'), step(50000, 1, 'Clicked Save')],
    notes: [{ t: 500, lane: 1, title: 'Task', text: 'Order the parts' }, { t: 35000, lane: 1, title: 'Supplier', text: 'Ask for the quote' }],
    conversation: [{ t: 300, lane: 3, role: 'person', kind: 'instruction', text: 'Order the parts and tell me the price.' }, { t: 58000, lane: 3, role: 'agent', kind: 'result', text: 'Ordered: 412.50.' }],
    changing: [{ lane: 1, fromMs: 5000, toMs: 25000 }] });
  for (const l of tl.lanes) l.toMs = 60000;
  return tl;
}
const LANES = [{ lane: 1, tabId: 51, site: 'shop.example' }, { lane: 2, tabId: 52, site: 'supplier.example' }, { lane: 3, tabId: null, site: 'Conversation' }];
function storyAt(fps, speed = 1) {
  const tl = recording(), s = directStory(tl);
  assert.equal(s.ok, true, s.errors.join('; '));
  const c = compileEdit(atSpeed({ ...s.edit, fps }, speed), tl);
  assert.equal(c.ok, true, c.errors.join('; '));
  const at = new Map(s.messages.map((m) => [m.id, m.t]));
  const sources = c.items.map((it) => (it.kind !== 'card' ? null : it.role === 'title' ? (s.titleNote != null ? { note: s.titleNote } : null)
    : s.shots[it.seg]?.message ? { message: at.get(s.shots[it.seg].message) } : s.shots[it.seg]?.note != null ? { note: s.shots[it.seg].note } : null));
  return { c, s, story: storyForPlan(c, { lanes: LANES, start: START, fps, speed, sources }) };
}

test('the plan plays the director\'s cut: the same clips and cards, in its order, for the same frames', () => {
  for (const fps of [15, 30]) {
    const { c, story } = storyAt(fps);
    assert.doesNotThrow(() => structuredClone(story), 'the story travels in an export job');
    const plan = planFromStory(story, { range: { from: START, to: START + 60000 } });
    assert.equal(plan.frames, c.frames, fps + ' fps: the video is as long, to the frame');
    assert.equal(plan.dt, 1000 / fps);
    const outline = planOutline(plan, fps);
    assert.equal(outline.durationMs, c.durationMs);
    assert.deepEqual(outline.items.map((x) => (x.card ? ['card', x.card, x.frames] : ['clip', x.tabId, x.fromMs - START, x.toMs - START, x.frames])),
      c.items.map((it) => (it.kind === 'card' ? ['card', it.title, it.frames] : ['clip', it.lane === 1 ? 51 : 52, it.from, it.to, it.frames])));
    // every frame of the plan shows the recording time the agent's renderer shows for that frame
    let frame = 0;
    for (const sc of plan.scenes) {
      assert.equal(sc.outputFrame, frame);
      frame += sc.cardFrames;
      for (const p of sc.spans) {
        const it = c.items.find((x) => x.kind === 'clip' && x.outFrame === frame);
        assert.ok(it, 'a clip starts at frame ' + frame);
        for (const k of [0, 1, p.frames - 1]) assert.ok(Math.abs((p.from + k * plan.dt * (p.rate || 1)) - (START + it.from + k * it.speed * 1000 / fps)) < 1e-6);
        frame += p.frames;
      }
      assert.equal(sc.frames, sc.cardFrames + sc.spans.reduce((n, p) => n + p.frames, 0));
    }
    assert.equal(frame, plan.frames);
  }
});

test('cards lead the scene of the clip after them, the closing card is a scene of its own, and each says where its words came from', () => {
  const { story } = storyAt(15);
  const plan = planFromStory(story, { range: { from: START, to: START + 60000 } });
  assert.deepEqual(plan.scenes.map((s) => [s.tabId, (s.notes || []).map((n) => n.title), s.spans.length]), [
    [51, ['Order the parts', 'The request'], 3], [52, ['Supplier'], 1], [51, [], 1], [51, ['Result'], 0]]);
  assert.deepEqual(plan.scenes[0].notes.map((n) => [n.label, n.src]), [['Recording', { note: 500 }], ['Conversation', { message: 300 }]]);
  assert.deepEqual(plan.scenes[1].notes[0].src, { note: 35000 });
  assert.deepEqual(plan.scenes.at(-1).notes[0].src, { message: 58000 });
  assert.equal(plan.scenes.at(-1).at, plan.scenes.at(-2).spans.at(-1).to, 'the closing card stands on the last page shown');
  assert.equal(plan.scenes.at(-1).frames, plan.scenes.at(-1).cardFrames);
  // the wait where the page changes is one fast span of the shop's scene
  assert.deepEqual(plan.scenes[0].spans.map((p) => [p.from - START, p.to - START, p.rate || 1]), [[1300, 3500, 1], [4500, 26000, 8], [29300, 31500, 1]]);
});

test('what the cut did, as the length line and an agent\'s note say it', () => {
  const { story, c } = storyAt(15);
  const range = { from: START, to: START + 60000 };
  const plan = planFromStory(story, { range });
  const s = cutSummary(plan, range, { cut: 'walkthrough', fps: 15, speed: 1 });
  assert.equal(s.videoMs, c.durationMs);
  assert.equal(s.shortenedMs, 21500, 'the stretch of the wait that changes, played faster');
  assert.equal(s.shortenedToMs, Math.round(Math.round(21500 / 8 * 15 / 1000) * 1000 / 15));
  assert.equal(s.cardsMs, Math.round(c.items.filter((i) => i.kind === 'card').reduce((n, i) => n + i.frames, 0) * 1000 / 15));
  const shown = c.items.filter((i) => i.kind === 'clip').reduce((n, i) => n + i.to - i.from, 0);
  assert.equal(s.skippedMs, 60000 - shown, 'the recording time no clip shows');
  assert.equal(s.failedMs, 0);
});

test('speed: every clip plays faster, cards keep their time', () => {
  const one = storyAt(15), two = storyAt(15, 2);
  const cards = (c) => c.items.filter((i) => i.kind === 'card').map((i) => i.frames);
  assert.deepEqual(cards(two.c), cards(one.c));
  assert.deepEqual(two.c.items.filter((i) => i.kind === 'clip').map((i) => i.speed), one.c.items.filter((i) => i.kind === 'clip').map((i) => i.speed * 2));
  const plan = planFromStory(two.story);
  assert.equal(plan.dt, 1000 / 15 * 2);
  assert.equal(plan.frames, two.c.frames);
  assert.deepEqual(plan.scenes[0].spans.map((p) => p.rate || 1), [1, 8, 1], 'a wait keeps its rate over the chosen speed');
  assert.equal(atSpeed(one.s.edit, 1), one.s.edit);
  assert.equal(atSpeed({ offviewEdit: 1, segments: [{ from: 0, to: 9, lane: 1, speed: 16 }] }, 4).segments[0].speed, 20, 'never past the edit list\'s limit');
});

test('the story is used for Walkthrough in the one-lane layout only', () => {
  const { story } = storyAt(15);
  const job = { skip: true, layout: 'director', story, fps: 15, speed: 1, range: { from: START, to: START + 60000 } };
  assert.equal(storyApplies(job), true);
  assert.equal(scenePlanOf(null, job).story, true);
  for (const other of [{ ...job, skip: false }, { ...job, layout: 'grid' }, { ...job, story: null }]) assert.equal(storyApplies(other), false);
  const model = { tabs: [], steps: [], act: [], start: START, end: START + 60000 };
  assert.deepEqual(scenePlanOf(model, { ...job, story: null, tabIds: [] }).scenes, [], 'without a story it is Studio\'s own plan');
});

test('a job asks for the walkthrough only as Length Walkthrough, one tab at a time, with its notes and no title card per scene', () => {
  const job = { kind: 'video', skip: true, layout: 'director', notes: true, includeFailed: false, titleCard: false, fps: 30, speed: 2, left: [52, 9, 52] };
  assert.equal(wantsStory(job), true);
  for (const other of [{ ...job, skip: false }, { ...job, layout: 'grid' }, { ...job, notes: false }, { ...job, includeFailed: true }, { ...job, titleCard: true }, { ...job, kind: 'sop' }, null]) assert.equal(wantsStory(other), false);
  assert.deepEqual(storyAsk({ ...job, kept: [77, 51, 77] }), { fps: 30, speed: 2, hidden: [9, 52], keep: [51, 77] });
  assert.deepEqual(storyAsk({ fps: 24, speed: 3 }), { fps: 15, speed: 1, hidden: [], keep: [] }, 'only the rates and speeds an export has');
});

test('a job with its story shows the story\'s tabs, and the line says where they differ from the tabs chosen', () => {
  const { story } = storyAt(15);
  const job = withStory({ skip: true, layout: 'director', tabIds: [51, 77] }, story);
  assert.deepEqual(job.tabIds, [51, 52], 'the tabs the clips show, in lane order');
  assert.equal(withStory(job, null), job);
  assert.deepEqual(storyTabs(job, [51, 77]), { also: 1, without: 1, cannot: 0 });
  assert.deepEqual(storyTabs({ ...job, kept: [77] }, [51, 77]), { also: 1, without: 0, cannot: 1 }, 'a tab ticked by hand that is not shown has no page to show');
  assert.deepEqual(storyTabs({ tabIds: [51] }, [51, 77]), { also: 0, without: 0, cannot: 0 }, 'Studio\'s own cut shows the tabs chosen');
  const range = { from: START, to: START + 60000 };
  const s = cutSummary(planFromStory(story, { range }), range, { cut: 'walkthrough', fps: 15, speed: 1 });
  assert.equal(s.story, true);
  assert.match(lengthLine(s, 'walkthrough', { also: 1, without: 1 }).detail, /; also shows 1 tab that was only read, leaves out 1 tab with nothing new \(tick it again to show it\)$/);
  assert.match(lengthLine(s, 'walkthrough', { also: 0, without: 2, cannot: 1 }).detail, /; leaves out 2 tabs with nothing new \(tick one again to show it\), cannot show 1 ticked tab: no page to show \(blank or failed to load\)$/);
  // Studio's simple cut in place of the directed walkthrough says so, in plain words
  const simple = { ...s }; delete simple.story;
  assert.match(lengthLine(simple, 'walkthrough', null, 'long').detail, /^This recording is too long for the directed walkthrough, so this is the simple cut: every action; /);
  assert.match(lengthLine(simple, 'walkthrough', null, 'none').detail, /^The directed walkthrough could not be made for this recording, so this is the simple cut: every action; /);
  assert.match(lengthLine(simple, 'walkthrough').detail, /^Every action; /);
  assert.match(lengthLine(s, 'walkthrough', null, 'long').detail, /^Every action; /, 'the directed walkthrough never says it');
  assert.doesNotMatch(lengthLine(s, 'walkthrough', { also: 0, without: 0 }).detail, /also shows|leaves out/);
  assert.match(cutNote(s), /^Walkthrough: 0:\d\d of video from 1:00 of recording\. 0:21 of waiting while pages changed plays faster, in 0:02\. 0:\d\d was left out by the walkthrough \(waiting where no page changed, all but the last two minutes of a longer wait, all but a short look at tabs that were only read, and tabs that showed nothing new\)\./);
  assert.equal(checkCutSummary(s).story, true, 'the worker keeps which cut the numbers are of');
  assert.equal('story' in checkCutSummary({ ...s, story: 'yes' }), false);
});

test('the protected text renderer plans the same clips without the cards', () => {
  const { story, c } = storyAt(15);
  const plan = scenePlanOf(null, { skip: true, layout: 'director', story, notes: false });
  assert.equal(plan.scenes.every((s) => !s.cardFrames && !s.notes && s.spans.length), true);
  assert.equal(plan.frames, c.items.filter((i) => i.kind === 'clip').reduce((n, i) => n + i.frames, 0));
});

test('an export without blur draws the person\'s own words in the same card; nothing is timed from them', () => {
  const { story } = storyAt(15);
  for (const [i, src] of [[0, { note: 500, as: 'title' }], [2, { note: 35000, as: 'both' }]]) story.items.filter((x) => x.kind === 'card')[i].src = src;
  const plan = planFromStory(story);
  const long = 'Ask dana.finch@example.test for the quote. ' + 'Then compare it with the last one and write the difference down. '.repeat(10);
  const model = { start: START, end: START + 60000,
    steps: [{ kind: 'note', ts: START + 500, target: 'Task', text: 'Order the parts for Dana Finch' }, { kind: 'note', ts: START + 35000.4, target: 'Supplier: Finch & Co', text: long }, { kind: 'click', ts: START + 35000 }],
    chat: [{ ts: START + 300, role: 'person', text: 'Order the parts and tell\n me the price, dana.finch@example.test.' }, { ts: START + 90000, role: 'agent', text: 'Ordered: 412.50.' }] };
  const [title, request] = plan.scenes[0].notes, chapter = plan.scenes[1].notes[0], result = plan.scenes.at(-1).notes[0];
  assert.deepEqual(ownCard(title, model, START), { title: 'Order the parts for Dana Finch', text: title.text });
  assert.deepEqual(ownCard(request, model, START), { title: 'The request', text: 'Order the parts and tell me the price, dana.finch@example.test.' });
  const own = ownCard(chapter, model, START);
  assert.equal(own.title, 'Supplier: Finch & Co');
  assert.ok(own.text.length <= 400 && /[.…]$/.test(own.text) && own.text.startsWith('Ask dana.finch@example.test'), 'cut to the card\'s limit at a sentence or a word');
  // the agent's last answer came after the recording's last moment: the timeline holds it at the end
  assert.deepEqual(ownCard(result, { ...model, chat: [model.chat[0], { ...model.chat[1], ts: START + 58000 }] }, START), { title: 'Result', text: 'Ordered: 412.50.' });
  assert.equal(ownCard({ ...result, src: { message: 60000 } }, model, START).text, 'Ordered: 412.50.');
  // the agent's own words are drawn as the blurred card has them: no Markdown marks, a list's items apart
  const marked = { ...model, chat: [{ ...model.chat[0], text: 'Order **two**\n- of each' }, { ...model.chat[1], ts: START + 58000, text: '**Ordered: 412.50.**\n\n- Parts: `A7`\n- [Receipt](https://shop.example.test/r/1)' }] };
  assert.equal(ownCard(result, marked, START).text, 'Ordered: 412.50. • Parts: A7 • Receipt');
  assert.equal(ownCard(request, marked, START).text, 'Order **two** - of each', 'what the person wrote stays as typed');
  // the opening card (the recording's name with the request under it): both lines as the recording has them
  const opening = { role: 'title', title: 'Order parts for [name]', text: 'Order the parts and tell me the price, [email].', src: { message: 300, as: 'subtitle' } };
  assert.deepEqual(ownCard(opening, { ...model, session: { name: ' Order parts for Dana Finch ' } }, START), { title: 'Order parts for Dana Finch', text: 'Order the parts and tell me the price, dana.finch@example.test.' });
  assert.equal(ownCard(opening, model, START).title, opening.title, 'a model without the name keeps the card\'s title');
  // the person hid the conversation's words, and the name repeats the request: the card's title was hidden with them
  // and an export without blur does not put the name back
  const hiddenModel = { ...model, chat: model.chat.map((c) => ({ ...c, text: '[hidden]' })), session: { name: 'Order the parts and tell me the price, dana.finch@example.test.' } };
  assert.deepEqual(ownCard({ ...opening, title: '[hidden]', text: '[hidden]' }, hiddenModel, START), { title: '[hidden]', text: '[hidden]' });
  assert.equal(ownCard({ ...opening, text: '[hidden]' }, { ...hiddenModel, session: { name: 'Parts for March' } }, START).title, 'Parts for March', 'a name that says nothing of the conversation is shown');
  // no source, or none in this model: the card keeps the text it was written with
  assert.equal(ownCard({ title: 'x', text: 'y' }, model, START), null);
  assert.equal(ownCard({ ...chapter, src: { note: 36000, as: 'both' } }, model, START), null);
  assert.equal(ownCard(result, { ...model, chat: [] }, START), null);
  assert.deepEqual(plan.scenes.map((s) => s.cardFrames), planFromStory(storyAt(15).story).scenes.map((s) => s.cardFrames));
});
