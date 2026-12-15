import { chromium } from 'playwright';
import { memSampler } from '../../tests/e2e/export-lib.mjs';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const ext = fileURLToPath(new URL('./ext', import.meta.url));
const variants = JSON.parse(process.argv[2]);
for (const [name, o] of variants) {
  const prof = fs.mkdtempSync('/tmp/sp-');
  const ctx = await chromium.launchPersistentContext(prof, { channel: 'chromium', headless: false, viewport: null, env: { ...process.env, DISPLAY: ':21' },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--window-position=2900,1500', '--window-size=900,600'] });
  const m = memSampler(prof);
  const ex = () => Math.round((m.take().by['renderer-ext'] || {}).max || 0);
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const p = await ctx.newPage(); await p.goto(`chrome-extension://${sw.url().split('/')[2]}/cap.html`);
  const sid = await p.evaluate(() => new Promise((r) => chrome.desktopCapture.chooseDesktopMedia(['screen'], r)));
  await p.evaluate((i) => gum(i), sid);
  const before = ex();
  const e = p.evaluate((o) => encodeRun(Object.assign({ codec: 'avc1.640033', bitrate: 1800000, fps: 10, seconds: 20, keyEveryMs: 10000 }, o)), o);
  let peak = 0; for (let i = 0; i < 9; i++) { await new Promise(r => setTimeout(r, 2000)); peak = Math.max(peak, ex()); }
  const r = await e;
  console.log(name.padEnd(22), r.fmt, 'before', before, 'peak', peak, 'gateMs', r.gateMsAvg, 'frames', r.frames);
  await ctx.close();
}
