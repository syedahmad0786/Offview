// An Aside workspace task whose work happens in background tabs while the chat runs, exported with
// Studio's one-click Export at default settings. Measures the decoded MP4: freeze ratio (ffmpeg freezedetect, 2 s),
// which lane each sampled frame shows, duration, the editor iframe bodies, the preview layout width and whether the
// conversation stands beside the pages.
// WORKSPACE_OUT keeps the files; WORKSPACE_STRICT=0 only prints the measurements.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { holdTabs } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-workspace-'));
const out = process.env.WORKSPACE_OUT || tmp;
const strict = process.env.WORKSPACE_STRICT !== '0';
const IDLE_MS = Number(process.env.WORKSPACE_IDLE_MS || 75000);
fs.mkdirSync(out, { recursive: true });
const profile = path.join(tmp, 'profile'), ext = path.resolve('extension');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'), OFFVIEW_ASIDE_DB: path.join(tmp, 'bayside.sqlite') };
const db = new DatabaseSync(env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?,?,0,?,?,?)');
let seq = 0;
const TASK = 'taskWORK0001';
const speak = (role, text, parts = [], at = Date.now()) => {
  insert.run(TASK, ++seq, at, role === 'user' ? 'input' : 'message', JSON.stringify({ message: { role, content: [...(text ? [{ type: 'text', text }] : []), ...parts] } }));
  return at;
};
const tool = (title) => speak('assistant', '', [{ type: 'toolCall', name: 'repl', arguments: { title, code: 'x' } }]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Pages: each lane has its own colour so a decoded frame says which lane it shows.
const PAGES = {
  // Orders: teal, with a hidden element the page rewrites every 400 ms (a poller nobody sees)
  '/orders': '<body style="margin:0;background:#007595;color:white;font:28px sans-serif"><div style="width:220px;height:100vh;background:#ced4da;position:fixed"></div>' +
    '<main style="margin-left:260px;padding:40px"><h1>Orders</h1><button id="go" style="font:24px sans-serif">Fulfil order</button><span id="poll" style="display:none"></span></main>' +
    '<script>let n=0;setInterval(()=>{poll.textContent="tick "+(++n)},400)</script></body>',
  // Editor: orange chrome around a rich-text editor whose body lives in a script-written about:blank iframe
  '/editor': '<body style="margin:0;background:#e8590c;font:24px sans-serif;color:white"><h1 style="margin:24px">Product editor</h1>' +
    '<iframe id="ed" style="display:block;margin:0 24px;width:calc(100% - 48px);height:520px;border:0;background:#fff"></iframe>' +
    '<script>const d=ed.contentDocument;d.open();d.write("<!doctype html><html><head><style>body{background:#ffe066;color:#222;font:26px serif;margin:0;padding:24px;min-height:480px}</style></head><body contenteditable=true><p>Draft description</p></body></html>");d.close();' +
    // a second editor the way some rich-text editors build theirs: an iframe added later, its body filled and made editable on load
    'setTimeout(()=>{const f=document.createElement("iframe");f.id="ed2";f.style.cssText="display:block;margin:12px 24px;width:calc(100% - 48px);height:160px;border:0";f.onload=()=>{const x=f.contentDocument;x.designMode="on";x.body.style.cssText="margin:0;padding:16px;background:#66d9e8;font:22px serif;min-height:130px";x.body.innerHTML="<p>SEO summary</p>"};document.body.append(f)},800);</script></body>',
  // Preview: a responsive storefront; at 900 px and wider the green hero spans the page, narrower it is a 360 px column
  '/preview': '<head><meta name="viewport" content="width=device-width"><style>body{margin:0;background:#f8f9fa;font:24px sans-serif}' +
    '.hero{background:#2b8a3e;color:white;height:640px;padding:40px;box-sizing:border-box;margin:0 auto;width:360px}@media (min-width:900px){.hero{width:100%}}</style></head>' +
    '<body><div class="hero"><h1>Storefront</h1><button id="buy" style="font:24px sans-serif">Add to cart</button></div></body>',
  // Feed: purple, a list the agent's job fills while nobody acts on the page (started by ?run)
  '/feed': '<body style="margin:0;background:#7048e8;color:white;font:22px sans-serif"><h1 style="margin:24px">Import feed</h1><ol id="l"></ol>' +
    '<script>window.run=()=>{let n=0;const t=setInterval(()=>{const li=document.createElement("li");li.textContent="Imported row "+(++n);li.style.background=n%2?"#9775fa":"#5f3dc4";l.append(li);if(l.children.length>14)l.firstChild.remove();if(n>=60)clearInterval(t)},350)}</script></body>',
};
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>' + req.url.slice(1) + '</title>' + (PAGES[req.url] || '')); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
fs.mkdirSync(profile);
execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
  env, acceptDownloads: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
// Studio's own renderer (Save as); the background export renders the same scene plan (tests/e2e/background-export.mjs).
await ctx.addInitScript(() => { window.__abxExportInStudio = true; });

const W = 160, H = 90;
// What one decoded frame shows: the lane whose colour covers it, the transcript (dark), or nothing known.
function classify(px) {
  const c = { orders: 0, editor: 0, preview: 0, feed: 0, chat: 0, yellow: 0, cyan: 0, panel: 0, greenCols: new Set() };
  for (let i = 0, p = 0; i < px.length; i += 3, p++) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    if (r < 30 && g > 95 && g < 140 && b > 125 && b < 175) c.orders++;
    else if (r > 200 && g > 70 && g < 110 && b < 40) c.editor++;
    else if (r > 230 && g > 200 && b > 80 && b < 130) c.yellow++;
    else if (r > 80 && r < 120 && g > 200 && b > 210) c.cyan++;
    else if (r > 25 && r < 65 && g > 120 && g < 155 && b > 45 && b < 85) { c.preview++; c.greenCols.add(p % W); }
    else if (r > 90 && r < 130 && g > 60 && g < 90 && b > 210) c.feed++;
    else if (r < 42 && g < 42 && b < 42) c.chat++;
    if (p % W > W * 0.72 && r > 245 && g > 240 && b > 228) c.panel++;
  }
  const lanes = ['orders', 'editor', 'preview', 'feed'].sort((a, b) => c[b] - c[a]);
  const lane = c[lanes[0]] > 900 ? lanes[0] : c.chat > 7000 ? 'chat' : '-';
  return { lane, yellow: c.yellow, greenWidth: c.greenCols.size, panel: c.panel > 900, cyan: c.cyan };
}
function measure(file, name) {
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=nb_frames,width,height', '-of', 'json', file], { encoding: 'utf8' }));
  const duration = Number(probe.format.duration);
  const freezes = [];
  const run = execFileSync('sh', ['-c', 'ffmpeg -hide_banner -i "$1" -vf freezedetect=n=0.001:d=2 -f null - 2>&1', 'x', file], { encoding: 'utf8', maxBuffer: 1 << 26 });
  for (const m of run.matchAll(/freeze_duration: ([\d.]+)/g)) freezes.push(Number(m[1]));
  const tail = /freeze_start: ([\d.]+)(?![\s\S]*freeze_end)/.exec(run);
  if (tail && freezes.length < [...run.matchAll(/freeze_start/g)].length) freezes.push(duration - Number(tail[1]));
  const frozen = freezes.reduce((a, b) => a + b, 0);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'fps=5,scale=' + W + ':' + H, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 });
  const frames = [];
  for (let b = 0; b < pixels.length; b += W * H * 3) frames.push(classify(pixels.subarray(b, b + W * H * 3)));
  const counts = {};
  for (const f of frames) counts[f.lane] = (counts[f.lane] || 0) + 1;
  const editorFrames = frames.filter(f => f.lane === 'editor');
  const previewFrames = frames.filter(f => f.lane === 'preview');
  const order = [];
  for (const f of frames) if (f.lane !== '-' && order.at(-1) !== f.lane) order.push(f.lane);
  const m = { name, durationS: +duration.toFixed(2), frozenS: +frozen.toFixed(2), freezeRatio: +(frozen / duration).toFixed(3), longestFreezeS: +Math.max(0, ...freezes).toFixed(2), freezes: freezes.length,
    samples: frames.length, lanes: counts, lanesShown: ['orders', 'editor', 'preview', 'feed'].filter(l => counts[l] >= 3).length, order: order.join('>'),
    editorBodyShown: editorFrames.filter(f => f.yellow > 400).length + '/' + editorFrames.length,
    lateEditorBodyShown: editorFrames.filter(f => f.cyan > 150).length + '/' + editorFrames.length,
    previewWidthPx: previewFrames.length ? Math.max(...previewFrames.map(f => f.greenWidth)) : 0,
    // page frames that also show the conversation panel beside the page
    pagesWithChat: frames.filter(f => f.panel && !['chat', '-'].includes(f.lane)).length + '/' + frames.filter(f => !['chat', '-'].includes(f.lane)).length };
  console.log(JSON.stringify(m));
  return m;
}

