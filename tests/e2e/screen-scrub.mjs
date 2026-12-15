import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, viewport: { width: 1200, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
const start = 1700000000000, step = 100, laneId = -1, frames = 40;
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  const url = name => new URL(name, sw.url()).href;
  await page.goto(url('settings.html'));
  const id = await page.evaluate(async ({ start, step, laneId, frames }) => {
    const { importDump, openDB } = await import('/db.js');
    const { packGop } = await import('/core/screen-lane.js');
    const { openScreenDB, putGop, putLane } = await import('/screen/store.js');
    const db = await openDB(), sdb = await openScreenDB();
    try {
      const end = start + step * (frames - 1);
      const box = { id: 'timed', laneId, x: 40 / 320, y: 40 / 180, w: 40 / 320, h: 40 / 180, from: start + 500, to: start + 1500 };
      const sessionId = await importDump(db, { format: 'afr-session', version: 2, chunks: [],
        session: { id: 'screen-scrub', name: 'Screen scrub', startedAt: start, endedAt: end, screenBlur: [box] } });
      const w = 320, h = 180, codec = 'avc1.42001f', chunks = [];
      const canvas = new OffscreenCanvas(w, h), g = canvas.getContext('2d');
      let decoderConfig, failure;
      const enc = new VideoEncoder({ output(c, m) {
        const data = new Uint8Array(c.byteLength);
        c.copyTo(data);
        if (m.decoderConfig) decoderConfig = m.decoderConfig;
        chunks.push({ ts: c.timestamp / 1000, key: c.type === 'key', data });
      }, error(e) { failure = e; } });
      enc.configure({ codec, width: w, height: h, framerate: 10, bitrate: 500_000, latencyMode: 'realtime', avc: { format: 'avc' } });
      for (let i = 0; i < frames; i++) {
        g.fillStyle = '#424242'; g.fillRect(0, 0, w, h);
        g.fillStyle = '#ff00ff'; g.fillRect(40, 40, 40, 40);
        for (let b = 0; b < 6; b++) {
          g.fillStyle = i & (1 << b) ? '#fff' : '#000';
          g.fillRect(20 + b * 16, 8, 16, 16);
        }
        const frame = new VideoFrame(canvas, { timestamp: (start + i * step) * 1000 });
        enc.encode(frame, { keyFrame: i === 0 });
        frame.close();
      }
      await enc.flush();
      enc.close();
      if (failure) throw failure;
      if (chunks.length !== frames || chunks.filter(c => c.key).length !== 1) throw new Error('Expected one full-length GOP');
      const lane = { sessionId, laneId, label: 'Synthetic screen', surface: 'window', state: 'ended',
        startedAt: start, endedAt: end, lastFrameAt: end, w, h, codec, decoderConfig };
      await putLane(sdb, lane);
      const gop = packGop(chunks, lane);
      await putGop(sdb, gop, { bytes: gop.bytes, frames: chunks.length, gops: 1 });
      return sessionId;
    } finally { db.close(); sdb.close(); }
  }, { start, step, laneId, frames });
  await page.goto(url(`viewer.html?session=${id}`));
  await page.waitForFunction(id => window.__abx?.stage?.tiles.get(id)?.r?.settled(), laneId);
  await page.locator('#tlToggle').click();
  await page.evaluate(id => {
    window.__abx.tl.cb.onHover = () => {};
    const r = window.__abx.stage.tiles.get(id).r;
    const original = VideoFrame.prototype.copyTo;
    const copies = window.__copyGates = [];
    const paints = window.__screenPaints = [];
    VideoFrame.prototype.copyTo = async function (...args) {
      const result = await original.apply(this, args);
      await new Promise(release => copies.push({ frame: this.timestamp / 1000, release }));
      return result;
    };
    r.on('draw', () => paints.push(r.drawnT));
    window.__screenScrubRead = () => ({
      drawn: r.drawnT, requested: r.want, presentedFor: r.drawnFor, settled: r.settled(), seeks: r.stats.seeks,
      ready: r.readyFor(r.want),
      actual: Array.from({ length: 6 }, (_, b) => r.readPixel(25 + b * 16, 14)[0] > 127 ? 1 << b : 0).reduce((a, b) => a + b, 0),
      mask: [...r.readPixel(60, 60)],
    });
  }, laneId);
  const point = t => page.evaluate(t => {
    const tl = window.__abx.tl;
    const { left } = tl.e.view.getBoundingClientRect();
    const { top, height } = tl.e.lanes.getBoundingClientRect();
    return { x: left + tl.x(t), y: top + height / 2 };
  }, start + t * step + step / 2);
  const move = async f => {
    const { x, y } = await point(f);
    await page.mouse.move(x, y);
  };
  const queued = n => page.waitForFunction(n => window.__copyGates.length >= n, n, { timeout: 5000 });
  const release = n => page.evaluate(n => window.__copyGates[n].release(), n);
  const read = () => page.evaluate(() => window.__screenScrubRead());
  const mask = [216, 209, 196, 255];

  await move(3);
  await page.mouse.down();
  await queued(1);
  await move(8);
  const inside = await read();
  assert.ok(inside.requested > start + 500, JSON.stringify(inside));
  assert.deepEqual(inside.mask, mask, 'entering the timed box masks the held frame before an in-flight copy can complete');
  await release(0);
  await queued(2);
  const first = await read();
  assert.equal(first.actual, 3, `The paused screen preview must advance while the pointer is still down: ${JSON.stringify(first)}`);
  assert.ok(!first.settled && !first.ready, 'an intermediate preview is not an exact frame');
  assert.deepEqual(first.mask, mask, 'the latest pointer time masks a frame from before the box range');

  await move(18);
  await release(1);
  await queued(3);
  const second = await read();
  assert.equal(second.actual, 8, 'another in-flight forward frame becomes visible during the drag');
  assert.deepEqual(second.mask, mask, 'the frame captured inside the timed box stays masked after the pointer leaves it');
  assert.equal(second.seeks, first.seeks, 'forward progress does not reset or replay the long GOP');

  await page.mouse.up();
  await release(2);
  await page.waitForFunction(() => window.__screenScrubRead().settled);
  const forwardEnd = await read();
  assert.equal(forwardEnd.actual, 18, 'mouse release settles at the final forward position');
  assert.equal(forwardEnd.presentedFor, forwardEnd.requested);
  assert.ok(forwardEnd.ready && forwardEnd.mask[0] > 170 && forwardEnd.mask[1] < 90 && forwardEnd.mask[2] > 170);

  await move(25);
  await page.mouse.down();
  await queued(4);
  await move(2);
  await page.mouse.up();
  await release(3);
  await queued(5);
  const rewind = await read();
  assert.equal(rewind.actual, 18, 'the stale frame from before the rewind did not paint');
  assert.equal(await page.evaluate(frame => window.__screenPaints.includes(frame), start + 25 * step), false);
  await release(4);
  await page.waitForFunction(() => window.__screenScrubRead().settled);
  const final = await read();
  assert.equal(final.actual, 2, JSON.stringify(final));
  assert.equal(final.drawn, start + 2 * step);
  assert.equal(final.presentedFor, final.requested);
  assert.ok(final.mask[0] > 170 && final.mask[1] < 90 && final.mask[2] > 170, 'the exact post-rewind frame is outside the timed mask');
  console.log('PASS paused timeline scrub advances inside one 40-frame GOP, covers both timing boundaries, discards rewind-stale copy, and settles exactly', { first, second, final });
} finally {
  await ctx.close();
}
