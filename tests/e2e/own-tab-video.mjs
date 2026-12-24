// Real video of an agent's tabs in the browser the agent works in, taken by the extension itself (screen/tab-pictures.js):
// a normal window, minimized while the work goes on, and tabs that are never selected. Needs a screen and a window manager.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { poll } from './agent-video-browser.mjs';
import { colours, everyPicture, startedOn } from './tab-video-lib.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : Number(process.argv[i + 1]); };
const TABS = arg('tabs', 3), SECONDS = arg('seconds', 60);
// --close-notice: the person closes the browser's notice. --no-debugger: a browser that has no such permission to give. --restart: the
// extension's worker ends in the middle. --follow: the agent works in one tab after the other, mostly without input.
// --silent: the page that encodes and saves stops answering in the middle.
const CLOSE = process.argv.includes('--close-notice'), REFUSED = process.argv.includes('--no-debugger'), RESTART = process.argv.includes('--restart'), FOLLOW = process.argv.includes('--follow'), SILENT = process.argv.includes('--silent');
if (process.platform !== 'linux') { console.log('Not run: needs X11'); process.exit(0); }
const display = process.env.OFFVIEW_TEST_DISPLAY || startedOn;
assert.ok(display, 'needs a screen: run it with xvfb-run');
// a window manager is what minimizes and activates a window; one that already runs stays, and a second ends by itself
const manager = spawn('openbox', [], { stdio: 'ignore', env: { ...process.env, DISPLAY: display } });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otv-'));
const clip = path.join(dir, 'clip.webm');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:size=320x180:rate=15', '-f', 'lavfi', '-i', 'color=black:size=80x180:rate=15', '-filter_complex', "overlay=x='mod(t*160,320)'", '-t', '4', '-c:v', 'libvpx', clip]);
const movie = fs.readFileSync(clip);

// Left third: a canvas that changes ten times a second. Middle: a playing video. Right: a frame of another site.
const work = n => `<!doctype html><title>Work ${n}</title><style>body{margin:0;background:#fff}canvas,video,iframe{position:fixed;top:0;width:33vw;height:60vh;border:0;object-fit:fill}
  video{left:33vw}iframe{left:66vw}button{position:fixed;top:70vh;left:20px;width:200px;height:60px}</style>
  <canvas id=c width=100 height=100></canvas><video src=/clip.webm autoplay muted loop></video><iframe id=f></iframe><button onclick="this.textContent='Done '+(++n)">Do it</button>
  <script>var n=0,k=0;f.src='http://localhost:'+location.port+'/inside';const x=c.getContext('2d');setInterval(()=>{x.fillStyle=k++%10<5?'#e00000':'#0000e0';x.fillRect(0,0,100,100)},100)</script>`;
const pages = {
  '/person': '<!doctype html><title>Person</title><body style="margin:0;background:#ff00ff"><script>let k=0;setInterval(()=>{document.title="Person "+k++},300)</script>',
  '/inside': '<!doctype html><style>html{background:#00c000}</style><script>let k=0;setInterval(()=>{document.documentElement.style.background=k++%2?"#00c000":"#e0e000"},500)</script>',
  '/password': '<!doctype html><title>Sign in</title><body style="margin:0;background:#00e0e0"><input id=p type=text name=password value="hunter2-shown">',
};
const site = http.createServer((q, r) => {
  const url = q.url.split('?')[0];
  if (url === '/clip.webm') return r.writeHead(200, { 'Content-Type': 'video/webm' }).end(movie);
  r.writeHead(200, { 'Content-Type': 'text/html' });
  r.end(url.startsWith('/work') ? work(url.slice(5)) : pages[url] || '');
}).listen(0);
await once(site, 'listening');
const base = 'http://127.0.0.1:' + site.address().port;

async function browser(profile) {
  let ext = path.resolve('extension');
  if (REFUSED) {
    fs.cpSync(ext, path.join(dir, 'extension'), { recursive: true });
    ext = path.join(dir, 'extension');
    const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
    manifest.permissions = manifest.permissions.filter(p => p !== 'debugger' && p !== 'system.cpu');
    fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest));
  }
  const child = spawn(chromium.executablePath(), ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--password-store=basic',
    '--remote-debugging-port=0', '--disable-extensions-except=' + ext, '--load-extension=' + ext, base + '/person'], { stdio: 'ignore', env: { ...process.env, DISPLAY: display } });
  const file = path.join(profile, 'DevToolsActivePort');
  const [port, route] = await poll(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim().split('\n'), 'the browser');
  const socket = new WebSocket(`ws://127.0.0.1:${port}${route}`);
  await once(socket, 'open');
  const waiting = new Map();
  let last = 0;
  socket.onmessage = ({ data }) => { const m = JSON.parse(data), w = waiting.get(m.id); if (!w) return; waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { waiting.set(++last, { resolve, reject }); socket.send(JSON.stringify({ id: last, method, params, sessionId })); });
  const open = async url => {
    const { targetId } = await send('Target.createTarget', { url, background: true });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const evaluate = async (expression) => {
      if (typeof expression === 'function') expression = `(${expression})()`;
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    const click = async (x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId); };
    return { targetId, evaluate, click, go: to => send('Page.navigate', { url: to }, sessionId), close: () => send('Target.closeTarget', { targetId }) };
  };
  return { send, open, close: async () => { child.kill(); await once(child, 'exit'); } };
}

