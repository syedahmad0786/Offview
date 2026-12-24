// Single words of a learned name, in every text Offview shares: hidden where they are written as a name, readable where
// they are ordinary text.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/words.js';
import '../extension/shared/given-names.js';
import '../extension/shared/detect.js';
import { textRedactor } from '../extension/agent/redact.js';
import { sopOptions } from '../extension/core/names.js';
import { buildSession } from '../extension/core/session.js';
import { buildSkill } from '../extension/core/skill.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { handoffModel } from '../extension/handoff/model.js';
import { traceFixture } from './trace-fixture.mjs';

const D = globalThis.ABX.detect;
const knownNames = ['Tessa Linden', 'Grace Okafor', 'Omar Brightwater'];
const HIDDEN = [
  ['Ask Linden about it', 'Linden'], // a capital, and no ordinary word
  ['Hi OKAFOR, thanks', 'OKAFOR'],
  ['Call Omar today', 'Omar'], // short, and a given name
  ['Okafor, Grace', 'Grace'], ['okafor grace', 'grace'], // an ordinary word beside another word of the name
  ['Grace A. Okafor and Grace Okafor', 'Grace Okafor'],
  ['From: Grace', 'Grace'], // a place that holds names
];
const READABLE = ['a row of linden trees', 'Grace Period', 'say grace', 'With Grace and patience', 'Lindens in bloom', 'the brightwater trail',
  'Grace, please wait', 'Jump to: grace', 'https://linden.example.org/tree'];

test('a word of a learned name is hidden where it is written as a name', () => {
  for (const [text, word] of HIDDEN) {
    const found = D.findAll(text, { names: true, knownNames }).map(m => text.slice(m.start, m.end));
    assert.ok(found.some(f => f.includes(word)), `${text}: ${found}`);
  }
});

test('a word found this way says so, so that it is not learned as a name of its own', () => {
  assert.deepEqual(D.findAll('Ask Linden', { names: true, knownNames }), [{ start: 4, end: 10, kind: 'name', word: true }]);
  assert.deepEqual(D.findAll('Tessa Linden', { names: true, knownNames }), [{ start: 0, end: 12, kind: 'name' }]);
});

test('the same word stays readable in ordinary text', () => {
  for (const text of READABLE) assert.equal(D.redactText(text, { names: true, knownNames }), text);
});

test('revealing a full name shows its words there, and nowhere else', () => {
  const items = [];
  const opts = { names: true, knownNames, onDetect: key => items.push(key),
    pageBlur: { categories: { names: true }, overrides: new Map([['names:tessa linden', false]]) } };
  assert.equal(D.redactText('Tessa Linden called', opts), 'Tessa Linden called');
  assert.deepEqual([...new Set(items)], ['names:tessa linden']);
  assert.equal(D.redactText('Ask Linden', opts), 'Ask ••••••');
});

test('a word is still hidden when the longer match around it is not used', () => {
  assert.equal(D.redactText('Tessa Linden.com', { names: true, knownNames }), '••••• Linden.com');
  const opts = { names: true, companies: true, knownNames, pageBlur: { categories: { names: true, companies: false }, overrides: new Map() } };
  assert.equal(D.redactText('Linden Labs Ltd', opts), '•••••• Labs Ltd');
});

test('words of a site and labels made only of ordinary words are never used', () => {
  const opts = { names: true, knownNames: ['Linden Lab', 'Black Box Recorder'], site: new Set(['linden']) };
  for (const text of ['Linden opened', 'black box', 'Box Recorder']) assert.equal(D.redactText(text, opts), text);
});

test('a name learned or picked as one word is hidden in any case, as before', () => {
  assert.equal(D.redactText('sablewood and Sablewood', { names: true, knownNames: ['Sablewood'] }), '••••••••• and •••••••••');
});

test('the shared HTML, the guide, the skill and the agent log follow the same rule', () => {
  const said = 'Linden wrote to Okafor, Grace about linden trees in the Grace Period.';
  const dump = traceFixture();
  const text = (id, textContent) => ({ type: 3, id, textContent });
  const element = (id, tagName, attributes, ...childNodes) => ({ type: 2, id, tagName, attributes, childNodes });
  for (const { events } of dump.chunks) events[1].data.node.childNodes[1].childNodes[1].childNodes.push(
    element(30, 'span', { 'data-name': 'Tessa Linden' }, text(31, 'Tessa Linden')), element(32, 'span', { 'data-name': 'Grace Okafor' }, text(33, 'Grace Okafor')),
    element(34, 'p', {}, text(35, said)));
  const click = dump.steps.find(s => s.kind === 'click');
  click.target = said;
  const model = buildSession(dump), opts = sopOptions({}, model, D);
  const handoff = handoffModel(model, { opts, isPrivate: () => false, detect: D });
  const outputs = {
    html: JSON.stringify(handoff.tabs.map(t => handoff.project(t))),
    guide: buildSopMarkdown(model, { blur: true, detect: D, opts }),
    skill: buildSkill({ ...model, chat: [{ ts: model.start, role: 'person', src: 'codex', task: 1, intent: 'instruction', text: said }] }, { D, opts }).markdown,
    agent: textRedactor(D, {}, { knownNames: opts.knownNames }).text(said),
  };
  for (const [format, output] of Object.entries(outputs)) {
    assert.match(output, /linden trees in the Grace Period/, format);
    assert.doesNotMatch(output, /Linden|Okafor|, Grace/, format);
  }
});
