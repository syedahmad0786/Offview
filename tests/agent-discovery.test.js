import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouter } from '../extension/agent/router.js';
import { fakeDeps } from './agent-fakes.mjs';

test('discovery keeps tab choices but only a live keyed owner sees page details, even with raw enabled', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  db.agent.allowRaw = true;
  db.settings.exclusions = ['excluded.example'];
  db.openTabs = ['parent', 'child', 'other', 'excluded', 'removed', 'pending'].map((name, id) => ({
    id, windowId: 8, groupId: 3, title: `${name} document`, url: `https://${name}.example/private?view=detail`,
  }));
  db.openTabs[5].pendingUrl = 'https://destination.example/';
  const state = { recording: true, sessionId: 's1', startedBy: { callerKey: 'owner' },
    scope: { tabIds: [0, 3, 4, 5], descendants: [1], removed: [4] } };
  db.live.set(state.sessionId, state);
  const list = async args => {
    const result = await router.handle({ v: 1, cmd: 'tabs.list', args, agent: 'aside' }, { via: 'native' });
    assert.ok(result.ok, result.error?.message);
    return result.result.tabs;
  };
  for (const args of [{}, { raw: true }, { sessionKey: 'wrong', raw: true }]) {
    const rows = await list(args);
    assert.equal(rows.length, 6);
    assert.ok(rows.every(t => t.title === '' && !t.url.includes('/private') && t.windowId === 8 && t.groupId === 3));
  }
  const keyed = await list({ sessionKey: 'owner' });
  assert.deepEqual(keyed.map(t => t.title), ['parent document', 'child document', '', '', '', '']);
  assert.ok(keyed.every(t => !t.url.includes('/private')));
  const raw = await list({ sessionKey: 'owner', raw: true });
  assert.deepEqual(raw.filter(t => t.url.includes('/private')).map(t => t.tabId), [0, 1]);
  assert.ok(raw.slice(2).every(t => !t.title));
  state.recording = false;
  assert.ok((await list({ sessionKey: 'owner', raw: true })).every(t => !t.title && !t.url.includes('/private')));
});
