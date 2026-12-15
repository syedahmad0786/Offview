import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSession } from '../extension/core/session.js';
import { compareRuns, projectRun } from '../extension/core/compare-runs.js';
import { compareFixture } from './compare-fixture.mjs';

const run = kind => projectRun(buildSession(compareFixture(kind)), {});

test('Aside and Codex rerun: one missing step, one different source and measured intervals', () => {
  const a = run('first'), b = run('second');
  const diff = compareRuns(a, b);
  assert.equal(diff.little, false);
  assert.deepEqual(diff.rows.map(r => r.kind), ['same', 'removed', 'changed', 'same', 'same']);
  assert.deepEqual(a.steps.map(s => s.duration), [6000, 11000, 11000, 8000, 11000]);
  assert.deepEqual(b.steps.map(s => s.duration), [5000, 8000, 9000, 8000]);
  assert.equal(b.duration - a.duration, -17000);
  assert.equal(a.problems, 1);
  assert.equal(b.problems, 0);
  assert.match(a.reply, /archived bulletin/);
  assert.match(b.reply, /14:30/);
  assert.deepEqual(diff.facts.filter(f => f.a !== f.b).map(f => [f.value, f.a, f.b]).sort(), [
    ['archive lookup', 1, 0], ['catalog_lookup', 1, 0], ['weather.example/hourly', 0, 1], ['weather.example/outlook', 1, 0],
  ]);
  assert.deepEqual(compareRuns(b, a).rows.map(r => r.kind), ['same', 'added', 'changed', 'same', 'same']);
});

test('shared tools alone cannot align unrelated recordings, including a coding task without a page', () => {
  const c = run('other');
  const diff = compareRuns(run('first'), c);
  assert.equal(diff.little, true);
  assert.deepEqual(diff.rows, []);
  assert.equal(c.steps.length, 3);
  assert.match(c.steps.at(-1).target, /npm test -- invoices/);
  assert.equal(c.duration, 26000);
});

test('hidden conversations contribute neither a final reply, problems nor trace facts; page steps remain', () => {
  const dump = compareFixture('first');
  dump.session.chatHidden = true;
  const run = projectRun(buildSession(dump), {});
  assert.equal(run.hidden, true);
  assert.equal(run.steps.length, 1);
  assert.equal(run.problems, null);
  assert.equal(run.reply, '');
  assert.doesNotMatch(JSON.stringify(run), /read_file|archive|web_fetch|weather|flight|departure|mission/);
  assert.match(run.steps[0].title, /Mars calendar/);
});

test('alignment uses only visible shapes; learned names, picked words and private paths are absent', () => {
  const dump = compareFixture('first');
  dump.session.name = 'Launch · Sablewood';
  dump.session.blurNodes = [{ text: 'Northwind' }];
  dump.steps.find(s => s.intent === 'result').text = 'Reviewed **Sablewood** and Northwind for user@example.org.';
  dump.steps.find(s => s.trace?.tool === 'web_fetch').text = 'Fetch Northwind';
  const safe = projectRun(buildSession(dump), { knownNames: ['Sablewood'] }, u => u.includes('weather.example'));
  assert.doesNotMatch(JSON.stringify(safe), /Northwind|Sablewood|user@|outlook/);
  assert.match(safe.reply, /Reviewed/);
  dump.session.typed = { h: ['not-readable'] };
  assert.throws(() => projectRun(buildSession(dump), {}), /typed-text/);
});

test('simultaneous coding actions retain their own command and do not pick up a different call', () => {
  const dump = compareFixture('other');
  const [action, command] = dump.steps.slice(-3, -1);
  const call = 'a'.repeat(24), other = 'b'.repeat(24);
  dump.steps.splice(-1, 0, { ...action, trace: { tool: 'Bash', call } },
    { ...command, trace: { call }, text: 'npm test -- totals' },
    { ...action, trace: { tool: 'Bash', call: other } },
    { ...command, trace: { call }, text: 'not paired' });
  const { steps } = projectRun(buildSession(dump), {});
  assert.deepEqual(steps.slice(-3).map(s => s.target), ['npm test -- invoices', 'npm test -- totals', '']);
  assert.deepEqual(steps.slice(-3).map(s => s.duration), [0, 0, 12000]);
});

test('a generic tool label, hidden text, or too few matches cannot establish a common task', () => {
  const shape = (...labels) => ({ steps: labels.map(title => ({ title, tool: 'Edit', target: '' })), facts: [] });
  for (const label of ['Used Edit', '•••']) {
    assert.ok(compareRuns(shape(label, 'Apply discount'), shape(label, 'Refresh chart')).little);
  }
  assert.ok(compareRuns(shape('One', 'Two', 'Three', 'Four'), shape('One', 'Five', 'Six', 'Seven')).little);
  assert.ok(compareRuns(shape(), shape('One')).little);
  const repeated = compareRuns(shape('Check title', 'Save', 'Save', 'Publish'), shape('Check title', 'Save', 'Publish'));
  assert.deepEqual(repeated.rows.map(r => r.kind), ['same', 'same', 'removed', 'same']);
  const moved = compareRuns(shape('Save', 'Review', 'Save'), shape('Review', 'Save'));
  assert.deepEqual(moved.rows.map(r => r.kind), ['removed', 'same', 'same']);
});

test('formatted redactions span fragments, while hidden no-page tasks show no derived evidence', () => {
  const dump = compareFixture('other');
  dump.steps.at(-1).text = 'Check Fable**croft** and **Hush**`word`.';
  const safe = projectRun(buildSession(dump), { terms: ['Fablecroft', 'Hushword'] });
  assert.equal(safe.reply, 'Check ••• and •••.');
  dump.session.chatHidden = true;
  const hidden = projectRun(buildSession(dump), {});
  assert.deepEqual(hidden.steps, []);
  assert.deepEqual(hidden.facts, []);
  assert.equal(hidden.reply, '');
  assert.equal(hidden.problems, null);
  assert.equal(hidden.duration, 26000);
});
