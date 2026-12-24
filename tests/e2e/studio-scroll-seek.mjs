import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { traceFixture } from '../trace-fixture.mjs';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { root } from './export-lib.mjs';
import { blurOn } from './blur-on.mjs';

const task = traceFixture();
const { startedAt } = task.session;
task.tabs.length = task.chunks.length = 1;
task.steps = task.steps.filter(s => s.tabId === 41 && s.kind === 'nav');
const { events } = task.chunks[0];
const html = events[1].data.node.childNodes[1], body = html.childNodes[1];
html.attributes.style = 'scroll-behavior:smooth';
body.attributes.style += ';height:2400px';
body.childNodes[0].childNodes[0].textContent = 'mail@example.invalid';
body.childNodes[1].attributes.style += ';background:#b66909';
body.childNodes.push({
  type: 2, id: 20, tagName: 'section',
  attributes: { style: 'position:fixed;top:90px;left:800px;width:320px;height:380px;overflow:auto;scroll-behavior:smooth;background:white' },
  childNodes: [{ type: 2, id: 21, tagName: 'div', attributes: { style: 'height:1200px;padding-top:240px' },
    childNodes: [{ type: 2, id: 22, tagName: 'div', attributes: { style: 'background:#009468;height:90px' }, childNodes: [] }] }],
});
const offsets = [[0, 0], [84, 128], [188, 240], [840, 396], [1051, 480]];
events.splice(2, 2, ...offsets.flatMap(([y, inner], i) => [1, 20].map(id => ({
  type: 3, timestamp: startedAt + 2400 + i * 500, data: { source: 3, id, x: 0, y: id === 1 ? y : inner },
}))));

const dir = await mkdtemp(path.join(os.tmpdir(), 'studio-scroll-'));
async function markerRows(page) {
  const { data } = await page.cdp.send('Page.captureScreenshot');
  const rgb = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', '-', '-vf', 'scale=640:400',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { input: Buffer.from(data, 'base64') });
  return [[182, 105, 9], [0, 148, 104]].map(([r, g, b]) => {
    for (let i = 0; i < rgb.length; i += 3) {
      if (Math.abs(rgb[i] - r) < 8 && Math.abs(rgb[i + 1] - g) < 8 && Math.abs(rgb[i + 2] - b) < 8) return Math.floor(i / 1920);
    }
    throw new Error('Missing replay marker');
  });
}

let ctx;
try {
  ctx = await nativeBrowser(path.join(dir, 'profile'), process.env.ABX_EXT || path.join(root, 'extension'), dir);
  const worker = await poll(async () => (await ctx.targets()).find(t => t.url === workerURL), 'worker');
  const origin = new URL('/', worker.url).href;
  const control = await ctx.page(origin + 'library.html');
  await poll(() => control.evaluate(() => document.readyState === 'complete' && !!chrome.runtime?.id), 'library');
  await blurOn(control);
  const id = await control.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, task);
  await ctx.target(origin + 'library.html?welcome=1'); // opens by itself after install and takes the front
  for (const hidden of [true, false]) {
    const page = await ctx.page(`${origin}viewer.html?session=${id}&t=300`);
    await page.activate();
    await poll(() => page.evaluate(() => !!window.__abx?.stage?.tileFor(41)?.r?.iframe.contentDocument
      .querySelector('[data-abx-blur="text"]')), 'masked replay');
    if (hidden) await control.activate();
    await poll(() => page.evaluate(h => document.hidden === h, hidden), 'visibility');
    const actual = [], bands = [];
    for (let i = 0; i < offsets.length; i++) {
      const point = await page.evaluate(i => {
        const s = window.__abx;
        s.T = s.model.session.startedAt + 2500 + i * 500;
        s.stage.seek(s.T, { exact: true });
        const d = s.stage.tileFor(41).r.iframe.contentDocument;
        const inner = d.querySelector('section');
        const mask = d.querySelector('[data-abx-blur="text"]');
        return [d.defaultView.scrollY, inner.scrollTop, mask?.getBoundingClientRect().top,
          inner.firstElementChild.getBoundingClientRect().top];
      }, i);
      actual.push(point);
      if (i < 2 && !hidden) bands.push(await markerRows(page));
    }
    assert.equal(await page.evaluate(() => document.hidden), hidden);
    assert.deepEqual(actual, offsets.map(([y, inner]) => [y, inner, 122 - y, 90 - inner]));
    if (!hidden) assert.ok(bands[0].every((y, i) => y > bands[1][i] + 10), 'both markers move in the screenshot');
    console.log(hidden ? 'inactive' : 'visible', actual, bands);
  }
} finally {
  await ctx?.close();
  await rm(dir, { recursive: true, force: true });
}
