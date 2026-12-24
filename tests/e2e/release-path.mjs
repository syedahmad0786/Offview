#!/usr/bin/env node
// Release path. One script that grades the whole background-recorder goal from the
// release archive, on a clean account, with no display. Each step is pass, fail,
// or "not built yet". A missing command, file or field is never a pass. "not run"
// is only for a platform check this machine cannot execute, and it is not a pass.
//
//   node tests/e2e/release-path.mjs
//   node tests/e2e/release-path.mjs --browser stock|testing|both
//   node tests/e2e/release-path.mjs --launch-daemon          macOS only
//   node tests/e2e/release-path.mjs --scheduled-task         Windows only
//   node tests/e2e/release-path.mjs --watch-focus            needs a display session
//   node tests/e2e/release-path.mjs --signin                 needs a display session
//   node tests/e2e/release-path.mjs --strict                 exit 1 unless every required step passed
//   node tests/e2e/release-path.mjs --out DIR                write summary.json and summary.txt
//
// Exit 0 means no step failed. It does not mean the goal is met. The summary says
// "incomplete" until every required step passed. Exit 1 means a step failed, the
// archive could not be built, or --strict found a step that is not a pass.
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promises as dns } from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DebugPipe } from '../../agent/relay.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { exportAll, KINDS, missingTools, openExports, outputPage, readerWorks, readStored, recordWork, replay, replayProblems, searchSecrets, secondComputer } from './release-outputs.mjs';

const parentDisplay = process.env.DISPLAY || '';
const parentWayland = process.env.WAYLAND_DISPLAY || '';
for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) {
  delete process.env[key];
}

const SECRET_PASS = 'harbor-pass-8841';
const SECRET_CARD = '4242424242424242';
const CHAT_WORDS = ['harbor', 'is', 'calm', 'at', 'dusk'];
const CHAT_SENTENCE = CHAT_WORDS.join(' ');
const UNRELATED = 'not-opened-9f3c';
const ANALYTICS_HOST = 'us.i.posthog.com';
const CLICK_MEDIAN_MS = 100;
const CLICK_TAIL_MS = 250;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const browserChoice = option('--browser', 'both');
const outDir = option('--out', '');
const givenArchive = option('--archive', '');
const strict = flag('--strict');
const wantDaemon = flag('--launch-daemon');
const wantTask = flag('--scheduled-task');
const wantFocus = flag('--watch-focus');
const wantSignin = flag('--signin');

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-home-')));
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-work-')));
const agentDir = path.join(home, 'agent');
fs.mkdirSync(agentDir, { recursive: true });
const steps = [];
const required = new Set([
  'archive', 'install', 'start', 'tabs', 'steady', 'chat', 'chat-turns', 'stop', 'replay', 'exports',
  'secrets', 'network', 'windows', 'offline', 'uninstall', 'kill-lag', 'pause', 'tab-video',
]);
let archiveRoot = '';
let offview = '';
let packFile = '';
let productCwd = '';
let modules = null;
let testingBinary = '';
const watches = { sockets: [], displayFds: [], requests: [] };
let site = null;
let server = null;
let innerServer = null;

function record(id, title, status, detail, extra = {}) {
  const row = { id, title, status, detail: String(detail || '').slice(0, 4000), ...extra };
  steps.push(row);
  const label = status === 'pass' ? 'pass' : status === 'fail' ? 'FAIL' : status;
  console.log(`${label.padEnd(14)} ${id.padEnd(18)} ${title}`);
  if (status !== 'pass' && detail) console.log('               ' + String(detail).split('\n')[0].slice(0, 220));
  return row;
}

function run(cmd, argv, opts = {}) {
  const result = spawnSync(cmd, argv, {
    encoding: 'utf8', timeout: opts.timeout ?? 90000, cwd: opts.cwd || work,
    env: opts.env || process.env, windowsHide: true,
  });
  return {
    status: result.status, signal: result.signal, error: result.error ? result.error.message : '',
    stdout: result.stdout || '', stderr: result.stderr || '',
  };
}

function jsonFrom(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

const netDir = path.join(work, 'netlogs');
fs.mkdirSync(netDir);

function productEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: work, TEMP: work, TMP: work,
    LANG: process.env.LANG || 'C.UTF-8',
    OFFVIEW_TELEMETRY: '0', DO_NOT_TRACK: '1',
    OFFVIEW_AGENT_DIR: agentDir,
    OFFVIEW_NET_LOG_DIR: netDir,
  };
  if (process.platform === 'win32') env.APPDATA = path.join(home, 'AppData', 'Roaming');
  if (process.env.OFFVIEW_CHROME_FOR_TESTING) env.OFFVIEW_CHROME_FOR_TESTING = process.env.OFFVIEW_CHROME_FOR_TESTING;
  return { ...env, ...extra };
}

function npmInvoke(name, args, opts) {
  if (process.platform === 'win32') return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', name, ...args], opts);
  const beside = path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin', name + '-cli.js');
  if (fs.existsSync(beside)) return run(process.execPath, [beside, ...args], opts);
  return run(name, args, opts);
}

function npxWords() {
  const beside = path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npx-cli.js');
  return fs.existsSync(beside) ? [process.execPath, beside] : ['npx'];
}

function cli(argv, extra = {}, timeout = 90000) {
  const result = packFile
    ? npmInvoke('npx', ['--offline', '--yes', './' + path.basename(packFile), ...argv], { env: productEnv(extra), timeout, cwd: productCwd })
    : run(process.execPath, [offview, ...argv], { env: productEnv(extra), timeout, cwd: archiveRoot || repo });
  const body = jsonFrom(result.stdout);
  return { ...result, body };
}

// The same command without holding up this process, for a start that has to load a page served here.
function cliLive(argv, extra = {}, timeout = 90000) {
  const [exe, ...words] = npxWords();
  return new Promise((resolve) => execFile(exe, [...words, '--offline', '--yes', './' + path.basename(packFile), ...argv], { env: productEnv(extra), timeout, cwd: productCwd, encoding: 'utf8', maxBuffer: 1 << 24 },
    (error, stdout, stderr) => resolve({ status: error ? error.code ?? 1 : 0, error: error ? error.message : '', stdout, stderr, body: jsonFrom(stdout) })));
}

function missingSurface(text) {
  return /unknown (?:install )?option|unknown command|unsupported (?:arguments|option)|to specify a positional argument/i.test(text);
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function percentile(values, p) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(file); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(file, out);
    else out.push(file);
  }
  return out;
}

function textOf(file) {
  try {
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return '';
    return buf.toString('utf8');
  } catch { return ''; }
}

