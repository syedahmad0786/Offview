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

// dpr 2 makes a 1920x1080 window a 3840x2160 surface, like the 4K laptop in acceptance round 1.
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

// Opens the Export tab and picks the options. o: { kind, format, speed, cut | skip, captions, camera, layout, range: 'all' | {from, to} (fractions) }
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
  await p.evaluate(() => { window.__abxLastExport = null; });
  // the file can be saved before finishExport is called (a quick partial save)
  p.__abxDownload = null;
  p.once('download', (d) => { p.__abxDownload = d; });
  const t = Date.now();
  // the export runs in a window of its own (extension/export.html)
  p.__abxPopup = p.context().waitForEvent('page', { predicate: (w) => /export\.html/.test(w.url()), timeout: 20000 }).catch(() => null);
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

export function ffprobe(file) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,nb_read_frames,duration:format=duration', '-of', 'json', file], { encoding: 'utf8' }));
  const s = j.streams[0] || {};
  const rate = (r) => { const [a, b] = String(r || '0/1').split('/').map(Number); return b ? a / b : 0; };
  return { codec: s.codec_name, width: s.width, height: s.height, r_frame_rate: s.r_frame_rate, avg_frame_rate: s.avg_frame_rate, fps: rate(s.avg_frame_rate), nb_frames: Number(s.nb_read_frames || s.nb_frames), duration: Number(s.duration || j.format.duration) };
}

// Mean luma (0..255) of every frame, and the indices of black ones (YAVG under the threshold).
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
