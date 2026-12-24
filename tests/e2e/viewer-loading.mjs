import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { root } from './export-lib.mjs';
import { blurOn } from './blur-on.mjs';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-viewer-loading-'));
const ext = path.resolve(process.env.ABX_TEST_EXTENSION || path.join(root, 'extension'));
const out = process.argv[2];
if (out) fs.mkdirSync(out, { recursive: true });
let ctx;
try {
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: null,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = `chrome-extension://${new URL(sw.url()).host}`;
  const page = ctx.pages()[0];
  await page.goto(`${origin}/settings.html`);
  await blurOn(page);
  await page.evaluate(async () => {
    const { openDB, txDone } = await import('/db.js');
    const db = await openDB();
    const tx = db.transaction(['sessions', 'tabs', 'steps', 'chunks', 'chunks2'], 'readwrite');
    const elem = (id, tagName, childNodes) => ({ id, type: 2, tagName, attributes: {}, childNodes });
    for (const id of ['broken', 'progressive']) {
      const broken = id === 'broken';
      tx.objectStore('sessions').put({ id, name: broken ? 'Playable fallback' : 'Progressive viewer', startedAt: 1 });
      for (const [tabId, start, host, title] of [
        [1, 10000, 'primary.example.test', 'Primary workspace'],
        [2, 100, 'wattleberry.example.test', 'Account: zirconquill@example.test'],
        [3, 500, 'legacy.example.test', 'Legacy workspace'],
      ]) {
        const url = `https://${host}/`;
        // Tab 3 deliberately has no registry row. Chunk metadata alone must suffice.
        if (tabId !== 3) tx.objectStore('tabs').put({ sessionId: id, tabId, url, title });
        const events = [{ type: 4, timestamp: start, data: { href: url, width: 640, height: 400 } }];
        if (!broken || tabId !== 1) {
          const body = elem(4, 'body', [elem(5, 'p', [{ id: 6, type: 3, textContent: title.split(':')[0] }])]);
          const node = { id: 1, type: 0, childNodes: [elem(2, 'html', [elem(3, 'head', []), body])] };
          events.push({ type: 2, timestamp: start + 10, data: { node, initialOffset: { left: 0, top: 0 } } });
          events.push({ type: 3, timestamp: 18000, data: { source: 3, id: 1, x: 0, y: 0 } });
        }
        const rec = { sessionId: id, tabId, pageId: `${id}-${tabId}`, seq: 0, t0: start, t1: events.at(-1).timestamp };
        if (tabId === 3) tx.objectStore('chunks').add({ ...rec, events });
        else tx.objectStore('chunks2').put({ ...rec, json: JSON.stringify(events) });
      }
      tx.objectStore('steps').add({ sessionId: id, tabId: 1, ts: broken ? 200 : 13000, kind: 'click', label: 'First action' });
      tx.objectStore('steps').add({ sessionId: id, tabId: 3, ts: broken ? 1400 : 15000, kind: 'click', label: 'Other action' });
    }
    await txDone(tx);
    db.close();
  });
  await page.addInitScript(() => {
    if (!location.pathname.endsWith('/viewer.html')) return;
    const hold = new URLSearchParams(location.search).has('hold');
    const probe = window.__loadingProbe = { chunkReads: [], tickCount: 0, tickFrames: new Set(), timelineObservers: 0 };
    const original = IDBIndex.prototype.getAll;
    const onsuccess = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess');
    IDBIndex.prototype.getAll = function (...args) {
      const req = original.apply(this, args);
      if (this.objectStore.name === 'chunks2') req.addEventListener('success', () => {
        probe.chunkReads.push({ index: this.name, tabs: req.result.map((row) => row.tabId) });
      });
      if (hold && this.objectStore.name === 'blobs') {
        Object.defineProperty(req, 'onsuccess', {
          set(fn) {
            onsuccess.set.call(this, (e) => {
              probe.release = () => { probe.release = null; fn.call(this, e); };
            });
          },
        });
      }
      return req;
    };
    const raf = window.requestAnimationFrame, cancel = window.cancelAnimationFrame;
    window.requestAnimationFrame = (fn) => {
      if (fn.name !== 'tick') return raf(fn);
      const id = raf((now) => { probe.tickFrames.delete(id); probe.tickCount++; fn(now); });
      probe.tickFrames.add(id);
      return id;
    };
    window.cancelAnimationFrame = (id) => { probe.tickFrames.delete(id); cancel(id); };
    const RO = window.ResizeObserver;
    window.ResizeObserver = class extends RO {
      observe(target, opts) {
        if (target.id === 'tlView' && !this.timeline) { this.timeline = true; probe.timelineObservers++; }
        return super.observe(target, opts);
      }
      disconnect() {
        if (this.timeline) { this.timeline = false; probe.timelineObservers--; }
        return super.disconnect();
      }
    };
  });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const open = async (query) => {
    errors.length = 0;
    await page.goto(`${origin}/viewer.html?session=${query}`);
  };
  const held = () => page.waitForFunction(() => !!window.__loadingProbe.release, null, { timeout: 8000 });
  const full = () => page.waitForFunction(() => window.__abx?.model?.tabs.length === 3, null, { timeout: 8000 });

  await test('viewer progressive loading with real IndexedDB', async (t) => {
    await t.test('a nonplayable first-action chunk falls back to the first playable tab', async () => {
      await open('broken');
      await page.waitForFunction(() => window.__abx?.stage?.mainId != null || document.body.classList.contains('no-model'), null, { timeout: 8000 });
      const actual = await page.evaluate(() => ({
        tabs: window.__abx.model.tabs.map((tab) => tab.tabId),
        main: window.__abx.stage?.mainId ?? null,
        empty: document.body.classList.contains('no-model'),
      }));
      assert.deepEqual(actual, { tabs: [2, 3], main: 2, empty: false });
      assert.deepEqual(errors, []);
      if (out) await page.screenshot({ path: path.join(out, 'viewer-playable-fallback.png') });
    });

    await t.test('the final clock keeps a 2.5 s deep link relative to the complete start', async () => {
      await open('progressive&t=2500&hold');
      await held();
      assert.equal(await page.evaluate(() => window.__abx.T - window.__abx.model.start), 2500);
      await page.evaluate(() => window.__loadingProbe.release());
      await full();
      const times = await page.evaluate(() => ({ start: window.__abx.model.start, clock: window.__abx.T, relative: window.__abx.T - window.__abx.model.start }));
      assert.deepEqual(times, { start: 100, clock: 2600, relative: 2500 });
      await page.waitForFunction(() => window.__abx.stage.mainId === 2, null, { timeout: 8000 });
      assert.deepEqual(errors, []);
      if (out) await page.screenshot({ path: path.join(out, 'viewer-progressive-deep-link.png') });
    });

    await t.test('the deferred index reads only remaining modern chunks and retains the legacy lane', async () => {
      await open('progressive&hold');
      await held();
      await page.evaluate(() => window.__loadingProbe.release());
      await full();
      const trace = await page.evaluate(() => window.__loadingProbe.chunkReads);
      assert.deepEqual(trace.filter((q) => q.tabs.length), [{ index: 'tab', tabs: [1] }, { index: 'tab', tabs: [2] }]);
      assert.ok(trace.every((q) => q.index === 'tab'), JSON.stringify(trace));
    });

    await t.test('seeking before the full read overrides the pending deep link', async () => {
      await open('progressive&t=2500&hold');
      await held();
      await page.keyboard.press('Home');
      assert.equal(await page.evaluate(() => window.__abx.T), 10000);
      await page.evaluate(() => window.__loadingProbe.release());
      await full();
      assert.equal(await page.evaluate(() => window.__abx.T), 10000);
    });

    await t.test('existing scanners and learned names receive both full-model dictionaries', async () => {
      await open('progressive&hold');
      await held();
      await page.waitForFunction(() => window.__abx.blurs.has(1));
      await page.evaluate(() => {
        const { selfTerms, siteWords, knownNames, blurs } = window.__abx;
        const blur = blurs.get(1), setOptions = blur.setOptions;
        const iframe = window.__abx.stage.tiles.get(1).r.iframe;
        knownNames.add('Wattleberry');
        selfTerms.add('previousidentifier');
        const dict = window.__loadingProbe.dict = { selfTerms, siteWords, knownNames, blur, iframe };
        blur.setOptions = (opts) => {
          dict.before = blur.stats.texts;
          dict.matches = ['Wattleberry', 'zirconquill'].map((term) => window.ABX.detect.findAll(term, opts).map((m) => m.kind));
          setOptions(opts);
        };
        window.__loadingProbe.release();
      });
      await full();
      await page.waitForFunction(() => {
        const d = window.__loadingProbe.dict;
        return d.blur.stats.texts > d.before;
      });
      const dict = await page.evaluate(() => {
        const s = window.__abx, d = window.__loadingProbe.dict;
        return { same: s.selfTerms === d.selfTerms && s.siteWords === d.siteWords && s.knownNames === d.knownNames && s.blurs.get(1) === d.blur && s.stage.tiles.get(1).r.iframe === d.iframe,
          learned: s.selfTerms.has('previousidentifier') && s.knownNames.has('Wattleberry'),
          site: s.siteWords.has('wattleberry'), self: s.selfTerms.has('zirconquill'), matches: d.matches, rescanned: d.blur.stats.texts > d.before };
      });
      assert.deepEqual(errors, []);
      assert.deepEqual(dict, { same: true, learned: true, site: true, self: true, matches: [[], ['handle']], rescanned: true });
    });

    await t.test('dropping a page replayer before its first frame leaves no deferred snapshot error', async () => {
      await open('progressive');
      await full();
      const detached = await page.evaluate(async () => {
        const { defaultCreateReplayer } = await import('/stage/stage.js');
        const root = document.createElement('div');
        document.body.append(root);
        const player = defaultCreateReplayer(__abx.model.tabs[0], root, { offline: true });
        const iframe = player.iframe;
        player.pause();
        root.remove();
        await new Promise(resolve => setTimeout(resolve, 50));
        return iframe.contentWindow === null;
      });
      assert.equal(detached, true);
      assert.deepEqual(errors, []);
    });

    await t.test('pagehide cancels pending work and removes timeline listeners and its observer', async () => {
      await open('progressive&hold');
      await held();
      await page.click('#tlToggle');
      const cdp = await ctx.newCDPSession(page);
      const listeners = async (selector) => {
        const { result } = await cdp.send('Runtime.evaluate', { expression: `document.querySelector('${selector}')` });
        return (await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })).listeners.map((l) => l.type).sort();
      };
      try {
        assert.deepEqual(await listeners('#tlView'), ['click', 'keydown', 'pointercancel', 'pointerdown', 'pointerleave', 'pointermove', 'pointerup', 'wheel']);
        const before = await page.evaluate(() => {
          const lane = document.querySelector('.tl-lane[data-tab="1"]');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: r.x + r.width / 2 }));
          const queuedPreview = !document.querySelector('#tlPreview').hidden;
          const { tickCount, tickFrames, timelineObservers } = window.__loadingProbe;
          const pendingFrames = tickFrames.size;
          window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
          window.__loadingProbe.newIframes = 0;
          const monitor = new MutationObserver((records) => {
            for (const record of records) for (const node of record.addedNodes) {
              if (node.nodeType === 1) window.__loadingProbe.newIframes += node.matches('iframe') ? 1 : node.querySelectorAll('iframe').length;
            }
          });
          for (const id of ['#stage', '#tlPreview']) monitor.observe(document.querySelector(id), { childList: true, subtree: true });
          window.__loadingProbe.release();
          return { queuedPreview, tickCount, pendingFrames, timelineObservers };
        });
        assert.equal(before.queuedPreview, true);
        assert.equal(before.pendingFrames, 1);
        assert.equal(before.timelineObservers, 1);
        await page.waitForTimeout(600);
        const after = await page.evaluate(() => ({
          disposed: window.__abx.disposed,
          tickCount: window.__loadingProbe.tickCount,
          pendingFrames: window.__loadingProbe.tickFrames.size,
          timelineObservers: window.__loadingProbe.timelineObservers,
          newIframes: window.__loadingProbe.newIframes,
          iframes: document.querySelectorAll('#stage iframe, #tlPreview iframe').length,
          lanes: document.querySelector('#tlLanes').childElementCount,
        }));
        const remaining = [...await listeners('#tlView'), ...await listeners('#tlLabels')];
        assert.deepEqual({ ...after, remaining, errors }, { disposed: true, tickCount: before.tickCount, pendingFrames: 0, timelineObservers: 0, newIframes: 0, iframes: 0, lanes: 0, remaining: [], errors: [] });
      } finally { await cdp.detach(); }
    });
  });
} finally {
  await ctx?.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
