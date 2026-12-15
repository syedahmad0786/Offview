import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

if (process.platform === 'win32') process.exit(0);
const hosts = ['index.test', 'article.test', 'discussion.test'];
const server = http.createServer((req, res) => {
  const article = req.headers.host.startsWith('article.');
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>Reading list</title>
    <button onclick="this.textContent='Opened'">Open details</button>
    ${article ? '<div>'.repeat(405) + 'Details' + '</div>'.repeat(405) : ''}`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'walkthrough-omissions', dumps: [], hosts });
const address = args => pageUrl('agent.html?' + new URLSearchParams({ agent: 'aside', key: 'reading-list', ...args }));
try {
  for (const [i, host] of hosts.entries()) {
    const url = `http://${host}:${server.address().port}/read`;
    await b.ctx.page(address({ cmd: 'open', url, ...(!i ? { start: 'true' } : {}) }));
    const page = await b.ctx.target(url);
    await poll(() => page.evaluate(() => !!document.querySelector('button')), 'ready');
    await wait(850);
    await page.evaluate(() => document.querySelector('button').click());
    await wait(1350);
  }
  const command = await b.ctx.page(address({ cmd: 'stop', export: 'walkthrough' }));
  const response = await poll(() => command.evaluate(() => window.offviewResult), 'Stop with guide', 120000);
  assert.equal(response.ok, true);
  const w = response.result.walkthrough;
  assert.equal(w.status, 'done');
  const side = JSON.parse(fs.readFileSync(w.sidecar.path, 'utf8'));
  const article = side.clips.filter(c => c.site === 'article.test');
  assert.ok(article.length && w.omittedMs > 0);
  assert.ok(article.every(c => side.omitted.some(x => x.lane === c.lane && x.outFromMs <= c.outFromMs && x.outToMs >= c.outToMs)));
  const note = w.warnings.find(t => t.includes('missing'));
  assert.match(note, /of page footage, including every selected scene from one site/);
  assert.doesNotMatch(note, /\.test|https?:|\/read/);
  const guide = fs.readFileSync(w.sop.path, 'utf8');
  assert.equal(createHash('sha256').update(guide).digest('hex'), w.sop.sha256);
  assert.equal(guide.split(note).length, 2);
  assert.ok(await command.evaluate(t => document.querySelector('#result-status').innerText.includes(t), note));
  console.log('PASS: Stop discloses missing footage in warnings, visible status and paired guide:', note);
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
