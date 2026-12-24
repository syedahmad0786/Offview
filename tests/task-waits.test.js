import test from 'node:test';
import assert from 'node:assert/strict';
import { STILL_MS, readingMs, taskParts, taskPlan } from '../extension/core/task-waits.js';
import { HeldPages, pageGap } from '../extension/stage/task-hold.js';
import { LAYOUT, taskLayout } from '../extension/stage/task-view.js';

const say = (ts, role, text, more = {}) => ({ ts, kind: 'chat', src: 'aside', tabId: 0, role, intent: role === 'agent' ? 'result' : 'instruction', text, ...more });
const model = (chat, { end = 120000, tabs = [{ tabId: 1, start: 0, end, events: [], navs: [{ ts: 0, url: 'https://a.test/' }], clicks: [], inputs: [], scrolls: [] }], steps = [] } = {}) =>
  ({ start: 0, end, session: { startedAt: 0 }, tabs, steps, chat, act: [] });
const range = { from: 0, to: 120000 };
const plays = (parts, from, to) => parts.some(p => p.from <= from && p.to >= to);

test('a wait of a minute is left out, and the next part says how much was', () => {
  const parts = taskParts(model([say(100, 'person', 'Look'), say(80000, 'agent', 'Here it is')]), range);
  assert.ok(parts.length >= 2);
  assert.equal(parts[0].later, undefined);
  parts.slice(1).forEach((p, i) => assert.equal(p.later, p.from - parts[i].to, 'later is what was left out'));
  assert.ok(parts.every((p, i) => p.to > p.from && (!i || p.from > parts[i - 1].to)), 'in order, none twice');
  assert.deepEqual([parts[0].from, parts.at(-1).to], [0, 120000], 'from the first moment to the last');
});

test('every message keeps the time to be read, a long one more', () => {
  const text = 'A sentence that has to be read. '.repeat(6), chat = [say(100, 'person', 'Look'), say(40000, 'agent', text), say(90000, 'agent', 'Done')];
  const parts = taskParts(model(chat), range);
  for (const m of chat) assert.ok(plays(parts, m.ts, m.ts + readingMs(m.text)), m.text.slice(0, 20));
  assert.ok(readingMs(text) > readingMs('Done') && readingMs('x'.repeat(5000)) <= 8000);
});

test('a page change keeps the time to be seen, and a short pause is no wait', () => {
  const tab = { tabId: 1, start: 0, end: 120000, events: [], navs: [{ ts: 0, url: 'https://a.test/' }, { ts: 60000, url: 'https://b.test/' }], clicks: [], inputs: [], scrolls: [] };
  assert.ok(plays(taskParts(model([], { tabs: [tab] }), range), 60000, 63500));
  const quick = [100, 4000, 8000, 12000].map(ts => say(ts, 'agent', 'A step'));
  assert.equal(taskParts(model(quick, { end: 14000 }), { from: 0, to: 14000 }).length, 1, `nothing under ${STILL_MS} ms is cut`);
});

test('the plan has the frames of its parts, and an empty recording plays whole', () => {
  const m = model([say(100, 'person', 'Look'), say(80000, 'agent', 'Here it is')]), plan = taskPlan(m, { range, fps: 15 }), { spans } = plan.scenes[0];
  assert.equal(plan.frames, spans.reduce((n, s) => n + s.frames, 0));
  assert.ok(Math.abs(plan.frames / 15 * 1000 + plan.skippedMs - 120000) < 200, 'what plays and what is left out make the recording');
  assert.deepEqual(spans.map(s => !!s.later), spans.map((_, i) => i > 0));
});

test('a tab keeps its picture over a short moment without a page, never over a longer one or over a page left out', () => {
  const page = (ts, until, since = ts) => ({ ts, until, since, meta: since }), of = pages => ({ tab: { tabId: 1, start: 0, end: 60000, life: [], navs: [] }, pages });
  const m = { start: 0, end: 60000, heldFrom: Infinity, heldTo: Infinity };
  const short = pageGap(m, of([page(0, 10000), page(12000, 60000, 10000)]), 11000);
  assert.ok(short && Math.abs(short.from - 10000) <= 50 && Math.abs(short.to - 12000) <= 50);
  for (const T of [10000, 10500, 13900]) assert.equal(pageGap(m, of([page(0, 10000), page(14000, 60000, 10000)]), T), null, 'four seconds: nothing is held, not even at first');
  assert.equal(pageGap(m, of([page(0, 10000), page(12000, 60000, 11500)]), 11000), null, 'another page stood between');
  assert.equal(pageGap(m, of([page(12000, 60000, 10000)]), 11000), null, 'the first page of a tab has none before it');
  assert.equal(pageGap(m, of([page(0, 10000)]), 11000), null, 'no page came');
  assert.equal(pageGap(m, of([page(0, 60000)]), 11000), null);
});

