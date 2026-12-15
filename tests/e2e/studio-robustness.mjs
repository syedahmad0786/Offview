import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-studio-robustness-'));
const out = process.argv[2];
if (out) await fs.mkdir(out, { recursive: true });
const sample = await fs.readFile(new URL('../../samples/sample-session.json', import.meta.url));
const server = http.createServer((req, res) => {
  if (req.url === '/sample.json') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    return res.end(sample);
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Studio fixture</title><p>Local fixture</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let ctx, passed = 0, failed = 0;
async function check(label, test) {
  try { await test(); passed++; console.log(`PASS ${label}`); }
  catch (e) { failed++; console.error(`FAIL ${label}: ${e.message}`); }
}
try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: chromium.executablePath(), headless: true, viewport: null,
    args: ['--window-size=1920,1080', '--screen-info={0,0 1920x1080}', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extension = sw.url().replace(/sw\.js$/, '');
  const control = await ctx.newPage();
  await control.goto(extension + 'settings.html');
  const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const openStudio = (opts = {}) => send({ cmd: 'studio.open', ...opts });
  const tabs = () => sw.evaluate(() => chrome.tabs.query({}));
  const blank = await ctx.newPage();
  const blankId = await control.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
  await control.evaluate(() => chrome.storage.local.set({
    abxSettings: { recordScope: 'tabs', exclusions: ['127.0.0.1/excluded'], openViewerOnStop: false },
  }));
  const web = await ctx.newPage();
  await web.goto(base + '/allowed');
  const webId = (await tabs()).find((t) => t.url === web.url()).id;
  const excluded = await ctx.newPage();
  await excluded.goto(base + '/excluded');
  const excludedId = (await tabs()).find((t) => t.url === excluded.url()).id;
  const closed = await ctx.newPage();
  await closed.goto(base + '/closed');
  const closedId = (await tabs()).find((t) => t.url === closed.url()).id;
  await closed.close();
  const assertNoEligible = (r) => {
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'no-eligible-tabs');
    assert.match(r.error, /choose an open web page/i);
  };

  await check('Start rejects explicit empty, closed, unsupported and excluded selections without creating a session', async () => {
    await web.bringToFront();
    for (const scope of [
      { mode: 'tabs', tabIds: [] }, { mode: 'tab', tabIds: [] }, { mode: 'tab', tabIds: null },
      { mode: 'tabs', tabIds: [closedId] }, { mode: 'tab', tabIds: [blankId] },
      { mode: 'tabs', tabIds: [closedId, excludedId, blankId] },
    ]) assertNoEligible(await send({ cmd: 'start', scope }));
    assert.deepEqual(await send({ cmd: 'sessions' }), []);
  });

  await check('shortcut toggle exposes an actionable badge and popup error without falling back to active web tab', async () => {
    await web.bringToFront();
    assertNoEligible(await send({ cmd: 'toggle', via: 'shortcut' }));
    assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), '!');
    assert.match(await sw.evaluate(() => chrome.action.getTitle({})), /No eligible tabs to record/);
    const popup = await ctx.newPage();
    try {
      await popup.goto(extension + 'popup.html');
      await popup.locator('#err').waitFor({ state: 'visible', timeout: 4000 });
      assert.match(await popup.locator('#err').textContent(), /No eligible tabs to record/);
    } finally { await popup.close(); }
    assert.equal((await send({ cmd: 'stats' })).state.recording, false);
    assert.deepEqual(await send({ cmd: 'sessions' }), []);
  });

  await check('Start rolls back when every existing-tab injection fails', async () => {
    const before = await send({ cmd: 'sessions' });
    await sw.evaluate(() => {
      const executeScript = chrome.scripting.executeScript;
      globalThis.abxRestoreExecuteScript = () => { chrome.scripting.executeScript = executeScript; };
      chrome.scripting.executeScript = async (spec) => {
        if (!globalThis.abxAllowInjectionProbe || spec.files) throw new Error('Synthetic injection failure');
        return executeScript(spec);
      };
    });
    try {
      for (const scope of [{ mode: 'tabs', tabIds: [webId] }, { mode: 'all' }]) {
        assertNoEligible(await send({ cmd: 'start', scope }));
        assert.deepEqual(await send({ cmd: 'sessions' }), before);
        assert.equal(await sw.evaluate(async () => (await chrome.storage.local.get('afrState')).afrState.recording), false);
        assert.notEqual(await sw.evaluate(() => chrome.action.getBadgeText({})), 'REC');
        assert.deepEqual(await sw.evaluate(() => chrome.scripting.getRegisteredContentScripts()), []);
      }
      await sw.evaluate(() => { globalThis.abxAllowInjectionProbe = true; });
      assertNoEligible(await send({ cmd: 'start', scope: { mode: 'tab', tabIds: [webId] } }));
      assert.deepEqual(await send({ cmd: 'sessions' }), before);
    } finally {
      await sw.evaluate(() => { globalThis.abxRestoreExecuteScript(); delete globalThis.abxAllowInjectionProbe; });
      await send({ cmd: 'stop' });
    }
  });

  await check('a mixed selection keeps only eligible tab ids on the worker and for the shortcut', async () => {
    const mixed = [blankId, webId, excludedId];
    const chosen = await send({ cmd: 'start', scope: { mode: 'tabs', tabIds: mixed } });
    try { assert.deepEqual(chosen.scope?.tabIds, [webId]); }
    finally { await send({ cmd: 'stop' }); }
    await control.evaluate((tabIds) => chrome.storage.session.set({ abxScopeTabs: tabIds }), mixed);
    const shortcut = await send({ cmd: 'toggle', via: 'shortcut' });
    try { assert.deepEqual(shortcut.scope?.tabIds, [webId]); }
    finally { await send({ cmd: 'stop' }); }
  });

  await check('valid Start clears the shortcut failure and records the selected open tab', async () => {
    const r = await send({ cmd: 'start', scope: { mode: 'tabs', tabIds: [closedId, webId] } });
    assert.equal(r.recording, true, JSON.stringify(r));
    assert.deepEqual(r.scope.tabIds, [webId]);
    assert.equal(r.error, undefined);
    assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), 'REC');
    await send({ cmd: 'stop' });
  });

  await control.evaluate(async () => {
    const { openDB, put } = await import('/db.js');
    const db = await openDB();
    try {
      for (const id of ['empty', 'no-events']) {
        await put(db, 'sessions', { id, name: id, startedAt: 1000, endedAt: 2000 });
      }
      await put(db, 'tabs', { sessionId: 'no-events', tabId: 101, status: 'live' });
    } finally { db.close(); }
  });

  await check('four concurrent Library opens create one tab and a sequential open reuses it', async () => {
    const opened = await Promise.all(Array.from({ length: 4 }, () => openStudio()));
    assert.ok(opened.every((r) => r.ok && r.tabId === opened[0].tabId), JSON.stringify(opened));
    const matches = (await tabs()).filter((t) => (t.pendingUrl || t.url) === extension + 'library.html');
    assert.deepEqual(matches.map((t) => t.id), [opened[0].tabId]);
    assert.equal((await openStudio()).tabId, opened[0].tabId);
  });

  await check('overlapping viewer opens reuse only the exact session', async () => {
    const results = await Promise.all(['empty', 'no-events', 'empty', 'no-events'].map((sessionId) => openStudio({ sessionId })));
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    assert.equal(results[0].tabId, results[2].tabId);
    assert.equal(results[1].tabId, results[3].tabId);
    assert.notEqual(results[0].tabId, results[1].tabId);
    assert.equal((await openStudio({ sessionId: 'empty' })).tabId, results[0].tabId);
  });

  const viewer = await ctx.newPage();
  const errors = [];
  viewer.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  viewer.on('pageerror', (e) => errors.push(e.message));
  await check('all replay shortcuts are safe on saved sessions with no tabs or no events', async () => {
    for (const id of ['empty', 'no-events']) {
      await viewer.goto(extension + `viewer.html?session=${id}`);
      await viewer.getByRole('heading', { name: 'No replayable tabs yet' }).waitFor({ timeout: 5000 });
      for (const key of ['Space', 'ArrowRight', 'ArrowLeft', 'Shift+ArrowRight', ',', '.', 'Home', 'End', 'd', 'g', '0', '1', 'i', 'o', 'Escape', '+', '-', 'f', 't', 'b', 'x', 'e', 'c', 'j', 'l', '/', '?']) {
        await viewer.keyboard.press(key);
      }
      assert.equal(await viewer.getByRole('heading', { name: 'No replayable tabs yet' }).isVisible(), true);
      assert.equal(await viewer.evaluate(() => !!window.__abx.stage), false);
    }
    assert.deepEqual(errors, []);
    if (out) await viewer.screenshot({ path: path.join(out, 'empty-viewer.png') });
  });

  const shot = () => viewer.evaluate(() => ({ id: window.__abx.stage.mainId, t: window.__abx.T, playing: window.__abx.playing }));
  const loadDemo = async () => {
    await viewer.goto(extension + `viewer.html?mode=director&demo=${encodeURIComponent(base + '/sample.json')}`);
    await viewer.waitForFunction(() => Number.isInteger(window.__abx?.stage?.mainId), null, { timeout: 5000 });
  };
  await check('Space activates the focused Grid button without advancing playback', async () => {
    await loadDemo();
    const before = await shot();
    await viewer.locator('#mGrid').focus();
    await viewer.keyboard.press('Space');
    assert.equal(await viewer.locator('#mGrid').getAttribute('aria-pressed'), 'true');
    assert.equal((await shot()).playing, false);
    assert.equal((await shot()).t, before.t);
    if (out) await viewer.screenshot({ path: path.join(out, 'focused-grid.png') });
  });

  await check('Space toggles a focused checkbox and other shortcuts leave the chosen control alone', async () => {
    const before = await shot();
    const skip = viewer.locator('#skip');
    const checked = await skip.isChecked();
    await skip.focus();
    await viewer.keyboard.press('Space');
    await viewer.keyboard.press('d');
    assert.equal(await skip.isChecked(), !checked);
    assert.equal(await viewer.locator('#mGrid').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await shot(), before);
  });

  await check('0 immediately returns a paused manual pin to the automatic shot at the same timestamp', async () => {
    await loadDemo();
    await viewer.keyboard.press('d');
    const before = await shot();
    const different = await viewer.evaluate(() => window.__abx.model.tabs.findIndex((t) => t.tabId !== window.__abx.stage.mainId) + 1);
    await viewer.keyboard.press(String(different));
    await viewer.waitForFunction((id) => window.__abx.stage.mainId !== id, before.id, { timeout: 3000 });
    await viewer.keyboard.press('0');
    await viewer.waitForFunction((id) => window.__abx.stage.mainId === id, before.id, { timeout: 3000 });
    assert.deepEqual(await shot(), before);
  });
  await blank.close();
} finally {
  await ctx?.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
