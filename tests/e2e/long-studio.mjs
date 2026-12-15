import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { CHECKPOINT_MS, HOUR, START, TARGET, fixtureText, makeLongFixture } from '../../perf/long-fixture.mjs';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = mkdtempSync(join(tmpdir(), 'abx-long-studio-'));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1540,988', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
const failures = [];
const requests = [];
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href.slice(0, -1);
  await browser.route(/^https?:/, (route) => { requests.push(route.request().url()); return route.abort(); });
  const setup = await browser.newPage();
  await setup.goto(origin + '/settings.html');
  const fixture = makeLongFixture({ tabs: Number(process.env.ABX_LONG_TABS) || 8 });
  const inputSize = fixture.chunks.length;
  const stepCount = fixture.steps.length;
  const imported = await setup.evaluate(async (dump) => {
    const m = await import('/db.js');
    const db = await m.openDB();
    const started = performance.now();
    try {
      const id = await m.importDump(db, dump);
      return { id, ms: performance.now() - started, session: await m.get(db, 'sessions', id) };
    } finally { db.close(); }
  }, fixture);
  const at = START + TARGET;
  const range = await setup.evaluate(async ({ id, at }) => {
    const m = await import('/db.js');
    const db = await m.openDB();
    const started = performance.now();
    try {
      const index = await m.loadReplayIndex(db, await m.get(db, 'sessions', id));
      const result = await m.loadReplayWindow(db, index, { from: at, to: at + 20000, tabIds: [1] });
      return { pages: index.pages.length, reads: result.reads, bytes: result.bytes, ms: performance.now() - started,
        earliest: Math.min(...result.chunks.flatMap((c) => c.events.map((e) => e.timestamp))),
        snapshots: result.chunks.flatMap((c) => c.events).filter((e) => e.type === 2).map((e) => e.timestamp),
        tabIds: [...new Set(result.chunks.map((c) => c.tabId))] };
    } finally { db.close(); }
  }, { id: imported.id, at });
  assert.deepEqual(range.tabIds, [1]);
  assert.equal(range.earliest, START + 7 * HOUR);
  assert.deepEqual(range.snapshots, [START + 7 * HOUR + 1]);
  assert.ok(range.reads < CHECKPOINT_MS / 6000);
  console.log(JSON.stringify({ imported: { chunks: inputSize, steps: stepCount, ms: imported.ms, bytes: imported.session.bytesStored }, range }));
  if (process.env.ABX_LONG_STORAGE_ONLY === '1') process.exitCode = 0;
  else {
    const url = origin + '/viewer.html?session=' + encodeURIComponent(imported.id);
    const studio = await browser.newPage();
    studio.on('pageerror', (e) => failures.push(e.message));
    await studio.addInitScript(() => {
      window.replayReads = [];
      const get = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (query, ...rest) {
        if (this.objectStore.name === 'chunks2') {
          if (this.name !== 'pageTime') throw new Error('Studio attempted to load historical chunks');
          const request = get.call(this, query, ...rest);
          request.addEventListener('success', () => window.replayReads.push({ lower: query.lower[2], upper: query.upper[2], records: request.result.length }));
          return request;
        }
        return get.call(this, query, ...rest);
      };
    });
    const main = () => studio.frameLocator('.tile[data-tab="1"] iframe').locator('main');
    const start = performance.now();
    await studio.goto(url + '&t=' + TARGET);
    await main().getByText(fixtureText(1, TARGET), { exact: true }).waitFor({ timeout: 20000 });
    const openedMs = performance.now() - start;
    const firstReads = await studio.evaluate(() => window.replayReads);
    assert.ok(firstReads.length > 0);
    assert.ok(firstReads.every((r) => r.lower >= START + 7 * HOUR));
    assert.ok(firstReads.reduce((n, r) => n + r.records, 0) < inputSize / 10);
    assert.ok((await studio.locator('#log li[data-i]').count()) < 180, 'step log DOM is bounded');
    if (process.env.ABX_LONG_SCREENSHOT) await studio.screenshot({ path: process.env.ABX_LONG_SCREENSHOT.replace(/\.png$/, '-hour-seven.png') });
    await studio.locator('#log').evaluate((el) => { el.scrollTop = 0; });
    await studio.locator('#log [data-i="0"]').waitFor();
    await studio.locator('#log').focus();
    await studio.keyboard.press('ArrowDown');
    await studio.locator('#log [data-i="0"].kb').waitFor();
    await studio.locator('#stepSearch').fill('Card 2999 on board 1');
    await studio.locator('#log li[data-i]').getByText('Card 2999 on board 1', { exact: true }).click();
    const searchedOffset = 2999 * 6000;
    await main().getByText(fixtureText(1, searchedOffset), { exact: true }).waitFor();
    await studio.locator('#stepSearch').fill('');
    await studio.locator('#time').click();
    await studio.keyboard.press('Home');
    await main().getByText(fixtureText(1, 0), { exact: true }).waitFor();
    await studio.keyboard.press('End');
    await main().getByText(fixtureText(1, 8 * HOUR), { exact: true }).waitFor();
    assert.deepEqual(failures, []);
    const result = { openedMs, firstReads, logRows: await studio.locator('#log li[data-i]').count() };
    console.log(JSON.stringify({ studio: result }));
    if (process.env.ABX_LONG_SCREENSHOT) await studio.screenshot({ path: process.env.ABX_LONG_SCREENSHOT });
    if (process.env.ABX_LONG_RESULT) writeFileSync(process.env.ABX_LONG_RESULT, JSON.stringify({ imported: imported.ms, range, studio: result }, null, 2));
  }
  assert.deepEqual(requests, []);
} finally {
  await browser.close();
  rmSync(profile, { recursive: true, force: true });
}
