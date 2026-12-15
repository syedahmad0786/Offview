import test from 'node:test';
import assert from 'node:assert/strict';
import { Stage } from '../extension/stage/stage.js';
import { compileEdit, outputCaptions, sourceTime } from '../extension/core/edit-list.js';
import { asideFrame } from '../extension/core/aside-display.js';
import { planFromStory, storyForPlan } from '../extension/core/walkthrough-plan.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { buildReplayOverview, buildSession } from '../extension/core/session.js';
import { buildMediaTimeline, publicTimeline } from '../extension/core/media-timeline.js';
import { configureAgent } from '../agent/install-agents.mjs';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';
import { traceFixture } from './trace-fixture.mjs';

const boards = () => timeline({
  durationMs: 18000,
  lanes: [lane(1, 'north.test', { fromMs: 200, firstPageMs: 250 }), lane(2, 'south.test', { fromMs: 7500, firstPageMs: 7600 })],
  steps: [step(180, 1, 'North', 'nav'), step(5700, 1, 'Open north'), step(6100, 1, 'North detail', 'nav'),
    step(7480, 2, 'South', 'nav'), step(12740, 2, 'Open south'), step(13150, 2, 'South detail', 'nav')],
  conversation: [
    { t: 0, role: 'person', kind: 'instruction', text: 'Compare both ferry schedules.' },
    { t: 0, text: 'I’ll check the departure boards.' },
    ...Array.from({ length: 6 }, (_, i) => ({ t: 0, kind: 'action', text: `Set up ${i}` })),
    { t: 5400, kind: 'action', text: 'Inspect the north board' },
    { t: 12450, kind: 'action', text: 'Inspect the south board' },
    { t: 12800, kind: 'action', text: 'Compare the local timetable' },
    { t: 12800, kind: 'command', text: 'print schedule' },
    { t: 14700, kind: 'output', text: '08:10 and 12:15' },
    { t: 16800, kind: 'result', text: 'Result:\nNorth unchanged.\nSouth ten minutes later.' },
  ].map(m => ({ role: 'agent', src: 'aside', task: 1, ...m })),
});

for (const fps of [15, 30]) test(`recorded task at ${fps} fps: keep both arrivals, clicks and outcomes, not a guessed tool caption`, () => {
  const tl = boards();
  const c = compileEdit({ offviewEdit: 1, cards: { task: true }, fps }, tl);
  assert.deepEqual(c.errors, []);
  const clips = c.items.filter(i => i.kind === 'clip');
  assert.ok(clips.every(i => i.tool == null));
  assert.equal(clips[0].from, 250);
  assert.equal(clips.find(i => i.lane === 2).from, 7600);
  const clicks = tl.steps.filter(s => s.kind === 'click');
  assert.deepEqual(clips.flatMap(i => clicks.filter(s => s.lane === i.lane && s.t >= i.from && s.t < i.to)), clicks);
  assert.ok(clips.every(i => sourceTime(i, i.frames - 1, fps) < i.to));
  assert.equal(c.items[0].asideThrough, 1);
  const intro = c.items[1];
  assert.equal(intro.asideThrough, 8);
  assert.equal(intro.asideBatch, 3);
  assert.equal(asideFrame(intro, 0, fps).through, 2);
  assert.equal(asideFrame(intro, intro.frames - 1, fps).through, 8);
  assert.equal(c.chat[c.items.at(-1).asideThrough - 1].intent, 'result');
  const plan = planFromStory(storyForPlan(c, { lanes: tl.lanes.map(l => ({ lane: l.lane, tabId: l.lane })), start: 10000, fps }));
  assert.equal(plan.frames, c.frames);
  const card = plan.scenes[0].notes[1];
  for (let i = 0; i < intro.frames; i++) assert.deepEqual(asideFrame(card, i, fps), asideFrame(intro, i, fps));
  assert.ok(plan.scenes.every(s => s.spans.every(p => p.tool == null)));
});

test('a short simultaneous introduction shares reading time, but long or later messages keep their own', () => {
  const tl = boards();
  tl.conversation[0].text = 'Check the north and south timetables. '.repeat(4);
  const first = () => compileEdit({ offviewEdit: 1, cards: { task: true } }, tl).items[0];
  const shared = first().frames;
  tl.conversation[1].text = 'Inspect the timetable. '.repeat(60);
  const long = first().frames;
  assert.ok(shared >= 30 && shared < long);
  tl.conversation[1].text = 'I will check.';
  tl.conversation[1].t = 100;
  tl.conversation.splice(2, 6);
  assert.equal(first().frames, long);
});

