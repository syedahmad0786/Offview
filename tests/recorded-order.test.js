import test from 'node:test';
import assert from 'node:assert/strict';
import { compileEdit, sourceTime, outputTime } from '../extension/core/edit-list.js';
import { asideFrame, asideHtml, asideSpans, asideVideoLayout } from '../extension/core/aside-display.js';
import { directStory } from '../extension/core/story.js';
import { storyForPlan, planFromStory, spanTime } from '../extension/core/walkthrough-plan.js';
import { mergeConsent } from '../extension/agent/consent.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';

const recorded = tl => compileEdit({ offviewEdit: 1, cards: { task: true } }, tl);

test('the earlier message-only grant cannot authorize the expanded reader', () => {
  const old = mergeConsent({ asideChat: true }, { enabled: true });
  assert.equal(old.asideDetail, undefined);
  const current = mergeConsent(old, { asideChat: true });
  assert.equal(mergeConsent(current, { enabled: false }).asideDetail, true);
  const off = mergeConsent(current, { asideChat: false });
  assert.equal(off.asideChat, false);
  assert.equal(off.asideDetail, undefined);
});

test('recorded order follows the transcript, rapid returns and duplicate pages, without note substitutions', () => {
  const tl = timeline({
    lanes: [lane(1, 'one.test'), lane(2, 'one.test', { copyOf: 1 })],
    steps: [step(3000, 1, 'Inspect'), step(5150, 2, 'Confirm'), step(6200, 1, 'Return')],
    notes: [{ t: 100, title: 'Task', text: 'Short summary' }],
    conversation: [
      { t: 0, role: 'person', text: 'Inspect  both\norders.' },
      { t: 0, role: 'agent', kind: 'thinking', text: 'Check status first.' },
      { t: 2000, role: 'agent', kind: 'action', text: 'Check the list' },
      { t: 4100, role: 'agent', kind: 'question', text: 'Compare them?' },
      { t: 4300, role: 'person', text: 'Yes.' },
      { t: 11000, role: 'agent', text: 'Done.' },
    ].map(m => ({ ...m, src: 'aside', task: 1 })),
  });
  const c = recorded(tl);
  assert.deepEqual(c.errors, []);
  assert.equal(c.camera, 'off');
  assert.deepEqual(c.chat.map(m => m.text), tl.conversation.filter(m => m.kind !== 'thinking').map(m => m.text));
  assert.deepEqual(c.items.map(i => i.asideThrough || -i.lane), [2, -1, 3, 4, -2, -1, 5]);
  assert.ok(tl.steps.every(s => c.items.some(i => i.lane === s.lane && i.from <= s.t && s.t < i.to && i.speed === 1)));
  assert.ok(recorded({ ...tl, chatInVideo: false }).items.every(i => i.kind === 'clip'));
});

test('no tool-only cut, paraphrased Task, stale progress closer, private thinking or Markdown file URLs', () => {
  const tl = timeline({ lanes: [lane(1, 'venus.test'), lane(2, 'mars.test')], steps: [step(3000, 1, 'Check'), step(9000, 2, 'Check')],
    notes: [{ title: 'Task', text: 'Short summary', t: 500 }],
    conversation: [{ t: 0, role: 'person', text: 'Record this: compare the moons.' },
      { t: 400, kind: 'thinking', text: 'HIDDEN' }, { t: 420, kind: 'checklist', text: 'HIDDEN list' },
      { t: 900, kind: 'action', text: 'Open Venus' }, { t: 4500, text: 'I’ll open Mars now.' }, { t: 5100, kind: 'action', text: 'Visit Mars' }]
      .map(m => ({ role: 'agent', src: 'aside', task: 1, ...m })) });
  for (const cut of [recorded(tl), compileEdit(directStory(tl).edit, tl)]) {
    assert.ok(cut.ok);
    assert.equal(cut.items.at(-1).lane, 2);
    assert.equal(cut.items.filter(i => i.kind === 'card').length, 2);
    assert.doesNotMatch(JSON.stringify(cut), /Short summary|HIDDEN/);
  }
  const parts = asideSpans({ role: 'agent', text: '**Mars: 2 moons** [watch video](file:///C:/Local/Desktop/test.mp4) and [guide](C:\\Local\\notes.md)' });
  assert.deepEqual(parts.map(p => p.text).join(''), 'Mars: 2 moons watch video and guide');
  assert.deepEqual(parts.filter(p => p.style).map(p => p.style), ['strong', 'link', 'link']);
});

