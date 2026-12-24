import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { directStory, storyboard, applyDirection, checkDirection, directionOf, storyTrack, STORY, DIRECTION_SCHEMA, DIRECTION_EXAMPLE } from '../extension/core/story.js';
import { compileEdit, normalizeEdit, EDIT_LIMITS } from '../extension/core/edit-list.js';
import { lane, step, timeline, threeTabs } from './fixtures/story/timelines.mjs';

const clips = (s) => s.edit.segments.filter((x) => !x.card);
const cards = (s) => s.edit.segments.filter((x) => x.card).map((x) => x.card.title);
const codes = (s) => s.why.map((w) => w.code);
const lanesShown = (s) => clips(s).map((c) => c.lane);
function sound(s, tl) {
  assert.deepEqual(s.errors, []);
  assert.equal(s.ok, true);
  assert.equal(s.why.length, s.edit.segments.length, 'one reason per segment');
  assert.equal(s.shots.length, s.edit.segments.length);
  for (const w of s.why) assert.ok(w.code && w.text && w.text.length > 10, JSON.stringify(w));
  assert.deepEqual(normalizeEdit(s.edit).errors, []);
  const c = compileEdit(s.edit, tl);
  assert.deepEqual(c.errors, []);
  assert.equal(c.durationMs, s.durationMs);
  for (const x of clips(s)) assert.ok(x.lane >= 1 && x.to > x.from, 'every clip names one lane: one thing at a time');
  return c;
}

test('one tab: its beats in order, the wait between them cut, no card and no cut to explain', () => {
  const tl = timeline({ lanes: [lane(1, 'app.example.com')], steps: [step(2000, 1, 'Clicked New'), step(3000, 1, 'Typed a value in Name', 'type'), step(20000, 1, 'Clicked Save')] });
  const s = directStory(tl);
  sound(s, tl);
  assert.deepEqual(s.edit.segments, [{ from: 1300, to: 4500, lane: 1 }, { from: 19300, to: 21500, lane: 1 }]);
  assert.deepEqual(codes(s), ['open', 'continue']);
  assert.match(s.why[1].text, /14\.8 s before it \(with nothing happening\) are cut/);
  assert.equal(s.edit.camera, 'auto', 'the automatic zoom is on by default');
  assert.equal(directStory(tl, { camera: 'off' }).edit.camera, undefined);
  assert.deepEqual(s.dropped, []);
});

test('waits: fast plays the wait in at most 1.5 s, keep plays it as recorded', () => {
  const tl = timeline({ lanes: [lane(1, 'app.example.com')], steps: [step(2000, 1, 'Clicked New'), step(20000, 1, 'Clicked Save'), step(120000, 1, 'Clicked Done')], durationMs: 130000 });
  tl.lanes[0].toMs = 130000;
  const fast = directStory(tl, { waits: 'fast' });
  sound(fast, tl);
  assert.deepEqual(fast.edit.segments.map((x) => [x.from, x.to, x.speed || 1]), [[1300, 3500, 1], [3500, 19300, 10.75], [19300, 21500, 1], [95300, 119300, 16], [119300, 121500, 1]]);
  assert.deepEqual(codes(fast), ['open', 'wait', 'continue', 'wait', 'continue']);
  assert.match(fast.why[3].text, /played at 16×/);
  const c = compileEdit(fast.edit, tl);
  for (const it of c.items.filter((x) => x.speed > 1)) assert.ok(it.frames * 1000 / c.fps <= STORY.fastMs + 70, 'a fast wait lasts at most 1.5 s');
  const keep = directStory(tl, { waits: 'keep' });
  sound(keep, tl);
  assert.deepEqual(keep.edit.segments.map((x) => [x.from, x.to]), [[1300, 3500], [3500, 19300], [19300, 21500], [21500, 119300], [119300, 121500]]);
  assert.ok(keep.edit.segments.every((x) => x.speed === undefined));
  assert.equal(keep.summary.sourceMs, 121500 - 1300, 'nothing the lane recorded between its first and last work is left out');
});

test('a load: stay through a short one, cut away during a long one when another tab works, and come back', () => {
  const base = { lanes: [lane(1, 'mail.example.com'), lane(2, 'sheets.example.com')] };
  const short = timeline({ ...base, steps: [step(5000, 1, 'Clicked Send'), step(5400, 1, 'Went to Sent', 'nav'), step(30000, 2, 'Clicked cell B2')], loads: [{ lane: 1, fromMs: 5400, toMs: 8000 }] });
  const a = directStory(short);
  sound(a, short);
  assert.deepEqual(a.edit.segments[0], { from: 4300, to: 9500, lane: 1 }, 'the beat runs through the load to 1.5 s after the page is drawn');
  assert.deepEqual(codes(a), ['open', 'handoff']);

  const long = timeline({ ...base, steps: [step(5000, 1, 'Clicked Send'), step(5400, 1, 'Went to Sent', 'nav'), step(9000, 2, 'Clicked cell B2'), step(10000, 2, 'Typed a value in B2', 'type'), step(21000, 1, 'Clicked Archive')], loads: [{ lane: 1, fromMs: 5400, toMs: 16000 }] });
  const b = directStory(long);
  sound(b, long);
  assert.deepEqual(b.edit.segments, [{ from: 4300, to: 6900, lane: 1 }, { from: 8300, to: 11500, lane: 2 }, { from: 16000, to: 22500, lane: 1 }]);
  assert.deepEqual(codes(b), ['open', 'cutaway', 'return']);
  assert.equal(b.why[1].text, 'Lane 1 (mail.example.com) waits for a page from 0:06 to 0:16. Lane 2 (sheets.example.com) starts working at 0:08.');
  assert.equal(b.why[2].text, 'Back to lane 1 (mail.example.com): its next work starts at 0:16, the earliest left.');
  assert.deepEqual(cards(b), [], 'a cutaway that happened in order needs no marker');

  const alone = timeline({ ...base, lanes: [base.lanes[0]], steps: long.steps.filter((x) => x.lane === 1), loads: long.loads });
  assert.deepEqual(directStory(alone).edit.segments, [{ from: 4300, to: 6900, lane: 1 }, { from: 16000, to: 22500, lane: 1 }], 'with nothing else happening the lane stays and the load is cut');
});

test('simultaneous work is shown one after the other behind one Meanwhile card', () => {
  const steps = [];
  for (let t = 2000; t <= 30000; t += 2000) steps.push(step(t, 1, 'Clicked row ' + t));
  for (let t = 8000; t <= 14000; t += 1500) steps.push(step(t, 2, 'Typed a value', 'type'));
  const tl = timeline({ lanes: [lane(1, 'crm.example.com'), lane(2, 'sheets.example.com')], steps });
  const s = directStory(tl);
  sound(s, tl);
  assert.deepEqual(s.edit.segments, [
    { from: 1300, to: 31500, lane: 1 },
    { card: { title: 'Meanwhile', text: 'in sheets.example.com', ms: 1200 } },
    { from: 7300, to: 15500, lane: 2 },
  ]);
  assert.deepEqual(codes(s), ['open', 'meanwhile-card', 'meanwhile']);
  assert.equal(s.why[2].text, 'Lane 2 (sheets.example.com) worked from 0:07 to 0:15 while lane 1 (crm.example.com) was on screen (0:01 to 0:31), so it is shown after it.');
  // two tabs of one site: the card names the other tab, not the site the viewer is already looking at
  const same = directStory(timeline({ lanes: [lane(1, 'en.wikipedia.org'), lane(2, 'en.wikipedia.org')], steps }));
  assert.deepEqual(same.edit.segments[1], { card: { title: 'Meanwhile', text: 'in another en.wikipedia.org tab', ms: 1200 } });
  const b = storyboard(tl).board;
  assert.deepEqual(b.beats.map((x) => [x.id, x.parallel]), [['b1', ['b2']], ['b2', ['b1']]]);
});

test('a beat is never interrupted and a lane never plays out of its own order', () => {
  const tl = threeTabs();
  const s = directStory(tl);
  const c = sound(s, tl);
  const shown = c.items.filter((x) => x.kind === 'clip');
  for (const n of new Set(shown.map((x) => x.lane))) {
    const mine = shown.filter((x) => x.lane === n);
    for (let i = 1; i < mine.length; i++) assert.ok(mine[i].from >= mine[i - 1].to, 'lane ' + n);
  }
  for (const b of s.beats.filter((x) => !x.dead)) assert.equal(clips(s).filter((x) => x.lane === b.lane && x.from === b.from && x.to === b.to).length, 1, b.id + ' is one whole clip');
});

