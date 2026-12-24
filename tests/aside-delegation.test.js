import assert from 'node:assert/strict';
import test from 'node:test';
import { delegatePage, delegationSummary, joinDelegate } from '../extension/agent/aside-delegation.js';
import { normalizeMembership } from '../extension/core/session-membership.js';
import { hideAccess } from '../extension/core/conversation.js';
import { storedAgents } from '../extension/core/agent-parts.js';

const state = () => ({
  sessionId: 'recording', startedBy: { callerKey: 'parent', agent: 'aside', via: 'page', screen: 'off' },
  scope: normalizeMembership({ mode: 'tabs', tabIds: [1], baseline: [2], removed: [3] }),
  delegations: [{ digest: 'a', expires: Date.now() + 10000, tabs: [] }],
});
const sender = { frameId: 0, documentId: 'caller', tab: { id: 4 } };
const request = { agent: 'aside', cmd: 'open', args: { join: 'ovj-' + '1'.repeat(32), url: 'https://board.example/' } };

test('a handoff accepts only one unambiguous live owner and its own calling page', async () => {
  const s = state();
  const open = async () => assert.fail('an unverified caller reached navigation');
  const deps = { live: () => [s], sign: async () => 'a', open };
  for (const args of [{ start: true }, { sessionKey: 'parent' }, { share: true }, { tabIds: [5] }, { join: 'invalid' }]) {
    await assert.rejects(delegatePage({ ...request, args: { ...request.args, ...args } }, sender, deps), { code: 'forbidden' });
  }
  await assert.rejects(delegatePage(request, { ...sender, frameId: 1 }, deps), { code: 'forbidden' });
  await assert.rejects(delegatePage(request, sender, { ...deps, live: () => [s, state()] }), { code: 'forbidden' });
  const joined = await delegatePage(request, sender, { ...deps, open: async opts => {
    assert.equal(opts.sessionId, s.sessionId);
    assert.equal(opts.callerTab.id, sender.tab.id);
    assert.equal(opts.delegation.documentId, sender.documentId);
    return { ok: true, tabId: opts.callerTab.id };
  } });
  assert.deepEqual(joined, { tabId: 4, claimed: true });
});

test('first owner, pre-existing tabs, removals, expiry, restart and tab limits win over a helper grant', () => {
  const s = state();
  for (const id of [1, 2, 3]) assert.throws(() => joinDelegate(s, 'a', id), { code: 'forbidden' });
  assert.throws(() => joinDelegate({ ...s, restartedAt: Date.now() }, 'a', 4), { code: 'forbidden' });
  assert.throws(() => joinDelegate(s, 'other', 4), { code: 'forbidden' });
  assert.deepEqual(joinDelegate(s, 'a', 4)[0].tabs, [4]);
  const by = screen => ({ ...s, startedBy: { ...s.startedBy, ...screen } });
  assert.deepEqual(joinDelegate(by({ screen: 'window', workspace: true }), 'a', 4)[0].tabs, [4], 'a task filming its own window still pairs helpers for pages');
  for (const screen of [{ screen: 'window' }, { screen: 'app' }, { screen: 'app', workspace: true }]) assert.throws(() => joinDelegate(by(screen), 'a', 4), { code: 'forbidden' });
  s.delegations[0].tabs = Array.from({ length: 200 }, (_, i) => i + 10);
  assert.throws(() => joinDelegate(s, 'a', 4), { code: 'forbidden' });
  s.delegations[0].tabs = [];
  s.delegations[0].expires = Date.now() - 1;
  assert.throws(() => joinDelegate(s, 'a', 4), { code: 'forbidden' });
});

test('an issued handoff, claimed tab and stored first snapshot count separately', () => {
  const grants = [{ tabs: [] }, { tabs: [1, 2] }, { tabs: [3] }];
  const pages = [{ tabId: 1, firstFull: 20 }, { tabId: 1, firstFull: 500 }, { tabId: 2, firstFull: null },
    { tabId: 3, firstFull: Infinity }, { tabId: 4, firstFull: 30 }];
  assert.deepEqual(delegationSummary(grants, pages), { issued: 3, claimed: 2, captured: 1, pending: 1, pages: 3, pendingPages: 2 });
});

test('the code of a handoff or an offer is hidden from a recording even when it is sent alone', async () => {
  const s = { ...state(), delegations: [] };
  const before = globalThis.chrome;
  globalThis.chrome = { runtime: { getURL: page => 'chrome-extension://' + 'a'.repeat(32) + '/' + page } };
  try {
    const deps = { live: () => [s], sign: async text => text, edit: async (id, change) => Object.assign(s, change(s)) };
    const ask = args => delegatePage({ agent: 'aside', cmd: 'delegate', args: { sessionKey: 'parent', ...args } }, sender, deps);
    const { offer } = await ask({ pair: true }), { finishUrl } = await ask({});
    for (const code of [offer, new URL(finishUrl).searchParams.get('join')]) {
      assert.equal(hideAccess(code), '[private handoff]');
      const [, helper] = storedAgents([{ id: 1 }, { id: 2, parentId: 1, title: code, inputs: [{ at: 6, text: code }] }]);
      assert.ok(!JSON.stringify(helper).includes(code));
    }
  } finally { globalThis.chrome = before; }
});
