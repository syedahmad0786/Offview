import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { START, makeLongFixture } from '../../perf/long-fixture.mjs';

const at = seconds => START + seconds * 1000;
function recording(seconds) {
  const dump = makeLongFixture({ tabs: 2, hours: 0 });
  dump.session.endedAt = at(seconds);
  const chat = s => ({ kind: 'chat', role: 'agent', src: 'aside', intent: 'action', ts: at(s), text: `Update ${s}` });
  const click = (s, tabId) => ({ kind: 'click', tabId, ts: at(s), target: `Board ${tabId}`, verb: 'Clicked' });
  dump.steps.push(chat(1589), click(1660, 2), chat(1690), click(1700, 1));
  const change = (s, value) => ({ type: 3, timestamp: at(s), data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 6, value }] } });
  for (const chunk of dump.chunks) {
    chunk.events.push(change(1682, `Saved board ${chunk.tabId}`), change(1797, 'Last change'));
    chunk.t1 = at(1797);
  }
  if (seconds > 1830) {
    const page = makeLongFixture({ tabs: 1, hours: 0 }).chunks[0];
    page.pageId = 'replacement';
    page.t0 = page.events[0].timestamp = at(1804);
    page.events[1].timestamp = page.t0 + 1;
    page.events.push(change(1805, 'Replacement'), change(1812, 'Last change'));
    page.t1 = at(1812);
    dump.chunks.push(page);
    const silent = structuredClone(page);
    silent.pageId = 'silent';
    silent.t0 = silent.events[0].timestamp = at(1817);
    silent.events[1].timestamp = silent.t0 + 1;
    silent.t1 = at(1825);
    silent.events.splice(2, 2, { type: 3, timestamp: silent.t1, data: { source: 4, width: 1200, height: 800 } });
    dump.chunks.push(silent);
    dump.steps.push({ kind: 'gap', tabId: 1, reason: 'not_attached', ts: at(1797), from: at(1797), to: at(1830) },
      { kind: 'gap', tabId: null, reason: 'no_task_tabs', ts: at(1807), from: at(1807), to: at(1809) },
      { kind: 'close', tabId: 1, ts: at(2868) });
  }
  return dump;
}

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = mkdtempSync(join(tmpdir(), 'abx-indexed-task-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + 'settings.html');
  for (const seconds of [1799, 1800, 14585]) {
    const id = await page.evaluate(async dump => {
      const m = await import('/db.js');
      const db = await m.openDB();
      try { return await m.importDump(db, dump); } finally { db.close(); }
    }, recording(seconds));
    const open = async (s, pin = '') => {
      await page.goto(`${origin}viewer.html?session=${encodeURIComponent(id)}&t=${s * 1000}${pin}`);
      await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
      assert.equal(await page.evaluate(() => !!window.__abx.replay), seconds >= 1800);
    };
    const board = async (tab, text) => {
      const tile = page.locator(`.tile.is-main[data-tab="${tab}"]`);
      await tile.frameLocator('iframe').getByText(text, { exact: true }).waitFor({ timeout: 5000 });
      assert.ok(await tile.isVisible(), `${seconds}s: Director hid tab ${tab}`);
    };
    await open(1683);
    await board(2, 'Saved board 2');
    await open(1678);
    await page.keyboard.press('ArrowRight');
    await board(2, 'Saved board 2');
    await open(1691);
    await page.locator('.aside-page:not([hidden])').waitFor();
    await open(1702);
    await board(1, 'Saved board 1');
    if (seconds > 1830) {
      for (const s of [1799, 1806, 1808, 1811, 1815, 1820, 2869]) {
        await open(s, '&tab=1');
        const veil = page.locator('.tile[data-tab="1"] .tile-veil.show');
        await veil.waitFor({ timeout: 5000 });
        if (s === 1806 || s === 1811) {
          await board(1, 'Replacement');
          assert.match(await veil.innerText(), /saved page changes/i);
          assert.ok((await veil.boundingBox()).height < 80);
        } else {
          assert.match(await veil.innerText(), s === 2869 ? /Tab closed/ : /Recorder not attached|Recording gap|No task tabs/);
          assert.ok((await veil.boundingBox()).height > 80);
        }
      }
    }
    console.log(`PASS ${seconds}s: task playback, cold open and window crossing`);
  }
  assert.deepEqual(errors, []);
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
