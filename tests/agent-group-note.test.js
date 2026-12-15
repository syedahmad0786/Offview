import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extension/agent/router.js';
import { validateRequest, coerceArgs } from '../extension/agent/protocol.js';
import { toRequest } from '../agent/offview.mjs';
import { toolList } from '../agent/mcp.mjs';
import { fakeDeps } from './agent-fakes.mjs';

const req = (cmd, args, extra = {}) => Object.assign({ v: 1, id: 'r1', cmd, args }, extra);
const grouped = (deps, db) => {
  db.openTabs = [
    { id: 11, windowId: 1, groupId: 7, active: true, title: 'Inbox', url: 'https://mail.google.com/mail/u/0/#inbox' },
    { id: 12, windowId: 1, groupId: -1, active: false, title: 'Contacts', url: 'https://app.gohighlevel.com/contacts' },
    { id: 20, windowId: 1, groupId: 7, active: false, title: 'Offview agent', url: 'chrome-extension://x/agent.html' },
  ];
  return createRouter(deps);
};

// regression privacy incident: a start with no scope took the calling tab's whole group, which in Aside is shared with
// the person's own tabs. No scope now means claim-only, from every agent surface, with or without a key.
test('a start with no scope is claim-only from every agent surface, keyed or not: never the group, never all tabs', async () => {
  const cases = [
    ['page', { id: 20, groupId: 7, windowId: 1 }, {}],
    ['page', { id: 20, groupId: 7, windowId: 1 }, { sessionKey: 'glacier-1211' }],
    ['page', { id: 20, groupId: 7, windowId: 1 }, { sessionKey: 'glacier-1211', autopilot: { idleMinutes: 1 } }],
    ['page', { id: 20, groupId: -1 }, {}],
    ['page', null, { sessionKey: 'k2' }],
    ['native', null, {}],
    ['native', null, { sessionKey: 'k3' }],
    ['message', { id: 20, groupId: 7 }, { sessionKey: 'k4' }],
  ];
  for (const [via, callerTab, args] of cases) {
    const { deps, db } = fakeDeps();
    const r = grouped(deps, db);
    const res = await r.handle(req('start', args, { agent: 'aside' }), { via, callerTab });
    const what = JSON.stringify([via, callerTab, args]);
    assert.equal(res.ok, true, what + JSON.stringify(res));
    const sent = db.started[0];
    assert.deepEqual([sent.scope, sent.tabIds, sent.claimOnly], ['tabs', [], true], what);
    assert.equal(sent.groupId, undefined, what);
    assert.equal(sent.windowId, undefined, what);
    assert.equal(sent.follow, undefined, what);
    assert.match(res.result.hint, /no tab yet/, what);
    assert.match(res.result.hint, /2 minutes/, what);
  }
});

test('an explicit group scope: the id never comes from page arguments or non-page transports', async () => {
  const { deps, db } = fakeDeps();
  const r = grouped(deps, db);
  // native and other extension pages: no sender group
  let res = await r.handle(req('start', { scope: 'group' }, { agent: 'b' }), { via: 'native' });
  assert.equal(res.error.code, 'bad_request');
  assert.match(res.error.message, /groupId/);
  res = await r.handle(req('start', { scope: 'group' }, { agent: 'c' }), { via: 'message', callerTab: { id: 20, groupId: 7 } });
  assert.equal(res.error.code, 'bad_request', 'only the agent page in a tab gets its group');
  // an explicit group must exist; an explicit group wins over the caller's
  res = await r.handle(req('start', { groupId: 99 }, { agent: 'd' }), { via: 'native' });
  assert.equal(res.error.code, 'not_found');
  res = await r.handle(req('start', { scope: 'group', groupId: 7 }, { agent: 'e' }), { via: 'native' });
  assert.equal(res.ok, true);
  assert.deepEqual([db.started.at(-1).scope, db.started.at(-1).groupId], ['group', 7]);
  // agent page with an explicit scope keeps that scope
  res = await r.handle(req('start', { scope: 'tabs', tabIds: [12], sessionKey: 'explicit-tabs' }), { via: 'page', callerTab: { id: 20, groupId: 7 } });
  assert.equal(res.ok, true);
  assert.deepEqual([db.started.at(-1).scope, db.started.at(-1).tabIds], ['tabs', [12]]);
  assert.equal(validateRequest(req('start', { groupId: -1 })).ok, false);
});

test('tabs.list carries group ids (-1 when ungrouped) and no group titles', async () => {
  const { deps, db } = fakeDeps();
  const r = grouped(deps, db);
  db.openTabs[1].groupId = undefined;
  const res = await r.handle(req('tabs.list', {}));
  assert.deepEqual(res.result.tabs.map((t) => [t.tabId, t.groupId]), [[11, 7], [12, -1], [20, 7]]);
});