test('a single linked task, helper and unrelated title never supply a page caption', () => {
  const tl = boards();
  tl.lanes = tl.lanes.slice(0, 1);
  tl.steps = tl.steps.slice(0, 2);
  for (const helper of [false, true]) {
    if (helper) tl.conversation[9] = { ...tl.conversation[9], task: 2, actor: { id: 2, parentId: 1, kind: 'aside' } };
    const c = compileEdit({ offviewEdit: 1, cards: { task: true } }, tl);
    assert.ok(c.ok && !c.items.some(i => i.tool != null));
    assert.equal(c.chat[9].text, 'Inspect the south board');
  }
});

test('simultaneous page steps and notes caption only their own clip; manual global captions remain global', () => {
  const tl = boards();
  tl.steps = [step(1000, 1, 'North'), step(1000, 2, 'South')];
  tl.notes = [{ t: 2100, lane: 1, text: 'North only' }];
  const segments = [1, 2].map(lane => ({ from: 0, to: 4000, lane }));
  const captions = { steps: true, notes: true, items: [{ at: 3000, text: 'Both' }] };
  const c = compileEdit({ offviewEdit: 1, segments, captions }, tl);
  assert.deepEqual(outputCaptions(c).map(({ outFromMs, text }) => [outFromMs, text]),
    [[1000, 'North'], [2100, 'North only'], [3000, 'Both'], [5000, 'South'], [7000, 'Both']]);
});

test('an unavailable page and a step with no page cannot caption the only visible page', () => {
  const tl = boards();
  tl.lanes[1].viewable = false;
  tl.steps = [step(1000, 1, 'North'), step(1000, 2, 'South'), step(1000, null, 'Unbound')];
  tl.notes = [{ t: 2100, lane: 2, text: 'South only' }];
  const c = compileEdit({ offviewEdit: 1, segments: [{ from: 0, to: 4000, lane: 1 }], captions: { steps: true, notes: true } }, tl);
  assert.deepEqual(outputCaptions(c).map(c => c.text), ['North']);
});

test('a Studio cut cannot announce a future click, including a same-millisecond click on another tab', () => {
  const fields = { '.cap-t': {}, '.cap-s': {}, '.cap-n': { style: {} } };
  const stage = { mode: 'director', cutFrom: 1, mainId: 2, cutT: 2000, cap: { querySelector: key => fields[key] },
    o: { textHtml: s => s }, model: { tabs: [{ tabId: 1, name: 'North' }, { tabId: 2, name: 'South' }],
      steps: ['North', 'South'].map((target, i) => ({ ts: 2250, kind: 'click', tabId: i + 1, verb: 'Clicked', target })) } };
  const at = t => { Stage.prototype.renderCaptions.call(stage, t); return fields['.cap-t'].innerHTML; };
  assert.equal(at(2249), '');
  assert.match(at(2250), /South/);
  stage.mainId = 1;
  assert.match(at(2250), /North/);
});

test('the guide quotes the main answer once, not a helper, another task, a local path or an out-of-range answer', () => {
  const dump = traceFixture(), base = dump.session.startedAt;
  const reply = dump.steps.find(m => m.intent === 'result');
  reply.text = 'Result:\nNorth unchanged.\nSouth later. C:\\Private\\timetable.txt';
  dump.steps.push({ ...reply, ts: base + 17600, text: 'HELPER-ONLY', task: 2,
    actor: { id: 2, parentId: 1, call: 'a'.repeat(24), kind: 'aside' } });
  dump.steps.push({ ...reply, ts: base + 17800, text: 'OTHER-TASK', task: 3 });
  const model = buildSession(dump);
  const md = buildSopMarkdown(model);
  assert.match(md, /> \*\*Result:\*\* North unchanged\.\n> South later\./);
  assert.doesNotMatch(md, /Private|HELPER-ONLY|OTHER-TASK/);
  assert.doesNotMatch(buildSopMarkdown(model, { range: { from: base, to: base + 17000 } }), /North unchanged/);
  assert.doesNotMatch(buildSopMarkdown(model, { chat: false }), /North unchanged/);
  dump.session.startedBy = { agent: 'aside', via: 'page' };
  dump.steps = dump.steps.filter(m => m.role !== 'person' && m.intent !== 'plan');
  assert.match(buildSopMarkdown(buildSession(dump)), /> \*\*Result:\*\* North unchanged\./);
});