function ourPids(root) {
  const ours = (cmd) => cmd.includes(root) || cmd.includes(agentDir) || cmd.includes(home);
  if (process.platform === 'darwin') {
    const ps = run('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'command='], { timeout: 5000 });
    return ps.stdout.split('\n').flatMap((line) => {
      const entry = /^\s*(\d+)\s+(.+)$/.exec(line);
      return entry && Number(entry[1]) !== process.pid && ours(entry[2]) ? [Number(entry[1])] : [];
    });
  }
  const pids = [];
  let names = [];
  try { names = fs.readdirSync('/proc'); } catch { return pids; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let cmd = '';
    try { cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8'); } catch { continue; }
    if (Number(name) !== process.pid && ours(cmd)) pids.push(Number(name));
  }
  return pids;
}

function browserCommandLine(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return '';
  if (process.platform === 'darwin') return run('ps', ['-ww', '-p', String(pid), '-o', 'command='], { timeout: 5000 }).stdout.trim();
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '); } catch { return ''; }
}

function stillAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killOurs() {
  const pids = [...new Set(ourPids(home).concat(ourPids(work)))];
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && pids.some(stillAlive)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function hexIp(hex) {
  if (hex.length === 8) {
    const n = Number.parseInt(hex, 16);
    return [(n & 255), (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join('.');
  }
  return hex;
}

function remoteSockets(pids) {
  const inodePid = new Map();
  const display = [];
  for (const pid of pids) {
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link = '';
      try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const sock = /^socket:\[(\d+)\]$/.exec(link);
      if (sock) inodePid.set(sock[1], pid);
      if (/X11-unix|wayland/i.test(link)) display.push({ pid, link });
    }
  }
  const remotes = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 10) continue;
      const inode = parts[9];
      if (!inodePid.has(inode)) continue;
      const [ip, port] = (parts[2] || '').split(':');
      if (!ip || ip === '00000000' || ip === '00000000000000000000000000000000') continue;
      const host = hexIp(ip);
      if (host === '127.0.0.1' || host === '0.0.0.0' || host === '::1') continue;
      const pid = inodePid.get(inode);
      let comm = '';
      let part = '';
      try {
        comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        part = cmd.match(/--type=([^\0]+)/)?.[1] || 'browser';
      } catch { comm = comm || ''; }
      remotes.push({ host, port: Number.parseInt(port, 16), pid, comm, part });
    }
  }
  let unix = '';
  try { unix = fs.readFileSync('/proc/net/unix', 'utf8'); } catch { unix = ''; }
  for (const line of unix.split('\n')) {
    const inode = line.trim().split(/\s+/)[6];
    if (!inodePid.has(inode)) continue;
    if (/X11-unix|wayland/i.test(line)) display.push({ line: line.slice(-120) });
  }
  return { remotes, display };
}

function sampleWatch() {
  if (process.platform !== 'linux') return;
  const seen = remoteSockets(ourPids(home));
  for (const remote of seen.remotes) {
    const key = (remote.comm || '?') + ' ' + remote.host + ':' + remote.port;
    if (!watches.sockets.some((item) => item.key === key)) watches.sockets.push({ key, ...remote });
  }
  for (const item of seen.display) {
    const key = JSON.stringify(item);
    if (!watches.displayFds.some((hit) => hit.key === key)) watches.displayFds.push({ key, ...item });
  }
}

async function loadModules() {
  if (modules) return modules;
  const url = (file) => pathToFileURL(path.join(archiveRoot, file)).href;
  modules = {
    tasks: await import(url('agent/tasks.mjs')),
    browser: await import(url('agent/browser.mjs')),
    keeper: await import(url('agent/keeper.mjs')),
    library: await import(url('agent/library.mjs')),
  };
  return modules;
}

function profileOf(name) {
  const root = modules.tasks.taskRoot(agentDir);
  return { root, folder: modules.tasks.profileFolder(root, name) };
}

function refusalNote(fallback) {
  const reasons = steps.filter((row) => row.id === 'browsers' && row.status === 'fail').map((row) => row.detail);
  if (reasons.length) return 'Start was refused, so this was not measured. ' + reasons.join('; ');
  return fallback;
}

async function readLibrarySession(id) {
  return withLibrary(async (page) => {
    const session = await page.evaluate(`import('./db.js').then(async db => db.loadSession(await db.openDB(), ${JSON.stringify(id)}))`);
    if (!session) throw new Error('Session not found in the library: ' + id);
    return session;
  });
}

async function withLibrary(run) {
  const root = modules.library.libraryRoot(agentDir);
  await modules.library.endLibrary(agentDir);
  let unlock;
  const deadline = Date.now() + 20000;
  while (!unlock && Date.now() < deadline) {
    try { unlock = modules.library.lockLibrary(root); } catch (e) {
      if (e.code !== 'busy') throw e;
      await delay(100);
    }
  }
  if (!unlock) throw new Error('The library stayed locked.');
  const folder = modules.tasks.privateDir(path.join(root, 'profile.named'));
  let opened;
  try {
    opened = await modules.browser.openBrowser({ root: modules.tasks.taskRoot(agentDir), folder });
    return await run(await modules.keeper.extensionPage(opened, 'library.html'));
  } finally {
    await opened?.close();
    unlock();
  }
}

function nearColour(got, want) {
  return got.length === want.length && got.every((value, i) => Math.abs(value - want[i]) <= 24);
}

async function tabAreas(file, kind) {
  const browser = process.platform === 'linux' ? pictureWrap(file, kind) : wrapBrowser(file, 'pictures-' + kind);
  const launched = await launch('pictures-' + kind, browser, 'Pictures ' + kind, kind);
  if (!launched.ok) return { kind, refused: launched.error };
  const client = await connect(launched.body.address);
  try {
    const page = client.contexts()[0].pages()[0];
    await page.goto(site + '/rich', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await delay(8000);
  } finally {
    await client.close().catch(() => {});
  }
  stopTask(launched.body.id, launched.body.token);
  const saved = modules.library.savedRecord(agentDir, launched.body.id);
  if (saved?.state !== 'saved') return { kind, problems: ['the library has no saved recording'] };
  const counts = ' (library reports ' + (saved.counts?.lanes ?? 'unknown') + ' lanes and ' + (saved.counts?.gops ?? 'unknown') + ' GOPs)';
  const seen = await withLibrary(page => page.evaluate(`Promise.all([import('./screen/store.js'), import('./db.js')]).then(async ([store, recordings]) => {
    const db = await store.openScreenDB();
    const id = ${JSON.stringify(launched.body.id)};
    const tab = (await recordings.loadSession(await recordings.openDB(), id)).tabs.find(t => t.url === ${JSON.stringify(site + '/rich')});
    if (!tab) return { error: 'the fixture tab is absent from the saved recording' };
    const lane = (await store.getLanes(db, id)).find(l => l.source === 'tab-video' && l.tabId === tab.tabId);
    if (!lane) return { error: 'the saved fixture tab has no tab-video lane' };
    const times = await store.gopTimes(db, id, lane.laneId);
    if (!times.length) {
      const gaps = [...new Set((lane.parts || []).filter(row => row.kind === 'gap').map(row => row.reason).filter(Boolean))];
      return { error: 'the tab-video lane has no saved GOPs' + (gaps.length ? '; gaps: ' + gaps.join(', ') : '') };
    }
    const samples = [];
    for (const t0 of times.slice(0, 4)) {
      let decoder, failed;
      try {
        const group = await store.getGop(db, id, lane.laneId, t0);
        if (!group?.data?.byteLength || !(group.n > 0) || [group.keys, group.ts, group.sizes].some(a => a?.length !== group.n)) {
          return { error: 'a saved tab-video GOP has missing frame metadata or no bytes' };
        }
        const canvas = new OffscreenCanvas(group.w, group.h), pixels = canvas.getContext('2d', { willReadFrequently: true });
        decoder = new VideoDecoder({ output(f) {
          try {
            pixels.drawImage(f, 0, 0, canvas.width, canvas.height);
            samples.push([0.12, 0.37, 0.62, 0.87].map(x => [...pixels.getImageData(Math.floor(x * canvas.width), Math.floor(0.14 * canvas.height), 1, 1).data].slice(0, 3)));
          } catch (error) { failed = error; } finally { f.close(); }
        }, error(e) { failed = e; } });
        decoder.configure({ codec: group.codec, codedWidth: group.w, codedHeight: group.h, ...group.decoderConfig });
        let at = 0;
        for (let i = 0; i < group.n; i++) {
          decoder.decode(new EncodedVideoChunk({ type: group.keys[i] ? 'key' : 'delta', timestamp: Math.round(group.ts[i] * 1000), data: group.data.subarray(at, at += group.sizes[i]) }));
        }
        await decoder.flush();
        if (failed) throw failed;
      } catch (e) {
        return { error: 'could not read or decode a saved tab-video GOP: ' + (failed || e).message };
      } finally {
        if (decoder && decoder.state !== 'closed') decoder.close();
      }
    }
    return samples.length ? { samples } : { error: 'the saved tab-video GOPs decoded to zero pictures' };
  })`));
  if (!seen?.samples?.length) return { kind, problems: [(seen?.error || 'no picture could be opened from the library') + counts] };
  const names = ['canvas', 'WebGL', 'video', 'cross-site frame'];
  const wants = [[[0, 0, 255], [0, 0, 192]], [[0, 230, 0], [0, 64, 0]], [[255, 204, 0], [255, 153, 0]], [[0, 200, 200], [255, 0, 170]]];
  const problems = [];
  names.forEach((name, i) => {
    const colours = seen.samples.map(frame => frame[i]);
    if (!wants[i].every(rgb => colours.some(colour => nearColour(colour, rgb)))) {
      problems.push(name + ' did not show both painted colours across ' + colours.length + ' pictures (' + JSON.stringify(colours[0]) + ' to ' + JSON.stringify(colours.at(-1)) + ')');
    }
  });
  return { kind, problems, note: names.map((name, i) => name + ' ' + JSON.stringify(seen.samples[0][i]) + ' across ' + seen.samples.length).join('; ') };
}

async function readRecording(name, id, browser) {
  if (modules.library.savedRecord(agentDir, id)) return readLibrarySession(id);
  const { root, folder } = profileOf(name);
  let unlock;
  const deadline = Date.now() + 20000;
  while (!unlock && Date.now() < deadline) {
    try { unlock = modules.tasks.lockProfile(folder); } catch (e) {
      if (e.code !== 'busy') throw e;
      await delay(200);
    }
  }
  if (!unlock) throw new Error('The profile stayed locked.');
  const opened = await modules.browser.openBrowser({ root, folder, browser });
  try {
    const page = await modules.keeper.extensionPage(opened, 'settings.html');
    return await page.evaluate(`import('./db.js').then(async db => db.loadSession(await db.openDB(), ${JSON.stringify(id)}))`);
  } finally {
    await opened.close();
    unlock();
  }
}

function startPage() {
  innerServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><style>html,body{margin:0;background:#00c8c8}</style><script>let n=0;setInterval(()=>{n++;document.documentElement.style.background=n%2?"#00c8c8":"#ff00aa"},200)</script>');
  });
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    watches.requests.push({ method: req.method, path: url.pathname });
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    const extra = outputPage(url.pathname);
    if (extra) {
      res.writeHead(200, { 'Content-Type': extra.type + '; charset=utf-8' });
      return res.end(extra.body);
    }
    if (url.pathname === '/rich') {
      const port = innerServer.address().port;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><style>html,body{margin:0;background:#fff}</style>
        <canvas id=a width=300 height=200 style="position:absolute;left:0;top:0"></canvas>
        <canvas id=b width=300 height=200 style="position:absolute;left:320px;top:0"></canvas>
        <video id=v muted autoplay style="position:absolute;left:640px;top:0;width:300px;height:200px"></video>
        <iframe id=f style="position:absolute;left:960px;top:0;width:300px;height:200px;border:0"></iframe>
        <script>const x=a.getContext('2d');const gl=b.getContext('webgl');const s=document.createElement('canvas');s.width=300;s.height=200;const y=s.getContext('2d');
        window.gl=!!gl;let n=0;setInterval(()=>{n++;x.fillStyle=n%2?'#0000ff':'#0000c0';x.fillRect(0,0,300,200);
        if(gl){gl.clearColor(0,n%2?0.9:0.25,0,1);gl.clear(gl.COLOR_BUFFER_BIT)}y.fillStyle=n%2?'#ffcc00':'#ff9900';y.fillRect(0,0,300,200)},80);
        v.srcObject=s.captureStream(10);f.src='http://[::1]:${port}/'</script>`);
      return;
    }
    const tab = /^\/t\/(\d+)$/.exec(url.pathname);
    if (!tab) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('missing');
    }
    const n = Number(tab[1]);
    const kind = n === 0 ? 'chat' : n === 1 ? 'password' : n === 2 ? 'card' : n === 3 ? 'canvas' : 'plain';
    const button = `<button id="go" style="width:140px;height:80px" onclick="this.textContent='confirmed-${n}'">Go ${n}</button>`;
    let body = `<!doctype html><title>Tab ${n}</title><p>marker-${n}</p>${button}`;
    if (kind === 'chat') {
      body = `<!doctype html><title>Chat</title><div id="log"></div>${button}<script>
        const words = ${JSON.stringify(CHAT_WORDS)};
        let i = 0;
        const tick = () => { if (i < words.length) { log.textContent += (i ? ' ' : '') + words[i++]; setTimeout(tick, 60); } };
        tick();
      </script>`;
    } else if (kind === 'password') {
      body = `<!doctype html><title>Sign in</title><input type="password" name="password" autocomplete="current-password" value="${SECRET_PASS}">${button}`;
    } else if (kind === 'card') {
      body = `<!doctype html><title>Pay</title><input name="cc" autocomplete="cc-number" value="${SECRET_CARD}">${button}`;
    } else if (kind === 'canvas') {
      body = `<!doctype html><title>Picture</title><canvas id="c" width="80" height="40"></canvas>${button}
        <script>const g=c.getContext('2d'); g.fillStyle='#246'; g.fillRect(0,0,80,40);</script>`;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  return new Promise((resolve) => {
    innerServer.listen(0, '::1', () => {
      server.listen(0, '127.0.0.1', () => {
        site = `http://127.0.0.1:${server.address().port}`;
        resolve(site);
      });
    });
  });
}

async function connect(address) {
  return chromium.connectOverCDP(address, { timeout: 15000 });
}

async function steadyRun(address, ms) {
  const a = await connect(address);
  const b = await connect(address);
  try {
    const first = a.contexts()[0].pages()[0];
    if (!first) throw new Error('The first tab was not there to reuse.');
    await first.goto(site + '/t/0', { waitUntil: 'domcontentloaded', timeout: 15000 });
    const opened = [{ page: first, client: 'a' }];
    const more = [];
    for (let n = 1; n <= 5; n++) more.push(a.contexts()[0].newPage().then(async (page) => {
      await page.goto(site + '/t/' + n, { waitUntil: 'domcontentloaded', timeout: 15000 });
      return { page, client: 'a' };
    }));
    for (let n = 6; n <= 11; n++) more.push(b.contexts()[0].newPage().then(async (page) => {
      await page.goto(site + '/t/' + n, { waitUntil: 'domcontentloaded', timeout: 15000 });
      return { page, client: 'b' };
    }));
    opened.push(...await Promise.all(more));
    await Promise.all(opened.map((item) => item.page.waitForSelector('#go', { timeout: 10000 })));
    await delay(1300);
    const groups = { a: opened.filter((item) => item.client === 'a'), b: opened.filter((item) => item.client === 'b') };
    const times = [];
    const deadline = Date.now() + ms;
    for (let i = 0; Date.now() < deadline; i++) {
      const group = i % 2 === 0 ? groups.a : groups.b;
      const page = group[Math.floor(i / 2) % group.length].page;
      const started = Date.now();
      await page.click('#go', { timeout: 5000 });
      times.push(Date.now() - started);
    }
    return times;
  } finally {
    await a.close().catch(() => {});
    await b.close().catch(() => {});
  }
}

async function driveTwelve(address) {
  const a = await connect(address);
  const b = await connect(address);
  try {
    const ctxA = a.contexts()[0];
    const first = ctxA.pages()[0];
    if (!first) throw new Error('The first tab was not there to reuse.');
    await first.goto(site + '/t/0', { waitUntil: 'domcontentloaded', timeout: 15000 });
    const opened = [first];
    const more = [];
    for (let n = 1; n <= 5; n++) more.push(ctxA.newPage().then(async (page) => {
      await page.goto(site + '/t/' + n, { waitUntil: 'domcontentloaded', timeout: 15000 });
      return page;
    }));
    const ctxB = b.contexts()[0];
    for (let n = 6; n <= 11; n++) more.push(ctxB.newPage().then(async (page) => {
      await page.goto(site + '/t/' + n, { waitUntil: 'domcontentloaded', timeout: 15000 });
      return page;
    }));
    opened.push(...await Promise.all(more));
    if (opened.length !== 12) throw new Error('Opened ' + opened.length + ' tabs, expected 12.');
    await Promise.all(opened.map((page) => page.waitForSelector('#go', { timeout: 10000 })));
    await delay(1300);
    const times = await Promise.all(opened.map(async (page) => {
      const started = Date.now();
      await page.click('#go', { timeout: 5000 });
      return Date.now() - started;
    }));
    const labels = await Promise.all(opened.map((page) => page.locator('#go').textContent()));
    const chat = await first.locator('#log').textContent();
    let pageRefused = false;
    try {
      const origin = new URL(address.replace(/^ws/, 'http')).origin;
      const status = await first.evaluate(async (url) => {
        const r = await fetch(url, { method: 'GET' });
        return r.status;
      }, origin + '/json/version');
      pageRefused = status === 404;
    } catch { pageRefused = true; }
    return { times, labels, chat, pageRefused, clients: 2 };
  } finally {
    await a.close().catch(() => {});
    await b.close().catch(() => {});
  }
}

function recordingText(recording) {
  return JSON.stringify(recording);
}

function clickTabs(recording) {
  const stepsIn = recording.steps || [];
  return stepsIn.filter((step) => step.kind === 'click');
}

function expectRecording(recording, id, { clicks, sentence, markers }) {
  const problems = [];
  const text = recordingText(recording);
  if (recording.session?.id !== id) problems.push('saved id does not match the start id');
  const foundClicks = clickTabs(recording);
  const tabIds = new Set(foundClicks.map((step) => step.tabId));
  if (foundClicks.length !== clicks) problems.push('click steps ' + foundClicks.length + ', expected ' + clicks);
  if (tabIds.size !== clicks) problems.push('clicked tabs ' + tabIds.size + ', expected ' + clicks);
  if (sentence && !text.includes(sentence)) problems.push('chat sentence missing from the saved recording');
  for (const marker of markers || []) if (!text.includes(marker)) problems.push('missing marker ' + marker);
  if (text.includes(SECRET_PASS)) problems.push('password value is in the saved recording');
  if (text.includes(SECRET_CARD)) problems.push('card number is in the saved recording');
  if (text.includes(UNRELATED)) problems.push('an unrelated marker is in the saved recording');
  return problems;
}

