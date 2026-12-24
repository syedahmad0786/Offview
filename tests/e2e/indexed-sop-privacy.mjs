import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { START, makeLongFixture } from '../../perf/long-fixture.mjs';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'indexed-sop-'));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--auto-accept-this-tab-capture'],
});
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href.slice(0, -1);
  await browser.grantPermissions(['clipboard-read', 'clipboard-write']);
  await browser.addInitScript(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (query, count) {
      const request = getAll.apply(this, arguments);
      if (this.name !== 'chunks2' || (count !== 8 && count !== 32) || !Array.isArray(query?.lower)) return request;
      const [id, , seq] = query.lower;
      if (id === localStorage.getItem('measureSession')) {
        if (seq === undefined) {
          localStorage.setItem('scanCount', String(Number(localStorage.getItem('scanCount')) + 1));
          localStorage.setItem('visited', '[]');
        }
        request.addEventListener('success', () => {
          const keys = JSON.parse(localStorage.getItem('visited'));
          localStorage.setItem('visited', JSON.stringify(keys.concat(request.result.map(c => [c.sessionId, c.pageId, c.seq]))));
        });
      }
      if (id !== localStorage.getItem('raceSession') || seq !== 31) return request;
      localStorage.removeItem('raceSession');
      request.addEventListener('success', async event => {
        event.stopImmediatePropagation();
        const { compactSession, openDB } = await import('/db.js');
        const db = await openDB();
        try {
          const result = await compactSession(db, id);
          const packed = await new Promise((resolve, reject) => {
            const req = db.transaction('chunks2').objectStore('chunks2').get([id, 'board-1', 30]);
            req.onsuccess = () => resolve(req.result?.packed);
            req.onerror = () => reject(req.error);
          });
          localStorage.setItem('raceResult', JSON.stringify({ ...result, packed }));
        } finally {
          db.close();
          request.onsuccess(event);
        }
      }, { once: true });
      return request;
    };
  });
  const page = await browser.newPage();
  await page.goto(origin + '/settings.html');
  const dump = makeLongFixture({ tabs: 1, hours: 1, batchMs: 60000 });
  const late = START + 45 * 60000;
  const span = { type: 2, id: 70, tagName: 'span', attributes: { 'data-name': 'person' },
    childNodes: [{ type: 3, id: 71, textContent: 'Runa Pebblewick' }] };
  dump.chunks.find(c => c.t0 === late).events = [{ type: 3, timestamp: late, data: { source: 0,
    adds: [{ parentId: 4, nextId: null, node: span }], removes: [], attributes: [], texts: [] } }];
  const step = dump.steps.find(s => s.ts > late);
  step.target = 'Contact Runa Pebblewick';
  async function openScenario(suffix, screen = false) {
    dump.session.id = 'sop-compaction-' + suffix;
    dump.session.compactedAt = START;
    const source = suffix === 'chooser' ? { ...dump, steps: [], chunks: dump.chunks.map(c => c.t0 === late ? {
      ...c, events: [{ type: 3, timestamp: late, data: { source: 3, id: 1, x: 0, y: 100 } }],
    } : c) } : dump;
    const id = await page.evaluate(async ({ d, screen, late }) => {
      const { importDump, openDB, put } = await import('/db.js');
      const db = await openDB();
      try {
        const id = await importDump(db, d);
        if (screen) {
          const { openScreenDB, putLane } = await import('/screen/store.js');
          const { screenStep } = await import('/core/screen-steps.js');
          const laneDb = await openScreenDB();
          try {
            await putLane(laneDb, { sessionId: id, laneId: -1, label: 'Synthetic screen', surface: 'window',
              startedAt: late, endedAt: late + 10000, lastFrameAt: late + 10000, state: 'ended' });
          } finally { laneDb.close(); }
          await put(db, 'steps', { ...screenStep('marker', -1, 'Screen consent control', late + 200), sessionId: id });
        }
        return id;
      } finally { db.close(); }
    }, { d: source, screen, late });
    await page.goto(origin + '/viewer.html?session=' + encodeURIComponent(id));
    await page.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
    // an import opens with blur off and keeps no choice: the exports follow the switch in Studio
    assert.equal(await page.locator('#blur').getAttribute('aria-pressed'), 'false');
    await page.locator('#blur').click();
    assert.ok(await page.evaluate(ts => window.__abx.T < ts && !window.__abx.knownNames.has('Runa Pebblewick'), late));
    return id;
  }
  async function armCompactionRace(id) {
    await page.evaluate(id => {
      localStorage.removeItem('raceResult');
      localStorage.setItem('raceSession', id);
      localStorage.setItem('measureSession', id);
      localStorage.setItem('scanCount', '0');
    }, id);
  }
  function checkSop(sop, source) {
    const line = sop.split('\n').find(s => s.includes('Contact '));
    assert.ok(line, 'SOP has the late contact step');
    assert.doesNotMatch(sop, /Runa|Pebblewick/);
    assert.match(line, /Contact \\\[name\\\]/);
    assert.match(sop, /Card 1 on board 1/);
    console.log('PASS', source, 'masks a person marked at minute 45 before that page is viewed:', line);
  }
  async function checkCopy(button) {
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await page.locator(button).click();
    let sop = '';
    const deadline = Date.now() + 10000;
    while (!sop && Date.now() < deadline) {
      sop = await page.evaluate(() => navigator.clipboard.readText());
      if (!sop) await page.waitForTimeout(50);
    }
    checkSop(sop, button);
  }
  async function checkPacked() {
    const result = await page.evaluate(() => JSON.parse(localStorage.getItem('raceResult')));
    assert.ok(result?.recordsAfter < result?.recordsBefore);
    assert.deepEqual(result.packed, [30, 59], 'the unread minute-45 label moved behind the SOP cursor at 39');
    const { scans, visited, actual } = await page.evaluate(async () => {
      const { openDB } = await import('/db.js');
      const db = await openDB();
      try {
        const id = localStorage.getItem('measureSession');
        const actual = await new Promise((resolve, reject) => {
          const r = db.transaction('chunks2').objectStore('chunks2').index('session').getAllKeys(id);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        return { scans: localStorage.getItem('scanCount'), visited: JSON.parse(localStorage.getItem('visited')), actual };
      } finally { db.close(); }
    });
    assert.equal(scans, '2', 'one fresh scan after the compaction commit');
    assert.deepEqual(visited, actual, 'the accepted scan visited every compacted chunk in order');
  }
  await armCompactionRace(await openScenario('chooser'));
  await page.locator('#export').click();
  await page.locator('#insExport[data-open]').waitFor();
  await page.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
  assert.ok(await page.locator('[data-scene-tab]').isChecked(), 'the chooser retry finds the scroll moved behind its first cursor');
  await checkPacked();
  await page.locator('[data-close]').click();
  console.log('PASS The chooser rescans after compaction and selects the scroll-only tab');
  await armCompactionRace(await openScenario('toolbar'));
  await checkCopy('#copySop');
  await checkPacked();
  const dialogId = await openScenario('dialog');
  await page.locator('#export').click();
  await page.locator('[data-kind="sop"]').click();
  await armCompactionRace(dialogId);
  await checkCopy('[data-copy]');
  await checkPacked();
  const zipId = await openScenario('zip');
  await page.locator('#export').click();
  await page.locator('[data-kind="sop"]').click();
  await page.locator('[data-opt="shots"]').uncheck();
  await armCompactionRace(zipId);
  const dl = page.waitForEvent('download', { timeout: 60000 });
  await page.locator('[data-go]').click();
  checkSop(execFileSync('unzip', ['-p', await (await dl).path(), 'sop.md'], { encoding: 'utf8' }), 'ZIP sop.md');
  await checkPacked();
  await openScenario('copy-consent', true);
  await page.locator('#export').click();
  await page.locator('[data-kind="sop"]').click();
  const { before, after } = await page.evaluate(async () => {
    await navigator.clipboard.writeText('');
    const copy = () => document.querySelector('[data-copy]').onclick();
    const toggle = (id) => document.querySelector(id).click();
    const pending = copy();
    toggle('#xdScreen');
    toggle('#xdBlur');
    await pending;
    const before = await navigator.clipboard.readText();
    await copy();
    return { before, after: await navigator.clipboard.readText() };
  });
  assert.doesNotMatch(before, /Screen consent control|Runa Pebblewick/);
  checkSop(before, 'Copy text at default consent');
  assert.match(after, /Screen consent control/);
  assert.match(after, /Runa Pebblewick/);
  console.log('PASS Copy text uses click-time screen consent and redaction settings');
} finally {
  await browser.close();
  await rm(profile, { recursive: true, force: true });
}
