import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'render-'));
const ext = process.env.OFFVIEW_EXTENSION || '/opt/offview/extension';
const bundleFile = path.join(work, 'bundle');
const SETTINGS = ['blur', 'privateSites', 'privateSuggested', 'chatInVideo', 'hideCode', 'studioAmounts'];
const job = { state: 'idle', progress: 0 };
let browser, video, sampler;
// The published ceilings (docs/CLOUD.md): the Worker refuses larger uploads, and decoding never grows past a JSON
// string V8 can parse.
export const BUNDLE_MAX = 256 * 1024 ** 2;
export const JSON_MAX = 500 * 1024 ** 2;

function cgroup(name) {
  try { return fs.readFileSync('/sys/fs/cgroup/' + name, 'utf8'); } catch { return null; }
}
function cpuMicros() {
  const stat = cgroup('cpu.stat');
  if (stat) return Number(/usage_usec (\d+)/.exec(stat)[1]);
  const [, ...n] = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).map(Number);
  return (n[0] + n[1] + n[2] + n[5] + n[6]) * 1e6 / 100;
}
function memoryBytes() {
  const current = cgroup('memory.current');
  if (current) return Number(current);
  const info = fs.readFileSync('/proc/meminfo', 'utf8');
  const kb = key => Number(new RegExp(key + ':\\s+(\\d+)').exec(info)[1]);
  return (kb('MemTotal') - kb('MemAvailable')) * 1024;
}
function startMetrics() {
  const m = { startedAt: Date.now(), cpu0: cpuMicros(), peakMemory: memoryBytes(), vcpus: os.availableParallelism(), totalMemory: os.totalmem() };
  sampler = setInterval(() => { m.peakMemory = Math.max(m.peakMemory, memoryBytes()); }, 1000);
  return () => {
    clearInterval(sampler);
    const wallMs = Date.now() - m.startedAt, cpuMs = Math.round((cpuMicros() - m.cpu0) / 1000);
    const peak = Number(cgroup('memory.peak')) || m.peakMemory;
    return { wallMs, cpuMs, cpuAvg: +(cpuMs / wallMs).toFixed(2), peakMemory: Math.max(peak, m.peakMemory), vcpus: m.vcpus, totalMemory: m.totalMemory };
  };
}

export function decodeBundle(raw, { bundleMax = BUNDLE_MAX, jsonMax = JSON_MAX } = {}) {
  if (raw.length > bundleMax) throw new Error('Bundle is larger than the cloud render limit.');
  if (raw[0] === 0x1f && raw[1] === 0x8b) {
    try { raw = gunzipSync(raw, { maxOutputLength: jsonMax }); } catch (e) {
      throw new Error(e?.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError ? 'Recording is larger than the cloud render limit.' : 'Bundle is not valid gzip.');
    }
  } else if (raw.length > jsonMax) throw new Error('Recording is larger than the cloud render limit.');
  return JSON.parse(raw);
}

export function limited(max) {
  let total = 0;
  return new Transform({ transform(chunk, _, done) {
    total += chunk.length;
    done(total > max ? new Error('Bundle is larger than the cloud render limit.') : null, chunk);
  } });
}

function readBundle() {
  const bundle = decodeBundle(fs.readFileSync(bundleFile));
  fs.rmSync(bundleFile, { force: true });
  if (bundle?.format !== 'offview-render-bundle' || bundle.version !== 1 || bundle.dump?.format !== 'afr-session') throw new Error('Not an Offview render bundle.');
  return bundle;
}