test('a path with a style inside it is hidden as one path where it is drawn, and what search reads stays', () => {
  const hidden = text => asideSpans({ role: 'agent', text }, { across: true }).map(p => p.text).join('');
  for (const [text, shown] of [
    ['In /home/x/**report**/a.txt', 'In [local file]'], ['In /home/x/`report`/a.txt', 'In [local file]'], ['In /home/x/[report](y)/a.txt', 'In [local file]'], ['In **/home/x**/report', 'In [local file]'],
    ['In /home/x/**report.pdf** is all of it', 'In [local file] is all of it'], ['In /home/x/**rep**ort is all', 'In [local file] is all'], ['In /home/x/**Übung**/`größe`/a', 'In [local file]'],
    ['In /home/x/My **Report**/a.txt', 'In [local file]'], ['In ~/**plans**/a', 'In [local file]'], ['In /**home**/x/a', 'In [local file]'], ['In C:\\Users\\x\\**Report**\\a.txt', 'In [local file]'], ['In \\\\**srv**\\x\\a', 'In [local file]'],
    // the beginning itself in pieces
    ['Saved **C:**\\Users\\Fixture\\Reports\\trial.txt', 'Saved [local file]'], ['Saved C:**\\Users\\Fixture\\Reports\\trial.txt**', 'Saved [local file]'], ['Saved **file:**///home/x/**report**/a.txt', 'Saved [local file]'],
    ['Saved `file:/`//home/x/a.txt', 'Saved [local file]'], ['In \\**\\srv**\\x\\a', 'In [local file]'], ['In ~**/plans**/a', 'In [local file]'], ['/home/x/a**.**txt is ready', '[local file] is ready'], ['`/home/x/a`**.** Next', '[local file]. Next'],
    ['In [local file]`report`/a.txt', 'In [local file]'], ['/home/x/**one**/a\n/home/x/**two**/b', '[local file]\n[local file]'],
    // words after a path, or between two, are no part of it
    ['Saved `/home/x/a.md`, **done**', 'Saved [local file], done'], ['Saved `/home/x/a.md` and **done**.', 'Saved [local file] and done.'], ['`/home/x/a.md` and `src/b.js`', '[local file] and src/b.js'], ['See `/home/x/a.md`. **Next** step', 'See [local file]. Next step'],
    ['/home/x/a\n**Next** step', '[local file]\nNext step'], ['**Total** and/or **more**', 'Total and/or more'], ['`/a/b` (**new**)', '[local file] (new)'], ['5 / **2** kg', '5 / 2 kg'],
  ]) assert.equal(hidden(text), shown, text);
  assert.equal(asideHtml({ role: 'agent', text: 'In /home/x/**report**/a.txt and **bold**' }, s => s), 'In [local file]<span class="aside-strong">bold</span>');
  assert.equal(asideHtml({ role: 'agent', text: 'In `/home/x/`**report** and **bold**' }, s => s), 'In <span class="aside-code">[local file]</span> and <span class="aside-strong">bold</span>');
  for (const m of [{ role: 'person' }, { role: 'agent', intent: 'command' }]) assert.deepEqual(asideSpans({ ...m, text: 'In /home/x/**report**/a' }, { across: true }), [{ text: 'In [local file]', style: '' }]);
  assert.deepEqual(asideSpans({ role: 'agent', text: 'In /home/x/**report**/a.txt' }).map(p => p.text), ['In [local file]', 'report', '[local file]']);
});