test('note: same preconditions as mark; text is redacted when read back and in exports', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  let res = await r.handle(req('note', { text: 'x' }));
  assert.equal(res.error.code, 'conflict');
  assert.equal(validateRequest(req('note', { text: 'x'.repeat(4001) })).ok, false);
  assert.equal(validateRequest(req('note', { text: 'x', title: 'y'.repeat(121) })).ok, false);
  assert.equal(validateRequest(req('note', {})).ok, false);
  await r.handle(req('start', {}, { agent: 'aside' }));
  res = await r.handle(req('note', { text: 'Reply to sara.ahmed@northwind.test about invoice', title: 'Task for Northwind' }, { agent: 'aside' }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.result, { sessionId: 's5000', ts: 7500, t: 2500 });
  const row = db.steps.get('s5000').at(-1);
  assert.deepEqual([row.kind, row.label, row.agent], ['note', 'Task for Northwind', 'aside']);
  await r.handle(req('stop', {}, { agent: 'aside' }));
  db.settings.privateSuggested = false;
  res = await r.handle(req('recording.get', { id: 's5000' }, { agent: 'aside' }));
  const note = res.result.steps.find((s) => s.kind === 'note');
  assert.ok(note, JSON.stringify(res.result.steps));
  assert.match(note.text, /\[email\]/);
  assert.doesNotMatch(JSON.stringify(note), /sara\.ahmed|Northwind/);
  res = await r.handle(req('recording.export', { id: 's5000' }, { agent: 'aside' }));
  const exported = res.result.dump.steps.find((s) => s.kind === 'note');
  assert.ok(exported);
  assert.doesNotMatch(JSON.stringify(exported), /sara\.ahmed|Northwind/);
});

test('note and group on the CLI, MCP and agent-page surfaces', () => {
  assert.deepEqual(toRequest(['note', 'Task:', 'reconcile', 'invoices', '--title', 'Task']).args, { text: 'Task: reconcile invoices', title: 'Task' });
  assert.deepEqual(toRequest(['start', '--group', '7']).args, { scope: 'group', groupId: 7 });
  assert.deepEqual(toRequest(['start', '--group']).args, { scope: 'group' });
  const tools = toolList();
  assert.ok(tools.some((t) => t.name === 'offview_note' && t.inputSchema.required.includes('text')));
  assert.ok(tools.find((t) => t.name === 'offview_start').inputSchema.properties.groupId);
  assert.deepEqual(coerceArgs('start', { scope: 'group', groupId: '7' }), { scope: 'group', groupId: 7 });
});

test('worker message entry: only Offview\'s own agent page in a tab passes its sender tab', async () => {
  const store = {};
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p },
    alarms: { onAlarm: { addListener() {} } },
    storage: { session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } },
  };
  const { installAgent } = await import('../extension/agent/sw-agent.js');
  // an explicit scope "group" with no id means the sender tab's group, which only the agent page in a tab has
  const cases = [
    [{ id: 'ext', url: 'chrome-extension://ext/agent.html?cmd=start', tab: { id: 20, groupId: 7 } }, 'page', true],
    [{ id: 'ext', url: 'chrome-extension://ext/agent.html?ran=start', tab: { id: 20, groupId: 7 } }, 'message', false],
    [{ id: 'ext', url: 'chrome-extension://ext/popup.html', tab: { id: 20, groupId: 7 } }, 'page', false],
    [{ id: 'other', url: 'chrome-extension://ext/agent.html', tab: { id: 20, groupId: 7 } }, 'page', false],
    [{ id: 'ext', url: 'chrome-extension://ext/agent.html' }, 'page', false],
  ];
  for (const [sender, via, passes] of cases) {
    const { deps, db } = fakeDeps();
    db.openTabs = [{ id: 11, windowId: 1, groupId: 7, url: 'https://mail.google.com/' }];
    const agent = installAgent(deps);
    const res = await agent.onMessage({ cmd: 'agent', via, req: { cmd: 'start', args: { scope: 'group' } } }, sender);
    if (passes) {
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual([db.started[0].scope, db.started[0].groupId], ['group', 7], JSON.stringify(sender));
    } else {
      assert.equal(res.error?.code, 'bad_request', JSON.stringify(sender));
      assert.equal(db.started.length, 0, JSON.stringify(sender));
    }
    // and with no scope nobody gets the group, the page included
    const none = fakeDeps();
    none.db.openTabs = db.openTabs;
    const plain = await installAgent(none.deps).onMessage({ cmd: 'agent', via, req: { cmd: 'start', args: {} } }, sender);
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.deepEqual([none.db.started[0].scope, none.db.started[0].tabIds, none.db.started[0].groupId], ['tabs', [], undefined], JSON.stringify(sender));
  }
  delete globalThis.chrome;
});
