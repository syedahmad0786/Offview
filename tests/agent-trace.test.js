import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/detect.js';
import { traceFixture } from './trace-fixture.mjs';
import { agentTrace } from '../extension/core/agent-trace.js';
import { buildReplayOverview, buildSession, privateModel } from '../extension/core/session.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { maskChat, asideTranscript } from '../extension/core/conversation.js';
import { buildScenePlan } from '../extension/core/export-scenes.js';
import { asideRows } from '../extension/agent/aside-chat.js';
import { traceFacts } from '../extension/core/trace-facts.js';

test('trace joins a skill to its real read, counts tools once, and never guesses what a repl title opened', () => {
  const model = buildSession(traceFixture());
  const trace = agentTrace(model);
  assert.deepEqual(trace.tools.map(t => [t.name, t.count, t.first - model.start]), [
    ['read_file', 1, 500], ['repl', 2, 1400], ['web_search', 1, 5200], ['web_fetch', 1, 6200], ['bash', 1, 15100],
  ]);
  assert.deepEqual(trace.skills, [{ name: 'Sky Atlas', count: 1, first: model.start + 500 }]);
  assert.deepEqual(trace.groups.map(g => g.name), ['sky-atlas', 'atlas.example', 'Searches']);
  assert.deepEqual(trace.sources.map(s => [s.value, s.uses, s.cited]), [
    ['sky-atlas/SKILL.md', [0], false], ['https://atlas.example/venus', [2, 3, 5], true],
    ['moons of Mars and Venus', [4], false], ['https://atlas.example/mars', [7, 8], true],
  ]);
  assert.deepEqual(trace.steps[1].sources, []);
  assert.deepEqual(trace.replies[0].sources.map(s => s.step), [2, 7]);
  assert.deepEqual(trace.steps[0].reason, { hidden: true, text: model.chat[1].text });
  assert.deepEqual(trace.steps[1].reason, { hidden: false, text: model.chat[3].text });
  assert.equal(trace.steps[2].reason, undefined);
  assert.equal(trace.steps[4].reason, undefined);
});

test('trace-only reads leave Studio conversation, visible rows, storyboard and video clock unchanged', () => {
  const dump = traceFixture(), current = buildSession(dump);
  dump.steps = dump.steps.filter(m => m.intent !== 'trace').map(({ trace, ...m }) => m);
  const before = buildSession(dump);
  assert.deepEqual(current.chat, before.chat);
  assert.deepEqual(asideTranscript(current.chat), asideTranscript(before.chat));
  assert.deepEqual(current.steps, before.steps);
  assert.equal(current.start, before.start);
  assert.equal(current.end, before.end);
  const cut = m => buildScenePlan(m, { range: { from: m.start, to: m.end }, layout: 'director', skip: true, fps: 15, speed: 1 });
  assert.deepEqual(cut(current), cut(before));
  assert.doesNotMatch(JSON.stringify(asideTranscript(current.chat)), /conventions|call|sky-atlas\/SKILL/);
});

test('same task, exact token, unambiguous URL and chronological evidence are required for links', () => {
  const call = 'd'.repeat(24);
  const rows = [
    { ts: 5, role: 'agent', task: 2, intent: 'plan', text: 'Not the same task' },
    { ts: 6, role: 'agent', task: 1, text: 'Used read_file', trace: { tool: 'read_file', call, sources: [{ kind: 'file', value: 'docs/page' }] } },
    { ts: 7, role: 'agent', task: 2, text: 'Used skill', trace: { skill: 'Other', call } },
    { ts: 8, role: 'agent', task: 2, text: 'Visit', trace: { tool: 'navigate', sources: [{ kind: 'page', value: 'https://example.org/page' }] } },
    { ts: 9, role: 'agent', task: 1, text: 'Visit', trace: { tool: 'navigate', sources: [{ kind: 'page', value: 'https://example.org/incomplete', partial: true }] } },
    { ts: 10, role: 'agent', task: 1, intent: 'result', text: '[Other](https://example.org/page) https://example.org/future [Different](https://example.org/incomplete)' },
    { ts: 11, role: 'agent', task: 1, text: 'Visit', trace: { tool: 'navigate', sources: [{ kind: 'page', value: 'https://example.org/future' }] } },
  ];
  const trace = agentTrace({ tabs: [], steps: [], chat: rows });
  assert.equal(trace.steps[0].skill, undefined);
  assert.equal(trace.steps[0].reason, undefined);
  assert.deepEqual(trace.replies[0].sources, []);
  assert.ok(trace.sources.every(s => !s.cited));
});