let result;
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, worker.url()).href;
  const page = async u => { const p = await ctx.newPage(); await p.goto(u); return p; };
  const settings = await page(url('settings.html#agent'));
  await settings.waitForSelector('#aside-chat');
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false, replayOffline: true } }));
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } }));
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected', null, { timeout: 30000 });
  const tabs = {};
  for (const name of ['orders', 'editor', 'preview', 'feed']) tabs[name] = await page(base + '/' + name);
  // the person's own foreground tab, unrelated to the task
  const mine = await page('about:blank');
  await mine.bringToFront();
  const ids = await settings.evaluate(async b => Object.fromEntries((await chrome.tabs.query({})).filter(t => t.url.startsWith(b)).map(t => [new URL(t.url).pathname.slice(1), t.id])), base);
  const key = 'workspace-export';
  const command = async q => {
    const p = await page(url('agent.html?agent=aside&key=' + key + '&' + q));
    await p.waitForFunction(() => window.offviewResult, null, { timeout: 180000 });
    const r = await p.evaluate(() => window.offviewResult);
    await p.close();
    assert.ok(r.ok, JSON.stringify(r.error));
    return r.result;
  };
  speak('user', 'Record this: update the product description, check the storefront and import the feed.');
  insert.run(TASK, ++seq, Date.now(), 'turnStart', JSON.stringify({ kind: 'turnStart', turnId: 'work' }));
  speak('assistant', 'I will update the product in the editor, import the feed in the background and check the storefront preview before fulfilling the order.');
  const started = await command('cmd=start&asideTask=' + TASK);
  await holdTabs(worker, key, ['orders', 'editor', 'preview', 'feed'].map(n => ids[n]));
  const t0 = Date.now();
  await sleep(1500);
  // 1. Orders: two actions
  tool('Open the order');
  await tabs.orders.mouse.move(400, 300);
  await tabs.orders.click('#go');
  await sleep(2500);
  // 2. Editor: type into the iframe body
  tool('Write the product description');
  const body = tabs.editor.frameLocator('#ed').locator('body');
  await body.click();
  await tabs.editor.keyboard.type(' Hand-thrown stoneware mug, 350 ml, dishwasher safe.', { delay: 90 });
  await sleep(1500);
  for (let i = 0; i < 6; i++) { tool('Check field ' + (i + 1)); await sleep(500); }
  speak('assistant', 'The description is saved. Now the feed import runs in the background, which takes a while; I will wait for it and check nothing else meanwhile.');
  // 3. A long idle gap: the feed fills in the background for ~20 s, the hidden poller keeps ticking, the chat says little
  await sleep(IDLE_MS * 0.2);
  await tabs.feed.evaluate(() => window.run());
  tool('Watch the import');
  await sleep(IDLE_MS * 0.4);
  speak('assistant', 'Import finished: 60 rows.');
  await sleep(IDLE_MS * 0.4);
  // 4. Preview: one click, then back to Orders
  tool('Open the storefront preview');
  await tabs.preview.mouse.move(700, 400);
  await tabs.preview.click('#buy');
  await sleep(2500);
  tool('Fulfil the order');
  await tabs.orders.mouse.move(300, 500);
  await tabs.orders.click('#go');
  await sleep(2000);
  speak('assistant', 'Result: description updated, feed imported, storefront checked and the order fulfilled.');
  await sleep(800);
  const stopped = await command('cmd=stop');
  const recordedS = (Date.now() - t0) / 1000;
  const sid = started.sessionId;
  const studio = await page(url('viewer.html?session=' + sid));
  await studio.setViewportSize({ width: 1440, height: 900 });
  await studio.waitForSelector('.tl-lab.chat-row', { timeout: 60000 });
  if (process.env.WORKSPACE_OUT) {
    const wt = await studio.evaluate(id => chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'walkthrough', id, fps: 15, speed: 1, hidden: [], keep: [] }), sid);
    const timeline = await command('cmd=timeline&id=' + sid);
    fs.writeFileSync(path.join(out, 'walkthrough-plan.json'), JSON.stringify({ ids, wt, timeline }, null, 1));
  }
  await studio.click('#export');
  const download = studio.waitForEvent('download', { timeout: 600000 });
  await studio.click('#insExport [data-go]');
  const file = path.join(out, 'studio-default.mp4');
  await (await download).saveAs(file);
  result = { recordedS: +recordedS.toFixed(1), ...measure(file, 'Studio one-click') };
  fs.writeFileSync(path.join(out, 'measure.json'), JSON.stringify(result, null, 1));
  if (strict) {
    assert.ok(result.freezeRatio <= 0.3, 'freeze ratio ' + result.freezeRatio);
    assert.ok(result.longestFreezeS < 4, 'longest freeze ' + result.longestFreezeS);
    assert.equal(result.lanesShown, 4, 'lanes shown ' + JSON.stringify(result.lanes));
    assert.ok((result.lanes.feed || 0) >= 20, 'the background import is shown while it fills ' + JSON.stringify(result.lanes));
    assert.ok((result.lanes.chat || 0) < result.samples * 0.35, 'transcript share ' + JSON.stringify(result.lanes));
    assert.ok(result.durationS >= 20, 'duration ' + result.durationS);
    const [shown, all] = result.editorBodyShown.split('/').map(Number);
    assert.ok(all && shown >= all * 0.8, 'editor body ' + result.editorBodyShown);
    const [withChat, pages] = result.pagesWithChat.split('/').map(Number);
    assert.ok(pages && withChat >= pages * 0.9, 'the conversation beside the pages ' + result.pagesWithChat);
    console.log('PASS workspace export');
  }
} finally {
  await ctx.close();
  server.close();
  if (!process.env.WORKSPACE_OUT) fs.rmSync(tmp, { recursive: true, force: true });
}
