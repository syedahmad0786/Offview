// Well-known places stay readable where a text or a page uses them as the place, and people who share a place's name
// stay hidden, in every text Offview shares.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/words.js';
import '../extension/shared/given-names.js';
import '../extension/shared/place-names.js';
import '../extension/shared/detect.js';
import { inlineContext } from '../extension/core/inline-text.js';
import { textRedactor } from '../extension/agent/redact.js';
import { sopOptions } from '../extension/core/names.js';
import { buildSession } from '../extension/core/session.js';
import { buildSkill } from '../extension/core/skill.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { handoffModel } from '../extension/handoff/model.js';
import { traceFixture } from './trace-fixture.mjs';

const D = globalThis.ABX.detect;
const hide = (text, ...knownNames) => D.redactText(text, { names: true, knownNames });
const people = ['Porto', 'Maria Porto', 'Paris Jackson', 'Sofia Khan', 'Carlos Toledo', 'João Lisboa', 'Ayesha Lahore', 'Ravi Kanpur', 'Imran Multan'];

test('a place stays readable where the words around it use it as the place', () => {
  for (const text of ['Flights from Porto to Lisbon', 'Hotels in Paris', 'Porto weather this week', 'Porto, Portugal', 'From: Porto To: Lisbon', 'Hotels in Sofia', 'Sofia, Bulgaria',
    'vuelos a Toledo', 'Trenes de Madrid a Toledo', 'en Toledo', 'voos para Lisboa', 'voos do Porto', 'hotéis em Lisboa',
    'Shipping to Lahore', 'Trains from Kanpur to Delhi', 'Karachi and Multan', 'in Multan']) assert.equal(hide(text, ...people), text);
});

test('a person who shares the name of a place stays hidden', () => {
  const places = ['place:porto', 'place:paris', 'place:toledo', 'place:lisboa', 'place:lahore', 'place:kanpur', 'place:multan', 'place:sofia'];
  for (const [text, out] of [
    ['Ask Paris Jackson', 'Ask •••••••••••••'], ['A letter to Paris Jackson in Paris', 'A letter to ••••••••••••• in Paris'],
    ['Mr. Porto called', 'Mr. ••••• called'], ['Hi Porto, thanks', 'Hi •••••, thanks'], ['Porto wrote back', '••••• wrote back'], ['Porto, Maria', '•••••, •••••'], ['Customer: Porto', 'Customer: •••••'], ['Last name: Porto', 'Last name: •••••'],
    ['Sr. Toledo', 'Sr. ••••••'], ['Carlos Toledo en Toledo', '••••••••••••• en Toledo'], ['Senhor Lisboa', 'Senhor ••••••'], ['João Lisboa em Lisboa', '••••••••••• em Lisboa'],
    ['Dr. Lahore', 'Dr. ••••••'], ['Ayesha Lahore moved to Lahore', '••••••••••••• moved to Lahore'], ['Shri Kanpur', 'Shri ••••••'], ['Ravi Kanpur from Kanpur', '••••••••••• from Kanpur'],
    ['Imran Multan in Multan', '•••••••••••• in Multan'],
  ]) assert.equal(hide(text, ...people, ...places), out);
});

test('a place in a street address is hidden with it', () => {
  assert.equal(hide('Ship to 221 Baker Street, London'), 'Ship to ••••••••••••••••••••••••');
  assert.equal(hide('Rua do Porto 12, 4000-322 Porto', 'Porto', 'place:porto'), 'Rua do ••••• 12, 4000-322 •••••');
  assert.equal(hide('Calle de Toledo 5', 'Carlos Toledo', 'place:toledo'), 'Calle de •••••• 5');
});

test('an unclear word is the place only when the page uses it as one', () => {
  assert.equal(hide('Ask Porto', 'Porto'), 'Ask •••••');
  assert.equal(hide('Ask Porto', 'Porto', 'place:porto'), 'Ask Porto');
  // a given name needs more than "to": a message goes to a person too
  assert.equal(hide('Send it to Sofia', 'Sofia Khan'), 'Send it to •••••');
  assert.deepEqual(D.placesUsed('Send it to Sofia'), []);
  assert.deepEqual(D.placesUsed('Message from Porto'), []);
  for (const title of ['Porto - Wikipedia', 'Viagem para o Porto', 'Porto']) assert.deepEqual(D.placesUsed(title, true), ['porto']);
  for (const title of ['Maria Porto | LinkedIn', 'Mr. Porto', 'Paris Jackson - Wikipedia', 'Sofia', 'Zubaidah Lahore']) assert.deepEqual(D.placesUsed(title, true), []);
});

test('a guess from a given name leaves places alone, and still finds people', () => {
  for (const text of ['Victoria Station', 'Sofia Airport', 'Florence Italy']) assert.equal(hide(text), text);
  for (const text of ['Sofia Khan', 'Victoria Lahore', 'Santiago Toledo']) assert.equal(hide(text), '•'.repeat(text.length));
});

