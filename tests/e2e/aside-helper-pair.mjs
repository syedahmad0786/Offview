import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, waitFor } from './crash-safe-lib.mjs';
import { stepsByHand } from './aside-addresses.mjs';
import { holdTabs } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const home = await mkdtemp(path.join(os.tmpdir(), 'offview-pair-'));
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  OFFVIEW_AGENT_DIR: path.join(home, 'bridge') });
const rig = await createRig();
try {
  execFileSync(process.execPath, ['agent/offview.mjs', 'install', '--profile-dir', rig.profile, '--agents', 'aside']);
  await access(path.join(home, '.aside/u/0/skills/user/offview-record-this/SKILL.md'));
  for (const instruction of ['pair: true', 'cmd=helper-request', 'helper-approve', 'cmd=helper-page', 'helper-open', 'helper-done', 'do not open raw tabs']) {
    assert.ok(stepsByHand.includes(instruction), instruction);
  }
  await rig.restart();
  await rig.send({ cmd: 'agent.consent', set: { enabled: true } });
  const ctx = rig.browser, settings = rig.control, agent = new URL('/agent.html', rig.worker.url()).href;
  await ctx.addInitScript(() => Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined }));
  const requests = [];
  ctx.on('request', r => { if (r.isNavigationRequest() && r.url().startsWith(rig.base)) requests.push(new URL(r.url()).pathname); });
  const fresh = async (url = agent) => {
    const page = ctx.waitForEvent('page');
    await settings.evaluate(url => chrome.tabs.create({ active: false, url }), url);
    const p = await page;
    await p.waitForURL(url);
    return p;
  };
  const call = (page, cmd, args) => page.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
  const parent = await fresh(), stranger = await fresh();
  const sessionKey = randomUUID();
  const own = async (cmd, args = {}) => {
    const res = await call(parent, cmd, { sessionKey, ...args });
    assert.ok(res.ok, res.error?.message);
    return res.result;
  };
  const command = async (cmd, offer) => {
    const p = await fresh('about:blank');
    await p.goto(`${agent}?cmd=${cmd}&agent=aside&offer=${offer}`);
    await p.waitForFunction(() => window.offviewResult);
    assert.ok(await p.evaluate(() => typeof BroadcastChannel === 'undefined'));
    assert.doesNotMatch(await p.locator('#result').textContent(), /ovj-|join=|sessionKey|finishUrl|openPrefix/);
    return { p, ...await p.evaluate(() => window.offviewResult) };
  };
  const issue = async () => {
    const grant = await own('delegate', { pair: true });
    assert.deepEqual(Object.keys(grant).sort(), ['expiresAt', 'issued', 'offer']);
    return grant.offer;
  };
  const root = await own('start');
  const active = await settings.evaluate(async () => {
    window.switches = [];
    chrome.tabs.onActivated.addListener(t => switches.push(t.tabId));
    return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id;
  });
  const [a, b] = await Promise.all([issue(), issue()]);
  const first = await command('helper-request', a), second = await command('helper-request', b);
  assert.ok(first.ok && second.ok);
  assert.equal((await command('helper-page', b)).ok, false);
  assert.equal((await call(parent, 'helper-approve', { sessionKey, offer: b, request: first.result.request })).ok, false);
  assert.equal((await call(stranger, 'helper-approve', { sessionKey: 'wrong', offer: a, request: first.result.request })).ok, false);
  for (const [offer, helper] of [[a, first], [b, second]]) {
    assert.equal((await own('helper-approve', { offer, request: helper.result.request })).approved, true);
  }
  const work = [];
  for (const [offer, helper, label] of [[a, first, 'North'], [b, second, 'South'], [a, first, 'West'], [b, second, 'East']]) {
    const waiting = await command('helper-page', offer);
    assert.ok(waiting.ok);
    assert.equal(waiting.result.claimed, false);
    const args = { offer, pageCode: waiting.result.pageCode, url: rig.base + '/' + label };
    const n = requests.length;
    for (const wrong of [parent, stranger, helper === first ? second.p : first.p]) {
      assert.equal((await call(wrong, 'helper-open', args)).ok, false);
    }
    assert.equal((await call(helper.p, 'helper-open', { ...args, url: 'file:///blocked' })).ok, false);
    assert.equal(requests.length, n);
    const claimed = await call(helper.p, 'helper-open', args);
    assert.ok(claimed.result?.claimed, claimed.error?.message);
    assert.ok((await own('status')).scope.tabIds.includes(claimed.result.tabId));
    await waiting.p.waitForURL(args.url);
    assert.equal((await call(helper.p, 'helper-open', args)).ok, false);
    const tabId = claimed.result.tabId;
    const check = await own('health', { check: 'pages', tabIds: [tabId] });
    assert.equal(check.recordingAlert, undefined);
    await waiting.p.click('#go');
    await waiting.p.fill('#field', 'OMIT-typed-value');
    work.push(tabId);
  }
  assert.deepEqual(requests, ['/North', '/South', '/West', '/East']);
  assert.equal((await call(parent, 'helper-done', { offer: b })).ok, false);
  assert.equal((await call(first.p, 'helper-done', { offer: b })).ok, false);
  assert.equal((await own('delegations', { completion: true })).unfinished, 2);
  for (const [offer, helper] of [[a, first], [b, second]]) {
    assert.equal((await call(helper.p, 'helper-done', { offer })).result.finished, true);
    assert.equal((await command('helper-page', offer)).ok, false);
  }
  assert.equal((await own('helper-status')).allFinished, true);
  assert.deepEqual(await settings.evaluate(async () => [switches, (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id]), [[], active]);
  const stop = () => own('stop', { export: { video: false, sop: false } });
  const receipt = await stop();
  assert.equal(receipt.recordingSummary.helperCompletion.partial, false);
  assert.equal(receipt.recordingSummary.capturedTabs, 4);
  const checkData = async id => settings.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const { tabs, steps, chunks } = await loadSession(await openDB(), id);
    const ids = rows => rows.map(r => r.tabId).sort();
    const typed = [...new Set(chunks.filter(c => JSON.stringify(c.events).includes('OMIT-typed-value')).map(c => c.tabId))].sort();
    return { tabs: ids(tabs), clicks: ids(steps.filter(s => s.kind === 'click')), typed, text: JSON.stringify({ tabs, steps, chunks }) };
  }, id);
  const data = await checkData(root.sessionId);
  assert.deepEqual(data.tabs, work.sort());
  assert.deepEqual(data.clicks, work);
  assert.deepEqual(data.typed, work);
  assert.doesNotMatch(data.text, /OMIT-(?!typed-value)|ovj-|join=|helper-request|helper-page/);
  for (const privateValue of [a, b, sessionKey]) assert.ok(!data.text.includes(privateValue));
  const studio = await ctx.newPage();
  await studio.goto(new URL('/viewer.html?session=' + root.sessionId, agent).href);
  await studio.waitForFunction(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  for (const id of work) {
    await studio.evaluate(id => window.__abx.stage.setPinned(id), id);
    await studio.waitForFunction(id => window.__abx.stage.mainId === id && !!window.__abx.stage.tiles.get(id)?.r, id);
    await studio.evaluate(() => {
      const s = window.__abx;
      s.T = s.model.end;
      s.stage.seek(s.T, { exact: true });
    });
    await studio.waitForFunction(id => {
      const doc = window.__abx.stage.tiles.get(id)?.r?.iframe.contentDocument;
      return doc?.querySelector('#field')?.value && doc.querySelector('#note')?.textContent === 'Fixture loaded';
    }, id);
    assert.ok(await studio.evaluate(id => {
      const input = window.__abx.stage.tiles.get(id).r.iframe.contentDocument.querySelector('#field');
      return input.value === 'OMIT-typed-value';
    }, id));
  }
  if (process.argv[2]) await studio.screenshot({ path: path.join(process.argv[2], 'paired-studio.png') });
  console.log('PASS no BroadcastChannel: two approved controllers, four preclaimed pages, four saved clicks, original typing and two independent releases.');

  await own('start');
  const missed = await issue();
  const stale = await command('helper-request', missed);
  await stale.p.reload();
  assert.equal((await call(parent, 'helper-approve', { sessionKey, offer: missed, request: stale.result.request })).ok, false);
  assert.equal((await command('helper-page', missed)).ok, false);
  assert.equal(requests.length, 4);
  const direct = await fresh(rig.base + '/Manual');
  await direct.click('#go');
  const id = await settings.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, direct.url());
  assert.equal((await own('tabs.add', { tabIds: [id] })).tabs[0].outcome, 'not_yours', 'a number is no claim');
  await holdTabs(rig.worker, sessionKey, id);
  await waitFor(async () => (await own('health', { check: 'pages', tabIds: [id] })).tabs[0]?.pageReady, 'manual page');
  await direct.click('#go');
  const partial = await stop();
  assert.equal(partial.recordingSummary.helperCompletion.partial, true);
  assert.equal(partial.recordingSummary.helperCompletion.finished, 0);
  assert.match(partial.recordingAlert, /Partial recording/);
  assert.deepEqual((await checkData(partial.sessionId)).clicks, [id]);
  assert.equal((await command('helper-request', missed)).ok, false);
  await own('start');
  const abandoned = await issue();
  const controller = await command('helper-request', abandoned);
  await own('helper-approve', { offer: abandoned, request: controller.result.request });
  const reserved = await command('helper-page', abandoned);
  await reserved.p.reload();
  assert.equal((await call(controller.p, 'helper-open', { offer: abandoned, pageCode: reserved.result.pageCode, url: rig.base + '/Stale' })).ok, false);
  assert.equal(requests.includes('/Stale'), false);
  await controller.p.reload();
  assert.equal((await call(controller.p, 'helper-done', { offer: abandoned })).ok, false);
  assert.equal((await stop()).recordingSummary.helperCompletion.partial, true);
  console.log('PASS missing approval and stale documents refused; a late manual add still misses the first action and remains partial.');
} finally {
  await rig.close();
  await rm(home, { recursive: true, force: true });
}
