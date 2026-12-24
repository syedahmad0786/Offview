// An agent browser recording with tab video, in this process: what agent/keeper.mjs does, with the parts in reach.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { openBrowser } from '../../agent/browser.mjs';
import { begin, extensionPage } from '../../agent/keeper.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { relay } from '../../agent/relay.mjs';
import { tabVideo } from '../../agent/tab-video.mjs';
import { profileFolder, secret, taskRoot } from '../../agent/tasks.mjs';
import { powershellPath, restrictToUser } from '../../agent/winacl.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { poll } from './agent-video-browser.mjs';

export const startedOn = process.env.DISPLAY; // the screen this suite was run on, for the one that needs it
for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[key];

export const browsers = process.argv.includes('--testing') ? [chromium.executablePath()] : process.argv.includes('--stock') ? [undefined] : [undefined, chromium.executablePath()];

// pages: path -> HTML, a function of the request, null for an answer without a page, false for no answer, or { first, wait, rest } for a page that comes in two parts. The same server answers as 127.0.0.1 and as localhost, which are two sites.
export async function site(pages) {
  const server = http.createServer((req, res) => {
    const page = pages[req.url.split('?')[0]];
    if (page === undefined) return res.writeHead(404).end();
    if (page === null) return res.writeHead(204).end();
    if (page === false) return; // never answers
    if (Buffer.isBuffer(page)) return res.writeHead(200, { 'Content-Type': 'video/webm' }).end(page);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (page.first) { res.write(page.first); return setTimeout(() => res.end(page.rest), page.wait); }
    res.end(typeof page === 'function' ? page(req) : page);
  });
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, other: `http://localhost:${port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

const run = promisify(execFile);
// The processor time of every process that names this folder in its command line, and of what those started.
export async function processorSeconds(dir) {
  const rows = [];
  if (process.platform === 'win32') {
    const script = "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, (($_.KernelModeTime + $_.UserModeTime) / 1e7).ToString([Globalization.CultureInfo]::InvariantCulture), $_.CommandLine }";
    const { stdout } = await run(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, maxBuffer: 1 << 26 });
    for (const line of stdout.split(/\r?\n/)) { const m = line.match(/^(\d+) (\d+) ([\d.]+) (.*)/); if (m) rows.push({ id: m[1], parent: m[2], seconds: Number(m[3]), args: m[4] }); }
  } else {
    const { stdout } = await run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,time=,args='], { maxBuffer: 1 << 26 });
    for (const line of stdout.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?([\d:.]+)\s+(.*)/); // Linux: [days-]hh:mm:ss, Mac: mm:ss.cc
      if (m) rows.push({ id: m[1], parent: m[2], seconds: Number(m[3] || 0) * 86400 + m[4].split(':').reduce((a, v) => a * 60 + Number(v), 0), args: m[5] });
    }
  }
  const mine = new Set(rows.filter(r => r.args.includes(dir)).map(r => r.id));
  for (let size = -1; size !== mine.size;) { size = mine.size; for (const r of rows) if (mine.has(r.parent)) mine.add(r.id); }
  return rows.reduce((a, r) => a + (mine.has(r.id) ? r.seconds : 0), 0);
}

const lanesOf = (page, id) => page.evaluate(`import('./screen/store.js').then(async s => {
  const db = await s.openScreenDB();
  return Promise.all((await s.getLanes(db, '${id}')).map(async ({ act, decoderConfig, ...lane }) => ({ ...lane, groups: await Promise.all((await s.gopTimes(db, '${id}', lane.laneId)).map(async t0 => {
    const g = await s.getGop(db, '${id}', lane.laneId, t0); return { t0, t1: g.t1, n: g.n, w: g.w, h: g.h, bytes: g.bytes, ts: [...g.ts], open: g.open };
  })) })));
})`);

export async function recording({ browser, mode = 'auto', cpus = 4, settings }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-'));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true });
  const root = taskRoot(dir);
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const folder = profileFolder(root);
  const b = await openBrowser({ root, folder, browser });
  const drivers = [];
  let server, video;
  const close = async () => {
    for (const d of drivers) await d.close().catch(() => {});
    server?.close();
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    b.control = await connectWorker(b, dir);
    const page = await extensionPage(b, 'settings.html');
    if (settings) await page.evaluate(`chrome.storage.local.set({ abxSettings: ${JSON.stringify(settings)} })`);
    const task = { key: secret() };
    await poll(async () => (await b.control.client(task.key).status()).agentControl.enabled, 'agent control');
    await begin(b, task, 'Tab video', false);
    const gaps = [], logs = [];
    server = await relay(b.pipe, { gap: reason => gaps.push(reason), frames: mode !== 'off', acted: target => video?.acted(target) });
    video = await tabVideo({ pipe: b.pipe, control: b.control, pages: server.pages, id: task.id, mode, cpus, log: (event, details) => logs.push({ event, ...details }) });
    const connect = async () => {
      const driver = await chromium.connectOverCDP(server.address);
      drivers.push(driver);
      return driver.contexts()[0];
    };
    const targetOf = async p => (await (await p.context().newCDPSession(p)).send('Target.getTargetInfo')).targetInfo.targetId;
    // Ends the recording and reads what was saved: the steps and tabs, and every tab's video row with its encoded groups.
    // The next encoders of this browser give their first picture only after ms, as those of some graphics cards do.
    const inEncoder = async expression => {
      const { targetInfos } = await b.pipe.send('Target.getTargets', { filter: [{ type: 'background_page' }] });
      const { sessionId } = await b.pipe.send('Target.attachToTarget', { targetId: targetInfos.find(t => t.url.endsWith('/screen/share.html')).targetId, flatten: true });
      await b.pipe.send('Runtime.evaluate', { expression }, sessionId);
    };
    const slowEncoder = ms => inEncoder(`{ const Real = VideoEncoder; globalThis.VideoEncoder = class extends Real {
        constructor({ output, error }) { const at = performance.now() + ${ms}; super({ error, output: (...a) => setTimeout(() => output(...a), Math.max(0, at - performance.now())) }); }
        flush() { return super.flush().then(() => new Promise(r => setTimeout(r, ${ms}))); } } }`);
    const stop = async () => {
      const saved = await video?.finish();
      const client = b.control.client(task.key);
      const stopped = await client.stop({ id: task.id, export: { video: false, sop: false } });
      await b.control.evaluate(`ABX.sessions.waitForStop('${task.id}')`);
      const library = await extensionPage(b, 'library.html');
      const data = await library.evaluate(`import('./db.js').then(async db => { const d = await db.loadSession(await db.openDB(), '${task.id}'); return { session: d.session, steps: d.steps, tabs: d.tabs }; })`);
      const lanes = await lanesOf(library, task.id);
      return { saved, stopped, data, lanes, library, video: tabId => lanes.find(l => l.tabId === tabId) };
    };
    // The browser dies without a word; the next start of the same profile finds what was saved.
    const crash = async () => {
      b.child.kill('SIGKILL');
      await b.exit;
      server.close();
      const again = await openBrowser({ root, folder, browser });
      again.control = await connectWorker(again, dir);
      const library = await extensionPage(again, 'library.html');
      const lanes = await poll(async () => { const l = await lanesOf(library, task.id); return l.length && l.every(x => x.state === 'ended') && l; }, 'lanes ended after a crash');
      return { lanes, library, close: again.close };
    };
    const lanes = library => lanesOf(library, task.id);
    return { crash, lanes, inEncoder, slowEncoder, dir, b, task, server, video, logs, gaps, connect, targetOf, stop, close, identity: async p => server.identity(await targetOf(p)) };
  } catch (error) { await close(); throw error; }
}

// The same recording in a person's own browser, whose extension films the tab itself (extension/screen/tab-pictures.js).
// others: the start options of recordings started after the first. The tab belongs to the last one, which shares it with
// the rest. stop() ends the first one that still runs, and the next one then films the same open page.
// asked: false leaves the question about filming open.
export async function ownRecording({ settings, others = [], asked = true, extension = path.resolve('extension') } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvo-'));
  const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: 'chromium', headless: true, viewport: null, // an emulated size larger than the window is cut off in pictures
    args: ['--window-size=1300,900', '--disable-extensions-except=' + extension, '--load-extension=' + extension] });
  const close = async () => { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); };
  try {
    const own = async route => { const page = await ctx.newPage(); await page.goto(`chrome-extension://${EXTENSION_ID}/${route}`); return page; };
    const library = await own('settings.html');
    await library.evaluate(([s, asked]) => Promise.all([s && chrome.storage.local.set({ abxSettings: s }), chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, ...(asked && { tabVideo: true }) } })]), [settings, asked]);
    const command = async (query, n = 0) => {
      const page = await own(`agent.html?agent=tester&key=own-recording-test-${n}&${query}`);
      const { ok, result, error } = await poll(() => page.evaluate('window.offviewResult'), query, 60000);
      await page.close();
      if (!ok) throw new Error(query + ': ' + JSON.stringify(error));
      return result;
    };
    const running = [];
    for (const [n, options] of ['', ...others].entries()) running.push({ n, ...await command('cmd=start&' + options, n) });
    // The task's tab opens after the start: one that was open before is never recorded.
    const tabs = () => library.evaluate(() => chrome.tabs.query({}).then(all => all.map(t => t.id)));
    const before = await tabs(), p = await ctx.newPage();
    const [tabId] = (await tabs()).filter(t => !before.includes(t));
    const owner = running.at(-1);
    for (const r of [owner, ...running.slice(0, -1)]) {
      if (r !== owner) await command('cmd=tabs.grant&to=' + r.startedBy.handle, owner.n);
      const { tabs: [added] } = await command(`cmd=tabs.add&tabIds=${tabId}${r !== owner ? '&share=true' : ''}`, r.n);
      if (added.outcome !== 'added') throw new Error('The tab was not added: ' + added.outcome);
    }
    const task = { id: running[0].sessionId, filmNote: running[0].filmNote };
    const stop = async () => {
      const { n, sessionId: id } = running.shift(), stopped = await command('cmd=stop', n);
      const data = await library.evaluate(`import('./db.js').then(async db => { const d = await db.loadSession(await db.openDB(), '${id}'); return { session: d.session, steps: d.steps, tabs: d.tabs }; })`);
      const lanes = await lanesOf(library, id);
      return { stopped, data, lanes, library, video: tab => lanes.find(l => l.tabId === tab) };
    };
    return { task, own, command, logs: [], connect: async () => ({ pages: () => [p] }), identity: async () => ({ tabId }), stop, close };
  } catch (error) { await close(); throw error; }
}

