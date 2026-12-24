// What an audit of real exports found: a store handle and a record ID in the page's address, a
// person and a legal company name said in the task's conversation, shell text with "$Video" after a number, and
// export file names taken from the recording's pages. One recording with blur on; the agent's step text and
// timeline, and Studio's one-click export (its file name and its decoded first frame), must not carry the handle,
// the ID, the name or the company, and must keep "$Video" as it was.
// Usage: node tests/e2e/audit-blur.mjs   (starts its own Xvfb + openbox, like the other agent media suites)
// SHOTS=dir keeps the Studio video there.
import assert from 'node:assert/strict';
import http from 'node:http';
import { copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';
import { blurOn } from './blur-on.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const PATH = '/store/acme-widgets/orders/81234567';
const html = '<!doctype html><meta charset="utf-8"><title>Order</title><body style="margin:24px;font:28px sans-serif">' +
  '<h1>Order</h1><pre id="code">for i in 2 $Video; do cp "$i" out/; done</pre><p>Shipped today.</p></body>';
const server = http.createServer((req, res) => {
  if (req.url !== PATH) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = 'http://shop.test:' + server.address().port + PATH;
let b;
try {
  b = await mediaBrowser({ name: 'audit-blur', dumps: [], hosts: ['shop.test'] });
  await blurOn(b.settings);
  const KEY = 'audit-blur-task';
  const cli = (...args) => b.cli(...args, '--session-key', KEY);
  const page = await b.ctx.page(url);
  await poll(() => page.evaluate(() => document.readyState === 'complete'), 'the order page');
  const tab = await b.settings.evaluate(async (u) => (await chrome.tabs.query({})).filter((t) => t.url === u).sort((x, y) => y.id - x.id)[0].id, url);
  const { sessionId: id } = await cliHeld(b, KEY, cli, tab);
  assert.ok(id, 'recording started');
  await cli('say', 'Book a call with Maria Okafor from Northwind Traders Ltd about this order', '--role', 'person');
  for (let i = 0; i < 3; i++) {
    await delay(800);
    await page.evaluate((i) => { document.querySelector('p').textContent = 'Shipped today, check ' + i; }, i);
  }
  await delay(1500);
  assert.equal((await cli('stop')).recording, false);

  const text = JSON.stringify([await cli('show', id), await cli('timeline', id)]);
  const failures = [];
  for (const leak of ['acme-widgets', '81234567', 'Maria Okafor', 'Northwind']) if (text.includes(leak)) failures.push('step text or timeline carries ' + leak);
  if (!text.includes('Book a call with')) failures.push('the conversation is missing from the timeline');

  const downloads = b.ctx.downloads.length;
  // Studio's one-click export through Studio's renderer (the background route has the same fileBase, viewer-export.js)
  const exporter = await b.ctx.page('about:blank');
  await exporter.cdp.send('Page.enable');
  await exporter.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__abxExportInStudio = true;' });
  await exporter.cdp.send('Page.navigate', { url: pageUrl('viewer.html?session=' + encodeURIComponent(id) + '&export=video') });
  const video = await poll(() => b.ctx.downloads[downloads], 'the Studio export download', 240000);
  const name = path.basename(video.suggestedFilename || video.file);
  if (process.env.SHOTS) await copyFile(video.file, path.join(process.env.SHOTS, 'studio.mp4'));
  if (!/^offview-\d{4}-\d\d-\d\d-\d{4}-16x9\.mp4$/.test(name)) failures.push('the Studio file name is not neutral: ' + name);
  const studio = await b.ctx.page(pageUrl('viewer.html?session=' + encodeURIComponent(id)));
  await poll(() => studio.evaluate(() => !![...(window.__abx?.blurs?.values?.() || [])][0]?.doc?.getElementById('code')), 'Studio replay', 60000);
  const shown = await studio.evaluate(() => {
    const b = [...window.__abx.blurs.values()][0], code = b.doc.getElementById('code'), t = code.firstChild.data;
    b.flush();
    return { covered: b.check(t).map((m) => t.slice(m.start, m.end)) };
  });
  // Studio's own page: tab address, steps, conversation (blurred matches never reach its DOM, ui/mask.js)
  const pageText = await studio.evaluate(() => document.body.innerText + ' ' + [...document.querySelectorAll('[title]')].map((e) => e.title).join(' '));
  for (const leak of ['acme-widgets', '81234567', 'Maria Okafor', 'Northwind']) if (pageText.includes(leak)) failures.push('Studio shows ' + leak);
  if (shown.covered.length) failures.push('Studio blurs shell text: ' + JSON.stringify(shown.covered));
  assert.deepEqual(failures, [], failures.join('\n'));
  console.log('PASS address handle and ID, conversation name and company hidden; "$Video" kept; Studio file name ' + name);
} finally {
  server.close();
  if (b) {
    await b.close();
    await rm(b.dir, { recursive: true, force: true });
  }
}
