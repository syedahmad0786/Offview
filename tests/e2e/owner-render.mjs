import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { AGENT_DIR_ENV } from '../../agent/legacy.mjs';
import { root } from './export-lib.mjs';
import { mcpSession } from './agent-video-jobs-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

if (process.platform !== 'linux') process.exit(0);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-owner-'));
const profile = path.join(dir, 'profile'), ext = path.join(dir, 'package', 'extension');
const env = { ...process.env, XDG_CONFIG_HOME: dir, OFFVIEW_MEDIA_DIR: path.join(dir, 'media') };
for (const key of ['OFFVIEW_AGENT_DIR', AGENT_DIR_ENV, 'OFFVIEW_SESSION_KEY']) delete env[key];
const agent = name => path.join(dir, 'package', 'agent', name + '.mjs');
const cli = async (...args) => {
  const r = await promisify(execFile)(process.execPath, [agent('offview'), ...args], { env, timeout: 120000 })
    .catch(e => { if (e.stdout) return e; throw e; });
  return JSON.parse(r.stdout);
};

function inspect(video) {
  assert.equal(createHash('sha256').update(fs.readFileSync(video.path)).digest('hex'), video.sha256);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', video.path, '-vf', 'scale=320:180', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
  const stride = 320 * 180 * 3;
  assert.equal(pixels.length / stride, video.frames);
  let cyan = 0, magenta = 0, lime = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const [r, g, b] = pixels.subarray(i, i + 3);
    if (r < 50 && g > 180 && b > 180) cyan++;
    if (r > 180 && g < 50 && b > 180) magenta++;
    if (r < 50 && g > 180 && b < 50) lime++;
  }
  console.log({ frames: video.frames, cyan, magenta, lime });
  assert.equal(lime, 0, 'no synthetic window pixels');
  return { cyan, magenta };
}

