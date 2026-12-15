import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSession } from '../extension/core/session.js';
import { recordingDocument, matchingMoments, maskLearned, queryWords } from '../extension/core/library-search.js';
import { sopOptions } from '../extension/core/names.js';
import { traceFixture } from './trace-fixture.mjs';

const find = (doc, query) => matchingMoments(doc, queryWords(query))?.moments.map(({ kind, t, tabId }) => [kind, t, tabId]) ?? [];
const docOf = (dump, settings, key) => recordingDocument(buildSession(dump), settings, key);

test('page visits, file facts, skill joins, tool calls and command rows retain the Studio clock', () => {
  const doc = docOf(traceFixture());
  assert.deepEqual(find(doc, 'https://atlas.example/mars'), [['page', 9600, 42]]);
  assert.deepEqual(find(doc, 'Opened Mars'), [['page', 9600, 42]]);
  assert.deepEqual(find(doc, 'sky-atlas/SKILL.md'), [['file', 500, undefined]]);
  assert.deepEqual(find(doc, 'READ_FILE'), [['tool', 500, undefined]]);
  assert.deepEqual(find(doc, 'sky atlas'), [['file', 500, undefined], ['skill', 500, undefined]]);
  assert.deepEqual(find(doc, 'echo 2'), [['command', 15100, undefined]]);
  assert.deepEqual(find(doc, 'moon counts compare'), [['request', 0, undefined]]);
  assert.deepEqual(find(doc, 'Show moons'), [['step', 3800, 41], ['step', 12700, 42]]);
  assert.deepEqual(find(doc, 'echo SKILL.md'), []);
  assert.doesNotMatch(JSON.stringify(doc), /source conventions|not-a-source|abcdef1234567890/);
});

test('older sessions still have their title, date, host, visits, step text and legacy Aside actions', () => {
  const dump = traceFixture();
  dump.session.hosts = [{ name: 'Observatory', host: 'stars.example' }];
  dump.steps = dump.steps.filter(m => m.kind !== 'chat' || m.intent === 'action' || m.intent === 'instruction').map(({ trace, ...m }) => m);
  let doc = docOf(dump);
  assert.ok(matchingMoments(doc, queryWords('moon Observatory')));
  assert.ok(matchingMoments(doc, queryWords(new Date(dump.session.startedAt).toISOString().slice(0, 10))));
  assert.deepEqual(find(doc, 'Sky Atlas'), [['skill', 660, undefined]]);
  assert.deepEqual(find(doc, 'web_search'), [['tool', 5200, undefined]]);
  dump.steps = dump.steps.filter(s => s.kind !== 'chat');
  doc = docOf(dump);
  assert.deepEqual(find(doc, 'atlas.example/mars'), [['page', 8000, 42]]);
  assert.deepEqual(find(doc, 'show moons'), [['step', 2200, 41], ['step', 11100, 42]]);
  dump.session.trim = { from: dump.session.startedAt + 8000, to: dump.session.startedAt + 14500 };
  assert.deepEqual(find(docOf(dump), 'show moons'), [['step', 4700, 42]]);
  assert.deepEqual(find(docOf(dump), 'atlas.example/venus'), []);
});

test('mask before matching or returning a title, source, command or neighboring text', () => {
  const dump = traceFixture();
  const key = globalThis.ABX.detect.newTypedKey();
  dump.session.typed = { h: [...globalThis.ABX.detect.typedHashes(key, 'Hestoria')] };
  dump.session.name = 'Orbit report · Kelvista user@example.net';
  dump.session.blurNodes = [{ text: 'Nightjar' }];
  dump.steps.find(s => s.intent === 'command').text = 'echo Kelvista Nightjar Hestoria 212-555-0160';
  dump.steps.find(s => s.intent === 'instruction').text = 'Check /home/localperson/private.md';
  const settings = { privateSites: ['atlas.example'], blur: { terms: ['Kelvista', 'sky-atlas'], enabled: false } };
  const doc = docOf(dump, settings, key);
  assert.ok(matchingMoments(doc, queryWords('Orbit report')));
  assert.deepEqual(find(doc, 'echo'), [['command', 15100, undefined]]);
  assert.deepEqual(find(doc, 'show moons'), []);
  assert.deepEqual(find(doc, 'atlas.example/mars'), []);
  for (const query of ['Kelvista', 'Hestoria', 'Nightjar', '555-0160', 'user@example.net', 'sky-atlas', 'localperson']) {
    assert.equal(matchingMoments(doc, queryWords(query)), null, query);
    assert.ok(!JSON.stringify(doc).includes(query), query);
  }
  assert.throws(() => docOf(dump, settings));
  dump.session.typed.overflow = true;
  assert.throws(() => docOf(dump, settings, key));
});

