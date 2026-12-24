import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);

const colors = ['#084177', '#b3460f', '#6e18cb', '#20784a', '#a92358'];
const labels = ['Overview', 'Documents', 'Resources', 'Schedule', 'Projects'];
const row = i => `<section style="background:${colors[i]}"><h2>${labels[i]}</h2>
  <p style="color:#ff00ff">reader@example.invalid</p></section>`;
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(String.raw`<!doctype html><style>
    body,h2,p{margin:0} body{font:40px system-ui;color:white}
    header{display:none;position:sticky;z-index:2;background:#013456}
    main{display:flex;flex-direction:column;gap:48px}
    article{flex:1;display:grid;height:1551px}
    aside{width:615px;height:2645px;background:white;position:relative}
    section{height:589px;text-align:center;padding-top:145px;box-sizing:border-box}
    .\!overflow-hidden{overflow:hidden!important}
    .top-\[48px\]{top:48px}
    .\!h-\[56px\]{height:56px!important}
    @media (min-width:1024px){
      .lg\:flex{display:flex}
      .lg\:row{flex-direction:row}
      .lg\:\!gap-1\.5{gap:6px!important}
      .lg\:grid-cols-\[repeat\(2\,minmax\(0\,1fr\)\)\]{grid-template-columns:repeat(2,minmax(0,1fr))}
      .lg\:sticky{position:sticky;top:0;height:480px}
    }
  </style>
  <header class="lg:flex top-[48px] !h-[56px]">Status</header>
  <main class="lg:row lg:!gap-1.5"><article class="lg:!gap-1.5 !overflow-hidden lg:grid-cols-[repeat(2,minmax(0,1fr))]">
    <div>${[0, 1, 2].map(row).join('')}</div><div>${[0, 1, 2].map(row).join('')}</div>
  </article><aside class="lg:sticky"></aside></main>
  <div style="height:216px"></div>${row(3)}${row(4)}<footer style="height:2329px"></footer>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'plain-responsive', dumps: [], allowLoopback: true });
try {
  await b.settings.evaluate(() => chrome.storage.local.set({ abxSettings: {
    recordCanvas: true, saveImages: true, openViewerOnStop: false, replayOffline: true,
  } }));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const page = await b.ctx.page(url);
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1309, height: 818, deviceScaleFactor: 1, mobile: false });
  const tab = await b.settings.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u).id, url);
  await b.settings.activate();
  await poll(() => page.evaluate(() => document.hidden && document.querySelector('main')?.offsetHeight === 1551), 'hidden desktop layout');
  const cli = (...args) => b.cli('--session-key', 'responsive', ...args, { timeout: 120000 });
  assert.equal((await cliHeld(b, 'responsive', cli, tab)).recording, true);
  await poll(async () => (await cli('health')).tabs.some(t => t.pageReady), 'recorded page');
  for (const [i, y] of [0, 589, 1178, 1767, 2356].entries()) {
    const shown = await page.evaluate(y => {
      scrollTo(0, y);
      if (y) document.dispatchEvent(new Event('scroll'));
      return [document.hidden, scrollY, document.documentElement.scrollHeight, document.elementFromPoint(180, 280)?.closest('section')?.querySelector('h2').textContent];
    }, y);
    assert.deepEqual(shown, [true, y, 5330, labels[i]]);
    await wait(450);
  }
  await cli('say', 'Reviewed the report.', '--kind', 'result');
  const { walkthrough: w } = await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
  assert.equal(w.status, 'done', w.error?.message);
  const map = JSON.parse(readFileSync(w.sidecar.path));
  assert.deepEqual(map.omitted, []);
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', w.video.path, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 256 << 20 });
  const stride = 1280 * 720 * 3;
  assert.equal(rgb.length / stride, map.frames);
  const shown = new Set();
  for (let base = 0; base < rgb.length; base += stride) {
    const at = base + (304 * 1280 + 155) * 3;
    const index = colors.findIndex(hex => [0, 1, 2].every(k => Math.abs(rgb[at + k] - parseInt(hex.slice(1 + 2 * k, 3 + 2 * k), 16)) < 14));
    if (index >= 0) {
      let ink = 0;
      for (let y = 115; y < 230; y++) for (let x = 70; x < 1200; x++) {
        const p = base + (y * 1280 + x) * 3;
        if (rgb[p] > 210 && rgb[p + 1] > 210 && rgb[p + 2] > 210 && (index >= 3 || x < 324)) ink++;
      }
      if (ink > 500) shown.add(index);
    }
    for (let p = base; p < base + stride; p += 3) if (rgb[p] > 190 && rgb[p + 1] < 68 && rgb[p + 2] > 190) assert.fail('masked address visible');
  }
  assert.deepEqual([...shown], [0, 1, 2, 3, 4]);
  console.log('PASS protected responsive desktop layout, five readable scroll positions and masked contact text');
} finally {
  await b.close();
  server.close();
  rmSync(b.dir, { recursive: true, force: true });
}
