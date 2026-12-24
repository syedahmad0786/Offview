// Prices and amounts on every agent surface: a recording with a price, read by an agent in the
// three states the person can choose: Settings > Prices and amounts off, on, and a recording made with Strict
// privacy. Each recording keeps the choice it was made with (its blur choices in Studio). Frame, contact sheet, render, the Studio video and the step text (show) must agree: the
// price is readable in all of them, or in none.
// Usage: node tests/e2e/agent-amounts.mjs   (starts its own Xvfb + openbox, like the other agent media suites)
// SHOTS=dir keeps each recording's frame and sheet there.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { mediaBrowser } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliJob } from './agent-video-jobs-lib.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const PRICE = '$1,240.00', DIGITS = '1,240';
const INK = [0x8a, 0x1c, 0x7d];
const html = '<!doctype html><title>Invoice ' + PRICE + '</title><body style="margin:0;background:#fff">' +
  '<h1 style="margin:0;padding:24px;background:#0e5a8a;color:#fff;font:bold 40px sans-serif">Invoice</h1>' +
  '<p style="margin:32px;font:bold 120px sans-serif;color:#222">Total <span style="color:#8a1c7d">' + PRICE + '</span></p></body>';
const server = http.createServer((req, res) => {
  if (req.url !== '/invoice') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});

// the largest share of the price's ink in a picture, or in any frame of a video (sampled twice a second)
function ink(file) {
  const w = 320, h = 180, size = w * h * 3;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', (/\.(jpe?g|png)$/i.test(file) ? '' : 'fps=2,') + 'scale=' + w + ':' + h, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 28 });
  let best = 0;
  for (let f = 0; f + size <= buf.length; f += size) {
    let n = 0;
    for (let i = f; i < f + size; i += 3) if (Math.abs(buf[i] - INK[0]) <= 30 && Math.abs(buf[i + 1] - INK[1]) <= 30 && Math.abs(buf[i + 2] - INK[2]) <= 30) n++;
    best = Math.max(best, n / (w * h));
  }
  return best;
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
// a host name, not an address: Strict privacy hides an IP address in the page's URL too
const url = 'http://invoice.test:' + server.address().port + '/invoice';
let b;
try {
  b = await mediaBrowser({ name: 'agent-amounts', dumps: [], hosts: ['invoice.test'] });
  const KEY = ['--session-key', 'amounts-task'];
  const cli = (...args) => b.cli(...args, ...KEY);
  const blurAmounts = (on) => b.settings.evaluate(async (on) => {
    const { abxSettings: s = {} } = await chrome.storage.local.get('abxSettings');
    await chrome.storage.local.set({ abxSettings: { ...s, blur: { ...(s.blur || {}), enabled: true, amounts: on } } });
  }, on);
  const record = async (strict) => {
    const page = await b.ctx.page(url);
    await poll(() => page.evaluate(() => document.readyState === 'complete'), 'the invoice page');
    const tab = await b.settings.evaluate(async (u) => (await chrome.tabs.query({})).filter((t) => t.url === u).sort((x, y) => y.id - x.id)[0].id, url);
    const { sessionId: id } = await cliHeld(b, 'amounts-task', cli, tab, ...(strict ? ['--strict'] : []));
    assert.ok(id, 'recording started');
    for (let i = 0; i < 3; i++) {
      await delay(1000);
      await page.evaluate((i) => { document.querySelector('h1').textContent = 'Invoice, checked ' + i; }, i);
      await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200 + i * 100, y: 300 });
    }
    await delay(1500);
    assert.equal((await cli('stop')).recording, false);
    return id;
  };
  const surfaces = async (id) => {
    const show = JSON.stringify(await cli('show', id));
    const { durationMs } = await cli('timeline', id);
    assert.ok(durationMs > 1000, 'the recording has the page and a change after it: ' + durationMs);
    const frame = await cli('frame', id, '--t', durationMs - 1);
    assert.equal(frame.frames?.[0]?.coverage, 'page', JSON.stringify(frame).slice(0, 400));
    const sheet = await cli('sheet', id, '--tiles', 1);
    assert.equal(sheet.tiles?.[0]?.coverage, 'page', JSON.stringify(sheet).slice(0, 400));
    const render = await cli('render', id, '--wait', '--sop', 'false');
    assert.equal(render.status, 'done', JSON.stringify(render).slice(0, 400));
    const downloads = b.ctx.downloads.length;
    const { status } = await cliJob({ ...b.env, OFFVIEW_SESSION_KEY: 'amounts-task' }, id, { waitSeconds: 180 });
    assert.equal(status.status, 'done', JSON.stringify(status).slice(0, 400));
    const video = await poll(() => b.ctx.downloads[downloads], 'the Studio video download', 60000);
    if (process.env.SHOTS) for (const [n, f] of [['frame', frame.frames[0].path], ['sheet', sheet.sheet.path]]) copyFileSync(f, path.join(process.env.SHOTS, id + '-' + n + '.jpg'));
    return { show: show.includes(DIGITS), frame: ink(frame.frames[0].path), sheet: ink(sheet.sheet.path), render: ink(render.video.path), video: ink(video.file) };
  };
  const SHOWN = 0.002;
  const verdict = (r) => ({ show: r.show, frame: r.frame > SHOWN, sheet: r.sheet > SHOWN, render: r.render > SHOWN, video: r.video > SHOWN });

  await blurAmounts(false);
  const plain = await record(false);
  const off = await surfaces(plain);
  assert.deepEqual(verdict(off), { show: true, frame: true, sheet: true, render: true, video: true }, 'the switch off: the price reads everywhere ' + JSON.stringify(off));
  console.log('PASS Prices and amounts off: the price reads in show, frame, sheet, render and video ' + JSON.stringify(off));

  await blurAmounts(true);
  const on = await surfaces(await record(false));
  assert.deepEqual(verdict(on), { show: false, frame: false, sheet: false, render: false, video: false }, 'the switch on: the price is covered everywhere ' + JSON.stringify(on));
  console.log('PASS Prices and amounts on: the price is covered in show, frame, sheet, render and video ' + JSON.stringify(on));

  await blurAmounts(false);
  const strictId = await record(true);
  const stored = await b.settings.evaluate(async (id) => {
    const { openDB, loadSession } = await import(chrome.runtime.getURL('db.js'));
    return JSON.stringify(await loadSession(await openDB(), id));
  }, strictId);
  assert.ok(stored.includes('Total') && !stored.includes(DIGITS), 'Strict privacy replaced the price when the page was recorded');
  const strict = await surfaces(strictId);
  assert.equal(strict.show, false, 'Strict: not in the step text');
  // the pictures draw what was stored, the dots that replaced the price in its colour, so their ink is not a test
  // of the digits: the stored recording above is
  console.log('PASS Strict privacy: the price was never stored, show has no price, and frame, sheet, render and video draw the page from that recording ' + JSON.stringify(strict));
} finally {
  server.close();
  if (b) {
    await b.close();
    await rm(b.dir, { recursive: true, force: true });
  }
}
