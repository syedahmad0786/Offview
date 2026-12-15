import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReplayOverview, buildSession, veilAt } from '../extension/core/session.js';
import { gapLabel } from '../extension/core/lane-health.js';

// A recording restored after the browser stopped without warning: its gap step has no tab and marks where it ends.
const start = 10000, end = start + 30000;
const pages = [1, 2].map(tabId => ({ tabId, pageId: 'p' + tabId, t0: start, t1: end }));
const chunks = pages.map(p => ({ ...p, events: [
  { type: 4, timestamp: start, data: { href: 'https://example.test/' } },
  { type: 2, timestamp: start + 1, data: { node: { type: 0, id: 1, childNodes: [] } } },
  { type: 3, timestamp: end, data: { source: 0 } },
] }));
const records = [{ tabId: 1, status: 'live' }, { tabId: 2, status: 'live' }];
const gap = { sessionId: 's', tabId: null, ts: end, kind: 'gap', label: 'Recording interrupted', from: end, to: null, reason: 'interrupted' };

for (const [name, load] of [
  ['portable', (session, steps) => buildSession({ session, tabs: records, chunks, steps })],
  ['indexed', (session, steps) => buildReplayOverview({ start, end, session, pages }, records, steps)],
]) {
  test(name + ': the interrupted gap is on every lane, at the end, and does not veil the replay', () => {
    const m = load({ startedAt: start, endedAt: end, stopReason: 'interrupted', interrupted: { at: end + 5000, keptUntil: end } }, [gap]);
    for (const t of m.tabs) {
      const g = t.life.filter(s => s.reason === 'interrupted');
      assert.deepEqual(g, [{ t0: end, t1: end, kind: 'gap', reason: 'interrupted' }]);
      assert.equal(veilAt(m, t, end - 1), null);
    }
    assert.equal(gapLabel('interrupted'), 'Recording interrupted: the browser or the computer stopped without warning');
  });

  test(name + ': a damaged range is a gap on every lane and veils that part', () => {
    const m = load({ startedAt: start, endedAt: end, damaged: { at: end, chunks: 1, all: false, from: start + 20000, to: start + 25000 } }, []);
    for (const t of m.tabs) {
      assert.deepEqual(t.life.filter(s => s.reason === 'damaged'), [{ t0: start + 20000, t1: start + 25000, kind: 'gap', reason: 'damaged' }]);
      assert.deepEqual(veilAt(m, t, start + 21000), { kind: 'gap', reason: 'damaged' });
    }
    assert.equal(gapLabel('damaged'), 'This part could not be read from disk');
  });
}

test('nothing to play: no damaged gap is drawn', () => {
  const m = buildSession({ session: { startedAt: start, endedAt: end, damaged: { at: end, chunks: 3, all: true, from: start, to: end } }, tabs: records, chunks, steps: [] });
  for (const t of m.tabs) assert.equal(t.life.some(s => s.reason === 'damaged'), false);
});
