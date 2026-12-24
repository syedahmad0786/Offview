import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const colors = ['#124180', '#b33723', '#197636', '#6161b3', '#ac710b', '#2c798c', '#70411c', '#6a2395', '#b32763', '#60a27b', '#352336'];
const blocks = colors.map(c => `<section style="background:${c}">Field notes</section>`);
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Field guide</title><style>
    body{margin:0;color:white}section{height:719px}footer{height:250px}
    main{display:flex;flex-wrap:wrap;margin:0 32px}
    article{box-sizing:border-box;flex:0 0 100%;padding:10px}
    .gallery[data-arrangement="wide"] .tile{flex:0 0 16.666666%}
    @media(max-width:999px){.gallery[data-arrangement="wide"] .tile{flex:0 0 33.333333%}}
    aside{transition:padding-bottom .3s}main.ready aside{padding-bottom:100%}
  </style>${blocks.slice(0, 4).join('')}
    <main class="gallery" data-arrangement="wide">${'<article class="tile"><aside></aside></article>'.repeat(6)}</main>
    ${blocks.slice(4).join('')}<footer></footer>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'flex-layout', dumps: [], allowLoopback: true });
try {
  await b.settings.evaluate(() => chrome.storage.local.set({ abxSettings: { saveImages: true, openViewerOnStop: false } }));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const page = await b.ctx.page(url);
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1309, height: 818, deviceScaleFactor: 1, mobile: false });
  const tab = await b.settings.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u).id, url);
  await b.settings.activate();
  await poll(() => page.evaluate(() => document.hidden && document.querySelector('article')?.offsetWidth > 200), 'hidden gallery');
  const cli = (...args) => b.cli('--session-key', 'gallery', ...args, { timeout: 120000 });
  assert.equal((await cliHeld(b, 'gallery', cli, tab)).recording, true);
  await poll(async () => (await cli('health')).tabs.some(t => t.pageReady), 'recorded gallery');
  await page.evaluate(() => document.querySelector('main').classList.add('ready'));
  for (const [i, color] of colors.entries()) {
    assert.equal(await page.evaluate(i => {
      scrollTo(0, 719 * i);
      if (i) document.dispatchEvent(new Event('scroll'));
      return document.elementFromPoint(340, 400).style.backgroundColor;
    }, i), `rgb(${[1, 3, 5].map(j => parseInt(color.slice(j, j + 2), 16)).join(', ')})`);
    await wait(360);
  }
  const { walkthrough: job } = await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
  assert.equal(job.status, 'done', job.error?.message);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', job.video.path, '-vf', 'crop=2:2:364:352', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  const seen = [];
  for (let i = 0; i < pixels.length; i += 12) {
    const index = colors.findIndex(c => [0, 1, 2].every(j => Math.abs(pixels[i + j] - parseInt(c.slice(1 + j * 2, 3 + j * 2), 16)) < 20));
    if (index !== seen.at(-1)) seen.push(index);
  }
  assert.deepEqual(seen, colors.map((_, i) => i));
  console.log('Protected flex gallery: all ten scrolls visible across', pixels.length / 12, 'frames');
} finally {
  await b.close();
  server.close();
  await rm(b.dir, { recursive: true, force: true });
}
