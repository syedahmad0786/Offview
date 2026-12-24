// An agent never records a tab that was open before its recording: not by its number, whatever the address, for any
// agent, with or without a key, in this or another window, at the start, later or after a browser restart. A tab it
// opens afterwards is taken and listed in status and Stop. A tab another recording holds needs that recording's grant.
// Usage: node tests/e2e/open-tabs.mjs
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
const REFUSED = 'This tab was open before the recording started, so it is not recorded.';
try {
  await rig.send({ cmd: 'agent.consent', set: { enabled: true } });
  const page = p => new URL('/' + p, rig.worker.url()).href;
  let agentPage;
  const agent = async (cmd, args = {}, name = 'claude') => {
    if (!agentPage || agentPage.isClosed()) { agentPage = await rig.browser.newPage(); await agentPage.goto(page('agent.html')); }
    return agentPage.evaluate(([cmd, args, name]) => window.offview.call(cmd, args, name), [cmd, args, name]);
  };
  const ok = async (...a) => { const r = await agent(...a); assert.ok(r.ok, JSON.stringify(r)); return r.result; };
  const ids = () => rig.control.evaluate(async () => (await chrome.tabs.query({})).map(t => t.id));
  // a tab at an address, in this window or a new one, opened without telling Offview who did it
  const open = async (path, window = false) => {
    const url = rig.base + path;
    const id = await rig.control.evaluate(async ([url, window]) => window ? (await chrome.windows.create({ url, focused: false })).tabs[0].id
      : (await chrome.tabs.create({ url, active: false })).id, [url, window]);
    await waitFor(() => rig.control.evaluate(async id => (await chrome.tabs.get(id)).status === 'complete', id), 'the tab');
    return id;
  };
  const stored = id => rig.control.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB(), d = await loadSession(db, id);
    db.close();
    return { tabs: d.tabs.map(t => t.tabId).sort((a, b) => a - b), pages: [...new Set(d.chunks.map(c => c.tabId))].sort((a, b) => a - b) };
  }, id);
  const outcomes = r => r.tabs.map(t => t.outcome);
  const same = '/same-address';

  // the person's tabs: the same address the task will use, in this window and another
  const mine = [await open(same), await open(same, true)];
  await agent('status');
  const before = await ids();
  for (const name of ['aside', 'claude', 'codex']) for (const sessionKey of [undefined, 'direct-' + name]) for (const id of mine) {
    const r = await agent('start', { scope: 'tabs', tabIds: [id], ...(sessionKey && { sessionKey }) }, name);
    assert.deepEqual([r.ok, r.error?.code, r.error?.message], [false, 'not_yours', REFUSED], JSON.stringify(r));
    assert.ok(!JSON.stringify(r).includes('same-address'), 'the tab is not described');
  }
  assert.equal((await agent('status')).result.recording, false, 'nothing started');
  assert.deepEqual(await ids(), before, 'no tab was opened or closed');

  // a start without a tab, then the task's own tab at the same address
  const a = await ok('start', { sessionKey: 'task-a' });
  const refused = await ok('tabs.add', { sessionKey: 'task-a', tabIds: mine });
  assert.deepEqual(outcomes(refused), ['not_yours', 'not_yours']);
  assert.match(refused.hint, /new tab of your own/);
  const byUrl = await ok('tabs.add', { sessionKey: 'task-a', urls: ['localhost', '127.0.0.1'] });
  assert.ok(byUrl.tabs.every(t => t.outcome === 'preexisting'), JSON.stringify(byUrl));
  const own = await open(same), ownWindow = await open(same, true);
  const added = await ok('tabs.add', { sessionKey: 'task-a', tabIds: [mine[0], own, ownWindow] });
  assert.deepEqual(outcomes(added), ['not_yours', 'added', 'added'], 'the other tabs of the call go on');
  await waitFor(async () => (await stored(a.sessionId)).pages.length === 2, 'both own tabs recorded');
  const status = await ok('status', { sessionKey: 'task-a' });
  assert.deepEqual(status.last.addedByNumber.map(t => t.tabId).sort((x, y) => x - y), [own, ownWindow]);
  assert.ok(status.last.addedByNumber.every(t => t.site && !t.site.includes('/')), 'a site, never an address');

  // Offview's own open page, put into a tab that was open before, does not take it either; in a new tab it does
  const third = await open('/person-page');   // the person's, opened before the next task
  const c = await ok('start', { sessionKey: 'task-c' });
  await rig.control.evaluate(([id, url]) => chrome.tabs.update(id, { url }), [third, page('agent.html?cmd=open&agent=claude&sessionKey=task-c&url=' + encodeURIComponent(rig.base + '/opened'))]);
  await waitFor(() => rig.control.evaluate(async id => (await chrome.tabs.get(id)).title.includes('error not_yours'), third), 'the refusal in the old tab');
  const blank = await open('/blank');
  await rig.control.evaluate(([id, url]) => chrome.tabs.update(id, { url }), [blank, page('agent.html?cmd=open&agent=claude&sessionKey=task-c&url=' + encodeURIComponent(rig.base + '/opened'))]);
  await waitFor(async () => (await stored(c.sessionId)).pages.includes(blank), 'the page opened in a new tab');
  await ok('stop', { sessionKey: 'task-c', export: { video: false, sop: false } });
  assert.deepEqual((await stored(c.sessionId)).tabs, [blank]);

  // a second task: the first one's tab needs its permission, the person's stays out
  const b = await ok('start', { sessionKey: 'task-b' }, 'codex');
  assert.deepEqual(outcomes(await ok('tabs.add', { sessionKey: 'task-b', tabIds: [own, mine[0]] }, 'codex')), ['owned', 'not_yours']);
  assert.deepEqual(outcomes(await ok('tabs.add', { sessionKey: 'task-b', tabIds: [own, mine[0]], share: true }, 'codex')), ['owned', 'not_yours']);
  const handle = (await ok('status', { sessionKey: 'task-b' }, 'codex')).startedBy.handle;
  await ok('tabs.grant', { sessionKey: 'task-a', to: handle, tabIds: [own] });
  assert.deepEqual(outcomes(await ok('tabs.add', { sessionKey: 'task-b', tabIds: [own, ownWindow, mine[0]], share: true }, 'codex')), ['added', 'owned', 'not_yours']);
  const stopped = await ok('stop', { sessionKey: 'task-b', export: { video: false, sop: false } }, 'codex');
  assert.deepEqual(stopped.recordingSummary.addedByNumber.map(t => t.tabId), [own]);
  assert.deepEqual((await stored(b.sessionId)).tabs, [own]);

  // without a key the same holds
  const plain = await ok('start', {}, 'plain');
  assert.deepEqual(outcomes(await ok('tabs.add', { tabIds: [mine[1]] }, 'plain')), ['not_yours']);
  const late = await open(same);
  assert.deepEqual(outcomes(await ok('tabs.add', { tabIds: [late] }, 'plain')), ['added']);
  assert.deepEqual((await ok('stop', { export: { video: false, sop: false } }, 'plain')).recordingSummary.addedByNumber.map(t => t.tabId), [late]);
  assert.deepEqual((await stored(plain.sessionId)).tabs, [late]);

  // the person can still record an open tab, from Offview's own panel
  const panel = await rig.send({ cmd: 'start', scope: { mode: 'tabs', tabIds: [mine[0]] }, via: 'popup' });
  assert.equal(panel.recording, true);
  await waitFor(async () => (await stored(panel.sessionId)).pages.includes(mine[0]), 'the person’s own choice recorded');
  await rig.send({ cmd: 'stop', via: 'popup' });

  assert.deepEqual((await stored(a.sessionId)).tabs, [own, ownWindow], 'the person’s tabs never entered');

  // after a restart of the browser the tabs it brings back are old ones too
  await rig.restart();
  agentPage = null;
  const back = await open(same);
  const reclaimed = await ok('tabs.add', { sessionKey: 'task-a', tabIds: [back] });
  assert.deepEqual(outcomes(reclaimed), ['not_yours'], 'a tab from the first seconds after the restart');
  await sleep(15500);
  const fresh = await open(same);
  assert.deepEqual(outcomes(await ok('tabs.add', { sessionKey: 'task-a', tabIds: [back, fresh] })), ['not_yours', 'added']);
  await ok('stop', { sessionKey: 'task-a', export: { video: false, sop: false } });
  console.log('PASS open tabs stay out by number, address, window, key, second task and restart; own tabs are taken and listed.');
} finally { await rig.close(); }
