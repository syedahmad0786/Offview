// SOP "never empty" (regression contract): pages an agent only opened and read still make a walkthrough.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSession, buildReplayOverview, privateModel, accountTabs } from '../extension/core/session.js';
import { buildSopMarkdown, sopSteps } from '../extension/core/sop.js';
import { withoutFailedPages } from '../extension/core/export-scenes.js';

const sample = JSON.parse(fs.readFileSync(new URL('../samples/sample-session.json', import.meta.url)));
const T0 = 1_700_000_000_000;
const snap = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [] }] };
function tab(tabId, at, url, title) {
  return {
    meta: { tabId, url, title, status: 'live' },
    chunk: { tabId, pageId: 'p' + tabId, seq: 0, t0: at, t1: at + 5000, events: [
      { type: 4, timestamp: at, data: { href: url, width: 1200, height: 800 } },
      { type: 2, timestamp: at + 1, data: { node: snap, initialOffset: { top: 0, left: 0 } } },
      { type: 3, timestamp: at + 3000, data: { source: 3, id: 1, x: 0, y: 900 } },
    ] },
  };
}
function readOnly({ startedBy = { agent: 'aside', via: 'page' }, steps = [] } = {}) {
  const tabs = [
    tab(41, T0 + 1000, 'https://docs.example.com/guide/install?token=abc123', 'Install guide for sara.ahmed@northwind.test'),
    tab(42, T0 + 4000, 'https://status.example.org/', 'Status page'),
  ];
  return { format: 'afr-session', version: 2,
    session: { id: 'ro', name: 'Read-only task', startedAt: T0, endedAt: T0 + 60000, ...(startedBy ? { startedBy } : {}) },
    tabs: tabs.map((x) => x.meta), chunks: tabs.map((x) => x.chunk), steps };
}
const numbered = (md) => md.split('\n').filter((l) => /^\d+\. /.test(l));
const detect = { placeholderText: (t) => t.replace(/\S+@\S+\.\w+/g, '[email]') };

test('SOP of pages that were only opened and read lists each page, marks and notes in time order', () => {
  const dump = readOnly({ steps: [
    { tabId: 41, ts: T0 + 2500, kind: 'marker', verb: 'Marker', target: 'agent: reading the install guide', label: 'agent: reading the install guide' },
    { tabId: 0, ts: T0 + 5000, kind: 'note', verb: 'Note', target: 'Finding', label: 'Finding', text: 'Status is green.' },
  ] });
  const m = buildSession(dump);
  const md = buildSopMarkdown(m, { blur: true, detect });
  assert.ok(!md.includes('No steps were captured'), md);
  assert.deepEqual(numbered(md), [
    '1. Opened **Install guide for \\[email\\]** (`docs.example.com`)',
    '2. Marker **agent: reading the install guide**',
    '3. Opened **Status page** (`status.example.org`)',
  ]);
  const note = md.indexOf('### Finding');
  assert.ok(note > md.indexOf('2. Marker') && note > md.indexOf('3. Opened'), 'the note (T+5 s) follows the visit at T+4 s');
  assert.match(md, / · 3 steps · /);
  assert.ok(!md.includes('northwind') && !md.includes('token') && !md.includes('abc123'));
  const keys = sopSteps(m).map((x) => x.i);
  assert.equal(keys[0], 'visit:41');
  assert.ok(keys.includes('visit:42'));
});

test("a person's read-only recording is never empty either", () => {
  const md = buildSopMarkdown(buildSession(readOnly({ startedBy: null })));
  assert.equal(numbered(md).length, 2);
  assert.ok(!md.includes('No steps were captured'));
});

test('a tab that navigated later is named by its first route, never a title of a later page', () => {
  const dump = readOnly();
  dump.tabs[0].url = 'https://docs.example.com/other';
  const md = buildSopMarkdown(buildSession(dump));
  assert.equal(numbered(md)[0], '1. Opened **docs.example.com/guide/install**');
});

test('a navigation step already naming the page is not repeated', () => {
  const dump = readOnly({ steps: [{ tabId: 42, ts: T0 + 4100, kind: 'nav', verb: 'Went to', target: 'status.example.org', label: 'Went to status.example.org', url: 'https://status.example.org/' }] });
  const lines = numbered(buildSopMarkdown(buildSession(dump)));
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^2\. Went to \*\*status\.example\.org\*\*/);
});

test('private sites: the page is named by its site only, no title', () => {
  const m = buildSession(readOnly());
  const pm = privateModel(m, (u) => /docs\.example\.com/.test(u || ''));
  const lines = numbered(buildSopMarkdown(pm, { blur: true, detect }));
  assert.equal(lines[0], '1. Opened **docs.example.com**');
});

test('the range limits visits like steps', () => {
  const m = buildSession(readOnly());
  assert.deepEqual(numbered(buildSopMarkdown(m, { range: { from: T0 + 3500, to: T0 + 60000 } })), ['1. Opened **Status page** (`status.example.org`)']);
});

