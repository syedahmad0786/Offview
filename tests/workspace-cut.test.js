// An Aside workspace task exported from Studio follows where the work happens. Waits play only the
// stretches in which a page visibly changes, on whichever tab changes; mutations the page does not draw are not change;
// transcript cards are glances; a tab worked in the background is shown where its page changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit } from '../extension/core/edit-list.js';
import { recordedOrder } from '../extension/core/recorded-order.js';
import { directStory, storyTrack } from '../extension/core/story.js';
import { changeParts } from '../extension/core/waits.js';
import { addVideoChanges } from '../extension/core/export-scenes.js';
import { EV, SRC } from '../extension/core/session.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const say = (t, role, text) => ({ t, lane: 5, role, kind: role === 'person' ? 'instruction' : 'reply', text, src: 'aside', task: 1 });
// orders works at 2 s and 92 s, the editor at 6 s, the preview at 88 s; the feed fills from 30 to 50 s on its own
function workspace(changing) {
  const tl = timeline({ durationMs: 95000,
    lanes: [lane(1, 'orders.example'), lane(2, 'editor.example'), lane(3, 'preview.example'), lane(4, 'feed.example'),
      { ...lane(5, 'Conversation', { viewable: false, flags: ['conversation'] }), kind: 'conversation' }],
    steps: [step(2000, 1, 'Clicked Fulfil'), step(6000, 2, 'Typed a value', 'type'), step(88000, 3, 'Clicked Add to cart'), step(92000, 1, 'Clicked Fulfil')],
    conversation: [say(0, 'person', 'Record this: update the product, check the storefront and import the feed.'),
      say(0, 'agent', 'I will update the product in the editor, import the feed in the background and check the storefront preview before fulfilling the order.'),
      say(14000, 'agent', 'The description is saved. Now the feed import runs in the background, which takes a while; I will wait for it.'),
      say(93000, 'agent', 'Result: description updated, feed imported, storefront checked and the order fulfilled.')],
    changing });
  for (const l of tl.lanes) l.toMs = 95000;
  return tl;
}
const feed = Array.from({ length: 6 }, (_, i) => ({ lane: 4, fromMs: 30000 + i * 4000, toMs: 30000 + i * 4000 }));

test('a tab worked in the background during a long idle gap is shown while its page changes, and nothing still is held', () => {
  const s = directStory(workspace([{ lane: 2, fromMs: 6000, toMs: 9000 }, ...feed]));
  assert.equal(s.ok, true, s.errors.join('; '));
  const clips = s.edit.segments.filter((x) => !x.card);
  const onFeed = clips.filter((x) => x.lane === 4);
  assert.ok(onFeed.length >= 2, JSON.stringify(clips));
  assert.ok(onFeed[0].from >= 29000 && onFeed[0].from < 30000, 'the feed is shown where it first changes, not at its empty first page');
  assert.ok(onFeed.every((x) => x.from >= 29000 && x.to <= 52000), 'only the time the feed changes in');
  assert.deepEqual([...new Set(clips.map((x) => x.lane))].sort(), [1, 2, 3, 4], 'every tab with work or change is in the video');
  // no clip shows a page longer than its change or action needs: the 79 s between the editor and the preview is not
  // one 6 s still picture
  for (const x of clips) assert.ok((x.to - x.from) / (x.speed || 1) <= 6000, JSON.stringify(x));
  assert.ok(!clips.some((x) => x.lane === 2 && x.to > 12000), 'the editor is not held after its page stopped changing');
});

// lane 1 works at 2 s and 100 s; from 10 to 90 s each of n tabs changes on its own beat, so their changes interleave
function busyTabs(n) {
  const changing = Array.from({ length: n }, (_, i) => Array.from({ length: Math.floor(80 / (2 + i % 4)) + 1 }, (_, k) => 10000 + k * (2 + i % 4) * 1000)
    .filter((t) => t <= 90000).map((t) => ({ lane: i + 1, fromMs: t, toMs: t }))).flat();
  const tl = timeline({ durationMs: 104000, lanes: Array.from({ length: n }, (_, i) => lane(i + 1, `tab${i + 1}.example`)),
    steps: [step(2000, 1, 'Clicked A'), ...Array.from({ length: n - 1 }, (_, i) => step(4000, i + 2, 'Clicked B')), step(100000, 1, 'Clicked C')], changing });
  for (const l of tl.lanes) l.toMs = 104000;
  return tl;
}

