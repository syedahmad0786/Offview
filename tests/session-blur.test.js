import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import { blurOptions } from '../extension/core/studio-sop.js';
import { learnedNames, priorPageNames } from '../extension/core/names.js';
import { createProtectedSceneWindow } from '../extension/core/protected-agent-scene.js';

const D = globalThis.ABX.detect;

test('a seek learns only marked contacts from the displaced document, without sharing manual picks or changing SOP learning', () => {
  let id = 0;
  const node = (tagName, body, attributes = {}) => ({ type: 2, tagName, attributes, id: ++id,
    childNodes: Array.isArray(body) ? body : [{ type: 3, textContent: body, id: ++id }] });
  const name = text => node('span', text, { itemprop: 'name' });
  const email = () => node('span', 'contact@example.invalid');
  const details = node('span', 'Pending');
  const later = node('div', [name('Mara Maplewood'), node('br', []), details]);
  const banner = node('div', [name('Harbor Heights'), node('span', 'Catalog')]);
  const mailbox = email();
  const inserted = node('div', [mailbox, node('span', 'Available')]);
  const initial = node('body', [later, banner, inserted,
    node('div', [name('Meadowglass Almanac'), email()], { itemtype: 'urn:Product' }),
    node('button', [name('Launch Everglen'), email()]),
    node('div', [node('span', 'Della Kilnside'), email()])]);
  const events = [
    { type: 2, timestamp: 1, data: { node: initial } },
    { type: 3, timestamp: 2, data: { source: 0, texts: [{ id: details.childNodes[0].id, value: 'hello@example.invalid' }],
      adds: [{ parentId: inserted.id, nextId: mailbox.id, node: name('Ines Calloway') }] } },
    { type: 2, timestamp: 3, data: { node: node('body', [name('Wren Ferncloud'), email()]) } },
  ];
  const model = { tabs: [{ events }], session: { blurNodes: [{ text: 'Picked Project' }] } };
  const prior = t => priorPageNames(model.tabs, t, D, new Set());
  assert.equal(prior(2).size, 0);
  const names = prior(3);
  assert.ok(names.has('Mara Maplewood'));
  assert.ok(names.has('Ines Calloway'));
  for (const text of ['Picked Project', 'Harbor Heights', 'Meadowglass Almanac', 'Launch Everglen', 'Della Kilnside', 'Wren Ferncloud']) {
    assert.equal(names.has(text), false, text);
  }
  assert.deepEqual([...learnedNames(model, D).knownNames], ['Picked Project']);
  assert.equal(priorPageNames([{ events: events.slice(2) }], 3, D, new Set()).size, 0);
});

test('picked labels are whole recording-local terms even without name guesses', () => {
  const settings = { blur: { names: false, terms: ['Everhidden'] } };
  const picked = { tabId: 1, nodeId: 7, text: 'maple 42' };
  const visible = 'Open Maple 42A and maple.example, then review maple 42.';
  const opts = blurOptions(settings, { blurNodes: [picked, { ...picked, tabId: 2 }] });
  assert.equal(D.placeholderText(visible, opts), 'Open Maple 42A and maple.example, then review [name].');
  assert.equal(D.redactText(visible, blurOptions(settings)), visible);
  assert.equal(D.placeholderText('Everhidden', opts), '[name]');
  assert.deepEqual(settings.blur.terms, ['Everhidden']);
});

test('selected phrases never shorten a phone, email or other term, including across a scan boundary', () => {
  for (const [text, picked, terms] of [
    ['Phone: +1 (212) 555-0173', 'Phone: +1'],
    ['Send via contact@example.invalid', 'Send via contact'],
    ['+1 (212) 555-0173 office', '0173 office'],
    ['North Gate Review', 'North Gate', ['Gate Review']],
  ]) {
    const opts = blurOptions({ blur: { terms } }, { blurNodes: [{ text: picked }] });
    const expected = '•'.repeat(text.length);
    for (const prefix of ['review: ', ' '.repeat(D.MAX_SCAN - 6)]) {
      assert.equal(D.redactText(prefix + text + ' today', opts), prefix + expected + ' today', text);
      assert.equal(D.placeholderText(prefix + text + ' today', opts), prefix + '[name] today', text);
    }
  }
});

test('overlapping terms preserve exact contact spans inside the combined mask', () => {
  const phone = '+1 (212) 555-0173', email = 'brackenfern@example.invalid';
  for (const [line, term, contact, kind] of [
    [`Phone: ${phone}`, 'Phone: +1', phone, 'phone'],
    [`${phone} today`, '0173 today', phone, 'phone'],
    [`<${email}`, '<brackenfern', email, 'email'],
    [`${email} today`, 'invalid today', email, 'email'],
    [`Call ${phone} today`, `Call ${phone} today`, phone, 'phone'],
  ]) {
    for (const prefix of ['Note: ', ' '.repeat(D.MAX_SCAN - 5)]) {
      const text = prefix + line;
      const start = text.indexOf(contact);
      const [mask] = D.findAll(text, { terms: [term] });
      assert.deepEqual([mask.start, mask.end, mask.kind], [prefix.length, text.length, 'term']);
      assert.deepEqual(mask.contacts, [{ start, end: start + contact.length, kind }]);
    }
  }
  const [both] = D.findAll(`${phone} or ${email}`, { terms: ['0173 or brackenfern'] });
  assert.deepEqual(both.contacts.map(m => m.kind), ['phone', 'email']);
});

test('after undo, learning on the same Studio model does not restore a removed pick', () => {
  const model = { session: { blurNodes: [{ tabId: 1, nodeId: 7, text: 'Orchardhill Index' }] } };
  assert.ok(learnedNames(model, D).knownNames.has('Orchardhill Index'));
  model.session.blurNodes = [{ tabId: 1, nodeId: 8, text: 'Stagebrook Ledger' }];
  assert.deepEqual([...learnedNames(model, D).knownNames], ['Stagebrook Ledger']);
  model.session.blurNodes = [];
  assert.equal(learnedNames(model, D).knownNames.size, 0);
});

test('protected text-row fallback shares the phrase across tabs but not the selected element id', () => {
  const el = (id, tagName, ...childNodes) => ({ type: 2, id, tagName, childNodes, attributes: {} });
  const text = (id, textContent) => ({ type: 3, id, textContent });
  const node = { type: 0, id: 1, childNodes: [el(2, 'html', el(3, 'head'), el(4, 'body',
    el(7, 'p', text(8, 'Unrelated label')), el(9, 'p', text(10, 'File maple 42 for review.'))))] };
  const href = 'https://schedule.example.invalid/';
  const chunks = [{ tabId: 2, pageId: 'schedule', events: [
    { type: 4, timestamp: 1, data: { href, width: 800, height: 600 } }, { type: 2, timestamp: 2, data: { node } },
  ] }];
  const frame = createProtectedSceneWindow(chunks, { tabId: 2, firstUrl: href, navs: [] }, {}, {}, null,
    [{ tabId: 1, nodeId: 7, text: 'maple 42' }]);
  assert.deepEqual(frame(3).rows.map(r => r.text), ['Unrelated label', 'File [redacted] for review.']);
});

test('a spaced nonpayment reference stays readable; a valid card does not', () => {
  const digits = '5263 8315 7024 1321';
  assert.equal(D._internal.luhn(digits.replaceAll(' ', '')), false);
  assert.deepEqual(D.findSensitive(`Reference ${digits}`), []);
  assert.deepEqual(D.findSensitive('4111 1111 1111 1111').map(m => m.kind), ['card']);
});
