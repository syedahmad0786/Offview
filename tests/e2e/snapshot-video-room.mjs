// A tab's video lies over its rebuilt page in one drawn picture. A page with so many pictures that they use up the room
// for pictures must not end the export: the video's picture has room of its own (core/film-video.js FRAME_CHARS).
//   node tests/e2e/snapshot-video-room.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND'] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(new URL('/settings.html', sw.url()).href);
  const result = await page.evaluate(async () => {
    const { createSnapshotter } = await import('/core/dom-snapshot.js');
    const root = document.createElement('section'), gif = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', big = n => gif + '='.repeat(n);
    for (let i = 0; i < 8; i++) root.append(Object.assign(new Image(20, 20), { src: big(1_900_000 + i) }));
    const film = document.createElement('canvas');
    root.append(film);
    document.body.append(root);
    const draw = n => {
      const snap = createSnapshotter({ host: document });
      try { const { svg } = snap.render(root, { width: 400, height: 300, windowFrame: el => (el === film ? big(n) : null) }); return { images: (svg.match(/<img /g) || []).length, film: svg.includes(big(n)) }; }
      catch (e) { return e.reason || e.message; } finally { snap.close(); }
    };
    return [draw(1_000_000), draw(3_000_000), draw(5_000_000)];
  });
  assert.deepEqual(result.slice(0, 2).map(r => r.film), [true, true], JSON.stringify(result));
  assert.ok(result[0].images < 9, 'the page alone used its room up: ' + JSON.stringify(result));
  assert.equal(result[2], 'window-size', 'one picture has a limit too');
  console.log('PASS the picture of a video fits over a page full of pictures');
} finally { await ctx.close(); }
