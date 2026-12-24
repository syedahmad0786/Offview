import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/given-names.js';
import '../extension/shared/detect.js';
import { learnedNames } from '../extension/core/names.js';
import { detectorOptions } from '../extension/agent/redact.js';

const D = globalThis.ABX.detect;
const names = (text) => D.findAll(text, { names: true }).filter((m) => m.kind === 'name').map((m) => text.slice(m.start, m.end));

test('a person\'s name is found on its own, after a person label and in step text', () => {
  assert.deepEqual(names('Maria Okafor'), ['Maria Okafor']);
  assert.deepEqual(names('Emily J. Brown sent a file'), ['Emily J. Brown']);
  assert.deepEqual(names('John Smith'), ['John Smith'], 'a common-word surname after a given name');
  assert.deepEqual(names('Ahmad Bukhari opened the report'), ['Ahmad Bukhari']);
  assert.deepEqual(names('Assignee: Okafor'), ['Okafor']);
  assert.deepEqual(names('Created by Chidi Eze'), ['Chidi Eze']);
  assert.deepEqual(names('Customer Tunde Bakare'), ['Tunde Bakare']);
  assert.deepEqual(names('Meet Tessa Park tomorrow'), ['Tessa Park'], 'a common-word surname reads as a name away from a place word');
  assert.equal(D.placeholderText('Clicked "Maria Okafor"', { names: true }), 'Clicked "[name]"');
});

test('UI and product words that only look like names stay readable', () => {
  for (const text of ['Customer Support Team', 'Contact Sales', 'Claude Code', 'Mark Complete', 'Grace Period', 'Austin Office',
    'Victoria Station', 'Jordan Shoes', 'Order Status', 'Name: Pending', 'Owner: Admin', 'Assignee: Unassigned', 'Welcome to Acme Store',
    'Max Plan', 'Ruby Gems', 'Product Manager', 'Sign in with Google', 'New York Times', 'Kevin Dashboard', 'Status Page', 'Meta Ads',
    'from: Math.min(a, b)', 'Linden trees in Tessa Park.', 'shared by Studio\'s SOP', 'Account Manager', 'Display Name', 'First Name']) {
    assert.deepEqual(names(text), [], text);
  }
  assert.deepEqual(D.findAll('Maria Okafor', { names: false }), [], 'the Names switch off turns it off');
});

test('labels in another element, avatar labels and person classes', () => {
  assert.equal(D.labelledName('Customer', 'Tunde Bakare'), 'Tunde Bakare');
  assert.equal(D.labelledName('Assigned to:', 'Okafor'), 'Okafor');
  assert.equal(D.labelledName('Owner', 'Ngozi Adeyemi'), 'Ngozi Adeyemi');
  assert.equal(D.labelledName('Owner', 'Admin'), null);
  assert.equal(D.labelledName('Stage', 'Tunde Bakare'), null, 'not a person label');
  assert.equal(D.labelledName('Customer', 'Support Team'), null);
  assert.equal(D.avatarLabelName('Avatar of Kemi Adebayo'), 'Kemi Adebayo');
  assert.equal(D.avatarLabelName("Kemi Adebayo's profile picture"), 'Kemi Adebayo');
  assert.equal(D.avatarLabelName('Profile settings'), null);
  assert.ok(D.PERSON_CLASS.test('post-author') && D.PERSON_CLASS.test('user-name x') && !D.PERSON_CLASS.test('authority-badge'));
});