test('a wait in which 2, 3 or 12 tabs change is one fast part that names every tab that changed', () => {
  for (const n of [2, 3, 12]) {
    const tl = busyTabs(n), s = directStory(tl);
    assert.equal(s.ok, true, s.errors.join('; '));
    const waits = s.edit.segments.map((x, i) => ({ ...x, why: s.why[i] })).filter((x) => x.why.code === 'wait');
    assert.equal(waits.length, 1, n + ' tabs: ' + JSON.stringify(waits));
    const [w] = waits;
    assert.ok(w.from <= 10000 && w.to >= 90000 && w.speed > 1 && (w.to - w.from) / w.speed <= 6100, JSON.stringify(w));
    assert.deepEqual(w.why.changed, Array.from({ length: n }, (_, i) => i + 1));
    assert.match(w.why.text, /Pages changed then in lanes 1, 2/);
    const shown = storyTrack(s, tl, compileEdit(s.edit, tl)).items.find((x) => x.why?.code === 'wait');
    assert.deepEqual(shown.why.changed, w.why.changed, 'the clip list an agent reads names them');
    // the task's own order plays the wait the same way
    const fast = recordedOrder(tl, []).filter((x) => x.speed > 1);
    assert.equal(fast.length, 1, n + ' tabs, recorded order: ' + JSON.stringify(fast));
    assert.ok(fast[0].from <= 10000 && fast[0].to >= 90000, JSON.stringify(fast));
    // nothing in the full recording depends on which pages change
    const full = (t) => directStory(t, { waits: 'keep' }).edit.segments;
    assert.deepEqual(full(tl), full({ ...tl, changing: [] }));
  }
});

test('parts of a wait: still time splits them, and a tab is never shown while it is closed or at work', () => {
  const span = (on, from, to) => ({ lane: on, from, to });
  assert.deepEqual(changeParts([span(1, 0, 2000), span(2, 1000, 3000), span(2, 20000, 22000)], { lane: 1, join: 2500 }),
    [{ lane: 1, from: 0, to: 3000, changed: [1, 2] }, { lane: 2, from: 20000, to: 22000, changed: [2] }]);
  assert.equal(changeParts([span(1, 0, 1000), span(2, 500, 9000)], { lane: 1, join: 2500 })[0].lane, 2, 'the tab that changes for most of it');
  const open = (on, from, to) => on !== 2 || to <= 4000;
  assert.deepEqual(changeParts([span(2, 0, 4000), span(1, 3000, 8000)], { lane: 2, join: 2500, fits: open }), [{ lane: 1, from: 0, to: 8000, changed: [1, 2] }]);
  assert.deepEqual(changeParts([span(2, 0, 4000), span(1, 3000, 8000)], { lane: 2, join: 2500, fits: (on, from, to) => open(on, from, to) && (on !== 1 || from >= 3000) }),
    [{ lane: 2, from: 0, to: 4000, changed: [2] }, { lane: 1, from: 4000, to: 8000, changed: [1] }]);
});

test('transcript cards are glances beside the conversation panel, and two cards of one moment are one', () => {
  const s = directStory(workspace(feed));
  const cards = s.edit.segments.filter((x) => x.card);
  assert.ok(cards.length >= 2);
  assert.ok(cards.every((x) => x.card.asideAt != null && x.card.ms <= 1900), JSON.stringify(cards));
  const at = cards.map((x) => x.card.asideAt);
  for (let i = 1; i < s.edit.segments.length; i++) {
    const a = s.edit.segments[i - 1].card, b = s.edit.segments[i].card;
    assert.ok(!(a && b && a.asideAt === b.asideAt), 'no two cards in a row draw the same moment');
  }
  assert.equal(at.filter((t) => t === 0).length, 1, 'the request and the plan, both at 0:00, are one card');
  assert.equal(s.shots.length, s.edit.segments.length);
  assert.equal(s.why.length, s.edit.segments.length);
});

