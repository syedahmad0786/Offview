import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const home = mkdtempSync(path.join(os.tmpdir(), 'offview-sibling-'));
const owner = path.join(home, 'owner'), separate = path.join(home, 'separate');
const dir = path.join(home, 'bridge'), ext = path.join(dir, 'runtime/extension');
const sessionKey = randomUUID();
const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  OFFVIEW_AGENT_DIR: dir, OFFVIEW_MEDIA_DIR: path.join(home, 'media'), OFFVIEW_SESSION_KEY: '',
  CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', OFFVIEW_AGENT: '' };
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>Boards</title><button onclick="this.textContent='Done: '+this.textContent">${req.url.slice(1)}</button>
    <input type="password">${req.url === '/South' ? '<a target="_blank" rel="opener" href="/Popup">Details</a>' : ''}`);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + site.address().port + '/';
const cli = path.join(home, 'node_modules/.bin/offview');
const call = (...args) => JSON.parse(execFileSync(cli, args, { env: { ...env, OFFVIEW_SESSION_KEY: sessionKey }, encoding: 'utf8' }));
const launch = profile => chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
async function settings(context) {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const page = await context.newPage();
  await page.goto(new URL('/settings.html', worker.url()).href);
  return page;
}
async function ready(page, state, enable) {
  if (enable) await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, allowExport: false } }));
  await waitFor(() => page.evaluate(async state =>
    (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === state, state), 'bridge ' + state);
}
const open = async (newPage, label) => {
  const page = await newPage();
  await page.goto(base + label);
  return page;
};
const read = (page, id) => page.evaluate(async id => {
  const { openDB, loadSession, getAllBySession } = await import('/db.js');
  const db = await openDB();
  const { session, steps, tabs, chunks } = await loadSession(db, id);
  const pages = await getAllBySession(db, 'replayPages', id);
  const ids = rows => [...new Set(rows.map(r => r.tabId))].sort();
  return { name: session.name, ended: !!session.endedAt, owner: session.startedBy.via,
    tabs: ids(tabs), full: ids(pages.filter(p => Number.isFinite(p.firstFull))), clicks: ids(steps.filter(s => s.kind === 'click')),
    chunks: ids(chunks.filter(c => c.events.some(e => e.type === 2))), text: JSON.stringify({ tabs, chunks, steps }) };
}, id);
let primary, sibling;
try {
  mkdirSync(owner);
  const file = execFileSync('npm', ['pack', '--offline', '--silent', '--pack-destination', home], { env, encoding: 'utf8' }).trim();
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--prefix', home, path.join(home, file)], { env });
  execFileSync(cli, ['install', '--profile-dir', owner, '--agents', 'none'], { env });
  cpSync(path.join(owner, 'NativeMessagingHosts'), path.join(separate, 'NativeMessagingHosts'), { recursive: true });
  const { recordSiblingBrowser, taskBrowser } = await import(path.join(dir, 'runtime/agent/task-browser.mjs'));
  primary = await launch(owner);
  const mainSettings = await settings(primary);
  await ready(mainSettings, 'connected', true);
  const { sessionId } = call('record', 'Owner');
  const opts = { sessionId, sessionKey, dir };
  const parent = await taskBrowser(primary, opts);
  const main = await open(parent.newPage, 'Primary');
  await assert.rejects(recordSiblingBrowser(primary), /separate task browser/);
  sibling = await launch(separate);
  const setup = await settings(sibling);
  await assert.rejects(recordSiblingBrowser(sibling), /Agent control/);
  await ready(setup, 'busy', true);
  await assert.rejects(taskBrowser(sibling, opts), /does not own/);
  const front = await open(() => sibling.newPage(), 'Unrelated');
  const active = await setup.evaluate(async () => {
    window.switches = [];
    chrome.tabs.onActivated.addListener(t => switches.push(t.tabId));
    return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id;
  });
  const browser = await recordSiblingBrowser(sibling);
  assert.ok(browser.separateLibrary);
  assert.match(browser.label, /^Task browser [a-f0-9]{8}$/);
  assert.ok(!JSON.stringify(browser).includes(opts.sessionKey));
  await front.click('button');
  const pages = await Promise.all(['South', 'North'].map(label => open(browser.newPage, label)));
  assert.deepEqual(await setup.evaluate(async () => [switches, (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id]), [[], active]);
  const pop = pages[0].waitForEvent('popup');
  await pages[0].click('a');
  const popup = await pop;
  await popup.waitForSelector('button');
  pages.push(popup);
  const health = await browser.coverage();
  assert.equal(health.recordingAlert, undefined);
  assert.equal(health.tabCounts.capturedTabs, 3);
  assert.equal((await parent.coverage()).tabCounts.capturedTabs, 1);
  const expected = health.tabs.map(t => t.tabId).sort();
  for (const page of [...pages, main]) {
    await page.click('button');
    assert.match(await page.textContent('button'), /^Done:/);
  }
  await pages[1].fill('input', 'OMIT-typing');
  const raw = await open(() => sibling.newPage(), 'Unmanaged');
  await raw.click('button');
  await raw.close();
  const receipt = await browser.save();
  assert.ok(receipt.saved && receipt.separateLibrary);
  assert.match(receipt.recordingAlert, /unverified/);
  assert.equal(receipt.capturedTabs, 3);
  assert.equal(receipt.sessionId, browser.sessionId);
  assert.equal(receipt.label, browser.label);
  assert.doesNotMatch(JSON.stringify(receipt), /sessionKey|127\.0\.0\.1|Unmanaged|Primary|Unrelated/);
  await assert.rejects(browser.reopen(primary), /No recording/);
  assert.equal(call('status').sessionId, sessionId);
  await sibling.close();
  sibling = await launch(separate);
  const check = await settings(sibling);
  await ready(check, 'busy', false);
  const restored = await browser.reopen(sibling);
  assert.ok(restored.saved && restored.separateLibrary);
  assert.equal(restored.sessionId, receipt.sessionId);
  assert.equal(restored.endedAt, receipt.endedAt);
  assert.equal(restored.capturedTabs, receipt.capturedTabs);
  assert.match(restored.recordingAlert, /unverified/);
  const local = await read(check, restored.sessionId);
  assert.equal(local.owner, 'page');
  assert.equal(local.name, receipt.label);
  assert.ok(local.ended);
  for (const field of ['tabs', 'full', 'chunks', 'clicks']) assert.deepEqual(local[field], expected);
  assert.doesNotMatch(local.text, /OMIT-|Primary|Unrelated|Unmanaged/);
  const viewer = await sibling.newPage();
  await viewer.goto(new URL('/viewer.html?session=' + restored.sessionId, check.url()).href);
  await viewer.waitForFunction(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const labels = [];
  for (const id of expected) {
    await viewer.evaluate(id => window.__abx.stage.setPinned(id), id);
    await viewer.waitForFunction(id => window.__abx.stage.mainId === id && !!window.__abx.stage.tiles.get(id)?.r, id);
    await viewer.evaluate(() => {
      const s = window.__abx;
      s.T = s.model.end;
      s.stage.seek(s.T, { exact: true });
    });
    const label = await waitFor(() => viewer.evaluate(id => {
      const text = window.__abx.stage.tiles.get(id)?.r?.iframe.contentDocument?.querySelector('button')?.textContent;
      return text?.startsWith('Done: ') && text.slice(6);
    }, id), 'reopened sibling result');
    labels.push(label);
    if (process.argv[2]) await viewer.screenshot({ path: path.join(process.argv[2], label + '.png') });
  }
  assert.deepEqual(labels.sort(), ['North', 'Popup', 'South']);
  const ended = await recordSiblingBrowser(sibling);
  const earlier = await open(ended.newPage, 'Earlier');
  await earlier.click('button');
  assert.equal((await ended.coverage()).tabCounts.capturedTabs, 1);
  await check.evaluate(sessionId => chrome.runtime.sendMessage({ cmd: 'agents.stop', sessionId }), ended.sessionId);
  const finalized = await ended.save();
  assert.ok(finalized.saved);
  assert.match(finalized.recordingAlert, /stopped/i);
  assert.equal((await ended.reopen(sibling)).capturedTabs, 1);
  assert.equal(sibling.pages().filter(p => p.url().includes('/agent.html#')).length, 0);
  const empty = await recordSiblingBrowser(sibling);
  assert.equal((await empty.save()).saved, false);
  assert.equal(call('status').sessionId, sessionId);
  const original = call('save', sessionId);
  parent.dispose();
  assert.equal(original.saved, true);
  assert.equal(original.recordingSummary.capturedTabs, 1);
  const root = await read(mainSettings, sessionId);
  assert.equal(root.owner, 'native');
  assert.equal(root.clicks.length, 1);
  assert.doesNotMatch(root.text, /North|South|Popup|Unmanaged|Unrelated/);
  console.log('PASS installed sibling: busy bridge, 3/3 saved and replayed click outcomes after restart, primary 1/1. Unmanaged warning, inactive opens, empty save and wrong profile verified.');

  const next = call('record', 'Bound work');
  const binding = { ...opts, sessionId: next.sessionId };
  const task = await taskBrowser(primary, binding);
  const peer = await recordSiblingBrowser(sibling);
  for (const [adapter, page] of [[task, mainSettings], [peer, check]]) {
    const [work, other] = await page.evaluate(async () => {
      const win = await chrome.windows.getCurrent();
      const other = await chrome.windows.create({ url: 'about:blank', focused: true });
      return [win.id, other.id];
    });
    await waitFor(() => page.evaluate(async id => (await chrome.windows.getLastFocused()).id === id, other), 'unrelated foreground');
    await assert.rejects(adapter === task ? taskBrowser(primary, binding) : recordSiblingBrowser(sibling), /one task window/);
    const [a, b] = await Promise.all(['Bound-A', 'Bound-B'].map(label => open(adapter.newPage, label)));
    const state = await page.evaluate(async urls => {
      const tabs = await chrome.tabs.query({});
      return { bound: tabs.filter(t => urls.includes(t.url)).map(t => [t.windowId, t.active]), front: (await chrome.windows.getLastFocused()).id };
    }, [a.url(), b.url()]);
    assert.deepEqual(state, { bound: [[work, false], [work, false]], front: other });
    if (adapter === task) {
      const again = await taskBrowser(primary, binding);
      const late = await open(again.newPage, 'Bound-late');
      const target = await page.evaluate(async url => (await chrome.tabs.query({ url }))[0].windowId, late.url());
      assert.equal(target, work);
      again.dispose();
      await waitFor(async () => (await task.coverage()).tabCounts?.capturedTabs === 3, 'three pages captured before close');
      await a.close();
      const recovered = await taskBrowser(primary, binding);
      const resumed = await open(recovered.newPage, 'Bound-resumed');
      assert.equal(await page.evaluate(async url => (await chrome.tabs.query({ url }))[0].windowId, resumed.url()), work);
      recovered.dispose();
    }
    await adapter.coverage();
    await page.evaluate(id => chrome.windows.remove(id), other);
  }
  assert.equal((await peer.save()).capturedTabs, 2);
  assert.equal(call('save', next.sessionId).recordingSummary.capturedTabs, 4);
  task.dispose();
  console.log('PASS both task adapters retain the original browser window across unrelated foreground changes');

  const closing = call('record', 'Closing window');
  const bound = await taskBrowser(primary, { ...opts, sessionId: closing.sessionId });
  const last = await open(bound.newPage, 'Bound-last');
  await waitFor(async () => (await bound.coverage()).tabCounts?.capturedTabs === 1, 'last page saved');
  await last.close();
  await assert.rejects(taskBrowser(primary, { ...opts, sessionId: closing.sessionId }), /one task window/);
  const worker = primary.serviceWorkers()[0];
  const survivor = await worker.evaluate(async () => {
    const [owner] = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const next = await chrome.windows.create({ url: 'about:blank' });
    await chrome.windows.remove(owner.id);
    // Chrome answers before the window is gone
    while ((await chrome.windows.getAll()).some(w => w.id === owner.id)) await new Promise(r => setTimeout(r, 50));
    return next.id;
  });
  await assert.rejects(bound.newPage(), /one task window/);
  assert.equal(await worker.evaluate(async windowId => (await chrome.tabs.query({ windowId })).length, survivor), 1);
  bound.dispose();
  assert.equal(call('stop').recordingSummary.capturedTabs, 1);
  console.log('PASS a closed window never redirects task pages into a surviving window');
} finally {
  await sibling?.close();
  await primary?.close();
  site.close();
  rmSync(home, { recursive: true, force: true });
}
