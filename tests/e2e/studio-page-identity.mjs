import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { traceFixture } from '../trace-fixture.mjs';
import { startExport, finishExport, root } from './export-lib.mjs';

const dump = traceFixture(), start = dump.session.startedAt;
const next = dump.chunks[1];
const url = 'https://summit.test/report';
const commit = 4306, ready = commit + 962;
dump.steps = [{ ts: start + commit, kind: 'nav', tabId: 41, url, verb: 'Went to', target: 'summit.test/report' }];
dump.tabs = [{ ...dump.tabs[0], title: 'Weekly report', url }];
dump.session.endedAt = start + 6900;
for (const [i, chunk] of dump.chunks.entries()) {
  chunk.tabId = 41;
  chunk.events = chunk.events.slice(0, 2);
  const [meta, full] = chunk.events;
  meta.timestamp = chunk.t0 = start + (i ? ready - 5 : 0);
  if (i) meta.data.href = url;
  full.timestamp = chunk.t1 = start + (i ? ready : 4);
  full.data.node.childNodes[1].childNodes[1].attributes.style = `margin:0;background:${i ? '#008044' : '#005bcd'};color:white`;
}
next.events.push({ type: 3, timestamp: next.t1 = dump.session.endedAt, data: { source: 3, id: 1, x: 0, y: 0 } });
const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-stage-'));
const ext = path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', viewport: null,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=1600,1000', '--host-resolver-rules=MAP * ~NOTFOUND'] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.addInitScript(() => { window.__abxExportInStudio = true; });
  const origin = new URL('/', worker.url()).href;
  await page.goto(origin + 'library.html');
  const id = await page.evaluate(async data => {
    const m = await import('/db.js'), db = await m.openDB();
    try { return await m.importDump(db, data); } finally { db.close(); }
  }, dump);
  const open = async ms => {
    await page.goto(`${origin}viewer.html?session=${id}&t=${ms}`);
    await page.bringToFront();
    await page.waitForSelector('.tile.is-main iframe', { state: 'attached' });
    await page.waitForFunction(() => window.__abx?.stage && document.querySelector('.st-head .nm'));
  };
  async function visible(at = 0) {
    const until = performance.now() + 10000;
    while (__abx.T < __abx.model.start + at) {
      if (performance.now() > until) throw new Error(`Studio did not reach ${at}`);
      await new Promise(requestAnimationFrame);
    }
    const get = sel => document.querySelector(sel);
    const frame = get('.tile.is-main iframe');
    return [get('.st-head .nm').innerText, get('.st-head .url').innerText,
      frame.checkVisibility({ visibilityProperty: true }) ? frame.contentDocument.querySelector('h1')?.innerText : null,
      get('.tile.is-main .tile-veil.show')?.innerText];
  }
  const venus = ['atlas.example', 'atlas.example/venus', 'Venus', undefined];
  // while the next page has no picture yet the stage says which one is coming; an excluded page is never named
  const gap = ['summit.test', '', null, 'Loading summit.test…'];
  const hidden = ['Page not shown', '', null, 'No recorded page at this moment'];
  const mars = ['summit.test', 'summit.test/report', 'Mars', undefined];
  for (const [ms, expected] of [[4000, venus], [4726, gap], [ready, mars], [ready - 1, gap], [4100, venus]]) {
    await open(ms);
    assert.deepEqual(await page.evaluate(visible, ms), expected, `Studio at ${ms}`);
  }
  await page.locator('#skip').evaluate(s => { if (s.checked) s.click(); });
  const playback = Promise.all([4650, 5600].map(ms => page.evaluate(visible, ms)));
  await page.click('#play');
  assert.deepEqual(await playback, [gap, mars], 'playing across the navigation');
  await page.click('#play');
  // Which page each picture of the exported video shows, by the colour both pages have there; null is neither.
  const exported = async () => {
    const t = await startExport(page, { kind: 'video', cut: 'full', camera: false, captions: true, fps: 15 });
    const { file, info } = await finishExport(page, tmp, t, { timeoutMs: 90000 });
    assert.equal(info?.status, 'done', info?.message);
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'crop=20:20:900:800,scale=1:1,format=rgb24', '-f', 'rawvideo', '-']);
    assert.equal(rgb.length, info.frames * 3);
    return Array.from({ length: info.frames }, (_, i) => {
      const [, g, b] = rgb.subarray(i * 3);
      return b - g > 60 ? 'Venus' : g - b > 40 ? 'Mars' : null;
    });
  };
  const matches = (seen, expected, what) => seen.forEach((source, i) => assert.equal(source, expected(i * 1000 / 15), `${what}: MP4 frame ${i}`));
  // over a short page change the last picture stays until the next page is there
  const frames = await exported();
  matches(frames, ms => ms < ready ? 'Venus' : 'Mars', 'page change');
  // but no picture of an excluded page is shown or held, whichever side of the page change it is on
  for (const [site, expected] of [['atlas.example', ms => ms < ready ? null : 'Mars'], ['summit.test', ms => ms < commit ? 'Venus' : null]]) {
    await page.evaluate(site => chrome.storage.local.set({ abxSettings: { exclusions: [site] } }), site);
    await open(site === 'atlas.example' ? 5800 : 4000);
    matches(await exported(), expected, site + ' excluded');
  }
  await page.evaluate(() => chrome.storage.local.set({ abxSettings: { exclusions: ['summit.test'] } }));
  await open(5800);
  assert.deepEqual(await page.evaluate(visible), hidden, 'excluded destination');
  await open(4726);
  assert.deepEqual(await page.evaluate(visible), hidden, 'excluded destination while it loaded');
  await open(4000);
  assert.deepEqual(await page.evaluate(visible), venus, 'earlier public document');
  console.log('Studio seeks, playback and', frames.length, 'MP4 frames matched the committed page and the page change; an excluded site is in no picture of the video, on either side of it.');
} finally {
  await ctx.close();
  await rm(tmp, { recursive: true, force: true });
}
