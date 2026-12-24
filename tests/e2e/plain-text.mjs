import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { placement, sheetLayout, W } from '../../extension/media/paint.js';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';
import { blurOn } from './blur-on.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const values = ['Plain-text, loaded.', 'test@example.org', '+1 415 555 0132', '4111 1111 1111 1111', '0012345678901'];
const fixtures = {
  '/raw.log': ['text/plain', values.join('    ')],
  '/data.json': ['application/json', JSON.stringify(values)],
};
const server = http.createServer((req, res) => {
  if (!fixtures[req.url]) return res.writeHead(404).end();
  const [type, body] = fixtures[req.url];
  res.writeHead(200, { 'Content-Type': type }).end(body);
});

function checkPicture(label, file, replay, tile = null) {
  const pixels = execFileSync('ffmpeg', ['-v', 'error', ...(label === 'video' ? ['-ss', '0.5'] : []),
    '-i', file, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
  const { page } = placement(replay.width, replay.height);
  const width = label === 'video' ? 1920 : W; // a film is 1920 x 1080, a frame and a sheet are as wide as the layout
  assert.equal(pixels.length % width, 0, label);
  const scale = tile ? tile.tileW / W : width / W, gap = tile?.gap || 0;
  // The page was recorded on a dark system, so the pictures show it dark: text is light on a dark ground. The public
  // text is any light pixel; under a bar there is the bar's grey and no white of a letter.
  const dark = replay.color === 'rgb(255, 255, 255)';
  for (const [i, rect] of replay.rects.entries()) {
    const x = gap + (page.x + rect.x * page.fit) * scale;
    const y = gap + (page.y + rect.y * page.fit) * scale;
    const w = rect.width * page.fit * scale, h = rect.height * page.fit * scale;
    let ink = 0, mask = 0;
    for (let row = Math.ceil(y); row < y + h; row++) {
      for (let col = Math.ceil(x + 2); col < x + w - 2; col++) {
        const v = pixels[row * width + col];
        if (dark ? v >= (i ? 236 : 70) : v < 155) ink++;
        if (v >= 185 && v < 235) mask++;
      }
    }
    if (!i) assert.ok(ink > 15, `${label}: no readable public text (${ink} text pixels)`);
    else assert.ok(!ink && mask > w, `${label}: expected a bar for value ${i}, got ${ink} text and ${mask} mask pixels`);
  }
}

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let b;
try {
  b = await mediaBrowser({ name: 'plain-text', dumps: [], allowLoopback: true, darkMode: true });
  await blurOn(b.settings);
  const cli = (...args) => b.cli(...args, '--session-key', 'plain-test');
  for (const [path, [type, body]] of Object.entries(fixtures)) {
    const url = `http://127.0.0.1:${server.address().port}${path}`;
    const page = await b.ctx.page(url);
    await poll(() => page.evaluate(text => document.querySelector('pre')?.textContent === text, body), type);
    assert.ok(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches));
    const tab = await b.settings.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u).id, url);
    const { sessionId: id } = await cliHeld(b, 'plain-test', cli, tab);
    assert.ok(id);
    await delay(1600);
    await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 300 });
    await delay(500);
    assert.equal((await cli('stop')).recording, false);
    const studio = await b.ctx.page(pageUrl('viewer.html?session=' + id));
    const replay = await poll(() => studio.evaluate(({ values, body }) => {
      const doc = document.querySelector('.replayer-wrapper iframe')?.contentDocument;
      const pre = doc?.querySelector('pre');
      if (pre?.textContent !== body) return;
      const win = doc.defaultView, highlights = [...(win.CSS.highlights.get('abx-blur') || [])];
      if (!highlights.length) return;
      const rects = values.map(value => {
        const start = body.indexOf(value), end = start + value.length;
        const range = doc.createRange();
        range.setStart(pre.firstChild, start);
        range.setEnd(pre.firstChild, end);
        const masked = highlights.some(r => r.isPointInRange(pre.firstChild, start) && r.isPointInRange(pre.firstChild, end));
        return { ...range.getBoundingClientRect().toJSON(), masked };
      });
      return { rects, width: win.innerWidth, height: win.innerHeight, color: win.getComputedStyle(pre).color };
    }, { values, body }), type + ' Studio text and highlights');
    // the page was recorded on a system that asks for dark, so Studio shows it dark, as it was
    assert.equal(replay.color, 'rgb(255, 255, 255)');
    assert.deepEqual(replay.rects.map(r => r.masked), [false, true, true, true, true]);
    console.log(`PASS ${type}: Studio text and four private ranges`);
    const frame = await cli('frame', id, '--t', 500);
    assert.equal(frame.frames?.[0]?.coverage, 'page', JSON.stringify(frame));
    checkPicture('frame', frame.frames[0].path, replay);
    const sheet = await cli('sheet', id, '--tiles', 1);
    assert.equal(sheet.tiles?.[0]?.coverage, 'page', JSON.stringify(sheet));
    checkPicture('sheet', sheet.sheet.path, replay, sheetLayout(1));
    const video = await cli('render', id, '--wait', '--sop', 'false');
    assert.equal(video.status, 'done', JSON.stringify(video));
    checkPicture('video', video.video.path, replay);
    console.log(`PASS ${type}: frame, sheet and MP4 show public text and four bars`);
  }
} finally {
  server.close();
  if (b) {
    await b.close();
    await rm(b.dir, { recursive: true, force: true });
  }
}
