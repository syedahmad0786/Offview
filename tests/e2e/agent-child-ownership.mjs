import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRig, waitFor } from './crash-safe-lib.mjs';

async function setup(rig) {
  await rig.control.evaluate(() => chrome.storage.local.set({ abxSettings: { exclusions: ['localhost/blocked'] } }));
  await rig.send({ cmd: 'agent.consent', set: { enabled: true } });
  const api = await rig.browser.newPage();
  await api.goto(new URL('/agent.html', rig.worker.url()).href);
  const call = async (key, cmd, args = {}) => {
    const reply = await api.evaluate(([cmd, args]) => window.offview.call(cmd, args, args.sessionKey ? 'aside' : 'other'),
      [cmd, key ? { sessionKey: key, ...args } : args]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const idOf = url => api.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, url);
  const ready = (key, id) => waitFor(async () => (await call(key, 'health')).tabs.some(t => t.tabId === id && t.pageReady), 'full snapshot');
  const stop = key => call(key, 'stop', { export: { video: false, sop: false } });
  return { api, call, idOf, ready, stop };
}

async function scenario(rig, { ownerFirst, claimOnly, keyless }) {
  const { api, call, idOf, ready, stop } = await setup(rig);
  const a = randomUUID(), b = keyless ? null : randomUUID();
  const parent = await rig.browser.newPage(), unrelated = await rig.browser.newPage();
  await parent.goto(rig.base + '/parent');
  await unrelated.goto(rig.base + '/personal');
  await unrelated.evaluate(() => { document.title = 'PERSONAL-DISCOVERY-SENTINEL'; });
  const parentId = await idOf(parent.url()), unrelatedId = await idOf(unrelated.url());
  const startOwner = () => call(a, 'start', { tabIds: [parentId] });
  const startOther = () => call(b, 'start', claimOnly ? {} : { scope: 'all' });
  let owner, broad;
  if (ownerFirst) { owner = await startOwner(); broad = await startOther(); }
  else { broad = await startOther(); owner = await startOwner(); }
  await ready(a, parentId);
  assert.equal((await call(b, 'tabs.add', { tabIds: [parentId] })).tabs[0].outcome, 'owned');
  const listed = (await call(null, 'tabs.list')).tabs.find(t => t.tabId === unrelatedId);
  const popup = parent.waitForEvent('popup');
  await parent.evaluate(url => { window.open(url, '_blank', 'popup,width=640,height=400'); }, rig.base + '/child');
  const child = await popup;
  await child.waitForSelector('#go');
  const childId = await idOf(child.url());
  const chunks = (session, tabId) => session.rows.chunks2.filter(c => c.tabId === tabId);
  const full = (session, tabId) => chunks(session, tabId).filter(c => c.full).length;
  await waitFor(async () => (await Promise.all([owner, broad].map(s => rig.data(s.sessionId))))
    .some(s => full(s, childId)), 'child captured');
  await child.evaluate(() => { document.querySelector('#note').textContent = 'CHILD-ONLY-SENTINEL'; });
  await child.click('#go');
  const excluded = parent.waitForEvent('popup');
  await parent.evaluate(url => { window.open(url); }, rig.base + '/blocked');
  const blocked = await excluded;
  await blocked.waitForSelector('#go');
  const excludedId = await idOf(blocked.url());
  await blocked.evaluate(() => { document.querySelector('#note').textContent = 'EXCLUDED-SENTINEL'; });
  const ordinaryId = await api.evaluate(async ([id, url]) => {
    const { windowId } = await chrome.tabs.get(id);
    return (await chrome.tabs.create({ windowId, openerTabId: id, url, active: false })).id;
  }, [parentId, rig.base + '/ordinary']);
  if (claimOnly) {
    await waitFor(() => api.evaluate(async id => (await chrome.tabs.get(id)).status === 'complete', ordinaryId), 'ordinary tab load');
    assert.equal((await call(b, 'tabs.add', { tabIds: [ordinaryId] })).tabs[0].outcome, 'added');
  }
  await waitFor(async () => full(await rig.data(broad.sessionId), ordinaryId), 'ordinary tab snapshot');
  const scope = (await call(a, 'status')).scope;
  const discovery = await call(null, 'tabs.list');
  const beforeStop = await rig.data(broad.sessionId);
  await stop(a);
  await child.goto(rig.base + '/released');
  await child.evaluate(() => { document.title = 'RELEASED-CHILD-SENTINEL'; });
  await stop(b);
  await rig.restart();
  const saved = await rig.data(owner.sessionId), other = await rig.data(broad.sessionId);
  console.log({ ownerChild: chunks(saved, childId).length, ownerFull: full(saved, childId),
    otherChild: chunks(other, childId).length, otherFull: full(other, childId), disclosedTitle: !!listed.title });
  assert.ok(scope.descendants.includes(childId));
  assert.equal(chunks(beforeStop, childId).length, 0);
  assert.ok(full(saved, parentId) && full(saved, childId) && full(other, ordinaryId));
  assert.match(saved.text, /CHILD-ONLY-SENTINEL/);
  assert.equal(saved.rows.steps.filter(s => s.kind === 'click' && s.tabId === childId).length, 1);
  assert.doesNotMatch(saved.text + other.text, /EXCLUDED-SENTINEL/);
  assert.ok(!chunks(saved, excludedId).length && !chunks(other, excludedId).length);
  assert.doesNotMatch(other.text, /CHILD-ONLY-SENTINEL|RELEASED-CHILD-SENTINEL/);
  for (const [session, forbidden] of [[saved, [unrelatedId, ordinaryId]], [other, [parentId, childId, unrelatedId]]]) {
    assert.equal(session.error, null);
    for (const key of ['tabs', 'steps', 'chunks2', 'replayPages']) {
      assert.ok(!session.rows[key].some(r => forbidden.includes(r.tabId)), key);
    }
  }
  assert.equal(listed.title, '');
  assert.ok(discovery.tabs.every(t => !t.title));
}

test('an out-of-window popup the parent task never admitted can be claimed by id after Stop', async () => {
  const rig = await createRig();
  try {
    const { api, call, idOf, ready, stop } = await setup(rig);
    const a = randomUUID(), b = randomUUID();
    const parent = await rig.browser.newPage();
    await parent.goto(rig.base + '/parent');
    const parentId = await idOf(parent.url());
    const owner = await call(a, 'start', { scope: 'window' });
    const other = await call(b, 'start');
    await call(a, 'tabs.add', { tabIds: [parentId] });
    await ready(a, parentId);
    const popup = parent.waitForEvent('popup');
    await parent.evaluate(url => { window.open(url, '_blank', 'popup,width=640,height=400'); }, rig.base + '/outside');
    const child = await popup;
    await child.waitForSelector('#go');
    const id = await idOf(child.url());
    assert.notEqual(await api.evaluate(async id => (await chrome.tabs.get(id)).windowId, id), owner.scope.windowId);
    await stop(a);
    assert.equal((await call(b, 'tabs.add', { tabIds: [id] })).tabs[0].outcome, 'added');
    await ready(b, id);
    await stop(b);
    await rig.restart();
    assert.ok(!(await rig.data(owner.sessionId)).rows.chunks2.some(c => c.tabId === id));
    assert.ok((await rig.data(other.sessionId)).rows.chunks2.some(c => c.tabId === id && c.full));
  } finally { await rig.close(); }
});

for (const [name, options] of [
  ['broad rule first', {}], ['owner first', { ownerFirst: true }],
  ['claim-only control', { claimOnly: true }], ['keyless broad rule', { keyless: true }],
]) {
  test(`verified popup stays with its owner after restart: ${name}`, async () => {
    const rig = await createRig();
    try { await scenario(rig, options); } finally { await rig.close(); }
  });
}
