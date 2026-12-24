import test from 'node:test';
import assert from 'node:assert/strict';
import { createActiveSessions, idleDeadline } from '../extension/core/active-sessions.js';
import { normalizeMembership, memberOf, owns, admitsTab, followOpener, pinMember, forgetMember, replaceMember, orphaned } from '../extension/core/session-membership.js';
import {
  sharedSettings, sameMembers, emptyRecord, openEpoch, epochOf, startEpoch, closeEpochs, admits, admitted, typedByMember,
} from '../extension/core/capture-epochs.js';

const normalize = (s) => normalizeMembership(s, (v) => (typeof v === 'string' && v ? v : null));
const matches = (rule, url) => url.startsWith(rule);

test('a recording records the tabs it owns: claims and the tabs opened from them, nothing else', () => {
  const child = { id: 3, openerTabId: 1, windowId: 99, groupId: 7 };
  const grandchild = { id: 4, openerTabId: 3, windowId: 99, groupId: 7 };
  let left = normalize({ mode: 'tabs', tabIds: [1] });
  const right = normalize({ mode: 'tabs', tabIds: [2] });
  left = followOpener(followOpener(left, child, 1), grandchild, 3);
  assert.equal(owns(left, 4), true);
  assert.equal(owns(right, 4), false);
  assert.equal(followOpener(right, grandchild, 3), right, 'an opener it does not own adds nothing');
  assert.equal(owns(left, 2), false, 'a neighbour in the same window and group is not owned');
  assert.equal(admitsTab(left, { id: 2, windowId: 99, groupId: 7, url: 'https://x.test/' }, matches), false, 'and no rule admits it');
  assert.equal(owns(pinMember(right, 4), 4), true);
  assert.equal(owns(forgetMember(left, 3), 3), false);
  const gone = forgetMember(left, 4);
  assert.equal(followOpener(gone, grandchild, 3), gone, 'a removed tab is not followed back in');
  assert.equal(owns(pinMember(forgetMember(left, 3), 3), 3), true, 'adding a removed tab brings it back');
  assert.equal(owns(replaceMember(left, 1, 9), 9), true);
  assert.equal(owns(replaceMember(left, 1, 9), 1), false);
  assert.equal(memberOf(left, { id: 1, groupId: -1, windowId: 5, url: 'https://elsewhere.test/' }), true, 'navigation, group and window never change ownership');
});

test('group, window and follow patterns only admit tabs nobody owns yet', () => {
  const scope = normalize({ mode: 'group', groupId: 7 });
  const member = { id: 5, windowId: 2, groupId: 7, url: 'https://example.test/project' };
  assert.equal(owns(scope, 5), false, 'being in the group is not ownership');
  assert.equal(admitsTab(scope, member, matches), true);
  assert.equal(admitsTab(scope, { ...member, groupId: 8 }, matches), false, 'another group in the same window');
  assert.equal(admitsTab(scope, { ...member, groupId: -1 }, matches), false);
  assert.equal(admitsTab(forgetMember(scope, 5), member, matches), false, 'a removed tab is not admitted again');
  assert.equal(admitsTab(normalize({ mode: 'group' }), member, matches), false, 'no group id: nothing is admitted');
  assert.equal(admitsTab(normalize({ mode: 'group', groupId: -1 }), { ...member, groupId: -1 }, matches), false, 'ungrouped is not a group');
  assert.equal(normalize({ groupId: 0 }).mode, 'group', 'group id 0 is a real group');
  assert.equal(admitsTab(normalize({ mode: 'window', windowId: 2 }), member, matches), true);
  assert.equal(admitsTab(normalize({ mode: 'window', windowId: 3 }), member, matches), false);
  const follow = normalize({ mode: 'tabs', follow: ['https://example.test/'] });
  assert.equal(admitsTab(follow, member, matches), true);
  assert.equal(admitsTab(follow, { ...member, url: 'https://other.test/' }, matches), false);
  assert.deepEqual(normalize({ mode: 'urls', urls: ['https://a.test/'] }).follow, ['https://a.test/'], 'a urls scope is a follow rule');
  assert.equal(admitsTab(normalize({ mode: 'unrecognized' }), member, matches), false);
  assert.equal(admitsTab(normalize(null), member, matches), false);
  assert.equal(normalize({ mode: 'tab', tabIds: [4, 5] }).tabIds.length, 1);
  assert.deepEqual(normalize({ mode: 'tabs', openerTabId: 6 }).tabIds, [], 'the tab that was in front when a tab was made is not a claim');
  assert.deepEqual(normalize({ mode: 'tabs', tabIds: [null, '', -1, 2] }).tabIds, [2], 'null is not tab 0');
});