function addressIn(text, address) {
  if (!address) return false;
  const secret = address.split('/').at(-1);
  return secret.length > 8 && text.includes(secret);
}

async function launch(name, browser, title, kind) {
  const extra = kind === 'testing' && testingBinary ? { OFFVIEW_CHROME_FOR_TESTING: testingBinary } : {};
  const started = cli(['start', title, '--agent-browser', '--dir', agentDir, '--profile', name, '--browser', browser, '--idle-timeout', '30'], extra, 90000);
  const body = started.body || {};
  if (started.status !== 0 || !body.address || !body.id || body.recording !== true) {
    return { ok: false, started, error: body.error?.message || started.stderr || started.error || 'start returned no address' };
  }
  sampleWatch();
  // A successful start already waited for the worker. Do not look for Offview's pages through the client address.
  return { ok: true, body, worker: true };
}

function stopTask(id, token) {
  return cli(['stop', id, '--agent-browser', '--dir', agentDir], { OFFVIEW_TASK_TOKEN: token }, 90000);
}

function filesMentioning(root, needle) {
  return walk(root).filter((file) => textOf(file).includes(needle)).map((file) => path.relative(root, file));
}

function sameFile(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return a === b; }
}

function pictureWrap(chrome, label) {
  const file = path.join(work, 'wrap-gl-' + label);
  const body = `#!/bin/sh
real=${JSON.stringify(chrome)}
if [ "$1" = "--version" ]; then exec "$real" --version; fi
dir="$OFFVIEW_NET_LOG_DIR"
extra="--enable-unsafe-swiftshader"
if [ -n "$dir" ]; then exec "$real" $extra --log-net-log="$dir/offview-$$.json" "$@"; fi
exec "$real" $extra "$@"
`;
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function wrapBrowser(chrome, label) {
  const file = path.join(work, 'wrap-' + label);
  const body = `#!/bin/sh
real=${JSON.stringify(chrome)}
if [ "$1" = "--version" ]; then exec "$real" --version; fi
dir="$OFFVIEW_NET_LOG_DIR"
if [ -n "$dir" ]; then exec "$real" --log-net-log="$dir/offview-$$.json" "$@"; fi
exec "$real" "$@"
`;
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

async function logClosed(file) {
  try { return fs.readFileSync(file, 'utf8').trim().endsWith('}'); } catch { return false; }
}

async function waitForClosedLog(file) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await logClosed(file)) return true;
    await delay(200);
  }
  return logClosed(file);
}

