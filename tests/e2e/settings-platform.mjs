import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';

const ext = fileURLToPath(new URL('../../extension', import.meta.url));
const sample = JSON.parse(fs.readFileSync(new URL('../../samples/sample-session.json', import.meta.url)));
const url = file => `chrome-extension://${EXTENSION_ID}/${file}`;

for (const platform of ['macOS', 'Windows', 'Linux']) {
  test(`Settings and Studio agree on the ${platform} command and undo keys`, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-settings-'));
    const ctx = await chromium.launchPersistentContext(path.join(home, 'Profile'), {
      channel: 'chromium', headless: true, env: { ...process.env, HOME: home },
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    t.after(async () => {
      await ctx.close();
      fs.rmSync(home, { recursive: true, force: true });
    });
    await ctx.addInitScript(platform => {
      Object.defineProperty(navigator, 'userAgentData', { value: { platform } });
    }, platform);
    const mac = platform === 'macOS';
    const key = mac ? '⌘' : 'Ctrl';
    const mod = mac ? 'Meta' : 'Control';
    const page = await ctx.newPage();
    await page.goto(url('settings.html'));
    await page.locator('#shortcut-sheet').press('Enter');
    const keys = label => page.locator('.cs-row').filter({ hasText: label }).locator('kbd').allTextContents();
    assert.deepEqual(await keys('Command menu'), [key, 'K']);
    assert.deepEqual(await keys('Undo'), [key, 'Z']);
    assert.deepEqual(await page.locator('#keyboard .st-intro .cs-keys kbd').allTextContents(), [key, 'K']);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'shortcut-sheet');
    await page.waitForSelector('#agent-bridge:not(:empty)');
    assert.equal(await page.locator('#agent-on').isChecked(), false);
    assert.equal(await page.locator('#packs input[data-pack]:checked').count(), 0);
    const windows = platform === 'Windows';
    const video = page.locator('#window-video');
    const label = page.locator('label[for="window-video"]');
    // offered only where the Windows helper found Aside started its bridge: never in a browser it has not seen
    assert.equal(await video.isDisabled(), true);
    assert.equal(await label.isVisible(), false);
    if (windows) {
      const origin = value => page.evaluate(v => chrome.storage.local.set({ abxScreenOrigin: v }), value);
      await origin('aside');
      await page.waitForSelector('#window-video:enabled');
      assert.equal(await label.isVisible(), true);
      await origin('other');
      await label.waitFor({ state: 'hidden', timeout: 2000 });
      assert.equal(await video.isDisabled(), true);
      await origin('aside');
      await page.waitForSelector('#window-video:enabled');
    }
    if (!windows) {
      await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { windowVideo: true } }));
      await page.reload();
      await page.waitForSelector('#window-video:checked:enabled');
      assert.match(await label.innerText(), /panel/i);
      await video.press('Space');
      await label.waitFor({ state: 'hidden', timeout: 2000 });
      assert.equal(await video.isDisabled(), true);
      assert.equal(await video.isChecked(), false);
      assert.equal(await page.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).windowVideo), false);
    } else {
      await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
      await page.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'not_installed');
      await label.waitFor({ state: 'hidden', timeout: 2000 });
      assert.equal(await video.isDisabled(), true);
      // the page draws the stored state after a round trip to the worker
      await page.waitForFunction(() => /node agent\/offview\.mjs install/.test(document.querySelector('#agent-bridge').innerText), null, { timeout: 5000 });
    }
    const id = await page.evaluate(async data => {
      const db = await import('./db.js');
      return db.importDump(await db.openDB(), data);
    }, sample);
    await page.goto(url('viewer.html?session=' + id));
    await page.waitForFunction(() => window.__abx?.model && window.__abx.stage && !document.body.classList.contains('loading-tabs'));
    await page.locator('#log').focus();
    await page.keyboard.press(`${mod}+k`);
    await page.waitForSelector('#cmdk[open]');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('role')), 'combobox');
    await page.keyboard.press('Escape');
    const name = page.locator('#name');
    const before = await name.inputValue();
    await name.fill('Platform test');
    await name.press('Enter');
    await page.waitForFunction(() => document.title.startsWith('Platform test'));
    await page.locator('#log').focus();
    await page.keyboard.press(`${mod}+z`);
    await page.waitForFunction(old => document.querySelector('#name').value === old, before);
    const restored = await page.evaluate(async id => {
      const db = await import('./db.js');
      return (await db.get(await db.openDB(), 'sessions', id)).name;
    }, id);
    assert.equal(restored, before);
  });
}
