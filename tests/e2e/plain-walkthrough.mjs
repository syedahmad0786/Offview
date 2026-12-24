import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { mediaBrowser, pageUrl, unclaimedTab } from './agent-media-lib.mjs';
import { blurOn } from './blur-on.mjs';
import { poll } from './agent-video-browser.mjs';
import { holdIn } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const out = process.env.PLAIN_OUT;
const keep = (file, name) => { if (out) fs.copyFileSync(file, path.join(out, name)); };
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Dispatch board ${req.url === '/strict' ? 'strict' : 'ordinary'}</title>
    <style>
    body { margin:0; box-sizing:border-box; border:18px solid #006050; min-height:100vh;
      color:#183733; background:#fffdf6; font:24px system-ui; padding:50px 90px }
    h1 { font-size:48px; margin:12px 0 34px } p { margin:18px 0 }
    button, input { padding:12px 24px; font:inherit; border-radius:8px; border:1px solid #627472 }
    button { background:#153e37; color:white; margin-right:20px }
    output { display:block; padding:26px; margin:30px 0; background:#ecdbaa; font-weight:bold }
    #echo, #private { color:#ff00bc; font-weight:bold }
    #manual { color:#1621ec; font-weight:bold }
    </style>
    <p>Warehouse / Dispatch</p><h1>Dispatch board</h1>
    <p>Priority threshold: $80 &nbsp; · &nbsp; Order total: $85</p>
    <button onclick="result.textContent='Priority route confirmed';result.style.background='#18bb76'">Check route</button>
    <input aria-label="Reference" oninput="document.querySelector('#echo').textContent=this.value">
    <output id="result">Ready for review</output>
    <p id="manual">Internal routing label</p>
    <span id="private">parcel@example.invalid</span> <span id="echo"></span>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const b = await mediaBrowser({ name: 'plain', dumps: [], hosts: ['dispatch.test'] });
await blurOn(b.settings);
const request = 'Check whether the order qualifies for priority dispatch.';
const answer = 'The priority route was confirmed.';

function decode(file, map, { plain, manual = false } = {}) {
  const data = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=320:180', '-pix_fmt', 'rgb24',
    '-f', 'rawvideo', '-'], { maxBuffer: 128 << 20 });
  const size = 320 * 180 * 3, frames = data.length / size;
  let first = null, edges = 0, blue = 0, maskHeight = 0;
  for (let i = 0; i < frames; i++) {
    const f = data.subarray(i * size, (i + 1) * size);
    if ([321, 638, 178 * 320 + 1, 178 * 320 + 318].every(p => f[3*p] < 35 && f[3*p+1] > 70 && f[3*p+2] > 55)) edges++;
    let result = 0;
    const rows = new Set();
    for (let k = 0; k < size; k += 3) {
      const r = f[k], g = f[k+1], b = f[k+2];
      if (g > 155 && g < 210 && r < 55 && b > 90 && b < 150) result++;
      if (r > 215 && g < 100 && b > 145) rows.add(Math.floor(k / 960));
      if (r < 115 && g < 115 && b > 185) blue++;
    }
    maskHeight = Math.max(maskHeight, rows.size);
    if (first == null && result > 200) first = i;
  }
  console.log(path.basename(file), { frames, edges, first, maskHeight, blue });
  assert.equal(frames, map.frames);
  assert.ok(maskHeight <= 3, 'the typed echo and email may show mask dots, not letters');
  if (manual) assert.equal(blue, 0, 'manually hidden label');
  if (!plain) return assert.equal(edges, 0);
  assert.equal(edges, frames, 'all four corners on every frame');
  const click = map.steps.find(s => s.kind === 'click');
  assert.ok(first != null && Math.abs(first * 1000 / map.fps - click.outMs) <= 110, 'output changes on click');
  assert.ok(map.durationMs - click.outMs > 2200, 'real wait through Stop');
  return blue;
}

function inspect(job, plain, manual = false) {
  assert.equal(job.status, 'done', JSON.stringify(job.error || job.skipped));
  assert.equal(job.renderer, 'page-layout');
  assert.equal(job.omittedMs, 0);
  const guide = fs.readFileSync(job.sop.path, 'utf8');
  const map = JSON.parse(fs.readFileSync(job.sidecar.path));
  assert.ok(guide.includes(request) && guide.includes(answer) && guide.includes('### Playwright'));
  assert.doesNotMatch(guide + JSON.stringify(map), /parcel@example|CobaltWren/);
  assert.ok(guide.includes(path.basename(job.video.path)));
  if (plain) {
    assert.equal(job.saved, false);
    assert.deepEqual([map.cards, map.captions, map.omitted], [[], [], []]);
    assert.deepEqual(map.messages.map(m => m.kind), ['instruction', 'result']);
    assert.equal(map.notes.length, 1);
    assert.equal(map.clips.length, 1);
    const [clip] = map.clips;
    assert.equal(clip.speed, 1);
    assert.equal(clip.srcToMs, map.recordingMs);
    assert.ok(Math.abs(map.recordingMs - clip.srcFromMs - map.durationMs) < 1000 / map.fps);
    assert.match(guide, /Recording \d+:\d+\.\d+ · Video \d+:\d+\.\d+/);
    assert.doesNotMatch(guide, /card \d+/);
  } else {
    assert.ok(map.cards.length >= 3 && map.cards.some(c => c.title === 'Playwright'));
    assert.match(guide, /card \d+ · note/);
  }
  const blue = decode(job.video.path, map, { plain, manual });
  if (plain && !manual) assert.ok(blue > 0, 'manual-mask positive control');
  for (const file of [job.video, job.sop, job.sidecar]) {
    assert.equal(createHash('sha256').update(fs.readFileSync(file.path)).digest('hex'), file.sha256);
    keep(file.path, path.basename(file.path));
  }
  return map;
}

try {
  for (const strict of [false, true]) {
    const key = strict ? 'strict' : 'ordinary';
    const cli = (...args) => b.cli('--session-key', key, ...args, { timeout: 180000 });
    const page = await b.ctx.page(`http://dispatch.test:${server.address().port}/${key}`);
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await poll(() => page.evaluate(() => !!document.querySelector('button')), 'dispatch board');
    const tabId = await unclaimedTab(b.settings, page, 'Dispatch board ' + key, cli);
    const start = await cli('start', ...(strict ? ['--strict'] : []));
    assert.ok(start.recording, JSON.stringify(start.error));
    await holdIn(b.ctx, key, tabId);
    await cli('say', request, '--role', 'person', '--kind', 'instruction');
    await wait(800);
    await page.evaluate(() => document.querySelector('input').focus());
    await page.cdp.send('Input.insertText', { text: 'CobaltWren' });
    await wait(700);
    const point = await page.evaluate(() => {
      const r = document.querySelector('button').getBoundingClientRect();
      return { x: r.x + 20, y: r.y + 20 };
    });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.cdp.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
    }
    assert.equal(await page.evaluate(() => document.querySelector('output').textContent), 'Priority route confirmed');
    await cli('note', 'Checked the dispatch result.', '--title', 'Playwright', '--tab-id', tabId);
    await cli('say', answer, '--kind', 'result');
    await wait(2300);
    const stop = strict ? JSON.parse((await b.mcp([{ name: 'offview_stop', arguments: {
      sessionKey: key, presentation: 'plain', export: { walkthrough: true } } }]))[0].content[0].text)
      : await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
    const w = stop.walkthrough;
    const map = inspect(w, true);
    assert.equal(await b.settings.evaluate(async id => {
      const { get, openDB } = await import(chrome.runtime.getURL('db.js'));
      return !!(await get(await openDB(), 'sessions', id)).settings.strictPrivacy;
    }, w.id), strict);
    if (strict) continue;
    const guided = await cli('direct', w.id, '--presentation', 'guided', '--cut', 'full', '--zoom', 'false', '--wait');
    inspect(guided, false);
    const edits = (await cli('timeline', w.id)).edits;
    const browser = await cli('video', w.id, '--presentation', 'plain');
    const status = browser.jobId ? await cli('video-status', w.id, browser.jobId, '--wait') : browser;
    assert.deepEqual([status.status, status.cut, status.presentation, status.cardsMs, status.leftOutMs], ['done', 'full', 'plain', 0, 0]);
    const download = await poll(() => b.ctx.downloads[0], 'browser download');
    decode(download.file, { ...map, frames: status.frames }, { plain: true });
    keep(download.file, 'browser.mp4');
    const viewer = await b.ctx.page(pageUrl('viewer.html?session=' + w.id));
    const open = async () => {
      await poll(() => viewer.evaluate(() => !!window.__abx?.model), 'Studio');
      await viewer.evaluate(() => document.querySelector('#export').click());
      await poll(() => viewer.evaluate(() => !!document.querySelector('[data-presentation=plain]')), 'presentation');
    };
    await open();
    const choose = style => viewer.evaluate(s => document.querySelector('[data-presentation=' + s + ']').click(), style);
    assert.ok(await viewer.evaluate(() => document.querySelector('#stage').classList.contains('st-plain')));
    await choose('guided');
    assert.ok(await viewer.evaluate(() => !!document.querySelector('[data-length=full]')));
    await choose('plain');
    await wait(500);
    if (out) fs.writeFileSync(path.join(out, 'Studio.png'), Buffer.from((await viewer.cdp.send('Page.captureScreenshot')).data, 'base64'));
    await viewer.evaluate(() => {
      window.__abxExportInStudio = true;
      document.querySelector('#insExport [data-go]').click();
    });
    const studio = await poll(() => b.ctx.downloads[1], 'Studio download', 90000);
    decode(studio.file, { ...map, frames: status.frames }, { plain: true });
    keep(studio.file, 'Studio.mp4');
    await viewer.evaluate(async ({ id, tabId }) => {
      const r = window.__abx.stage.tiles.get(tabId).r;
      const nodeId = r.getMirror().getId(r.iframe.contentDocument.querySelector('#manual'));
      if (nodeId < 1) throw Error('No label to hide');
      await chrome.runtime.sendMessage({ cmd: 'session.blurNodes', id, blurNodes: [{ tabId, nodeId }] });
    }, { id: w.id, tabId });
    const again = await cli('direct', w.id, '--presentation', 'plain', '--wait');
    inspect(again, true, true);
    assert.deepEqual((await cli('timeline', w.id)).edits, edits);
    for (const k of ['video', 'sop', 'sidecar']) {
      assert.equal(new Set([w, guided, again].map(x => x[k].path)).size, 3);
      assert.equal(createHash('sha256').update(fs.readFileSync(w[k].path)).digest('hex'), w[k].sha256);
    }
    await b.settings.evaluate(async ({ id, tabId }) => {
      const { abxViewer } = await chrome.storage.local.get('abxViewer');
      await chrome.storage.local.set({ abxViewer: { ...abxViewer, ['exportHidden:' + id]: [tabId] } });
    }, { id: w.id, tabId });
    const refused = await cli('direct', w.id, '--presentation', 'plain', '--wait');
    assert.match(JSON.stringify(refused), /hidden from export/);
  }
  console.log('PASS: protected Plain and Guided, CLI and MCP Stop, Studio, browser download, manual masks and exclusions');
} finally {
  await b.close();
  server.close();
  fs.rmSync(b.dir, { recursive: true, force: true });
}