test('step text learns names the recorded page shows beside a label, in a table, by an avatar or in an author element', () => {
  let id = 0;
  const el = (tagName, kids = [], attributes = {}) => ({ type: 2, tagName, attributes, id: ++id, childNodes: kids });
  const txt = (textContent) => ({ type: 3, textContent, id: ++id });
  const body = el('body', [
    el('div', [txt('Assignee')]), el('div', [txt('Tunde Bakare')]),
    el('table', [el('thead', [el('tr', [el('th', [txt('Owner')]), el('th', [txt('Stage')])])]),
      el('tbody', [el('tr', [el('td', [txt('Ngozi Adeyemi')]), el('td', [txt('Review Board')])])])]),
    el('img', [], { alt: 'Avatar of Kemi Adebayo' }),
    el('span', [txt('Femi Okonkwo')], { class: 'author' }),
    el('div', [txt('Stage')]), el('div', [txt('Quality Review')]),
  ]);
  const model = { tabs: [{ events: [{ type: 2, timestamp: 1, data: { node: body } }] }], session: {} };
  const known = learnedNames(model, D).knownNames;
  for (const n of ['Tunde Bakare', 'Ngozi Adeyemi', 'Kemi Adebayo', 'Femi Okonkwo']) assert.ok(known.has(n), n);
  for (const n of ['Review Board', 'Quality Review', 'Stage']) assert.equal(known.has(n), false, n);
});

test('agent step text hides company names', () => {
  const opts = detectorOptions({ blur: { names: true } }, {}, D);
  assert.equal(D.placeholderText('Clicked "Northwind Traders Ltd"', opts), 'Clicked "[name]"');
  assert.equal(D.placeholderText('Clicked "Northwind Traders Ltd"', detectorOptions({ blur: { names: false } }, {}, D)), 'Clicked "Northwind Traders Ltd"');
});

test('a name field holds a name even when it is a common word', () => {
  for (const [label, value] of [['Last Name', 'Smith'], ['First Name', 'Frank'], ['Last Name', 'Doe'], ['Name', 'Bach'], ['Customer', 'Will'],
    ['Contact', 'Grace Best'], ['Owner', 'Hope'], ['Assignee', 'Mark'], ['Apellido', 'García'], ['Nachname', 'Müller'], ['Prénom', 'Claude'], ['Last name:', 'Doe']]) {
    assert.equal(D.labelledName(label, value), value, label + ' | ' + value);
  }
  for (const [label, value] of [['Last Name', 'First Name'], ['First Name', 'Email'], ['Name', 'Phone Number'], ['Owner', 'Admin'],
    ['Last Name', 'Total'], ['Stage', 'Smith'], ['Email', 'Frank'], ['Assignee', 'Unassigned'], ['Name', 'N/A']]) {
    assert.equal(D.labelledName(label, value), null, label + ' | ' + value);
  }
  assert.deepEqual(names('Last name: Doe'), ['Doe']);
  assert.deepEqual(names('First name: Frank, last name: Best'), ['Frank', 'Best']);
  assert.deepEqual(names('Customer: Will Frank'), ['Will Frank']);
  assert.deepEqual(names('Assignee: OKAFOR'), ['OKAFOR']);
  assert.deepEqual(names('assignee: OKAFOR'), ['OKAFOR']);
  assert.deepEqual(names('last name: DOE'), ['DOE']);
  assert.deepEqual(names('Assignee: Okafor (external)'), ['Okafor']);
  for (const text of ['name: String(session.id)', 'owner: PERSON, download', 'connect({ name: PORT })', 'Name: Pending', 'Last Name First Name Email', 'From: Today']) {
    assert.deepEqual(names(text), [], text);
  }
});

