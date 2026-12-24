import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { A } from '../aside-fixture.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliJson, mcpSession } from './agent-video-jobs-lib.mjs';
import { finishExport, root, startExport } from './export-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-captures-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : tmp;
const profile = path.join(tmp, 'profile'), ext = path.join(root, 'extension');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'),
  OFFVIEW_ASIDE_DB: path.join(tmp, 'bayside.sqlite') };
fs.mkdirSync(out, { recursive: true });
fs.mkdirSync(profile);
const db = new DatabaseSync(env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?, ?, 0, ?, ?, ?)');
const ask = "Record this: find out which of the world's three tallest buildings was finished most recently, and tell me its height and the year it opened. Keep the page you relied on open and close the others.";
const answer = 'Merdeka 118 was finished most recently. It is 678.9 m tall and opened in 2024.';
const typed = 'PRIVATE-TYPED-SENTINEL';
const secrets = /PRIVATE-TYPED|fixture@|Quillfeather|PHOTO SECRET|CHART SECRET|data:image|rr_dataurl/i;
const server = http.createServer((req, res) => {
  if (req.url === '/photo.svg') {
    res.setHeader('content-type', 'image/svg+xml');
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="280" height="110"><rect width="280" height="110" fill="#ff00ff"/><text x="15" y="60" font-size="26">PHOTO SECRET</text></svg>');
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Buildings by year</title>
    <body style="font:30px sans-serif;margin:40px">
    <h1>Skyline index</h1>
    <p>Burj Khalifa · Merdeka 118 · Shanghai Tower</p>
    <p style="color:#d00000">fixture@example.org</p>
    <div><img width="280" height="110" src="/photo.svg"> <canvas width="280" height="110"></canvas></div>
    <label>Private note <input style="font:26px sans-serif"></label>
    <button style="font:28px sans-serif">Most recent</button>
    <p id="answer" style="padding:28px;color:white;background:#1526b2">Compare the completion dates</p>
    <script>
      const g = document.querySelector('canvas').getContext('2d');
      g.fillStyle = '#00ffff'; g.fillRect(0, 0, 280, 110);
      g.fillStyle = 'black'; g.font = '26px sans-serif'; g.fillText('CHART SECRET', 15, 60);
      document.querySelector('button').onclick = () => {
        answer.style.background = '#037c42';
        answer.innerText = 'Merdeka 118 · 678.9 m · opened in 2024';
      };
    </script>`);
});

function inspect(file, label, personal = false) {
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=320:180', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 80 << 20 });
  const stride = 320 * 180 * 3;
  let waiting = -1, result = -1, photo = 0, canvas = 0, email = 0;
  for (let p = 0; p < pixels.length; p += stride) {
    let blue = 0, green = 0, red = 0;
    for (let i = p; i < p + stride; i += 3) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      if (r < 45 && g < 65 && b > 145) blue++;
      if (r < 35 && g > 95 && g < 155 && b < 95) green++;
      if (r > 180 && g < 50 && b > 180) photo++;
      if (r < 50 && g > 180 && b > 180) canvas++;
      if (r > 150 && r - g > 90 && Math.abs(g - b) < 20) red++;
    }
    if (blue > 500 && waiting < 0) waiting = p / stride;
    if (green > 500 && result < 0) result = p / stride;
    email = Math.max(red, email);
  }
  console.log(label, { frames: pixels.length / stride, waiting, result, photo, canvas, email });
  assert.ok(waiting >= 0 && result > waiting, 'the click changes the blue question to the green answer');
  if (personal) assert.ok(photo > 500, 'the personal MP4 still includes the saved photo');
  else assert.equal(photo + canvas, 0, 'no saved image or canvas pixels');
  assert.ok(email < 8, 'the red email and any repeated name are covered');
  return pixels.length / stride;
}

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/tallest`;
let ctx, mcp;
try {
  execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
  ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env, acceptDownloads: true,
    viewport: { width: 1280, height: 800 }, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
      '--auto-accept-this-tab-capture', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, worker.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  const downloads = [];
  ctx.on('page', p => p.on('download', item => downloads.push(item)));
  const send = message => settings.evaluate(msg => chrome.runtime.sendMessage(msg), message);
  await send({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } });
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
  const command = await ctx.newPage();
  mcp = mcpSession(env);
  await mcp.request('initialize', { protocolVersion: '2025-06-18' });
  const stored = id => settings.evaluate(async id => {
    const { openDB, dumpSession } = await import('/db.js');
    const d = await openDB();
    const { session, chunks, steps } = await dumpSession(d, id);
    d.close();
    const pictures = new Map();
    function walk(n) {
      if (n?.tagName === 'canvas' && n.attributes?.rr_dataURL) pictures.set(n.tagName, n.attributes.rr_dataURL);
      for (const child of n?.childNodes || []) walk(child);
    }
    for (const c of chunks) for (const e of c.events) {
      // a saved picture: the bytes of the address the page loaded, one event per address
      if (e.type === 5 && e.data?.tag === 'abx-asset' && /\/photo\.svg$/.test(e.data.payload?.url || '')) pictures.set('img', e.data.payload._data);
      walk(e.data?.node);
      for (const a of e.data?.adds || []) walk(a.node);
    }
    const pixels = {};
    for (const [kind, src] of pictures) {
      const image = new Image();
      image.src = src;
      await image.decode();
      const g = new OffscreenCanvas(1, 1).getContext('2d');
      g.drawImage(image, 0, 0);
      pixels[kind] = [...g.getImageData(0, 0, 1, 1).data];
    }
    return { pixels, clicked: steps.some(s => s.kind === 'click' && s.target.includes('Most recent')),
      typed: JSON.stringify(chunks).includes('PRIVATE-TYPED-SENTINEL'), ended: !!session.endedAt };
  }, id);
  // (saved pictures alone no longer send a video down this path: every case records canvas)
  for (const [kind, recordCanvas, saveImages] of [['cli', true, false], ['mcp', true, true], ['aside', true, true], ['auto', true, true]]) {
    const key = `research-${kind}`, address = args => url('agent.html?' + new URLSearchParams({ key, agent: 'aside', ...args }));
    const cli = (...args) => cliJson(env, ['--session-key', key, ...args], 150000);
    const tool = (cmd, args) => mcp.tool('offview_' + cmd, { sessionKey: key, ...args });
    const options = { recordCanvas, saveImages, fidelity: 1, quality: 'full', openViewerOnStop: false, replayOffline: true };
    await settings.evaluate(abxSettings => chrome.storage.local.set({ abxSettings }), options);
    const page = await ctx.newPage();
    if (kind === 'aside') {
      insert.run(A, 1, Date.now(), 'input', JSON.stringify({ message: { role: 'user', content: [{ type: 'text', text: ask }] } }));
      insert.run(A, 2, Date.now(), 'turnStart', '{}');
      await page.goto(address({ cmd: 'open', start: true, asideTask: A, url: base }));
      await page.waitForURL(base);
      insert.run(A, 3, Date.now(), 'message', JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'Comparing completion dates.' }] } }));
    } else await page.goto(base);
    await page.evaluate(() => document.querySelector('img').decode());
    if (kind === 'cli') await page.evaluate(() => {
      document.head.insertAdjacentHTML('beforeend', `<style>
        .shade {position:fixed;inset:0;z-index:9;pointer-events:none;background:#815220;transition:opacity .3s ease}
        @scope (.journal) { header:not(.open) .shade { opacity:0 } }
      </style>`);
      document.body.insertAdjacentHTML('afterbegin', '<header><div class="shade">Menu</div></header>');
    });
    const tabId = await settings.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u).id, base);
    const aside = async args => {
      await command.goto(address(args));
      await command.waitForFunction(() => window.offviewResult, null, { timeout: 150000 });
      const reply = await command.evaluate(() => window.offviewResult);
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      return reply.result;
    };
    const start = kind === 'aside' ? await aside({ cmd: 'status' }) : kind === 'mcp'
      ? await tool('start') : await cli('start');
    assert.equal(start.recording, true);
    if (kind !== 'aside') await holdTabs(worker, key, tabId);
    const id = start.sessionId;
    const manual = kind === 'aside' && await send({ cmd: 'start', scope: { mode: 'tab', tabIds: [tabId] } });
    await delay(950);
    if (kind === 'cli') {
      await page.evaluate(() => document.body.className = 'journal');
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.shade')).opacity === '0');
    }
    await page.fill('input', typed);
    await delay(600);
    await page.click('button');
    assert.match(await page.innerText('#answer'), /Merdeka 118.*2024/);
    if (kind === 'auto') await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<div data-name="author">Quillfeather</div>');
      document.querySelector('button').insertAdjacentHTML('afterend', '<strong style="color:#d00000">Quillfeather</strong>');
    });
    await delay(1100);
    if (manual) {
      await page.mouse.move(500, 120);
      await delay(350);
      await send({ cmd: 'stop' });
      insert.run(A, 4, Date.now(), 'message', JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'Result: ' + answer }] } }));
      insert.run(A, 5, Date.now(), 'message', JSON.stringify({ message: { role: 'assistant', content: [
        { type: 'toolCall', name: 'repl', id: 'stop', arguments: { title: 'Stop Offview' } },
      ] } }));
    }
    const before = downloads.length;
    const stop = kind === 'aside' ? await aside({ cmd: 'stop', export: 'walkthrough' }) : kind === 'mcp'
      ? await tool('stop', { export: { walkthrough: true } }) : await cli('stop', '--export', kind === 'auto' ? 'video,sop' : 'walkthrough');
    assert.equal(stop.recording, false);
    assert.equal(stop.sessionId, id);
    assert.deepEqual(await settings.evaluate(async () => (await chrome.storage.local.get('abxSettings')).abxSettings), options);
    const pixels = { ...(recordCanvas && { canvas: [0, 255, 255, 255] }), ...(saveImages && { img: [255, 0, 255, 255] }) };
    const expected = { pixels, ended: true, clicked: true, typed: true };
    assert.deepEqual(await stored(id), expected);
    const file = path.join(out, kind + '.mp4');
    if (kind === 'auto') {
      const done = await poll(async () => {
        await delay(500);
        const ae = (await cli('show', id)).recording?.autoExport;
        return ae?.video?.state === 'done' && ae.sop?.state === 'done' && ae;
      }, 'video and guide', 90000);
      await (await poll(() => downloads[before], 'browser download')).saveAs(file);
      assert.equal(downloads.length, before + 1);
      assert.match(done.video.reason, /omits saved images/);
      const guide = (await aside({ cmd: 'recording.sop', id })).markdown;
      assert.equal(createHash('sha256').update(guide).digest('hex'), done.sop.sha256);
      assert.match(guide, /Most recent/);
      assert.doesNotMatch(guide, secrets);
      inspect(file, kind);
      await ctx.addInitScript(() => {
        if (location.pathname === '/export.html' && new URLSearchParams(location.search).get('surface') === 'background') {
          parent.__abx.exportHost.launchFailed('window-open-failed');
        }
      });
      const job = await aside({ cmd: 'video', id });
      const fallback = await poll(async () => {
        if (!job.jobId) return job;
        await delay(500);
        const response = await command.evaluate(args => window.offview.call('video.status', args, 'aside'), { sessionKey: key, id, jobId: job.jobId });
        return response.ok ? response.result.status !== 'rendering' && response.result : response.error;
      }, 'protected text fallback', 60000);
      assert.equal(fallback.status, 'done', JSON.stringify(fallback));
      assert.equal(fallback.surface, 'text');
      assert.match(fallback.captureNote, /omits saved images/);
      const text = path.join(out, 'text.mp4');
      await (await poll(() => downloads[before + 1], 'text download')).saveAs(text);
      assert.equal(inspect(text, 'fallback'), fallback.frames);
    } else {
      const w = stop.walkthrough;
      assert.equal(w?.status, 'done', JSON.stringify(w)?.slice(0, 500));
      assert.match(w.warnings.join(' '), /omits saved images, canvas drawings and screen footage/);
      assert.equal(w.saved, false);
      const guide = fs.readFileSync(w.sop.path, 'utf8');
      assert.match(guide, /Clicked .*Most recent/);
      assert.match(guide, /omits saved images/);
      assert.doesNotMatch(guide + fs.readFileSync(w.sidecar.path, 'utf8') + JSON.stringify(stop), secrets);
      fs.copyFileSync(w.video.path, file);
      fs.copyFileSync(w.sop.path, path.join(out, kind + '.md'));
      assert.equal(inspect(file, kind), w.video.frames);
      if (manual) {
        assert.ok(guide.includes(ask));
        assert.ok(guide.includes('> **Result:** ' + answer));
        assert.doesNotMatch(guide, /Stop Offview/);
        assert.match(await command.innerText('#result-status'), /omits saved images/);
        await command.screenshot({ path: path.join(out, 'stop.png') });
        await command.setViewportSize({ width: 360, height: 600 });
        assert.ok(await command.locator('#result-status').evaluate(el => el.scrollWidth <= el.clientWidth));
        await command.locator('.ag-out').screenshot({ path: path.join(out, 'stop-narrow.png') });
        assert.deepEqual(await stored(manual.sessionId), expected);
        const api = (cmd, args) => command.evaluate(({ cmd, args }) => window.offview.call(cmd, args, 'aside'), { cmd, args: { id, sessionKey: key, ...args } });
        for (const cmd of ['media.frame', 'media.sheet', 'media.timeline', 'media.render']) {
          assert.equal((await api(cmd, cmd === 'media.frame' ? { t: [800] } : {})).error.code, 'forbidden', cmd);
        }
        assert.equal((await api('media.direct', { sessionKey: 'different-task' })).error.code, 'not_found');
        assert.equal((await api('media.direct', { id: manual.sessionId })).error.code, 'forbidden');
        assert.equal((await api('video.export', { id: manual.sessionId })).ok, false);
        const studio = await ctx.newPage();
        await studio.goto(url('viewer.html?session=' + manual.sessionId));
        await studio.waitForFunction(() => {
          const doc = document.querySelector('.tile iframe')?.contentDocument;
          const px = doc?.querySelector('canvas')?.getContext('2d').getImageData(1, 1, 1, 1).data;
          return px?.[1] === 255 && px[2] === 255 && doc.querySelector('img').naturalWidth === 280;
        });
        console.log('Studio canvas', await studio.evaluate(() => {
          const canvas = document.querySelector('.tile iframe').contentDocument.querySelector('canvas');
          return { bitmap: [...canvas.getContext('2d').getImageData(1, 1, 1, 1).data], width: canvas.getBoundingClientRect().width };
        }));
        await studio.screenshot({ path: path.join(out, 'studio.png') });
        await studio.evaluate(() => { window.__abxExportInStudio = true; });
        const t = await startExport(studio, { kind: 'video', cut: 'full', camera: false });
        const original = await finishExport(studio, out, t, { timeoutMs: 60000 });
        assert.equal(original.info?.status, 'done');
        inspect(original.file, 'personal', true);
        await studio.close();
      }
    }
    await page.close();
    console.log('PASS', kind);
  }
} finally {
  await mcp?.close();
  await ctx?.close();
  server.close();
  db.close();
  fs.rmSync(tmp, { force: true, recursive: true });
}