test('words of a place are not names', () => {
  assert.equal(hide('The cathedral and the Cathedral', 'Porto Cathedral'), 'The cathedral and the Cathedral');
});

const text = (id, textContent) => ({ type: 3, id, textContent });
const element = (id, tagName, attributes, ...childNodes) => ({ type: 2, id, tagName, attributes, childNodes });
function formats(nodes, said) {
  const dump = traceFixture();
  for (const { events } of dump.chunks) events[1].data.node.childNodes[1].childNodes[1].childNodes.push(...nodes, element(60, 'p', {}, text(61, said)));
  dump.steps.find(s => s.kind === 'click').target = said;
  const model = buildSession(dump), opts = sopOptions({}, model, D);
  const handoff = handoffModel(model, { opts, isPrivate: () => false, detect: D });
  return {
    html: JSON.stringify(handoff.tabs.map(t => handoff.project(t))),
    guide: buildSopMarkdown(model, { blur: true, detect: D, opts }),
    skill: buildSkill({ ...model, chat: [{ ts: model.start, role: 'person', src: 'codex', task: 1, intent: 'instruction', text: said }] }, { D, opts }).markdown,
    agent: textRedactor(D, {}, { knownNames: opts.knownNames }).text(said),
  };
}

test('the shared HTML, the guide, the skill and the agent log keep the place of the page readable', () => {
  const nodes = [element(30, 'img', { class: 'photo', alt: 'Porto' }), element(32, 'span', { 'data-name': 'Maria Porto' }, text(33, 'Maria Porto')),
    element(40, 'p', {}, text(41, 'Hotels in '), element(42, 'a', { href: '#' }, text(43, 'Porto')))];
  for (const [format, output] of Object.entries(formats(nodes, 'Porto guide. Compare Porto with others. Maria Porto wrote.'))) {
    assert.match(output, /Compare Porto with others/, format);
    assert.doesNotMatch(output, /Maria/, format);
  }
});

test('without that, the same formats hide the name', () => {
  const nodes = [element(32, 'span', { 'data-name': 'Maria Porto' }, text(33, 'Maria Porto'))];
  for (const [format, output] of Object.entries(formats(nodes, 'Compare Porto with others.'))) assert.doesNotMatch(output, /Porto/, format);
});

test('finding places ends on any text, also where a place is followed by lower-case words', () => {
  for (const said of ['Porto, thanks', 'Porto and more', 'Porto to go', 'porto, Porto / x', 'Porto, Porto, Porto']) assert.ok(Array.isArray(D.placesUsed(said)), said);
});

test('a name split by formatting is read whole, in the shared HTML too', () => {
  const nodes = [element(30, 'span', { 'data-name': 'Paris Jackson' }, text(31, 'Paris Jackson')), element(32, 'span', { 'data-name': 'Porto' }, text(33, 'Porto')),
    element(34, 'p', {}, text(35, 'Hotels in Paris and in Porto')),
    element(40, 'p', {}, element(41, 'span', {}, text(42, 'Paris')), text(43, ' Jackson')),
    element(44, 'p', {}, element(45, 'span', {}, text(46, 'Mr.')), text(47, ' '), element(48, 'b', {}, text(49, 'Porto'))),
    element(50, 'p', {}, text(51, 'Visit '), element(52, 'b', {}, text(53, 'Porto')), text(54, ' today'))];
  const { html } = formats(nodes, 'Nothing here.');
  const shown = JSON.parse(html).flat().filter(e => e.type === 2).flatMap(e => { const out = []; const walk = n => { if (n.type === 3) out.push(n.textContent); (n.childNodes || []).forEach(walk); }; walk(e.data.node); return out; });
  assert.ok(!shown.includes('Paris') && !shown.join('').includes('Jackson'), 'the split name is hidden');
  assert.equal(shown.filter(s => s === 'Porto').length, shown.filter(s => s === 'Visit ').length, 'Mr. Porto is hidden and "Visit Porto" is not');
});

test('the words around a text stop at a block, and a word that runs on is no word', () => {
  const tree = (tag, ...kids) => { const n = { tag, kids, text: '' }; for (const k of kids) k.parent = n; return n; };
  const t = value => ({ tag: '#text', text: value, kids: [] });
  const nav = { parent: n => n.parent, tag: n => n.tag, text: n => n.text || n.kids.map(nav.text).join(''), sibling: (n, d) => n.parent?.kids[n.parent.kids.indexOf(n) + d] };
  const porto = t('Porto');
  tree('div', tree('p', t('Mr. ')), tree('p', tree('b', porto), t('s')));
  assert.deepEqual(inlineContext(porto, nav), { lead: '', text: 'Porto', tail: '' });
});