test('Hide removes conversation and trace facts but not independent browser evidence', () => {
  const dump = traceFixture();
  dump.session.chatHidden = true;
  const doc = docOf(dump);
  assert.doesNotMatch(JSON.stringify(doc), /SKILL.md|read_file|echo|compare them|used web|sky-atlas\//i);
  assert.deepEqual(find(doc, 'atlas.example/mars'), [['page', 9600, 42]]);
});

test('confirmed changes use masked file names and preserve same-time identities, never hunk contents', () => {
  const dump = traceFixture();
  dump.steps = ['weekday.mjs', '.env', 'overnight.mjs'].map(file => ({
    kind: 'chat', role: 'agent', src: 'codex', task: 1, intent: 'action', ts: dump.session.startedAt + 4000,
    text: 'Changed a file', change: { op: 'add', file, hunks: [{ lines: ['+UnsearchableLine'] }] },
  }));
  dump.steps.unshift({ kind: 'chat', role: 'person', src: 'codex', task: 1, intent: 'instruction', ts: dump.session.startedAt, text: 'Update the fare tables.' });
  const doc = docOf(dump);
  assert.deepEqual(find(doc, 'weekday.mjs'), [['file', 4000, undefined]]);
  assert.deepEqual(matchingMoments(doc, ['.mjs']).moments.map(m => m.change), [0, 2]);
  assert.doesNotMatch(JSON.stringify(doc), /UnsearchableLine|\.env/);
  assert.deepEqual(find(docOf(dump, { blur: { terms: ['weekday'] } }), 'weekday'), []);
  for (const hidden of ['codeHidden', 'chatHidden']) {
    dump.session[hidden] = true;
    assert.deepEqual(find(docOf(dump), '.mjs'), []);
    delete dump.session[hidden];
  }
});

test('a navigation before the first snapshot still finds the page at the start of replay', () => {
  const dump = traceFixture();
  dump.steps = dump.steps.filter(s => s.kind === 'nav');
  dump.steps[0].ts -= 100;
  assert.deepEqual(find(docOf(dump), 'atlas.example/venus'), [['page', 0, 41]]);
});

test('formatted plans preserve word boundaries for names learned during the final mask pass', () => {
  const dump = traceFixture();
  const person = dump.chunks[0].events[1].data.node.childNodes[1].childNodes[1].childNodes[0];
  person.attributes['data-name'] = 'Fablecroft';
  person.childNodes[0].textContent = 'Fablecroft';
  for (const text of ['Review **Fablecroft** next.', 'Review**Fablecroft**next.',
    'Review [Fablecroft](https://example.org/) next.', 'Review `Fablecroft` next.',
    'Review Fable**croft** next.', 'Review Fable[croft](https://example.org/) next.', 'Review Fab`lec`roft next.']) {
    dump.steps.find(m => m.intent === 'plan').text = text;
    const model = buildSession(dump);
    const doc = recordingDocument(model);
    maskLearned(doc, sopOptions({}, model, globalThis.ABX.detect));
    assert.equal(matchingMoments(doc, queryWords('Fablecroft')), null, text);
    assert.equal(matchingMoments(doc, queryWords('croft')), null, text);
    assert.equal(matchingMoments(doc, queryWords('review next')).moments[0].text, 'Review ••• next.');
  }
});

test('a formatting boundary inside a public word does not split it or defeat an explicit blur term', () => {
  const dump = traceFixture();
  dump.steps.find(m => m.intent === 'plan').text = 'Check planet**ary** maps for Fable**croft**.';
  const doc = docOf(dump, { blur: { terms: ['Fablecroft'] } });
  assert.equal(matchingMoments(doc, queryWords('planetary')).moments[0].text, 'Check planetary maps for •••.');
  assert.equal(matchingMoments(doc, queryWords('croft')), null);
});