test('after a browser restart ids are stale: the recording owns nothing and keeps no rule, only claims', () => {
  const scope = pinMember(normalize({ mode: 'group', groupId: 7, follow: ['https://a.test/'], baseline: [1, 2] }), 12);
  const lost = orphaned(scope);
  assert.equal(owns(lost, 12), false);
  assert.equal(admitsTab(lost, { id: 30, groupId: 7, url: 'https://b.test/' }, matches), false, 'a recycled group id admits nothing');
  assert.equal(admitsTab(lost, { id: 30, groupId: 7, url: 'https://a.test/x' }, matches), false, 'the tabs the browser brings back are old tabs under new ids: no URL rule takes them');
  assert.equal(admitsTab(orphaned(normalize({ mode: 'all' })), { id: 30, url: 'https://a.test/x' }, matches), false, 'nor does "every tab"');
  assert.deepEqual(lost.baseline, [], 'the old baseline names tabs that no longer exist');
  assert.equal(owns(pinMember(lost, 30), 30), true, 'a claim by id still works');
  assert.equal(lost.orphaned, true);
});

test('the registry serializes concurrent starts and restores sessions after a restart', async () => {
  let saved;
  const deps = { read: () => structuredClone(saved), write: (entries) => { saved = structuredClone(entries); } };
  const live = createActiveSessions(deps);
  await Promise.all(Array.from({ length: 12 }, (_, n) => live.set({ sessionId: `agent-${n}`, startedAt: 20, autopilot: { idleMinutes: 5 } })));
  assert.equal(live.snapshot().length, 12);
  await Promise.all([live.remove('agent-2'), live.edit('agent-3', (state) => ({ ...state, lastActivityAt: 40 }))]);
  const writes = JSON.stringify(saved);
  await live.edit('agent-4', (state) => state);
  assert.equal(JSON.stringify(saved), writes, 'an unchanged state is not rewritten');
  const restored = createActiveSessions(deps);
  assert.deepEqual(restored.snapshot(), [], 'nothing is assumed before the stored list is read');
  assert.equal((await restored.list()).length, 11);
  assert.equal(await restored.get('agent-2'), undefined);
  assert.equal(idleDeadline(await restored.get('agent-3')), 40 + 300000);
  assert.equal(idleDeadline(await restored.get('agent-4')), 20 + 300000);
});

test('idle deadline: last activity or the scope emptying, whichever is first; never without autopilot', () => {
  assert.equal(idleDeadline({ startedAt: 1000, lastActivityAt: 5000 }), null);
  assert.equal(idleDeadline({ startedAt: 1000, autopilot: { idleMinutes: 0 } }), null);
  const base = { startedAt: 1000, lastActivityAt: 61000, autopilot: { idleMinutes: 2 } };
  assert.equal(idleDeadline(base), 181000);
  assert.equal(idleDeadline({ ...base, emptySince: 30000 }), 150000, 'no open tab left: its own clock');
  assert.equal(idleDeadline({ ...base, emptySince: 90000 }), 181000);
  assert.equal(idleDeadline({ ...base, emptySince: null }), 181000, 'a tab came back: the empty clock is gone');
});

const m = (id, tabId = 7) => ({ id, tabId });
test('epochs: a joiner is never back-filled and needs a snapshot taken after it joined', () => {
  let { record, epoch, joined } = startEpoch(emptyRecord(), { pageId: 'p1', documentId: 'doc', members: [m('manual')], at: 100 });
  assert.equal(epoch.n, 1);
  assert.deepEqual(joined, ['manual']);
  assert.equal(admits(epoch, 'manual', { full: 0 }), true, 'a new recorder starts with its own snapshot');
  ({ record, epoch, joined } = startEpoch(record, { pageId: 'p1', documentId: 'doc', members: [m('manual'), m('agent-1')], at: 200, floor: 1, running: true }));
  assert.equal(epoch.n, 2);
  assert.deepEqual(joined, ['agent-1']);
  const first = epochOf(record, 'p1', 1);
  assert.equal(first.to, 200);
  assert.deepEqual(first.members.map((x) => x.id), ['manual'], 'the old epoch keeps its members: a late batch cannot reach the joiner');
  assert.equal(admits(first, 'agent-1', { full: 1 }), false);
  assert.equal(admits(epoch, 'agent-1', { full: 0 }), false, 'no snapshot yet: the joiner receives nothing');
  assert.equal(admits(epoch, 'manual', { full: 0 }), true, 'the member that was already there goes on');
  assert.equal(admits(epoch, 'agent-1', { full: 1 }), true);
  record = admitted(record, 'p1', 2, ['agent-1']);
  assert.equal(admits(openEpoch(record, 'p1'), 'agent-1', { full: 0 }), true);
  assert.equal(admits(openEpoch(record, 'p1'), 'agent-2', { full: 1 }), false, 'never a member, never a recipient');
});

