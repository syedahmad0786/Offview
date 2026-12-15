import { chromium } from 'playwright';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const ext = fileURLToPath(new URL('./ext', import.meta.url));
const src = process.argv[2] || 'Static notes';
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync('/tmp/sp-'), { channel: 'chromium', headless: false, viewport: null,
  env: { ...process.env, DISPLAY: process.env.D || ':21' },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--use-fake-ui-for-media-stream', `--auto-select-desktop-capture-source=${src}`, '--window-size=1200,800'] });
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const id = sw.url().split('/')[2];
const p = await ctx.newPage();
await p.goto(`chrome-extension://${id}/cap.html`);
const out = {};
out.pageChoose = await Promise.race([p.evaluate(() => new Promise((r) => { chrome.desktopCapture.chooseDesktopMedia(['screen', 'window'], (id, o) => r({ id, o, err: chrome.runtime.lastError && chrome.runtime.lastError.message })); })), new Promise(r=>setTimeout(()=>r('TIMEOUT'),8000))]); console.log('pageChoose', JSON.stringify(out.pageChoose).slice(0,400));
out.off = await Promise.race([sw.evaluate(() => makeOffscreen()), new Promise(r=>setTimeout(()=>r('TIMEOUT'),8000))]); console.log('off', JSON.stringify(out.off).slice(0,400));
out.inOffscreen = await Promise.race([p.evaluate((i) => chrome.runtime.sendMessage({ gum: i }), out.pageChoose.id), new Promise(r=>setTimeout(()=>r('TIMEOUT'),8000))]); console.log('inOffscreen', JSON.stringify(out.inOffscreen).slice(0,400));
const pc2 = await p.evaluate(() => new Promise((r) => { chrome.desktopCapture.chooseDesktopMedia(['screen', 'window'], (id) => r(id)); }));
out.inPage = await Promise.race([p.evaluate((i) => gum(i), pc2), new Promise(r=>setTimeout(()=>r('TIMEOUT'),8000))]); console.log('inPage', JSON.stringify(out.inPage).slice(0,400));
const pr = p.evaluate(() => gdm({ video: true, audio: false }));
await p.click('#go'); out.gdm = await pr;
console.log(JSON.stringify(out, (k, v) => (k === 'caps' ? undefined : v), 1));
await ctx.close();
