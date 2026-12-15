import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { key, thread, startId } from '../coding-fixture.mjs';
import { helperLogs, requestText } from '../helper-fixture.mjs';
import { waitFor, sleep } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const home = mkdtempSync(path.join(os.tmpdir(), 'offview-task-'));
const profile = path.join(home, 'profile'), dir = path.join(home, 'bridge'), runtime = path.join(dir, 'runtime');
const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  OFFVIEW_AGENT_DIR: dir, OFFVIEW_MEDIA_DIR: path.join(home, 'media'), OFFVIEW_AGENT: '', OFFVIEW_SESSION_KEY: '',
  CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'), CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '' };
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>Travel</title><body style="height:3000px">
    <button onclick="this.textContent='Checked: '+this.textContent">${req.url.slice(1)}</button>
    <a target="_blank" rel="opener" href="/Popup">Details</a><input type="password"><p style="margin-top:900px">Fare summary</p>`);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + site.address().port + '/';
const cli = path.join(home, 'node_modules/.bin/offview');
const run = (args, vars = {}, code = 0) => {
  const result = spawnSync(cli, args, { env: { ...env, ...vars }, encoding: 'utf8', timeout: 40000 });
  assert.equal(result.status, code, result.stderr);
  return JSON.parse(result.stdout);
};
const call = (...args) => run([...args, '--session-key', key], { CLAUDE_CODE_SESSION_ID: thread });
const mcp = (cmd, args) => {
  const input = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client' } } },
    { id: 2, method: 'tools/call', params: { name: 'offview_' + cmd, arguments: { sessionKey: key, ...args },
      _meta: { threadId: thread, callId: cmd === 'start' ? startId : 'stop' } } }]
    .map(x => JSON.stringify({ jsonrpc: '2.0', ...x })).join('\n') + '\n';
  const stdout = execFileSync(process.execPath, [path.join(runtime, 'agent/mcp.mjs')], { env, input, encoding: 'utf8', timeout: 40000 });
  const tool = stdout.trim().split('\n').map(s => JSON.parse(s)).find(r => r.id === 2)?.result;
  assert.ok(tool && !tool.isError);
  return JSON.parse(tool.content[0].text);
};
const ext = path.join(runtime, 'extension');
const launch = profile => chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const settings = async ctx => {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const tab = await ctx.newPage();
  await tab.goto(new URL('/settings.html', sw.url()).href);
  return tab;
};
const connected = (tab, expected = 'connected') => waitFor(() => tab.evaluate(async state =>
  (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === state, expected), 'bridge ' + expected);
const read = (tab, id) => tab.evaluate(async id => {
  const { openDB, getAllBySession, loadSession } = await import('/db.js');
  const db = await openDB();
  const { tabs, steps, chunks: replay } = await loadSession(db, id);
  const pages = await getAllBySession(db, 'replayPages', id);
  const chunks = await getAllBySession(db, 'chunks2', id);
  const actors = [...new Set(steps.filter(s => s.actor).map(s => s.task))].sort();
  return { actors, tabs: tabs.map(t => t.tabId).sort(), full: [...new Set(pages.filter(p => Number.isFinite(p.firstFull)).map(p => p.tabId))].sort(),
    chunks: [...new Set(chunks.filter(c => c.full).map(c => c.tabId))].sort(), clicks: [...new Set(steps.filter(s => s.kind === 'click').map(s => s.tabId))].sort(),
    scrolls: replay.flatMap(c => c.events.filter(e => e.type === 3 && e.data.source === 3).map(e => e.data.y)),
    text: JSON.stringify({ steps, tabs, replay }) };
}, id);
let ctx;
try {
  mkdirSync(profile);
  const tgz = execFileSync('npm', ['pack', '--offline', '--silent', '--pack-destination', home], { env, encoding: 'utf8' }).trim();
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--prefix', home, path.join(home, tgz)], { env });
  execFileSync(cli, ['install', '--profile-dir', profile, '--agents', 'none'], { env });
  const { taskBrowser } = await import(path.join(runtime, 'agent/task-browser.mjs'));
  assert.equal(run(['record', 'No owner'], {}, 1).error.code, 'bad_request');
  assert.equal(run(['record', 'Disconnected', '--session-key', key], {}, 3).error.code, 'unavailable');
  ctx = await launch(profile);
  const control = await settings(ctx);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, allowExport: false, claudeChat: true, codexChat: true } }));
  await connected(control);
  const front = await ctx.newPage();
  await front.goto(base + 'Foreground');
  const start = call('record', 'Fare check');
  const { sessionId } = start;
  assert.equal(start.reused, false);
  assert.equal(start.screen, 'off');
  assert.equal(call('record', 'Do not rename').reused, true);
  assert.ok(call('coverage').recordingAlert);
  assert.equal(run(['save', sessionId, '--session-key', 'wrong'], {}, 1).error.code, 'not_found');
  const opts = { dir, sessionId, sessionKey: key };
  cpSync(path.join(profile, 'NativeMessagingHosts'), path.join(home, 'other/NativeMessagingHosts'), { recursive: true });
  const other = await launch(path.join(home, 'other'));
  try {
    const otherControl = await settings(other);
    await otherControl.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
    await connected(otherControl, 'busy');
    await assert.rejects(taskBrowser(other, opts), /does not own/);
    assert.equal(call('status').sessionId, sessionId);
  } finally { await other.close(); }
  const browser = await taskBrowser(ctx, opts);
  await helperLogs(env, 'claude', start, main => {
    main.find(r => r.message?.content?.[0]?.id === startId).message.content[0].input.command = `offview record "Fare check" --session-key ${key}`;
  });
  const active = await control.evaluate(async () => {
    window.changes = [];
    chrome.tabs.onActivated.addListener(t => changes.push(t.tabId));
    return (await chrome.tabs.query({ lastFocusedWindow: true, active: true }))[0].id;
  });
  const open = async (newPage, label) => {
    const p = await newPage();
    await p.goto(base + label);
    return p;
  };
  const main = await open(browser.newPage, 'Parent');
  const work = [main, ...await Promise.all(['North', 'South'].map(label => open(browser.newPage, label)))];
  await front.click('button');
  work.push(await open(browser.newPage, 'Late'));
  assert.deepEqual(await control.evaluate(async () => [changes, (await chrome.tabs.query({ lastFocusedWindow: true, active: true }))[0].id]), [[], active]);
  const pending = main.waitForEvent('popup');
  await main.click('a');
  const popup = await pending;
  await popup.waitForSelector('button');
  work.push(popup);
  const health = await browser.coverage();
  assert.equal(health.tabCounts?.capturedTabs, work.length);
  assert.equal(health.recordingAlert, undefined);
  const ids = health.tabs.map(t => t.tabId).sort();
  assert.equal(call('coverage', '--tabs', ids.join(',')).recordingAlert, undefined);
  for (const page of work) {
    await page.click('button');
    assert.match(await page.textContent('button'), /^Checked:/);
  }
  await main.fill('input', 'OMIT-typing');
  await main.evaluate(() => scrollTo(0, 800));
  assert.equal(await main.evaluate(() => scrollY), 800);
  const unmanaged = await open(() => ctx.newPage(), 'Unmanaged');
  await unmanaged.click('button');
  await unmanaged.close();
  const gap = await browser.coverage();
  assert.equal(gap.unverifiedPages, 1);
  assert.match(gap.recordingAlert, /unverified/);
  assert.equal(gap.tabs.length, work.length);
  await sleep(800);
  const stop = call('save', sessionId);
  assert.equal(stop.saved, true);
  assert.deepEqual(stop.export, { video: false, sop: false });
  assert.equal(stop.recordingSummary.name, 'Fare check');
  assert.equal(stop.recordingSummary.capturedTabs, work.length);
  await assert.rejects(browser.newPage(), /stopped/);
  browser.dispose();
  await ctx.close();
  ctx = await launch(profile);
  const check = await settings(ctx);
  await connected(check);
  const confirmed = call('show', sessionId, '--no-steps');
  assert.equal(confirmed.recording.capturedTabs, work.length);
  const data = await read(check, sessionId);
  assert.ok(data.scrolls.includes(800));
  for (const field of ['tabs', 'full', 'chunks', 'clicks']) assert.deepEqual(data[field], ids, field);
  assert.match(data.text, new RegExp(requestText));
  assert.deepEqual(data.actors, [2, 3]);
  assert.doesNotMatch(data.text, /OMIT-|Foreground|Unmanaged|my-synthetic-task/);
  const viewer = await ctx.newPage();
  await viewer.goto(new URL('/viewer.html?session=' + sessionId, check.url()).href);
  await viewer.waitForFunction(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const labels = [];
  for (const id of ids) {
    await viewer.evaluate(id => window.__abx.stage.setPinned(id), id);
    await viewer.waitForFunction(id => window.__abx.stage.mainId === id && !!window.__abx.stage.tiles.get(id)?.r, id);
    await viewer.evaluate(() => {
      const s = window.__abx;
      s.T = s.model.end;
      s.stage.seek(s.T, { exact: true });
    });
    const label = await waitFor(() => viewer.evaluate(id => {
      const stage = window.__abx.stage;
      const doc = stage.tiles.get(id)?.r?.iframe.contentDocument;
      const text = doc?.querySelector('button')?.textContent;
      if (!text?.startsWith('Checked: ') || stage.mainId !== id) return;
      if (text.endsWith('Parent') && doc.scrollingElement.scrollTop < 700) return;
      return text.slice(9);
    }, id), 'Studio action result and saved scroll');
    labels.push(label);
    if (process.argv[2]) await viewer.screenshot({ path: path.join(process.argv[2], label + '.png') });
  }
  assert.deepEqual(labels.sort(), ['Late', 'North', 'Parent', 'Popup', 'South']);
  console.log('PASS offline local package, authenticated bridge, CLI, real Chromium restart: 5/5 full snapshots, clicks, Studio outcomes and parent scroll; two Claude fixture helpers, raw page warning and busy profile refusal.');
  const empty = call('record', 'Empty');
  const result = run(['save', empty.sessionId, '--session-key', key], {}, 1);
  assert.equal(result.saved, false);
  assert.ok(result.recordingAlert);
  const codex = mcp('start', { name: 'Codex check', screen: 'off' });
  await helperLogs(env, 'codex', codex);
  await sleep(1350);
  const receipt = mcp('stop', { id: codex.sessionId, export: { video: false, sop: false } });
  assert.equal(receipt.saved, true);
  assert.deepEqual((await read(check, codex.sessionId)).actors, [2, 3]);
  console.log('PASS empty stop not confirmed, Codex MCP transcript-only save with two fixture helpers.');
  const workspace = call('record', 'Workspace', '--workspace');
  assert.equal(workspace.screen, 'off');
  assert.match(workspace.recordingAlert, /Partial workspace coverage/);
  assert.equal(mcp('status', {}).workspaceCoverage, 'partial');
  const gapWarning = call('coverage').recordingAlert;
  assert.match(gapWarning, /Partial workspace coverage/);
  assert.match(gapWarning, /No task page/);
  const partial = mcp('stop', { id: workspace.sessionId, export: { video: false, sop: false } });
  assert.match(partial.recordingAlert, /Partial workspace coverage/);
  assert.match(call('show', workspace.sessionId, '--no-steps').recordingAlert, /Partial workspace coverage/);
  console.log('PASS CLI and MCP retain the workspace limitation alongside missing page warnings.');
} finally {
  await ctx?.close();
  site.close();
  rmSync(home, { recursive: true, force: true });
}
