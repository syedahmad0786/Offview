import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardSummary } from '../extension/core/library-card.js';
import { recordingDocument } from '../extension/core/library-search.js';
import { interactionTime, recordingTime } from '../extension/core/summary.js';
import { createRouter } from '../extension/agent/router.js';
import { fakeDeps } from './agent-fakes.mjs';

const startedAt = 29_958_835 * 60000;

test('wall time keeps exact short and long recordings, including zero length', () => {
  for (const [ms, label] of [[0, '0:00'], [237022, '3:57'], [480 * 60000, '8:00:00'], [738 * 60000, '12:18:00']]) {
    const s = Object.freeze({ startedAt, endedAt: startedAt + ms });
    assert.equal(recordingTime(s).durationMs, ms);
    assert.equal(cardSummary(s).duration, label);
  }
});

test('absent and malformed endpoints neither become an epoch nor break search', () => {
  assert.equal(Math.round((null - startedAt) / 60000), -29_958_835);
  for (const [s, status] of [
    [{ endedAt: startedAt }, 'missing-start'], [{ startedAt, endedAt: null, summarizedAt: startedAt + 20 }, 'missing-end'],
    [{ startedAt, endedAt: 0 }, 'invalid'], [{ startedAt, endedAt: startedAt - 1 }, 'invalid'],
    [{ startedAt: NaN, endedAt: startedAt }, 'invalid'], [{ startedAt, endedAt: Infinity }, 'invalid'],
    [{ startedAt: 'invalid', endedAt: startedAt }, 'invalid'], [{ startedAt: 1e20, endedAt: 1e21 }, 'invalid'],
  ]) {
    const session = Object.freeze({ ...s, name: 'Catalog', activity: [1], stepCount: 1 });
    const time = recordingTime(session);
    assert.equal(time.timeStatus, status);
    assert.equal(time.durationMs, null);
    assert.equal(cardSummary(session).duration, 'Duration unknown');
    assert.notEqual(cardSummary(session).activity.kind, 'peak');
    const doc = recordingDocument({ session, tabs: [], steps: [], chat: [] });
    assert.equal(doc.name, 'Catalog');
    if (time.startedAt == null) assert.equal(doc.date, '');
  }
});

test('interactions use the recording window, not idle tails, duplicates or notes', () => {
  const wall = recordingTime({ startedAt, endedAt: startedAt + 738 * 60000 });
  const steps = [10000, 0, -1, 2000, 2000, 12000, 739 * 60000].map(t => ({ ts: startedAt + t, kind: 'click' }));
  steps.push({ ts: startedAt + 5000, kind: 'note' });
  assert.deepEqual(interactionTime(steps, wall), { spanMs: 12000, activeMs: 4000 });
  assert.equal(interactionTime([], wall), null);
  assert.equal(interactionTime(steps, recordingTime({ startedAt })), null);
});

test('list and get use confirmed live state, never the summary timestamp as a stop', async () => {
  const { deps, db, addSession } = fakeDeps({ now: () => startedAt + 7000 });
  addSession('missing', { startedAt, endedAt: null, summarizedAt: startedAt + 10000 });
  addSession('live', { startedAt, endedAt: null });
  addSession('ordered', { startedAt, endedAt: startedAt + 237022 });
  db.state = { recording: true, sessionId: 'live' };
  const router = createRouter(deps);
  const call = async (cmd, args) => (await router.handle({ v: 1, id: 'r', cmd, args })).result;
  const list = (await call('recordings.list', {})).recordings;
  for (const [id, status, duration] of [['missing', 'missing-end', null], ['live', 'live', 7000], ['ordered', 'complete', 237022]]) {
    const row = (await call('recording.get', { id, steps: false })).recording;
    for (const s of [row, list.find(r => r.id === id)]) {
      assert.equal(s.timeStatus, status);
      assert.equal(s.durationMs, duration);
      assert.equal(s.recording, id === 'live');
      assert.equal(s.endedAt, id === 'ordered' ? startedAt + 237022 : null);
    }
  }
  const detail = (await call('recording.get', { id: 's1000' })).recording;
  assert.deepEqual(detail.interactionTime, { spanMs: 1000, activeMs: 1000 });
  assert.equal(detail.durationMs, 60000);
});
