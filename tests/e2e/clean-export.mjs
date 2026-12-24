// Clean per-lane export: Studio → Export → Video → Clean renders every page tab and window lane as its own
// MP4, start to end at 1×, in the background with Studio closed, delivered to the native bridge's export folder as one
// ZIP with index.json. The decoded files are checked lane by lane: length against the lane's recorded length, no
// cursor, lane header or added card, the page picture present, typed text readable and the password masked, the
// window lane's X-box mask applied, and the hidden tab left out without blocking the others.
// SHOTS=dir keeps a frame of each lane and the dialog.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { chromium } from 'playwright';
import { ffprobe, gridFrames, root } from './export-lib.mjs';
import { mcpSession } from './agent-video-jobs-lib.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-clean-export-'));
const shots = process.env.SHOTS || null;
if (shots) await mkdir(shots, { recursive: true });

// A 200×100 PNG, left half magenta, right half teal: the page's picture, served like any site image.
function png(w, h, px) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = ~0; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (~c) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(px(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const photo = png(200, 100, x => (x < 100 ? [255, 0, 255] : [0, 200, 200]));
const pageHtml = (title, color, extra = '') => '<!doctype html><meta charset="utf-8"><title>' + title + '</title>' +
  '<style>body{margin:0;background:#f6f2ea;font:28px/1.4 sans-serif;color:#1c1c1c}h1{margin:0;padding:24px;background:' + color + ';color:#fff;font:bold 40px sans-serif}' +
  'img{position:absolute;left:80px;top:420px;width:200px;height:100px}input{position:absolute;left:80px;font:32px monospace;width:520px;padding:6px;border:2px solid #555;background:#fff;color:#000}</style>' +
  '<h1>' + title + '</h1><p style="margin:24px">Inventory board</p>' + extra;
const server = http.createServer((req, res) => {
  if (req.url === '/photo.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(photo); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (req.url.startsWith('/shop')) return res.end(pageHtml('Shop floor', '#1f4fd1', '<img src="/photo.png" alt=""><input id="item" style="top:180px" placeholder="Item"><input id="pw" type="password" style="top:280px">'));
  if (req.url.startsWith('/docs')) return res.end(pageHtml('Docs board', '#0d7a3a', '<p style="margin:24px" id="n">Draft one</p>'));
  return res.end(pageHtml('Quiet page', '#8a5a00'));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const exportsDir = path.join(dir, 'exports'), profile = path.join(dir, 'profile'), packaged = path.join(dir, 'package', 'extension');
const env = { ...process.env, XDG_CONFIG_HOME: dir, OFFVIEW_EXPORT_DIR: exportsDir, OFFVIEW_MEDIA_DIR: path.join(dir, 'media') };
for (const key of ['OFFVIEW_AGENT_DIR', 'OFFVIEW_SESSION_KEY']) delete env[key];
await mkdir(profile);
const tar = execFileSync('npm', ['pack', '--offline', '--silent', '--ignore-scripts', '--pack-destination', dir], { cwd: root, encoding: 'utf8' }).trim();
execFileSync('tar', ['xf', path.join(dir, tar), '-C', dir]);
execFileSync(process.execPath, [path.join(dir, 'package', 'agent', 'install.mjs'), '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env, viewport: null, acceptDownloads: true,
  args: ['--disable-extensions-except=' + packaged, '--load-extension=' + packaged, '--window-size=1366,800'] });

function frames(file, at, w = 1920, h = 1080) {
  return execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
}
const px = (buf, x, y, w = 1920) => [buf[(y * w + x) * 3], buf[(y * w + x) * 3 + 1], buf[(y * w + x) * 3 + 2]];
function count(buf, [x0, y0, x1, y1], test, w = 1920) {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (test(px(buf, x, y, w))) n++;
  return n;
}
const near = (a, b, d = 40) => a.every((v, i) => Math.abs(v - b[i]) <= d);
async function ocr(file, at, name) {
  const png = path.join(dir, name + '.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', file, '-frames:v', '1', png]);
  if (shots) await writeFile(path.join(shots, name + '.png'), await readFile(png));
  try { return execFileSync('tesseract', [png, '-', '--psm', '3'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
}

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html#agent');
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false } }));
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
  await control.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected', null, { timeout: 30000 });

  // A real recording of one window: the shop tab all along, the docs tab opened and closed in the middle, a quiet tab.
  const win = await ctx.newPage();
  await win.setViewportSize({ width: 1280, height: 720 });
  await win.goto(base + '/shop');
  const shopTab = await control.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url === u), base + '/shop');
  const started = await control.evaluate(s => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'window', windowId: s.windowId } }), shopTab);
  assert.equal(started.recording, true, JSON.stringify(started));
  const id = started.sessionId;
  await sleep(1500);
  await win.mouse.move(1200, 640);
  await win.click('#item');
  await win.keyboard.type('blue widget qty', { delay: 40 });
  await win.click('#pw');
  await win.keyboard.type('hunter2pass', { delay: 40 });
  await win.mouse.move(1200, 640);
  const docs = await ctx.newPage();
  await docs.setViewportSize({ width: 1280, height: 720 });
  await docs.goto(base + '/docs');
  await sleep(1500);
  await docs.evaluate(() => { document.querySelector('#n').textContent = 'Draft two'; });
  const quiet = await ctx.newPage();
  await quiet.setViewportSize({ width: 1280, height: 720 });
  await quiet.goto(base + '/quiet');
  await sleep(2500);
  await docs.close();
  await win.bringToFront();
  await win.mouse.move(1210, 650);
  await sleep(3000);
  // a quiet tail: nothing happens on any page before Stop, so the open shop lane holds its last picture to Stop
  await win.evaluate(() => document.activeElement?.blur());
  await sleep(4000);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', openViewer: false }));
  await control.waitForFunction(async id => ((await chrome.storage.local.get('abxSafeCatalog')).abxSafeCatalog || {})[id]?.file, id, { timeout: 60000 });

  // A window lane beside the pages (raw video, one X-box mask over the magenta marker).
  const lane = await control.evaluate(async id => {
    const { openDB, get } = await import('./db.js');
    const db = await openDB(); const s = await get(db, 'sessions', id); db.close();
    const { openScreenDB, putLane, putGop } = await import('./screen/store.js');
    const { packGop } = await import('./core/screen-lane.js');
    const screens = await openScreenDB();
    const w = 1280, h = 720, codec = 'avc1.42001f', from = s.startedAt + 1000, to = s.endedAt - 1000;
    const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d');
    const chunks = []; let decoderConfig;
    const enc = new VideoEncoder({ output(chunk, meta) { const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data); chunks.push({ ts: chunk.timestamp / 1000, key: chunk.type === 'key', data }); decoderConfig ||= meta.decoderConfig; }, error(e) { throw e; } });
    enc.configure({ width: w, height: h, codec, framerate: 15, bitrate: 1000000, avc: { format: 'avc' } });
    let n = 0;
    for (let t = from; t < to; t += 500, n++) {
      g.fillStyle = n % 2 ? '#00cc00' : '#ffd400'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#ff00ff'; g.fillRect(280, 180, 120, 140);
      const f = new VideoFrame(cv, { timestamp: t * 1000 }); enc.encode(f, { keyFrame: true }); f.close();
    }
    await enc.flush(); enc.close();
    const meta = { sessionId: id, laneId: -1, w, h, codec, decoderConfig };
    await putLane(screens, { ...meta, source: 'extension', label: 'App window', surface: 'window', state: 'ended', frames: chunks.length, gops: 1, gaps: [{ from: from + 3000, to: from + 5000 }],
      startedAt: from, endedAt: to, firstFrameAt: from, lastFrameAt: chunks.at(-1).ts });
    await putGop(screens, packGop(chunks, meta));
    screens.close();
    const r = await chrome.runtime.sendMessage({ cmd: 'session.screenBlur', id, boxes: [{ id: 'box1', laneId: -1, x: .2, y: .2, w: .15, h: .3, from: null, to: null },
      // a timed mask that starts inside the capture gap: the held picture must be covered from then on
      { id: 'box2', laneId: -1, x: .6, y: .6, w: .2, h: .2, from: from + 3500, to: null }] });
    if (!r.ok) throw new Error('mask');
    return { from, to };
  }, id);

  const studio = await ctx.newPage();
  await studio.setViewportSize({ width: 1366, height: 800 });
  await studio.goto(origin + 'viewer.html?session=' + id);
  await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const model = await studio.evaluate(() => window.__abx.model.tabs.map(t => ({ tabId: t.tabId, kind: t.kind || 'page', title: t.title, url: t.firstUrl || t.url, start: t.start, end: t.end, closedAt: t.closedAt })));
  const session = await studio.evaluate(() => ({ start: window.__abx.model.start, end: window.__abx.model.end, endedAt: window.__abx.model.session.endedAt, startedAt: window.__abx.model.session.startedAt }));
  const pages = model.filter(t => t.kind !== 'screen');
  assert.equal(pages.length, 3, JSON.stringify(model));
  assert.ok(model.some(t => t.kind === 'screen'), 'the window lane is in Studio');
  await studio.click('#export');
  await studio.waitForSelector('#insExport[data-open]');
  await studio.click('[data-kind="video"]');
  await studio.click('[data-presentation="guided"]');
  // hide the quiet tab: it must not block the clean export
  const quietIndex = model.findIndex(t => /\/quiet/.test(t.url));
  await studio.$eval('[data-hide-tab="' + quietIndex + '"]', i => { i.checked = true; i.dispatchEvent(new Event('change')); });
  await studio.click('[data-presentation="clean"]');
  const dialog = await studio.evaluate(() => document.querySelector('#insExport').innerText);
  assert.match(dialog, /Clean · one video per lane/);
  assert.match(dialog, /Window lanes are raw video\. Only your X-box masks are applied \(2 boxes\)/);
  assert.match(dialog, /2 page tabs · 1 shared window/);
  assert.match(dialog, /1 lane is left out/);
  if (shots) await studio.screenshot({ path: path.join(shots, 'dialog-clean.png') });
  await studio.evaluate(() => { window.__abxLastExport = null; });
  await studio.click('#insExport [data-go]');
  await studio.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
  const job = await studio.evaluate(() => window.__abxLastExport.job);
  await studio.close();
  const t0 = Date.now();
  let done;
  for (;;) {
    done = ((await sw.evaluate(() => chrome.storage.local.get('abxExportJobs'))).abxExportJobs || []).find(j => j.id === job);
    if (done && !['queued', 'running', 'delivering'].includes(done.status)) break;
    assert.ok(Date.now() - t0 < 600000, 'clean export timed out: ' + JSON.stringify(done));
    await sleep(500);
  }
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.delivery, 'bridge-verified');
  assert.equal((await stat(done.where)).size, done.bytes);
  assert.ok(done.where.startsWith(path.join(exportsDir, 'videos', id)), done.where);
  assert.match(path.basename(done.where), /-clean-[0-9a-f]{8}\.zip$/);
  async function checkZip(where, label) {
    const unzip = path.join(dir, 'unzipped-' + label);
    await mkdir(unzip);
    execFileSync('unzip', ['-q', where, '-d', unzip]);
    const index = JSON.parse(await readFile(path.join(unzip, 'index.json'), 'utf8'));
    const files = (await readdir(unzip)).sort();
    assert.deepEqual(files, ['index.json', ...index.lanes.map(l => l.file)].sort());
    assert.equal(index.lanes.length, 3, JSON.stringify(index));
    assert.equal(index.pageBlur, 'off');
    assert.deepEqual(index.notIncluded.map(s => s.reason), ['hidden']);
    const report = [];
    for (const l of index.lanes) {
      const file = path.join(unzip, l.file);
      const probe = ffprobe(file);
      assert.equal(probe.width, 1920); assert.equal(probe.height, 1080);
      // a still picture is stored once: the stored pictures lie on the index's frame grid and fill it to its last frame
      const grid = gridFrames(file, index.fps);
      assert.equal(grid.frames, l.frames);
      assert.equal(grid.starts[0], 0);
      assert.equal(grid.starts.at(-1), l.frames - 1);
      assert.equal(probe.nb_frames, grid.starts.length, 'every stored picture plays');
      const tab = model.find(t => t.tabId === l.tabId);
      // the lane's recorded length: a window lane's video, a page tab's first picture to its close or Stop
      const recorded = l.kind === 'window' ? lane.to - lane.from : (tab.closedAt || session.endedAt) - tab.start;
      assert.ok(Math.abs(probe.duration * 1000 - l.durationMs) <= 1000 / index.fps + 1, l.file + ' plays its index length');
      assert.ok(Math.abs(l.durationMs - recorded) <= 1500, l.file + ' covers the lane: ' + l.durationMs + ' vs ' + recorded);
      const last = Math.max(0, probe.duration - 0.3);
      const f = frames(file, last);
      if (l.kind === 'window') {
        assert.equal(l.masks, 2);
      // inside the gap (held picture), before and after the timed mask starts: 1280→1920 is 1.5×, box2 covers 1152..1536 × 648..864
      const fill = b => count(b, [1200, 690, 1490, 820], p => near(p, [216, 209, 196], 14));
      const beforeMask = frames(file, 2.9), inMask = frames(file, 4.2);
      assert.equal(fill(beforeMask), 0, 'no mask before it starts');
      assert.ok(fill(inMask) > 30000, 'a mask starting during a hold covers the held picture: ' + fill(inMask));
      assert.ok(fill(f) > 30000, 'and stays on after the gap');
        // raw lane colours fill the frame (letterboxed to 16:9 exactly), the magenta marker is under the mask
        assert.ok(near(px(f, 100, 100), [0, 204, 0]) || near(px(f, 100, 100), [255, 212, 0]), 'window colour ' + px(f, 100, 100));
        assert.equal(count(f, [0, 0, 1920, 1080], p => p[0] > 200 && p[1] < 60 && p[2] > 200), 0, 'mask covers the marker');
        report.push({ file: l.file, kind: l.kind, durationS: probe.duration, frames: probe.nb_frames, recordedMs: recorded });
        if (shots) await ocr(file, last, label + '-lane-' + l.lane + '-window');
        continue;
      }
      const color = /shop/.test(tab.url) ? [31, 79, 209] : [13, 122, 58];
      // no lane header or card: the page's own header starts at the top-left corner
      assert.ok(near(px(f, 4, 4), color), l.file + ' top-left is the page header ' + px(f, 4, 4));
      if (/shop/.test(tab.url)) {
        // the page picture (magenta | teal), 1.5× from 1280 px
        const magenta = count(f, [120, 630, 420, 780], p => p[0] > 200 && p[1] < 60 && p[2] > 200);
        const teal = count(f, [120, 630, 420, 780], p => p[0] < 60 && p[1] > 160 && p[2] > 160);
        assert.ok(magenta > 10000 && teal > 10000, 'picture present ' + magenta + '/' + teal);
        // no cursor where the pointer rested (1200,640 → 1800,960): only page background there
        const dark = count(f, [1740, 900, 1900, 1060], p => p[0] + p[1] + p[2] < 200);
        assert.equal(dark, 0, 'no cursor drawn');
        const text = await ocr(file, last, label + '-lane-' + l.lane + '-shop');
        if (text != null) {
          assert.match(text, /blue widget qty/i, 'typed text readable: ' + text);
          assert.doesNotMatch(text, /hunter2/i, 'password masked');
        }
        // the password field: its typed characters never show (the recorder keeps no password text)
        const pwInk = count(f, [130, 440, 900, 490], p => p[0] + p[1] + p[2] < 200);
        assert.ok(pwInk < 400, 'password field shows no typed characters: ' + pwInk);
        if (session.end < session.endedAt - 1000) assert.ok(l.heldMs >= session.endedAt - session.end - 1000, 'the quiet tail is held to Stop: ' + l.heldMs);
      report.push({ file: l.file, kind: l.kind, durationS: probe.duration, frames: probe.nb_frames, recordedMs: recorded, heldMs: l.heldMs, quietTailMs: session.endedAt - session.end, magenta, teal, pwInk, ocr: text?.replace(/\s+/g, ' ').trim().slice(0, 120) });
      } else {
        if (shots) await ocr(file, last, label + '-lane-' + l.lane + '-docs');
        report.push({ file: l.file, kind: l.kind, durationS: probe.duration, frames: probe.nb_frames, recordedMs: recorded });
      }
    }
    return { index, report };
  }
  const studioCase = await checkZip(done.where, 'studio');
  console.log(JSON.stringify({ case: 'studio', ms: Date.now() - t0, zip: path.relative(dir, done.where), bytes: done.bytes, lanes: studioCase.report, index: studioCase.index.lanes.map(({ file, host, startMs, endMs, durationMs }) => ({ file, host, startMs, endMs, durationMs })) }, null, 1));

  // Offview gives a recording its revision once late writes can no longer arrive, some seconds after Stop. The approval
  // below names it, and the export above no longer takes long enough to cover that wait.
  const sealed = () => control.evaluate(async id => {
    const { openDB, get } = await import('./db.js');
    const db = await openDB();
    try { return !!(await get(db, 'sessions', id)).sourceRevision; } finally { db.close(); }
  }, id);
  for (let i = 0; !await sealed(); i++) { assert.ok(i < 120, 'the recording got its revision'); await sleep(500); }

  // The same export from the terminal: offview video ID --clean --per-lane, approved once in Offview's export tab.
  const cli = (...args) => new Promise((resolve, reject) => execFile(process.execPath, [path.join(dir, 'package', 'agent', 'offview.mjs'), ...args],
    { env, timeout: 600000 }, (e, stdout, stderr) => (stdout ? resolve({ out: JSON.parse(stdout), stderr }) : reject(e || new Error(stderr)))));
  // Studio first describes the export in a background tab; the approval tab opens after that with the description.
  const approve = async (allow, run) => {
    const before = new Set(ctx.pages());
    const result = run();
    let tab = null;
    for (let i = 0; i < 300 && !tab; i++) { await sleep(100); tab = ctx.pages().find(p => !before.has(p) && p.url().startsWith(origin + 'owner-export.html')) || null; }
    assert.ok(tab, 'the approval tab opened');
    await tab.bringToFront();
    await tab.waitForSelector('#allow');
    const text = await tab.locator('main').innerText();
    assert.match(text, /Clean export of 1 recording/);
    assert.match(text, /Window lanes are raw video\. Only the X-box masks you drew in Studio are applied/);
    assert.match(text, new RegExp(id + ' · revision '), 'the recording and its revision');
    assert.match(text, /Page blur: OFF\. Names, emails/, 'the page blur state');
    assert.match(text, /Shared window · App window · \d+:\d\d · 2 masks/, 'the window lane by what it shows, with its masks');
    assert.deepEqual(await tab.locator('ul.rv-lanes li').evaluateAll(l => l.map(x => x.textContent.split(' · ')[0])), ['Page tab', 'Shared window', 'Page tab'], 'exactly the included lanes, in order');
    assert.match(text, /Not included: Page tab · [^\n]*hidden in Studio/, 'the hidden lane is listed as left out');
    if (shots && allow) await tab.screenshot({ path: path.join(shots, 'owner-approval.png') });
    await tab.click(allow ? '#allow' : 'footer button:first-child');
    return result;
  };
  const usage = await cli('video', id, '--clean').then(r => r.out, e => e);
  assert.ok(usage.error, 'both --clean and --per-lane');
  const declined = await approve(false, () => cli('video', id, '--clean', '--per-lane'));
  assert.equal(declined.out.error.code, 'forbidden');
  const t1 = Date.now();
  const viaCli = await approve(true, () => cli('video', id, '--clean', '--per-lane'));
  assert.equal(viaCli.out.status, 'done', JSON.stringify(viaCli.out));
  assert.equal(viaCli.out.clean, true);
  assert.equal(viaCli.out.delivery, 'bridge-verified');
  assert.equal((await stat(viaCli.out.zip.path)).size, viaCli.out.zip.bytes);
  assert.deepEqual(viaCli.out.lanes.map(l => l.kind).sort(), ['page', 'page', 'window']);
  assert.ok(!ctx.pages().some(p => p.url().includes('export=clean') || p.url().includes('owner=')), 'the Studio tab it opened is closed');
  const cliCase = await checkZip(viaCli.out.zip.path, 'cli');
  console.log(JSON.stringify({ case: 'cli', ms: Date.now() - t1, zip: path.relative(dir, viaCli.out.zip.path), lanes: cliCase.report.map(r => [r.file, r.durationS]) }));

  // And from an MCP client: offview_clean_export, the same approval.
  const mcp = mcpSession(env);
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18' });
    const listed = (await mcp.request('tools/list', {})).result.tools.find(t => t.name === 'offview_clean_export');
    assert.ok(listed, 'MCP lists offview_clean_export');
    const viaMcp = await approve(true, () => mcp.tool('offview_clean_export', { ids: [id], fps: 30 }).then(out => ({ out })));
    assert.equal(viaMcp.out.status, 'done', JSON.stringify(viaMcp.out));
    const mcpCase = await checkZip(viaMcp.out.zip.path, 'mcp');
    assert.equal(mcpCase.index.fps, 30);
    console.log(JSON.stringify({ case: 'mcp', zip: path.relative(dir, viaMcp.out.zip.path), fps: mcpCase.index.fps, lanes: mcpCase.report.map(r => [r.file, r.durationS, r.frames]) }));
  } finally { await mcp.close(); }

} finally {
  await ctx.close().catch(() => {});
  server.close();
  await rm(dir, { recursive: true, force: true });
}
