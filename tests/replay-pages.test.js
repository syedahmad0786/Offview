import test from 'node:test';
import assert from 'node:assert/strict';
import { projectCss } from '../extension/agent/export.js';
import { playbackPages } from '../extension/handoff/pages.js';

test('local page styles keep literal visibility selectors, not arbitrary attributes or payloads', () => {
  const css = `@scope (.board) {
    .sheet[aria-hidden="true"] { opacity:0; pointer-events:none; background:url(private.png) }
    header[aria-hidden = 'false'] .sheet { opacity:1 }
    .sheet[aria-hidden=true] { visibility:hidden }
    .sheet[aria-hidden="private"] { color:red }
    [aria-hidden=true][title=private] { display:none }
    [data-private] { color:red }
  }`;
  const name = s => ({ board: 'e1', sheet: 'e2' })[s] || 'unknown';
  assert.equal(projectCss(css, name, true).replace(/['"\s]/g, ''), '@scope(.e1){.e2[aria-hidden=true]{opacity:0;pointer-events:none}header[aria-hidden=false].e2{opacity:1}.e2[aria-hidden=true]{visibility:hidden}}');
  assert.equal(projectCss('.sheet[aria-hidden="true"] {opacity:0}', name), '');
  assert.equal(projectCss('.sheet[aria-hidden="true"][data-name="private"] {display:none}', name, true), '');
});

test('a same-origin document commit leaves a gap until its own picture, not a stale page with a new caption', () => {
  const a = 'https://reports.test/north', b = 'https://reports.test/south';
  const events = [
    { type: 4, timestamp: 0, data: { href: a } }, { type: 2, timestamp: 4 },
    { type: 4, timestamp: 1957, data: { href: b } }, { type: 2, timestamp: 1962 },
  ];
  const options = { steps: [{ tabId: 1, kind: 'nav', ts: 1000, url: b }], start: 0, end: 2400, blocked: () => false, redact: s => s };
  const tab = { tabId: 1, events, life: [], failed: [] };
  const time = lane => lane.views?.map(v => [v.ts, v.until]);
  assert.deepEqual(time(playbackPages(tab, events, options)), [[4, 1000], [1962, 2401]]);
  assert.deepEqual(time(playbackPages(tab, events, { ...options, steps: [...options.steps, { tabId: 1, kind: 'excluded', ts: 1700 }] })), [[4, 1000]]);
  const delayed = [...events.slice(0, 2), { type: 4, timestamp: 1100, data: { href: a } }, { type: 2, timestamp: 1110 }, ...events.slice(2)];
  assert.deepEqual(time(playbackPages({ ...tab, events: delayed }, delayed, options)), [[4, 1000], [1962, 2401]]);
  const before = 'https://reports.test/search?q=one', after = 'https://reports.test/search?q=two';
  const queries = delayed.map(e => e.type !== 4 ? e : { ...e, data: { href: e.data.href === a ? before : after } });
  const search = { ...options, steps: [{ ...options.steps[0], url: after }] };
  assert.deepEqual(time(playbackPages({ ...tab, events: queries }, queries, search)), [[4, 1000], [1962, 2401]]);
  assert.equal(playbackPages(tab, events, { ...options, steps: [{ ...options.steps[0], kind: 'spa' }] }).events, events);
});

test('a document can replace its route before the first snapshot, but another document cannot authorize the landing', () => {
  const events = [
    { type: 4, timestamp: 0, data: { href: 'https://amber.test/0' } }, { type: 2, timestamp: 3 },
    { type: 4, timestamp: 5212, data: { href: 'https://cedar.test/shown-1' } }, { type: 2, timestamp: 5225 },
  ];
  const tab = { tabId: 1, events, life: [], failed: [] };
  const commit = { ts: 4245, tabId: 1, kind: 'nav', url: 'https://cedar.test/1', documentId: 'new' };
  const route = { ...commit, ts: 4252, kind: 'spa', url: 'https://cedar.test/' };
  const views = (...steps) => playbackPages(tab, events, {
    steps, start: 0, end: 8798, blocked: () => false, redact: s => s,
  }).views.map(v => [v.ts, v.until, v.label]);
  const first = [3, 4245, 'amber.test'];
  const landing = [5225, 8799, 'cedar.test'];
  assert.deepEqual(views(commit, route), [first, landing]);
  assert.deepEqual(views({ ...commit, url: 'https://cedar.test/' }), [first, landing]);
  assert.deepEqual(views(commit, { ...route, documentId: 'old' }), [first]);
  assert.deepEqual(views(commit, { ...route, url: 'https://other.test/' }), [first]);
  assert.deepEqual(views(commit, { ...route, url: 'https://cedar.test/wrong' }), [first]);
});

test('an origin-only commit accepts a new same-site picture but not a late copy of the outgoing page', () => {
  const north = 'https://reports.test/north', south = 'https://reports.test/south';
  const events = [
    { type: 4, timestamp: 0, data: { href: north } }, { type: 2, timestamp: 4 },
    { type: 4, timestamp: 1150, data: { href: north } }, { type: 2, timestamp: 1155 },
    { type: 4, timestamp: 1957, data: { href: south } }, { type: 2, timestamp: 1962 },
  ];
  const tab = { tabId: 1, events, life: [], failed: [] };
  const options = { start: 0, end: 2400, blocked: () => false, redact: s => s,
    steps: [{ tabId: 1, kind: 'nav', ts: 1000, url: 'https://reports.test/' }] };
  const lane = playbackPages(tab, events, options);
  assert.deepEqual(lane.views.map(v => [v.ts, v.until]), [[4, 1000], [1962, 2401]]);
  assert.deepEqual(lane.events.map(e => e.timestamp), [0, 4, 1957, 1962]);
  assert.equal(playbackPages(tab, events, { ...options, blocked: url => url === south }).views.length, 1);
});

test('leaving an excluded SPA route requires both fresh public metadata and a full picture', () => {
  const url = 'https://reports.test/public';
  const events = [
    { type: 4, timestamp: 0, data: { href: url } }, { type: 2, timestamp: 4 },
    { type: 4, timestamp: 1100, data: { href: url } }, { type: 2, timestamp: 1205 },
    { type: 4, timestamp: 1250, data: { href: 'https://reports.test/private' } }, { type: 2, timestamp: 1300 },
    { type: 4, timestamp: 1420, data: { href: url } }, { type: 2, timestamp: 1470 },
  ];
  const tab = { tabId: 1, events, life: [], failed: [] };
  const excluded = { tabId: 1, kind: 'excluded', ts: 1000, url: '' };
  const back = { tabId: 1, kind: 'spa', ts: 1200, url, documentId: 'same' };
  const lane = (...steps) => playbackPages(tab, events, {
    steps, start: 0, end: 1700, blocked: u => u.endsWith('/private'), redact: s => s,
  });
  assert.deepEqual(lane(excluded, back).views.map(v => [v.ts, v.until, v.since]), [[4, 1000, 0], [1470, 1701, 1200]]);
  assert.deepEqual(lane(excluded, back).events.map(e => e.timestamp), [0, 4, 1420, 1470]);
  assert.equal(lane(excluded).views.length, 1);
  assert.equal(lane(excluded, { ...back, url: 'https://reports.test/private' }).views.length, 1);
});