test('legacy and non-Aside conversations use only recorded actions, known labels and pages', () => {
  const chat = [
    { ts: 10, role: 'agent', intent: 'action', src: 'aside', text: 'Used repl (4×), read_file' },
    { ts: 11, role: 'agent', intent: 'action', src: 'aside', text: 'Used Collect facts skill' },
    { ts: 12, role: 'agent', intent: 'action', src: 'post', text: 'Used guessed_tool' },
    { ts: 13, role: 'agent', intent: 'result', text: 'See https://unopened.example/.' },
  ];
  const trace = agentTrace({ tabs: [{ tabId: 1, start: 1, url: 'https://visit.example/' }], steps: [], chat });
  assert.deepEqual(trace.tools.map(t => [t.name, t.count]), [['repl', 4], ['read_file', 1]]);
  assert.deepEqual(trace.skills.map(s => s.name), ['Collect facts']);
  assert.deepEqual(trace.sources.map(s => s.value), ['https://visit.example/']);
  assert.equal(agentTrace({ chat: [] }), null);
});

test('an initial recorded page precedes its click; only the last answer per task and turn proves a citation', () => {
  const url = 'https://visit.example/initial';
  const model = {
    tabs: [{ tabId: 1, start: 1, firstUrl: url, navs: [{ ts: 1, url }, { ts: 3, url }] }],
    steps: [{ tabId: 1, ts: 3, kind: 'click', verb: 'Clicked', target: 'Next', url }],
    chat: [
      { ts: 2, role: 'person', task: 1, text: 'First question' },
      { ts: 4, role: 'agent', task: 1, intent: 'result', text: url },
      { ts: 5, role: 'agent', task: 2, intent: 'result', text: 'Other task' },
      { ts: 6, role: 'agent', task: 1, intent: 'result', text: 'No link here' },
      { ts: 7, role: 'person', task: 1, text: 'Second question' },
      { ts: 8, role: 'agent', task: 1, intent: 'result', text: `[Page](${url})` },
    ],
  };
  const trace = agentTrace(model);
  assert.deepEqual(trace.steps.map(s => [s.ts, s.title]), [[1, 'Page recorded'], [3, 'Clicked Next']]);
  assert.deepEqual(trace.replies.map(m => [m.ts, m.sources.length]), [[5, 0], [6, 0], [8, 1]]);
  assert.equal(agentTrace(model, { from: 1, to: 4 }).sources[0].cited, false);
});

