// The control panel's quick options against the real chrome.storage: a change made while an earlier save is still
// being echoed back by storage.onChanged must not be undone or lost. Before the fix the echo of the first save
// replaced the panel's newer settings, so the Strict privacy switch flicked back off, and a third change made at
// that moment was saved without it.
// Usage: node tests/e2e/popup-settings-race.mjs
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-popup-race-'));
const ext = fileURLToPath(new URL('../../extension', import.meta.url));
const browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + JSON.stringify(detail).slice(0, 600) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  async function panel() {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 360, height: 600 });
    await page.goto(E('popup.html'));
    await page.waitForFunction(() => document.body.classList.contains('is-ready'));
    await page.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', strictPrivacy: false } }));
    await page.waitForFunction(() => document.querySelector('[data-q="balanced"]').getAttribute('aria-pressed') === 'true' && !document.querySelector('input[data-key="strictPrivacy"]').checked);
    return page;
  }
  const toggle = () => { const inp = document.querySelector('input[data-key="strictPrivacy"]'); inp.checked = !inp.checked; inp.dispatchEvent(new Event('change', { bubbles: true })); };

  // 1. two changes in a row: the switch never shows the older value again
  for (let round = 0; round < 5; round++) {
    const page = await panel();
    const seen = await page.evaluate(async (toggleSrc) => {
      const inp = document.querySelector('input[data-key="strictPrivacy"]');
      const samples = [];
      chrome.storage.onChanged.addListener(() => samples.push(inp.checked));
      document.querySelector('[data-q="full"]').click();
      (0, eval)('(' + toggleSrc + ')')();
      const end = performance.now() + 700;
      while (performance.now() < end) { samples.push(inp.checked); await new Promise((r) => setTimeout(r, 5)); }
      return { off: samples.filter((x) => !x).length, n: samples.length, stored: (await chrome.storage.local.get('abxSettings')).abxSettings };
    }, toggle.toString());
    check('round ' + (round + 1) + ': Strict privacy stays on after quality then strict in a row', seen.off === 0 && seen.stored.strictPrivacy === true && seen.stored.quality === 'full', seen);
    await page.close();
  }

  // 2. a third change made the moment the first save is echoed keeps the second one
  for (let round = 0; round < 5; round++) {
    const page = await panel();
    const out = await page.evaluate(async (toggleSrc) => {
      let third = false;
      chrome.storage.onChanged.addListener((changes) => {
        if (third || !changes.abxSettings) return;
        third = true;
        document.querySelector('[data-q="lite"]').click();
      });
      document.querySelector('[data-q="full"]').click();
      (0, eval)('(' + toggleSrc + ')')();
      await new Promise((r) => setTimeout(r, 700));
      return { stored: (await chrome.storage.local.get('abxSettings')).abxSettings, checked: document.querySelector('input[data-key="strictPrivacy"]').checked, lite: document.querySelector('[data-q="lite"]').getAttribute('aria-pressed') };
    }, toggle.toString());
    check('round ' + (round + 1) + ': a change made during the echo of an older save keeps Strict privacy on', out.stored.strictPrivacy === true && out.stored.quality === 'lite' && out.checked === true && out.lite === 'true', out);
    await page.close();
  }

  // 3. a change from another page (Settings) still reaches an open panel
  const page = await panel();
  const other = await browser.newPage();
  await other.goto(E('settings.html'));
  await other.evaluate(async () => {
    const cur = (await chrome.storage.local.get('abxSettings')).abxSettings;
    await chrome.storage.local.set({ abxSettings: { ...cur, strictPrivacy: true, quality: 'full' } });
  });
  const follows = await page.waitForFunction(() => document.querySelector('input[data-key="strictPrivacy"]').checked && document.querySelector('[data-q="full"]').getAttribute('aria-pressed') === 'true', null, { timeout: 5000 }).then(() => true, () => false);
  check('a change made in Settings shows in the open panel', follows);
  await page.evaluate((toggleSrc) => (0, eval)('(' + toggleSrc + ')')(), toggle.toString());
  await page.waitForTimeout(400);
  const after = await page.evaluate(async () => (await chrome.storage.local.get('abxSettings')).abxSettings);
  check('and the panel\'s next change builds on it', after.strictPrivacy === false && after.quality === 'full', after);

  // 4. Settings page: two switches flipped in the same moment are both saved
  for (let round = 0; round < 5; round++) {
    const st = await browser.newPage();
    await st.goto(E('settings.html'));
    await st.waitForSelector('input[data-key]');
    await st.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', strictPrivacy: false } }));
    await st.waitForTimeout(300);
    const res = await st.evaluate(async () => {
      const boxes = [...document.querySelectorAll('input[type="checkbox"][data-key]')].filter((i) => !i.disabled && !i.dataset.key.includes('.')).slice(0, 3);
      const want = {};
      for (const inp of boxes) { inp.checked = !inp.checked; want[inp.dataset.key] = inp.checked; inp.dispatchEvent(new Event('change', { bubbles: true })); }
      await new Promise((r) => setTimeout(r, 700));
      const stored = (await chrome.storage.local.get('abxSettings')).abxSettings;
      return { want, got: Object.fromEntries(Object.keys(want).map((k) => [k, stored[k]])), shown: Object.fromEntries(boxes.map((i) => [i.dataset.key, i.checked])) };
    });
    check('round ' + (round + 1) + ': Settings saves every switch flipped in the same moment', Object.keys(res.want).length >= 2 && JSON.stringify(res.want) === JSON.stringify(res.got) && JSON.stringify(res.want) === JSON.stringify(res.shown), res);
    await st.close();
  }
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'popup settings race: all checks passed');
process.exit(failed ? 1 : 0);
