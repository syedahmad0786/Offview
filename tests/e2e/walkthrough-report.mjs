import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser, unclaimedTab } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>Parcel routing</title>
    <style>body { font: 24px system-ui; background: #fcfaf2; padding: 60px; color: #23342c }
    button, output { font: inherit; padding: 16px; margin-right: 8px }
    output { display: block; margin-top: 30px; background: #d1edda }</style>
    <h1>Parcel routing</h1><p>Order total: $85</p>
    <button onclick="window.limit=80; result.textContent='Threshold set to $80'">Set threshold</button>
    <button onclick="result.textContent=!window.limit?'Failed: missing threshold':85>=window.limit?'Priority branch':'Standard branch'">Run check</button>
    <output id="result">Ready</output>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'parcel-routing', dumps: [], hosts: ['parcels.test'] });
const call = (...args) => b.cli('--session-key', 'parcel-routing', ...args);
try {
  const page = await b.ctx.page(`http://parcels.test:${server.address().port}/orders`);
  await poll(() => page.evaluate(() => !!document.querySelector('button')), 'order form');
  const tabId = await unclaimedTab(b.settings, page, 'Parcel routing', call);
  const start = await cliHeld(b, 'parcel-routing', call, tabId);
  assert.equal(start.tabs[0].outcome, 'added');
  await call('say', 'Which branch handles this order?', '--role', 'person', '--kind', 'instruction');
  await wait(900);
  for (const [index, expected] of [[1, 'Failed: missing threshold'], [0, 'Threshold set to $80'], [1, 'Priority branch']]) {
    const point = await page.evaluate(i => {
      const { x, y, width, height } = document.querySelectorAll('button')[i].getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    }, index);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.cdp.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
    }
    const outcome = await page.evaluate(() => document.querySelector('output').textContent);
    assert.equal(outcome, expected);
    await call('note', outcome, '--title', 'Input.dispatchMouseEvent', '--tab-id', String(tabId));
    await wait(1000);
  }
  await call('say', 'The order took the priority branch.', '--kind', 'result');
  const { walkthrough: w } = await call('stop', '--export', 'walkthrough', { timeout: 180000 });
  assert.equal(w.status, 'done', w.error?.message || w.skipped);
  const guide = fs.readFileSync(w.sop.path, 'utf8');
  const side = JSON.parse(fs.readFileSync(w.sidecar.path, 'utf8'));
  assert.equal(fs.statSync(w.video.path).size, w.video.bytes);
  assert.equal(side.steps.filter(s => s.kind === 'click').length, 3);
  assert.match(guide, /Walkthrough report/);
  assert.match(guide, /Supplied message[\s\S]*Which branch handles this order\?/);
  assert.equal(guide.match(/Agent note/g)?.length, 3);
  assert.match(guide, /Run check[\s\S]*Failed: missing threshold[\s\S]*Set threshold[\s\S]*Priority branch[\s\S]*The order took the priority branch\./);
  assert.match(guide, /No structured tool calls/);
  assert.ok(guide.includes(path.basename(w.video.path)) && guide.includes(path.basename(w.sidecar.path)));
  for (const click of side.steps) {
    assert.ok(guide.includes(`R ${click.t} ms`) && guide.includes(`V ${click.outMs} ms`));
  }
  const anchors = [...guide.matchAll(/card \d+ · note · R (\d+) ms/g)].map(m => m[1]);
  assert.deepEqual(anchors, [...guide.matchAll(/R (\d+) ms · Agent note/g)].map(m => m[1]));
  const [reply] = await b.mcp([{ name: 'offview_direct', arguments: { sessionKey: 'parcel-routing', wait: true } }], { timeout: 180000 });
  const second = JSON.parse(reply.content[0].text);
  assert.equal(second.status, 'done', second.error?.message);
  for (const key of ['video', 'sidecar', 'sop']) assert.notEqual(second[key].path, w[key].path);
  for (const file of [w.video, w.sidecar, w.sop]) {
    assert.equal(createHash('sha256').update(fs.readFileSync(file.path)).digest('hex'), file.sha256);
    if (process.env.REPORT_OUT) fs.copyFileSync(file.path, path.join(process.env.REPORT_OUT, path.basename(file.path)));
  }
  console.log(`PASS: ${w.video.frames} frames, three clicks and three supplied results, clocks and hashes preserved after MCP re-export`);
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