test('a linked task keeps progress in the movie without calling it a result when the recording ends', () => {
  const dump = traceFixture(), text = 'Comparing completion dates.';
  dump.session.startedBy = { agent: 'aside', via: 'page' };
  dump.steps = dump.steps.filter(m => m.kind !== 'chat' || m.role === 'person');
  dump.steps.push({ kind: 'chat', ts: dump.session.startedAt + 100, tabId: 0, role: 'agent', src: 'aside', task: 1, text });
  const model = buildSession(dump);
  assert.equal(model.chat.at(-1).intent, '');
  assert.doesNotMatch(buildSopMarkdown(model), /\*\*Result:\*\*/);
  const { session, chunks, tabs, steps } = dump;
  const index = { session, start: session.startedAt, end: session.endedAt, pages: chunks };
  const overview = buildReplayOverview(index, tabs, steps);
  assert.equal(overview.chat.at(-1).intent, '');
  assert.doesNotMatch(buildSopMarkdown(overview), /\*\*Result:\*\*/);
  const tl = publicTimeline(buildMediaTimeline(model), { R: { text: s => s } });
  const movie = compileEdit({ offviewEdit: 1, cards: { task: true } }, tl);
  assert.equal(movie.chat.at(-1).text, text);
  assert.ok(movie.items.some(item => item.asideThrough === movie.chat.length));
});

test('the linked guide keeps the clarification and verified answer even without another browser step', () => {
  for (const when of [1000, 12000, 13000]) {
    const dump = traceFixture(), start = dump.session.startedAt;
    dump.session.startedBy = { agent: 'aside', via: 'page' };
    const ask = dump.steps[0], answer = dump.steps.find(m => m.intent === 'result');
    answer.text = 'Result:\nVenus has none.\nMars has two.';
    dump.steps.push({ ...ask, role: 'agent', ts: start + when, intent: 'question', text: 'Include both?' },
      { ...ask, ts: start + when + 50, text: 'Yes, compare both.' },
      { ...answer, ts: start + 17400, task: 2, text: 'Result: Not our answer.' });
    const model = buildSession(dump);
    const md = buildSopMarkdown(model);
    assert.match(md, /Check the moon counts[\s\S]*Include both\?[\s\S]*Yes, compare both\.[\s\S]*> \*\*Result:\*\* Venus has none\.\n> Mars has two\./);
    assert.equal(md.match(/Yes, compare both\./g).length, 1);
    assert.equal(md.match(/\*\*Result:\*\*/g).length, 1);
    assert.doesNotMatch(md, /Not our answer/);
    assert.doesNotMatch(buildSopMarkdown(model, { range: { from: start, to: start + when - 1 } }), /Include both|Yes, compare|Mars has two/);
    assert.doesNotMatch(buildSopMarkdown(model, { chat: false }), /Include both|Yes, compare|Mars has two/);
    dump.steps.push({ ...answer, ts: dump.session.endedAt + 3000, text: 'The walkthrough is ready.' });
    const later = buildSession(dump);
    assert.match(buildSopMarkdown(later), /Mars has two\.[\s\S]*The walkthrough is ready\./);
    assert.doesNotMatch(buildSopMarkdown(later, { range: { from: start, to: dump.session.endedAt } }), /walkthrough is ready/);
    dump.session.chatHidden = true;
    assert.doesNotMatch(buildSopMarkdown(buildSession(dump)), /Include both|Yes, compare|Mars has two|walkthrough is ready/);
  }
});

test('a guide selection keeps the active task’s answer before the next request', () => {
  const dump = traceFixture(), start = dump.session.startedAt;
  dump.session.startedBy = { agent: 'aside', via: 'page' };
  const ask = dump.steps[0], answer = dump.steps.find(m => m.intent === 'result');
  answer.text = 'Result: Mars has two.';
  dump.steps.push({ ...ask, ts: start + 17500, text: 'How about Venus?' },
    { ...answer, ts: start + 17700, text: 'Result: Venus has none.' });
  const model = buildSession(dump);
  const selected = from => buildSopMarkdown(model, { range: { from: start + from, to: model.end } });
  const both = /\*\*Result:\*\* Mars has two\.[\s\S]*How about Venus\?[\s\S]*\*\*Result:\*\* Venus has none\./;
  assert.match(selected(10000), /Check the moon counts[\s\S]*Show moons[\s\S]*Mars has two\./);
  assert.match(selected(10000), both);
  assert.match(selected(17300), both);
  assert.doesNotMatch(selected(17300), /Check the moon counts|Show moons/);
  assert.doesNotMatch(selected(17301), /Check the moon counts|Mars has two/);
  assert.match(selected(17301), /How about Venus\?[\s\S]*Venus has none\./);
});

test('the generated Aside skill calls for a visible result, then Stop alone, without player setup', () => {
  const skill = configureAgent('aside', null, null);
  assert.match(skill, /Finish all substantive checks first[\s\S]*visible assistant text[\s\S]*Result:[\s\S]*separate REPL call titled exactly "Stop Offview"[\s\S]*cmd=stop&key=KEY&agent=aside&export=walkthrough/);
  assert.match(skill, /stop early, stop immediately/);
  assert.match(skill, /do not look for media utilities/);
  assert.doesNotMatch(skill, /go straight to Stop|real answer after step 7/);
});
