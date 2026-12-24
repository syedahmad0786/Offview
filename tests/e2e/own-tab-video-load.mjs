// What filming costs a browser with many open tabs: the processor time of its main process, of Offview and of the pages,
// how long Offview's own commands take, and whether the page recording keeps every tab. Needs a screen.
//   node tests/e2e/own-tab-video-load.mjs [--open 150] [--sites 80] [--seconds 60] [--off]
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

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : Number(process.argv[i + 1]); };
const OPEN = arg('open', 150), SITES = arg('sites', 80), SECONDS = arg('seconds', 60), FILM = !process.argv.includes('--off');
const display = process.env.OFFVIEW_TEST_DISPLAY || ':9', dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otl-'));
const extension = process.env.EXTENSION_DIR || path.resolve('extension');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30', '-t', '6', '-c:v', 'libvpx', '-b:v', '3M', path.join(dir, 'clip.webm')]);
const movie = fs.readFileSync(path.join(dir, 'clip.webm'));
const text = Array.from({ length: 400 }, (_, i) => `<p>Paragraph ${i} of an ordinary long article with <a href="#">links</a> and words.</p>`).join('');
const icon = `<link rel=icon href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 9 9'><rect width='9' height='9' fill='teal'/>${'<!-- a favicon that carries weight -->'.repeat(60)}</svg>">`;
const pages = {
  '/other': `<!doctype html><title>Other</title>${icon}<body>${text}`,
  '/video': `<!doctype html><title>Video</title>${icon}<video src=/clip.webm autoplay muted loop style="width:100%"></video>${text}`,
  // A page as many real ones are: frames of other sites come, go and load, and small things move.
  '/busy': `<!doctype html><title>Busy</title>${icon}<div id=ads></div><div id=t></div>${text}<script>let n=0;setInterval(()=>{n++;t.textContent='Tick '+n;const f=document.createElement('iframe');f.width=300;f.height=120;f.src='http://ad'+n%5+'.localhost:'+location.port+'/ad?'+n;ads.prepend(f);while(ads.childElementCount>6)ads.lastChild.remove()},400)</script>`,
  '/ad': '<!doctype html><body style="background:#cde">Ad<script>let n=0;setInterval(()=>{document.body.style.background=n++%2?"#cde":"#edc"},250);console.log("ad")</script>',
  '/article': `<!doctype html><title>Article</title>${icon}<body>${text}`,
};
const site = http.createServer((q, r) => {
  const url = q.url.split('?')[0];
  if (url === '/clip.webm') return r.writeHead(200, { 'Content-Type': 'video/webm' }).end(movie);
  r.writeHead(200, { 'Content-Type': 'text/html' }).end(pages[url] || '');
}).listen(0);
await once(site, 'listening');
const { port } = site.address(), at = (host, p) => `http://${host}:${port}${p}`;

const child = spawn(chromium.executablePath(), ['--user-data-dir=' + path.join(dir, 'profile'), '--no-first-run', '--no-default-browser-check', '--password-store=basic',
  '--remote-debugging-port=0', '--disable-extensions-except=' + extension, '--load-extension=' + extension, at('127.0.0.1', '/other')], { stdio: 'ignore', env: { ...process.env, DISPLAY: display } });
const file = path.join(dir, 'profile', 'DevToolsActivePort');
const [devtools, route] = await poll(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim().split('\n'), 'the browser');
const socket = new WebSocket(`ws://127.0.0.1:${devtools}${route}`);
await once(socket, 'open');
const waiting = new Map();
let last = 0;
socket.onmessage = ({ data }) => { const m = JSON.parse(data), w = waiting.get(m.id); if (!w) return; waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); };
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { waiting.set(++last, { resolve, reject }); socket.send(JSON.stringify({ id: last, method, params, sessionId })); });
const attach = async targetId => {
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  return async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
};
const open = async url => { const { targetId } = await send('Target.createTarget', { url, background: true }); return targetId; };