test('one agent with few tabs has the room of the lists, by the tabs of the whole recording', () => {
  const cross = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, far = r => r.x + r.w;
  for (const one of [1, 2, 3, 6]) for (const ratio of [.5, .625, 1, 2]) for (const slots of [0, 1, 2]) {
    const tabs = Math.max(slots, one), at = taskLayout({ slots, tabs, one, ratio }), boxes = [at.chat, at.tabsHead, ...at.slots, ...at.cells].filter(Boolean);
    boxes.forEach((a, i) => { assert.ok(far(a) <= LAYOUT.W && a.y + a.h <= LAYOUT.top + LAYOUT.height, JSON.stringify([one, ratio, slots, a])); for (const b of boxes.slice(i + 1)) assert.ok(!cross(a, b), JSON.stringify([one, ratio, slots, a, b])); });
    assert.equal(at.cells.length, one <= 2 ? 0 : tabs);
    for (const s of at.slots) assert.equal(s.w, one <= 2 ? 1152 : 948);
  }
  assert.deepEqual(taskLayout({ slots: 1, tabs: 7, one: 7 }), taskLayout({ slots: 1, tabs: 7 }), 'with more tabs as before');
  assert.equal(taskLayout({ slots: 1, tabs: 1, one: 1, ratio: 632 / 1280 }).slots[0].h, 32 + 569);
});

test('what a click did is seen when it comes, also half a minute later; a clock, a spinner and a ticker are not news', () => {
  const node = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes }), text = (id, textContent) => ({ type: 3, id, textContent });
  const page = [{ type: 4, timestamp: 0, data: { href: 'https://a.test/', width: 1280, height: 800 } }, { type: 2, timestamp: 1, data: { node: { type: 0, id: 1, childNodes: [node(2, 'html', {}, [node(3, 'body', {}, [
    node(4, 'p', {}, [text(5, '12:00:00')]), node(6, 'div'), node(7, 'aside'), node(8, 'div', { style: 'display: none' }, [text(9, 'Your order is on its way')])])])] } } }];
  const mut = (ts, d) => ({ type: 3, timestamp: ts, data: { source: 0, texts: [], attributes: [], removes: [], adds: [], ...d } });
  const click = ts => ({ tabId: 1, ts, kind: 'click' });
  const parts = (events, clicks = [10000, 60000]) => taskParts(model([], { end: 90000, steps: clicks.map(click), tabs: [{ tabId: 1, start: 0, end: 90000, navs: [{ ts: 0, url: 'https://a.test/' }], clicks: [], inputs: [], scrolls: [], events: [...page, ...events] }] }), { from: 0, to: 90000 });
  // as the recorder writes it: an element, and its words as a node of their own
  const row = (id, words, parentId = 6) => ({ adds: [{ parentId, nextId: null, node: node(id, 'div') }, { parentId: id, nextId: null, node: text(id + 1, words) }] });
  const without = parts([]);
  for (const ts of [14000, 40000]) {
    const got = parts([mut(ts, row(20, 'Saved')), mut(ts + 2000, { removes: [{ parentId: 6, id: 20 }] })]);
    assert.ok(plays(got, ts, ts + 2000), `the note is seen from ${ts}: ${JSON.stringify(got)}`);
    assert.ok(!plays(got, 25000, 26000) && !plays(got, 50000, 51000), 'and the wait around it is still cut');
  }
  const late = parts([mut(12500, row(20, 'Loading the list')), mut(38000, row(30, 'Eleven places were found near the river, the first is open today'))]);
  assert.ok(plays(late, 12500, 14500) && plays(late, 38000, 40000), 'the result after a word that it loads');
  assert.ok(plays(parts([mut(33000, { attributes: [{ id: 8, attributes: { style: 'display: block' } }] })]), 33000, 35000), 'words that were hidden until then');
  const every = (ms, make) => Array.from({ length: Math.floor(89000 / ms) }, (_, i) => mut((i + 1) * ms, make(i)));
  assert.ok(!plays(parts(every(5000, i => ({ texts: [{ id: 5, value: `12:00:${10 + i}` }] }))), 30000, 30500), 'a clock');
  assert.deepEqual(parts([mut(20000, { adds: [{ parentId: 6, node: node(20, 'div', { class: 'spinner' }) }] })]), without, 'a spinner');
  assert.ok(!plays(parts(every(3000, i => row(100 + 2 * i, 'Another offer of the day', 7)), [12000, 60000]), 39000, 39500), 'a ticker that ran before the click');
});

test('after a frame that was refused nothing of the canvas is kept', () => {
  const tile = { visible: true, r: {}, veilKey: '', el: { classList: { contains: () => false } }, screen: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 4, height: 4 }) },
    tab: { tabId: 1, start: 0, end: 60000, life: [], navs: [] }, pages: [{ ts: 0, until: 10000, since: 0, meta: 0 }, { ts: 12000, until: 60000, since: 10000, meta: 10000 }] };
  const stage = { tiles: new Map([[1, tile]]), model: { start: 0, end: 60000, heldFrom: Infinity, heldTo: Infinity } }, copied = [];
  globalThis.OffscreenCanvas = class { getContext() { return { drawImage: c => copied.push(c.shows) }; } };
  const canvas = { shows: '', getContext: () => ({ drawImage() {} }) };
  const run = refused => {
    const held = new HeldPages({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 4 }) }, 4);
    tile.veilKey = ''; canvas.shows = 'checked'; copied.length = 0;
    held.before(canvas, stage, 9800); held.after(canvas, 9800);
    if (refused) { held.before(canvas, stage, 9900); canvas.shows = 'refused'; }
    tile.veilKey = 'missing';
    held.before(canvas, stage, 10100);
    return [copied.slice(), held.kept.size];
  };
  assert.deepEqual(run(false), [['checked'], 1]);
  assert.deepEqual(run(true), [[], 0]);
  delete globalThis.OffscreenCanvas;
});
