// The picture the welcome page shows for the bundled sample: the Task view with the sample at 0:30, when the main
// agent and both subagents each work in a tab, as a JPEG. Taken in the extension itself, after one press on the
// welcome page, so it is what a person sees (a recording opened from a file over http is blurred by other rules).
//   node samples/poster.mjs      (needs the repository's Playwright and Chromium, like task-sample.mjs)
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), ext = path.join(root, 'extension');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sample-poster-'));
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: null, colorScheme: 'dark', reducedMotion: 'reduce',
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1440,900'] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = new URL('/', sw.url()).href + 'library.html?welcome=1';
  const page = ctx.pages().find((p) => p.url() === url) || await ctx.waitForEvent('page', { predicate: (p) => p.url() === url, timeout: 15000 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('[data-act="sample-open"]').click();
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });
  await page.evaluate(() => { const a = window.__abx, m = a.model; a.T = m.start + 30000; a.stage.seek(a.T); });
  await page.waitForTimeout(2500);
  const out = path.join(ext, 'samples', 'sample-poster.jpg');
  const box = await page.locator('section.stage').boundingBox();
  await page.locator('section.stage').screenshot({ path: out, type: 'jpeg', quality: 70 });
  console.log(out, fs.statSync(out).size, 'bytes', Math.round(box.width) + ' x ' + Math.round(box.height));
} finally { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); }
