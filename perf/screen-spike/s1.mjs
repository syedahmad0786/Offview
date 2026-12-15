import { chromium } from 'playwright';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const ext = fileURLToPath(new URL('./ext', import.meta.url));
const src = process.argv[2] || 'Entire screen';
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync('/tmp/sp-'), { channel: 'chromium', headless: false, viewport: null,
  env: { ...process.env, DISPLAY: process.env.D || ':21' },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--use-fake-ui-for-media-stream', `--auto-select-desktop-capture-source=${src}`, '--window-size=1200,800', '--enable-experimental-web-platform-features'] });
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const id = sw.url().split('/')[2];
const p = await ctx.newPage();
await p.goto(`chrome-extension://${id}/cap.html`);
const out = {};
// A: getDisplayMedia from an extension page
const pr = p.evaluate(() => gdm({ video: { frameRate: 10 }, audio: false, selfBrowserSurface: 'exclude', surfaceSwitching: 'include', monitorTypeSurfaces: 'include' }));
await p.click('#go'); out.gdm = await pr;
console.log("A", JSON.stringify(out.gdm)); await p.evaluate(() => window.stream && stream.getTracks().forEach((t) => t.stop()));
// B: chooseDesktopMedia from SW without tab
out.swNoTab = await sw.evaluate(() => Promise.race([choose(['screen', 'window']), new Promise((r) => setTimeout(() => r('timeout'), 5000))]));
// C: from SW with the extension page's tab
const tabId = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url.includes('cap.html')).id);
out.swTab = await sw.evaluate((t) => Promise.race([choose(['screen', 'window'], t), new Promise((r) => setTimeout(() => r('timeout'), 5000))]), tabId);
if (out.swTab.id) out.gumInTab = await p.evaluate((i) => gum(i), out.swTab.id);
// D: from SW without tab, used in offscreen
out.off = await sw.evaluate(() => makeOffscreen());
const swNoTab2 = await sw.evaluate(() => Promise.race([choose(['screen', 'window']), new Promise((r) => setTimeout(() => r('timeout'), 5000))]));
await new Promise((r) => setTimeout(r, 1000));
const offPage = ctx.pages().find((x) => x.url().includes('off.html'));
out.offVisibleAsPage = !!offPage;
// E: chooseDesktopMedia from the page itself (no gesture), gum there
out.pageChoose = await p.evaluate(() => new Promise((r) => { chrome.desktopCapture.chooseDesktopMedia(['screen', 'window'], (id) => r({ id, err: chrome.runtime.lastError && chrome.runtime.lastError.message })); setTimeout(() => r('timeout'), 5000); }));
if (out.pageChoose.id) out.pageGum = await p.evaluate((i) => gum(i), out.pageChoose.id);
if (swNoTab2 && swNoTab2.id) {
  // try in offscreen through a worker target: evaluate via the SW messaging is complex; use chrome.runtime in off.html? use CDP targets
  const targets = ctx.backgroundPages();
  out.swNoTab2 = swNoTab2;
}
console.log(JSON.stringify(out, null, 1));
await ctx.close();
