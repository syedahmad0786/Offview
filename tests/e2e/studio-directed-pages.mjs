import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { storyFixture } from './agent-media-lib.mjs';
import { finishExport, root } from './export-lib.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const out = await mkdtemp(path.join(tmpdir(), 'offview-studio-directed-'));
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', acceptDownloads: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const setup = await ctx.newPage();
  await setup.goto(new URL('/library.html', sw.url()).href);
  let reference;
  for (const id of ['control', 'pages', 'mixed']) {
    const dump = storyFixture({ id });
    for (const { events } of dump.chunks) for (const e of events) {
      if (e.data.source === 2) Object.assign(e.data, { x: 160, y: 150 });
      const result = { 'Quote confirmed': '#0077ee', 'Order submitted': '#00aa22' }[e.data.texts?.[0].value];
      if (result) e.data.attributes.push({ id: 6, attributes: { style: `margin:0;padding:28px;background:${result};color:white;font:bold 40px sans-serif` } });
    }
    await setup.evaluate(async dump => {
      const { openDB, get, put, importDump } = await import('./db.js');
      const db = await openDB(), id = await importDump(db, dump);
      const s = await get(db, 'sessions', id);
      await put(db, 'sessions', { ...s, imported: false, settings: { recordCanvas: id !== 'control' },
        startedBy: { agent: 'fixture', via: 'native', callerKey: 'fixture' } });
      db.close();
      if (id !== 'mixed') return;
      const { openScreenDB, putLane, putGop } = await import('./screen/store.js');
      const { packGop } = await import('./core/screen-lane.js');
      const screens = await openScreenDB(), ts = s.startedAt;
      const meta = { sessionId: id, laneId: -1, w: 320, h: 180, codec: 'avc1.42001f' };
      const canvas = new OffscreenCanvas(meta.w, meta.h), g = canvas.getContext('2d');
      g.fillStyle = '#00ffff'; g.fillRect(0, 0, meta.w, meta.h);
      const chunks = [];
      const encoder = new VideoEncoder({ output(c, m) {
        meta.decoderConfig = m.decoderConfig;
        const data = new Uint8Array(c.byteLength);
        c.copyTo(data);
        chunks.push({ ts, key: true, data });
      }, error(e) { throw e; } });
      encoder.configure({ width: meta.w, height: meta.h, codec: meta.codec, framerate: 1, avc: { format: 'avc' } });
      const frame = new VideoFrame(canvas, { timestamp: ts * 1000 });
      encoder.encode(frame, { keyFrame: true });
      frame.close();
      await encoder.flush();
      encoder.close();
      await putLane(screens, { ...meta, source: 'extension', surface: 'window', state: 'ended', frames: 1, gops: 1,
        startedAt: ts, firstFrameAt: ts, lastFrameAt: ts, endedAt: s.endedAt });
      await putGop(screens, packGop(chunks, meta));
      screens.close();
    }, dump);
    const page = await ctx.newPage();
    await page.addInitScript(() => { window.__abxExportInStudio = true; });
    await page.goto(new URL('/viewer.html?session=' + id, sw.url()).href);
    await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    const answer = await page.evaluate(id => chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'walkthrough', id }), id);
    assert.equal(answer.ok, true, `${id}: ${JSON.stringify(answer)}`);
    const { items, lanes } = answer.story;
    const clips = items.filter(it => it.kind === 'clip').map(it => ({ ...it, tab: lanes.find(l => l.lane === it.lane).tabId }));
    assert.deepEqual(clips.map(c => c.tab), [51, 52, 51, 53]);
    for (const click of dump.steps.filter(s => s.kind === 'click')) {
      const t = click.ts - answer.story.start;
      assert.ok(clips.some(c => c.tab === click.tabId && c.from <= t && t < c.to), click.target);
    }
    reference ??= items;
    assert.deepEqual(items, reference);
    await page.click('#export');
    await page.waitForSelector('.xd-length[data-video-length]');
    assert.doesNotMatch(await page.textContent('.xd-length'), /simple cut/i);
    assert.equal(Number(await page.getAttribute('.xd-length', 'data-video-length')), answer.durationMs);
    console.log(`${id}: ${answer.frames} directed frames, all ten clicks covered`);
    if (id === 'mixed') {
      await page.evaluate(() => document.querySelector('#xdScreen').click());
      assert.match(await page.textContent('.xd-length'), /Select only page tabs/);
      await page.evaluate(() => document.querySelector('#xdScreen').click());
      await page.waitForSelector('.xd-length[data-video-length]');
      page.once('download', d => { page.__abxDownload = d; });
      const t = Date.now();
      await page.click('#insExport [data-go]');
      const { file, info } = await finishExport(page, out, t, { timeoutMs: 120000 });
      assert.equal(info?.status, 'done', JSON.stringify(info));
      const rgb = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=80:45', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
      const stride = 80 * 45 * 3;
      assert.equal(rgb.length, answer.frames * stride);
      const results = [];
      for (let at = 0; at < rgb.length; at += stride) {
        let quote = 0, order = 0, window = 0;
        for (let j = at; j < at + stride; j += 3) {
          const r = rgb[j], g = rgb[j + 1], b = rgb[j + 2];
          if (r < 35 && g > 90 && g < 150 && b > 200) quote++;
          if (r < 35 && g > 145 && g < 200 && b < 65) order++;
          if (r < 35 && g > 215 && b > 215) window++;
        }
        assert.equal(window, 0);
        const result = quote > 75 ? 'quote' : order > 75 ? 'order' : null;
        if (result && results.at(-1) !== result) results.push(result);
      }
      assert.deepEqual(results, ['quote', 'order']);
      console.log('Decoded every frame: both recorded results in order, no window pixels');
    }
    await page.close();
  }
} finally {
  await ctx.close();
  await rm(out, { recursive: true, force: true });
}