// The saved picture of a lane at a time, as [r, g, b] at the given points (0 to 1 across the picture), or null where there is none.
export function colours(library, id, laneId, at, points) {
  return library.evaluate(`Promise.all([import('./screen/player.js'), import('./screen/store.js'), import('./core/tab-video.js')]).then(async ([{ ScreenLanePlayer }, s, t]) => {
    const db = await s.openScreenDB();
    const row = (await s.getLanes(db, '${id}')).find(l => l.laneId === ${laneId});
    const lane = t.tabVideo(row, row.startedAt, row.endedAt);
    const p = new ScreenLanePlayer({ db, sessionId: '${id}', lane, root: document.body });
    p.show(${at});
    for (let i = 0; i < 200 && !p.settled(); i++) await new Promise(r => setTimeout(r, 20));
    const out = p.drawnT == null ? null : ${JSON.stringify(points)}.map(([x, y]) => [...p.readPixel(Math.floor(x * p.canvas.width), Math.floor(y * p.canvas.height))].slice(0, 3));
    p.destroy();
    return out;
  })`);
}

// Every saved picture of every tab: when it was taken and how much of it is the given colour (each channel within 60).
export function everyPicture(library, id, [r, g, b]) {
  return library.evaluate(`import('./screen/store.js').then(async s => {
    const db = await s.openScreenDB(), out = [];
    for (const lane of await s.getLanes(db, '${id}')) for (const t0 of await s.gopTimes(db, '${id}', lane.laneId)) {
      const group = await s.getGop(db, '${id}', lane.laneId, t0);
      const frames = [];
      const decoder = new VideoDecoder({ output: f => frames.push(f), error: e => { throw e; } });
      decoder.configure({ codec: group.codec, codedWidth: group.w, codedHeight: group.h, ...group.decoderConfig, hardwareAcceleration: 'prefer-software' });
      let at = 0;
      for (let i = 0; i < group.n; i++) {
        decoder.decode(new EncodedVideoChunk({ type: group.keys[i] ? 'key' : 'delta', timestamp: Math.round(group.ts[i] * 1000), data: group.data.subarray(at, at += group.sizes[i]) }));
        if (frames.length < 8 && i < group.n - 1) continue;
        if (i === group.n - 1) await decoder.flush(); else await new Promise(r => setTimeout(r));
        for (const f of frames.splice(0)) {
          const w = f.visibleRect.width, h = f.visibleRect.height, px = new Uint8Array(w * h * 4);
          await f.copyTo(px, { format: 'RGBA', layout: [{ offset: 0, stride: 4 * w }] });
          let hits = 0;
          for (let y = 2; y < h; y += 6) for (let x = 2; x < w; x += 6) { const o = (y * w + x) * 4; if (Math.abs(px[o] - ${r}) < 60 && Math.abs(px[o + 1] - ${g}) < 60 && Math.abs(px[o + 2] - ${b}) < 60) hits++; }
          out.push({ tabId: lane.tabId, ts: f.timestamp / 1000, hits });
          f.close();
        }
      }
      decoder.close();
    }
    return out;
  })`);
}
