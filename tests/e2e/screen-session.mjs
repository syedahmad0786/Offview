import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

if (process.platform !== 'linux') {
  console.log('SKIP: isolated Xvfb display required');
  process.exit(0);
}
const ext = fileURLToPath(new URL('../../extension', import.meta.url));
const xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1440x900x24', '-nolisten', 'tcp']);
const display = await new Promise((resolve, reject) => {
  xvfb.stdout.once('data', buf => resolve(':' + String(buf).trim()));
  xvfb.once('error', reject);
});
let ctx, manager, window;
const windowMode = process.env.ABX_WINDOW === '1';
try {
  const env = { ...process.env, DISPLAY: display };
  if (windowMode) {
    manager = spawn('openbox', [], { env, stdio: 'ignore' });
    await wait(400);
    window = spawn('xterm', ['-T', 'OffviewFixture', '-e', 'sh', '-c', 'while true; do date; sleep 0.3; done'], { env, stdio: 'ignore' });
  }
  ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: false, env,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--auto-select-desktop-capture-source=' + (windowMode ? 'OffviewFixture' : 'Entire screen'), '--no-first-run'],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = f => new URL('/' + f, sw.url()).href;
  const open = async f => { const p = await ctx.newPage(); await p.goto(url(f)); return p; };
  const pop = await open('popup.html');
  await pop.addStyleTag({ content: '#share-toggle, .pp-share { display: none !important; }' });
  await pop.setViewportSize({ width: 380, height: 600 });
  await pop.waitForSelector('body.is-ready');
  assert.ok(await pop.locator('#window-recorder').isVisible(), 'window recording remains visible with cosmetic filtering');
  const shot = async name => {
    if (process.env.ABX_SHOTS) await pop.screenshot({ path: process.env.ABX_SHOTS + '/' + name + '.png' });
  };
  await shot('unarmed');
  await pop.click('#window-recorder');
  await pop.waitForSelector('#window-recorder[data-armed="true"]', { timeout: 7500 }).catch(async () => {
    throw new Error(await pop.textContent('#window-recorder-state'));
  });
  await shot('armed');
  await pop.close();
  const settings = await open('settings.html');
  const cmd = m => settings.evaluate(msg => chrome.runtime.sendMessage(msg), m);
  const lanes = async sessionId => (await cmd({ cmd: 'screen.list', sessionId })).lanes;
  await settings.evaluate(async () => {
    await chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } });
    document.querySelector('label[for="agent-on"]').click();
  });
  await settings.waitForFunction(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).enabled);
  const page = await ctx.newPage();
  await page.route('http://localhost/fixture', r => r.fulfill({ contentType: 'text/html', body: '<h1>Local test</h1><script>setInterval(()=>document.body.style.background=Date.now()%3?"red":"teal",200)</script>' }));
  await page.goto('http://localhost/fixture');
  const other = await settings.evaluate(async () => (await chrome.windows.create({ url: 'about:blank' })).id);
  await page.bringToFront();
  await page.waitForFunction(() => document.hasFocus());
  const front = await settings.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
  const split = await cmd({ cmd: 'start' });
  const [initial] = await lanes(split.sessionId);
  assert.equal(initial.foreground[0].tabId, windowMode ? null : front, 'a window picker does not identify which browser window is shared');
  await settings.evaluate(id => chrome.windows.remove(id), other);
  await settings.waitForFunction(async ({ sessionId, front }) => {
    const { lanes } = await chrome.runtime.sendMessage({ cmd: 'screen.list', sessionId });
    return lanes[0]?.foreground.at(-1).tabId === front;
  }, { sessionId: split.sessionId, front });
  await cmd({ cmd: 'stop' });
  console.log('PASS', initial.surface, 'shared window ambiguity and single-window recovery');
  const personal = await cmd({ cmd: 'start' });
  assert.ok(personal.sessionId, JSON.stringify(personal));
  await wait(1200);
  const task = async (cmd, args = {}) => {
    const req = { cmd, args: { ...args, sessionKey: 'screen-session' }, agent: 'aside' };
    const p = await open('agent.html?req=' + encodeURIComponent(JSON.stringify(req)));
    await p.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state), null, { timeout: 90000 });
    const response = JSON.parse(await p.textContent('#result'));
    await p.close();
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.result;
  };
  const keyed = await task('start');
  await page.bringToFront();
  await wait(1600);
  const [lane] = await lanes(personal.sessionId);
  assert.equal(lane?.state, 'live', JSON.stringify(lane));
  assert.equal(lane.source, 'session-share');
  assert.equal(lane.surface, windowMode ? 'window' : 'monitor');
  assert.ok(lane.firstFrameAt >= lane.startedAt);
  assert.equal(keyed.screen, 'off');
  assert.deepEqual(await lanes(keyed.sessionId), []);
  assert.equal((await task('takeover', { app: 'OffviewFixture', share: true })).sharing, 'off');
  await task('stop');
  assert.deepEqual(await lanes(keyed.sessionId), []);
  assert.equal((await lanes(personal.sessionId))[0].state, 'live');
  if (windowMode) {
    const app = 'OffviewFixture';
    const scoped = await task('start', { screen: 'app' });
    assert.deepEqual(await lanes(scoped.sessionId), []);
    assert.equal((await task('takeover', { app, share: true })).sharing, 'requested');
    const prompt = ctx.pages().find(p => p.url().includes('screen/app.html'));
    await prompt.waitForSelector('#pick:enabled');
    if (process.env.ABX_SHOTS) await prompt.screenshot({ path: process.env.ABX_SHOTS + '/app.png' });
    await prompt.click('#pick');
    await settings.waitForFunction(async () => (await chrome.runtime.sendMessage({ share: 'state' })).apps === 1);
    await wait(1100);
    await sw.evaluate(() => globalThis.ABX.sessions.checkIdle());
    const desktop = await settings.evaluate(async id => (await chrome.storage.local.get('abxActiveSessions')).abxActiveSessions.find(s => s.sessionId === id), scoped.sessionId);
    assert.equal(desktop.hadTab, true, 'a recording with footage but no page is not an empty start');
    assert.equal(desktop.emptySince, null);
    assert.ok(desktop.lastActivityAt >= (await lanes(scoped.sessionId))[0].firstFrameAt);
  }
  await cmd({ cmd: 'stop' });
  await wait(1000);
  const [mine] = await lanes(personal.sessionId);
  assert.equal(mine.state, 'ended');
  assert.ok(mine.frames > 1 && mine.foreground.length > 1);
  if (windowMode) {
    const app = 'OffviewFixture';
    const { sessionId } = await task('status');
    assert.equal((await lanes(sessionId))[0].state, 'live');
    assert.equal((await task('takeover', { app, release: true })).sharing, 'released');
    const [appLane] = await lanes(sessionId);
    assert.equal(appLane.source, 'agent-app');
    assert.equal(appLane.state, 'ended');
    assert.equal(appLane.label, app);
    assert.ok(appLane.frames > 1 && appLane.firstFrameAt > mine.firstFrameAt && appLane.lastFrameAt > mine.endedAt);
    const { walkthrough } = await task('stop', { export: { walkthrough: true } });
    assert.equal(walkthrough.status, 'done', JSON.stringify(walkthrough));
    assert.equal(walkthrough.delivery, 'download');
    assert.ok(walkthrough.video.frames > 0);
    assert.equal(walkthrough.video.path, undefined);
  }
  assert.equal((await cmd({ share: 'state' })).armed, true);
  const again = await cmd({ cmd: 'start' });
  await wait(800);
  await settings.click('#window-recorder');
  await settings.waitForSelector('#window-recorder', { state: 'hidden' });
  assert.equal((await lanes(again.sessionId))[0].state, 'ended');
  await cmd({ cmd: 'stop' });
  const fallback = await cmd({ cmd: 'start' });
  assert.ok(fallback.sessionId);
  assert.equal((await lanes(fallback.sessionId)).length, 0);
  await cmd({ cmd: 'stop' });
  console.log('PASS', mine.surface, 'panel closed, isolated overlap, keyed stop, second start, revocation and unarmed fallback', mine.frames);
  if (windowMode) {
    const app = 'OffviewFixture';
    const last = await task('start', { screen: 'app' });
    const takeover = async () => (await task('takeover', { app, share: true })).sharing;
    assert.equal(await takeover(), 'requested');
    const prompt = ctx.pages().find(p => p.url().includes('screen/app.html'));
    await prompt.bringToFront();
    await prompt.click('#pick');
    await settings.waitForFunction(async () => (await chrome.runtime.sendMessage({ share: 'state' })).apps === 1);
    assert.equal(await takeover(), 'already-requested');
    window.kill();
    await settings.waitForFunction(async sessionId => {
      const { lanes } = await chrome.runtime.sendMessage({ cmd: 'screen.list', sessionId });
      return lanes[0]?.state === 'ended' && (await chrome.runtime.sendMessage({ share: 'state' })).apps === 0;
    }, last.sessionId);
    assert.equal(await takeover(), 'requested', 'after source loss a new takeover needs a fresh picker');
    assert.equal(ctx.pages().filter(p => p.url().includes('screen/app.html')).length, 1);
    await task('stop');
    assert.equal(ctx.pages().some(p => p.url().includes('screen/app.html')), false);
    assert.equal((await cmd({ share: 'state' })).live.length, 0);
    console.log('PASS closed app, fresh consent request, Stop dismisses only the pending prompt');
  }
} finally {
  await ctx?.close();
  window?.kill();
  manager?.kill();
  xvfb.kill();
}
