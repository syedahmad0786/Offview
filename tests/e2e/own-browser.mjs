// The skill's way into a site where the person is already signed in: start --attach in the person's own browser, then a
// new tab of the agent's own. The tab the person already has on the same page stays out, and no second browser opens.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { Offview } from '../../agent/client.mjs';
import { waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') { console.log('Not run on Windows: it registers a bridge for the whole account.'); process.exit(0); }
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovo-')));
const profile = path.join(home, 'profile'), dir = path.join(home, 'agent');
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), OFFVIEW_AGENT_DIR: dir };
for (const k of ['OFFVIEW_AGENT', 'OFFVIEW_SESSION_KEY', 'OFFVIEW_TASK_TOKEN', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'DISPLAY']) delete env[k];
const site = createServer((req, res) => {
  const signedIn = /member=yes/.test(req.headers.cookie || '');
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/enter') res.setHeader('Set-Cookie', 'member=yes; HttpOnly; Path=/; Max-Age=3600');
  res.end(signedIn || req.url === '/enter' ? '<title>Orders</title><h1>Bookshelf: arrives on Friday</h1><button onclick="this.textContent=\'Seen\'">Mark as seen</button><a target="_blank" href="/orders?again">Again</a><i onclick="window.open(\'/orders?script\')">By script</i>' : '<title>Sign in</title><h1>Sign in first</h1>');
}).listen(0, '127.0.0.1');
await once(site, 'listening');
const base = `http://127.0.0.1:${site.address().port}/`;
const orders = base + 'orders';
const cli = (...args) => {
  const r = spawnSync(process.execPath, ['agent/offview.mjs', ...args], { env, encoding: 'utf8', timeout: 40000 });
  assert.equal(r.status, 0, args.join(' ') + '\n' + r.stdout);
  return JSON.parse(r.stdout);
};
let ctx;
try {
  fs.mkdirSync(profile);
  execFileSync(process.execPath, ['agent/offview.mjs', 'install', '--yes', '--profile-dir', profile, '--agents', 'none'], { env });
  const ext = path.join(dir, 'runtime', 'extension');
  ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--remote-debugging-port=0'] });
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const settings = await ctx.newPage();
  await settings.goto(new URL('/settings.html#agent', worker.url()).href);
  await settings.click('label[for="agent-on"]');
  await waitFor(() => settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'the bridge');
  const theirs = await ctx.newPage();
  await theirs.goto(orders.replace('orders', 'enter'));
  await theirs.goto(orders);
  const before = cli('tabs').tabs.map(t => t.id ?? t.tabId);

  const start = cli('start', 'Check the orders', '--attach');
  assert.equal(start.browser, 'person');
  env.OFFVIEW_SESSION_KEY = start.sessionKey;
  const mine = await ctx.newPage();
  await mine.goto(orders);
  assert.equal(await mine.textContent('h1'), 'Bookshelf: arrives on Friday', 'the person’s sign-in serves the new tab');
  const [id] = cli('tabs').tabs.map(t => t.id ?? t.tabId).filter(t => !before.includes(t));
  assert.equal(cli('add-tabs', String(id)).tabs[0].outcome, 'added');
  await mine.click('button');
  await theirs.click('button');
  cli('say', 'The bookshelf arrives on Friday', '--kind', 'result');
  delete env.OFFVIEW_SESSION_KEY;
  const other = cli('start', 'Another task', '--attach');
  assert.notEqual(other.sessionId, start.sessionId, 'a second task under the same agent name gets its own recording');
  env.OFFVIEW_SESSION_KEY = other.sessionKey;
  assert.equal(spawnSync(process.execPath, ['agent/offview.mjs', 'stop', start.sessionId], { env }).status, 1, 'and cannot stop the first');
  cli('stop');
  env.OFFVIEW_SESSION_KEY = start.sessionKey;
  cli('stop');
  const shown = cli('show');
  assert.equal(shown.browser, undefined);
  assert.deepEqual(shown.tabs.map(t => t.tabId), [id], 'only the agent’s own tab');
  assert.equal(shown.steps.filter(s => s.kind === 'click').length, 1);
  assert.equal(fs.existsSync(path.join(dir, 'browsers')), false, 'no second browser');
  delete env.OFFVIEW_SESSION_KEY;

  await settings.click('#agent details.st-advanced > summary');
  await settings.click('label[for="tab-video"]'); // the person's yes to real video, by the switch in Settings
  // The plain way with Playwright: the helper connects to the Chrome the person allowed, also with several windows.
  await settings.evaluate(url => chrome.windows.create({ url, focused: true }), base);
  await delay(500);
  const active = () => settings.evaluate(async () => (await chrome.tabs.query({ active: true })).map(t => t.id).sort());
  const looking = await active();
  const plain = cli('start', 'Check them again', '--connect');
  assert.match(plain.connect.ask, /started with a debugging port/);
  assert.match(plain.connect.ask, /real video of this task’s tabs is saved, and it cannot be blurred/);
  assert.equal(cli('status', '--session-key', plain.sessionKey).recording, false, 'nothing is recorded before the connection');
  const { ownTabs } = await import(plain.connect.module);
  const as = { sessionKey: plain.sessionKey, dir };
  await assert.rejects(ownTabs({ connectOverCDP: async () => { throw new Error('Cancel'); } }, plain.connect.start, as), { code: 'needs_person' });
  assert.equal(cli('status', '--session-key', plain.sessionKey).recording, false, 'nor after a refusal');
  // A Chrome whose Offview is not the connected one never gets as far as Start.
  const spare = await chromium.launchPersistentContext(path.join(home, 'spare'), { channel: 'chromium', headless: true, env, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
  if (!spare.serviceWorkers().length) await spare.waitForEvent('serviceworker');
  await assert.rejects(ownTabs({ connectOverCDP: async () => ({ contexts: () => [spare], close: () => spare.close() }) }, plain.connect.start, as), { code: 'unavailable', message: /another browser/ });
  assert.equal(cli('status', '--session-key', plain.sessionKey).recording, false);
  assert.ok(!cli('show', '--list', '--session-key', plain.sessionKey).recordings.length, 'nothing was started there');
  // The connected browser can change after that check: Start itself is refused by any other one.
  const wrong = await new Offview(as).call('start', { ...plain.connect.start, browserContext: '0'.repeat(36) }).catch(error => error);
  assert.match(wrong.message, /does not own the Offview bridge/);
  assert.ok(!cli('show', '--list', '--session-key', plain.sessionKey).recordings.length);
  const tabs = await ownTabs(chromium, plain.connect.start, as);
  const own = await tabs.newPage(), second = await tabs.newPage();
  for (const page of [own, second]) {
    await page.goto(orders);
    assert.equal(await page.textContent('h1'), 'Bookshelf: arrives on Friday');
    await page.click('button');
  }
  assert.deepEqual(await active(), looking, 'the person’s selected tabs did not change');
  // A page opens a new tab: known to Playwright, recorded, and the person's selected tab stays.
  const opened = [];
  for (const how of ['a', 'i', 'a']) {
    const from = opened[1] || own;
    const [popup] = await Promise.all([from.waitForEvent('popup', { timeout: 10000 }), from.click(how)]);
    await popup.waitForLoadState();
    assert.equal(await popup.textContent('h1'), 'Bookshelf: arrives on Friday');
    opened.push(popup);
  }
  await waitFor(() => opened.every(p => tabs.tabId(p)), 'the tabs of the opened pages');
  const mineToo = [own, second, ...opened].map(p => tabs.tabId(p));
  await delay(3000);
  await tabs.close();
  await waitFor(async () => !(await new Offview(as).call('status')).scope.tabIds.length, 'the recording to let go of the tabs');
  await theirs.context().pages().find(p => p.url() === orders + '?again').click('button'); // nobody's work: not recorded
  const left = await ownTabs(chromium, undefined, as), last = await left.newPage();
  await delay(7000);
  assert.equal(last.isClosed(), false, 'connected while the recording runs');
  assert.equal(theirs.isClosed(), false, 'closing the connection leaves the person’s tabs alone');
  env.OFFVIEW_SESSION_KEY = plain.sessionKey;
  cli('stop');
  await waitFor(() => !last.context().browser().isConnected(), 'the helper to disconnect after Stop');
  assert.equal(theirs.isClosed(), false);
  await assert.rejects(left.newPage());
  const kept = cli('show');
  const film = await settings.evaluate(id => import('./screen/store.js').then(async s => (await s.getLanes(await s.openScreenDB(), id)).map(l => ({ tabId: l.tabId, state: l.state, frames: l.frames, parts: l.parts.map(p => p.kind + ' ' + (p.reason || '')) }))), kept.sessionId || kept.id);
  assert.deepEqual(film.filter(l => l.frames && l.state === 'ended').map(l => l.tabId).sort(), mineToo.sort(), 'real video of each web page of its own, and of no other tab: ' + JSON.stringify(film));
  assert.deepEqual(kept.tabs.map(t => t.tabId).sort(), [...mineToo, left.tabId(last)].sort());
  assert.equal(kept.steps.filter(s => s.kind === 'click').length, 5);
  await assert.rejects(ownTabs(chromium, undefined, as), { code: 'conflict' });
  // The usual end of a script: work, close, stop. The last work is in the recording.
  delete env.OFFVIEW_SESSION_KEY;
  const quick = cli('start', 'One click', '--connect');
  const brief = await ownTabs(chromium, quick.connect.start, { sessionKey: quick.sessionKey, dir }), page = await brief.newPage();
  await page.goto(orders);
  await page.click('button');
  await brief.close();
  cli('stop', '--session-key', quick.sessionKey);
  assert.equal(cli('show', '--session-key', quick.sessionKey).steps.filter(s => s.kind === 'click').length, 1);
  console.log('Recorded the agent’s own new tab on a signed-in page; the person’s open tab on the same page stayed out.');
} finally {
  await ctx?.close();
  site.close();
  site.closeAllConnections();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
