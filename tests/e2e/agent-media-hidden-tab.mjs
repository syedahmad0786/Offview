// Agent pictures of tabs the agent opened in the background and never showed. Aside opens its task tabs
// with chrome.tabs.create({ active: false }); such a tab is hidden from its first paint, so the recorder stores the
// page's Meta event and its first full snapshot in separate chunks. The replay window must still start each lane at
// that Meta event, or the lane reads as empty and every frame, sheet tile and rendered clip of it is left out.
// A real (headed) browser with the native bridge: two recorded tabs are opened inactive and never activated, then
// frame, sheet and render are checked on them, before and after the recording is sealed and compacted.
// Run alone: node tests/e2e/agent-media-hidden-tab.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { poll } from './agent-video-browser.mjs';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const PURPLE = [0x3b, 0x13, 0x9d], GREEN = [0x0b, 0x6e, 0x4f];
const KEY = 'hidden-task', AGENT = 'aside';
let passed = 0;
const ok = (name) => { passed++; console.log('PASS ' + name); };
function share(file, color, { at = null, tolerance = 28 } = {}) {
  const w = 320, h = 180;
  const buf = execFileSync('ffmpeg', ['-v', 'error', ...(at == null ? [] : ['-ss', (at / 1000).toFixed(3)]), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
  let n = 0;
  for (let i = 0; i < buf.length; i += 3) if (Math.abs(buf[i] - color[0]) <= tolerance && Math.abs(buf[i + 1] - color[1]) <= tolerance && Math.abs(buf[i + 2] - color[2]) <= tolerance) n++;
  return n / (w * h);
}

const server = http.createServer((req, res) => {
  const colour = req.url.startsWith('/green') ? '#0b6e4f' : '#3b139d';
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Task ' + req.url + '</title><body style="margin:0;font:16px sans-serif">' +
    '<h1 style="margin:0;height:260px;background:' + colour + ';color:#fff;padding:30px">Task page ' + req.url + '</h1>' +
    '<ol id="log"></ol><script>let n=0;setInterval(()=>{const li=document.createElement("li");li.textContent="step "+(++n);document.getElementById("log").append(li)},700)</script>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

const b = await mediaBrowser({ name: 'agent-media-hidden', dumps: [], allowLoopback: true });
try {
  const front = await b.settings.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  // every page this test opens, the agent's pages included, is created inactive, so the tab in front never changes
  let nonce = 0;
  const openInactive = async (url) => b.settings.evaluate(async (u) => (await chrome.tabs.create({ url: u, active: false })).id, url);
  const call = async (cmd, args = {}) => {
    const mark = 'r' + (++nonce);
    const url = pageUrl('agent.html?req=' + encodeURIComponent(JSON.stringify({ cmd, args: { sessionKey: KEY, ...args }, agent: AGENT })) + '#' + mark);
    const tabId = await openInactive(url);
    const page = await b.ctx.target(await poll(async () => (await b.ctx.targets()).find((t) => t.url.endsWith('#' + mark))?.url, 'the agent page'));
    await poll(() => page.evaluate(() => ['ok', 'error'].includes(document.body.dataset.state)), 'the agent page answer for ' + cmd, 240000);
    const res = await page.evaluate(() => JSON.parse(document.getElementById('result').textContent));
    await b.settings.evaluate((id) => chrome.tabs.remove(id), tabId);
    return res;
  };
  const good = async (cmd, args) => { const r = await call(cmd, args); assert.equal(r.ok, true, cmd + ': ' + JSON.stringify(r).slice(0, 600)); return r.result; };

  // ---------- two task tabs, opened in the background by the agent and never shown ----------
  const urls = [base + '/purple', base + '/green'];
  const tabIds = [];
  for (const [i, u] of urls.entries()) {
    const q = 'cmd=open&sessionKey=' + KEY + '&agent=' + AGENT + (i === 0 ? '&start=true' : '') + '&url=' + encodeURIComponent(u);
    tabIds.push(await openInactive(pageUrl('agent.html?' + q)));
    await poll(async () => (await b.settings.evaluate((id) => chrome.tabs.get(id), tabIds[i])).url === u, 'the task page ' + u, 20000);
    await new Promise((r) => setTimeout(r, 1500));
  }
  const pages = await Promise.all(urls.map((u) => b.ctx.target(u)));
  await new Promise((r) => setTimeout(r, 7000));
  const status = await good('status');
  const id = status.sessionId;
  assert.ok(id, JSON.stringify(status));
  const hiddenNow = async () => ({
    visibility: await Promise.all(pages.map((p) => p.evaluate(() => document.visibilityState))),
    active: await b.settings.evaluate(async (ids) => Promise.all(ids.map(async (x) => (await chrome.tabs.get(x)).active)), tabIds),
    front: await b.settings.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id),
  });
  const during = await hiddenNow();
  assert.deepEqual(during, { visibility: ['hidden', 'hidden'], active: [false, false], front }, 'the task tabs were never shown');
  await good('stop');
  ok('two task tabs opened with chrome.tabs.create({ active: false }) were recorded while hidden and never activated');

  // ---------- frame, before and after the recording is sealed and compacted ----------
  const timeline = await poll(async () => { const r = await call('media.timeline', { id, steps: false }); return r.ok && r.result.recording === false ? r.result : null; }, 'the timeline of the stopped recording', 60000);
  assert.equal(timeline.lanes.length, 2, JSON.stringify(timeline.lanes));
  assert.ok(timeline.lanes.every((l) => l.viewable && Number.isFinite(l.firstPageMs)), JSON.stringify(timeline.lanes));
  const colourOf = (lane) => (lane === 1 ? PURPLE : GREEN); // lanes are numbered in the order the tabs were opened
  const framesOk = async (label) => {
    for (const l of timeline.lanes) {
      const t = [l.firstPageMs + 400, Math.round((l.firstPageMs + timeline.durationMs) / 2), timeline.durationMs - 300];
      const { frames } = await good('media.frame', { id, lane: l.lane, t });
      assert.deepEqual(frames.map((f) => f.coverage), ['page', 'page', 'page'], label + ' lane ' + l.lane + ': ' + JSON.stringify(frames.map((f) => ({ ...f, data: undefined }))));
      for (const f of frames) {
        const file = path.join(b.dir, 'frame-' + l.lane + '-' + f.t + '.jpg');
        if (f.path) assert.ok(existsSync(f.path), f.path); else await writeFile(file, Buffer.from(f.data, 'base64'));
        assert.ok(share(f.path || file, colourOf(l.lane)) > 0.03, label + ': the task page is drawn in lane ' + l.lane + ' at ' + f.t);
      }
    }
  };
  await framesOk('unsealed');
  ok('frame: every time in both hidden lanes is drawn from the recorded page, before sealing');
  const sealed = () => b.settings.evaluate(async (sid) => {
    const { openDB, get } = await import(chrome.runtime.getURL('db.js'));
    const db = await openDB();
    const s = await get(db, 'sessions', sid);
    db.close();
    return !!(s?.sealedAt && s?.compactedAt);
  }, id);
  await poll(sealed, 'the recording to be sealed and compacted', 180000);
  await framesOk('sealed');
  ok('frame: the same after the recording is sealed and compacted');

  // ---------- sheet ----------
  const sheet = await good('media.sheet', { id, tiles: 8 });
  assert.ok(sheet.tiles.length >= 4, JSON.stringify(sheet.tiles));
  assert.deepEqual(sheet.tiles.filter((t) => t.coverage !== 'page'), [], 'no tile is left out: ' + JSON.stringify(sheet.tiles));
  for (const l of timeline.lanes) {
    const one = await good('media.sheet', { id, lane: l.lane, tiles: 4 });
    assert.ok(one.tiles.length >= 2 && one.tiles.every((t) => t.coverage === 'page' && t.lane === l.lane), 'lane ' + l.lane + ': ' + JSON.stringify(one.tiles));
  }
  ok('sheet: every tile of the recording and of each hidden lane is a drawn page');

  // ---------- render ----------
  const job = await good('media.render', { id, sop: false });
  assert.equal(job.status, 'done', JSON.stringify(job).slice(0, 600));
  assert.ok(existsSync(job.video.path) && statSync(job.video.path).size === job.video.bytes, JSON.stringify(job.video));
  const side = JSON.parse(readFileSync(job.sidecar.path, 'utf8'));
  assert.ok(side.clips.length >= 1, JSON.stringify(side).slice(0, 400));
  for (const c of side.clips) {
    const at = (c.outFromMs + c.outToMs) / 2;
    assert.ok(share(job.video.path, colourOf(c.lane), { at }) > 0.03, 'clip of lane ' + c.lane + ' at ' + at + ' shows its task page');
  }
  ok('render: the video is done and each clip shows its hidden task page');

  const after = await hiddenNow();
  assert.deepEqual(after, { visibility: ['hidden', 'hidden'], active: [false, false], front }, 'nothing showed the task tabs');
  ok('the task tabs stayed hidden and the tab in front never changed');
  console.log(passed + ' checks passed');
} finally {
  await b.close();
  server.close();
  await rm(b.dir, { recursive: true, force: true }).catch(() => {});
}