test('recordings a person made with interactions keep their SOP unchanged', () => {
  const m = buildSession(sample);
  assert.ok(sopSteps(m).every((x) => typeof x.i === 'number'));
  const md = buildSopMarkdown(m);
  const agentMd = buildSopMarkdown(buildSession({ ...sample, session: { ...sample.session, startedBy: { agent: 'aside', via: 'page' } } }));
  for (const line of numbered(md)) assert.ok(agentMd.includes(line.replace(/^\d+\. /, '')), 'an agent recording keeps every step: ' + line);
});

test('agent SOP (worker composition): a 404-only tab adds no Opened or Went to step, and its notes stay', () => {
  const dump = readOnly({ steps: [
    { tabId: 42, ts: T0 + 4100, kind: 'nav', verb: 'Went to', target: 'status.example.org', label: 'Went to status.example.org', url: 'https://status.example.org/' },
    { tabId: 42, ts: T0 + 4200, kind: 'loaderror', status: 404 },
    { tabId: 42, ts: T0 + 4300, kind: 'note', verb: 'Note', target: 'Status', label: 'Status', text: 'The status page was missing.' },
    { tabId: 41, ts: T0 + 2500, kind: 'marker', verb: 'Marker', target: 'agent: reading', label: 'agent: reading' },
  ] });
  dump.tabs[1].errorOnly = true;
  // sw.js deps.buildSop: withoutFailedPages(buildSession(dump)) then buildSopMarkdown (what recording.sop and auto-export use)
  const md = buildSopMarkdown(withoutFailedPages(buildSession(dump)));
  assert.deepEqual(numbered(md), ['1. Opened **Install guide for sara.ahmed@northwind.test** (`docs.example.com`)', '2. Marker **agent: reading**']);
  assert.ok(!md.includes('status.example.org') && !md.includes('404'), md);
  assert.match(md, /^### Status\n\nThe status page was missing\.$/m, 'the note on the failed tab is kept');
  const ok = { ...dump, tabs: dump.tabs.map((t) => ({ ...t, errorOnly: false })) };
  assert.equal(numbered(buildSopMarkdown(withoutFailedPages(buildSession(ok)))).length, 3, 'a tab with a good load is listed as before');
});

// A tab that was opened and never recorded (closed, or the recording stopped, before the recorder was in it).
const lostRow = (over = {}) => ({ tabId: 43, url: 'https://billing.example.net/', title: '', status: 'uncaptured', uncapturedReason: 'closed_early', firstSeen: T0 + 2000, closedAt: T0 + 2600, ...over });
test('a tab that closed before recording could start is listed as "Opened <site> (not captured)"', () => {
  const dump = readOnly();
  dump.tabs.push(lostRow());
  dump.steps.push({ tabId: 43, ts: T0 + 2600, kind: 'uncaptured', reason: 'closed_early', label: 'Closed before recording could start' });
  const m = buildSession(dump);
  assert.deepEqual(m.tabs.map((t) => t.tabId), [41, 42], 'it has nothing to play: not a lane');
  assert.deepEqual(m.uncaptured, [{ tabId: 43, reason: 'closed_early', label: 'Closed before recording could start', at: T0 + 2000, closedAt: T0 + 2600, url: 'https://billing.example.net/', name: 'billing.example.net', host: 'billing.example.net' }]);
  const md = buildSopMarkdown(m, { blur: true, detect });
  assert.deepEqual(numbered(md), [
    '1. Opened **Install guide for \\[email\\]** (`docs.example.com`)',
    '2. Opened **billing.example.net** (not captured)',
    '3. Opened **Status page** (`status.example.org`)',
  ]);
  assert.match(md, /^## billing\.example\.net$/m, 'under its own site');
  assert.equal(sopSteps(m).find((x) => x.s.notCaptured).i, 'missed:43');
  // the worker's composition for recording.sop and auto-export, and private sites
  assert.equal(numbered(buildSopMarkdown(withoutFailedPages(m)))[1], '2. Opened **billing.example.net** (not captured)');
  const pm = privateModel(m, (u) => /billing/.test(u || ''));
  assert.equal(numbered(buildSopMarkdown(pm))[1], '2. Opened **billing.example.net** (not captured)', 'site only, as for any private site');
  // the range limits it like a visit
  assert.equal(numbered(buildSopMarkdown(m, { range: { from: T0 + 3500, to: T0 + 60000 } })).length, 1);
  // a recording that stopped first reads the same
  const stopped = buildSession({ ...dump, tabs: [...dump.tabs.slice(0, 2), lostRow({ uncapturedReason: 'stopped_early', closedAt: undefined })] });
  assert.equal(stopped.uncaptured[0].label, 'Recording stopped before this tab was recorded');
  assert.equal(numbered(buildSopMarkdown(stopped))[1], '2. Opened **billing.example.net** (not captured)');
  assert.deepEqual([m.accounting.closedEarly, m.accounting.uncaptured, m.accounting.empty, stopped.accounting.stoppedEarly], [1, 0, 0, 1]);
});

test('a tab the recorder could never attach to gets the SOP line too, without a reason and without leaving Studio\'s count', () => {
  const plain = buildSession(readOnly());
  assert.deepEqual(plain.uncaptured, []);
  assert.ok(!('closedEarly' in plain.accounting) && !('stoppedEarly' in plain.accounting));
  // attach failed and the tab stayed open to the end: the older vocabulary, a row with no reason (or one this build does not know)
  for (const row of [lostRow({ uncapturedReason: undefined, closedAt: undefined }), lostRow({ uncapturedReason: 'something_new' })]) {
    const dump = readOnly();
    dump.tabs.push(row);
    const m = buildSession(dump);
    assert.deepEqual(m.uncaptured.map((u) => [u.tabId, u.reason, u.label, u.closedAt, u.name]), [[43, null, null, null, 'billing.example.net']]);
    assert.equal(numbered(buildSopMarkdown(m))[1], '2. Opened **billing.example.net** (not captured)');
    assert.equal(numbered(buildSopMarkdown(m)).length, 3);
    assert.deepEqual(m.accounting, accountTabs(dump.tabs, m.tabs));
    assert.deepEqual([m.accounting.uncaptured, m.accounting.empty, m.accounting.closedEarly], [1, 0, undefined], 'still "could not start or resume capture" in Studio');
  }
  // a tab with chunks never gets the line, whatever its row says
  for (const status of ['uncaptured', 'unsupported']) {
    const dump = readOnly();
    dump.tabs[1] = { ...dump.tabs[1], status };
    const m = buildSession(dump);
    assert.deepEqual(m.uncaptured, []);
    assert.deepEqual(numbered(buildSopMarkdown(m)), numbered(buildSopMarkdown(plain)));
  }
  const flagged = readOnly();
  flagged.tabs[1] = { ...flagged.tabs[1], status: 'uncaptured', uncapturedReason: 'closed_early' };
  assert.deepEqual(buildSession(flagged).uncaptured, []);
});

test('a page no extension can record is listed only in a tab the agent named', () => {
  const browserPage = { tabId: 44, url: '', title: '', status: 'unsupported', firstSeen: T0 + 2000 };
  const named = readOnly();
  named.session.scope = { mode: 'tabs', tabIds: [41, 42, 44] };
  named.tabs.push(browserPage);
  const m = buildSession(named);
  assert.deepEqual(m.uncaptured.map((u) => [u.tabId, u.reason]), [[44, null]]);
  assert.equal(numbered(buildSopMarkdown(m))[1], '2. Opened **a page** (not captured)');
  assert.equal(m.accounting.unsupported, 1, 'Studio counts it as before');
  // every tab, a window, or a person's recording: browser pages are simply not part of it
  for (const session of [{ ...named.session, scope: { mode: 'all' } }, { ...named.session, scope: { mode: 'window', windowId: 1 } }, { ...named.session, startedBy: undefined }]) {
    assert.deepEqual(buildSession({ ...named, session }).uncaptured, []);
  }
});

test('old recordings are unchanged', () => {
  const plain = buildSession(readOnly());
  // rows that were never "uncaptured": closed with nothing stored, excluded, frozen, discarded, unsupported in a recording with no scope
  for (const status of ['closed', 'excluded', 'frozen', 'discarded', 'unsupported', 'live']) {
    const dump = readOnly();
    dump.tabs.push(lostRow({ status, uncapturedReason: undefined }));
    const m = buildSession(dump);
    assert.deepEqual(m.uncaptured, [], status);
    assert.deepEqual(numbered(buildSopMarkdown(m)), numbered(buildSopMarkdown(plain)), status);
    assert.deepEqual(m.accounting, accountTabs(dump.tabs, m.tabs));
  }
  assert.deepEqual(buildSession(sample).uncaptured, []);
});

test("a person's recording with interactions does not gain not-captured lines", () => {
  const m = buildSession({ ...sample, tabs: [...sample.tabs, lostRow({ firstSeen: sample.session.startedAt + 1000, closedAt: sample.session.startedAt + 1500 })] });
  assert.equal(m.uncaptured.length, 1);
  assert.ok(sopSteps(m).every((x) => typeof x.i === 'number'));
});

test('indexed recordings list the tab from its row too', () => {
  const index = { session: { id: 'ro', startedAt: T0, endedAt: T0 + 60000, startedBy: { agent: 'aside', via: 'page' } }, start: T0 + 1000, end: T0 + 9000,
    pages: [{ tabId: 41, pageId: 'p41', t0: T0 + 1000, t1: T0 + 6000 }] };
  const m = buildReplayOverview(index, [{ tabId: 41, url: 'https://docs.example.com/', title: 'Docs', status: 'live' }, lostRow()], []);
  assert.deepEqual(m.uncaptured.map((u) => [u.tabId, u.reason]), [[43, 'closed_early']]);
  assert.deepEqual(numbered(buildSopMarkdown(m)), ['1. Opened **Docs** (`docs.example.com`)', '2. Opened **billing.example.net** (not captured)']);
  assert.equal(m.accounting.closedEarly, 1);
});