// Seconds of processor time by kind of process.
const tick = Number(execFileSync('getconf', ['CLK_TCK']));
let offviewPid = null;
function spent() {
  const sums = { main: 0, offview: 0, gpu: 0, pages: 0, other: 0 };
  let count = 0;
  for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!args.includes(dir) && !args.includes('--type=')) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
      const kind = !args.includes('--type=') ? 'main' : args.includes('--extension-process') ? 'offview' : args.includes('--type=gpu') ? 'gpu' : args.includes('--type=renderer') ? 'pages' : 'other';
      sums[kind] += (Number(stat[11]) + Number(stat[12])) / tick;
      count++;
    } catch { /* it ended */ }
  }
  return { sums, count };
}
// The same for the threads of the main process: its own, and those that make the pictures.
const threads = () => Object.fromEntries(Object.entries(Object.groupBy(fs.readdirSync(`/proc/${child.pid}/task`).map(id => {
  try { const [head, rest] = fs.readFileSync(`/proc/${child.pid}/task/${id}/stat`, 'utf8').split(') '), v = rest.split(' '); return { name: head.split('(')[1].replace(/\d+$/, ''), s: (Number(v[11]) + Number(v[12])) / tick }; } catch { return { name: 'gone', s: 0 }; }
}), t => t.name)).map(([k, list]) => [k, list.reduce((n, t) => n + t.s, 0)]));
const stolen = () => { const v = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number); return { stolen: v[7], all: v.slice(0, 8).reduce((a, n) => a + n) }; };

try {
  const page = p => `chrome-extension://${EXTENSION_ID}/${p}`;
  const settings = await attach(await open(page('settings.html')));
  await poll(() => settings(`!!document.querySelector('#agent-on')`), 'Settings');
  await settings(`chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, tabVideo: ${FILM} } })`);
  const command = async q => {
    const targetId = await open(page(`agent.html?agent=tester&key=load-test&${q}`)), evaluate = await attach(targetId), from = performance.now();
    const r = await poll(() => evaluate('window.offviewResult'), q, 120000);
    await send('Target.closeTarget', { targetId });
    if (!r.ok) throw new Error(q + ': ' + JSON.stringify(r.error));
    return { ...r.result, took: Math.round(performance.now() - from) };
  };
  for (let i = 0; i < OPEN; i++) { await open(at(`s${i % SITES}.localhost`, '/other')); if (i % 10 === 9) await delay(700); }
  await delay(5000);
  const { sessionId } = await command('cmd=start');
  const work = [];
  for (const p of ['/video', '/busy', '/article']) work.push(await open(at('work.localhost', p)));
  await delay(1500);
  const ids = await settings(`chrome.tabs.query({}).then(all => all.filter(t => t.url.includes('//work.localhost')).map(t => t.id))`);
  await command('cmd=tabs.add&tabIds=' + ids.join(','));
  const threads0 = threads(), before = spent(), s0 = stolen(), from = Date.now(), status = [], lines = [];
  let prior = before.sums, priorAt = from;
  while (Date.now() - from < SECONDS * 1000) {
    await delay(5000);
    const { took } = await command('cmd=status');
    status.push(took);
    const now = spent().sums, t = Date.now();
    lines.push(Object.fromEntries(Object.keys(now).map(k => [k, +((now[k] - prior[k]) / (t - priorAt) * 1000).toFixed(2)])));
    prior = now; priorAt = t;
  }
  const threads1 = threads(), s1 = stolen(), seconds = (Date.now() - from) / 1000, end = spent();
  const stop = await command('cmd=stop');
  const lanes = await settings(`import('./screen/store.js').then(async s => (await s.getLanes(await s.openScreenDB(), '${sessionId}')).map(l => ({ tab: ${JSON.stringify(ids)}.indexOf(l.tabId), frames: l.frames, parts: l.parts.map(p => p.kind + (p.reason ? ':' + p.reason : '') + ' ' + ((p.to - p.from) / 1000).toFixed(1)).slice(0, 14).join(', '), n: l.parts.length })))`);
  const saved = await settings(`import('./db.js').then(async d => { const s = await d.loadSession(await d.openDB(), '${sessionId}'); return ${JSON.stringify(ids)}.map(id => s.chunks.filter(c => c.tabId === id).length); })`);
  console.log(JSON.stringify({ film: FILM, tabs: OPEN, processes: end.count, stolenPercent: Math.round((s1.stolen - s0.stolen) / (s1.all - s0.all) * 100),
    cores: Object.fromEntries(Object.keys(end.sums).map(k => [k, +((end.sums[k] - before.sums[k]) / seconds).toFixed(2)])),
    mainThreads: Object.fromEntries(Object.entries(threads1).map(([k, v]) => [k, +((v - (threads0[k] || 0)) / seconds).toFixed(3)]).filter(([, v]) => v > 0.005)), status, stop: stop.took, events: saved, lanes }, null, 1));
  console.log(lines.map(l => JSON.stringify(l)).join('\n'));
} finally {
  child.kill();
  await once(child, 'exit').catch(() => {});
  site.closeAllConnections(); site.close();
  await delay(500);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
}