test('dead lanes: blank, failed, never loaded and a second copy are dropped with a reason; screen lanes too', () => {
  const tl = timeline({ lanes: [
    lane(1, 'app.example.com'),
    lane(2, 'blank.example.com', { viewable: false, flags: ['blank'] }),
    lane(3, 'broken.example.com', { viewable: false, flags: ['load_error'] }),
    lane(4, 'slow.example.com', { fromMs: 1000, firstPageMs: 59800 }),
    lane(5, 'app.example.com', { fromMs: 2000, firstPageMs: 2400, copyOf: 1 }),
    { ...lane(6, 'Screen or app window', { viewable: false, flags: ['screen'] }), kind: 'screen' },
  ], steps: [step(5000, 1, 'Clicked Save'), step(7000, 3, 'Clicked Retry')] });
  const s = directStory(tl);
  sound(s, tl);
  assert.deepEqual(lanesShown(s), [1]);
  assert.deepEqual(s.dropped.map((d) => [d.lane, d.reason, d.restorable]), [[2, 'blank', false], [3, 'load_error', false], [4, 'never_loaded', false], [5, 'copy', true], [6, 'screen', false]]);
  assert.equal(s.dropped[3].text, 'The same address is already shown in lane 1.');
  for (const d of s.dropped) assert.ok(d.text.length > 10);
});

test('a tab that was opened and read gets one 3 s shot where it falls in time; at most 15 s of them', () => {
  const lanes = [lane(1, 'app.example.com')];
  for (let n = 2; n <= 8; n++) lanes.push(lane(n, 'read' + n + '.example.com', { fromMs: n * 1000, firstPageMs: n * 1000 + 400 }));
  const tl = timeline({ lanes, steps: [step(1500, 1, 'Clicked Start'), step(30000, 1, 'Clicked Finish')] });
  const s = directStory(tl);
  sound(s, tl);
  assert.deepEqual(lanesShown(s), [1, 2, 3, 4, 5, 6, 1]);
  const reads = clips(s).filter((c) => c.lane !== 1);
  assert.deepEqual(reads.map((c) => [c.from, c.to - c.from]), [[2400, 3000], [3400, 3000], [4400, 3000], [5400, 3000], [6400, 3000]]);
  assert.equal(reads.reduce((n, c) => n + c.to - c.from, 0), STORY.readTotalMs);
  assert.ok(s.why.filter((w) => w.code === 'read').every((w) => /^Recording started on lane \d+ \(.+\) at 0:0\d\. No click, scroll or typing was recorded\./.test(w.text)));
  assert.deepEqual(cards(s), [], 'a page that was only read never gets a Meanwhile card');
  assert.deepEqual(s.dropped.map((d) => [d.lane, d.reason, d.restorable]), [[7, 'read_cap', true], [8, 'read_cap', true]]);
  assert.equal(s.why.at(-1).code, 'continue', 'the working lane continues after the pages that were read');

  const tied = timeline({ lanes, steps: tl.steps, notes: [{ t: 20000, lane: 8, title: '', text: 'The price is on this page' }] });
  const t = directStory(tied);
  sound(t, tied);
  assert.ok(lanesShown(t).includes(8), 'a note that names the tab keeps it, beyond the 15 s');
  assert.deepEqual(clips(t).find((c) => c.lane === 8), { from: 19300, to: 22300, lane: 8 }, 'shown at the moment of the note');
  assert.deepEqual(t.edit.captions.items, [{ at: 20000, lane: 8, text: 'The price is on this page', ms: 3125 }]);
});

test('a recording with nothing to show says so', () => {
  const tl = timeline({ lanes: [lane(1, 'blank.example.com', { viewable: false, flags: ['blank'] })] });
  const s = directStory(tl);
  assert.equal(s.ok, false);
  assert.deepEqual(s.errors, ['This recording has no page that can be shown.']);
  const read = timeline({ lanes: [lane(1, 'docs.example.com')] });
  const r = directStory(read);
  sound(r, read);
  assert.deepEqual(r.edit.segments, [{ from: 0, to: 3000, lane: 1 }], 'a recording of one page that was only read is that page');
});