test('reply labels are inert even in bold, but requests, terminal rows and inline code stay literal', () => {
  const text = '**Read [comments](https://story.example/item?id=[number]):** [report [email]](https://news.example/a_(b))';
  const row = { role: 'agent', text };
  assert.deepEqual(asideSpans(row), [
    { text: 'Read comments:', style: 'strong' }, { text: ' ', style: '' }, { text: 'report [email]', style: 'link' },
  ]);
  const html = asideHtml({ ...row, text: '[<b>label](javascript:void(0))' }, s => s.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  assert.equal(html, '<span class="aside-link">&lt;b&gt;label</span>');
  for (const m of [{ role: 'person' }, { intent: 'command' }, { intent: 'output' }]) {
    assert.deepEqual(asideSpans({ ...row, ...m }), [{ text, style: '' }]);
  }
  assert.deepEqual(asideSpans({ ...row, text: '`[example](url)`' }), [{ text: '[example](url)', style: 'code' }]);
  assert.equal(row.text, text);
});

test('task replay treats links as code inside fences and as labels outside them', () => {
  const text = ['Result: ````js', 'const s = "[label](docs)";', '```', 'const b = "**[item](docs)**";', '````',
    '**Read [comments](discussion)**', '~~~', 'C:\\Local\\data.txt', '<b>[email](sample)'].join('\r\n');
  const row = { role: 'agent', intent: 'result', text };
  const spans = asideSpans(row);
  assert.equal(spans.map(s => s.text).join(''), [
    'Result:', 'const s = "[label](docs)";', '```', 'const b = "**[item](docs)**";', 'Read comments', '[local file]', '<b>[email](sample)',
  ].join('\n'));
  assert.ok(spans.some(s => s.style === 'code' && s.text.includes('[label](docs)')));
  assert.ok(!spans.some(s => s.style === 'link'));
  assert.match(asideHtml(row, s => s.replaceAll('<', '&lt;')), /&lt;b>\[email\]\(sample\)/);
});

test('recorded order never budgets away a changing wait, never drops a late step and omits still waits', () => {
  const durationMs = 22 * 60000;
  const steps = Array.from({ length: 21 }, (_, i) => step(1000 + 60000 * i, 1, 'Next'));
  const tl = timeline({ durationMs, lanes: [lane(1, 'read.test', { toMs: durationMs })], steps,
    changing: [{ lane: 1, fromMs: 0, toMs: durationMs }] });
  const c = recorded(tl);
  assert.deepEqual(c.errors, []);
  const fast = c.items.filter(i => i.speed > 1);
  assert.equal(fast.length, 21);
  assert.equal(fast.reduce((n, i) => n + i.frames, 0) / c.fps, 126);
  assert.equal(recorded({ ...tl, changing: [] }).items.length, 21);
  const messages = Array.from({ length: 250 }, (_, i) => ({ role: 'agent', text: 'Checking', t: i * 100 }));
  const long = recorded({ ...tl, conversation: messages });
  assert.ok(long.ok);
  assert.equal(long.chat.length, 250);
  assert.ok(long.items.at(-1).to > steps.at(-1).t);
});

test('changing waits stay on their own side of a chat message', () => {
  const tl = timeline({ durationMs: 27000, lanes: [lane(1, 'read.test', { toMs: 27000 })],
    steps: [step(1000, 1, 'Open'), step(21000, 1, 'Inspect')],
    conversation: [{ role: 'agent', t: 14000, text: 'Halfway.' }],
    changing: [{ lane: 1, fromMs: 2000, toMs: 26000 }] });
  const c = recorded(tl);
  const i = c.items.findIndex(item => item.asideAt === 14000);
  assert.ok(i > 0 && c.items.slice(0, i).every(item => item.to <= 14000));
  assert.ok(c.items.slice(i + 1).every(item => item.from >= 14000));
  assert.equal(c.items.at(-1).to, 27000);
});

test('a late tool cannot postpone speech across a changing browser wait', () => {
  const c = recorded(timeline({
    durationMs: 20000,
    lanes: [lane(1, 'wait.test', { toMs: 20000 })],
    steps: [step(1000, 1, 'Open')],
    conversation: [{ role: 'agent', t: 3000, text: 'I will check.' }, { role: 'agent', kind: 'action', t: 15000, text: 'Inspect' }],
    changing: [{ lane: 1, fromMs: 0, toMs: 20000 }],
  }));
  const i = c.items.findIndex(item => item.asideAt === 3000);
  assert.ok(i > 0, JSON.stringify(c.items));
  assert.ok(c.items.slice(0, i).every(item => item.to <= 3000));
  assert.ok(c.items.slice(i + 1).some(item => item.from === 3000 && item.to === 15000 && item.speed > 1));
  assert.ok(c.items.some(item => item.from === 15000 && item.tool === 1));
  const plan = planFromStory(storyForPlan(c, { lanes: [{ lane: 1, tabId: 7 }], start: 70000, fps: c.fps }));
  assert.ok(plan.scenes.some(s => s.spans.some(p => p.from === 85000 && p.tool === 1)));
});

test('Studio retains each opening boundary and the range for progressively revealed titles', () => {
  const c = recorded(timeline({ lanes: [lane(1, 'intro.test')], steps: [step(3000, 1, 'Open')],
    conversation: [
      { role: 'person', t: 0, text: 'First request' },
      { role: 'agent', t: 0, text: 'A long introduction\n'.repeat(100) },
      { role: 'agent', kind: 'action', t: 100, text: 'Open' },
      { role: 'agent', kind: 'action', t: 200, text: 'Check' },
    ] }));
  const story = storyForPlan(c, { lanes: [{ lane: 1, tabId: 7 }], start: 70000, fps: c.fps });
  const cards = planFromStory(story).scenes.flatMap(s => s.notes || []);
  assert.deepEqual(cards.map(n => [n.asideAt, n.asideFrom, n.asideThrough]), [[70000, 0, 1], [70000, 1, 4]]);
  const [ask, intro] = cards;
  assert.equal(asideFrame(ask, ask.frames - 1, c.fps).through, 1);
  assert.deepEqual(asideFrame(intro, 0, c.fps), { through: 2, progress: 0 });
  assert.deepEqual(asideFrame(intro, intro.frames - 2 * c.fps - 1, c.fps), { through: 2, progress: 1 });
  assert.equal(asideFrame(intro, intro.frames - 2 * c.fps, c.fps).through, 3);
  assert.equal(asideFrame(intro, intro.frames - 1, c.fps).through, 4);
});

test('a tool title 244 ms before Stop stays readable without advancing past the last page frame', () => {
  const tl = timeline({ durationMs: 9000, lanes: [lane(1, 'atlas.test')],
    steps: [step(3000, 1, 'Reveal Mars')],
    conversation: [{ t: 8756, role: 'agent', kind: 'action', text: 'Stop and verify the export' }] });
  for (const fps of [15, 30]) {
    const c = compileEdit({ offviewEdit: 1, cards: { task: true }, fps }, tl);
    assert.deepEqual(c.errors, []);
    const last = c.items.at(-1);
    assert.equal(last.tool, 0);
    assert.ok(last.frames / fps >= 1.5);
    assert.equal(sourceTime(last, 0, fps), 8756);
    assert.equal(sourceTime(last, last.frames - 1, fps), 8999);
    const plan = planFromStory(storyForPlan(c, { lanes: [{ lane: 1, tabId: 7 }], start: 70000, fps }));
    const span = plan.scenes.at(-1).spans.at(-1);
    assert.equal(span.frames, last.frames);
    assert.equal(spanTime(span, (span.frames - 1) * plan.dt), 78999);
  }
});

test('a rapid tab change and Stop preserve action lead and hold on the output clock', () => {
  const tl = timeline({ durationMs: 3500, lanes: [lane(1, 'venus.test'), lane(2, 'mars.test')],
    steps: [step(2000, 1, 'Reveal'), step(3000, 2, 'Open'), step(3300, 2, 'Check')],
    conversation: [{ t: 2050, role: 'agent', text: 'Checking the second page.' }] });
  const c = recorded(tl);
  assert.deepEqual(c.errors, []);
  const [a, response, b] = c.items;
  assert.equal(response.asideAt, 2050);
  assert.equal(a.to, 2050);
  assert.equal(sourceTime(a, a.frames - 1, c.fps), 2049);
  assert.equal(outputTime(c, 2000), 700);
  assert.ok(a.frames / c.fps >= 2.2);
  assert.ok(b.frames / c.fps >= 2.5);
  assert.equal(outputTime(c, 3300) - outputTime(c, 3000), 300);
  assert.ok(c.durationMs - outputTime(c, 3300) >= 1500);
  const quick = recorded({ ...tl, conversation: [{ t: 2990, role: 'agent', text: 'Go.' }] });
  const short = quick.items.at(-1);
  assert.equal(short.from, 2990);
  assert.ok(short.frames / quick.fps >= 2.5);
  assert.equal(sourceTime(short, 0, quick.fps), 2990);
  assert.equal(sourceTime(short, 9, quick.fps), 2990);
  assert.equal(sourceTime(short, 15, quick.fps), 3300);
  assert.equal(sourceTime(short, short.frames - 1, quick.fps), 3499);
  const plan = planFromStory(storyForPlan(quick, { lanes: [{ lane: 1, tabId: 7 }, { lane: 2, tabId: 8 }], start: 70000, fps: quick.fps }));
  const span = plan.scenes.at(-1).spans.at(-1);
  for (let i = 0; i < span.frames; i++) assert.equal(Math.round(spanTime(span, i * plan.dt)) - 70000, sourceTime(short, i, quick.fps));
});

test('video chat uses a centered reading column in landscape and room for wrapping in portrait', () => {
  for (const [w, h] of [[1280, 720], [1920, 1080]]) {
    const { size, width } = asideVideoLayout(w, h);
    assert.ok(width >= .7 * w && width <= .8 * w);
    assert.ok(size >= h / 30);
  }
  const portrait = asideVideoLayout(1080, 1920);
  assert.ok(portrait.width >= 940 && portrait.width < 1080 && portrait.size >= 36);
});