test('the guide includes ranged, blurred sources and first uses but never reasoning or hidden facts', () => {
  const dump = traceFixture();
  const search = dump.steps.find(s => s.trace?.tool === 'web_search');
  search.trace.sources[0].value = 'mars for pat@example.org';
  const model = buildSession(dump);
  const md = buildSopMarkdown(model, { blur: true, detect: globalThis.ABX.detect });
  assert.match(md, /## Sources[\s\S]*mars for \\\[email\\\][\s\S]*## Tools and skills[\s\S]*repl\*\* — 2× · first used at 0:01/);
  assert.doesNotMatch(md, /pat@|source conventions/);
  const scoped = buildSopMarkdown(model, { range: { from: model.start + 7000, to: model.end } }).split('## Sources')[1];
  assert.doesNotMatch(scoped, /SKILL|venus|search/);
  assert.match(scoped, /mars/);
  const masked = privateModel(model, url => url?.includes('atlas.example'));
  assert.ok(agentTrace(masked).sources.every(s => s.kind !== 'page' || s.value === 'https://atlas.example/'));
  masked.traceRows.at(-1).text = 'https://atlas.example/';
  assert.deepEqual(agentTrace(masked).replies[0].sources, []);
  assert.doesNotMatch(buildSopMarkdown(model, { chat: false }), /## Sources|Tools and skills/);
  dump.session.chatHidden = true;
  const hidden = buildSession(dump);
  assert.equal(agentTrace(hidden), null);
  assert.equal(hidden.traceRows, undefined);
  assert.ok(maskChat(dump.steps, dump.session).every(s => !s.trace));
  assert.doesNotMatch(buildSopMarkdown(hidden), /## Sources|Tools and skills|pat@|source conventions|sky-atlas/);
});

test('guides quote readable reply labels without changing which recorded sources were cited', () => {
  const dump = traceFixture();
  const reply = dump.steps.find(s => s.intent === 'result');
  reply.text = 'Result: [Venus](https://atlas.example/venus) has **no moons**. [Mars](https://atlas.example/mars) has two.\n' +
    '**Read [comments](https://news.example/item?id=9780199389414):** [<b>note](javascript:void(0)) for pat@example.org.\n' +
    '[Video](file:///C:/Local/movie.mp4) and [guide](C:\\Local\\notes.md) attached.\nCheck `C:\\Local\\notes.md` before sending.';
  const model = buildSession(dump);
  const before = agentTrace(model);
  const md = buildSopMarkdown(model, { blur: true, detect: globalThis.ABX.detect });
  assert.match(md, /> \*\*Result:\*\* Venus has no moons\. Mars has two\.\n> Read comments: \\<b\\>note for \\\[email\\\]\.\n> Video and guide attached\./);
  assert.match(md, /> Check \\\[local file\\\] before sending\./);
  assert.doesNotMatch(md, /https?:|javascript:|file:|9780199389414|pat@|Local|news\.example/);
  assert.equal(md.match(/Linked in reply/g).length, 2);
  assert.deepEqual(agentTrace(model), before);
  assert.equal(model.chat.at(-1).text, reply.text);
});

test('transcript guides format the coding reply but quote input and shell syntax literally', () => {
  const { session, steps: [ask] } = traceFixture();
  const text = 'Read [notes](docs) **first**.';
  const steps = ['instruction', 'command', 'output', 'result'].map((intent, i) => ({
    ...ask, ts: ask.ts + i * 1000, role: i ? 'agent' : 'person', src: 'codex', agent: 'codex', intent, text,
  }));
  const md = buildSopMarkdown(buildSession({ session, tabs: [], chunks: [], steps }));
  assert.equal(md.split('Read \\[notes\\](docs) \\*\\*first\\*\\*.').length - 1, 3);
  assert.match(md, /> \*\*Result · 0:03:\*\* Read notes first\./);
});

test('reply guides keep fenced examples literal and format only the surrounding prose', () => {
  for (const src of ['aside', 'codex', 'claude']) {
    const { session, steps: [ask] } = traceFixture();
    session.startedBy = { agent: src };
    const text = ['Read [the guide](docs).', '````js', 'const s = "[label](docs)";', '```', 'const b = "**bold**";',
      '````', 'Then **[continue](next)**.', '  ~~~', 'pat@example.org [literal](here)', '  ~~~', 'Use [this](end).',
      '```', '[unfinished](sample)'].join('\r\n');
    const steps = [{ ...ask, src, agent: src }, { ...ask, src, agent: src, role: 'agent', ts: ask.ts + 1000,
      intent: 'result', text: src === 'aside' ? 'Result: ' + text : text }];
    const md = buildSopMarkdown(buildSession({ session, tabs: [], chunks: [], steps }), { blur: true, detect: globalThis.ABX.detect });
    assert.match(md, /Read the guide\.[\s\S]*const s = "\\\[label\\\]\(docs\)";[\s\S]*const b = "\\\*\\\*bold\\\*\\\*";/);
    assert.match(md, /Then continue\.[\s\S]*\\\[email\\\] \\\[literal\\\]\(here\)[\s\S]*Use this\.[\s\S]*\\\[unfinished\\\]\(sample\)/);
    assert.doesNotMatch(md, /pat@/);
  }
});

test('full and indexed Studio use the same facts, and a trim also excludes earlier page metadata', () => {
  const dump = traceFixture();
  const { startedAt: start, endedAt: end } = dump.session;
  const indexed = () => buildReplayOverview({ session: dump.session, start, end, pages: dump.chunks }, dump.tabs, dump.steps);
  assert.deepEqual(agentTrace(indexed()), agentTrace(buildSession(dump)));
  dump.session.trim = { from: start + 7000, to: end };
  for (const model of [buildSession(dump), indexed()]) {
    assert.deepEqual(agentTrace(model).sources.map(s => s.value), ['https://atlas.example/mars']);
    assert.doesNotMatch(buildSopMarkdown(model).split('## Sources')[1], /venus|SKILL|web\\_search/);
  }
});

test('only reviewed facts cross the bridge, and controls are scrubbed on write', () => {
  const trace = { tool: 'read_file', code: 'DROP', call: 'not an id', sources: [
    { kind: 'page', value: 'https://example.org/path?key=DROP', payload: 'DROP' },
    { kind: 'file', value: 'C:\\Users\\person\\DROP.txt' },
    { kind: 'file', value: 'docs/readme' },
    { kind: 'search', value: 'sensitive' },
    { kind: 'other', value: 'DROP' },
  ] };
  const [row] = asideRows([{ at: 1000, task: 1, role: 'agent', kind: 'trace', text: 'Used read_file', trace }]);
  assert.doesNotMatch(JSON.stringify(row), /DROP|not an id/);
  assert.equal(row.kind, 'trace');
  assert.deepEqual(traceFacts(row.trace, s => s.replace('sensitive', '[typed]')).sources, [
    { kind: 'page', value: 'https://example.org/path', partial: true },
    { kind: 'file', value: 'docs/readme' }, { kind: 'search', value: '[typed]' },
  ]);
});

test('200 steps retain every source, first-use time and only the final matching citation', () => {
  const model = buildSession(traceFixture(true)), trace = agentTrace(model);
  assert.equal(trace.steps.length, 200);
  assert.equal(trace.sources.length, 200);
  assert.deepEqual(trace.tools.map(t => t.count), [100, 99]);
  assert.deepEqual(trace.skills, [{ name: 'Orbit checks', count: 9, first: model.start + 20000 }]);
  assert.equal(trace.replies[0].sources[0].step, 199);
  assert.equal(trace.sources.filter(s => s.cited).length, 1);
});
