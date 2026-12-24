import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSession, countSteps, isMinorStep } from '../extension/core/session.js';
import { cardSummary } from '../extension/core/library-card.js';
import { sessionSummary } from '../extension/agent/redact.js';

const read = (file) => JSON.parse(fs.readFileSync(new URL(file, import.meta.url)));
const T0 = 1_700_000_000_000;
const row = (ms, kind, extra = {}) => ({ ts: T0 + ms, tabId: 1, kind, label: kind, ...extra });

test('one number of steps: chat, commands and bookkeeping rows are not steps, a navigation reported twice is one', () => {
  const steps = [
    row(0, 'open'), row(100, 'nav', { url: 'https://a.test/', documentId: 'd1' }), row(600, 'nav', { url: 'https://a.test/', documentId: 'd1' }),
    row(2000, 'click', { id: 7 }), row(2000, 'click', { id: 7 }), row(3000, 'type'), row(3500, 'scroll'), row(4000, 'gap'), row(4500, 'focus'),
    row(5000, 'chat', { role: 'agent', text: 'Done.' }), row(5200, 'term', { text: 'ls' }), row(9000, 'click', { id: 8 }), { kind: 'click' }, null,
  ];
  assert.equal(countSteps(steps), 5, 'a navigation, two clicks, typing and a scroll');
  assert.equal(countSteps(steps, { trim: { from: T0, to: T0 + 4000 } }), 4, 'a trimmed recording counts what is left, as Studio does');
  assert.equal(countSteps([]), 0);
  assert.equal(countSteps(undefined), 0);
});

test('the stored rows give the number Studio shows for both bundled recordings', () => {
  for (const file of ['../samples/sample-session.json', '../extension/samples/task-sample.json']) {
    const dump = read(file);
    const studio = buildSession(dump).steps.filter((s) => !isMinorStep(s)).length;
    assert.ok(studio > 0 && studio < dump.steps.length, file + ': the recording has rows Studio does not count');
    assert.equal(countSteps(dump.steps, dump.session), studio, file);
  }
});

test('the Library card and an agent say that number; a recording saved before it was kept says its rows', () => {
  const s = { id: 's1', name: 'Three hills', startedAt: T0, endedAt: T0 + 75_000, stepCount: 37, stepsShown: 28, tabCount: 5 };
  assert.equal(cardSummary(s).counts, '28 steps · 5 tabs');
  assert.equal(cardSummary({ ...s, stepsShown: 0 }).counts, '5 tabs', 'no step is no step, whatever rows there are');
  assert.equal(cardSummary({ ...s, stepsShown: undefined }).counts, '37 steps · 5 tabs');
  const R = { text: (x) => x, url: (x) => x };
  assert.equal(sessionSummary(s, R).steps, 28);
  assert.equal(sessionSummary({ ...s, stepsShown: undefined }, R).steps, 37);
  const rows = [row(0, 'open'), row(100, 'click'), row(200, 'chat', { role: 'person', text: 'Go' })];
  assert.equal(sessionSummary({ ...s, stepsShown: undefined }, R, { steps: rows }).steps, 1, 'with the rows at hand they are counted');
  assert.equal(sessionSummary(s, R, { steps: [] }).steps, 28, 'rows that were left out do not make it zero');
});
