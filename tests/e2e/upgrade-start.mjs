import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.EXTENSION_DIR || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-upgrade-start-'));
let browser;
async function launch() {
  browser = await chromium.launchPersistentContext(profile, {
    executablePath: chromium.executablePath(), headless: true,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const page = async name => {
    const p = await browser.newPage();
    await p.goto(new URL('/' + name, worker.url()).href);
    return p;
  };
  const agent = await page('agent.html');
  const call = (cmd, args = {}) => agent.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'playwright'), [cmd, args]);
  return { worker, page, call, agent };
}

async function seed(page) {
  await page.evaluate(async () => {
    const { upgradeRecord, UPGRADE_NOTICE_KEY } = await import('./core/upgrade-notice.js');
    const record = upgradeRecord({ reason: 'update', previousVersion: '1.0.0' }, chrome.runtime.getManifest().version);
    await chrome.storage.local.set({ [UPGRADE_NOTICE_KEY]: record });
  });
}

function blocked(reply) {
  assert.equal(reply.error?.code, 'forbidden', JSON.stringify(reply));
  assert.match(reply.error.message, /typing|typed text/);
  assert.match(reply.error.message, /Got it/);
}

try {
  const first = await launch();
  const settings = await first.page('settings.html');
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
  await seed(settings);
  await settings.close();
  for (const p of browser.pages()) if (p.url().includes('/library.html')) await p.close();
  const fixture = await browser.newPage();
  await fixture.route('http://127.0.0.1/fixture', route => route.fulfill({ contentType: 'text/html', body: '<input>' }));
  await fixture.goto('http://127.0.0.1/fixture');
  const tabIds = await first.worker.evaluate(async () => (await chrome.tabs.query({ url: 'http://127.0.0.1/fixture' })).map(t => t.id));
  assert.equal(tabIds.length, 1);
  const pages = browser.pages().map(p => p.url());
  assert.ok(!pages.some(url => /\/(popup|library)\.html/.test(url)));
  blocked(await first.call('start'));
  const task = { sessionKey: 'upgrade-task-110' };
  blocked(await first.call('start', task));
  blocked(await first.agent.evaluate(args => window.offview.call('start', args, 'aside'), { ...task, asideTask: 'fixture110' }));
  blocked(await first.call('open', { ...task, start: true, url: fixture.url() }));
  assert.equal((await first.call('status')).result.recording, false);
  assert.deepEqual(browser.pages().map(p => p.url()), pages);
  assert.equal(await fixture.evaluate(() => document.hasFocus()), true);
  assert.match(await first.worker.evaluate(() => chrome.action.getTitle({})), /Got it/);
  console.log('PASS closed panel and Library: no unkeyed, keyed, Aside or claim-and-go capture or focus change');
  await browser.close();
  const next = await launch();
  blocked(await next.call('start', task));
  const panel = await next.page('popup.html');
  const gotIt = panel.locator('[data-upgrade-dismiss]');
  await gotIt.waitFor();
  await gotIt.evaluate(el => el.click());
  blocked(await next.call('start', task));
  const personal = await panel.evaluate(() => chrome.runtime.sendMessage({ cmd: 'start', via: 'popup' }));
  assert.match(personal.error, /Got it/);
  await gotIt.click();
  await gotIt.waitFor({ state: 'detached' });
  console.log('PASS reopened profile: synthetic click refused, personal start gated, owner click accepted');
  const live = await next.call('start', task);
  assert.ok(live.result?.recording, JSON.stringify(live));
  await seed(panel);
  assert.equal((await next.call('start', task)).result.sessionId, live.result.sessionId);
  blocked(await next.call('start', { sessionKey: 'different-task' }));
  assert.ok((await next.call('stop', task)).ok);
  const library = await next.page('library.html');
  await library.click('[data-upgrade-dismiss]');
  await gotIt.waitFor({ state: 'detached' });
  await browser.close();
  const last = await launch();
  for (const sessionKey of ['after-restart', 'another-task']) {
    assert.ok((await last.call('start', { sessionKey })).result.recording);
    assert.ok((await last.call('stop', { sessionKey })).ok);
  }
  console.log('PASS active task reuse and stop, Library acknowledgment, repeated starts after restart');
  const web = await browser.newPage();
  await web.route('http://127.0.0.1/fixture', route => route.fulfill({ contentType: 'text/html', body: '<input>' }));
  await web.goto('http://127.0.0.1/fixture');
  const crossing = { sessionKey: 'crossing-upgrade' };
  const personalStart = await (await last.page('popup.html')).evaluate(() => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'all' }, via: 'popup' }));
  assert.equal(personalStart.recording, true, JSON.stringify(personalStart));
  assert.ok((await last.call('start', crossing)).result.recording);
  await seed(last.agent);
  await browser.close();
  const after = await launch();
  await after.call('status');
  const active = await after.worker.evaluate(async () => {
    const s = await chrome.storage.local.get(['afrState', 'abxActiveSessions']);
    return { person: !!s.afrState?.recording, agents: Object.keys(s.abxActiveSessions || {}).length };
  });
  assert.deepEqual(active, { person: false, agents: 0 });
  blocked(await after.call('start', crossing));
  console.log('PASS recordings active across an upgrade stop until the notice is accepted');
} finally {
  await browser?.close();
  await fs.rm(profile, { recursive: true, force: true });
}
