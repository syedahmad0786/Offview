import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const title = 'Offview Synthetic Replay Clock';
const example = 'https://example.com/';
const ext = fileURLToPath(new URL('../../extension', import.meta.url));
const width = 800, height = 480;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const shots = process.env.ABX_SHOTS;
const has = (bin) => spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
if (!has('Xvfb') || !has('openbox')) {
  console.log('SKIP native window replay: requires Xvfb and Openbox; never uses the desktop display.');
  process.exit(process.env.ABX_REQUIRE_X11 ? 1 : 0);
}

const fixture = await readFile(new URL('../fixtures/screen-window-clock.html', import.meta.url), 'utf8');
const clock = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fixture);
});
const probe = await readFile(new URL('../../scripts/probe-synthetic-replay.js', import.meta.url), 'utf8');
const profile = await mkdtemp(join(tmpdir(), 'abx-window-replay-'));
const display = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'pipe', 'ignore'] });
let ctx, manager;
try {
  const [num] = await Promise.race([once(display.stdout, 'data'), once(display, 'exit').then(() => { throw new Error('Xvfb did not start'); })]);
  const env = { ...process.env, DISPLAY: ':' + String(num).trim() };
  manager = spawn('openbox', [], { env, stdio: 'ignore' });
  await sleep(350);
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: false, viewport: null, env,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--use-fake-ui-for-media-stream', `--auto-select-desktop-capture-source=${title}`, '--no-first-run'],
  });
  ctx.setDefaultTimeout(10000);
  clock.listen(0, '127.0.0.1');
  await once(clock, 'listening');
  const clockUrl = `http://127.0.0.1:${clock.address().port}/`;
  await ctx.route(`${example}**`, r => {
    const query = new URL(r.request().url()).search;
    const heading = query.includes('later=1') ? 'Later fixture document' : 'Example Domain';
    const step = !query ? 'initial' : query.includes('later=1') ? 'later' : 'expected';
    return r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>${heading}</title><h1>${heading}</h1><p id="arrival">${step}</p>` });
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const E = p => 'chrome-extension://' + new URL(sw.url()).host + '/' + p;
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(example);
  const ctl = await ctx.newPage();
  await ctl.goto(E('settings.html'));
  const cmd = m => ctl.evaluate(m => chrome.runtime.sendMessage(m), m);
  const tabId = await ctl.evaluate(async () => (await chrome.tabs.query({ url: 'https://example.com/*' }))[0].id);
  await ctl.evaluate(({ url, width, height }) => chrome.windows.create({ type: 'popup', url, width, height, left: 30, top: 220, focused: true }),
    { url: clockUrl, width, height });
  for (let i = 0; i < 30 && !ctx.pages().some(p => p.url().startsWith(clockUrl)); i++) await sleep(100);
  const app = ctx.pages().find(p => p.url().startsWith(clockUrl));
  assert.ok(app, 'synthetic popup started');
  assert.equal(await app.title(), title);
  const firstTick = await app.locator('#clock').textContent();
  await app.waitForFunction(previous => document.getElementById('clock').textContent !== previous, firstTick);
  assert.equal(await app.locator('#mask').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 206, 0)');
  const recording = await cmd({ cmd: 'start', scope: { mode: 'tab', tabIds: [tabId] } });
  assert.equal(recording.recording, true);
  await sleep(1000);
  const capP = ctx.waitForEvent('page', { predicate: p => p.url().endsWith('/capture.html') });
  assert.equal((await cmd({ cmd: 'screen.open' })).opened, true);
  const cap = await capP;
  await cap.click('#add-window');
  await cap.waitForFunction(() => [...__abxCapture.sources.values()].some(s => s.state === 'live' && s.surface === 'window'));
  await app.bringToFront();
  await sleep(3300);
  await page.goto(example + '?synthetic-navigation=1');
  await page.bringToFront();
  await sleep(650);
  await page.goto(example + '?later=1');
  await sleep(350);
  await app.bringToFront();
  await sleep(1200);
  const closed = cap.waitForEvent('close');
  await cmd({ cmd: 'stop' });
  await closed;

  const v = await ctx.newPage();
  const errors = [];
  v.on('pageerror', e => errors.push(e.message));
  await v.setViewportSize({ width: 1260, height: 840 });
  await v.goto(E(`viewer.html?session=${recording.sessionId}&mode=grid`));
  await v.waitForFunction(() => __abx.model && __abx.stage && !__abx.rest && !document.body.classList.contains('loading-tabs'));
  const { video, nav, later } = await v.evaluate(() => ({
    video: __abx.model.tabs.find(t => t.kind === 'screen'),
    nav: __abx.model.steps.findIndex(s => s.kind === 'nav' && s.url.includes('synthetic-navigation=1')),
    later: __abx.model.steps.findIndex(s => s.kind === 'nav' && s.url.includes('later=1')),
  }));
  assert.equal(video.screen.surface, 'window');
  assert.ok(nav >= 0 && later > nav);
  await v.locator('#skip').uncheck();
  await v.locator('[data-idle][aria-expanded=false]').click();
  const seek = T => v.evaluate(T => { __abx.T = T; __abx.stage.seek(T); }, T);
  await seek(video.start - 400);
  const slate = await v.evaluate(probe);
  assert.equal(slate.status, 'sampled');
  assert.equal(slate.screen.ready, true);
  assert.equal(slate.screen.frameMs, null, 'an answered time is not necessarily a decoded frame');
  assert.ok(slate.playheadMs < slate.screen.firstKeyframeMs);

  await seek(video.start + 1200);
  const gridStart = await v.evaluate(probe);
  const clickStep = n => v.locator(`#log li[data-i="${n}"]`).click();
  const waitPage = marker => v.waitForFunction(marker => __abx.stage.tiles.get(__abx.model.tabs.find(t => t.host === 'example.com').tabId)?.r?.iframe?.contentDocument?.getElementById('arrival')?.textContent === marker, marker, { timeout: 3500 });
  await clickStep(later);
  await waitPage('later');
  const laterMs = await v.evaluate(() => __abx.T - __abx.model.start);
  await clickStep(nav);
  await waitPage('expected');
  const gridNav = await v.evaluate(probe);
  assert.ok(laterMs - gridNav.playheadMs > 0 && laterMs - gridNav.playheadMs < 1500, 'committed rewind crossed a navigation within the preview deadband');
  if (shots) { await mkdir(shots, { recursive: true }); await v.screenshot({ path: join(shots, 'synthetic-window-grid.png') }); }

  await v.click('#mDirector');
  const strip = v.locator('.st-strip-toggle');
  await strip.waitFor({ state: 'visible' });
  if (await strip.getAttribute('aria-expanded') === 'false') await strip.click();
  await v.evaluate(id => __abx.stage.setPinned(id), video.tabId);
  const director = await v.evaluate(probe);
  if (shots) await v.screenshot({ path: join(shots, 'synthetic-window-director.png') });
  for (const sample of [gridStart, gridNav, director]) {
    console.log(JSON.stringify(sample));
    assert.equal(sample.playheadMs, sample.stageMs);
    assert.equal(sample.screen.drawnForMs, sample.playheadMs);
    assert.ok(sample.screen.visible && !sample.screen.card && sample.screen.yellowTarget);
    assert.ok(sample.page.visible && !sample.page.card && sample.page.headingSeen);
    assert.ok(sample.screen.frameMs <= sample.playheadMs && sample.playheadMs - sample.screen.frameMs < 1100);
  }
  assert.ok(gridStart.screen.frameMs < gridNav.screen.frameMs, 'the changing fixture advances between sampled frames');
  assert.equal(director.mode, 'director');
  assert.equal(director.playheadMs, gridNav.playheadMs, 'Director and Grid are checked at the same playhead');
  assert.deepEqual(errors, []);
  console.log('PASS window-only mixed replay: pre-keyframe slate, changing yellow fixture, public tab heading, Grid and Director');
} finally {
  clock.close();
  await ctx?.close();
  manager?.kill();
  display.kill();
  await rm(profile, { recursive: true, force: true });
}
