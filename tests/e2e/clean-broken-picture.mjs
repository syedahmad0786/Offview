// A clean export of pages whose pictures cannot all be decoded. A page with a background picture on its body is drawn
// whole; a page whose picture breaks the decoder is drawn without it; a page that cannot be drawn for a while says so
// for that while. Every page keeps its video, and index.json lists what is missing. The decoder of this copy of the
// extension refuses two things: markup with a picture that carries MARKED, and markup with the word UNDRAWABLE. A third
// page is refused twice, after its text changed, and stays still: its picture comes back.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ffprobe, root } from './export-lib.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-broken-picture-'));
const MARKED = 'U1RPUC1IRVJF'; // base64 of a comment in the second page's picture
const svg = (color, comment) => `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><!--${comment}--><rect width="300" height="300" fill="${color}"/></svg>`;
const picture = (color, comment) => 'data:image/svg+xml;base64,' + Buffer.from(svg(color, comment)).toString('base64');
let marked = '';
for (const pad of ['', ' ', '  ']) { marked = picture('#ff00ff', pad + 'STOP-HERE'); if (marked.includes(MARKED)) break; }
assert.ok(marked.includes(MARKED));
const html = (title, style, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{margin:0;min-height:100vh;font:28px sans-serif;${style}}h1{margin:0;padding:24px;background:#1f4fd1;color:#fff}img{position:absolute;left:80px;top:300px}</style><h1>${title}</h1><p id="n" style="margin:24px">All in stock</p>${body}`;
const pages = {
  '/ground': html('Ground', `background:url("${picture('#00c8c8', 'x')}") 0 200px no-repeat`, ''),
  '/still': html('Still page', '', `<img alt="" src="${picture('#ff00ff', 'still')}">`),
  '/shelf': html('Shelf', '', `<img alt="" src="${marked}">`),
};
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(pages[req.url] || ''); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const ext = path.join(dir, 'extension');
await cp(path.join(root, 'extension'), ext, { recursive: true });
const decoder = path.join(ext, 'decoder.js'), source = await readFile(decoder, 'utf8'), at = '        const img = new Image();\n';
assert.equal(source.split(at).length, 2);
await writeFile(decoder, source.replace(at, `        if (svg.includes('${MARKED}') || svg.includes('UNDRAWABLE')) throw new Error('refused');\n` + at));
const renderer = path.join(ext, 'viewer-export.js'), code = await readFile(renderer, 'utf8'), before = '      const store = [], keys = new Set();\n';
assert.equal(code.split(before).length, 2);
await writeFile(renderer, code.replace(before, "      if ((globalThis.refused || 0) < 2 && [...units.values()].some(u => u.body.includes('Refused twice') && u.body.includes('data:image/'))) { globalThis.refused = (globalThis.refused || 0) + 1; close(); throw new Error('decode'); }\n" + before));
const downloads = path.join(dir, 'downloads');
await mkdir(downloads);
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true, downloadsPath: downloads,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1366,800'] });

function pixel(file, seconds, x, y) {
  const b = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-vf', `crop=2:2:${x}:${y}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  return [b[0], b[1], b[2]];
}
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 40);

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html');
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false } }));
  const ground = await ctx.newPage();
  await ground.goto(base + '/ground');
  const windowId = await control.evaluate(async () => (await chrome.windows.getCurrent()).id);
  const { sessionId: id } = await control.evaluate(w => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'window', windowId: w } }), windowId);
  await sleep(1000);
  const quiet = await ctx.newPage();
  await quiet.goto(base + '/still');
  await sleep(3000);
  await quiet.evaluate(() => { document.querySelector('#n').textContent = 'Refused twice'; });
  await sleep(7000);
  const shelf = await ctx.newPage();
  await shelf.goto(base + '/shelf');
  await sleep(4000);
  await shelf.evaluate(() => { document.querySelector('#n').textContent = 'UNDRAWABLE'; });
  await sleep(3000);
  await shelf.evaluate(() => { document.querySelector('#n').textContent = 'All in stock again'; });
  await sleep(6000);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', openViewer: false }));
  await sleep(2000);

  const studio = await ctx.newPage();
  await studio.setViewportSize({ width: 1366, height: 800 });
  await studio.goto(origin + 'viewer.html?session=' + id);
  await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await studio.click('#export');
  await studio.waitForSelector('#insExport[data-open]');
  await studio.click('[data-kind="video"]');
  await studio.click('[data-presentation="clean"]');
  await studio.evaluate(() => { window.__abxLastExport = null; });
  await studio.click('#insExport [data-go]');
  await studio.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
  const job = await studio.evaluate(() => window.__abxLastExport.job);
  let done;
  for (const t0 = Date.now(); ;) {
    done = ((await sw.evaluate(() => chrome.storage.local.get('abxExportJobs'))).abxExportJobs || []).find(j => j.id === job);
    if (done && !['queued', 'running', 'delivering'].includes(done.status)) break;
    assert.ok(Date.now() - t0 < 300000, 'the export timed out: ' + JSON.stringify(done));
    await sleep(500);
  }
  assert.equal(done.status, 'done', JSON.stringify(done));
  const zip = await sw.evaluate(async () => (await chrome.downloads.search({ orderBy: ['-startTime'], limit: 1 }))[0]?.filename);
  const out = path.join(dir, 'files');
  execFileSync('unzip', ['-q', zip, '-d', out]);
  const index = JSON.parse(await readFile(path.join(out, 'index.json'), 'utf8'));
  assert.equal(index.lanes.length, 3, JSON.stringify(index));
  const [first, still, second] = index.lanes, file = l => path.join(out, l.file);
  if (process.env.KEEP) console.log(JSON.stringify(index));
  for (const l of index.lanes) assert.ok(Math.abs(ffprobe(file(l)).duration * index.fps - l.frames) < .1, l.file + ' plays its index length');
  assert.equal(first.gaps, undefined, 'a background picture on the body is no gap');
  assert.ok(near(pixel(file(first), 1, 150, 500), [0, 200, 200]), 'the body\'s background picture is drawn');

  const middle = (g, lane = second) => ((g.startMs + g.endMs) / 2 - lane.startMs) / 1000;
  assert.equal(still.gaps.length, 1, JSON.stringify(still.gaps));
  assert.ok(still.gaps[0].missing === 'pictures' && still.gaps[0].endMs - still.gaps[0].startMs < 3500, JSON.stringify(still.gaps));
  assert.ok(!near(pixel(file(still), middle(still.gaps[0], still), 200, 520), [255, 0, 255]) && near(pixel(file(still), (still.gaps[0].endMs - still.startMs) / 1000 + .5, 200, 520), [255, 0, 255]), 'the picture comes back on a page that stays still');
  console.log(JSON.stringify(second.gaps));
  const page = second.gaps.filter(g => g.missing === 'page');
  assert.ok(second.endMs - second.gaps.at(-1).endMs <= 1000 / index.fps, 'a missing picture stays listed while the last picture is held');
  assert.equal(page.length, 1, 'one stretch without a page');
  assert.ok(page[0].endMs - page[0].startMs >= 2500 && page[0].endMs - page[0].startMs < 9000, JSON.stringify(page));
  assert.ok(second.gaps.some(g => g.missing === 'pictures' && g.endMs <= page[0].startMs) && second.gaps.some(g => g.missing === 'pictures' && g.startMs >= page[0].endMs));
  const blue = [31, 79, 209];
  for (const g of second.gaps.filter(g => g.endMs - g.startMs >= 500)) {
    const header = pixel(file(second), middle(g), 1400, 60);
    if (g.missing === 'page') assert.ok(near(header, [31, 29, 26]), 'a note stands for the page: ' + header);
    else {
      assert.ok(near(header, blue), 'the rest of the page is drawn: ' + header);
      assert.ok(!near(pixel(file(second), middle(g), 200, 520), [255, 0, 255]), 'only the picture is missing');
    }
  }
  console.log('clean broken picture: all checks passed');
} finally {
  await ctx.close();
  server.close();
  if (!process.env.KEEP) await rm(dir, { recursive: true, force: true }); else console.log(dir);
}