let ctx, mcp;
try {
  fs.mkdirSync(profile);
  const tar = execFileSync('npm', ['pack', '--offline', '--silent', '--ignore-scripts', '--pack-destination', dir], { cwd: root, encoding: 'utf8' }).trim();
  execFileSync('tar', ['xf', path.join(dir, tar), '-C', dir]);
  execFileSync(process.execPath, [agent('install'), '--profile-dir', profile], { env });
  ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env, viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--host-resolver-rules=MAP * ~NOTFOUND'] });
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = name => new URL('/' + name, worker.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  const consent = set => settings.evaluate(set => chrome.runtime.sendMessage({ cmd: 'agent.consent', set }), set);
  await consent({ enabled: true, autoExportVideo: true, autoExportSop: true });
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { recordCanvas: true, openViewerOnStop: false, replayOffline: true } }));
  const task = 'https://chart.example/';
  await ctx.route(task, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Orders</title>
    <h1>Order totals</h1><canvas width="480" height="240"></canvas><button>Next</button>
    <script>const g=document.querySelector('canvas').getContext('2d');function draw(c){g.fillStyle=c;g.fillRect(0,0,480,240)}
    draw('cyan');document.querySelector('button').onclick=()=>draw('magenta')</script>` }));
  const aside = await ctx.newPage();
  await aside.goto(url('agent.html'));
  const ids = [];
  for (const quality of ['full', 'balanced']) {
    const page = await ctx.newPage();
    await page.goto(task);
    const tab = await settings.evaluate(async () => (await chrome.tabs.query({ url: 'https://chart.example/*' }))[0].id);
    const key = 'task-' + quality;
    const start = await cli('start', '--quality', quality, '--session-key', key);
    await holdTabs(worker, key, tab);
    assert.equal(start.recording, true, JSON.stringify(start.error));
    assert.match(start.captureNote, /canvas/i);
    const id = start.sessionId;
    ids.push(id);
    await delay(1300);
    await page.click('button');
    await delay(1300);
    const stop = quality === 'full' ? await cli('stop', id, '--export', 'none', '--session-key', key) :
      (await aside.evaluate(args => window.offview.call('stop', args, 'aside'), { id, sessionKey: key, export: 'none' })).result;
    assert.equal(stop.recording, false);
    assert.deepEqual(stop.export, { video: false, sop: false });
    await page.close();
    const reopened = await cli('show', id, '--session-key', key);
    assert.equal(reopened.recording.id, id);
    assert.equal(await settings.evaluate(async ({ id, quality }) => {
      const { openDB, get } = await import('/db.js');
      const db = await openDB();
      try {
        const s = await get(db, 'sessions', id);
        if (quality === 'balanced') {
          const { openScreenDB, putLane, putGop } = await import('/screen/store.js');
          const { packGop } = await import('/core/screen-lane.js');
          const screen = await openScreenDB();
          const lane = { sessionId: id, laneId: -1, surface: 'window', source: 'agent-app', state: 'ended',
            startedAt: s.startedAt, firstFrameAt: s.startedAt, lastFrameAt: s.endedAt, endedAt: s.endedAt, w: 320, h: 180, codec: 'avc1.42001f' };
          const chunks = [], canvas = new OffscreenCanvas(320, 180), g = canvas.getContext('2d');
          g.fillStyle = 'lime'; g.fillRect(0, 0, 320, 180);
          const encoder = new VideoEncoder({ output(c, m) {
            const data = new Uint8Array(c.byteLength);
            c.copyTo(data);
            if (m.decoderConfig) lane.decoderConfig = m.decoderConfig;
            chunks.push({ ts: c.timestamp / 1000, key: c.type === 'key', data });
          }, error(e) { throw e; } });
          encoder.configure({ codec: lane.codec, width: 320, height: 180, framerate: 10, bitrate: 500000, avc: { format: 'avc' } });
          for (const t of [s.startedAt, s.endedAt]) {
            const frame = new VideoFrame(canvas, { timestamp: t * 1000 });
            encoder.encode(frame, { keyFrame: !chunks.length });
            frame.close();
          }
          await encoder.flush();
          encoder.close();
          await putLane(screen, lane);
          const gop = packGop(chunks, lane);
          await putGop(screen, gop, { bytes: gop.bytes, frames: chunks.length, gops: 1 });
          screen.close();
        }
        return s.settings.quality === quality && s.settings.recordCanvas && !!s.endedAt;
      } finally { db.close(); }
    }, { id, quality }), true);
  }
  const [id] = ids;
  for (const cmd of ['video', 'render']) {
    assert.equal((await cli(cmd, id)).error.code, 'not_found');
    assert.equal((await cli(cmd, id, '--session-key', 'task-balanced')).error.code, 'not_found');
  }
  assert.equal((await cli('render', id, '--session-key', 'task-full')).error.code, 'forbidden');
  assert.equal((await cli('render', id, '--owner', '--session-key', 'task-balanced')).error.code, 'usage');
  assert.equal((await cli('render', 'latest', '--owner')).error.code, 'bad_request');
  assert.equal((await aside.evaluate(ids => window.offview.call('owner.render', { ids }, 'cli'), ids)).ok, false);
  const abandoned = ctx.waitForEvent('page', { timeout: 10000 });
  const timed = cli('render', id, '--owner', '--timeout', '2');
  const stale = await abandoned;
  await stale.waitForURL(url('owner-export.html'));
  await stale.waitForSelector('#allow');
  assert.equal((await timed).error.code, 'timeout');
  await stale.waitForSelector('#allow', { state: 'hidden', timeout: 3000 });
  await stale.close();
  const approval = async (allow, ...args) => {
    const opened = ctx.waitForEvent('page', { timeout: 10000 });
    const result = cli(...args);
    const tab = await opened;
    await tab.waitForURL(url('owner-export.html'));
    await tab.bringToFront();
    await tab.waitForSelector('#allow');
    assert.deepEqual(await tab.locator('li').allTextContents(), ids);
    if (allow && process.argv[2]) await tab.screenshot({ path: process.argv[2] });
    await tab.evaluate(() => document.querySelector('#allow').click());
    await tab.click(allow ? '#allow' : 'footer button:first-child');
    return result;
  };
  assert.equal((await approval(false, 'video', ...ids, '--owner')).error.code, 'forbidden');
  const batch = await approval(true, 'render', '--owner', ...ids, '--wait');
  assert.deepEqual(batch.results?.map(x => x.id), ids, JSON.stringify(batch));
  for (const item of batch.results) {
    assert.equal(item.status, 'done', JSON.stringify(item.error));
    assert.equal(item.renderer, 'page-layout');
    assert.equal(JSON.parse(fs.readFileSync(item.sidecar.path)).recording, item.id);
    const { cyan, magenta } = inspect(item.video);
    assert.ok(cyan > 500 && magenta > 500, 'initial and updated drawings');
    assert.equal((await cli('job', item.jobId, '--session-key', 'task-full')).error.code, 'not_found');
  }
  mcp = mcpSession(env);
  await mcp.request('initialize', { protocolVersion: '2025-06-18' });
  for (const name of ['offview_render', 'offview_owner_render', 'offview_frame']) {
    const response = await mcp.request('tools/call', { name, arguments: { id, sessionKey: 'task-full', ...(name === 'offview_frame' && { t: [1000] }) } });
    if (name === 'offview_owner_render') assert.equal(response.error.code, -32602);
    else assert.equal(response.result.isError, true);
  }
  const safe = await cli('direct', id, '--session-key', 'task-full', '--presentation', 'plain', '--wait');
  assert.equal(safe.status, 'done', JSON.stringify(safe.error));
  assert.deepEqual(inspect(safe.video), { cyan: 0, magenta: 0 });
  await consent({ allowExport: false });
  assert.equal((await cli('render', id, '--owner')).error.code, 'forbidden');
  console.log('PASS: packaged CLI with default folder, Full + Balanced, Stop, owner batch, denied and isolated agent controls');
} finally {
  await mcp?.close();
  await ctx?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
