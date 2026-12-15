import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReplayOverview, buildReplayStage, buildSession, veilAt } from '../extension/core/session.js';

const start = 10000, end = start + 30000;
const session = { startedAt: start, endedAt: end };
const interval = { from: start + 2000, to: start + 6000 };
const records = [
  { tabId: 1, status: 'live', captureGaps: [interval, { from: end - 1000, to: null }] },
  { tabId: 2, status: 'discarded' },
  { tabId: 3, status: 'closed', captureGaps: [{ from: start, to: end }] },
  { tabId: 4, status: 'live', captureGaps: [{ from: '10000', to: end }, { from: end, to: start }, null] },
];
const pages = [1, 2].map(tabId => ({ tabId, pageId: `p${tabId}`, t0: start, t1: end }));
const chunks = pages.map(p => ({ ...p, events: [
  { type: 4, timestamp: start, data: { href: 'https://example.test/' } },
  { type: 2, timestamp: start + 1, data: { node: { type: 0, id: 1, childNodes: [] } } },
  { type: 3, timestamp: end, data: { source: 0 } },
] }));
const steps = [{ kind: 'discarded', ts: start + 1000, tabId: 2 }];
const makeOverview = () => buildReplayOverview({ start, end, session, pages }, records, steps);
for (const [name, load] of [
  ['portable', () => buildSession({ session, tabs: records, chunks, steps })],
  ['indexed', makeOverview],
  ['windowed', () => buildReplayStage(makeOverview(), chunks, { from: start, to: end })],
]) test(`${name} replay separates observed attachment failures from lifecycle and idle`, () => {
  const m = load();
  const [first, second] = m.tabs;
  assert.deepEqual(m.accounting.interruptions, [records[0], records[2]].map(r => ({ tabId: r.tabId, gaps: r.captureGaps })));
  assert.equal(veilAt(m, first, interval.from - 1), null);
  assert.equal(veilAt(m, first, interval.from)?.kind, 'interrupted');
  assert.equal(veilAt(m, first, interval.to), null);
  assert.equal(veilAt(m, first, end)?.kind, 'interrupted');
  assert.equal(veilAt(m, second, interval.from)?.kind, 'discarded');
  assert.equal(second.life.some(s => s.kind === 'interrupted'), false);
});