test('a mutation of what the page does not draw is not a change', () => {
  const node = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
  const snap = { type: EV.FullSnapshot, timestamp: 1000, data: { node: { type: 0, id: 1, childNodes: [node(2, 'html', {}, [node(3, 'body', {}, [
    node(4, 'span', { style: 'display: none' }, [{ type: 3, id: 5, textContent: 'tick 0' }]),
    node(6, 'ol', {}, []), node(7, 'div', { hidden: '' }, []), node(8, 'script', {}, [])])])] } } };
  const mut = (ts, d) => ({ type: EV.Incremental, timestamp: ts, data: { source: SRC.Mutation, texts: [], attributes: [], removes: [], adds: [], ...d } });
  const events = [snap,
    mut(3000, { removes: [{ parentId: 4, id: 5 }], adds: [{ parentId: 4, node: { type: 3, id: 9, textContent: 'tick 1' } }] }),
    mut(4000, { texts: [{ id: 9, value: 'tick 2' }] }),
    mut(5000, { adds: [{ parentId: 7, node: node(10, 'p') }] }),
    mut(6000, { attributes: [{ id: 4, attributes: { 'data-poll': '3', 'aria-busy': 'true' } }] }),
    mut(6500, { attributes: [{ id: 6, attributes: { 'data-state': 'complete' } }] }),
    mut(7000, { adds: [{ parentId: 8, node: { type: 3, id: 11, textContent: 'x()' } }] }),
    mut(8000, { adds: [{ parentId: 6, node: node(12, 'li', {}, [{ type: 3, id: 13, textContent: 'Imported row 1' }]) }] }),
    mut(9000, { attributes: [{ id: 4, attributes: { style: 'display: block' } }] }),
    mut(10000, { texts: [{ id: 9, value: 'tick 3' }] }),
    mut(11000, { attributes: [{ id: 6, attributes: { style: { display: 'none' } } }] }),
    mut(12000, { adds: [{ parentId: 6, node: node(14, 'li') }] })];
  const buckets = new Map();
  // a tab's events arrive in more than one call
  addVideoChanges(buckets, 7, events.slice(0, 5), 0, 20000);
  addVideoChanges(buckets, 7, events.slice(5), 0, 20000);
  assert.deepEqual([...buckets.values()].map((c) => c.ts), [1000, 6500, 8000, 9000, 10000, 11000],
    'the new page, a drawn list\'s state (CSS can draw it), a row added to the list, the poller shown, its text once shown, the list hidden; not the hidden poller or its attributes, a hidden node, a script, or rows added to a hidden list');
});

test('a wait never shows a lane the direction dropped, nor time a shot already showed', async () => {
  const { applyDirection } = await import('../extension/core/story.js');
  // lane 1 works at 2 s and 30 s; lane 2 works at 10 s and changes at 20 s; the direction drops lane 2
  const tl = timeline({ durationMs: 40000, lanes: [lane(1, 'a.example'), lane(2, 'b.example')],
    steps: [step(2000, 1, 'Clicked A'), step(10000, 2, 'Clicked B'), step(30000, 1, 'Clicked C')], changing: [{ lane: 2, fromMs: 20000, toMs: 20000 }] });
  for (const l of tl.lanes) l.toMs = 40000;
  const dropped = applyDirection({ offviewDirection: 1, drop: [2] }, tl);
  assert.equal(dropped.ok, true, dropped.errors.join('; '));
  assert.ok(dropped.edit.segments.every((x) => x.card || x.lane === 1), JSON.stringify(dropped.edit.segments));
  // lane 1 works at 2 s and 90 s and changes 10–15 s; lane 2, never acted on, first changes at 30 s: the lane-1 change
  // plays once, before the read shot of lane 2, and the wait back on lane 1 does not rewind to it
  const read = timeline({ durationMs: 95000, lanes: [lane(1, 'a.example'), lane(2, 'b.example')],
    steps: [step(2000, 1, 'Clicked A'), step(90000, 1, 'Clicked B')], changing: [{ lane: 1, fromMs: 10000, toMs: 15000 }, { lane: 2, fromMs: 30000, toMs: 30000 }] });
  for (const l of read.lanes) l.toMs = 95000;
  const s = directStory(read);
  assert.equal(s.ok, true, s.errors.join('; '));
  const clips = s.edit.segments.filter((x) => !x.card);
  for (let i = 1; i < clips.length; i++) assert.ok(clips[i].from >= clips[i - 1].to - 1, 'no clip goes back over time already shown: ' + JSON.stringify(clips));
  assert.equal(clips.filter((x) => x.lane === 1 && x.from < 15000 && x.to > 10000).length, 1, JSON.stringify(clips));
});
