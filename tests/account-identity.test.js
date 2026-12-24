import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';
import { indexedSopOptions, sopOptions } from '../extension/core/names.js';
import { buildSession } from '../extension/core/session.js';
import { handoffModel } from '../extension/handoff/model.js';
import { traceFixture } from './trace-fixture.mjs';

const { detect } = globalThis.ABX;
const name = 'Tessa Linden';
const label = `Google Account: ${name}\n(bridgeqa@example.org)`;
const article = 'Rows of linden trees by the park. Height: 678.9 m.', mention = 'Ask Linden about them';
const text = (id, textContent) => ({ type: 3, id, textContent });
const element = (id, tagName, attributes, ...childNodes) => ({ type: 2, id, tagName, attributes, childNodes });

test('account evidence protects the full identity across snapshots and reinsertions, and its words only where they are written as a name', async () => {
  const dump = traceFixture();
  for (const { events } of dump.chunks) {
    const body = events[1].data.node.childNodes[1].childNodes[1];
    body.childNodes.push(element(20, 'button', { 'aria-label': label }), element(21, 'div', {}, text(22, name)), element(23, 'p', {}, text(24, article)), element(26, 'p', {}, text(27, mention)));
  }
  const edit = dump.chunks[1].events[3].data;
  edit.adds.push({ parentId: 21, nextId: null, node: text(25, name) });
  edit.texts.push({ id: 22, value: `Welcome, ${name}` });
  const model = buildSession(dump);
  const whole = sopOptions({}, model, detect);
  const indexed = await indexedSopOptions({}, model, detect, dump.chunks);
  for (const opts of [whole, indexed]) {
    const handoff = handoffModel(model, { opts, isPrivate: () => false, detect });
    const lanes = handoff.tabs.map(t => handoff.project(t));
    assert.doesNotMatch(JSON.stringify(lanes), /Tessa|Linden|bridgeqa/);
    assert.equal(JSON.stringify(lanes).split(article).length, 3);
    assert.ok(opts.knownNames.includes(name));
    assert.ok(!opts.knownNames.includes('Tessa') && !opts.knownNames.includes('Linden'));
    assert.ok(opts.self.includes('bridgeqa'));
  }
});

test('a late account title can confirm an earlier identity without treating article labels as people', () => {
  const dump = traceFixture();
  const { events } = dump.chunks[0];
  const body = events[1].data.node.childNodes[1].childNodes[1];
  body.childNodes.push(element(20, 'a', { 'aria-label': 'Settings' }, text(21, name)),
    element(22, 'div', { title: 'Museum Square (editor@example.org)' }, text(23, 'Museum Square')));
  events[3].data.attributes.push({ id: 20, attributes: { title: label } });
  const { knownNames } = sopOptions({}, buildSession(dump), detect);
  assert.ok(knownNames.includes(name));
  assert.ok(!knownNames.includes('Museum Square'));
});

test('only account UI confirms a display name, not an email containing the word account', () => {
  const dump = traceFixture();
  const body = dump.chunks[0].events[1].data.node.childNodes[1].childNodes[1];
  body.childNodes.push(
    element(20, 'div', { title: `Google Account\n${name}\nbridgeqa@example.org` }, text(21, name)),
    element(22, 'a', { title: 'Orchard Larkwell (accounts@example.org)' }, text(23, 'Orchard Larkwell')),
    element(24, 'button', { 'aria-label': 'Google Account: bridgeqa@example.org' }),
  );
  const { knownNames } = sopOptions({}, buildSession(dump), detect);
  assert.deepEqual(knownNames, [name]);
});
