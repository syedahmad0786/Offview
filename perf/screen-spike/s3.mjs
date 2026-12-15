// Encode matrix: node s3.mjs <display> <source> <secs> <json-configs>
import { chromium } from 'playwright';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
const [disp, src, secs, cfgs, tag] = [process.argv[2], process.argv[3], +process.argv[4], JSON.parse(process.argv[5]), process.argv[6] || 'x'];
const ext = fileURLToPath(new URL('./ext', import.meta.url));
const prof = fs.mkdtempSync('/tmp/sp-');
const ctx = await chromium.launchPersistentContext(prof, { channel: 'chromium', headless: false, viewport: null,
  env: { ...process.env, DISPLAY: disp },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--use-fake-ui-for-media-stream', `--auto-select-desktop-capture-source=${src}`, '--window-size=900,600', '--window-position=1500,1500'] });
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const id = sw.url().split('/')[2];
const p = await ctx.newPage();
await p.goto(`chrome-extension://${id}/cap.html`);
const cpu = () => { try { return execSync(`ps -o cputimes= -p $(pgrep -d, -f "${prof}")`).toString().trim().split(/\s+/).reduce((a, x) => a + +x, 0); } catch { return 0; } };
const sid = await p.evaluate(() => new Promise((r) => chrome.desktopCapture.chooseDesktopMedia(['screen', 'window'], r)));
console.log('track', JSON.stringify((await p.evaluate((i) => gum(i), sid)).settings));
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(`out/${tag}-ref.png`, Buffer.from((await p.evaluate(() => grab())).split(',')[1], 'base64'));
for (const c of cfgs) {
  const c0 = cpu();
  const r = await p.evaluate((o) => encodeRun(o), { seconds: secs, ...c });
  const c1 = cpu();
  r.cpuPct = Math.round((c1 - c0) / r.seconds * 100);
  if (!r.err && r.frames) {
    const n = r.frames - 1;
    const d = await p.evaluate((i) => decodeAt(i), n);
    r.seekLastMs = Math.round(d.ms); r.seekDecoded = d.decoded;
    const name = `out/${tag}-${(c.codec || 'vp9').slice(0, 4)}-${c.bitrate}-${c.fps}-${c.maxW || 0}.png`;
    fs.writeFileSync(name, Buffer.from(d.url.split(',')[1], 'base64')); r.png = name;
    const mem = await p.evaluate(() => performance.memory && performance.memory.usedJSHeapSize);
    r.heapMB = Math.round(mem / 1e6);
  }
  console.log(JSON.stringify(r));
}
await ctx.close();
