import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSession, veilAt, dedupeNavSteps, stepText, parseLabel, typingSpans, accountTabs, urlAt, VEIL_THRESHOLD_MS, activityDensity, DENS_MS } from '../extension/core/session.js';

const sample = JSON.parse(fs.readFileSync(new URL('../samples/sample-session.json', import.meta.url)));

test('builds the v0.1 sample session (3 tabs, steps, activity)', () => {
  const m = buildSession(sample);
  assert.equal(m.tabs.length, 3);
  assert.deepEqual(m.tabs.map((t) => t.name), ['trails.test', 'forecast.test', 'plan.test']);
  assert.ok(m.steps.length >= 20);
  assert.ok(m.act.length > 50);
  assert.ok(m.end > m.start);
  assert.ok(m.playStart >= m.start && m.playStart < m.end);
  for (const t of m.tabs) { assert.ok(t.events[0].type === 4); assert.ok(t.events.some((e) => e.type === 2)); }
  const plan = m.tabs.find((t) => t.name === 'plan.test');
  assert.ok(plan.clicks.length >= 3, 'clicks extracted');
  assert.equal(plan.inputs.length, 2, 'text inputs only (radio and checkbox changes are not typing)');
  assert.equal(plan.idle, false);
});

test('"Opens at" veil never shows for tabs that start within 1.5 s of the session start', () => {
  const m = buildSession(sample);
  for (const t of m.tabs) {
    assert.ok(t.start - m.start < VEIL_THRESHOLD_MS);
    assert.equal(t.opensLate, false);
    assert.equal(veilAt(m, t, m.start), null);
  }
  const late = { ...m.tabs[0], start: m.start + 5000, opensLate: true, life: [], closedAt: null, end: m.end };
  assert.deepEqual(veilAt(m, late, m.start + 100), { kind: 'before', at: 5000 });
});

test('frozen spans become a veil and life span', () => {
  const d = structuredClone(sample);
  const t0 = d.session.startedAt + 20000;
  d.steps.push({ sessionId: 'demo', tabId: 102, ts: t0, kind: 'frozen', label: 'Frozen by browser' });
  d.steps.push({ sessionId: 'demo', tabId: 102, ts: t0 + 5000, kind: 'resumed', label: 'Resumed' });
  const m = buildSession(d);
  const hn = m.tabs.find((t) => t.tabId === 102);
  assert.deepEqual(hn.life.map((s) => s.kind), ['frozen']);
  assert.equal(veilAt(m, hn, t0 + 1000).kind, 'frozen');
  assert.equal(veilAt(m, hn, t0 + 6000), null);
});

test('same-URL navigations within 2 s collapse into one step', () => {
  const s = [
    { tabId: 1, ts: 0, kind: 'spa', url: 'https://x.com/a', label: 'Moved to x.com/a' },
    { tabId: 1, ts: 300, kind: 'spa', url: 'https://x.com/a', label: 'Moved to x.com/a' },
    { tabId: 1, ts: 900, kind: 'spa', url: 'https://x.com/a', label: 'Moved to x.com/a' },
    { tabId: 2, ts: 950, kind: 'spa', url: 'https://x.com/a', label: 'Moved to x.com/a' },
    { tabId: 1, ts: 5000, kind: 'spa', url: 'https://x.com/a', label: 'Moved to x.com/a' },
    { tabId: 1, ts: 5100, kind: 'spa', url: 'https://x.com/b', label: 'Moved to x.com/a' },
    { tabId: 1, ts: 5200, kind: 'nav', url: 'https://x.com/b', label: 'Moved to x.com/a', documentId: 'new-doc' },
  ];
  assert.deepEqual(dedupeNavSteps(s).map((x) => x.ts), [0, 950, 5000, 5100, 5200]);
});

test('step text drops quotes; legacy labels parse', () => {
  assert.equal(stepText({ label: 'Clicked "Send"' }), 'Clicked Send');
  assert.equal(stepText({ verb: 'Typed in', target: 'Subject' }), 'Typed a value in Subject');
  assert.deepEqual(parseLabel('Pressed Enter in "Search"'), { verb: 'Pressed Enter in', target: 'Search', rest: '' });
  assert.equal(stepText({ label: 'Went to example.com' }), 'Went to example.com');
});

test('typing spans label the field, never the value', () => {
  const m = buildSession(sample);
  const t = m.tabs.find((x) => x.name === 'plan.test');
  const spans = typingSpans(t, m.steps);
  assert.ok(spans.length >= 2);
  assert.ok(spans.every((s) => /^Typing( in .+)?$/.test(s.label)));
  assert.ok(spans.some((s) => s.label === 'Typing in Route'));
});

test('tab accounting counts what was not captured and why', () => {
  const acc = accountTabs([
    { tabId: 1, status: 'live' }, { tabId: 2, status: 'frozen' }, { tabId: 3, status: 'discarded' },
    { tabId: 4, status: 'excluded' }, { tabId: 5, status: 'live' },
  ], [{ tabId: 1 }]);
  assert.deepEqual(acc, { registered: 5, captured: 1, frozen: 1, discarded: 1, excluded: 1, unsupported: 0, uncaptured: 0, empty: 1 });
});