test('a header row teaches no names; the column under it does', () => {
  let id = 0;
  const el = (tagName, kids = [], attributes = {}) => ({ type: 2, tagName, attributes, id: ++id, childNodes: kids });
  const txt = (textContent) => ({ type: 3, textContent, id: ++id });
  const row = (cells, tag = 'td') => el('tr', cells.map((c) => el(tag, [txt(c)])));
  const body = el('body', [el('table', [el('thead', [row(['Last Name', 'First Name', 'Email'], 'th')]),
    el('tbody', [row(['Smith', 'Frank', 'x@example.invalid']), row(['Doe', 'Jason', 'y@example.invalid'])])])]);
  const known = learnedNames({ tabs: [{ events: [{ type: 2, timestamp: 1, data: { node: body } }] }], session: {} }, D).knownNames;
  for (const n of ['Smith', 'Frank', 'Doe', 'Jason']) assert.ok(known.has(n), n);
  for (const n of ['First Name', 'Email', 'Last Name']) assert.equal(known.has(n), false, n);
  const plain = el('body', [el('table', [el('tr', [el('th', [txt('Owner')]), el('th', [txt('Description')])]), row(['Okafor', 'Fix the sink'])])]);
  const learned = learnedNames({ tabs: [{ events: [{ type: 2, timestamp: 1, data: { node: plain } }] }], session: {} }, D).knownNames;
  assert.equal(learned.has('Description'), false, 'a header row without thead teaches no names');
  const unscoped = el('body', [el('table', [el('thead', [row(['Customer', 'Amount'], 'th')]), el('tbody', [el('tr', [el('th', [txt('Okafor')]), el('td', [txt('100')])])])])]);
  assert.ok(learnedNames({ tabs: [{ events: [{ type: 2, timestamp: 1, data: { node: unscoped } }] }], session: {} }, D).knownNames.has('Okafor'), 'a row header without scope under Customer');
});

test('a row header under a person column is a name', () => {
  let id = 0;
  const el = (tagName, kids = [], attributes = {}) => ({ type: 2, tagName, attributes, id: ++id, childNodes: kids });
  const txt = (textContent) => ({ type: 3, textContent, id: ++id });
  const body = el('body', [el('table', [el('thead', [el('tr', [el('th', [txt('Customer')], { scope: 'col' }), el('th', [txt('Status')], { scope: 'col' })])]),
    el('tbody', [el('tr', [el('th', [txt('Okafor')], { scope: 'row' }), el('td', [txt('Open')])])])])]);
  const known = learnedNames({ tabs: [{ events: [{ type: 2, timestamp: 1, data: { node: body } }] }], session: {} }, D).knownNames;
  assert.ok(known.has('Okafor'));
  assert.equal(known.has('Status'), false);
});

test('Spanish, Portuguese, Italian, French and German given names are known; brands and places that start like them are not', () => {
  for (const n of ['Mateo Alvarez', 'Lucía Fernández', 'João Silva', 'Giulia Rossi', 'Jürgen Müller', 'Thiago Costa', 'Sofía Herrera',
    'Linda Johnson', 'Stella Okafor', 'Mercedes Ruiz', 'Aurora Gómez', 'Bella Thorne', 'Santa Ramírez']) assert.deepEqual(names(n), [n], n);
  for (const t of ['Santa Clara', 'San Diego', 'Monte Carlo', 'Sierra Nevada', 'Nova Scotia', 'Aurora Borealis', 'Mercedes Benz', 'Bella Vista Road', 'Google Chrome', 'Visual Studio Code']) {
    assert.deepEqual(names(t), [], t);
  }
});

test('a heading row without thead names its columns', () => {
  let id = 0;
  const el = (tagName, kids = [], attributes = {}) => ({ type: 2, tagName, attributes, id: ++id, childNodes: kids });
  const txt = (textContent) => ({ type: 3, textContent, id: ++id });
  const tr = (cells, tag = 'td') => el('tr', cells.map((c) => el(tag, [txt(c)])));
  const body = el('body', [el('table', [el('tbody', [tr(['Customer', 'Plan'], 'th'), tr(['Ngozi Adeyemi', 'Pro']), tr(['Okafor', 'Basic'])])])]);
  const known = learnedNames({ tabs: [{ events: [{ type: 2, timestamp: 1, data: { node: body } }] }], session: {} }, D).knownNames;
  for (const n of ['Ngozi Adeyemi', 'Okafor']) assert.ok(known.has(n), n);
  for (const n of ['Customer', 'Plan', 'Pro', 'Basic']) assert.equal(known.has(n), false, n);
});