const STYLE = ['captions', 'camera', 'trail', 'notes'];
// Bounded waits: Studio's load and hand-off are minutes at most; the background job may run for hours but must move.
const LIMITS = { loadMs: 600000, startMs: 120000, stallMs: 15 * 60000, renderMs: Number(process.env.OFFVIEW_RENDER_MS) || 6 * 3600000, pollMs: 1000 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// What the bundle asks of the video beyond mode and fps: shape, speed and style, each from a closed set.
function choices(bundle) {
  const r = bundle.render && typeof bundle.render === 'object' ? bundle.render : {};
  const format = r.format ?? '16x9', speed = r.speed ?? 1;
  if (!['16x9', '9x16'].includes(format) || ![1, 2, 4].includes(speed)) throw new Error('Unsupported render options.');
  const style = Object.fromEntries(STYLE.map(k => [k, r.style?.[k] ?? true]));
  if (Object.values(style).some(v => typeof v !== 'boolean')) throw new Error('Unsupported render options.');
  return { format, speed, style, imported: !!bundle.dump.session?.imported || r.imported === true, privatePages: r.privatePages || [] };
}

// The export Studio handed to the background queue (extension/core/export-queue.js), followed to its terminal state
// in chrome.storage.local: done only with a delivered, complete, non-partial file of the recorded size and timing.
async function followJob(page, jobId) {
  const until = Date.now() + LIMITS.renderMs;
  let moved = Date.now(), last = '';
  for (;;) {
    const j = await page.evaluate(async id => ((await chrome.storage.local.get('abxExportJobs')).abxExportJobs || []).find(x => x.id === id) || null, jobId);
    if (!j) throw new Error('Render job lost');
    if (!['queued', 'running', 'delivering'].includes(j.status)) return j;
    const mark = `${j.status}:${j.frac}:${j.frames}`;
    if (mark !== last) { last = mark; moved = Date.now(); }
    if (Date.now() - moved > LIMITS.stallMs) throw new Error('Render stalled');
    if (Date.now() > until) throw new Error('Render timed out');
    job.progress = Math.max(job.progress, Math.min(98, 5 + Math.round((Number(j.frac) || 0) * 93)));
    await sleep(LIMITS.pollMs);
  }
}

export function verifiedVideo(j, fps, downloads) {
  if (j.status !== 'done') throw new Error('Render ' + (j.status || 'failed') + (j.message ? ': ' + String(j.message).slice(0, 120) : ''));
  if (j.partial) throw new Error('Render partial');
  if (j.delivery !== 'download-verified' || typeof j.where !== 'string' || path.dirname(path.resolve(j.where)) !== downloads) throw new Error('Rendered file not delivered');
  if (!Number.isSafeInteger(j.bytes) || j.bytes <= 0 || !Number.isSafeInteger(j.frames) || j.frames <= 0 || !Number.isFinite(j.durationMs) || j.durationMs <= 0) {
    throw new Error('Render result incomplete');
  }
  const bytes = fs.statSync(j.where).size;
  if (bytes !== j.bytes) throw new Error('Rendered file size mismatch.');
  return { file: j.where, bytes, timing: { format: 'offview-video', version: 1, fps, frames: j.frames, durationMs: j.durationMs } };
}

async function render({ mode, fps }) {
  // Imported only when a render starts, so unit tests can load this module with no packages installed.
  const { chromium } = await import('playwright-core');
  const finish = startMetrics();
  const bundle = readBundle();
  const pick = choices(bundle);
  const settings = Object.fromEntries(SETTINGS.filter(k => bundle.settings?.[k] !== undefined).map(k => [k, bundle.settings[k]]));
  const downloads = path.join(work, 'downloads');
  fs.mkdirSync(downloads, { recursive: true });
  browser = await chromium.launchPersistentContext(path.join(work, 'profile'), {
    channel: 'chromium', headless: true, viewport: null, acceptDownloads: true, downloadsPath: downloads,
    executablePath: process.env.OFFVIEW_CHROME || undefined,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1366,800', '--no-sandbox', '--disable-dev-shm-usage'],
  });
  const sw = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const page = await browser.newPage();
  await page.goto(origin + 'settings.html');
  const prefs = { privateView: bundle.view?.privateView === true, camera: pick.style.camera, trail: pick.style.trail,
    export: { kind: 'video', format: pick.format, speed: pick.speed, fps, ...pick.style } };
  const id = await page.evaluate(async ({ dump, settings, prefs, typed, pageBlur, imported, privatePages }) => {
    if (privatePages.length) {
      const { recordedUrls } = await import('./core/cloud-render.js');
      const urls = recordedUrls(dump);
      settings.privateSites = privatePages.map(i => {
        const u = new URL(urls[i]);
        return u.hostname + u.pathname;
      });
    }
    const key = 'abxSettings';
    const current = (await chrome.storage.local.get(key))[key] || {};
    await chrome.storage.local.set({ [key]: { ...current, ...settings }, abxViewer: prefs });
    const store = await import('./db.js'), db = await store.openDB();
    try {
      const sid = await store.importDump(db, dump);
      await store.editSessionRecord(db, sid, 'sessions', sid, s => {
        // A recording made on the person's computer renders as their own; an imported one keeps its provenance.
        const { imported: _i, importedAt, ...own } = s;
        const base = imported ? s : own;
        if (pageBlur) base.pageBlur = pageBlur;
        return typed ? { ...base, typed: { h: typed.h, ...(typed.overflow && { overflow: true }) } } : base;
      });
      if (typed?.key) {
        const tx = db.transaction('abxEchoKeys', 'readwrite');
        tx.objectStore('abxEchoKeys').put(typed.key, sid);
        await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
      }
      return sid;
    } finally { db.close(); }
  }, { dump: bundle.dump, settings, prefs, typed: bundle.typed || null, pageBlur: bundle.pageBlur && typeof bundle.pageBlur === 'object' ? bundle.pageBlur : null, imported: pick.imported, privatePages: pick.privatePages });
  bundle.dump = null;
  job.progress = 2;
  await page.goto(origin + 'viewer.html?session=' + encodeURIComponent(id));
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: LIMITS.loadMs });
  await page.evaluate(() => { window.__abxLastExport = null; window.__abx.tl.setSelection(null); });
  await page.click('#export');
  await page.waitForSelector('#insExport[data-open]');
  await page.click('[data-kind="video"]');
  await page.click(`[data-fmt="${pick.format}"]`);
  await page.click(`[data-speed="${pick.speed}"]`);
  await page.click(`[data-fps="${fps}"]`);
  await page.click(`[data-length="${mode}"]`);
  if (bundle.render?.selected) {
    await page.evaluate(() => {
      for (let remaining = document.querySelectorAll('[data-scene-tab]').length; remaining > 0; remaining--) {
        const input = document.querySelector('[data-scene-tab]:not(:checked):enabled');
        if (!input) break;
        input.click();
      }
      if (document.querySelector('[data-scene-tab]:not(:checked)')) throw new Error('Cannot include every selected lane.');
    });
  }
  await page.click('[data-go]');
  job.progress = 5;
  // Studio hands a person's video to the background queue at once and reports only the job; anything else (an
  // in-Studio render, a refusal) is not this renderer's path.
  const handed = await page.waitForFunction(() => window.__abxLastExport?.status && (({ md, diag, ...x }) => x)(window.__abxLastExport), null,
    { timeout: LIMITS.startMs, polling: 250 }).then(h => h.jsonValue());
  if (!['background', 'done'].includes(handed.status) || typeof handed.job !== 'string') throw new Error('Render ' + (handed.reason || handed.message || handed.status));
  video = verifiedVideo(await followJob(page, handed.job), fps, downloads);
  await browser.close();
  browser = null;
  fs.rmSync(path.join(work, 'profile'), { recursive: true, force: true });
  Object.assign(job, { state: 'done', progress: 100, bytes: video.bytes, timing: video.timing, metrics: finish() });
}

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