test('accounting counts failed attachments separately even when the tab recorded earlier', () => {
  const acc = accountTabs([{ tabId: 1, status: 'uncaptured' }, { tabId: 2, status: 'uncaptured' }], [{ tabId: 1 }]);
  assert.deepEqual(acc, { registered: 2, captured: 1, frozen: 0, discarded: 0, excluded: 0, unsupported: 0, uncaptured: 2, empty: 0 });
});

test('urlAt follows navigations', () => {
  const m = buildSession(sample);
  const w = m.tabs.find((t) => t.name === 'trails.test');
  assert.match(urlAt(w, m.end), /pine-ridge/);
  assert.match(urlAt(w, m.start), /explore/);
});

test('empty and corrupt dumps do not throw', () => {
  assert.equal(buildSession({}).tabs.length, 0);
  const m = buildSession({ chunks: [{ tabId: 1, pageId: 'a', t0: 0, t1: 1, json: '{broken' }, null], steps: [null] });
  assert.equal(m.tabs.length, 0);
  assert.ok(m.badChunks >= 1);
});

test('typing pill clears within 400 ms of the last keystroke, and at once when typing moves on', () => {
  const tab = { tabId: 1, inputs: [{ ts: 1000, id: 5 }, { ts: 1300, id: 5 }, { ts: 1600, id: 5 }, { ts: 1700, id: 9 }, { ts: 2000, id: 9 }], clicks: [{ ts: 2200, x: 1, y: 1 }] };
  const spans = typingSpans(tab, []);
  assert.equal(spans.length, 2);
  assert.ok(spans[0].t1 <= 1700, 'first field ends when the second starts: ' + spans[0].t1);
  assert.ok(spans[1].t1 <= 2200 && spans[1].t1 - 2000 <= 400, 'second ends at the click / within 400 ms: ' + spans[1].t1);
  const lone = typingSpans({ tabId: 1, inputs: [{ ts: 5000, id: 1 }], clicks: [] }, []);
  assert.equal(lone[0].t1, 5400);
});

test('F10: distinct actions with the same wording stay separate in the model and SOP', async () => {
  const { dedupeRepeatSteps, isMinorStep } = await import('../extension/core/session.js');
  const { sopSteps } = await import('../extension/core/sop.js');
  const mk = (ts, kind, label, tabId = 1) => ({ ts, kind, label, tabId });
  const steps = [mk(1000, 'type', 'Typed in Search Wikipedia'), mk(6000, 'type', 'Typed in Search Wikipedia'), mk(6500, 'focus', 'Switched to this tab', 2),
    mk(9000, 'type', 'Typed in Search Wikipedia'), mk(12000, 'click', 'Clicked Go'), mk(50000, 'type', 'Typed in Search Wikipedia')];
  steps.push({ ...steps[4], id: 'same-action' }, { ...steps[4], id: 'same-action' });
  const d = dedupeRepeatSteps(steps);
  assert.deepEqual(d.map((s) => s.ts), [1000, 6000, 6500, 9000, 12000, 50000, 12000]);
  const model = { steps: d, tabs: [{ tabId: 1, name: 'Wikipedia' }, { tabId: 2, name: 'X' }] };
  assert.equal(sopSteps(model).length, d.filter((s) => !isMinorStep(s)).length);
});

test('activityDensity buckets weighted events and steps per tab (F11 timeline lanes)', () => {
  const tab = { tabId: 1, events: [
    { type: 3, timestamp: 1000, data: { source: 0 } }, { type: 3, timestamp: 1100, data: { source: 2 } },
    { type: 2, timestamp: 1200, data: {} }, { type: 3, timestamp: 3000 + DENS_MS, data: { source: 3 } },
  ] };
  const steps = [{ tabId: 1, ts: 1300, kind: 'click' }, { tabId: 2, ts: 1300, kind: 'click' }, { tabId: 1, ts: 1400, kind: 'focus' }];
  const d = activityDensity(tab, steps, 1000, 5000);
  assert.equal(d.length, Math.ceil(4000 / DENS_MS) + 1);
  assert.ok(Math.abs(d[0] - (0.15 + 2 + 3)) < 1e-6);
  assert.ok(Math.abs(d[Math.floor((2000 + DENS_MS) / DENS_MS)] - 0.4) < 1e-6);
  assert.equal(d.reduce((a, b) => a + b, 0).toFixed(2), (0.15 + 2 + 3 + 0.4).toFixed(2));
});

test('round 3 item 14: typed and field-click steps read naturally, also for old recordings', () => {
  assert.equal(stepText({ verb: 'Typed in', target: 'Telephone' }), 'Typed a value in Telephone');
  assert.equal(stepText({ label: 'Typed in "Telephone"' }), 'Typed a value in Telephone');
  assert.equal(stepText({ verb: 'Clicked into', target: 'Delivery instructions' }), 'Clicked the Delivery instructions field');
  assert.equal(stepText({ verb: 'Clicked into', target: 'a field' }), 'Clicked a field');
  assert.equal(stepText({ verb: 'Clicked', target: 'Send' }), 'Clicked Send');
});
