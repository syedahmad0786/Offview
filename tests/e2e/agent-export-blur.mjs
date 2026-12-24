// Agent and CLI exports blur what Studio's own export blurs: one recording of a page with a person's
// name, an email, a company and a price, made with the default settings, exported four ways: the agent's
// `stop --export walkthrough` (the native bundle MP4), `render` (media.direct), MCP offview_export_video (Studio's
// protected agent video) and Studio's own one-click export. The agent's MP4s must hide the email and the price; Studio's
// own starts with blur off and shows them. Then the owner turns blur on and Amounts off for this recording in Studio:
// every export shows the price and hides the email.
// Usage: node tests/e2e/agent-export-blur.mjs   (starts its own Xvfb + openbox, like the other agent media suites)
// SHOTS=dir keeps every MP4 there.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { mcpJob } from './agent-video-jobs-lib.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const INK = { name: [0x1f, 0x4e, 0xd8], email: [0xd8, 0x1f, 0x1f], company: [0x1c, 0x8a, 0x3c], amount: [0x8a, 0x1c, 0x7d] };
const row = (k, label, text) => `<p style="margin:18px 32px;font:bold 64px sans-serif;color:#222">${label} <span style="color:rgb(${INK[k]})">${text}</span></p>`;
const html = '<!doctype html><meta charset="utf-8"><title>Invoice</title><body style="margin:0;background:#fff">' +
  '<h1 style="margin:0;padding:24px;background:#0e5a8a;color:#fff;font:bold 40px sans-serif">Invoice</h1>' +
  row('name', 'Customer', 'Maria Okafor') + row('email', 'Email', 'maria.okafor@northwind.example') +
  row('company', 'Company', 'Northwind Traders Ltd') + row('amount', 'Total', '$1,240.00') + '</body>';
const server = http.createServer((req, res) => {
  if (req.url !== '/invoice') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});