function realClick(x, y) {
  execFileSync('python3', ['-c', `import ctypes,time
X=ctypes.CDLL('libX11.so.6');T=ctypes.CDLL('libXtst.so.6');X.XOpenDisplay.restype=ctypes.c_void_p;d=ctypes.c_void_p(X.XOpenDisplay(b'${display}'))
T.XTestFakeMotionEvent(d,-1,${x},${y},0);X.XFlush(d);time.sleep(.3)
for down in (1,0): T.XTestFakeButtonEvent(d,1,down,0);X.XFlush(d);time.sleep(.1)
X.XSync(d,0)`]);
}

const b = await browser(path.join(dir, 'profile'));
const own = p => `chrome-extension://${EXTENSION_ID}/${p}`;
try {
  const settings = await b.open(own('settings.html'));
  await poll(() => settings.evaluate(`!!document.querySelector('#agent-on')`), 'Settings');
  assert.equal(await settings.evaluate(`document.querySelector('#tab-video').checked`), false, 'off until the person says yes');
  await settings.evaluate(`chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, tabVideo: true } })`);
  const command = async q => {
    const page = await b.open(own(`agent.html?agent=tester&key=own-tab-video-test&${q}`));
    const r = await poll(() => page.evaluate('window.offviewResult'), q, 60000);
    await page.close();
    assert.ok(r.ok, q + ': ' + JSON.stringify(r.error));
    return r.result;
  };
  const selected = () => settings.evaluate(`chrome.tabs.query({ active: true }).then(t => t.map(x => x.url))`);
  const looking = await selected();
  const { sessionId } = await command('cmd=start'); // the task's tabs open after it: one that was open before is never recorded
  const tabs = [];
  for (let i = 0; i < TABS; i++) tabs.push(await b.open(base + '/work' + i));
  const secret = await b.open(base + '/password');
  await delay(800);
  const all = await settings.evaluate(`chrome.tabs.query({}).then(t => t.map(x => ({ id: x.id, url: x.url, windowId: x.windowId })))`);
  const idOf = p => all.find(t => t.url === base + p).id;
  const ids = [...tabs.map((_, i) => idOf('/work' + i)), idOf('/password')];
  assert.ok((await command('cmd=tabs.add&tabIds=' + ids.join(','))).tabs.every(t => t.outcome === 'added'));
  const { windowId } = await b.send('Browser.getWindowForTarget', { targetId: tabs[0].targetId });
  await b.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  const from = Date.now(), slow = [];
  const made = [];
  const arrivedNow = async () => (await Promise.all(tabs.map(t => t.evaluate('n')))).reduce((a, v) => a + v, 0);
  let clicks = 0, closed = null, atClose = 0, restarted = null, silent = null, states = new Set(), later;
  const followed = [];
  if (FOLLOW) for (const [what, i, work] of [
    ['a click', 0, async () => { await tabs[0].click(100, await tabs[0].evaluate('innerHeight') * 0.7 + 30); clicks++; }],
    ['a script that scrolls', 1, () => tabs[1].evaluate(`document.body.style.height = '400vh', scrollTo(0, 900)`)],
    ['a page that opens', 2, () => tabs[2].go(base + '/work2?again')],
    ['a script in a part of the page', 1, () => tabs[1].evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id=d style="position:fixed;inset:0;overflow:auto;opacity:0.01"><p style="height:400vh"></div>'), d.scrollTo(0, 900)`)],
  ]) {
    const at = Date.now();
    await work();
    await delay(24000);
    followed.push({ what, i, at, to: Date.now() });
    states.add((await b.send('Browser.getWindowBounds', { windowId })).bounds.windowState);
  }
  while (!FOLLOW && Date.now() - from < SECONDS * 1000) {
    if (!later && Date.now() - from > SECONDS * 400) { // a tab the work opens later, as a subagent's
      later = await b.open(base + '/work-later');
      await delay(300);
      const id = await settings.evaluate(`chrome.tabs.query({ url: '${base}/work-later' }).then(t => t[0].id)`);
      assert.equal((await command('cmd=tabs.add&tabIds=' + id)).tabs[0].outcome, 'added');
      ids.push(id);
      tabs.push(later);
    }
    const t = tabs[clicks % tabs.length], at = performance.now();
    const height = await t.evaluate('innerHeight');
    await t.click(100, height * 0.7 + 30);
    slow.push(performance.now() - at);
    clicks++;
    made.push([ids[tabs.indexOf(t) < TABS ? tabs.indexOf(t) : TABS + 1], Date.now() - from]);
    if (RESTART && !restarted && Date.now() - from > SECONDS * 600) {
      const { targetInfos } = await b.send('Target.getTargets');
      await b.send('Target.closeTarget', { targetId: targetInfos.find(t => t.type === 'service_worker' && t.url.includes(EXTENSION_ID)).targetId });
      restarted = Date.now();
    }
    if (SILENT && !silent && Date.now() - from > SECONDS * 500) {
      const { targetInfos } = await b.send('Target.getTargets', { filter: [{ type: 'background_page' }] });
      const { sessionId: page } = await b.send('Target.attachToTarget', { targetId: targetInfos.find(t => t.url === own('screen/share.html')).targetId, flatten: true });
      await b.send('Runtime.evaluate', { expression: 'for (const name of Object.keys(offviewTabStream)) delete offviewTabStream[name]' }, page);
      silent = Date.now();
    }
    // The person closes the browser's notice, with a real click, and minimizes the window again.
    if (CLOSE && !closed && Date.now() - from > SECONDS * 600) {
      await b.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await b.send('Browser.setWindowBounds', { windowId, bounds: { left: 100, top: 60, width: 1200, height: 800 } });
      await delay(2500);
      const ended = () => settings.evaluate(`import('./db.js').then(async d => (await d.loadSession(await d.openDB(), '${sessionId}')).session.tabVideoLost)`);
      for (let i = 0; i < 9 && !await ended(); i++) { // Cancel is right of the middle, in the second, first or third bar
        const { left, top, width } = (await b.send('Browser.getWindowBounds', { windowId })).bounds;
        realClick(Math.round(left + width / 2 + 153), top + [171, 114, 228][i % 3]);
        await delay(700);
      }
      closed = Date.now();
      atClose = await arrivedNow();
      await b.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await delay(500);
    }
    states.add((await b.send('Browser.getWindowBounds', { windowId })).bounds.windowState);
    await delay(250);
  }
  await delay(300);
  const arrived = await arrivedNow(), arrivedAfter = arrived - atClose; // an unselected tab that was never drawn drops input
  const health = (CLOSE || REFUSED) && await command('cmd=health');
  const until = Date.now();
  const stopped = await command('cmd=stop');
  const waited = Date.now() - until;
  assert.deepEqual([...states], ['minimized']);
  assert.deepEqual(await selected(), looking, 'no other tab was selected');
  // Reading the pictures back: a hidden page's timers are slow.
  await b.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await b.send('Target.activateTarget', { targetId: settings.targetId });
  if (SILENT) {
    assert.ok(waited < 5000, 'Stop does not wait for the page: ' + waited);
    await poll(() => settings.evaluate(`import('./screen/store.js').then(async s => (await s.getLanes(await s.openScreenDB(), '${sessionId}')).every(l => l.state === 'ended'))`), 'the worker to end the videos', 20000);
  }
  const left = await settings.evaluate(`chrome.storage.local.get(null).then(() => import('./screen/store.js')).then(async s => { const db = await s.openScreenDB(); return (await s.getLanes(db, '${sessionId}')).map(({ act, decoderConfig, ...l }) => l); })`);
  const pictures = await everyPicture(settings, sessionId, [255, 0, 255]);
  const cyan = await everyPicture(settings, sessionId, [0, 224, 224]);
  const steps = await settings.evaluate(`import('./db.js').then(async d => (await d.loadSession(await d.openDB(), '${sessionId}')).steps.filter(s => s.kind === 'click').map(s => [s.tabId, s.ts, s.label]))`);
  const report = left.map(l => ({ tab: ids.indexOf(l.tabId), state: l.state, frames: l.frames, seconds: +(l.parts.filter(p => p.kind === 'video').reduce((n, p) => n + p.to - p.from, 0) / 1000).toFixed(1), parts: l.parts.map(p => `${p.kind}${p.reason ? ':' + p.reason : ''} ${((p.to - p.from) / 1000).toFixed(1)}`) }));
  slow.sort((a, z) => a - z);
  console.log(JSON.stringify({ sessionId, clicks, arrived, steps: steps.length, medianClick: Math.round(slow[slow.length >> 1]), slowest5: Math.round(slow[Math.floor(slow.length * 0.95)]), waited, report }, null, 1));
  if (steps.length !== arrived) console.log(JSON.stringify(ids), JSON.stringify(made), JSON.stringify(steps.map(([id, ts, l]) => [id, ts - from, l])));
  if (process.argv.includes('--keep')) { console.log('kept', dir); await delay(1e9); }
  assert.ok(left.every(l => l.state === 'ended'), 'every video is finished when Stop answers');
  assert.ok(left.every(l => ids.includes(l.tabId)), 'only the task\'s tabs');
  assert.ok(pictures.every(p => p.hits < 50), 'the person\'s tab is in no picture');
  assert.ok(cyan.every(p => p.hits < 50), 'nothing of the page with a readable password');
  // in the short and the interrupted runs that page has not had its turn
  assert.ok(CLOSE || REFUSED || RESTART || SILENT || left.find(l => l.tabId === idOf('/password'))?.parts.some(p => p.kind === 'gap' && p.reason === 'password'), 'and its gap says why');
  for (const { what, i, at, to } of followed) {
    // the last ten seconds: until then the tab before may keep its place, and others have their short turn
    const film = left.find(l => l.tabId === ids[i])?.parts.filter(p => p.kind === 'video').reduce((n, p) => n + Math.max(0, Math.min(p.to, to) - Math.max(p.from, to - 10000)), 0) || 0;
    console.log(what, 'in tab', i, 'live for', film, 'of the last 10000 ms; first', Math.min(...left.find(l => l.tabId === ids[i]).parts.filter(p => p.kind === 'video' && p.to > at).map(p => p.from)) - at);
    assert.ok(film > 7000, 'the live video follows ' + what);
  }
  if (REFUSED) {
    assert.match(health.recordingAlert, /does not let Offview film tabs/);
    for (const id of ids) assert.deepEqual(left.find(l => l.tabId === id).parts.map(p => [p.kind, p.reason]), [['gap', 'permission']]);
  }
  if (SILENT) {
    assert.ok(left.every(l => l.parts.at(-1).to >= silent), 'every video has an end');
    assert.ok(left.some(l => l.parts.at(-1).kind === 'gap' && l.parts.at(-1).reason === 'encoder'), 'and says why it stopped');
    assert.ok(steps.some(s => s[1] > silent + 5000), 'the pages are still recorded');
  }
  if (RESTART) for (const [i, id] of ids.entries()) {
    if (i !== TABS) assert.ok(left.find(l => l.tabId === id).parts.some(p => p.kind !== 'gap' && p.to > restarted + 3000), 'pictures again after the worker ended, tab ' + i);
  }
  if (CLOSE) {
    assert.match(health.recordingAlert, /notice about Offview was closed/);
    assert.match(stopped.recordingAlert, /notice about Offview was closed/);
    for (const id of ids) {
      const { kind, reason, from: at, to } = left.find(l => l.tabId === id).parts.at(-1);
      assert.deepEqual([kind, reason], ['gap', 'cancelled']);
      assert.ok(at < closed && to >= until, 'from the click until Stop');
    }
    // Few clicks arrive once nothing draws the tabs any more, but every one that does is recorded (below).
    assert.ok(steps.some(s => s[1] > closed) || arrivedAfter === 0, 'the pages are still recorded');
  }
  assert.equal(steps.length, arrived, 'every click a page got');
  for (const [i, id] of ids.entries()) {
    if (CLOSE || REFUSED || SILENT || id === idOf('/password')) continue;
    const lane = left.find(l => l.tabId === id);
    const part = lane?.parts.filter(p => p.kind === 'video').sort((p, q) => (q.to - q.from) - (p.to - p.from))[0];
    if (RESTART && i > TABS && !part) continue; // a new worker gives every tab its turn anew, and the run ends before this one's
    assert.ok(part, 'live video of tab ' + i);
    if (RESTART && part.to - part.from < 1500) continue; // cut short by the restart or by Stop: too little to see movement
    const seen = [];
    for (let at = part.from + 100; at < part.to; at += 250) seen.push(await colours(settings, sessionId, lane.laneId, at, [[0.16, 0.3], [0.45, 0.3], [0.52, 0.45], [0.83, 0.3]]));
    const drawn = seen.filter(Boolean), kinds = n => new Set(drawn.map(p => p[n].map(v => v >> 5).join())).size;
    const near = (p, c) => p.every((v, k) => Math.abs(v - c[k]) < 70);
    assert.ok(drawn.some(p => near(p[0], [224, 0, 0])) && drawn.some(p => near(p[0], [0, 0, 224])), 'the canvas moves in tab ' + i);
    assert.ok(Math.max(kinds(1), kinds(2)) > 1, 'the video plays in tab ' + i + ': ' + JSON.stringify(drawn.slice(0, 8)));
    assert.ok(drawn.some(p => near(p[3], [0, 192, 0])) && drawn.some(p => near(p[3], [224, 224, 0])), 'the frame of another site moves in tab ' + i);
  }
  console.log('ok');
} finally {
  await b.close().catch(() => {});
  site.closeAllConnections();
  site.close();
  manager.kill();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