test('epochs: leaving ends delivery, unknown epochs are never invented, numbers never repeat', () => {
  let { record } = startEpoch(emptyRecord(), { pageId: 'p1', documentId: 'doc', members: [m('a'), m('b')], at: 100 });
  let next = startEpoch(record, { pageId: 'p1', documentId: 'doc', members: [m('b')], at: 300, floor: 1, running: true });
  assert.deepEqual(next.joined, [], 'nobody joined: no snapshot is needed');
  assert.deepEqual(next.epoch.members, [m('b')]);
  record = next.record;
  assert.equal(epochOf(record, 'p1', 3), null);
  assert.equal(epochOf(record, 'other', 1), null);
  record = closeEpochs(record, 400);
  assert.equal(openEpoch(record, 'p1'), null);
  assert.deepEqual(epochOf(record, 'p1', 2).members, [m('b')], 'a closed epoch still routes its tail');
  // the page outlived the record (it reports epoch 9): the next number is above anything it has used
  next = startEpoch(emptyRecord(), { pageId: 'p1', documentId: 'doc', members: [m('b')], at: 500, floor: 9, running: true });
  assert.equal(next.epoch.n, 10);
  assert.equal(next.epoch.members[0].fresh, true, 'its stream\'s past is unknown: snapshot first');
  // a member still waiting for its snapshot joins again with the next epoch; force re-admits everyone
  const again = startEpoch(next.record, { pageId: 'p1', documentId: 'doc', members: [m('b')], at: 600, floor: 10, running: true });
  assert.deepEqual(again.joined, ['b']);
  const forced = startEpoch(record, { pageId: 'p2', documentId: 'doc2', members: [m('b')], at: 700, running: true, force: true });
  assert.deepEqual(forced.joined, ['b']);
  assert.equal(epochOf(forced.record, 'p1', 2).to, 400, 'earlier pages of the tab stay closed and known');
});

test('epochs: a new document or page never inherits members, and the record stays bounded', () => {
  let record = emptyRecord();
  for (let i = 0; i < 6; i++) ({ record } = startEpoch(record, { pageId: 'p' + i, documentId: 'd' + i, members: [m('a')], at: i }));
  assert.equal(record.pages.length, 3);
  assert.equal(epochOf(record, 'p0', 1), null);
  assert.equal(record.pages.filter((p) => p.epochs.some((e) => e.to == null)).length, 1, 'one open epoch per tab');
  for (let i = 0; i < 40; i++) ({ record } = startEpoch(record, { pageId: 'p5', documentId: 'd5', members: [m(i % 2 ? 'a' : 'b')], at: 10 + i, running: true }));
  assert.equal(record.pages.at(-1).epochs.length, 16);
  assert.equal(sameMembers([m('a'), m('b', 8)], [m('b', 8), m('a')]), true);
  assert.equal(sameMembers([m('a')], [m('a', 8)]), false, 'the same recording under another tab id is another member');
});

test('typed tags reach only the member named with them', () => {
  const tag = (c) => c.repeat(11);
  const by = typedByMember(['s1:' + tag('a'), 's2:' + tag('b'), 's1:' + tag('a'), 's1:' + tag('c'), 'bad', ':' + tag('d'), 's1:short', 7], 2);
  assert.deepEqual([...by.keys()], ['s1', 's2']);
  assert.deepEqual([...by.get('s1').tags], [tag('a'), tag('c')]);
  assert.deepEqual([...by.get('s2').tags], [tag('b')]);
  assert.equal(typedByMember(['s1:' + tag('a'), 's1:' + tag('b'), 's1:' + tag('c')], 2).get('s1').overflow, true);
  assert.equal(typedByMember(null, 2).size, 0);
  // a tag that must not be stored says so; the same one from an ordinary field may be
  const held = typedByMember(['s1:!' + tag('a'), 's1:!' + tag('b'), 's1:' + tag('b'), 's1:!' + tag('c'), 's1:' + tag('d'), 's1:!short'], 9).get('s1');
  assert.deepEqual([[...held.tags], [...held.held]], [['a', 'b', 'c', 'd'].map(tag), ['a', 'c'].map(tag)]);
  // ordinary words are the ones a full list leaves out, never what may be a secret
  const full = typedByMember(['s1:~' + tag('a'), 's1:~' + tag('b'), 's1:~' + tag('c'), 's1:' + tag('d'), 's1:!' + tag('e'), 's1:' + tag('a')], 2).get('s1');
  assert.deepEqual([[...full.tags], [...full.plain], [...full.held], full.overflow], [['a', 'b', 'd', 'e'].map(tag), [tag('b')], [tag('e')], true]);
});

test('a shared document is captured with the most private settings of its members', () => {
  const one = { strictPrivacy: false, quality: 'lite', recordCanvas: true };
  assert.equal(sharedSettings([one]), one, 'one member: its own settings, untouched');
  assert.deepEqual(sharedSettings([
    { strictPrivacy: true, quality: 'lite', recordIframes: false, strictSites: ['a.test'], blur: { names: true } },
    { strictPrivacy: false, quality: 'full', saveImages: true, recordCanvas: true, strictSites: ['b.test'] },
  ]), { strictPrivacy: true, quality: 'full', saveImages: false, recordCanvas: false, recordIframes: false, captureStyles: true, strictSites: ['a.test', 'b.test'], blur: { names: true } });
  assert.equal(sharedSettings([{ recordCanvas: true, saveImages: true }, { recordCanvas: true, saveImages: true }]).recordCanvas, true);
  assert.equal(sharedSettings([{ captureStyles: true }, { captureStyles: false }]).captureStyles, false, 'page styles are fetched only if every member allows it');
});
