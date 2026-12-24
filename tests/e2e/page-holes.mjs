// No hole in a film at a page change: while the next page is not there yet, the last checked picture stays. Only a page
// that takes longer than three seconds is said to be loading. In the agent's walkthrough and in Studio's, with real tab
// video and without. And a film is made at all where something is hidden by hand.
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
import { poll } from './agent-video-browser.mjs';
import { libraryProfile } from './library-lib.mjs';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const browser = process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable';
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'holes-')));
process.env.OFFVIEW_EXPORT_DIR = path.join(base, 'exports');

// A script in the head answers late: the browser has left the page before, and there is nothing yet to rebuild the next from.
const WAITS = [0, 1500, 1500, 4500], COLOURS = ['#c03030', '#3060c0', '#208040', '#a06000'];
const server = http.createServer(async (req, res) => {
  const n = Number(req.url.slice(2));
  if (req.url[1] === 's') { await delay(WAITS[n]); res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Page ${n}</title><script src="/s${n}"></script><body style="margin:0;background:${COLOURS[n]};color:#fff;font:40px sans-serif"><h1>Page ${n}</h1><button onclick="this.textContent='Done'">Go</button>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const offview = (dir, args, token) => new Promise((resolve, reject) => execFile(process.execPath, ['agent/offview.mjs', ...args, '--dir', dir],
  { timeout: 300000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } }, (error, stdout) => { try { resolve(JSON.parse(stdout)); } catch { reject(error); } }));

// Whether a page shows, five times a second: every page here has a strong colour, a card or an empty page has none.
function colours(file, [x, y]) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `fps=5,crop=8:8:iw*${x}:ih*${y},scale=1:1`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  return Array.from({ length: raw.length / 3 }, (_, i) => Math.max(...raw.subarray(i * 3, i * 3 + 3)) - Math.min(...raw.subarray(i * 3, i * 3 + 3)) > 60);
}
const pale = (seen) => { const from = seen.indexOf(true), to = seen.lastIndexOf(true); return seen.slice(from, to).filter(page => !page).length / 5; };

async function guided(dir, id, word) {
  await closeLibrary(dir);
  const library = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir), notify() {} });
  try {
    if (word) {
      const settings = await extensionPage(library, 'settings.html');
      await settings.evaluate(`chrome.storage.local.get('abxSettings').then(({ abxSettings: s = {} }) => chrome.storage.local.set({ abxSettings: { ...s, blur: { ...s.blur, terms: [${JSON.stringify(word)}] } } }))`);
    }
    const page = await extensionPage(library, 'viewer.html?session=' + id);
    await poll(() => page.evaluate(`!!window.__abx?.stage && !document.body.classList.contains('loading-tabs')`), 'Studio');
    for (const selector of ['#export', '[data-kind="video"]', '[data-presentation="guided"]', '#insExport [data-go]']) {
      await poll(() => page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
      await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    }
    const job = await poll(() => page.evaluate(`window.__abxLastExport?.status === 'background' && window.__abxLastExport.job`), 'export start', 60000);
    const done = await poll(async () => {
      const j = (await page.evaluate(`chrome.storage.local.get('abxExportJobs').then(s => s.abxExportJobs)`)).find(x => x.id === job);
      return j && !['queued', 'running', 'delivering'].includes(j.status) && j;
    }, 'export', 240000);
    assert.equal(done.status, 'done', JSON.stringify(done));
    return done.where;
  } finally { await library.close(); }
}

try {
  for (const video of ['auto', 'off']) {
    const dir = path.join(base, video);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
    const start = await offview(dir, ['start', 'Holes', '--agent-browser', '--browser', browser, '--video', video]);
    assert.ok(start.id, JSON.stringify(start));
    const driver = await chromium.connectOverCDP(start.address), page = driver.contexts()[0].pages()[0];
    for (const n of WAITS.keys()) {
      await page.goto(`http://127.0.0.1:${server.address().port}/p${n}`);
      await delay(1000);
      await page.click('button');
      await delay(1500);
    }
    await driver.close();
    assert.equal((await offview(dir, ['stop', start.id, '--agent-browser'], start.token)).state, 'saved');

    const job = await offview(dir, ['export', start.id, '--as', 'walkthrough', '--wait'], start.token);
    assert.equal(job.state, 'done', JSON.stringify(job));
    const [film, facts] = job.result.files.map(f => f.path), { omitted } = JSON.parse(fs.readFileSync(facts, 'utf8'));
    const missing = omitted.reduce((s, o) => s + (o.outToMs - o.outFromMs) / 1000, 0), gone = pale(colours(film, [.35, .5]));
    if (!job.result.rawPixels) assert.ok(omitted.length === 1 && missing > 3, 'only the page that took long is said to be missing: ' + JSON.stringify(omitted));
    assert.equal(job.result.omitted.some(x => /page footage/.test(x)), missing > 0, 'the answer says the same: ' + JSON.stringify(job.result.omitted));
    assert.ok(Math.abs(gone - missing) < .5, `what is said to be missing is what the film lacks, ${gone} s: ` + JSON.stringify(omitted));

    const studio = pale(colours(await guided(dir, start.id), [.35, .5]));
    assert.ok(studio < 5, 'Studio: ' + studio + ' s without a page');
    if (video === 'auto') assert.ok(studio < .5, 'with real video there is always a picture: ' + studio + ' s without one');
    console.log(`  --video ${video}: short waits hold the last picture; the long one is said${video === 'auto' ? ' or filmed' : ''}`);
    if (video === 'auto') {
      // a word the person listed can stand on any page, so every tab shows its rebuilt page
      const rebuilt = pale(colours(await guided(dir, start.id, 'Zebra'), [.35, .5]));
      assert.ok(rebuilt < 5, 'with a listed word: ' + rebuilt + ' s without a page');
      console.log('  and with a word the person listed, the film is made from the rebuilt pages');
    }
    await closeLibrary(dir);
  }
  console.log('PASS');
} finally {
  server.close();
  server.closeAllConnections();
  await poll(() => { try { fs.rmSync(base, { recursive: true, force: true }); return true; } catch { return false; } }, 'clean up');
}
