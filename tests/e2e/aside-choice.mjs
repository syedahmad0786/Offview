import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRig, waitFor } from './crash-safe-lib.mjs';
import { toolbar } from './toolbar-lib.mjs';
import { byHand } from './aside-addresses.mjs';

const rig = await createRig();
try {
  const { browser, control, base } = rig;
  const agent = new URL('/agent.html', rig.worker.url()).href;
  const fresh = async (url = agent) => {
    const wait = rig.browser.waitForEvent('page');
    await rig.control.evaluate(url => chrome.tabs.create({ active: false, url }), url);
    const p = await wait;
    if (url === agent) await p.waitForURL(url);   // a blank tab has nothing to wait for
    return p;
  };
  const call = (page, cmd, args) => page.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
  const choice = async (workspace, key = randomUUID(), task = randomUUID()) => {
    const p = await fresh('about:blank');
    const url = byHand('choose-task')
      .replace('KEY', key).replace('TASK', task).replace('&screen=window&workspace=true', workspace ? '&screen=window&workspace=true' : '&screen=off');
    await p.goto(url);
    await p.waitForFunction(() => window.offviewResult);
    const response = await p.evaluate(() => window.offviewResult);
    const own = async (cmd, args = {}) => {
      const r = await call(p, cmd, { sessionKey: key, ...args });
      assert.ok(r.ok, r.error?.message);
      return r.result;
    };
    return { p, key, task, own, response, number: response.result?.number };
  };
  const outcome = async ({ p }) => {
    await p.waitForFunction(() => !window.offviewResult?.result?.waiting, null, { timeout: 5000 });
    return p.evaluate(() => window.offviewResult);
  };
  await rig.send({ cmd: 'agent.consent', set: { enabled: true } });
  const other = await browser.newPage();
  await other.goto(base + '/unrelated');
  const active = () => control.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
  const original = await active();
  const a = await choice(true), b = await choice(false), c = await choice(false);
  assert.deepEqual([a.number, b.number, c.number], [1, 2, 3], a.response.error?.message);
  const moved = await choice(false);
  const awayWindow = await control.evaluate(async () => (await chrome.windows.create({ focused: false })).id);
  const move = (x, windowId) => x.p.evaluate(async windowId => {
    await chrome.tabs.move((await chrome.tabs.getCurrent()).id, { windowId, index: -1 });
  }, windowId);
  await move(moved, awayWindow);
  assert.equal((await choice(true, a.key)).response.ok, false);
  assert.equal((await choice(true, randomUUID(), a.task)).response.ok, false);
  assert.equal((await a.own('status')).recording, false);
  assert.equal((await b.own('status')).recording, false);
  assert.equal((await call(a.p, 'start', { sessionKey: a.key })).ok, false);
  assert.equal((await rig.send({ cmd: 'agent', choice: { action: 'record', token: 1 } })).ok, false);
  assert.equal((await rig.send({ cmd: 'agents.live' })).recordings.length, 0);
  const panel = await toolbar(rig);
  const text = await panel.read('document.querySelector("#task-choices").innerText');
  assert.ok(!text.includes('Record task 4'));
  assert.equal(await panel.read('document.getElementById("toggle").getClientRects().length'), 0);
  for (const x of [a, b, c]) {
    assert.ok(text.includes(`Record task ${x.number}`), text);
    for (const privateValue of [x.key, x.task]) assert.ok(!text.includes(privateValue));
  }
  await panel.shot('choose');
  await panel.read('document.querySelector("#choice-list button").click()');
  assert.equal((await a.own('status')).recording, false);
  await panel.click('Cancel task 3');
  assert.equal((await outcome(c)).error.code, 'cancelled');
  await panel.click('Record task 2');
  const B = (await outcome(b)).result;
  assert.ok(B?.recording && !B.workspaceCoverage);
  assert.equal((await a.own('status')).recording, false);
  await panel.click('Record task 1');
  const A = (await outcome(a)).result;
  assert.equal(A.workspaceCoverage, 'partial');
  assert.ok(A.recording && A.sessionId !== B.sessionId);
  assert.deepEqual(A.scope.tabIds, []);
  assert.deepEqual(B.scope.tabIds, []);
  assert.deepEqual([A.screen, A.windowCapture.coverage, A.windowCapture.reason, A.windowCapture.frames], ['window', 'missing', 'off', 0]);
  assert.deepEqual([B.screen, B.windowCapture], ['off', undefined]);
  assert.match(A.recordingAlert, /Partial workspace coverage.*Window video is off in Settings/);
  assert.equal(await panel.read('document.querySelector("#choice-note").textContent.includes("not your screen")'), true);
  assert.equal((await choice(true, a.key, a.task)).response.result.sessionId, A.sessionId);
  assert.equal((await choice(false, a.key, a.task)).response.ok, false);
  assert.equal((await call(b.p, 'stop', { sessionKey: b.key, id: A.sessionId })).ok, false);
  await waitFor(() => panel.read('document.querySelector("#choice-list").innerText.includes("Recording task 1")'), 'receipt');
  await panel.shot('accepted');
  await panel.read('document.querySelector("#panel-controls").click()');
  await waitFor(() => panel.read(`['Aside task 1', 'Aside task 2'].every(t => document.querySelector('#agents').innerText.includes(t))`), 'separate Stop labels');
  await moved.p.close();
  console.log('PASS trusted toolbar: 3 waiting, cancel 3, start 2 then 1, no initial tabs, key-bound reuse and stop');
  const work = async (x, name) => {
    const parent = await fresh();
    const url = base + '/' + name;
    const opened = await call(parent, 'open', { sessionKey: x.key, url });
    assert.ok(opened.ok, opened.error?.message);
    await parent.waitForURL(url);
    const { offer } = await x.own('delegate', { pair: true });
    const helper = await fresh(), page = await fresh();
    const { request } = (await call(helper, 'helper-request', { offer })).result;
    assert.ok((await x.own('helper-approve', { offer, request })).approved);
    const { pageCode } = (await call(page, 'helper-page', { offer })).result;
    const r = await call(helper, 'helper-open', { offer, pageCode, url: url + '-child' });
    assert.ok(r.result?.claimed, r.error?.message);
    await page.waitForURL(url + '-child');
    const tabIds = [opened.result.tabId, r.result.tabId];
    await waitFor(async () => {
      const h = await x.own('health', { check: 'pages', tabIds });
      return h.tabs.length === 2 && h.tabs.every(t => t.pageReady && t.state === 'ok');
    }, name + ' page coverage');
    for (const [p, role] of [[parent, 'Parent'], [page, 'Helper']]) {
      await p.evaluate(text => { document.querySelector('#note').textContent = text; }, name + role);
      await p.click('#go');
    }
    assert.ok((await call(helper, 'helper-done', { offer })).result.finished);
    return { parent, tabIds };
  };
  const left = await work(a, 'Apricot'), right = await work(b, 'Basil');
  await other.evaluate(() => { document.querySelector('#note').textContent = 'UnrelatedWork'; });
  assert.equal(await active(), original);
  const stop = async (x, id) => {
    const receipt = await x.own('stop', { id, export: { video: false, sop: false } });
    assert.equal(receipt.saved, true);
    assert.equal(receipt.recordingSummary.helperCompletion.partial, false);
    assert.equal(receipt.recordingSummary.capturedTabs, 2);
  };
  await stop(a, A.sessionId);
  assert.equal((await b.own('status')).sessionId, B.sessionId);
  await right.parent.evaluate(() => { document.querySelector('#note').textContent = 'BasilContinues'; });
  await stop(b, B.sessionId);
  assert.equal(await active(), original);
  await rig.send({ cmd: 'agent.consent', set: { enabled: false } });
  assert.equal((await choice(true)).response.error.code, 'disabled');
  await rig.send({ cmd: 'agent.consent', set: { enabled: true } });
  const auto = await fresh(), key = randomUUID();
  const automatic = await call(auto, 'open', { start: true, sessionKey: key, asideTask: randomUUID(), screen: 'off', url: base + '/Automatic' });
  assert.ok(automatic.result?.started && automatic.result.opened);
  await auto.waitForURL(base + '/Automatic');
  assert.ok((await call(a.p, 'stop', { sessionKey: key, id: automatic.result.sessionId, export: { video: false, sop: false } })).ok);
  console.log('PASS moved request excluded, active Stop labels, disabled control and unambiguous automatic open');
  await rig.restart();
  for (const [id, work, expected, absent] of [[A.sessionId, left, 'Apricot', /Basil/], [B.sessionId, right, 'Basil', /Apricot/]]) {
    const saved = await rig.data(id);
    assert.ok(saved.session.endedAt && !saved.error);
    assert.equal(saved.session.name, `Aside task ${id === A.sessionId ? 1 : 2}`);
    assert.deepEqual(saved.rows.tabs.map(t => t.tabId).sort(), work.tabIds.sort());
    assert.deepEqual(saved.rows.steps.filter(s => s.kind === 'click').map(s => s.tabId).sort(), work.tabIds.sort());
    for (const role of ['Parent', 'Helper']) assert.ok(saved.text.includes(expected + role), expected + role);
    assert.doesNotMatch(saved.text, absent);
    assert.doesNotMatch(saved.text, /UnrelatedWork|choose-task/);
    for (const secret of [a.key, b.key, a.task, b.task]) assert.ok(!saved.text.includes(secret));
    if (id === B.sessionId) assert.match(saved.text, /BasilContinues/);
    console.log(`PASS reopened ${expected}: ${saved.rows.tabs.length} tabs, ${saved.events} events, no foreign markers`);
  }
  const upgrade = await choice(false), closing = await choice(false), revoked = await choice(false);
  await rig.control.evaluate(() => chrome.storage.local.set({ abxUpgradeNotice: { from: '1.0.0', to: '1.1.0', at: Date.now() } }));
  const pending = await toolbar(rig);
  await pending.shot('upgrade-choices');
  assert.ok(await pending.read('document.querySelector("#upgrade-notice")?.getClientRects().length'));
  assert.equal(await pending.read('document.querySelectorAll("#choice-list button:disabled").length'), 3);
  await pending.click(`Record task ${upgrade.number}`);
  assert.equal(await upgrade.p.evaluate(() => window.offviewResult.result?.waiting), true);
  await pending.click('Got it');
  await waitFor(() => pending.read('!document.querySelector("#choice-list button:disabled")'), 'choices enabled');
  await pending.click(`Record task ${upgrade.number}`);
  assert.equal((await outcome(upgrade)).result.recording, true);
  await upgrade.own('stop');
  console.log('PASS upgrade notice keeps numbered tasks waiting until owner acknowledgment');
  for (const queued of [closing, revoked]) {
    await rig.worker.evaluate(() => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (...args) => {
        if (new Error().stack.includes('startSessionNow')) {
          chrome.tabs.query = query;
          await new Promise(resolve => { globalThis.resumeStart = resolve; });
        }
        return query(...args);
      };
    });
    await pending.click(`Record task ${queued.number}`);
    await waitFor(() => rig.worker.evaluate(() => !!globalThis.resumeStart), 'serialized start');
    if (queued === closing) await queued.p.close();
    else await rig.send({ cmd: 'agent.consent', set: { enabled: false } });
    await rig.worker.evaluate(() => { globalThis.resumeStart(); delete globalThis.resumeStart; });
    await waitFor(() => pending.read(`document.querySelector('#choice-list').innerText.includes('Task ${queued.number} unavailable')`), 'rejected start');
    assert.equal((await rig.send({ cmd: 'agents.live' })).recordings.length, 0);
  }
  console.log('PASS closing the controller or revoking consent during serialized Start leaves no live recording');
} finally {
  await rig.close();
}
