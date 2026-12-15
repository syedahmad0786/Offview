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
      frame.checkVisibility({ visibilityProperty: true }) ? frame.contentDocument.querySelector('h1')?.innerText : null];
  }
  const venus = ['atlas.example', 'atlas.example/venus', 'Venus'];
  const gap = ['Page not shown', '', null];
  const mars = ['summit.test', 'summit.test/report', 'Mars'];
  for (const [ms, expected] of [[4000, venus], [4726, gap], [ready, mars], [ready - 1, gap], [4100, venus]]) {
    await open(ms);
    assert.deepEqual(await page.evaluate(visible, ms), expected, `Studio at ${ms}`);
  }
  await page.locator('#skip').evaluate(s => { if (s.checked) s.click(); });
  const playback = Promise.all([4650, 5600].map(ms => page.evaluate(visible, ms)));
  await page.click('#play');
  assert.deepEqual(await playback, [gap, mars], 'playing across the navigation');
  await page.click('#play');
  const t = await startExport(page, { kind: 'video', cut: 'full', camera: false, captions: true, fps: 15 });
  const { file, info } = await finishExport(page, tmp, t, { timeoutMs: 90000 });
  assert.equal(info?.status, 'done');
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'crop=20:20:900:800,scale=1:1,format=rgb24', '-f', 'rawvideo', '-']);
  assert.equal(rgb.length, info.frames * 3);
  for (let i = 0; i < info.frames; i++) {
    const [, g, b] = rgb.subarray(i * 3);
    const source = b - g > 60 ? 'Venus' : g - b > 40 ? 'Mars' : null;
    const ms = i * 1000 / 15;
    assert.equal(source, ms < commit ? 'Venus' : ms < ready ? null : 'Mars', `MP4 frame ${i}`);
  }
  await page.evaluate(() => chrome.storage.local.set({ abxSettings: { exclusions: ['summit.test'] } }));
  await open(5800);
  assert.deepEqual(await page.evaluate(visible), gap, 'excluded destination');
  await open(4000);
  assert.deepEqual(await page.evaluate(visible), venus, 'earlier public document');
  console.log('Studio seeks, playback and', info.frames, 'MP4 frames matched the committed page and loading gap.');
} finally {
  await ctx.close();
  await rm(tmp, { recursive: true, force: true });
}
