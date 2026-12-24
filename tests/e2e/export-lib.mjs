// Shared helpers for the export e2e suite and the export bench: serve the repo, open the viewer on a
// demo session (no extension needed), drive the Export dialog, probe the saved file with ffprobe/ffmpeg,
// and sample the browser's process memory (PSS per process type, from /proc) while an export runs.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function savedViewer(ctx, worker, dump) {
  const page = await ctx.newPage();
  try {
    await page.goto(new URL('settings.html', worker.url()).href);
    const id = await page.evaluate(async fixture => {
      const { openDB, importDump } = await import('/db.js');
      const db = await openDB();
      try { return await importDump(db, fixture); } finally { db.close(); }
    }, dump);
    return new URL(`viewer.html?session=${encodeURIComponent(id)}`, worker.url()).href;
  } finally { await page.close(); }
}

export function installExportWindowHook(extensionCopy, hook) {
  const htmlPath = path.join(extensionCopy, 'export.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const script = '<script type="module" src="export.js"></script>';
  if (!html.includes(script)) throw new Error('Export module entry not found');
  fs.writeFileSync(htmlPath, html.replace(script, `<script src="test-export-hook.js"></script>${script}`));
  fs.writeFileSync(path.join(extensionCopy, 'test-export-hook.js'), `{
    const params = new URLSearchParams(location.search);
    const owner = (window.parent !== window ? window.parent : window.opener) || (params.has('owner')
      ? chrome.extension.getViews({ tabId: Number(params.get('owner')) }).find(view => view.location.pathname.endsWith('/viewer.html'))
      : null);
    (${hook})(owner);
  }`);
}

// A recorded subtree nested deeper than the background renderer serialises (LIMITS.depth in core/dom-snapshot.js).
// The browser paints such a page, so a visible export shows it; the background renderer must omit it.
export function unserialisableSubtree(firstId, depth = 420) {
  let node = { type: 2, id: firstId + depth, tagName: 'span', attributes: {}, childNodes: [] };
  for (let i = depth - 1; i >= 0; i--) {
    node = { type: 2, id: firstId + i, tagName: 'div', attributes: i ? {} : { style: 'height:0;overflow:hidden' }, childNodes: [node] };
  }
  return node;
}

export function blockedReplayAsset(message) {
  return /^Loading the (?:image|font|stylesheet|media) '(?:https?:|chrome-extension:)/.test(message) &&
    message.includes('Content Security Policy directive:') && /'self' (?:'unsafe-inline' )?data: blob:/.test(message) &&
    message.includes('The action has been blocked.');
}

export async function serve(sessionFile) {
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
  const server = http.createServer((req, res) => {
    const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const f = u === '/session.json' ? sessionFile : path.join(root, u);
    if ((u !== '/session.json' && !f.startsWith(root)) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

// dpr 2 makes a 1920x1080 window a 3840x2160 surface, like a 4K laptop.
export async function launch({ dpr = 1 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-export-prof-'));
  const args = ['--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'];
  if (dpr !== 1) args.push(`--force-device-scale-factor=${dpr}`);
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true, args });
  // Fault injection for the export window: a test sets window.__abxTestPatch = (win) => {...} on the viewer, and the
  // export window applies it to itself before its own scripts run.
  await ctx.addInitScript(() => { try { const o = window.opener; if (o && typeof o.__abxTestPatch === 'function') o.__abxTestPatch(window); } catch (e) { /* not ours */ } });
  return { ctx, profile };
}

export async function openViewer(ctx, base, errors = []) {
  const p = ctx.pages()[0] || await ctx.newPage();
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::|favicon/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
  await p.goto(`${base}/extension/viewer.html?demo=/session.json`);
  await p.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage, null, { timeout: 120000 });
  await p.waitForTimeout(800);
  return p;
}

// The Export tab folds its tabs list and privacy block to one line when the column is short; open them as a person
// would (a fold the person opened stays open; one left to itself may fold again when another opens).
export async function unfoldExport(p) {
  await p.waitForSelector('#insExport[data-open]');
  await p.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
}

// A fresh profile opens the Library's welcome tab a moment after the extension starts, and that tab takes the front.
// Waits until it has opened, then puts the given page in front: a Studio behind another tab exports in the background.
export async function frontAfterInstall(p) {
  const ctx = p.context(), url = new URL('/library.html?welcome=1', p.url()).href;
  const welcome = ctx.pages().find((x) => x.url() === url) || await ctx.waitForEvent('page', { predicate: (x) => x.url() === url, timeout: 15000 });
  await welcome.waitForLoadState('load');
  await p.bringToFront();
  await p.waitForFunction(async () => (await chrome.tabs.getCurrent()).active);
}

// Opens the Export tab and picks the options. o: { kind, format, speed, cut | skip, captions, camera, layout, blur, range: 'all' | {from, to} (fractions) }
export async function startExport(p, o) {
  if (o.range && o.range !== 'all') await p.evaluate((r) => { const s = window.__abx; const m = s.model; s.tl.setSelection({ from: m.playStart + (m.end - m.playStart) * r.from, to: m.playStart + (m.end - m.playStart) * r.to }); }, o.range);
  else await p.evaluate(() => window.__abx.tl.setSelection(null));
  await p.click('#export');
  await p.waitForSelector('#insExport[data-open]');
  await p.click(`[data-kind="${o.kind}"]`);
  if (o.kind === 'video') {
    await p.click(`[data-fmt="${o.format || '16x9'}"]`);
    await p.click(`[data-speed="${o.speed || 1}"]`);
    if (o.fps) await p.click(`[data-fps="${o.fps}"]`);
    if (o.layout && (o.format || '16x9') === '16x9') await p.click(`[data-layout="${o.layout}"]`);
  }
  // Video: one Length choice, Walkthrough, Full recording or the selection ("Skip idle" before it: on is the
  // walkthrough, off keeps every moment). SOP: the range.
  const cut = o.cut || (o.skip == null ? null : o.skip ? 'walkthrough' : 'full');
  if (o.kind === 'video') {
    if (o.range && o.range !== 'all') await p.click('[data-length="sel"]');
    else if (cut) await p.click(`[data-length="${cut}"]`);
  } else await p.click(`[data-range="${o.range && o.range !== 'all' ? 'sel' : 'all'}"]`);
  for (const k of ['captions', 'camera', 'trail', 'shots', 'separate', 'titleCard']) {
    if (o[k] == null) continue;
    const el = await p.$(`[data-opt="${k}"]`);
    if (el && (await el.isChecked()) !== o[k]) await el.evaluate((i) => { i.checked = !i.checked; i.dispatchEvent(new Event('change')); });
  }
  if (o.blur != null) await p.$eval('#xdBlur', (i, on) => { if (i.checked !== on) { i.checked = on; i.dispatchEvent(new Event('change')); } }, o.blur);
  await p.evaluate(() => { window.__abxLastExport = null; });
  // the file can be saved before finishExport is called (a quick partial save)
  p.__abxDownload = null;
  p.once('download', (d) => { p.__abxDownload = d; });
  const t = Date.now();
  // the export runs in a window of its own (extension/export.html)
  // Asked for again and again: a new window can be announced before it has its address.
  const before = new Set(p.context().pages());
  p.__abxPopup = (async () => {
    for (const until = Date.now() + (o.windowMs || 20000); Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
      const w = p.context().pages().find((x) => !before.has(x) && /export\.html/.test(x.url()));
      if (w) return w;
    }
    return null;
  })();
  await p.click('[data-go]');
  return t;
}

// The export window of the export started last (a Playwright Page), or null.
export async function exportWindow(p) { return p.__abxPopup ? p.__abxPopup : null; }

// Waits until the export settles (a status in __abxLastExport, or a download for older builds).
export async function finishExport(p, outDir, t0, { timeoutMs = 900000, mem = null } = {}) {
  let file = null;
  const end = Date.now() + timeoutMs;
  let info = null;
  const grab = async () => { if (!file && p.__abxDownload) { const d = p.__abxDownload; const f = path.join(outDir, d.suggestedFilename()); await d.saveAs(f); file = f; } };
  while (Date.now() < end) {
    await grab();
    info = await p.evaluate(() => window.__abxLastExport && window.__abxLastExport.status ? (({ md, ...x }) => x)(window.__abxLastExport) : null).catch(() => null);
    if (info && (info.status !== 'done' && info.status !== 'partial' || file)) break;
    if (!info && file) { await p.waitForTimeout(300); info = await p.evaluate(() => window.__abxLastExport && (({ md, ...x }) => x)(window.__abxLastExport)); break; }
    if (mem) await mem.sample();
    await p.waitForTimeout(500);
  }
  await grab();
  return { file, info, ms: Date.now() - t0, timedOut: Date.now() >= end };
}

// A person's export that Studio hands to the offscreen background renderer (the default one-click route):
// waits for Studio to report "background", for the job to settle, and copies out the file the browser downloaded.
// sw: the extension's service worker (a Playwright Worker). Returns { file, info } like finishExport.
export async function finishBackgroundExport(p, sw, outDir, { timeoutMs = 600000 } = {}) {
  await p.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
  const id = await p.evaluate(() => window.__abxLastExport.job);
  const end = Date.now() + timeoutMs;
  let job;
  while (Date.now() < end) {
    job = (await sw.evaluate(async () => (await chrome.storage.local.get('abxExportJobs')).abxExportJobs || [])).find((x) => x.id === id);
    if (job && !['queued', 'running', 'delivering'].includes(job.status)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (job?.status !== 'done') return { file: null, info: job || null };
  const item = (await sw.evaluate(() => chrome.downloads.search({ orderBy: ['-startTime'] })))[0];
  if (!item || item.state !== 'complete' || !item.exists) return { file: null, info: { ...job, download: item || null } };
  const file = path.join(outDir, 'background-' + Date.now() + '-' + path.basename(item.filename));
  await fs.promises.copyFile(item.filename, file);
  return { file, info: job };
}

export function ffprobe(file) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,nb_read_frames,duration:format=duration', '-of', 'json', file], { encoding: 'utf8' }));
  const s = j.streams[0] || {};
  const rate = (r) => { const [a, b] = String(r || '0/1').split('/').map(Number); return b ? a / b : 0; };
  return { codec: s.codec_name, width: s.width, height: s.height, r_frame_rate: s.r_frame_rate, avg_frame_rate: s.avg_frame_rate, fps: rate(s.avg_frame_rate), nb_frames: Number(s.nb_read_frames || s.nb_frames), duration: Number(s.duration || j.format.duration) };
}

// Mean luma (0..255) of every frame, and the indices of black ones (YAVG under the threshold).
// A clean export writes a still picture once and leaves it up. The frames of its grid on which each stored picture
// starts, and how many grid frames the video lasts. Throws when a picture does not lie on the grid.
export function gridFrames(file, fps) {
  const { packets } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'json', file], { encoding: 'utf8', maxBuffer: 256 << 20 }));
  const starts = packets.map((p) => Number(p.pts_time) * fps);
  for (const [i, at] of starts.entries()) if (Math.abs(at - Math.round(at)) > 0.02) throw new Error(`Picture ${i} of ${path.basename(file)} is off the frame grid: ${at}`);
  return { starts: starts.map(Math.round), frames: Math.round(starts.at(-1) + Number(packets.at(-1).duration_time) * fps) };
}

export function lumaScan(file, black = 24) {
  const out = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const y = [...out.matchAll(/YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
  const blacks = y.map((v, i) => (v < black ? i : -1)).filter((i) => i >= 0);
  return { frames: y.length, min: Math.min(...y), mean: y.reduce((a, b) => a + b, 0) / Math.max(1, y.length), blacks };
}

// Process memory of the browser started on this profile: PSS summed per process type, sampled on demand.
export function memSampler(profile) {
  const pids = () => {
    const all = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
    let browser = null;
    for (const d of all) { try { const c = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8'); if (c.includes(profile) && !c.includes('--type=')) { browser = Number(d); break; } } catch { /* gone */ } }
    if (!browser) return [];
    const out = [browser];
    for (let i = 0; i < out.length; i++) {
      try { for (const t of fs.readdirSync(`/proc/${out[i]}/task`)) { const ch = fs.readFileSync(`/proc/${out[i]}/task/${t}/children`, 'utf8').trim(); if (ch) out.push(...ch.split(/\s+/).map(Number)); } } catch { /* gone */ }
    }
    return out;
  };
  const kb = (txt, key) => { const m = txt.match(new RegExp('^' + key + ':\\s+(\\d+) kB', 'm')); return m ? Number(m[1]) : 0; };
  const samples = [];
  const take = () => {
    const by = {};
    for (const pid of pids()) {
      try {
        const c = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        const type = (c.match(/--type=([\w-]+)/) || [, 'browser'])[1] + (c.includes('--extension-process') ? '-ext' : '');
        const r = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        const pss = kb(r, 'Pss') / 1024;
        if (!by[type] || pss > by[type].max) by[type] = { ...(by[type] || {}), max: pss };
        by[type].sum = (by[type].sum || 0) + pss;
      } catch { /* gone */ }
    }
    const total = Object.values(by).reduce((a, b) => a + b.sum, 0);
    const s = { t: Date.now(), total, renderer: (by.renderer || {}).max || 0, gpu: (by['gpu-process'] || {}).sum || 0, by };
    samples.push(s);
    return s;
  };
  return {
    samples, take, async sample() { take(); },
    summary() {
      if (!samples.length) return null;
      const pk = (k) => Math.max(...samples.map((s) => s[k]));
      return { n: samples.length, peakTotalMB: Math.round(pk('total')), peakRendererMB: Math.round(pk('renderer')), peakGpuMB: Math.round(pk('gpu')), firstTotalMB: Math.round(samples[0].total), lastTotalMB: Math.round(samples[samples.length - 1].total), lastRendererMB: Math.round(samples[samples.length - 1].renderer) };
    },
  };
}