test('ten tabs fanned out at once: every tab is shown whole, in start order, behind one card', () => {
  const lanes = [], steps = [];
  for (let n = 1; n <= 10; n++) {
    lanes.push(lane(n, 'site' + n + '.example.com', { fromMs: n * 200, firstPageMs: n * 200 + 300 }));
    for (let k = 0; k < 6; k++) steps.push(step(3000 + n * 400 + k * 1500, n, 'Clicked item ' + k));
  }
  const tl = timeline({ durationMs: 120000, lanes, steps });
  const s = directStory(tl);
  sound(s, tl);
  assert.deepEqual(lanesShown(s), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(s.edit.segments.filter((x) => x.card), [{ card: { title: 'Meanwhile', text: 'in 9 other tabs', ms: 1200 } }]);
  assert.deepEqual(codes(s), ['open', 'meanwhile-card', ...Array(9).fill('meanwhile')]);
  assert.equal(s.dropped.length, 0);
});

test('deterministic: the same recording gives the same cut, whatever order its rows arrive in', () => {
  const tl = threeTabs();
  const a = directStory(tl);
  const shuffled = { ...tl, steps: [...tl.steps].reverse(), notes: [...tl.notes].reverse(), loads: [...tl.loads].reverse(), marks: [...tl.marks].reverse() };
  const b = directStory(shuffled);
  assert.deepEqual(b.edit, a.edit);
  assert.deepEqual(b.why, a.why);
  assert.deepEqual(directStory(JSON.parse(JSON.stringify(tl))).edit, a.edit);
  assert.deepEqual(JSON.stringify(directStory(tl)), JSON.stringify(a));
});

test('golden: the three-tab recording and its checked cut', () => {
  const tl = threeTabs();
  const s = directStory(tl);
  sound(s, tl);
  const golden = JSON.parse(readFileSync(new URL('./fixtures/story/golden-cut.json', import.meta.url), 'utf8'));
  assert.deepEqual({ edit: s.edit, why: s.why, dropped: s.dropped, durationMs: s.durationMs }, golden);
});

test('notes: Task is the title, titled notes are chapter cards at their place, Result closes, marks are captions on their lane', () => {
  const tl = threeTabs();
  const s = directStory(tl);
  assert.deepEqual(s.edit.title, { text: 'Send the March summary and log it' });
  assert.deepEqual(cards(s), ['Meanwhile', 'Share the sheet', 'Result']);
  const at = s.edit.segments.findIndex((x) => x.card?.title === 'Share the sheet');
  assert.deepEqual(s.edit.segments[at + 1], { from: 39300, to: 43000, lane: 2 }, 'the chapter card comes before the first shot that starts after the note');
  assert.equal(s.edit.segments.at(-1).card.title, 'Result');
  assert.deepEqual(s.edit.captions.items, [{ at: 9000, lane: 2, text: 'agent: filling the sheet', ms: 3100 }]);
});

test('the conversation: the request opens, a later message from the person is placed at its time, the result closes', () => {
  const chat = [
    { t: 200, lane: 3, role: 'person', intent: 'instruction', text: 'Reconcile the March invoices and email the summary' },
    { t: 4000, lane: 3, role: 'agent', intent: 'plan', text: 'Opening the invoices sheet' },
    { t: 18000, lane: 3, role: 'person', intent: 'instruction', text: 'Also copy Dana' },
    { t: 50000, lane: 3, role: 'agent', intent: 'result', text: 'Done: 3 invoices matched, summary sent to you and Dana' },
  ];
  const base = { lanes: [lane(1, 'sheets.example.com'), lane(2, 'mail.example.com')], steps: [step(3000, 1, 'Clicked Filter'), step(5000, 1, 'Clicked March'), step(25000, 2, 'Clicked Compose'), step(27000, 2, 'Clicked Send')], conversation: chat };
  const convo = (viewable) => ({ ...lane(3, 'Conversation', { viewable, flags: ['conversation'] }), kind: 'conversation' });
  const asCards = timeline({ ...base, lanes: [...base.lanes, convo(false)] });
  const a = directStory(asCards);
  sound(a, asCards);
  assert.deepEqual(a.edit.segments.map((x) => (x.card ? x.card.title + ': ' + x.card.text : 'L' + x.lane)), [
    'The request: Reconcile the March invoices and email the summary', 'L1', 'The person: Also copy Dana', 'L2', 'Result: Done: 3 invoices matched, summary sent to you and Dana']);
  assert.deepEqual(codes(a), ['conversation', 'open', 'conversation', 'handoff', 'conversation']);
  assert.equal(a.edit.conversation, 'panel', 'the conversation is drawn in a panel beside the page clips');
  assert.equal(a.edit.captions, undefined, 'what the agent said in between is in the panel, so it is not also a caption over the page');
  assert.ok(a.why.every((w) => !/cannot be drawn/.test(w.text)), JSON.stringify(a.why.map((w) => w.text)));
  const off = directStory(asCards, { conversation: 'off' });
  sound(off, asCards);
  assert.equal(off.edit.conversation, undefined);
  assert.deepEqual(off.edit.captions.items, [{ at: 4000, lane: 1, text: 'Opening the invoices sheet', ms: 3150 }], 'without the panel what the agent said in between is a caption over the work, never a cut');
  assert.deepEqual(off.edit.segments, a.edit.segments, 'the panel changes no clip and no card');
  const said = applyDirection({ offviewDirection: 1, conversation: 'off' }, asCards);
  assert.deepEqual([said.ok, said.edit.conversation, said.edit.captions.items.length], [true, undefined, 1], 'a direction turns the panel off');
  assert.equal(directionOf(off, null, { conversation: 'off' }).conversation, 'off');
  assert.equal(directionOf(a).conversation, undefined, 'the panel is the default: a saved direction only says "off"');
  assert.equal(a.edit.title, undefined);
  assert.deepEqual(a.shots.filter((x) => x.message).map((x) => x.message), ['m1', 'm3', 'm4']);

  const drawn = timeline({ ...base, lanes: [...base.lanes, convo(true)] });
  const b = directStory(drawn);
  sound(b, drawn);
  assert.deepEqual(b.edit.segments, [
    { from: 200, to: 3950, lane: 3 }, { from: 2300, to: 6500, lane: 1 }, { from: 18000, to: 20130, lane: 3 }, { from: 24300, to: 28500, lane: 2 }, { from: 50000, to: 53930, lane: 3 }]);
  assert.equal(storyboard(drawn).board.task, 'Reconcile the March invoices and email the summary');
  assert.equal(storyboard(drawn).board.lanes[2].role, 'conversation');
});

test('storyboard: lanes with their role, beats with what happened and the wait after, the cut with reasons', () => {
  const { board, story } = storyboard(threeTabs());
  assert.deepEqual(Object.keys(board), ['durationMs', 'task', 'lanes', 'beats', 'notes', 'marks', 'cut', 'truncated']);
  assert.deepEqual(board.lanes.map((l) => [l.lane, l.role, l.reason || null, l.beats || 0]), [[1, 'work', null, 2], [2, 'work', null, 2], [3, 'work', null, 1], [4, 'read', null, 1], [5, 'dead', 'blank', 0], [6, 'dead', 'load_error', 0], [7, 'dead', 'copy', 0]]);
  assert.deepEqual(board.beats[0], { id: 'b1', lane: 1, fromMs: 1300, toMs: 6900, steps: 4, what: ['Clicked Compose', 'Typed a value in Subject', 'Clicked Send', '+1 more'], then: { wait: 'load', ms: 9100 }, parallel: ['b2'] });
  assert.deepEqual(board.beats.find((b) => b.lane === 7), { id: 'b3', lane: 7, fromMs: 4500, toMs: 7500, read: true, inCut: false }, 'a restorable lane has a beat an agent can name');
  assert.deepEqual(board.cut.sequence, ['b1', 'b2', 'b4', 'card:Meanwhile', 'b5', 'b6', 'card:Share the sheet', 'b7', 'card:Result']);
  assert.deepEqual(board.cut.why.map((w) => [w.at, w.code]), [['b1', 'open'], ['b2', 'read'], ['b4', 'cutaway'], ['b5', 'meanwhile'], ['b6', 'return'], ['b7', 'return']]);
  assert.equal(board.cut.durationMs, story.durationMs);
  assert.equal(board.truncated, false);
  assert.ok(JSON.stringify(board).length < 4000);
});

test('storyboard of ten tabs and 400 steps fits a model context and pages by time with stable beat ids', () => {
  const lanes = [], steps = [];
  for (let n = 1; n <= 10; n++) {
    lanes.push(lane(n, 'workspace-' + n + '.example.com', { toMs: 1200000 }));
    for (let k = 0; k < 40; k++) steps.push(step(2000 + k * 29000 + n * 2800, n, 'Clicked the long name of button number ' + k + ' in the settings panel of tab ' + n));
  }
  const tl = timeline({ durationMs: 1200000, lanes, steps });
  const { board, story } = storyboard(tl);
  assert.equal(story.beats.length, 400);
  assert.ok(JSON.stringify(board).length <= STORY.boardChars, String(JSON.stringify(board).length));
  assert.equal(board.truncated, true);
  assert.ok(board.nextFromMs > 0 && board.beats.length < 400);
  const next = storyboard(tl, { from: board.nextFromMs }).board;
  assert.equal(next.beats[0].id, 'b' + (board.beats.length + 1), 'the next page starts with the next beat, under the same id');
  assert.ok(JSON.stringify(next).length <= STORY.boardChars);
  const part = storyboard(tl, { from: 100000, to: 130000 }).board;
  assert.ok(part.beats.length > 0 && part.beats.every((b) => b.fromMs >= 100000 && b.fromMs < 130000));
  assert.ok(part.beats[0].what, 'a part is read in full detail');
  assert.equal(story.ok, true, 'the default cut of 400 beats is over the edit list limit: it is the first part, and says so');
  assert.equal(story.partial.of, 400);
  assert.deepEqual(board.cut.partial, story.partial);
  assert.match(story.warnings.at(-1), /For the rest, direct with "range"/);
});

test('direction: without a sequence it changes the director\'s cut (drop, restore, range, title, closing)', () => {
  const tl = threeTabs();
  const base = directStory(tl);
  const same = applyDirection({ offviewDirection: 1 }, tl);
  assert.deepEqual(same.edit, base.edit);
  assert.deepEqual(same.why, base.why, 'an empty direction is the default cut, with the director\'s reasons');

  const d = applyDirection({ offviewDirection: 1, title: { text: 'March summary', subtitle: 'Recorded by an agent' }, drop: ['b2', 3], restore: [7], closing: { title: 'Done', text: 'Sent and shared' } }, tl);
  sound(d, tl);
  assert.deepEqual(d.edit.title, { text: 'March summary', subtitle: 'Recorded by an agent' });
  assert.deepEqual(lanesShown(d), [1, 7, 2, 1, 2]);
  assert.deepEqual(d.edit.segments.at(-1), { card: { title: 'Done', text: 'Sent and shared' } });
  assert.ok(d.why.every((w) => w.by === 'agent'));
  assert.deepEqual(d.dropped.map((x) => [x.lane, x.reason]), [[3, 'dropped'], [5, 'blank'], [6, 'load_error']]);

  const r = applyDirection({ offviewDirection: 1, range: { from: 'b4', to: 'b6' } }, tl, { by: 'person' });
  sound(r, tl);
  assert.deepEqual(r.edit.segments.map((x) => (x.card ? x.card.title : x.lane)), [2, 'Meanwhile', 3, 1]);
  assert.equal(r.edit.title, undefined, 'a part that does not start at the beginning has no title card');
  assert.ok(r.why.every((w) => w.by === 'person'));
  const whole = applyDirection({ offviewDirection: 1, range: { from: 'b1', to: 'b7' } }, tl);
  assert.deepEqual(whole.edit, base.edit);
});

test('direction: a sequence gives the whole order, with cards, captions, messages and raw clips', () => {
  const tl = threeTabs();
  const d = applyDirection({ offviewDirection: 1, sequence: ['b1', { card: { title: 'Fill the sheet', ms: 1500 } }, { beat: 'b4', caption: 'Row 2 gets the total' }, 'b5', { from: 30000, to: 33000, lane: 3, speed: 2 }, 'b6', 'b7'], waits: 'cut', camera: 'off' }, tl);
  sound(d, tl);
  assert.deepEqual(d.edit.segments, [
    { from: 1300, to: 6900, lane: 1 }, { card: { title: 'Fill the sheet', ms: 1500 } }, { from: 7300, to: 12500, lane: 2 },
    { card: { title: 'Meanwhile', text: 'in crm.example.com', ms: 1200 } }, { from: 9300, to: 16000, lane: 3 },
    { from: 30000, to: 33000, lane: 3, speed: 2 }, { from: 16000, to: 25000, lane: 1 }, { from: 39300, to: 43000, lane: 2 }]);
  assert.deepEqual(codes(d), ['open', 'card', 'cutaway', 'meanwhile-card', 'meanwhile', 'clip', 'handoff', 'return']);
  assert.deepEqual(d.edit.captions.items, [{ at: 7600, lane: 2, text: 'Row 2 gets the total', ms: 3000 }, { at: 9000, lane: 2, text: 'agent: filling the sheet', ms: 3100 }]);
  assert.equal(d.edit.camera, undefined);
  assert.equal(d.edit.title, undefined, 'a sequence brings its own cards: no title or chapter cards are added');
  const own = applyDirection({ offviewDirection: 1, sequence: ['b4', { card: { title: 'At the same time' } }, 'b5'] }, tl);
  assert.deepEqual(cards(own), ['At the same time'], 'a card the direction puts before simultaneous work replaces the Meanwhile card');
});

test('direction: the rules, each with a message that names the item and the fix', () => {
  const tl = threeTabs();
  const errs = (d) => applyDirection(d, tl).errors;
  assert.deepEqual(errs({ offviewDirection: 1, sequence: ['b6', 'b1'] }), ['sequence[1] shows b1 after b6, but b1 happened first in lane 1; a lane\'s beats stay in their own order']);
  assert.deepEqual(errs({ offviewDirection: 1, sequence: ['b1', 'b1'] }), ['sequence[1] shows beat b1 a second time; a beat appears once']);
  assert.deepEqual(errs({ offviewDirection: 1, sequence: ['b1', 'b3'] }), ['sequence[1] shows beat b3 of lane 7, which the director left out; add "restore": [7]']);
  assert.deepEqual(errs({ offviewDirection: 1, sequence: ['b1', 'b99', 'm1'] }), ['sequence[1] names beat b99, which the storyboard does not have', 'sequence[2] names message m1, which the storyboard does not have']);
  assert.deepEqual(errs({ offviewDirection: 1, restore: [5, 1, 9] }), ['restore[0] names lane 5, which cannot be shown: The page stayed blank.', 'restore[1] names lane 1, which is already in the cut', 'restore[2] names lane 9, which this recording does not have']);
  assert.deepEqual(errs({ offviewDirection: 1, drop: ['b1', 'b2', 'b4', 'b5', 'b6', 'b7'] }), ['The direction leaves nothing to show.']);
  assert.deepEqual(errs({ offviewDirection: 1, sequence: [{ from: 0, to: 5000, lane: 5 }] }), ['sequence[0].lane names lane 5, which cannot be shown']);
  assert.deepEqual(errs({ offviewDirection: 1, range: { from: 'b6', to: 'b4' } }), ['range.to (b4) comes before range.from (b6) in the cut']);
  assert.deepEqual(errs({ offviewDirection: 1, sequence: ['b1'], drop: ['b1'] }), ['sequence[0] shows beat b1, which drop removes']);
  assert.equal(applyDirection({ offviewDirection: 1, sequence: ['b6', 'b1'] }, tl).edit, null);
});

test('direction: strict validation with JSON paths, and the schema and example agree with it', () => {
  assert.deepEqual(checkDirection(null), ['direction must be an object']);
  assert.deepEqual(checkDirection({}), ['offviewDirection is required and must be 1']);
  assert.deepEqual(checkDirection({ offviewDirection: 1, order: [], waits: 'slow', camera: 'on', sequence: ['x1', { beat: 'b1', lane: 2 }, { card: {} }, { from: 5, to: 5, lane: 1 }, 7], drop: ['lane 2'], restore: ['b1'], range: { from: 'b1' }, title: '', closing: { text: 'x' }, conversation: 'rail' }), [
    'order is not a known field', 'title must not be empty', 'sequence[0] must be a beat id like "b3" or a message id like "m2"', 'sequence[1].lane is not a known field',
    'sequence[2].card.title must be a string', 'sequence[3].to must be greater than from', 'sequence[4] must be a beat id, { beat }, { card } or a clip { from, to, lane }',
    'drop[0] must be a beat id like "b6" or a lane number', 'restore[0] must be a lane number', 'range.to must be a beat id like "b3"', 'closing.title must be a string',
    'waits must be "auto", "cut", "fast" or "keep"', 'camera must be "auto" or "off"', 'conversation must be "panel" or "off"']);
  assert.deepEqual(checkDirection(DIRECTION_EXAMPLE), []);
  assert.deepEqual(Object.keys(DIRECTION_SCHEMA.properties), ['offviewDirection', 'title', 'sequence', 'drop', 'restore', 'show', 'range', 'closing', 'waits', 'camera', 'conversation']);
  for (const key of Object.keys(DIRECTION_EXAMPLE)) assert.ok(DIRECTION_SCHEMA.properties[key], key);
  assert.match(checkDirection({ offviewDirection: 1, title: 'x'.repeat(40000) })[0], /direction is \d+ bytes; the limit is 32768/);
});

test('a timeline from before the director (no busy spans) is cut from its steps', () => {
  const tl = threeTabs();
  const old = { ...tl };
  delete old.busy;
  delete old.loads;
  const s = directStory(old);
  assert.equal(s.ok, true);
  assert.deepEqual(lanesShown(s).slice(0, 3), [1, 4, 2]);
  assert.ok(s.edit.segments.length <= EDIT_LIMITS.maxSegments);
});

test('a lull gives the stage away only when it is 2 s or longer and another tab starts working in it', () => {
  const two = (supplierAt) => timeline({ durationMs: 30000, lanes: [lane(1, 'shop.example'), lane(2, 'supplier.example', { fromMs: 4000, firstPageMs: 4200 })],
    steps: [step(1000, 1, 'Clicked Filter'), step(2500, 1, 'Clicked Open supplier'), step(8000, 1, 'Clicked Approve'), step(9500, 1, 'Clicked Submit'), ...(supplierAt ? [step(supplierAt, 2, 'Clicked Quote'), step(supplierAt + 1500, 2, 'Clicked Confirm')] : [])] });
  // shop is quiet from 4.0 to 7.3 s; the supplier starts at 5.3 s (its click at 6.0 s), inside the lull
  const yielded = directStory(two(6000));
  assert.deepEqual(clips(yielded).map((x) => [x.lane, x.from, x.to]), [[1, 300, 4000], [2, 5300, 9000], [1, 7300, 11000]]);
  assert.deepEqual(codes(yielded), ['open', 'cutaway', 'meanwhile-card', 'meanwhile']);
  // nothing else starts in the lull: the shop keeps the stage through it
  const alone = directStory(two(0));
  assert.deepEqual(clips(alone).map((x) => [x.lane, x.from, x.to]), [[1, 300, 11000], [2, 4200, 7200]], 'the other tab was only read');
  // a lull of 1.5 s (4.0 to 5.5 s) is too short to give the stage away, though the supplier starts in it
  const short = timeline({ durationMs: 30000, lanes: [lane(1, 'shop.example'), lane(2, 'supplier.example', { fromMs: 4000, firstPageMs: 4200 })],
    steps: [step(1000, 1, 'Clicked Filter'), step(2500, 1, 'Clicked Open supplier'), step(6200, 1, 'Clicked Approve'), step(5000, 2, 'Clicked Quote'), step(6500, 2, 'Clicked Confirm')] });
  assert.deepEqual(clips(directStory(short)).map((x) => [x.lane, x.from, x.to]), [[1, 300, 7700], [2, 4300, 8000]]);
});

test('a tab that was opened and read has no event after its page: it is read, not "never loaded"', () => {
  const tl = timeline({ durationMs: 30000, lanes: [lane(1, 'shop.example'), lane(2, 'docs.example', { fromMs: 12000, toMs: 12001, openToMs: 30000, firstPageMs: 12001, steps: 0, idle: true, inCut: false, flags: ['no_activity'] }),
    lane(3, 'gone.example', { fromMs: 14000, toMs: 14001, openToMs: 14200, firstPageMs: 14001, steps: 0, idle: true, inCut: false, flags: ['no_activity'] })],
    steps: [step(1000, 1, 'Clicked Filter'), step(2500, 1, 'Clicked Sort')] });
  const story = directStory(tl);
  assert.deepEqual(clips(story).filter((x) => x.lane === 2).map((x) => [x.from, x.to]), [[12001, 15001]]);
  assert.equal(story.why.find((w) => w.code === 'read') != null, true);
  assert.deepEqual(story.dropped.map((d) => [d.lane, d.reason]), [[3, 'never_loaded']], 'a tab closed 200 ms after its page appeared showed nothing');
});

test('a recording with more beats than one walkthrough holds: every beat has an id and a page, the default cut is the first part and says so', () => {
  // ten tabs, 41 separate actions each, one after the other: 410 beats that are shorter together than the recording
  const lanes = [], steps = [];
  for (let n = 1; n <= 10; n++) {
    lanes.push(lane(n, 'site' + n + '.example.com', { toMs: 1500000 }));
    for (let k = 0; k < 41; k++) steps.push(step(2000 + k * 35000 + n * 3500, n, 'Clicked item ' + k));
  }
  const notes = [{ t: 500, lane: 1, title: 'Task', text: 'Check every item' }, { t: 100000, lane: 1, title: 'First pass', text: '' }, { t: 1250000, lane: 1, title: 'Last pass', text: '' }, { t: 1450000, lane: null, title: 'Result', text: 'All 410 checked' }];
  const tl = timeline({ durationMs: 1500000, lanes, steps, notes });
  const story = directStory(tl);
  assert.equal(story.beats.length, 410);
  const cards = story.edit.segments.filter((x) => x.card).map((x) => x.card.title);
  assert.ok(cards.includes('First pass') && !cards.includes('Last pass') && !cards.includes('Result'), 'a part has no card of a later moment and no Result card: ' + cards.filter((c) => c !== 'Meanwhile').join(', '));
  assert.equal(story.edit.title.text, 'Check every item');
  assert.ok(story.edit.segments.at(-1).lane, 'it ends on its last clip');
  assert.equal(story.ok, true, story.errors.join('; '));
  assert.ok(story.edit.segments.length <= 200);
  assert.deepEqual([story.partial.of, story.partial.last], [410, 'b410']);
  assert.ok(story.partial.beats > 50 && story.partial.beats < 200, String(story.partial.beats));
  assert.equal(story.partial.next, 'b' + (story.partial.beats + 1));
  assert.match(story.warnings.at(-1), new RegExp('shows the first ' + story.partial.beats + ', to \\d+:\\d\\d\\. For the rest, direct with "range": \\{ "from": "' + story.partial.next + '", "to": "b410" \\}'));
  // paging by time reaches the last beat, with the same ids
  const seen = new Set();
  let from = 0, pages = 0;
  for (; pages < 40; pages++) {
    const { board } = storyboard(tl, { from });
    for (const b of board.beats) seen.add(b.id);
    assert.ok(JSON.stringify(board).length <= STORY.boardChars + 200);
    if (pages === 0) assert.deepEqual(board.cut.partial, story.partial);
    if (board.nextFromMs == null) break;
    from = board.nextFromMs;
  }
  assert.equal(seen.size, 410, 'all 410 beats were listed over ' + (pages + 1) + ' pages');
  // a card leads into the beat after it, as in the whole cut: one written in the quiet moment between the last beat
  // of the part and the next beat opens the rest (by the range the warning names), and the part ends on its last
  // clip. Every card is shown once across the two parts.
  const last = story.beats[story.partial.beats - 1], next = story.beats[story.partial.beats];
  const gapAt = Math.max(last.to, next.from - 1);
  const withGap = timeline({ durationMs: 1500000, lanes, steps, notes: [...notes, { t: gapAt, lane: 1, title: 'In the gap', text: '' }] });
  const first = directStory(withGap), second = applyDirection({ offviewDirection: 1, range: { from: first.partial.next, to: 'b410' } }, withGap);
  const titles = (x) => x.edit.segments.filter((y) => y.card).map((y) => y.card.title);
  assert.equal(titles(first).filter((t) => t === 'In the gap').length + titles(second).filter((t) => t === 'In the gap').length, 1, 'once across the two parts');
  assert.ok(first.edit.segments.at(-1).lane, 'the part still ends on its last clip');
  const gapIndex = second.edit.segments.findIndex((x) => x.card?.title === 'In the gap');
  assert.deepEqual([titles(first).includes('In the gap'), gapIndex >= 0, second.edit.segments.slice(gapIndex + 1).some((x) => !x.card && x.from >= gapAt)], [false, true, true], 'it is in the rest, before the beat it leads into');
  // the same for a card written at the very moment the next beat starts
  const boundary = first.beats.find((b) => b.id === first.partial.next).from;
  const edge = timeline({ durationMs: 1500000, lanes, steps, notes: [...notes, { t: boundary, lane: 1, title: 'At the edge', text: '' }] });
  const e1 = directStory(edge);
  assert.equal(e1.beats.find((b) => b.id === e1.partial.next).from, boundary);
  const e2 = applyDirection({ offviewDirection: 1, range: { from: e1.partial.next, to: 'b410' } }, edge);
  assert.deepEqual([titles(e1).includes('At the edge'), titles(e2).filter((t) => t === 'At the edge').length], [false, 1]);
  // the part, kept as its range, is the same cut again with these cards in the recording (and so stays changeable)
  for (const [part, of] of [[first, withGap], [e1, edge]]) assert.deepEqual(applyDirection(directionOf(part), of).edit, part.edit);
  // a card written while the part's last beat was running leads into the next beat too; one written before it is in the part
  // (two more cards take the room of two clips, so the part ends a little earlier)
  const roomy = directStory(timeline({ durationMs: 1500000, lanes, steps, notes: [...notes, ...[600, 700].map((t) => ({ t, lane: 1, title: 'A card', text: '' }))] }));
  const end = story.beats[roomy.partial.beats - 1];
  const during = timeline({ durationMs: 1500000, lanes, steps, notes: [...notes, { t: end.from + 1, lane: 1, title: 'During the last', text: '' }, { t: end.from, lane: 1, title: 'Before the last', text: '' }] });
  const d1 = directStory(during), d2 = applyDirection({ offviewDirection: 1, range: { from: d1.partial.next, to: 'b410' } }, during);
  assert.deepEqual([titles(d1).includes('Before the last'), titles(d1).includes('During the last'), titles(d2).includes('During the last'), titles(d2).includes('Before the last')], [true, false, true, false]);
  assert.deepEqual(applyDirection(directionOf(d1), during).edit, d1.edit);
  // the rest can be directed by range, in the ids the warning gave
  const rest = applyDirection({ offviewDirection: 1, range: { from: 'b300', to: 'b410' } }, tl);
  assert.equal(rest.ok, true, rest.errors.join('; '));
  assert.ok(rest.shots.some((x) => x.beat === 'b410'));
  // and the whole of it is refused with the limit named, never cut short without a word
  const all = applyDirection({ offviewDirection: 1, sequence: story.beats.map((b) => b.id) }, tl);
  assert.equal(all.ok, false);
});

test('the conversation as the timeline gives it (role, kind, text on a lane that cannot be drawn) is used the same way', () => {
  const tl = timeline({ durationMs: 30000,
    lanes: [lane(1, 'shop.example'), { lane: 2, kind: 'conversation', site: 'Conversation', fromMs: 100, toMs: 30000, firstPageMs: 100, steps: 0, idle: false, viewable: false, inCut: false, private: false, blankMs: 0, flags: ['conversation'], messages: 3 }],
    steps: [step(2000, 1, 'Clicked Filter'), step(3500, 1, 'Clicked Approve')],
    conversation: [{ t: 100, lane: 2, role: 'person', kind: 'instruction', inferred: false, text: 'Approve the March order' }, { t: 2500, lane: 2, role: 'agent', kind: 'action', inferred: true, text: 'Filtering the list' },
      { t: 9000, lane: 2, role: 'agent', kind: 'result', inferred: false, text: 'The order is approved' }] });
  const s = directStory(tl);
  assert.equal(s.ok, true, s.errors.join('; '));
  assert.deepEqual(s.edit.segments.map((x) => (x.card ? x.card.title + ': ' + x.card.text : 'clip ' + x.lane)), ['The request: Approve the March order', 'clip 1', 'Result: The order is approved']);
  assert.equal(s.edit.conversation, 'panel');
  assert.equal(s.edit.captions, undefined);
  assert.deepEqual(directStory(tl, { conversation: 'off' }).edit.captions.items.map((c) => c.text), ['Filtering the list']);
  assert.deepEqual(s.dropped, [], 'the conversation lane is not a dropped tab');
  assert.deepEqual(storyboard(tl).board.conversation.map((m) => [m.id, m.role, m.intent]), [['m1', 'person', 'instruction'], ['m2', 'agent', 'action'], ['m3', 'agent', 'result']]);
});

test('direction: show puts another tab on screen for the time of a beat, which keeps its place in the story', () => {
  const tl = threeTabs();
  const base = directStory(tl);
  // b4 is the sheet's work from 0:07 to 0:12; the mail tab (lane 1) was open then
  const s = applyDirection({ offviewDirection: 1, show: [{ beat: 'b4', lane: 1 }] }, tl, { by: 'person' });
  sound(s, tl);
  assert.deepEqual(s.edit.segments.map((x) => (x.card ? x.card.title : [x.lane, x.from, x.to])), base.edit.segments.map((x) => (x.card ? x.card.title : x.from === 7300 ? [1, 7300, 12500] : [x.lane, x.from, x.to])));
  assert.deepEqual(s.shots.find((x) => x.beat === 'b4'), { beat: 'b4', show: 1 });
  assert.deepEqual(s.why.find((w) => w.code === 'show'), { code: 'show', text: 'Lane 1 (mail.example.com) is shown from 0:07 to 0:12, in place of lane 2 (sheets.example.com), which worked then.', by: 'person' });
  assert.deepEqual(applyDirection({ offviewDirection: 1, show: [{ beat: 'b4', lane: 2 }] }, tl).edit, base.edit, 'its own tab is no change');
  // with a sequence and a range too
  const q = applyDirection({ offviewDirection: 1, sequence: ['b1', 'b4'], show: [{ beat: 'b4', lane: 3 }], range: { from: 'b4', to: 'b4' } }, tl);
  sound(q, tl);
  assert.deepEqual(clips(q), [{ from: 7300, to: 12500, lane: 3 }]);

  const errors = (show, more = {}) => applyDirection({ offviewDirection: 1, show, ...more }, tl).errors;
  assert.deepEqual(errors([{ beat: 'b9', lane: 1 }]), ['show[0] names beat b9, which the storyboard does not have']);
  assert.deepEqual(errors([{ beat: 'b1', lane: 9 }]), ['show[0] names lane 9, which this recording does not have']);
  assert.deepEqual(errors([{ beat: 'b1', lane: 5 }]), ['show[0] names lane 5, which cannot be shown']);
  assert.deepEqual(errors([{ beat: 'b1', lane: 3 }]), ['show[0] shows lane 3 for b1 (0:01 to 0:06), but that lane had a page only from 0:02 to 1:00']);
  assert.deepEqual(errors([{ beat: 'b4', lane: 1 }, { beat: 'b4', lane: 3 }]), ['show[1] names beat b4 a second time']);
  assert.deepEqual(errors([{ beat: 'b4', lane: 1 }], { drop: ['b4'] }), ['show[0] names beat b4, which is not in the cut']);
  assert.deepEqual(checkDirection({ offviewDirection: 1, show: [{ beat: 'x', lane: 0, t: 1 }, 3] }), ['show[0].t is not a known field', 'show[0].beat must be a beat id like "b3"', 'show[0].lane must be a lane number', 'show[1] must be { beat, lane }']);
});

test('directionOf: the direction kept with a saved cut gives the same cut again, for the default, a directed and a first-part cut', () => {
  const tl = threeTabs();
  const base = directStory(tl, { waits: 'fast', camera: 'off' });
  const kept = directionOf(base, null, { waits: 'fast', camera: 'off' });
  assert.deepEqual(kept, { offviewDirection: 1, waits: 'fast', camera: 'off' });
  assert.deepEqual(applyDirection(kept, tl).edit, base.edit);
  const d = { offviewDirection: 1, drop: ['b2'], restore: [7] };
  const directed = applyDirection(d, tl, { waits: 'keep' });
  const keptD = directionOf(directed, d, { waits: 'keep' });
  assert.deepEqual(keptD, { offviewDirection: 1, drop: ['b2'], restore: [7], waits: 'keep', camera: 'auto' });
  assert.deepEqual(applyDirection(keptD, tl).edit, directed.edit, 'the options it was made with are in it');
  // a recording with more work than one video holds: the first part is kept as its range
  const lanes = Array.from({ length: 6 }, (_, i) => lane(i + 1, 'site' + (i + 1) + '.example'));
  const steps = [];
  for (let i = 0; i < 300; i++) steps.push(step(2000 + i * 9000, (i % 6) + 1, 'Clicked item ' + i));
  const long = timeline({ durationMs: 2000 + 300 * 9000, lanes: lanes.map((l) => ({ ...l, toMs: 2000 + 300 * 9000 })), steps });
  const part = directStory(long);
  assert.ok(part.ok && part.partial, JSON.stringify(part.errors));
  const keptP = directionOf(part);
  assert.deepEqual(keptP.range, { from: 'b1', to: part.shots.filter((x) => x.beat).at(-1).beat });
  assert.deepEqual(applyDirection(keptP, long).edit, part.edit);
});

test('storyTrack: the cut as Studio shows it, each clip with its reason, its other tabs and the wait cut after it, and what is left out', () => {
  const tl = threeTabs();
  const s = directStory(tl);
  const t = storyTrack(s, tl, compileEdit(s.edit, tl));
  assert.equal(t.durationMs, s.durationMs);
  assert.deepEqual(t.items.map((i) => (i.kind === 'card' ? ['card', i.title, i.why?.code ?? null] : [i.beat, i.lane, i.why.code, i.what ?? null, i.tabs.map((x) => x.lane).join('')])), [
    ['card', 'Send the March summary and log it', null],
    ['b1', 1, 'open', 'Clicked Compose', '1'],
    ['b2', 4, 'read', null, '1234'],
    ['b4', 2, 'cutaway', 'Clicked cell B2', '12347'],
    ['card', 'Meanwhile', 'meanwhile-card'],
    ['b5', 3, 'meanwhile', 'Clicked New contact', '12347'],
    ['b6', 1, 'return', 'Clicked Archive', '12347'],
    ['card', 'Share the sheet', 'chapter'],
    ['b7', 2, 'return', 'Clicked Share', '12347'],
    ['card', 'Result', 'closing'],
  ]);
  // places in the video are in order and without holes; places in the recording are the beats'
  t.items.forEach((i, k) => assert.equal(i.outFromMs, k ? t.items[k - 1].outToMs : 0));
  assert.equal(t.items.at(-1).outToMs, t.durationMs);
  const b1 = t.items[1], b4 = t.items[3];
  assert.deepEqual([b1.srcFromMs, b1.srcToMs, b1.steps, b1.ownLane, b1.site], [1300, 6900, 4, 1, 'mail.example.com']);
  assert.deepEqual(b1.gapAfter, { fromMs: 6900, toMs: 16000, wait: 'load', cut: true }, 'the page load the cut left');
  assert.deepEqual(b4.gapAfter, { fromMs: 12500, toMs: 39300, wait: 'idle', cut: true });
  assert.equal(t.items[2].read, true);
  assert.deepEqual(t.leftOut.lanes.map((l) => [l.lane, l.reason, l.restorable]), [[5, 'blank', false], [6, 'load_error', false], [7, 'copy', true]]);
  assert.deepEqual(t.leftOut.beats, []);

  // kept waits are not cut; a dropped beat and a beat outside the range are listed, a dropped tab is listed as a tab
  const kept = applyDirection({ offviewDirection: 1, drop: ['b5', 4], range: { from: 'b1', to: 'b6' }, waits: 'keep', show: [{ beat: 'b4', lane: 1 }] }, tl);
  const k = storyTrack(kept, tl, compileEdit(kept.edit, tl));
  assert.deepEqual(k.leftOut.beats.map((b) => [b.beat, b.lane, b.site, b.fromMs, b.toMs, b.what]), [['b5', 3, 'crm.example.com', 9300, 16000, 'Clicked New contact'], ['b7', 2, 'sheets.example.com', 39300, 43000, 'Clicked Share']]);
  assert.deepEqual(k.leftOut.lanes.map((l) => [l.lane, l.reason, l.restorable]), [[4, 'dropped', true], [5, 'blank', false], [6, 'load_error', false], [7, 'copy', true]]);
  const shown = k.items.find((i) => i.beat === 'b4');
  assert.deepEqual([shown.lane, shown.ownLane, shown.site, shown.why.code, shown.what, shown.steps], [1, 2, 'mail.example.com', 'show', undefined, undefined]);
});

test('a long request: the card ends where a sentence ends, the panel has the conversation, and nothing says it cannot be drawn', () => {
  // the first live run: a 502-character request whose card ended "so keep worki…"
  const ask = 'Record this task and end it with a walkthrough video. Find the speed of light on Wikipedia, on Britannica and on the NIST CODATA page, which is often slow. '
    + 'Open all three pages and compare the three values with each other. While the NIST page loads, do not sit and wait for it: go on reading the other two tabs and come back when it is ready. '
    + 'I will be away from the desk for a while, so keep working until all three values are found, and then tell me the three numbers and whether they agree with each other.';
  assert.ok(ask.length > 500, String(ask.length));
  const plan = 'Open the three pages, read the value on each, come back to NIST when it has loaded, then compare.';
  const tl = timeline({ durationMs: 40000,
    lanes: [lane(1, 'wikipedia.org'), lane(2, 'nist.gov'), { ...lane(3, 'Conversation', { viewable: false, flags: ['conversation'] }), kind: 'conversation' }],
    steps: [step(12000, 1, 'Clicked Speed of light'), step(20000, 2, 'Clicked Value')],
    conversation: [{ t: 10200, lane: 3, role: 'person', kind: 'instruction', text: ask }, { t: 11100, lane: 3, role: 'agent', kind: 'plan', text: plan }, { t: 39000, lane: 3, role: 'agent', kind: 'result', text: '299 792 458 m/s on all three.' }] });
  const s = directStory(tl);
  sound(s, tl);
  const card = s.edit.segments[0].card;
  assert.equal(card.title, 'The request');
  assert.ok(card.text.length <= EDIT_LIMITS.maxCardText && ask.startsWith(card.text), card.text);
  assert.match(card.text, /come back when it is ready\.$/, 'the last whole sentence that fits');
  assert.doesNotMatch(card.text, /…/);
  assert.equal(s.edit.conversation, 'panel');
  const c = compileEdit(s.edit, tl);
  assert.equal(c.ok, true, c.errors.join('; '));
  assert.deepEqual(c.chat.map((m) => [m.role, m.intent, m.text]), [['person', 'instruction', ask], ['agent', 'plan', plan]], 'the panel has the request in full and the plan once; the result comes after the last clip and is the closing card');
  assert.equal(s.edit.captions, undefined, 'the plan is not also a caption');
  assert.deepEqual(s.why.filter((w) => w.code === 'conversation').map((w) => w.text), ['The person wrote this at 0:10.', 'The agent wrote this at 0:39.']);
  // one long sentence: whole words and the mark
  const run = 'Find ' + 'the speed of light and '.repeat(30) + 'report it';
  const one = directStory(timeline({ durationMs: 40000, lanes: [lane(1, 'wikipedia.org')], steps: [step(12000, 1, 'Clicked Speed of light')], conversation: [{ t: 100, lane: 2, role: 'person', kind: 'instruction', text: run }] }));
  const text = one.edit.segments[0].card.text;
  assert.ok(text.length <= EDIT_LIMITS.maxCardText && /[a-z]…$/.test(text) && run.startsWith(text.slice(0, -1) + ' '), text);
});

test('waits: auto before a cut to another tab: the stretch in which a page changes plays fast, on the tab that changes; a still wait is cut', () => {
  // the shop works at 2 s, the supplier at 14 s, the shop at 34 s, the supplier at 50 s: every wait ends in a cut
  const at = (changing) => {
    const tl = timeline({ durationMs: 60000, lanes: [lane(1, 'shop.example'), lane(2, 'supplier.example')],
      steps: [step(2000, 1, 'Clicked Search'), step(14000, 2, 'Clicked Quote'), step(34000, 1, 'Clicked Save'), step(50000, 2, 'Clicked Send')], changing });
    for (const l of tl.lanes) l.toMs = 60000;
    const s = directStory(tl);
    sound(s, tl);
    return s;
  };
  const cut = (s) => s.edit.segments.map((x) => [x.lane, x.from, x.to, x.speed || 1]);
  const still = at([]);
  assert.deepEqual(cut(still), [[1, 1300, 3500, 1], [2, 13300, 15500, 1], [1, 33300, 35500, 1], [2, 49300, 51500, 1]], 'nothing changes: every wait is cut');
  assert.deepEqual(codes(still), ['open', 'cutaway', 'return', 'return']);
  // the shop's page fills in after its work: the 5 to 9 s it changes in (with half a second before and a second after)
  // plays fast on the shop, the still seconds around it are cut, then the cut to the supplier
  const filling = at([{ lane: 1, fromMs: 5000, toMs: 9000 }]);
  assert.deepEqual(cut(filling), [[1, 1300, 3500, 1], [1, 4500, 10000, 2.75], [2, 13300, 15500, 1], [1, 33300, 35500, 1], [2, 49300, 51500, 1]]);
  assert.deepEqual(codes(filling), ['open', 'wait', 'cutaway', 'return', 'return']);
  assert.equal(filling.why[1].text, 'Lane 1 (shop.example) waits with nothing happening from 0:04 to 0:10 while its page changes, played at 2.75×.');
  assert.equal(filling.why[2].text, still.why[1].text, 'the cut-away keeps its own reason');
  // the supplier is on screen and still; the shop, where the cut goes back to, is loading: its load plays fast
  const loading = at([{ lane: 1, fromMs: 20000, toMs: 30000 }]);
  assert.deepEqual(cut(loading), [[1, 1300, 3500, 1], [2, 13300, 15500, 1], [1, 19500, 31000, 5.75], [1, 33300, 35500, 1], [2, 49300, 51500, 1]]);
  assert.deepEqual(codes(loading), ['open', 'cutaway', 'wait', 'return', 'return']);
  assert.equal(loading.why[2].text, 'Lane 1 (shop.example) changes while no tab is worked on from 0:19 to 0:31, played at 5.75×.');
  assert.deepEqual(loading.shots.map((x) => x.beat || null), ['b1', 'b2', null, 'b3', 'b4']);
  // with waits: 'cut' none of them plays
  const tl = timeline({ durationMs: 60000, lanes: [lane(1, 'shop.example'), lane(2, 'supplier.example')], steps: [step(2000, 1, 'Clicked Search'), step(14000, 2, 'Clicked Quote')], changing: [{ lane: 1, fromMs: 5000, toMs: 9000 }] });
  assert.deepEqual(codes(directStory(tl, { waits: 'cut' })), ['open', 'handoff']);
  assert.deepEqual(codes(directStory(tl)), ['open', 'wait', 'handoff']);
});

test('waits: auto is the walkthrough rule: the stretch of a wait where a page changes plays fast-forward, still time is cut', () => {
  // one tab: work at 2 s, a slow page that fills from 5 to 25 s, work at 30 s, 60 s of nothing, work at 92 s
  const base = { lanes: [lane(1, 'app.example.com')], steps: [step(2000, 1, 'Clicked Search'), step(30000, 1, 'Clicked Open'), step(92000, 1, 'Clicked Save')], durationMs: 100000 };
  const tl = timeline({ ...base, changing: [{ lane: 1, fromMs: 5000, toMs: 25000 }] });
  tl.lanes[0].toMs = 100000;
  const s = directStory(tl);
  sound(s, tl);
  assert.deepEqual(s.edit.segments.map((x) => [x.from, x.to, x.speed || 1]), [[1300, 3500, 1], [4500, 26000, 8], [29300, 31500, 1], [91300, 93500, 1]],
    'the 21.5 s in which the page changes plays 8x (2.7 s of video), the still seconds around it are cut; the 59.8 s wait where nothing changes is cut');
  assert.deepEqual(codes(s), ['open', 'wait', 'continue', 'continue']);
  assert.equal(s.why[1].text, 'Lane 1 (app.example.com) waits with nothing happening from 0:04 to 0:26 while its page changes, played at 8×.');
  assert.match(s.why[2].text, /The 25\.8 s before it \(with nothing happening\) play fast: the page changes\.$/);
  assert.match(s.why[3].text, /The 59\.8 s before it \(with nothing happening\) are cut: nothing on the page changes\.$/);
  assert.equal(s.shots.length, s.edit.segments.length);
  assert.deepEqual(s.shots.map((x) => x.beat || null), ['b1', null, 'b2', 'b3']);
  // a beat left out by a direction is work, not waiting: the time that holds it is cut, never played fast
  const moving = timeline({ ...base, changing: [{ lane: 1, fromMs: 5000, toMs: 80000 }] });
  moving.lanes[0].toMs = 100000;
  assert.deepEqual(directStory(moving).edit.segments.map((x) => [x.from, x.to, x.speed || 1]), [[1300, 3500, 1], [4500, 29300, 8], [29300, 31500, 1], [31500, 81000, 8.25], [91300, 93500, 1]]);
  const without = applyDirection({ offviewDirection: 1, drop: ['b2'] }, moving);
  assert.equal(without.ok, true, without.errors.join('; '));
  assert.deepEqual(without.edit.segments.map((x) => [x.from, x.to, x.speed || 1]), [[1300, 3500, 1], [91300, 93500, 1]], 'nothing of 0:03 to 1:31, where the dropped click is, is shown');
  assert.deepEqual(codes(without), ['open', 'continue']);
  // a note written during the wait: the wait plays before the note's card, and the reasons stay with their shots
  const tl2 = timeline({ ...base, changing: [{ lane: 1, fromMs: 5000, toMs: 25000 }], notes: [{ t: 20000, lane: 1, title: 'Results', text: 'The list is in' }, { t: 60000, lane: 1, title: 'Saving', text: '' }] });
  tl2.lanes[0].toMs = 100000;
  const noted = directStory(tl2);
  assert.equal(noted.ok, true, noted.errors.join('; '));
  assert.deepEqual(noted.edit.segments.map((x) => (x.card ? x.card.title : [x.from, x.to, x.speed || 1])), [[1300, 3500, 1], [4500, 26000, 8], 'Results', [29300, 31500, 1], 'Saving', [91300, 93500, 1]]);
  assert.deepEqual(codes(noted), ['open', 'wait', 'chapter', 'continue', 'chapter', 'continue']);
  assert.match(noted.why[3].text, /play fast: the page changes\.$/);
  assert.match(noted.why[5].text, /are cut: nothing on the page changes\.$/);
  assert.deepEqual(noted.shots.map((x) => x.beat || (x.note != null ? 'note' : null)), ['b1', null, 'note', 'b2', 'note', 'b3']);
  // the rule's own numbers, over the stretch that changes: a short one takes 2 s (or as long as it is), a long one at
  // most 6 s, and past two minutes the last two at 20x; a single change is shown as it happens, the still rest is cut
  const waitOf = (ms, changing) => {
    const t = timeline({ lanes: [lane(1, 'a.example')], steps: [step(2000, 1, 'Clicked A'), step(4500 + ms, 1, 'Clicked B')], durationMs: ms + 10000, changing });
    t.lanes[0].toMs = ms + 10000;
    const seg = directStory(t).edit.segments;
    return seg.length === 3 ? [seg[1].from, seg[1].to, seg[1].speed || 1] : null;
  };
  assert.deepEqual(waitOf(6000, [{ lane: 1, fromMs: 5000, toMs: 6000 }]), [4500, 7000, 1.25], 'a 6.3 s wait that changes for 2.5 s: 2 s of video');
  assert.deepEqual(waitOf(100000, [{ lane: 1, fromMs: 50000, toMs: 50000 }]), [49500, 51000, 1], 'one change in a 100 s wait: 1.5 s around it, not 6 s of a still page');
  assert.deepEqual(waitOf(400000, [{ lane: 1, fromMs: 5000, toMs: 6000 }]), [4500, 7000, 1.25], 'a 400 s wait that changes once near its start');
  assert.deepEqual(waitOf(400000, [{ lane: 1, fromMs: 5000, toMs: 395000 }]), [276000, 396000, 20], 'a 400 s wait that keeps changing: its last two minutes at 20x');
  assert.equal(waitOf(100000, [{ lane: 2, fromMs: 50000, toMs: 50000 }]), null, 'a change in a tab the recording does not have');
  assert.equal(waitOf(100000, [{ lane: 1, fromMs: 2500, toMs: 3500 }]), null, 'a change that ended before the wait');
  assert.equal(waitOf(100000, undefined), null, 'a timeline that was not scanned for changes cuts every wait');
  // the other words still do what they say
  assert.deepEqual(directStory(tl, { waits: 'cut' }).edit.segments.map((x) => [x.from, x.to]), [[1300, 3500], [29300, 31500], [91300, 93500]]);
  assert.deepEqual(applyDirection({ offviewDirection: 1, waits: 'cut' }, tl).edit.segments.length, 3);
  assert.equal(applyDirection({ offviewDirection: 1 }, tl).edit.segments.length, 4, 'a direction without the word gets the rule');
  assert.equal(directionOf(s).waits, 'auto');
  // a person's change keeps its marks on every reason, and the wait's reason text is filled in
  const mine = applyDirection({ offviewDirection: 1, drop: ['b3'] }, tl, { by: 'person' });
  assert.deepEqual(mine.why.map((w) => [w.code, w.by, w.text.length > 20]), [['open', 'person', true], ['wait', 'person', true], ['continue', 'person', true]]);
  assert.match(mine.why[2].text, /play fast: the page changes\.$/);
});

test('waits: auto shares one budget of 1:30 of fast-forward across the whole walkthrough', () => {
  // 40 waits of 60 s with a changing page: 6 s each would be 4:00 of fast-forward
  const steps = Array.from({ length: 41 }, (_, i) => step(2000 + i * 62200, 1, 'Clicked ' + i));
  const tl = timeline({ lanes: [lane(1, 'a.example')], steps, durationMs: 2600000, changing: [{ lane: 1, fromMs: 0, toMs: 2600000 }] });
  tl.lanes[0].toMs = 2600000;
  const s = directStory(tl);
  sound(s, tl);
  const waits = s.edit.segments.filter((x) => x.speed);
  assert.equal(waits.length, 40);
  const video = waits.reduce((sum, x) => sum + (x.to - x.from) / x.speed, 0);
  assert.ok(video > 89000 && video < 91000, 'all waits together: ' + Math.round(video) + ' ms');
});

test('a card made from an answer shows its words without Markdown marks; the person\'s request stays as typed', () => {
  const steps = [step(2000, 1, 'Clicked New'), step(20000, 1, 'Clicked Save')];
  const tl = timeline({ lanes: [lane(1, 'app.example.com')], steps });
  tl.conversation = [{ t: 200, role: 'person', intent: 'instruction', text: 'Which is **highest**?' },
    { t: 25000, role: 'agent', intent: 'result', text: '**Ben Nevis is the highest**, at 1,345 m. `Snowdon` is 1,085 m.' }];
  const cards = directStory(tl).edit.segments.filter(x => x.card).map(x => x.card.title + ': ' + x.card.text);
  assert.deepEqual(cards, ['The request: Which is **highest**?', 'Result: Ben Nevis is the highest, at 1,345 m. Snowdon is 1,085 m.']);
  // a list in the answer: each item starts with a bullet, not with a hyphen in the middle of the line
  tl.conversation[1].text = '**Python 3.15.3** is the newest.\n\n- Python: python.org/downloads\n* Go: go.dev/dl\n- **Not found:** the Node.js version, 3 - 1 tries';
  const [, result] = directStory(tl).edit.segments.filter(x => x.card).map(x => x.card.text);
  assert.equal(result.replace(/\s+/g, ' '), 'Python 3.15.3 is the newest. • Python: python.org/downloads • Go: go.dev/dl • Not found: the Node.js version, 3 - 1 tries');
  tl.conversation[0].text = '- keep my dash';
  assert.equal(directStory(tl).edit.segments.filter(x => x.card)[0].card.text, '- keep my dash', 'what the person wrote stays as typed');
});

test('a recording with a name opens on it: the name with the request under it, one card for three seconds', () => {
  const steps = [step(2000, 1, 'Clicked New'), step(20000, 1, 'Clicked Save')];
  const tl = timeline({ lanes: [lane(1, 'app.example.com')], steps });
  tl.conversation = [{ t: 200, role: 'person', intent: 'instruction', text: 'Which are the newest versions? Look on each site.' }, { t: 25000, role: 'agent', intent: 'result', text: 'Python 3.15.3.' }];
  const plain = directStory(tl), named = directStory(tl, { name: '  Compare three language releases ' });
  assert.equal(plain.edit.title, undefined);
  assert.deepEqual(plain.edit.segments.filter(x => x.card).map(x => x.card.title), ['The request', 'Result'], 'without a name the request is a card of its own, as before');
  assert.deepEqual(named.edit.title, { text: 'Compare three language releases', subtitle: 'Which are the newest versions? Look on each site.', ms: 3000 });
  assert.deepEqual(named.edit.segments.filter(x => x.card).map(x => x.card.title), ['Result'], 'the request is not shown twice');
  assert.equal(named.titleMessage, 'm1');
  assert.equal(named.titleNote, null);
  sound(named, tl);
  assert.ok(named.durationMs < plain.durationMs, 'the film is shorter by the difference of the two cards');
  // a long request is cut to a title card's subtitle at a word
  tl.conversation[0].text = 'Compare the releases. ' + 'Then read every download page and write down the version, the date and the size. '.repeat(4);
  const long = directStory(tl, { name: 'Compare releases' }).edit.title.subtitle;
  assert.ok(long.length <= 200 && /[.…]$/.test(long), long);
  // a Task note keeps the title, and the request keeps its own card
  const noted = timeline({ lanes: [lane(1, 'app.example.com')], steps });
  noted.notes = [{ t: 500, lane: 1, title: 'Task', text: 'File the report' }];
  noted.conversation = tl.conversation;
  const withNote = directStory(noted, { name: 'Compare releases' });
  assert.deepEqual(withNote.edit.title, { text: 'File the report' });
  assert.equal(withNote.titleMessage, null);
});

test('a card names no folder of the person, whether it comes from a message or a note', () => {
  const steps = [step(2000, 1, 'Clicked New'), step(20000, 1, 'Clicked Save')], where = 'The report is in /home/jordan-examplesson/project/report.md. The total is 412.';
  const said = timeline({ lanes: [lane(1, 'app.example.com')], steps });
  said.conversation = [{ t: 25000, role: 'agent', intent: 'result', text: where }];
  const noted = timeline({ lanes: [lane(1, 'app.example.com')], steps });
  noted.notes = [{ t: 25000, lane: 1, title: 'Result', text: where }];
  for (const tl of [said, noted]) {
    const [card] = directStory(tl).edit.segments.filter(x => x.card);
    assert.deepEqual([card.card.title, card.card.text], ['Result', 'The report is in [local file]. The total is 412.']);
  }
});
