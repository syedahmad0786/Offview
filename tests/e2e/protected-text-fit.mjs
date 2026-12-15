import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { root } from './export-lib.mjs';

const extension = path.join(root, 'extension');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-text-fit-'));
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
  headless: true, channel: 'chromium', args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(new URL('/settings.html', sw.url()).href);
  const { rows, shapes, video, bytes } = await page.evaluate(async () => {
    const { openDB, put } = await import('/db.js');
    const { buildSession } = await import('/core/session.js');
    const { createProtectedLayout } = await import('/core/protected-agent-layout.js');
    const { createProtectedSceneWindow } = await import('/core/protected-agent-scene.js');
    const { renderProtectedAgentVideo } = await import('/core/protected-agent-video.js');
    let serial = 2;
    const el = (tagName, style, ...children) => ({ id: serial++, type: 2, tagName, attributes: { style },
      childNodes: children.map(n => typeof n === 'string' ? { type: 3, id: serial++, textContent: n } : n) });
    const answer = el('p', 'background:#037c42;color:white;padding:12px;margin:0 0 12px', 'Merdeka 118 · 678.9 m · opened in 2021');
    const masked = el('p', 'margin:8px 0;color:red', 'Manually covered');
    const body = el('body', 'font:30px sans-serif;margin:32px;background:white;color:black',
      el('h1', 'margin:0 0 12px', 'Skyline index'),
      el('p', 'margin:0 0 12px', 'Burj Khalifa · Merdeka 118 · Shanghai Tower'),
      el('button', 'font:28px sans-serif;margin:0 0 12px;border-radius:0', 'Most recent'), answer,
      el('p', 'white-space:nowrap;overflow:hidden;width:240px;margin:6px 0;color:red', 'Clipped at the source · must stay hidden'),
      el('p', 'position:absolute;left:700px;top:265px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:210px;color:red', 'Ellipsized at the source · must stay hidden'),
      el('p', 'margin:8px 0;color:red', 'fixture@example.org'), masked,
      el('p', 'font:26px system-ui;margin:10px 0', 'Already fits 2024'));
    const node = { id: 1, type: 0, childNodes: [el('html', '', el('head', ''), body)] };
    const id = 'fallback-width', url = 'https://skyline.example/tallest', start = 1000, end = 2500;
    const chunks = [{ sessionId: id, tabId: 1, pageId: 'a', t0: start, t1: end, events: [
      { type: 4, timestamp: start, data: { href: url, width: 1180, height: 560 } },
      { type: 2, timestamp: start, data: { node, initialOffset: { left: 0, top: 0 } } },
      { type: 3, timestamp: 1700, data: { source: 0, texts: [{ id: answer.childNodes[0].id, value: 'Merdeka 118 · 678.9 m · opened in 2024' }] } },
    ] }];
    const session = { id, startedAt: start, endedAt: end, sourceRevision: 'one', blurNodes: [{ tabId: 1, nodeId: masked.id }] };
    const model = buildSession({ session, tabs: [{ tabId: 1, url }], chunks, steps: [{ ts: 1200, tabId: 1, kind: 'click', url }] });
    const db = await openDB();
    await put(db, 'sessions', session);
    db.close();
    const layout = await createProtectedLayout();
    const read = createProtectedSceneWindow(chunks, model.tabs[0], {}, {}, null, session.blurNodes, layout.measure);
    const { rows, shapes } = read(end).raster;
    layout.close();
    let bytes;
    const video = await renderProtectedAgentVideo({ model, blur: {}, settings: {},
      job: { kind: 'video', layout: 'director', tabIds: [1], fps: 15, speed: 1, range: { from: start, to: end }, skip: false },
      loadWindow: async () => ({ chunks }),
      save: async blob => { bytes = Array.from(new Uint8Array(await blob.arrayBuffer())); return 'test'; },
    });
    return { rows, shapes, video, bytes };
  });
  assert.equal(video.status, 'done', JSON.stringify(video));
  assert.equal(video.diag.verifiedFrames, video.frames);
  assert.equal(shapes.length, 2);
  assert.deepEqual(rows.map(r => r.text), ['Skyline index', 'Burj Khalifa · Merdeka 118 · Shanghai Tower', 'Most recent',
    'Merdeka 118 · 678.9 m · opened in 2024', 'Already fits 2024']);
  const file = path.join(dir, 'text.mp4');
  fs.writeFileSync(file, Uint8Array.from(bytes));
  if (process.argv[2]) fs.copyFileSync(file, process.argv[2]);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'select=eq(n\\,3)+eq(n\\,17)',
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 8 << 20 });
  const stride = 1280 * 720 * 3;
  assert.equal(pixels.length, 2 * stride);
  for (const offset of [0, stride]) {
    for (const box of shapes) {
      const at = offset + 3 * (1280 * Math.floor(115 + box.y + box.h / 2) + Math.floor(50 + box.x + box.w / 2));
      const [r, g, b] = pixels.subarray(at, at + 3);
      assert.ok(Math.abs(r - 211) < 8 && Math.abs(g - 204) < 8 && Math.abs(b - 193) < 8, 'mask intact');
    }
    for (let i = offset; i < offset + stride; i += 3) {
      if (pixels[i] > 160 && pixels[i + 1] < 60 && pixels[i + 2] < 60) assert.fail('clipped or protected red text became visible');
    }
  }
  const answer = rows[3], right = Math.floor(50 + answer.x + answer.w), top = Math.floor(115 + answer.y);
  let changes = 0;
  for (let y = top; y < top + answer.h; y++) for (let x = right - 20; x < right; x++) {
    const at = 3 * (1280 * y + x);
    if (Math.abs(pixels[at] - pixels[stride + at]) > 100) changes++;
  }
  assert.ok(changes > 15, `the final digit must visibly change from 1 to 4; ${changes} high-contrast pixels changed`);
  console.log(`PASS protected text: ${changes} changing last-digit pixels, two masks, no source-clipped row`);
} finally {
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