async function settleLogs() {
  if (!fs.existsSync(netDir)) return;
  for (const name of fs.readdirSync(netDir)) {
    const pid = Number(/^offview-(\d+)\.json$/.exec(name)?.[1]);
    if (pid && stillAlive(pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const pending = [];
    for (const name of fs.readdirSync(netDir)) {
      if (name.endsWith('.json') && !await logClosed(path.join(netDir, name))) pending.push(name);
    }
    if (!pending.length) return;
    if (pending.every((name) => { const pid = Number(/^offview-(\d+)\.json$/.exec(name)?.[1]); return !pid || !stillAlive(pid); })) {
      await delay(400);
      return;
    }
    await delay(200);
  }
}

function requestsFromLogs(prefix, names) {
  const found = [];
  const unreadable = [];
  if (!fs.existsSync(netDir)) return { found, unreadable };
  for (const name of fs.readdirSync(netDir)) {
    if (names && !names.has(name)) continue;
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const file = path.join(netDir, name);
    const raw = fs.readFileSync(file, 'utf8');
    const cut = !raw.trim().endsWith('}');
    let data;
    try {
      const text = cut ? raw.slice(0, raw.lastIndexOf('}') + 1) + ']}' : raw;
      data = JSON.parse(text);
      if (!Array.isArray(data.events)) throw new Error('no events');
      if (cut) unreadable.push(name);
    } catch {
      unreadable.push(name);
      fs.rmSync(file, { force: true });
      continue;
    }
    const types = data.constants?.logEventTypes || {};
    const sources = data.constants?.logSourceType || {};
    const typeName = Object.fromEntries(Object.entries(types).map(([key, value]) => [value, key]));
    const sourceName = Object.fromEntries(Object.entries(sources).map(([key, value]) => [value, key]));
    const starts = new Map(), uploads = new Set(), boundRequests = new Map();
    const sourceKey = (ev) => ev.source && `${ev.source.type}:${ev.source.id}`;
    const startKey = (source, url) => `${source}\n${url}`;
    for (const ev of data.events) {
      const source = sourceKey(ev);
      if (!source) continue;
      const type = typeName[ev.type];
      if (type?.startsWith('UPLOAD_DATA_STREAM_')) uploads.add(source);
      if (type === 'HTTP_STREAM_JOB_CONTROLLER_BOUND' && sourceName[ev.source.type] === 'HTTP_STREAM_JOB_CONTROLLER') {
        const owner = ev.params?.source_dependency;
        if (owner && sourceName[owner.type] === 'URL_REQUEST') boundRequests.set(source, `${owner.type}:${owner.id}`);
      }
      if (type === 'URL_REQUEST_START_JOB' && typeof ev.params?.url === 'string') {
        const { method, initiator, url } = ev.params;
        const key = startKey(source, url);
        const safe = method === 'GET' && initiator === 'not an origin' && !Object.hasOwn(ev.params, 'upload_id');
        starts.set(key, safe && starts.get(key) !== false);
      }
    }
    for (const ev of data.events) {
      const url = ev.params?.url;
      if (typeof url !== 'string' || !url.startsWith('http')) continue;
      let host, requestPath, search;
      try { const parsed = new URL(url); host = parsed.hostname; requestPath = parsed.pathname; search = parsed.search; } catch { continue; }
      if (host === '127.0.0.1' || host === 'localhost') continue;
      const source = sourceKey(ev);
      const request = boundRequests.get(source) || source;
      found.push({
        host, path: requestPath, search,
        part: sourceName[ev.source?.type] || typeName[ev.type] || 'request',
        bodylessBrowserGet: starts.get(startKey(request, url)) === true && !uploads.has(request),
      });
    }
    fs.rmSync(file, { force: true });
  }
  return { found, unreadable };
}

function browserPath(kind) {
  if (kind === 'stock') {
    const stock = { linux: '/usr/bin/google-chrome-stable', darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' };
    const file = process.env.OFFVIEW_STOCK_CHROME || stock[process.platform];
    if (file && fs.existsSync(file)) return file;
    return '';
  }
  const file = process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath();
  if (!file || !fs.existsSync(file)) return '';
  const version = run(file, ['--version'], { timeout: 15000 });
  if (!/Chrome for Testing/i.test(version.stdout + version.stderr)) return '';
  return file;
}

async function oneClick(address, markerPath) {
  const client = await connect(address);
  try {
    const page = client.contexts()[0].pages()[0];
    await page.goto(site + markerPath, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('#go');
    await delay(800);
    await page.click('#go', { timeout: 5000 });
    return page.url();
  } finally { await client.close().catch(() => {}); }
}

function librarySaved(id) {
  const file = path.join(agentDir, 'library', 'tasks', id + '.json');
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function packNpm() {
  const packed = npmInvoke('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', work], { cwd: repo, timeout: 120000 });
  if (packed.status !== 0) throw new Error((packed.stderr || packed.error || 'npm pack failed').slice(-600));
  const name = packed.stdout.trim().split('\n').at(-1);
  const source = path.join(work, name);
  const size = fs.statSync(source).size;
  const names = run('tar', ['-tzf', source], { timeout: 60000 }).stdout.split('\n').filter(Boolean);
  const forbidden = names.filter((file) => /(?:^|\/)(?:\.env(?:\.|$)|\.(?:pem|key)$)|docs\/(?:BRIEF|REVIEW|PERFORMANCE|LONG-SESSIONS)\.md|tests\/e2e\/|\.offview$|\/recordings\//i.test(file));
  const secrets = [];
  const listing = spawnSync('tar', ['-xOzf', source], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120000 });
  if (listing.error || listing.status !== 0) throw new Error('Could not read the whole packed file: ' + (listing.error?.message || listing.stderr));
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(listing.stdout || '')) secrets.push('private key');
  productCwd = path.join(work, 'from-pack');
  fs.mkdirSync(productCwd);
  packFile = path.join(productCwd, name);
  fs.copyFileSync(source, packFile);
  const extracted = path.join(work, 'packed');
  fs.mkdirSync(extracted);
  run('tar', ['-xzf', source, '-C', extracted], { timeout: 60000 });
  archiveRoot = path.join(extracted, 'package');
  if (!fs.existsSync(path.join(archiveRoot, 'agent', 'offview.mjs'))) throw new Error('The packed file has no offview command.');
  return { size, count: names.length, names, forbidden, secrets };
}

async function buildArchive() {
  if (givenArchive) {
    archiveRoot = path.resolve(givenArchive);
    offview = path.join(archiveRoot, 'agent', 'offview.mjs');
    if (!fs.existsSync(offview)) throw new Error('No offview command in ' + archiveRoot);
    return 'using the archive at ' + archiveRoot;
  }
  const built = run(process.execPath, ['scripts/release/build.mjs', '--ref', 'HEAD', '--out', path.join(work, 'dist')], { cwd: repo, timeout: 180000 });
  if (built.status !== 0) throw new Error(built.stderr.slice(-800) || built.stdout.slice(-800) || 'release build failed');
  const info = jsonFrom(built.stdout) || {};
  const dist = path.join(work, 'dist');
  const tar = (info.sums || []).map((line) => String(line).split(/\s+/).at(-1)).find((name) => name && name.endsWith('.tar.gz'))
    || fs.readdirSync(dist).find((name) => name.endsWith('.tar.gz'));
  if (!tar) throw new Error('The release build wrote no source archive.');
  const unpacked = path.join(work, 'unpacked');
  fs.mkdirSync(unpacked);
  const extracted = run('tar', ['-xzf', path.join(work, 'dist', tar), '-C', unpacked], { timeout: 60000 });
  if (extracted.status !== 0) throw new Error(extracted.stderr || 'Could not unpack the release archive.');
  const roots = fs.readdirSync(unpacked).map((name) => path.join(unpacked, name)).filter((file) => fs.existsSync(path.join(file, 'agent', 'offview.mjs')));
  if (roots.length !== 1) throw new Error('The archive did not contain exactly one product root.');
  archiveRoot = roots[0];
  offview = path.join(archiveRoot, 'agent', 'offview.mjs');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  if (info.commit !== commit) throw new Error('Archive commit ' + info.commit + ' is not HEAD ' + commit);
  return info.label + ' from ' + info.commit.slice(0, 12) + ', ' + info.files + ' files';
}

function pausedGap(gap) {
  return gap && gap.reason === 'paused' && Number.isFinite(gap.from) && Number.isFinite(gap.to) && gap.to - gap.from >= 4000;
}

async function sleepPause(file, kind) {
  const name = 'sleep-' + kind;
  const launched = await launch(name, file, 'Sleep ' + kind, kind);
  if (!launched.ok) return { kind, refused: launched.error };
  const client = await connect(launched.body.address);
  try {
    const page = client.contexts()[0].pages()[0];
    await page.goto(site + '/t/4', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.click('#go', { timeout: 5000 });
    await delay(800);
  } finally {
    await client.close().catch(() => {});
  }
  const folder = profileOf(name).folder;
  const task = modules.tasks.readRecord(path.join(folder, 'active.json'));
  const held = Date.now();
  process.kill(task.pid, 'SIGSTOP');
  process.kill(task.browserPid, 'SIGSTOP');
  await delay(8000);
  process.kill(task.pid, 'SIGCONT');
  process.kill(task.browserPid, 'SIGCONT');
  const pausedMs = Date.now() - held;
  await delay(1500);
  const status = cli(['status', '--agent-browser', '--dir', agentDir], {}, 30000);
  const live = (status.body?.tasks || []).find((item) => item.id === launched.body.id);
  const taskFile = modules.tasks.readRecord(path.join(folder, 'active.json'));
  const stopped = stopTask(launched.body.id, launched.body.token);
  const recording = await readRecording(name, launched.body.id, file);
  const saved = (recording?.steps || []).find((step) => step.kind === 'gap' && step.reason === 'paused');
  const problems = [];
  if (!pausedGap(live?.gap)) problems.push('status did not name a paused gap of at least 4 seconds');
  if (!pausedGap(stopped.body?.gap)) problems.push('stop did not name a paused gap of at least 4 seconds');
  if (!pausedGap(saved)) problems.push('the saved recording has no paused gap of at least 4 seconds');
  if (!(taskFile?.pauses || []).some((item) => Number.isFinite(item.from) && Number.isFinite(item.to) && item.to - item.from >= 4000)) {
    problems.push('the task file has no pauses entry of at least 4 seconds');
  }
  return { kind, pausedMs, problems, statusGap: live?.gap, stopGap: stopped.body?.gap, saved };
}

function recordPause(rows) {
  if (!rows.length) record('pause', 'A long pause is named', 'not run', 'No browser was available.');
  else if (rows.some((row) => row.problems?.length)) {
    record('pause', 'A long pause is named', 'fail', rows.map((row) => row.kind + ': ' + (row.refused || row.problems.join('; ') || 'named')).join(' | '));
  } else if (rows.some((row) => row.refused)) {
    record('pause', 'A long pause is named', 'not run', 'Start was refused, so this was not measured. ' + rows.filter((row) => row.refused).map((row) => row.kind + ': ' + row.refused).join('; '));
  } else {
    record('pause', 'A long pause is named', 'pass', rows.map((row) => row.kind + ': held ' + row.pausedMs + ' ms, named in status, stop, the saved recording and the task file').join('; '));
  }
}

async function analyticsAddresses() {
  try {
    return new Set((await dns.lookup(ANALYTICS_HOST, { all: true })).map((item) => item.address));
  } catch {
    return new Set();
  }
}

function clickSurvived(recording, n) {
  const clicks = (recording?.steps || []).filter((step) => step.kind === 'click');
  const text = recordingText(recording || {});
  if (!clicks.length) return 'no click step was saved';
  if (!text.includes('confirmed-' + n)) return 'the post-click text was not saved';
  return '';
}

function chromeFlags(profile, log) {
  return ['--no-first-run', '--disable-default-apps', '--no-default-browser-check', '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble', '--user-data-dir=' + profile, '--profile-directory=Offview', '--password-store=basic',
    '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--window-size=1280,720', '--headless=new',
    '--log-net-log=' + log, 'about:blank'];
}

function prepareProfile(profile, downloads) {
  const prefs = path.join(profile, 'Offview', 'Preferences');
  fs.mkdirSync(path.dirname(prefs), { recursive: true });
  fs.writeFileSync(prefs, JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }), { mode: 0o600 });
}

async function clickTwelve(pipe, sessions) {
  const deadline = Date.now() + 150000;
  for (let i = 0; Date.now() < deadline; i++) {
    const sessionId = sessions[i % sessions.length];
    await pipe.send('Runtime.evaluate', { expression: 'document.getElementById("go")?.click()', returnByValue: true }, sessionId).catch(() => {});
    await delay(200);
  }
}

async function controlRun(binary, runN) {
  witnessMark('control', runN, 'start');
  const dir = fs.mkdtempSync(path.join(work, 'chrome-alone-'));
  const profile = path.join(dir, 'data');
  const downloads = path.join(dir, 'downloads');
  fs.mkdirSync(downloads, { recursive: true });
  prepareProfile(profile, downloads);
  const log = path.join(netDir, 'control-' + runN + '.json');
  const child = spawn(binary, chromeFlags(profile, log), { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true, env: productEnv() });
  const pipe = new DebugPipe(child);
  let error = '';
  let chrome;
  try {
    await delay(300);
    const { product } = await pipe.send('Browser.getVersion');
    const version = /Chrome\/(\d+\.\d+\.\d+\.\d+)$/.exec(product)?.[1];
    if (version && process.platform === 'linux') {
      try { chrome = { version, executable: fs.realpathSync(`/proc/${child.pid}/exe`) }; } catch { /* no executable evidence */ }
    }
    const sessions = [];
    for (let n = 0; n < 12; n++) {
      const { targetId } = await pipe.send('Target.createTarget', { url: site + '/t/' + n });
      const attached = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
      sessions.push(attached.sessionId);
    }
    await clickTwelve(pipe, sessions);
  } catch (e) {
    error = e.message;
  }
  try { await pipe.send('Browser.close', {}, undefined, { timeout: 4000 }); } catch { /* already gone */ }
  const closed = await waitForClosedLog(log);
  if (!closed) {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
  const finished = closed || await waitForClosedLog(log);
  witnessMark('control', runN, 'end');
  return { error, closed: finished, log: path.basename(log), chrome };
}

async function offviewRun(file, runN, kind) {
  witnessMark('offview', runN, 'start');
  const name = 'net-' + runN;
  const launched = await launch(name, file, 'Network ' + runN, kind);
  if (!launched.ok) return { error: launched.error, closed: false, log: '' };
  const pid = modules.tasks.readRecord(path.join(profileOf(name).folder, 'active.json'))?.browserPid;
  const log = pid ? path.join(netDir, 'offview-' + pid + '.json') : '';
  let error = '';
  try { await steadyRun(launched.body.address, 120000); } catch (e) { error = e.message; }
  if (pid) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  const closed = log ? await waitForClosedLog(log) : false;
  cli(['stop', launched.body.id, '--agent-browser', '--dir', agentDir], { OFFVIEW_TASK_TOKEN: launched.body.token }, 20000);
  witnessMark('offview', runN, 'end');
  return { error, closed, log: log ? path.basename(log) : 'missing', version: launched.body.version };
}

function requestKey(item) {
  return item.host + item.path + (item.search || '');
}

// Chrome asks names of Google's encrypted name server when the computer's own name server is Google's. Such a request holds
// the asked name in its dns value, as one DNS question. '' when it is not exactly that, so that nothing else passes for it.
function askedName(item) {
  if (item.host !== 'dns.google' || item.path !== '/dns-query' || paramNames(item.search) !== 'dns') return '';
  const packet = Buffer.from(new URLSearchParams(item.search).get('dns') || '', 'base64url');
  if (packet.length < 17 || packet.readUInt16BE(4) !== 1 || packet.readUInt16BE(6) || packet.readUInt16BE(8)) return '';
  const labels = [];
  for (let at = 12; at < packet.length;) {
    const size = packet[at++];
    if (!size) return labels.join('.').toLowerCase();
    if (size > 63 || at + size > packet.length) return '';
    labels.push(packet.toString('latin1', at, at += size));
  }
  return '';
}

function paramNames(search) {
  return [...new URLSearchParams(search || '').keys()].sort().join(',');
}

function queryCarriesPage(search) {
  const texts = [search || ''];
  try { texts.push(decodeURIComponent(search || '')); } catch { /* keep the raw query */ }
  const pad = String(search || '').replace(/-/g, '+').replace(/_/g, '/');
  try { texts.push(Buffer.from(pad, 'base64').toString('utf8')); } catch { /* not base64 */ }
  const text = texts.join('\n');
  return text.includes(new URL(site).host) || text.includes(SECRET_PASS) || text.includes(SECRET_CARD)
    || text.includes(CHAT_SENTENCE) || /s\d{13}|(?:marker|confirmed)-\d+/.test(text);
}

function buildContainsKey(executable, key) {
  if (!/^AIza[A-Za-z0-9_-]{35}$/.test(key)) return false;
  const needle = Buffer.from('\0' + key + '\0');
  const block = Buffer.alloc(1024 * 1024);
  try {
    const fd = fs.openSync(executable, 'r');
    try {
      for (let overlap = 0, size; (size = fs.readSync(fd, block, overlap, block.length - overlap)) > 0;) {
        const end = overlap + size;
        if (block.subarray(0, end).includes(needle)) return true;
        overlap = Math.min(needle.length - 1, end);
        block.copyWithin(0, end - overlap, end);
      }
    } finally { fs.closeSync(fd); }
  } catch { return false; }
  return false;
}

function isChromeListBootstrap(search, chrome, keyMatches) {
  if (!chrome || !/^\d{1,3}(?:\.\d{1,5}){3}$/.test(chrome.version)) return false;
  const params = new URLSearchParams(search);
  const names = [...params.keys()].sort().join(',');
  if (names !== '$req' && names !== '$ct,$req,key') return false;
  if ([...params.values()].some(queryCarriesPage)) return false;
  const req = params.get('$req');
  if (!/^[A-Za-z0-9_-]{1,512}={0,2}$/.test(req)) return false;
  const body = Buffer.from(req, 'base64url');
  if (body.toString('base64url') !== req.replace(/=+$/, '')) return false;
  const client = Buffer.concat([Buffer.from([10, 12]), Buffer.from('googlechrome'), Buffer.from([18, chrome.version.length]), Buffer.from(chrome.version)]);
  const lists = [[5, 2, 1], [16, 2, 1], [1, 2, 1], [3, 2, 1], [14, 2, 1], [1, 8, 4], [15, 2, 1], [7, 2, 1], [9, 2, 1], [8, 2, 1], [13, 2, 1]];
  const bootstrap = Buffer.concat([
    Buffer.from([10, client.length]), client,
    ...lists.map(([type, platform, entry]) => Buffer.from([26, 12, 8, type, 16, platform, 34, 4, 32, 1, 32, 2, 40, entry])),
    Buffer.from([34, 2, 8, 1]),
  ]);
  if (!body.equals(bootstrap)) return false;
  return names === '$req' || params.get('$ct') === 'application/x-protobuf' && keyMatches(params.get('key'));
}

function witnessMark(side, n, phase) {
  const file = process.env.WITNESS_MARKS;
  if (!file) return;
  fs.appendFileSync(file, JSON.stringify({ side, n, phase, t: Date.now() / 1000 }) + '\n');
}

function sudoRun(args) {
  return run('sudo', ['-n', ...args], { timeout: 30000, cwd: repo });
}

async function gradeFromWitness(browserFile, binary, kind) {
  const ns = 'offview-witness';
  const stopFile = path.join(work, 'witness-stop');
  const capture = path.join(work, 'witness.jsonl');
  const marks = path.join(work, 'witness-marks.jsonl');
  const childOut = path.join(work, 'witness-out');
  fs.rmSync(stopFile, { force: true });
  fs.rmSync(capture, { force: true });
  fs.rmSync(marks, { force: true });
  const forward = sudoRun(['sysctl', '-n', 'net.ipv4.ip_forward']).stdout.trim();
  sudoRun(['ip', 'netns', 'del', ns]);
  sudoRun(['ip', 'link', 'del', 'v-host']);
  const made = sudoRun(['ip', 'netns', 'add', ns]);
  if (made.status !== 0) {
    record('network', 'No upload and no unexpected request', 'not run', 'A network namespace was not available: ' + (made.stderr || made.error || 'unshare failed'));
    return;
  }
  for (const args of [
    ['ip', 'link', 'add', 'v-host', 'type', 'veth', 'peer', 'name', 'v-ns'],
    ['ip', 'link', 'set', 'v-ns', 'netns', ns],
    ['ip', 'addr', 'add', '10.200.0.1/30', 'dev', 'v-host'],
    ['ip', 'link', 'set', 'v-host', 'up'],
    ['ip', 'netns', 'exec', ns, 'ip', 'addr', 'add', '10.200.0.2/30', 'dev', 'v-ns'],
    ['ip', 'netns', 'exec', ns, 'ip', 'link', 'set', 'v-ns', 'up'],
    ['ip', 'netns', 'exec', ns, 'ip', 'link', 'set', 'lo', 'up'],
    ['ip', 'netns', 'exec', ns, 'ip', 'route', 'add', 'default', 'via', '10.200.0.1'],
    ['sysctl', '-w', 'net.ipv4.ip_forward=1'],
    ['iptables', '-t', 'nat', '-A', 'POSTROUTING', '-s', '10.200.0.2/32', '-o', 'eth0', '-j', 'MASQUERADE'],
    ['iptables', '-A', 'FORWARD', '-i', 'v-host', '-o', 'eth0', '-j', 'ACCEPT'],
    ['iptables', '-A', 'FORWARD', '-i', 'eth0', '-o', 'v-host', '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT'],
  ]) sudoRun(args);
  const account = process.env.USER || 'user';
  const sniffer = spawn('sudo', ['-n', 'python3', path.join(repo, 'tests/e2e/net-witness.py'), stopFile, 'v-host', capture], { stdio: 'ignore' });
  let child = { status: 1, stderr: '', error: '' };
  try {
  await delay(300);
  child = spawnSync('sudo', ['-n', 'ip', 'netns', 'exec', ns, '/usr/sbin/runuser', '-u', account, '--', 'env', 'OFFVIEW_WITNESS=1', 'WITNESS_MARKS=' + marks, 'HOME=' + home, process.execPath, path.join(repo, 'tests/e2e/release-path.mjs'), '--only', 'network', '--browser', kind || 'stock', '--out', childOut], {
    cwd: repo, encoding: 'utf8', timeout: 1800000, env: process.env,
  });
  } finally {
  fs.writeFileSync(stopFile, 'stop\n');
  await delay(800);
  try { sniffer.kill('SIGTERM'); } catch { /* already gone */ }
  sudoRun(['sysctl', '-w', 'net.ipv4.ip_forward=' + (forward || '0')]);
  }
  const events = fs.existsSync(capture) ? fs.readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean) : [];
  const started = events.some((row) => row.kind === 'start');
  const stopped = events.some((row) => row.kind === 'stop') || fs.existsSync(stopFile);
  const windows = fs.existsSync(marks) ? fs.readFileSync(marks, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const hosts = (side) => {
    const names = new Set();
    const spans = [];
    for (let i = 0; i < windows.length; i++) {
      if (windows[i].side === side && windows[i].phase === 'start') {
        const end = windows.slice(i + 1).find((row) => row.side === side && row.n === windows[i].n && row.phase === 'end');
        if (end) spans.push([windows[i].t, end.t]);
      }
    }
    for (const ev of events) {
      if (!spans.some(([from, to]) => ev.t >= from - 0.5 && ev.t <= to + 2)) continue;
      if (ev.name) names.add(String(ev.name).replace(/\.$/, '').toLowerCase());
    }
    return names;
  };
  const offviewHosts = hosts('offview');
  const controlHosts = hosts('control');
  let childNote = '';
  let childState = '';
  try {
    const row = JSON.parse(fs.readFileSync(path.join(childOut, 'result.json'), 'utf8')).steps.find((step) => step.id === 'network');
    childState = row?.state || '';
    childNote = row?.note || '';
  } catch { childNote = child.stderr || child.error || 'The comparison inside the namespace did not finish.'; }
  const measured = new Set(['safebrowsing.googleapis.com']);
  const dictionaryHosts = new Set(windows.flatMap((row) => row.dictionaryHosts || []));
  const moved = [...offviewHosts].filter((name) => !controlHosts.has(name) && dictionaryHosts.has(name));
  const unexplained = [...offviewHosts].filter((name) => name && !controlHosts.has(name) && !measured.has(name) && !dictionaryHosts.has(name) && !name.endsWith('.local') && name !== 'localhost');
  const outsideOk = started && stopped && windows.some((row) => row.phase === 'end');
  const note = 'Outside record ' + (outsideOk ? 'complete' : 'incomplete') + ' from the network namespace, from before start until after the browser was gone. '
    + 'Offview names: ' + ([...offviewHosts].slice(0, 8).join(', ') || 'none') + '. '
    + 'Control names: ' + ([...controlHosts].slice(0, 8).join(', ') || 'none') + '. '
    + (unexplained.length ? 'Unexplained outside names: ' + unexplained.slice(0, 8).join(', ') + '. ' : 'Every outside name was also in the control, is named below, or is Chrome\'s Safe Browsing list update, which a no-extension control with these flags produced in 1 of 4 runs of 150 seconds. ')
    + (moved.length ? 'Chrome\'s dictionary download, which the control also made, was sent to another Google server: ' + moved.join(', ') + '. ' : '')
    + childNote;
  if (childState === 'not run' && !unexplained.length) record('network', 'No upload and no unexpected request', 'not run', note);
  else if (!outsideOk || childState !== 'pass' || unexplained.length) record('network', 'No upload and no unexpected request', 'fail', note);
  else record('network', 'No upload and no unexpected request', 'pass', note);
  sudoRun(['ip', 'netns', 'del', ns]);
  sudoRun(['ip', 'link', 'del', 'v-host']);
  sudoRun(['iptables', '-t', 'nat', '-D', 'POSTROUTING', '-s', '10.200.0.2/32', '-o', 'eth0', '-j', 'MASQUERADE']);
  sudoRun(['iptables', '-D', 'FORWARD', '-i', 'v-host', '-o', 'eth0', '-j', 'ACCEPT']);
  sudoRun(['iptables', '-D', 'FORWARD', '-i', 'eth0', '-o', 'v-host', '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT']);
}

async function gradeNetwork(browserFile, binary, kind) {
  if (process.platform !== 'linux') {
    record('network', 'No upload and no unexpected request', 'not run', 'The independent network witness needs a Linux network namespace.');
    return;
  }
  if (!browserFile || !binary) {
    record('network', 'No upload and no unexpected request', 'not run', 'No browser was available.');
    return;
  }
  if (process.env.OFFVIEW_WITNESS !== '1') return gradeFromWitness(browserFile, binary, kind);
  const watchedBefore = watches.requests.length;
  await settleLogs();
  const withOffview = [];
  const without = [];
  for (let n = 1; n <= 3; n++) withOffview.push(await offviewRun(browserFile, n, kind));
  for (let n = 1; n <= 3; n++) without.push(await controlRun(binary, n));
  await settleLogs();
  const matched = new Set([...withOffview, ...without].map((row) => row.log).filter(Boolean));
  const earlier = [];
  if (fs.existsSync(netDir)) {
    for (const name of fs.readdirSync(netDir)) {
      if (name.endsWith('.json') && !matched.has(name) && !await logClosed(path.join(netDir, name))) earlier.push(name);
    }
  }
  const offviewLogs = requestsFromLogs('offview-', matched);
  const controlLogs = requestsFromLogs('control-', matched);
  const controlKeys = new Set(controlLogs.found.map(requestKey));
  const chrome = without.find(({ chrome }) => chrome && withOffview.every((run) => run.version === chrome.version))?.chrome;
  const keys = new Map();
  const keyMatches = (key) => {
    if (!keys.has(key)) keys.set(key, buildContainsKey(chrome.executable, key));
    return keys.get(key);
  };
  const only = [];
  const explained = [];
  const shared = [];
  const dictionaryFetches = new Set();
  // the names Chrome alone had to look up, and the Safe Browsing list
  const usual = new Set([...controlLogs.found.flatMap((item) => [item.host, askedName(item)]), 'safebrowsing.googleapis.com'].filter(Boolean));
  for (const item of offviewLogs.found) {
    const id = requestKey(item);
    const pathId = item.host + item.path;
    if (pathId === 'safebrowsing.googleapis.com/v4/threatListUpdates:fetch') {
      if (['URL_REQUEST', 'HTTP_STREAM_JOB_CONTROLLER'].includes(item.part) && item.bodylessBrowserGet && isChromeListBootstrap(item.search, chrome, keyMatches)) {
        const label = pathId + ' (Chrome list bootstrap; when present, the key matches the control executable)';
        if (!explained.includes(label)) explained.push(label);
      } else if (!only.some((row) => requestKey(row) === id)) only.push(item);
      continue;
    }
    if (controlKeys.has(id)) { if (!shared.includes(id)) shared.push(id); continue; }
    const asked = askedName(item);
    if (asked) {
      const dictionary = /^r+\d+---sn-[a-z0-9-]+\.gvt1\.com$/.test(asked) && offviewLogs.found.some((row) => row.host === asked && row.path === '/edgedl/chrome/dict/en-us-10-2.bdic');
      if (usual.has(asked) || dictionary) {
        const label = 'dns.google/dns-query (Chrome looks up a name that it also needs without Offview)';
        if (!explained.includes(label)) explained.push(label);
      } else if (!only.some((row) => row.asked === asked)) only.push({ ...item, asked });
      continue;
    }
    const names = paramNames(item.search);
    const allowed = item.host === 'clients2.google.com' && item.path === '/time/1/current' ? new Set(['cup2key', 'cup2hreq'])
      : item.host === 'update.googleapis.com' && item.path === '/service/update2/json' ? new Set(['cup2key', 'cup2hreq'])
      : item.host.endsWith('.gvt1.com') && item.path === '/edgedl/chrome/dict/en-us-10-2.bdic'
        ? new Set(['cms_redirect', 'met', 'mh', 'mip', 'mm', 'mn', 'ms', 'mt', 'mv', 'mvi', 'pl', 'rmhost', 'rms', 'shardbypass', 'smhost'])
        : null;
    const controlItem = controlLogs.found.find((row) => row.host + row.path === pathId || (allowed && row.path === item.path && row.host.endsWith('.gvt1.com') && item.host.endsWith('.gvt1.com')));
    const values = [...new URLSearchParams(item.search || '')];
    const controlValues = new Map(controlItem ? [...new URLSearchParams(controlItem.search || '')] : []);
    const unknown = [];
    const knownRedirect = allowed && values.length > 0 && values.every(([name, value]) => allowed.has(name) && !queryCarriesPage(value)) && controlItem;
    if (knownRedirect && item.bodylessBrowserGet) dictionaryFetches.add(item);
    if (knownRedirect) {
      /* The control fetched this dictionary file. The follow-on edge host and its routing values change every run. */
    } else if (controlItem && paramNames(item.search) === paramNames(controlItem.search)) {
      for (const [name, value] of values) {
        if (controlValues.get(name) === value) continue;
        if (!allowed || !allowed.has(name) || queryCarriesPage(value)) unknown.push(name);
      }
    } else unknown.push('query');
    if ((controlItem || knownRedirect) && !unknown.length) {
      const label = pathId + ' values of ' + [...allowed].join(', ') + ' differ, and those are Chrome\'s changing values';
      if (!explained.includes(label)) explained.push(label);
      continue;
    }
    if (unknown.length && unknown[0] !== 'query') item.unknown = unknown.join(',');
    if (!only.some((row) => requestKey(row) === id)) only.push(item);
  }
  const dictionaryHosts = [...new Set([...dictionaryFetches].map((item) => item.host))]
    .filter((host) => /^r+\d+---sn-[a-z0-9-]+\.gvt1\.com$/.test(host) && offviewLogs.found.every((item) => item.host !== host || dictionaryFetches.has(item)));
  if (process.env.WITNESS_MARKS) fs.appendFileSync(process.env.WITNESS_MARKS, JSON.stringify({ dictionaryHosts }) + '\n');
  const lookups = (logs) => [...new Set(logs.found.map(askedName).filter(Boolean))].sort().join(', ') || 'none';
  const askedBoth = [offviewLogs, controlLogs].some((logs) => logs.found.some(askedName)) ? `Names looked up at dns.google with Offview: ${lookups(offviewLogs)}. Without: ${lookups(controlLogs)}. ` : '';
  const unexpected = watches.requests.slice(watchedBefore).filter((req) => req.path !== '/favicon.ico' && !/^\/t\/\d+$/.test(req.path));
  const incomplete = [...earlier, ...offviewLogs.unreadable, ...controlLogs.unreadable, ...withOffview.filter((row) => !row.closed).map((row) => row.log), ...without.filter((row) => !row.closed).map((row) => row.log)].filter(Boolean);
  const runErrors = [...withOffview, ...without].map((row) => row.error).filter(Boolean);
  const note = 'Three runs with Offview and three without, same Chrome and the same flags. Offview clicks for two minutes. The control runs for 150 seconds, at least as long as the longest Offview browser in this test. '
    + (incomplete.length ? 'Net log cut before its closing brace: ' + [...new Set(incomplete)].join(', ') + '. The outside record is the witness. ' : 'Every net log closed. ')
    + 'Seen in both: ' + (shared.slice(0, 6).map((url) => url.split('?')[0]).join(', ') || 'none') + '. '
    + askedBoth + (explained.length ? 'Explained: ' + explained.slice(0, 6).join('; ') + '. ' : '')
    + (only.length ? 'Only with Offview, unexplained: ' + only.slice(0, 8).map((item) => item.host + item.path + (item.search ? ' (query names: ' + paramNames(item.search) + ')' : '') + (item.unknown ? ' unknown ' + item.unknown : '') + (item.asked ? ' asks for ' + item.asked : '') + ' via ' + item.part).join('; ') + '.' : 'No unexplained request appeared only with Offview.')
    + (unexpected.length ? ' Unexpected page requests: ' + unexpected.map((req) => req.method + ' ' + req.path).join(', ') + '.' : '')
    + (runErrors.length ? ' Run errors: ' + runErrors.join('; ') + '.' : '');
  if (only.length || runErrors.length || unexpected.length) {
    record('network', 'No upload and no unexpected request', 'fail', note);
  } else if (!offviewLogs.found.length || !controlLogs.found.length) {
    record('network', 'No upload and no unexpected request', 'not run', 'A side wrote no readable network log. ' + note);
  } else record('network', 'No upload and no unexpected request', 'pass', note);
  fs.rmSync(netDir, { recursive: true, force: true });
}

const OUTPUT_ROWS = {
  chat: 'Chat page with its closing reply', 'chat-turns': 'The chat page is matched with the turns', exports: 'Six exports, two of a kind queued',
  offline: 'The file on a second computer without a network', replay: 'Replay without a window', secrets: 'Planted secrets absent from every shared output',
};

async function gradeOutputs(runnable) {
  const missing = missingTools();
  if (!runnable.length) {
    for (const [id, title] of Object.entries(OUTPUT_ROWS)) record(id, title, 'not run', 'No browser was available.');
    return;
  }
  const probe = !missing.includes('ffprobe'), ocr = !missing.length;
  const ctx = { cli, cliLive, agentDir, connect, site, modules, chromium, testingBinary, packFile, archiveRoot, npx: npxWords(),
    probe, ocr, secrets: { pass: SECRET_PASS, card: SECRET_CARD } };
  const rows = Object.fromEntries(Object.keys(OUTPUT_ROWS).map((id) => [id, []]));
  const say = (id, kind, problems, note, state) => rows[id].push({ kind, state: state || (problems.length ? 'fail' : 'pass'), note: [problems.join('; '), note].filter(Boolean).join('. ') });
  const attempt = async (id, kind, run) => { try { return await run(); } catch (e) { say(id, kind, [e.message]); } };
  let reader = [];
  if (ocr) {
    try { reader = await readerWorks({ ...ctx, executablePath: testingBinary || undefined, folder: path.join(work, 'reader') }); } catch (e) { reader = [e.message]; }
  }
  for (const [kind, file] of runnable) {
    const folder = path.join(work, 'outputs-' + kind);
    fs.mkdirSync(folder);
    let rec;
    try { rec = await recordWork(ctx, kind, file); } catch (e) { rec = { kind, failed: e.message }; }
    if (rec.refused || rec.failed || !rec.saved) {
      for (const id of Object.keys(rows)) say(id, kind, [], rec.refused ? 'Start was refused, so this was not measured. ' + rec.refused : 'There is no saved recording to look at. ' + (rec.failed || JSON.stringify(rec.stopped.body)), rec.refused || id !== 'chat' ? 'not run' : 'fail');
      continue;
    }
    const report = [...(rec.status.body?.recovered || []), ...(rec.status.body?.tasks || [])].find((item) => item.id === rec.id)?.chat || modules.tasks.readRecord(path.join(profileOf('shared-' + kind).folder, (modules.tasks.readRecord(path.join(agentDir, 'library', 'tasks', rec.id + '.json')).instance) + '.json'))?.chat;
    const made = await attempt('exports', kind, () => exportAll(ctx, rec));
    const opened = made && await attempt('exports', kind, () => openExports(ctx, rec, made, folder));
    const chatProblems = [];
    if (rec.started.chat?.source !== 'page') chatProblems.push('start said ' + JSON.stringify(rec.started.chat));
    if (rec.stopped.body?.chat?.pending?.what !== 'closing reply') chatProblems.push('Stop did not report waiting for the closing reply');
    if (report?.saved !== 'page') chatProblems.push('the finished task says ' + JSON.stringify(report));
    if (report?.gap) chatProblems.push('the closing reply is reported missing: ' + report.gap.note);
    if (opened) chatProblems.push(...opened.chat);
    if (chatProblems.length) {
      say('chat', kind, chatProblems);
    } else if (!opened?.index || !ocr) {
      say('chat', kind, [], !ocr ? 'The closing hold in the exported video was not measured; missing ' + missing.join(', ') + '.' : 'The per-tab export could not be opened.', 'not run');
    } else {
      say('chat', kind, chatProblems, chatProblems.length ? '' : 'start --chat URL opened the page. The reply that came after Stop is readable throughout the last 2 seconds of the exported chat video, sampled at 10 Hz through the final frame.');
    }
    if (opened) {
      const problems = [...made.problems, ...opened.problems];
      say('exports', kind, problems, KINDS.length + ' formats and a second guide, submitted with export ID --as FORMAT and checked with job ID. ' + made.jobs.filter((job) => job.now?.state === 'done').length + ' jobs finished.'
        + (!probe ? ' Video durations could not be checked without ffprobe.' : !ocr ? ' File integrity and durations were checked; video text was not read.' : ''), problems.length ? 'fail' : probe ? 'pass' : 'not run');
    }
    const turnProblems = rec.posted.filter((turn) => turn.status !== 0 || turn.browser !== 'agent')
      .map((turn) => turn.role + '/' + turn.intent + ' was not accepted by the agent browser' + (turn.error ? ': ' + turn.error : ''));
    if (rec.posted.length !== 3 || report?.page !== 'chat page recorded' || report?.turns !== 3) {
      turnProblems.push('the finished task says "' + report?.page + '" with ' + (report?.turns ?? 'no') + ' turns; expected a confirmed page and three turns');
    }
    say('chat-turns', kind, turnProblems, turnProblems.length ? '' : 'The packed say command posted three turns, including the result after Stop. The saved chat report confirms the page.');
    const local = await attempt('replay', kind, async () => replayProblems(await replay(ctx, rec.id, rec.times, path.join(folder, 'replay'))));
    if (local) say('replay', kind, local.problems, local.problems.length ? '' : 'Windowless Studio shows the button before and after its click, and the closing reply throughout the last 2 seconds.');
    const [carried] = made?.files('file') || [];
    let away;
    if (!carried) say('offline', kind, [], 'There is no recording file to carry.', 'not run');
    else {
      away = await attempt('offline', kind, () => secondComputer(ctx, rec, carried[0], path.join(work, 'second-' + kind)));
      if (away?.notRun) say('offline', kind, [], away.notRun, 'not run');
      else if (away) {
        const played = away.played ? replayProblems(away.played) : { problems: ['it did not play'] };
        say('offline', kind, [...away.problems, ...played.problems], ['Clean account, no network, installed from the packed file', ...(away.notes || [])].join('. '));
      }
    }
    await attempt('secrets', kind, async () => {
      const jobs = made?.jobs || [];
      const files = [...jobs.flatMap((job) => (job.now?.result?.files || []).map((item) => item.path)),
        ...walk(path.join(agentDir, 'browsers')).filter((item) => /\.log$/.test(item) && !item.includes(path.sep + 'data' + path.sep)), ...walk(path.join(agentDir, 'library', 'jobs')).filter((item) => !item.endsWith('.lock'))];
      const texts = [...jobs.flatMap((job) => job.texts.map((text) => ['the answers of the ' + job.as + ' job', text])),
        ...rec.posted.map((turn) => ['the say answer', turn.output]), ['what Stop said', rec.stopped.stdout + rec.stopped.stderr], ['what status said', rec.status.stdout + rec.status.stderr]];
      const stored = ocr && away?.stored ? await readStored(away.stored) : [];
      const frames = [...opened?.frames || [], ...stored];
      const found = await searchSecrets(ctx, rec, { files, texts, frames });
      const coverage = 'Searched ' + files.length + ' files (exports, carried file, index, subtitles, job records and logs, where available), ' + texts.length + ' command answers and ' + frames.length + ' pictures.';
      const notMeasured = [!ocr && 'Missing ' + missing.join(', ') + ', so video text was not checked.', reader.length && 'Picture reader control failed: ' + reader.join('; '),
        !away?.stored && 'The carried file’s video pictures were not opened.', !opened && 'The exported videos were not opened.'].filter(Boolean);
      if (notMeasured.length) {
        say('secrets', kind, found.hits, [coverage, ...notMeasured].join(' '), found.hits.length ? 'fail' : 'not run');
        return;
      }
      const problems = [...found.hits];
      for (const [name, samples] of Object.entries(found.during)) if (!samples) problems.push('no picture from the form lane was read during: ' + name);
      if (!stored.length) problems.push('the recording file held no video pictures to search');
      if (made.problems.length || opened.problems.length || !opened.subtitleCount) problems.push('not all expected shared outputs were available to check');
      say('secrets', kind, problems, coverage + ' Form-lane samples while planted values were visible: '
        + Object.entries(found.during).map(([name, count]) => name + ' (' + count + ')').join(', ') + '. The reader found both secrets in ordinary source screenshots.');
      fs.writeFileSync(path.join(folder, 'pictures.json'), JSON.stringify({ moments: rec.moments, startedAt: rec.startedAt, frames }, null, 1));
    });
  }
  for (const [id, title] of Object.entries(OUTPUT_ROWS)) {
    const order = ['fail', 'not run', 'not built yet', 'pass'];
    const state = order.find((name) => rows[id].some((row) => row.state === name));
    const same = rows[id].every((row) => row.note === rows[id][0].note);
    record(id, title, state, same ? rows[id][0].note : rows[id].map((row) => row.kind + ' ' + row.state + ': ' + row.note).join(' | '));
  }
}

async function secondAccount(address, file) {
  if (process.platform === 'win32') return { ran: false, reason: 'A second Windows account is not created by this run.' };
  const sudo = run('sudo', ['-n', '-u', 'nobody', 'true'], { timeout: 5000 });
  if (sudo.status !== 0) return { ran: false, reason: 'No passwordless second account is available.' };
  const origin = new URL(address.replace(/^ws/, 'http')).origin;
  const curl = run('sudo', ['-n', '-u', 'nobody', 'curl', '-s', '-m', '3', '-o', '/dev/null', '-w', '%{http_code}', origin + '/json/version'], { timeout: 10000 });
  const read = run('sudo', ['-n', '-u', 'nobody', 'test', '-r', file], { timeout: 5000 });
  return { ran: true, http: (curl.stdout || '').trim(), unreadable: read.status !== 0 };
}

async function main() {
  const startedAt = new Date().toISOString();
  let stock = '';
  let testing = '';
  let primary = null;
  const watchTimer = setInterval(sampleWatch, 250);
  try {
    try {
      const packed = packNpm();
      const mb = (packed.size / 1024 / 1024).toFixed(1);
      if (packed.forbidden.length || packed.secrets.length) {
        record('pack', 'Packed file', 'fail', 'Private material in the packed file: ' + [...packed.forbidden, ...packed.secrets].join(', '));
        throw new Error('packed file rejected');
      }
      record('pack', 'Packed file', 'pass', packed.count + ' files, ' + mb + ' MB. Installed with npx from the packed file, not from the repository. No private notes, recordings, personal tests or credentials found.');
    } catch (e) {
      if (!steps.some((row) => row.id === 'pack')) record('pack', 'Packed file', 'fail', e.message);
      throw e;
    }
    try {
      const product = archiveRoot;
      const detail = await buildArchive();
      archiveRoot = product;
      record('archive', 'Release archive', 'pass', 'Shorter second case. ' + detail);
    } catch (e) {
      record('archive', 'Release archive', 'fail', e.message);
    }
    await loadModules();
    await startPage();
    const stockReal = await browserPath('stock');
    const testingReal = await browserPath('testing');
    testingBinary = testingReal || '';
    stock = stockReal && wrapBrowser(stockReal, 'stock');
    testing = testingReal && wrapBrowser(testingReal, 'testing');
    const chosen = browserChoice === 'stock' ? [['stock', stock]] : browserChoice === 'testing' ? [['testing', testing]] : [['stock', stock], ['testing', testing]];
    if (option('--only', '') === 'pause') {
      const ready = chosen.filter(([, file]) => file);
      const pauseRows = [];
      for (const [kind, file] of ready) pauseRows.push(await sleepPause(file, kind));
      recordPause(pauseRows);
      throw Object.assign(new Error('pause only'), { only: true });
    }

    const install = cli(['install', '--yes', '--dir', agentDir, '--agents', 'none'], {}, 30000);
    const installText = (install.stderr || '') + (install.stdout || '');
    if (missingSurface(installText) || /--yes/.test(installText) && install.status !== 0) {
      record('install', 'Install with one answer', 'not built yet', installText.trim().split('\n').slice(-3).join(' ') || 'The one-answer install flag is not accepted.');
    } else if (install.status !== 0) {
      record('install', 'Install with one answer', 'fail', installText.trim().slice(-500));
    } else {
      record('install', 'Install with one answer', 'pass', 'Accepted one answer and wrote the install.');
    }

    const cleanBrowser = stock || testing;
    const cleanKind = stock ? 'stock' : 'testing';
    const clean = cleanBrowser
      ? cli(['start', 'Clean', '--agent-browser', '--dir', agentDir, '--browser', cleanBrowser, '--idle-timeout', '30'], cleanKind === 'testing' && testingBinary ? { OFFVIEW_CHROME_FOR_TESTING: testingBinary } : {}, 90000)
      : { status: 1, body: null, stderr: '', stdout: 'No Chrome binary is available to start.' };
    const cleanText = (clean.body && clean.body.error && clean.body.error.message) || clean.stderr || clean.stdout;
    const installPassed = steps.some((row) => row.id === 'install' && row.status === 'pass');
    if (clean.status === 0 && clean.body?.address && clean.body.recording === true) {
      if (clean.body.token) stopTask(clean.body.id, clean.body.token);
      record('start', 'Start after the one answer', installPassed ? 'pass' : 'fail',
        installPassed
          ? 'Start returned an address and a recording after the one answer.'
          : 'A clean account started recording without the one-answer grant.');
    } else if (installPassed) {
      record('start', 'Start after the one answer', 'fail', 'The one-answer install succeeded, but start did not return a recording. ' + String(cleanText).trim().slice(0, 400));
    } else if (/agent control is off/i.test(cleanText) && !/install/i.test(cleanText)) {
      record('start', 'Start after the one answer', 'not built yet', 'A clean account is refused ("' + cleanText.trim().split('\n')[0] + '") and the refusal does not print the install command. The one-answer grant is not wired to start.');
    } else if (missingSurface(cleanText)) {
      record('start', 'Start after the one answer', 'not built yet', cleanText.trim().slice(0, 400));
    } else {
      record('start', 'Start after the one answer', 'fail', cleanText.trim().slice(0, 500));
    }
    killOurs();
    if (option('--only', '') === 'pictures') {
      const rows = [];
      for (const [kind, file] of [['stock', stockReal], ['testing', testingReal]].filter(([, file]) => file)) {
        try { rows.push(await tabAreas(file, kind)); }
        catch (e) { rows.push({ kind, problems: [e.message] }); }
      }
      if (!rows.length) record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'not run', 'No browser was available.');
      else if (rows.some((row) => row.refused) && !rows.some((row) => row.problems?.length)) record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'not run', 'Start was refused, so this was not measured. ' + rows.filter((row) => row.refused).map((row) => row.kind + ': ' + row.refused).join('; '));
      else if (rows.some((row) => row.problems?.length || row.refused)) record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'fail', rows.map((row) => row.kind + ': ' + (row.problems || [row.refused || 'not measured']).join('; ')).join(' | '));
      else record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'pass', rows.map((row) => row.kind + ': ' + row.note).join(' | '));
      throw Object.assign(new Error('pictures only'), { only: true });
    }
    if (option('--only', '') === 'outputs') {
      await gradeOutputs(chosen.filter(([, file]) => file));
      throw Object.assign(new Error('outputs only'), { only: true });
    }
    if (option('--only', '') === 'network') {
      const picked = browserChoice === 'testing' ? [testing, testingReal, 'testing'] : browserChoice === 'stock' ? [stock, stockReal, 'stock'] : [stock || testing, stockReal || testingReal, stock ? 'stock' : 'testing'];
      await gradeNetwork(picked[0], picked[1], picked[2]);
      throw Object.assign(new Error('network only'), { only: true });
    }

    const runnable = chosen.filter(([, file]) => file);
    if (!runnable.length) {
      record('tabs', 'Twelve tabs from two clients', 'not run', 'Neither installed Chrome nor Chrome for Testing is available.');
    }

    const recordings = [];
    const tabReports = [];
    const burstNotes = [];
    for (const [kind, file] of runnable) {
      const name = 'release-' + kind;
      const launched = await launch(name, file, 'Release ' + kind, kind);
      if (!launched.ok) {
        record('browsers', 'Start on ' + kind, 'fail', launched.error);
        continue;
      }
      const fromArchive = ourPids(archiveRoot).length > 0 || walk(profileOf(name).folder).some((item) => item.endsWith('keeper.log'));
      const pid = modules.tasks.readRecord(path.join(profileOf(name).folder, 'active.json'))?.browserPid;
      const cmdline = browserCommandLine(pid);
      const versionOk = launched.body.version && sameFile(launched.body.executable, file);
      const headless = /(?:^|\s)--headless=new(?:\s|$)/.test(cmdline);
      const passwordStore = process.platform !== 'linux' || cmdline.includes('--password-store=basic');
      if (!launched.worker || !versionOk || !headless || !passwordStore) {
        record('browsers', 'Start on ' + kind, 'fail', JSON.stringify({
          worker: launched.worker, version: launched.body.version, executable: launched.body.executable, headless, passwordStore, fromArchive,
        }));
        if (launched.body.token) stopTask(launched.body.id, launched.body.token);
        continue;
      }
      record('browsers', 'Start on ' + kind + ' ' + launched.body.version, 'pass', 'Address returned, worker running, browser ' + launched.body.executable + ', headless, no display in the child.');
      let driven;
      try {
        driven = await driveTwelve(launched.body.address);
      } catch (e) {
        tabReports.push({ kind, problems: [e.message] });
        stopTask(launched.body.id, launched.body.token);
        continue;
      }
      const badLabels = driven.labels.filter((label, i) => label !== 'confirmed-' + i);
      const slowMedian = median(driven.times);
      const slowTail = percentile(driven.times, 0.95);
      const tabProblems = [];
      if (badLabels.length) tabProblems.push('buttons not confirmed: ' + badLabels.join(', '));
      burstNotes.push(kind + ' simultaneous median ' + slowMedian + ' ms, slowest 5% ' + slowTail + ' ms');
      const accountFile = path.join(profileOf(name).folder, 'active.json');
      const account = await secondAccount(launched.body.address, accountFile);
      const stopped = stopTask(launched.body.id, launched.body.token);
      const saved = librarySaved(launched.body.id);
      let recording;
      try { recording = await readRecording(name, launched.body.id, file); } catch (e) {
        tabProblems.push('could not read the saved recording: ' + e.message);
      }
      if (recording) {
        tabProblems.push(...expectRecording(recording, launched.body.id, {
          clicks: 12, sentence: CHAT_SENTENCE, markers: ['marker-4', 'marker-11', 'confirmed-0'],
        }));
        const dumped = recordingText(recording);
        if (addressIn(dumped, launched.body.address)) tabProblems.push('the private address is in the saved recording');
        const extraClicks = clickTabs(recording).length - 12;
        if (extraClicks > 0) tabProblems.push(extraClicks + ' unexpected click steps');
      }
      const log = textOf(path.join(profileOf(name).folder, 'keeper.log'));
      if (addressIn(log, launched.body.address)) tabProblems.push('the private address is in the keeper log');
      tabReports.push({ kind, problems: tabProblems, slowMedian, slowTail, recording, stopped, saved, account, pageRefused: driven.pageRefused });
      recordings.push({ kind, id: launched.body.id, name, file, address: launched.body.address });
      if (!primary) {
        primary = { kind, file, ...launched.body, name };
        if (!saved || saved.state !== 'saved') {
          record('stop', 'Stop means saved', 'not built yet',
            'Stop returned ' + JSON.stringify(stopped.body && { state: stopped.body.state, gap: stopped.body.gap, counts: stopped.body.counts }) + '. No library confirmation file.');
        } else {
          record('stop', 'Stop means saved', 'pass', 'Library confirmation is present.');
        }
        if (!account.ran) record('address', 'Second account and web page refused', 'not run', account.reason);
        else if (account.http === '404' && account.unreadable && driven.pageRefused) {
          record('address', 'Second account and web page refused', 'pass', 'The other account got 404 and could not read the profile file. A page in the browser was refused.');
        } else record('address', 'Second account and web page refused', 'fail', JSON.stringify(account));
        record('password-store', 'No system key prompt', passwordStore ? 'pass' : 'fail',
          process.platform === 'linux' ? 'Chrome was started with the basic password store.' : 'Checked the launch flags for this platform.');
      }
    }
    if (tabReports.length) {
      const problems = tabReports.flatMap((item) => item.problems.map((problem) => item.kind + ': ' + problem));
      record('tabs', 'Twelve tabs from two clients', problems.length ? 'fail' : 'pass',
        [problems.join('; '), 'One client reused the first tab on each browser.'].filter(Boolean).join('. '));
    }
    if (burstNotes.length) {
      record('burst', 'Twelve clicks at the same instant', 'info',
        burstNotes.join('; ') + '. This is not the steady limit. It is recorded, and it is not a pass or a fail.');
    }

    const steadyNotes = [];
    const steadyProblems = [];
    const steadyRefused = [];
    for (const [kind, file] of runnable) {
      const all = [];
      for (let runN = 1; runN <= 3; runN++) {
        const name = 'steady-' + kind + '-' + runN;
        try {
          const launched = await launch(name, file, 'Steady ' + kind + ' ' + runN, kind);
          if (!launched.ok) {
            steadyRefused.push(kind + ' run ' + runN + ': ' + launched.error);
            continue;
          }
          const times = await steadyRun(launched.body.address, 120000);
          stopTask(launched.body.id, launched.body.token);
          all.push(...times);
          steadyNotes.push(kind + ' run ' + runN + ': ' + times.length + ' clicks, median ' + median(times) + ' ms');
          if (times.length < 20) steadyProblems.push(kind + ' run ' + runN + ' recorded only ' + times.length + ' clicks');
        } catch (e) {
          steadyProblems.push(kind + ' run ' + runN + ': ' + e.message);
        }
      }
      if (all.length) {
        const mid = median(all);
        const tail = percentile(all, 0.95);
        steadyNotes.push(kind + ' overall median ' + mid + ' ms, slowest 5% ' + tail + ' ms');
        if (!(mid < CLICK_MEDIAN_MS)) steadyProblems.push(kind + ' median ' + mid + ' ms, limit ' + CLICK_MEDIAN_MS);
        if (!(tail < CLICK_TAIL_MS)) steadyProblems.push(kind + ' slowest 5% ' + tail + ' ms, limit ' + CLICK_TAIL_MS);
      }
    }
    if (!runnable.length) record('steady', 'Steady clicks, two clients in turn', 'not run', 'No browser was available.');
    else if (steadyRefused.length && !steadyProblems.length) record('steady', 'Steady clicks, two clients in turn', 'not run', 'Start was refused, so this was not measured. ' + steadyRefused.join('; '));
    else record('steady', 'Steady clicks, two clients in turn', steadyProblems.length ? 'fail' : 'pass',
      (steadyProblems.length ? steadyProblems.join('; ') + '. ' : '') + steadyNotes.join('; ')
      + '. Three runs of two minutes, 12 tabs, clients clicking in turn. Limit: median under 100 ms, slowest 5% under 250 ms.');

    if (!steps.some((row) => row.id === 'tabs')) record('tabs', 'Twelve tabs from two clients', 'not run', refusalNote('No browser completed start.'));
    if (!steps.some((row) => row.id === 'stop')) record('stop', 'Stop means saved', 'not run', refusalNote('No recording was stopped.'));
    if (!steps.some((row) => row.id === 'address')) record('address', 'Second account and web page refused', 'not run', refusalNote('No recording was available.'));
    if (!steps.some((row) => row.id === 'password-store')) record('password-store', 'No system key prompt', 'not run', refusalNote('No browser was started.'));
    if (!steps.some((row) => row.id === 'burst')) record('burst', 'Twelve clicks at the same instant', 'not run', refusalNote('No recording was available.'));
    if (!steps.some((row) => row.id === 'browsers')) record('browsers', 'Both browsers', 'not run', 'No browser binary was found.');

    await gradeOutputs(runnable);

    const picked = browserChoice === 'testing' ? [testing, testingReal, 'testing'] : browserChoice === 'stock' ? [stock, stockReal, 'stock'] : [stock || testing, stockReal || testingReal, stock ? 'stock' : 'testing'];
    await gradeNetwork(picked[0], picked[1], picked[2]);

    if (process.platform !== 'linux') {
      record('windows', 'No window or focus change', 'not run', 'Browser launch flags were checked separately; the display socket witness only runs on Linux.');
    } else if (watches.displayFds.length) {
      record('windows', 'No window or focus change', 'fail', 'A display socket was opened: ' + JSON.stringify(watches.displayFds).slice(0, 500));
    } else if (!recordings.length) record('windows', 'No window or focus change', 'not run', refusalNote('No browser ran.'));
    else record('windows', 'No window or focus change', 'pass', 'The child had no display variables and no display socket. Focus was not moved because no display connection was opened.');

    if (process.platform === 'linux' && recordings.length && !parentDisplay) {
      record('no-display', 'Start with no display server', 'pass', 'DISPLAY was unset for the product and the recording was saved.');
    } else if (process.platform === 'linux' && recordings.length) {
      record('no-display', 'Start with no display server', 'pass', 'The product process had no DISPLAY even though this machine has one. A logged-out boot was not claimed.');
    } else record('no-display', 'Start with no display server', 'not run', refusalNote('No recording ran.'));

    if (runnable.length >= 1 && recordings.length) {
      const left = runnable[0];
      const right = runnable[1] || runnable[0];
      const first = await launch('pair-a', left[1], 'Pair A', left[0]);
      const second = await launch('pair-b', right[1], 'Pair B', right[0]);
      if (!first.ok || !second.ok) {
        record('two-browsers', 'Two browsers at once', 'not run', 'Start was refused, so this was not measured. ' + (first.error || '') + ' ' + (second.error || ''));
      } else try {
        await oneClick(first.body.address, '/t/7');
        await oneClick(second.body.address, '/t/8');
        stopTask(first.body.id, first.body.token);
        stopTask(second.body.id, second.body.token);
        const recA = await readRecording('pair-a', first.body.id, left[1]);
        const recB = await readRecording('pair-b', second.body.id, right[1]);
        const problems = [];
        const lostA = clickSurvived(recA, 7);
        const lostB = clickSurvived(recB, 8);
        if (lostA) problems.push('first recording: ' + lostA);
        if (lostB) problems.push('second recording: ' + lostB);
        if (recordingText(recA).includes('marker-8')) problems.push('first recording contains the other tab');
        if (recordingText(recB).includes('marker-7')) problems.push('second recording contains the other tab');
        record('two-browsers', 'Two browsers at once', problems.length ? 'fail' : 'pass', problems.join('; ') || 'Two separate recordings, each with only its own marker.');
      } catch (e) {
        record('two-browsers', 'Two browsers at once', 'fail', e.message);
      }
    } else record('two-browsers', 'Two browsers at once', 'not run', refusalNote('No browser was available.'));

    const pauseRows = [];
    for (const [kind, file] of runnable) {
      try { pauseRows.push(await sleepPause(file, kind)); }
      catch (e) { pauseRows.push({ kind, problems: [e.message] }); }
    }
    recordPause(pauseRows);

    const lagRows = [];
    for (const [kind, file] of runnable) {
      for (let n = 1; n <= 5; n++) {
        const victim = n <= 3 ? 'keeper' : 'browser';
        const name = 'lag-' + kind + '-' + victim + '-' + n;
        try {
          const launched = await launch(name, file, 'Lag ' + kind + ' ' + n, kind);
          if (!launched.ok) {
            lagRows.push({ kind, victim, n, refused: launched.error });
            continue;
          }
          const client = await connect(launched.body.address);
          const tokens = [];
          const stamp = async (page, tag) => {
            const id = tag + n + 'x' + tokens.length + 'x' + Math.random().toString(16).slice(2, 8);
            const at = await page.evaluate((value) => {
              document.body.insertAdjacentText('beforeend', ' ' + value);
              return Date.now();
            }, id);
            tokens.push({ id, at, tag });
          };
          try {
            const quiet = client.contexts()[0].pages()[0];
            await quiet.goto(site + '/t/9', { waitUntil: 'domcontentloaded', timeout: 15000 });
            const busy = await client.contexts()[0].newPage();
            await busy.goto(site + '/t/10', { waitUntil: 'domcontentloaded', timeout: 15000 });
            await stamp(quiet, 'quiet');
            const until = Date.now() + 10000;
            while (Date.now() < until) {
              await stamp(busy, 'busy');
              await delay(200);
            }
          } finally {
            await client.close().catch(() => {});
          }
          const killAt = Date.now();
          const task = modules.tasks.readRecord(path.join(profileOf(name).folder, 'active.json'));
          process.kill(victim === 'browser' ? task.browserPid : task.pid, 'SIGKILL');
          await delay(500);
          const stopped = victim === 'browser'
            ? cli(['stop', launched.body.id, '--agent-browser', '--dir', agentDir], { OFFVIEW_TASK_TOKEN: launched.body.token }, 90000)
            : cli(['status', '--agent-browser', '--dir', agentDir], {}, 90000);
          const recording = await readRecording(name, launched.body.id, file);
          const text = recordingText(recording);
          const saved = tokens.filter((token) => text.includes(token.id));
          const lost = tokens.filter((token) => !text.includes(token.id)).sort((a, b) => a.at - b.at);
          const newestBusy = saved.filter((token) => token.tag === 'busy').reduce((max, token) => Math.max(max, token.at), 0);
          const gap = stopped.body?.gap || (stopped.body?.recovered || []).find((item) => item.id === launched.body.id)?.gap;
          const gapFrom = gap?.from ?? recording.session?.interrupted?.from ?? null;
          lagRows.push({
            kind, victim, n,
            quietKept: text.includes(tokens.find((token) => token.tag === 'quiet').id),
            gapNamed: gap?.reason === 'interrupted' || recording.session?.stopReason === 'interrupted',
            gapMissing: gapFrom == null,
            gapLate: gapFrom != null && lost[0] && gapFrom > lost[0].at,
            gapFrom, firstLostAt: lost[0]?.at || null,
            busyLag: newestBusy ? killAt - newestBusy : null,
          });
        } catch (e) {
          lagRows.push({ kind, victim, n, error: e.message });
        }
      }
    }
    if (!runnable.length) record('kill-lag', 'Kill loses at most a few seconds', 'not run', 'No browser was available.');
    else {
      const problems = [];
      const refusals = [];
      for (const row of lagRows) {
        if (row.refused) refusals.push(row.kind + ' ' + row.victim + ' ' + row.n + ': ' + row.refused);
        else if (row.error) problems.push(row.kind + ' ' + row.victim + ' ' + row.n + ': ' + row.error);
        else {
          if (!row.quietKept) problems.push(row.kind + ' ' + row.victim + ' ' + row.n + ': the change from 10 seconds before the kill was lost');
          if (!row.gapNamed) problems.push(row.kind + ' ' + row.victim + ' ' + row.n + ': the gap was not named');
          if (row.gapMissing) problems.push(row.kind + ' ' + row.victim + ' ' + row.n + ': the gap has no from');
          else if (row.gapLate) problems.push(row.kind + ' ' + row.victim + ' ' + row.n + ': from is ' + (row.gapFrom - row.firstLostAt) + ' ms after the first lost change');
        }
      }
      const lags = lagRows.filter((row) => !row.refused && !row.error).map((row) => row.busyLag).filter((value) => value != null);
      const worst = lags.length ? Math.max(...lags) : null;
      if (lags.length && worst > 5000) problems.push('newest saved change was ' + worst + ' ms old, limit 5000 ms');
      else if (!refusals.length && !lags.length) problems.push('newest saved change was missing, limit 5000 ms');
      if (problems.length) {
        record('kill-lag', 'Kill loses at most a few seconds', 'fail',
          problems.join('; ') + (worst == null ? '' : ' Worst busy-tab save lag ' + worst + ' ms over ' + lags.length + ' kills.'));
      } else if (refusals.length) {
        record('kill-lag', 'Kill loses at most a few seconds', 'not run', 'Start was refused, so this was not measured. ' + refusals.join('; '));
      } else {
        record('kill-lag', 'Kill loses at most a few seconds', 'pass',
          'A change 10 seconds before each kill was saved, and the named gap starts no later than the first lost change. Worst busy-tab save lag ' + worst + ' ms over ' + lags.length + ' kills.');
        if (worst != null) steps.at(-1).worstLagMs = worst;
      }
    }

    const pictureRows = [];
    for (const [kind] of runnable) {
      const real = kind === 'testing' ? testingReal : stockReal;
      try { pictureRows.push(await tabAreas(real, kind)); }
      catch (e) { pictureRows.push({ kind, problems: [e.message] }); }
    }
    if (!runnable.length) record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'not run', 'No browser was available.');
    else if (pictureRows.some((row) => row.refused) && !pictureRows.some((row) => row.problems?.length)) {
      record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'not run', 'Start was refused, so this was not measured. ' + pictureRows.filter((row) => row.refused).map((row) => row.kind + ': ' + row.refused).join('; '));
    } else if (pictureRows.some((row) => row.problems?.length)) {
      record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'fail', pictureRows.map((row) => row.kind + ': ' + (row.problems || ['named']).join('; ')).join(' | '));
    } else {
      record('tab-video', 'Canvas, WebGL, video and a cross-site frame', 'pass', pictureRows.map((row) => row.kind + ': ' + row.note).join(' | '));
    }

    const removed = cli(['uninstall', '--dir', agentDir], {}, 30000);
    const lostContents = [];
    for (const item of recordings) {
      try {
        const recording = await readRecording(item.name, item.id, item.file);
        if (recording?.session?.id !== item.id) lostContents.push(item.id + ' was not the saved session');
        else if (!(recording.steps || []).length && !(recording.chunks || []).length) lostContents.push(item.id + ' has no saved content');
      } catch (e) {
        lostContents.push(item.id + ': ' + e.message);
      }
    }
    const uninstallText = (removed.stderr || '') + (removed.stdout || '');
    const uninstallProblems = [];
    if (removed.status !== 0) uninstallProblems.push('uninstall ended with ' + removed.status + ': ' + uninstallText.trim().slice(-300));
    if (lostContents.length) uninstallProblems.push('it did not keep the saved recording: ' + lostContents.join('; '));
    for (const name of ['permission.json', 'runtime']) if (fs.existsSync(path.join(agentDir, name))) uninstallProblems.push(name + ' is still there');
    const refusedNow = () => {
      const again = cli(['start', 'After uninstall', '--agent-browser', '--dir', agentDir, ...(stock || testing ? ['--browser', stock || testing] : [])], {}, 60000);
      if (again.body?.token) stopTask(again.body.id, again.body.token);
      return again.status !== 0 && /install --yes/.test(again.body?.error?.message || '');
    };
    if (!refusedNow()) uninstallProblems.push('a start after uninstall was not refused with the install command');
    const silent = cli(['install', '--dir', agentDir, '--agents', 'none'], {}, 30000);
    if (!refusedNow()) uninstallProblems.push('installing again without an answer let agents record');
    record('uninstall', 'Uninstall keeps recordings, and install asks again', uninstallProblems.length ? 'fail' : 'pass', uninstallProblems.join('; ')
      || 'The installed program and the permission are gone, ' + recordings.length + ' saved recordings still open, a start is refused with the install command, and installing again without an answer (exit ' + silent.status + ') gives no permission.');

    if (wantDaemon) {
      if (process.platform !== 'darwin') record('launch-daemon', 'LaunchDaemon', 'not run', 'This switch runs only on macOS.');
      else {
        const probe = cli(['install', '--launch-daemon', '--dir', agentDir], {}, 20000);
        const text = (probe.stderr || '') + (probe.stdout || '');
        record('launch-daemon', 'LaunchDaemon', missingSurface(text) ? 'not built yet' : 'fail', text.trim().slice(0, 400) || 'The LaunchDaemon flag was not accepted.');
      }
    } else record('launch-daemon', 'LaunchDaemon', 'not run', 'Pass --launch-daemon on macOS. It is not run here, and that is not a pass.');

    if (wantTask) {
      if (process.platform !== 'win32') record('scheduled-task', 'Scheduled task', 'not run', 'This switch runs only on Windows.');
      else {
        const probe = cli(['install', '--scheduled-task', '--dir', agentDir], {}, 20000);
        const text = (probe.stderr || '') + (probe.stdout || '');
        record('scheduled-task', 'Scheduled task', missingSurface(text) ? 'not built yet' : 'fail', text.trim().slice(0, 400) || 'The scheduled-task flag was not accepted.');
      }
    } else record('scheduled-task', 'Scheduled task', 'not run', 'Pass --scheduled-task on Windows. It is not run here, and that is not a pass.');

    if (wantFocus) {
      record('focus', 'Focus stays put', 'not run', parentDisplay ? 'This display did not answer a window query, so focus was not claimed.' : 'No display was available to watch.');
    } else record('focus', 'Focus while another app stays in front', 'not run', 'Pass --watch-focus in an interactive session. Not run, not a pass.');

    if (wantSignin) {
      record('sign-in', 'Sign in, then start without a window', 'not run', 'A sign-in window needs an interactive display and a person. Not run.');
    } else record('sign-in', 'Sign in, then start without a window', 'not run', 'Pass --signin on a machine with a display. Not run, not a pass.');

    if (process.platform !== 'darwin') record('privacy-log', 'Privacy and keychain log', 'not run', 'The macOS privacy log is not on this machine.');
    if (process.platform !== 'win32') record('registry', 'No registry change', 'not run', 'Windows registry is not on this machine.');
    if (process.platform !== 'win32') record('foreground-kill', 'Tool that ends child processes', 'not run', 'The Windows foreground kill check is not on this machine.');
  } catch (e) {
    if (!e.only) record('harness', 'Release path', 'fail', e.message);
  } finally {
    clearInterval(watchTimer);
    server?.close();
    innerServer?.close();
    killOurs();
    await delay(300);
    killOurs();
  }

  const counts = { pass: 0, fail: 0, 'not built yet': 0, 'not run': 0, info: 0 };
  for (const row of steps) counts[row.status] = (counts[row.status] || 0) + 1;
  const unmet = [...required].filter((id) => !steps.some((row) => row.id === id && row.status === 'pass'));
  const goal = unmet.length ? 'incomplete' : 'met';
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const summary = {
    goal, commit, archive: archiveRoot, platform: process.platform, display: false, startedAt, endedAt: new Date().toISOString(),
    counts, unmet, steps,
  };
  const result = {
    commit, platform: process.platform, goal,
    steps: steps.map((row) => ({ id: row.id, state: row.status, note: row.detail, commit, platform: process.platform })),
  };
  const table = ['status         step', ...steps.map((row) => row.status.padEnd(14) + ' ' + row.id)];
  console.log('\n' + table.join('\n'));
  console.log('\nGoal: ' + goal + '. pass ' + counts.pass + ', fail ' + counts.fail + ', not built yet ' + counts['not built yet'] + ', not run ' + counts['not run'] + ', info ' + counts.info + '.');
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'summary.txt'), table.join('\n') + '\n\nGoal: ' + goal + '\n');
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  }
  const failed = counts.fail > 0 || (strict && unmet.length > 0);
  process.exitCode = failed ? 1 : 0;
}

await main();