if (import.meta.main) http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/status') return reply(res, 200, job);
    if (req.method === 'PUT' && req.url === '/bundle' && job.state === 'idle') {
      if (Number(req.headers['content-length']) > BUNDLE_MAX) return reply(res, 413, { error: 'size' });
      try { await pipeline(req, limited(BUNDLE_MAX), fs.createWriteStream(bundleFile, { mode: 0o600 })); } catch {
        fs.rmSync(bundleFile, { force: true });
        return reply(res, 413, { error: 'size' });
      }
      job.state = 'loaded';
      return reply(res, 200, { bytes: fs.statSync(bundleFile).size });
    }
    if (req.method === 'POST' && req.url === '/start' && job.state === 'loaded') {
      let text = '';
      for await (const c of req) text += c;
      const { mode, fps } = JSON.parse(text);
      if (!['walkthrough', 'full'].includes(mode) || ![15, 30].includes(fps)) return reply(res, 400, { error: 'options' });
      job.state = 'running';
      render({ mode, fps }).catch(async e => {
        clearInterval(sampler);
        Object.assign(job, { state: 'failed', error: String(e?.message || e).split('\n')[0].slice(0, 200) });
        fs.rmSync(bundleFile, { force: true });
        await browser?.close().catch(() => {});
        fs.rmSync(work, { recursive: true, force: true });
      });
      return reply(res, 202, job);
    }
    if (req.method === 'GET' && req.url === '/video' && job.state === 'done') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(video.bytes) });
      return fs.createReadStream(video.file).pipe(res);
    }
    reply(res, 409, { error: 'state' });
  } catch { reply(res, 500, { error: 'internal' }); }
}).listen(8080, '0.0.0.0');
