// The photos of a page in an agent's walkthrough, recorded in Offview's hidden browser: a picture of the page's own
// site, one of another site and a background from the style sheet. Without blur they are in the video as they were on
// the page, except one that the person hid by hand; with blur on they are left out, because nothing has read what they show.
//   node tests/e2e/walkthrough-photos.mjs [outDir]
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { openBrowser } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { closeLibrary } from '../../agent/library.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { taskRoot } from '../../agent/tasks.mjs';
import { libraryProfile } from './library-lib.mjs';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp-'))), out = process.argv[2] ? path.resolve(process.argv[2]) : base;
fs.mkdirSync(out, { recursive: true });
process.env.OFFVIEW_EXPORT_DIR = path.join(base, 'exports');
const COLORS = { own: [230, 0, 200], other: [0, 200, 220], back: [120, 220, 0] };
// stripes of 20 px, half in the colour and half black: under a blur the colour is gone
const photo = color => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=black:s=320x200,format=rgb24,geq=${['r', 'g', 'b'].map((k, i) => `${k}='if(lt(mod(X,40),20),${color[i]},0)'`).join(':')}`, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-']);
const files = Object.fromEntries(Object.entries(COLORS).map(([name, color]) => [name, photo(color)]));
const serve = async page => {
  const server = http.createServer((req, res) => {
    const name = /^\/(\w+)\.png$/.exec(req.url)?.[1];
    if (files[name]) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=600' }); return res.end(files[name]); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page?.() ?? '');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
};
const other = await serve();
const server = await serve(() => `<!doctype html><title>Three photos</title><style>body{margin:0;font:28px sans-serif;background:#fff}figure{margin:20px;float:left}.back{width:320px;height:200px;background:url(/back.png)}</style>
  <h1>Three photos</h1><button onclick="this.textContent='Seen'">Look</button><br><figure><img src="/own.png" width="320" height="200"></figure>
  <figure><img src="http://localhost:${other.address().port}/other.png" width="320" height="200"></figure><figure><div class="back"></div></figure>`);

const offview = (dir, args, token) => new Promise(resolve => execFile(process.execPath, ['agent/offview.mjs', ...args, '--dir', dir],
  { timeout: 300000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } }, (error, stdout) => { try { resolve(JSON.parse(stdout)); } catch { resolve({ error: String(error), stdout }); } }));
// The most pixels of each colour in one picture of the video.
function seen(file) {
  const W = 320, H = 180, raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `fps=4,scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 }), most = { own: 0, other: 0, back: 0 };
  for (let at = 0; at < raw.length; at += W * H * 3) for (const [name, color] of Object.entries(COLORS)) {
    let n = 0;
    for (let i = at; i < at + W * H * 3; i += 3) if (color.every((c, k) => Math.abs(raw[i + k] - c) < 40)) n++;
    most[name] = Math.max(most[name], n);
  }
  return most;
}
const dir = path.join(base, 'home');
fs.mkdirSync(dir);
try {
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const start = await offview(dir, ['start', 'Photos', '--agent-browser', '--browser', process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath()]);
  assert.ok(start.id, JSON.stringify(start));
  const driver = await chromium.connectOverCDP(start.address), page = driver.contexts()[0].pages()[0];
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await delay(2500);
  await page.click('button');
  await delay(2500);
  await driver.close();
  const stopped = await offview(dir, ['stop', start.id, '--agent-browser'], start.token);
  assert.equal(stopped.state, 'saved', JSON.stringify(stopped));
  const walkthrough = async (cut, blurred, name) => {
    const queued = await offview(dir, ['export', start.id, '--as', 'walkthrough', '--presentation', cut, ...(blurred ? ['--blurred'] : [])], start.token);
    const job = await offview(dir, ['job', queued.jobId, '--wait'], start.token);
    assert.equal(job.state, 'done', JSON.stringify([queued, job]));
    assert.equal(job.result.blurred, blurred);
    const file = job.result.files.find(f => f.path.endsWith('.mp4')).path, most = seen(file);
    fs.copyFileSync(file, path.join(out, name + '.mp4'));
    const said = job.result.omitted.filter(x => x.startsWith('Real video: '));
    assert.equal(said.length, blurred ? 0 : 1, JSON.stringify(job.result.omitted));
    return { most, said: said[0], raw: job.result.rawPixels };
  };
  for (const cut of ['guided', 'plain']) for (const blurred of [false, true]) {
    const { most, said, raw } = await walkthrough(cut, blurred, `${cut}-${blurred ? 'blurred' : 'open'}`);
    // the tab was filmed: the guided film shows that, plain is drawn
    if (!blurred) assert.match(said, cut === 'guided' ? /every shot shows|\d+ of \d+ shots show/ : /drawn from the rebuilt pages\. .*--as tabs/);
    assert.equal(raw, !blurred && cut === 'guided');
    for (const [name, n] of Object.entries(most)) assert.ok(blurred ? n === 0 : n > 700, `${cut}, blur ${blurred ? 'on' : 'off'}: ${name} has ${n} pixels ${JSON.stringify(most)}`);
    console.log(`PASS ${cut}, blur ${blurred ? 'on: no photo is shown' : 'off: all three photos are in the video'} ${JSON.stringify(most)}`);
  }
  // the person hides the first photo by hand, with blur off
  await closeLibrary(dir);
  const library = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir), notify() {} });
  try {
    const studio = await extensionPage(library, 'viewer.html?session=' + start.id);
    const hidden = await studio.evaluate(`(async () => {
      const db = await import('./db.js'), d = await db.openDB(), session = await db.get(d, 'sessions', '${start.id}');
      const find = (n, tabId) => { if (n.tagName === 'img' && /own\\.png/.test(JSON.stringify(n.attributes))) session.blurNodes = [{ tabId, nodeId: n.id }]; for (const k of n.childNodes || []) find(k, tabId); };
      for (const c of (await db.dumpSession(d, session.id)).chunks) for (const e of c.events || []) if (e.type === 2) find(e.data.node, c.tabId);
      const tx = d.transaction('sessions', 'readwrite');
      tx.objectStore('sessions').put(session);
      await new Promise(r => { tx.oncomplete = r; });
      return session.blurNodes?.length || 0;
    })()`);
    assert.equal(hidden, 1);
  } finally { await library.close(); }
  const { most, said, raw } = await walkthrough('guided', false, 'guided-hidden-by-hand');
  assert.ok(!raw && /drawn from the rebuilt pages/.test(said), 'a tab with something hidden by hand never shows its real video: ' + said);
  assert.ok(most.own === 0 && most.other > 700 && most.back > 700, JSON.stringify(most));
  console.log('PASS a photo hidden by hand stays hidden with blur off ' + JSON.stringify(most));
} finally {
  await closeLibrary(dir).catch(() => {});
  server.close(); other.close();
}
process.exit(0);