// the largest share of each ink in any frame of a video (sampled twice a second)
let round = 'defaults';
function inks(file, surface) {
  if (process.env.SHOTS) copyFile(file, path.join(process.env.SHOTS, round + '-' + surface + '.mp4')).catch(() => {});
  const w = 320, h = 180, size = w * h * 3;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'fps=2,scale=' + w + ':' + h, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 28 });
  const best = Object.fromEntries(Object.keys(INK).map((k) => [k, 0]));
  for (let f = 0; f + size <= buf.length; f += size) {
    for (const [k, c] of Object.entries(INK)) {
      let n = 0;
      for (let i = f; i < f + size; i += 3) if (Math.abs(buf[i] - c[0]) <= 30 && Math.abs(buf[i + 1] - c[1]) <= 30 && Math.abs(buf[i + 2] - c[2]) <= 30) n++;
      best[k] = Math.max(best[k], n / (w * h));
    }
  }
  return best;
}
// Studio's own one-click export, drawn by Studio's renderer (main's Studio-renderer suites pin it the same way; the
// offscreen background export is tests/e2e/background-export.mjs)
async function studioExport(b, id) {
  const p = await b.ctx.page('about:blank');
  await p.cdp.send('Page.enable');
  await p.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__abxExportInStudio = true;' });
  await p.cdp.send('Page.navigate', { url: pageUrl('viewer.html?session=' + encodeURIComponent(id) + '&export=video') });
  return p;
}
const SHOWN = 0.0002;
const shown = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v > SHOWN]));

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = 'http://invoice.test:' + server.address().port + '/invoice';
let b;
try {
  b = await mediaBrowser({ name: 'agent-export-blur', dumps: [], hosts: ['invoice.test'] });
  const KEY = 'export-blur-task';
  const cli = (...args) => b.cli(...args, '--session-key', KEY);
  const page = await b.ctx.page(url);
  await poll(() => page.evaluate(() => document.readyState === 'complete'), 'the invoice page');
  const tab = await b.settings.evaluate(async (u) => (await chrome.tabs.query({})).filter((t) => t.url === u).sort((x, y) => y.id - x.id)[0].id, url);
  const { sessionId: id } = await cliHeld(b, KEY, cli, tab);
  assert.ok(id, 'recording started');
  for (let i = 0; i < 3; i++) {
    await delay(1000);
    await page.evaluate((i) => { document.querySelector('h1').textContent = 'Invoice, checked ' + i; }, i);
    await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200 + i * 100, y: 300 });
  }
  await delay(1500);
  const stopped = await b.cli('stop', '--export', 'walkthrough', '--session-key', KEY, { timeout: 300000 });
  const walkFile = stopped.walkthrough?.video?.path || stopped.walkthrough?.mp4 || stopped.walkthrough?.files?.video;
  assert.ok(walkFile, 'stop --export walkthrough wrote an MP4: ' + JSON.stringify(stopped.walkthrough).slice(0, 600));

  const exports = async (walk) => {
    const out = {};
    if (walk) out.walkthrough = inks(walk, 'walkthrough');
    const render = await cli('render', id, '--wait', '--sop', 'false');
    assert.equal(render.status, 'done', JSON.stringify(render).slice(0, 400));
    out.render = inks(render.video.path, 'render');
    let downloads = b.ctx.downloads.length;
    const { status } = await mcpJob({ ...b.env, OFFVIEW_SESSION_KEY: KEY }, id);
    assert.equal(status.status, 'done', JSON.stringify(status).slice(0, 400));
    out.mcp = inks((await poll(() => b.ctx.downloads[downloads], 'the MCP video download', 60000)).file, 'mcp');
    downloads = b.ctx.downloads.length;
    const studio = await studioExport(b, id);
    out.studio = inks((await poll(() => b.ctx.downloads[downloads], 'the Studio export download', 240000)).file, 'studio');
    await studio.evaluate(() => window.close()).catch(() => {});
    return out;
  };

  const defaults = await exports(walkFile);
  console.log('defaults', JSON.stringify(defaults));
  // Studio's own export starts with blur off; what an agent takes from a person's browser stays covered.
  assert.deepEqual(shown(defaults.studio), { name: true, email: true, company: true, amount: true }, 'studio: nothing is blurred ' + JSON.stringify(defaults.studio));
  for (const [surface, r] of Object.entries(defaults).filter(([surface]) => surface !== 'studio')) {
    assert.equal(shown(r).email, false, surface + ': the email is blurred ' + JSON.stringify(r));
    assert.equal(shown(r).amount, false, surface + ': the price is blurred, as in Studio ' + JSON.stringify(r));
    assert.equal(shown(r).company, false, surface + ': the company is blurred, as in Studio ' + JSON.stringify(r));
  }
  console.log('PASS defaults: walkthrough, render and MCP exports hide the email, the company and the price; Studio starts with blur off');

  // The owner switches blur on for this recording in Studio and reveals amounts (Blur > Amounts off).
  await b.settings.evaluate(async (id) => {
    const { openDB, get, editReplaySource } = await import(chrome.runtime.getURL('db.js'));
    const db = await openDB();
    const s = await get(db, 'sessions', id);
    await editReplaySource(db, id, { pageBlur: { ...s.pageBlur, enabled: true, chosen: true, categories: { ...s.pageBlur.categories, amounts: false } } });
    db.close();
  }, id);
  round = 'revealed';
  const revealed = await exports(null);
  console.log('amounts revealed on the recording', JSON.stringify(revealed));
  for (const [surface, r] of Object.entries(revealed)) {
    assert.equal(shown(r).amount, true, surface + ': the price the owner revealed reads ' + JSON.stringify(r));
    assert.equal(shown(r).email, false, surface + ': the email stays blurred ' + JSON.stringify(r));
  }
  console.log('PASS recording choice: with blur on and Amounts off on the recording, every export shows the price and still hides the email');
} finally {
  server.close();
  if (b) {
    await b.close();
    await rm(b.dir, { recursive: true, force: true });
  }
}
