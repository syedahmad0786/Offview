// Export pipeline in a real browser, on the demo session (no extension needed):
// - video 16:9 and 9:16: constant 30 fps, duration = range / speed within 2%, no black frame (ffprobe + per-frame luma);
// - 9:16: the frame card is no taller than the page drawn in it (no white band above or below);
// - a capture that never delivers a frame fails with a clear message within the watchdog instead of hanging;
// - Cancel during a stuck step returns within 1 s; Stop and save writes a partial SOP zip with the steps captured;
// - Stop and save on a video keeps the frames rendered; without WebCodecs the MediaRecorder fallback still saves;
// - a share prompt that never resolves gives up with "Bring the Offview tab to the front to allow capture";
// - after every export the export UI is gone and the viewer's own stage has replayers again.
// Usage: node tests/e2e/export.mjs [outDir] [--session file.json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { serve, launch, openViewer, startExport, finishExport, exportWindow, ffprobe, lumaScan, root } from './export-lib.mjs';

const argv = process.argv.slice(2);
const si = argv.indexOf('--session');
const session = si >= 0 ? path.resolve(argv[si + 1]) : path.join(root, 'samples/sample-session.json');
const out = path.resolve(argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--session') || path.join(os.tmpdir(), 'abx-export'));
fs.mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };

const { server, base } = await serve(session);
const { ctx } = await launch();
const errors = [];
const p = await openViewer(ctx, base, errors);
await p.click('#blur'); // Studio starts with blur off
const limits = (o) => p.evaluate(async (o) => { const m = await import(location.origin + '/extension/viewer-export.js'); Object.assign(m.LIMITS, o); return { ...m.LIMITS }; }, o);
const DEFAULT_LIMITS = await limits({});
const restored = async (tag) => {
  await p.waitForTimeout(1500);
  const s = await p.evaluate(() => ({ ui: !!document.querySelector('.xp, .xbar'), exporting: window.__abx.exporting, host: !!window.__abx.exportHost, replayers: [...window.__abx.stage.tiles.values()].filter((t) => t.r).length }));
  const w = await exportWindow(p);
  s.windowClosed = !w || w.isClosed();
  check(`${tag}: export UI and window gone, the viewer's stage has replayers`, !s.ui && !s.exporting && !s.host && s.replayers > 0 && s.windowClosed, JSON.stringify(s));
};
const rangeMs = (r) => p.evaluate((r) => { const m = window.__abx.model; return (m.end - m.playStart) * (r ? r.to - r.from : 1); }, r);

async function video(o, tag) {
  let band = null;
  const t0 = await startExport(p, { kind: 'video', fps: 30, skip: false, ...o });
  if (o.format === '9x16') {
    // sample the card against the page drawn in it a few times while the export runs
    band = { samples: 0, worst: 0 };
    const w = await exportWindow(p);
    for (let k = 0; k < 6 && w && !w.isClosed(); k++) {
      await p.waitForTimeout(1500);
      const r = await w.evaluate(() => {
        const f = document.querySelector('.xp .tile.is-main .tile-frame'), ifr = f && f.querySelector('iframe');
        if (!f || !ifr) return null;
        const a = f.getBoundingClientRect(), b = ifr.getBoundingClientRect();
        return { top: Math.max(0, b.top - a.top), bottom: Math.max(0, a.bottom - b.bottom), k: a.height / f.offsetHeight };
      });
      if (r && typeof r === 'object') { band.samples++; band.worst = Math.max(band.worst, (r.top + r.bottom) / r.k); }
    }
  }
  const res = await finishExport(p, out, t0, { timeoutMs: 600000 });
  const x = res.info || {};
  check(`${tag}: saved`, x.status === 'done' && !!res.file, `${x.status} ${x.reason || ''} ${x.message || ''} ${res.file && path.basename(res.file)} ${x.bytes} B in ${res.ms} ms · ${JSON.stringify(x.diag)}`);
  if (!res.file) return null;
  // frames come from the track as VideoFrames, never drawn from a <video>: that path fills the renderer's shared
  // image decode cache with captured frames (506 MB, kept until memory pressure, on the heavy fixture)
  check(`${tag}: captured frames bypass the image decode cache`, !!x.diag && x.diag.source === 'frames', 'source ' + (x.diag && x.diag.source));
  const pr = ffprobe(res.file);
  const want = (await rangeMs(o.range && o.range !== 'all' ? o.range : null)) / (o.speed || 1) / 1000;
  check(`${tag}: constant 30 fps`, pr.r_frame_rate === '30/1' && Math.abs(pr.fps - 30) < 0.01 && Math.abs(pr.nb_frames / 30 - pr.duration) < 0.05, `r_frame_rate ${pr.r_frame_rate} avg ${pr.avg_frame_rate} nb_frames ${pr.nb_frames} duration ${pr.duration}s`);
  check(`${tag}: duration = range / speed within 2%`, Math.abs(pr.duration - want) / want < 0.02, `${pr.duration.toFixed(2)} s vs ${want.toFixed(2)} s (${(((pr.duration - want) / want) * 100).toFixed(2)}%)`);
  const l = lumaScan(res.file);
  check(`${tag}: no black frame (luma of every frame)`, l.frames === pr.nb_frames && l.blacks.length === 0, `${l.frames} frames, min YAVG ${l.min.toFixed(1)}, mean ${l.mean.toFixed(1)}, black ${l.blacks.length}`);
  check(`${tag}: H.264 ${o.format === '9x16' ? '1080x1920' : '1920x1080'}`, pr.codec === 'h264' && pr.width === (o.format === '9x16' ? 1080 : 1920) && pr.height === (o.format === '9x16' ? 1920 : 1080), `${pr.codec} ${pr.width}x${pr.height}`);
  if (band) check(`${tag}: no white band above or below the page (card height = page height)`, band.samples > 0 && band.worst <= 2, `${band.samples} samples, worst gap ${band.worst.toFixed(1)} px`);
  await restored(tag);
  return { res, pr, l };
}

// The export runs in a small window of its own; the viewer's window is never resized, moved or put in
// full screen, and stays usable (a step click seeks it) while the export runs.
{
  const win = () => p.evaluate(() => ({ x: screenX, y: screenY, w: outerWidth, h: outerHeight, iw: innerWidth, ih: innerHeight, fs: !!document.fullscreenElement }));
  const w0 = await win();
  const t0 = await startExport(p, { kind: 'video', format: '16x9', speed: 4, skip: false, range: { from: 0, to: 0.4 } });
  const ew = await exportWindow(p);
  await ew.waitForFunction(() => /frame \d+/.test((document.querySelector('.xp-status') || {}).textContent || ''), null, { timeout: 60000 });
  const w1 = await win();
  const pop = await ew.evaluate(() => ({ url: location.pathname, opener: !!window.opener, iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, fs: !!document.fullscreenElement }));
  const bar = await p.evaluate(() => { const b = document.querySelector('.xbar'); return b ? b.querySelector('.xbar-status').textContent : null; });
  const T0 = await p.evaluate(() => window.__abx.T);
  await p.locator('#log li[data-i]').nth(5).click();
  const T1 = await p.evaluate(() => window.__abx.T);
  const res = await finishExport(p, out, t0, { timeoutMs: 300000 });
  const w2 = await win();
  const same = (a, b) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.iw === b.iw && a.ih === b.ih;
  check('export window: runs in its own window (export.html, opened by the viewer), never full screen', /export\.html$/.test(pop.url) && pop.opener && !pop.fs && !w1.fs && !w2.fs, JSON.stringify(pop));
  check('export window: the viewer window keeps its position, size and state', same(w0, w1) && same(w0, w2), `before ${JSON.stringify(w0)} during ${JSON.stringify(w1)} after ${JSON.stringify(w2)}`);
  check('export window: the viewer shows progress and stays usable (a step click seeks)', !!bar && T1 !== T0, `progress "${bar}", T ${Math.round(T0)} -> ${Math.round(T1)}`);
  check('export window: the export completes and the file is saved by the viewer', res.info && res.info.status === 'done' && !!res.file, `${res.info && res.info.status} ${res.file && path.basename(res.file)} in ${res.ms} ms`);
  await restored('export window');
}

// Closing the export window cancels the export: nothing saved, logged as export.cancelled (reason window).
{
  const t0 = await startExport(p, { kind: 'video', format: '16x9', speed: 1, skip: false });
  const ew = await exportWindow(p);
  await ew.waitForFunction(() => { const m = ((document.querySelector('.xp-status') || {}).textContent || '').match(/frame (\d+)/); return !!m && Number(m[1]) >= 30; }, null, { timeout: 120000 });
  const c0 = Date.now();
  await ew.close();
  await p.waitForFunction(() => window.__abxLastExport && window.__abxLastExport.status, null, { timeout: 10000 }).catch(() => {});
  const x = await p.evaluate(() => window.__abxLastExport);
  const dl = p.__abxDownload;
  check('closing the export window cancels cleanly within 1 s, nothing saved', x && x.status === 'cancelled' && x.reason === 'window' && !dl && Date.now() - c0 < 1500, `${x && x.status} (${x && x.reason}) after ${Date.now() - c0} ms, download ${dl ? 'yes' : 'none'}`);
  await restored('export window closed');
  void t0;
}

await video({ format: '16x9', speed: 4 }, 'video 16:9 4x');
await video({ format: '9x16', speed: 2, range: { from: 0, to: 0.5 } }, 'video 9:16 2x (half range)');

// A capture that never hands over a frame: the export ends on its own with a clear reason.
{
  await limits({ watchdogMs: 4000, frameMs: 400 });
  // a capture that delivers no frame: frame callbacks never fire and the frame stream never yields
  await p.evaluate(() => {
    window.__abxTestPatch = (w) => {
      w.HTMLVideoElement.prototype.requestVideoFrameCallback = function () { return 0; };
      w.MediaStreamTrackProcessor = class {
        constructor() {
          this.readable = new w.ReadableStream({ pull() { w.__abxTestFrameRead = true; } }, { highWaterMark: 0 });
        }
      };
    };
  });
  for (const kind of ['video', 'sop']) {
    const t0 = await startExport(p, { kind, format: '16x9', speed: 4 });
    const res = await finishExport(p, out, t0, { timeoutMs: 60000 });
    const x = res.info || {};
    const frozen = await exportWindow(p);
    const retry = frozen && !frozen.isClosed() && await frozen.locator('#xwRetry').isVisible();
    check(`frozen capture (${kind}): ends by itself with a clear message and Retry`,
      x.status === 'failed' && x.reason === 'source-marker' && !res.file && retry && /capture/.test(x.message || '') && res.ms < 20000,
      `${x.status} ${x.reason} "${x.message}" after ${res.ms} ms (watchdog 4 s)`);
    if (frozen && !frozen.isClosed()) await frozen.close();
    await restored(`frozen capture (${kind})`);
  }
  // Cancel while a step waits on a frame that never comes.
  await limits({ watchdogMs: 120000, frameMs: 60000 });
  const t0 = await startExport(p, { kind: 'sop' });
  const cw = await exportWindow(p);
  await cw.waitForFunction(() => window.__abxTestFrameRead && document.querySelector('.xp [data-cancel]'), null, { timeout: 20000 });
  const cancel = cw.locator('.xp [data-cancel]');
  await cancel.evaluate(button => button.addEventListener('click', event => {
    window.opener.__abxTestCancelAt = event.isTrusted ? Date.now() : null;
  }, { capture: true, once: true }));
  const downloads = [];
  const recordDownload = download => downloads.push(download);
  p.on('download', recordDownload);
  cw.on('download', recordDownload);
  const c0 = Date.now();
  try {
    await cancel.click({ timeout: 1000 });
  } catch (error) {
    if (!/Target page, context or browser has been closed/.test(error.message) ||
        !await p.evaluate(() => window.__abxTestCancelAt != null)) throw error;
  }
  const { result, clickAt, settledAt } = await p.waitForFunction(() => window.__abxLastExport?.status && ({
    result: window.__abxLastExport, clickAt: window.__abxTestCancelAt, settledAt: Date.now(),
  }), null, { timeout: 1000, polling: 25 }).then(handle => handle.jsonValue());
  const cms = settledAt - clickAt;
  check('cancel during a stuck step returns within 1 s', clickAt >= c0 && result.status === 'cancelled' && result.reason === 'user' && cms < 1000,
    `${result.status} (${result.reason}) after ${cms} ms (export started ${clickAt - t0} ms earlier)`);
  await restored('cancel during a stuck step');
  check('cancel during a stuck step requests no download', downloads.length === 0 && !p.__abxDownload && !result.delivery && !result.bytes,
    `${downloads.length} download(s)`);
  p.off('download', recordDownload);
  cw.off('download', recordDownload);
  await p.evaluate(() => { window.__abxTestPatch = null; });
  await limits(DEFAULT_LIMITS);
}

// Stop and save on a SOP: a zip with the steps captured so far.
{
  const t0 = await startExport(p, { kind: 'sop' });
  const sw = await exportWindow(p);
  await sw.waitForFunction(() => /Step [3-9]\d* of/.test((document.querySelector('.xp-status') || {}).textContent || ''), null, { timeout: 120000 });
  await sw.click('.xp [data-finish]');
  const res = await finishExport(p, out, t0, { timeoutMs: 60000 });
  const x = res.info || {};
  let names = [], md = '';
  if (res.file) {
    names = execFileSync('unzip', ['-Z1', res.file], { encoding: 'utf8' }).split('\n').filter(Boolean);
    md = execFileSync('unzip', ['-p', res.file, 'sop.md'], { encoding: 'utf8' });
    execFileSync('unzip', ['-tq', res.file]);
  }
  const imgs = names.filter((n) => /^images\/step-\d+\.png$/.test(n)).length;
  const numbered = md.split('\n').filter((l) => /^\d+\. /.test(l)).length;
  const linked = (md.match(/\]\(images\/step-\d+\.png\)/g) || []).length;
  check('Stop and save (SOP): partial zip with the captured steps', x.status === 'done' && x.partial && imgs >= 3 && imgs === x.images && imgs < x.steps && numbered === imgs && linked === imgs,
    `${res.file && path.basename(res.file)}: ${imgs} images of ${x.steps} steps, ${numbered} numbered steps, ${linked} image links`);
  await restored('Stop and save (SOP)');
}

// Stop and save on a video: an MP4 of the frames rendered so far, still 30 fps.
{
  const t0 = await startExport(p, { kind: 'video', format: '16x9', speed: 1, skip: false });
  const vw = await exportWindow(p);
  await vw.waitForFunction(() => { const m = ((document.querySelector('.xp-status') || {}).textContent || '').match(/frame (\d+)/); return !!m && Number(m[1]) >= 60; }, null, { timeout: 120000 });
  await vw.click('.xp [data-finish]');
  const res = await finishExport(p, out, t0, { timeoutMs: 60000 });
  const x = res.info || {};
  const pr = res.file ? ffprobe(res.file) : {};
  check('Stop and save (video): partial MP4 of the frames rendered', x.status === 'done' && x.partial && pr.nb_frames === x.frames && pr.r_frame_rate === '30/1' && Math.abs(pr.duration - x.frames / 30) < 0.05,
    `${res.file && path.basename(res.file)}: ${x.frames} frames, ffprobe ${pr.nb_frames} frames ${pr.duration}s ${pr.r_frame_rate}`);
  await restored('Stop and save (video)');
}

// Without WebCodecs the MediaRecorder fallback still saves a paced video.
{
  await p.evaluate(() => { window.__abxTestPatch = (w) => { w.VideoEncoder = undefined; }; });
  const o = { kind: 'video', format: '16x9', speed: 4, skip: false, range: { from: 0, to: 0.3 } };
  const t0 = await startExport(p, o);
  const res = await finishExport(p, out, t0, { timeoutMs: 300000 });
  const x = res.info || {};
  const want = (await rangeMs(o.range)) / 4 / 1000;
  const pr = res.file ? ffprobe(res.file) : {};
  check('MediaRecorder fallback (no WebCodecs): saves a video of about range / speed', x.status === 'done' && x.diag && x.diag.encoder === 'mediarecorder' && Math.abs(pr.duration - want) / want < 0.1,
    `${res.file && path.basename(res.file)} ${x.mime} ${pr.codec} ${pr.duration}s vs ${want.toFixed(2)}s, ${pr.nb_frames} frames`);
  await p.evaluate(() => { window.__abxTestPatch = null; });
  await restored('MediaRecorder fallback');
}

// A share prompt that never answers: the export gives up with a clear message.
{
  await limits({ promptMs: 500, permissionMs: 2500, watchdogMs: 1200 });
  await p.evaluate(() => {
    window.__abxTestPatch = (w) => {
      w.navigator.mediaDevices.getDisplayMedia = () => {
        w.__abxTestPromptPending = true;
        return new Promise(() => {});
      };
    };
  });
  const t0 = await startExport(p, { kind: 'video', format: '16x9', speed: 4 });
  const w = await exportWindow(p);
  let popupDownload = false;
  w?.on('download', () => { popupDownload = true; });
  const res = await finishExport(p, out, t0, { timeoutMs: 30000 });
  const x = res.info || {};
  const { retry, pending } = w && !w.isClosed() ? await w.evaluate(() => ({
    retry: document.querySelector('#xwRetry')?.hidden === false, pending: window.__abxTestPromptPending,
  })) : {};
  const hostEnded = await p.evaluate(() => !window.__abx.exportHost && !window.__abx.exporting);
  // The prompt belongs to the export window, so the message names that window (was "the Offview tab")
  check('share prompt that never resolves: gives up with a clear message and Retry, nothing saved',
    x.status === 'failed' && x.reason === 'permission' && pending && retry && hostEnded && !x.diag?.track &&
    !res.file && !p.__abxDownload && !popupDownload && !x.delivery &&
    /Bring the Offview export window to the front/.test(x.message || '') && res.ms < 10000,
    `${x.status} "${x.message}" after ${res.ms} ms`);
  if (w && !w.isClosed()) await w.close();
  await p.evaluate(() => { window.__abxTestPatch = null; });
  await limits(DEFAULT_LIMITS);
  await restored('share prompt timeout');
}

// Rendering must never request a download when a capture or privacy gate does not acknowledge it.
await limits({ setupMs: 2500, readyMs: 1500 });
for (const [fault, kind, message] of [
  ['restriction-unavailable', 'video', /cannot restrict capture/],
  ['restriction-rejected', 'sop', /could not be restricted/],
  ['restriction-timeout', 'sop', /Restricting capture.*timed out/],
  ['source-surface', 'sop', /not a window or screen/],
  ['source-marker', 'video', /Could not verify the captured image/],
  ['privacy-module', 'sop', /Privacy protection could not start/],
  ['privacy-scanner', 'video', /could not attach to a visible page/],
  ['privacy-scanner', 'sop', /could not attach to a visible page/],
]) {
  await p.evaluate((fault) => {
    window.__abxTestPatch = (w) => {
      w.__abxExportTest = true;
      w.__abxExportFault = fault;
      if (fault === 'restriction-unavailable') w.RestrictionTarget = undefined;
      const request = w.navigator.mediaDevices.getDisplayMedia.bind(w.navigator.mediaDevices);
      w.navigator.mediaDevices.getDisplayMedia = async (...args) => {
        const stream = await request(...args);
        w.__abxFaultTrack = stream.getVideoTracks()[0];
        if (fault === 'restriction-rejected') w.__abxFaultTrack.restrictTo = () => Promise.reject(new Error('injected'));
        if (fault === 'restriction-timeout') w.__abxFaultTrack.restrictTo = () => new Promise(() => {});
        if (fault === 'source-surface') w.__abxFaultTrack.getSettings = () => ({ displaySurface: 'window' });
        return stream;
      };
    };
  }, fault);
  const t0 = await startExport(p, { kind, speed: 4, skip: false, range: { from: 0, to: 0.35 } });
  const w = await exportWindow(p);
  let popupDownload = false;
  w?.on('download', () => { popupDownload = true; });
  const { info, file } = await finishExport(p, out, t0, { timeoutMs: 45000 });
  const observed = w && !w.isClosed() ? await w.evaluate(() => ({
    status: document.getElementById('xwStatus')?.textContent,
    retry: document.getElementById('xwRetry')?.hidden === false,
    track: window.__abxFaultTrack?.readyState,
  })) : null;
  check(`${kind}: ${fault} stops capture, saves nothing and offers Retry`,
    info?.status === 'failed' && info.reason === fault && !file && !popupDownload && !p.__abxDownload &&
      observed?.retry && observed.track === 'ended' && message.test(observed.status),
    JSON.stringify({ reason: info?.reason, file, popupDownload, observed }));
  if (fault === 'source-marker' && observed?.retry) await w.screenshot({ path: path.join(out, 'source-not-verified.png') });
  if (fault === 'privacy-module' && observed?.retry) {
    await w.evaluate(() => { window.__abxExportFault = null; });
    const resumed = w.waitForEvent('download', { timeout: 30000 }).catch(() => null);
    await w.click('#xwRetry');
    const d = await resumed;
    const resumedFile = d && path.join(out, 'retry-sop.zip');
    if (d) await d.saveAs(resumedFile);
    const entries = resumedFile ? execFileSync('unzip', ['-Z1', resumedFile], { encoding: 'utf8' }) : '';
    check('Retry: after privacy setup recovers the original job downloads from the popup',
      /sop\.md/.test(entries) && /images\/step-\d+\.png/.test(entries), resumedFile || 'no archive');
  }
  if (w && !w.isClosed()) await w.close();
}
await p.evaluate(() => { window.__abxTestPatch = null; });
await limits(DEFAULT_LIMITS);

{
  await p.evaluate(() => {
    window.__abxTestPatch = (w) => {
      const copy = w.VideoFrame.prototype.copyTo;
      let changed = false;
      w.VideoFrame.prototype.copyTo = async function (...args) {
        const data = await copy.apply(this, args);
        const doc = !changed && w.document.querySelector('.xp .tile.is-main iframe')?.contentDocument;
        if (doc?.body) {
          changed = true;
          doc.body.appendChild(doc.createComment('test: replay DOM changed during frame delivery'));
          await new Promise((r) => w.setTimeout(r, 100));
        }
        return data;
      };
    };
  });
  const t0 = await startExport(p, { kind: 'sop', range: { from: 0, to: 0.15 } });
  const { info, file } = await finishExport(p, out, t0, { timeoutMs: 45000 });
  check('SOP: a scanner revision in flight discards the candidate and recaptures',
    info?.status === 'done' && info.diag?.privacyRetries > 0 && info.images > 0 && !!file,
    `${info?.status} · ${info?.diag?.privacyRetries || 0} recaptures · ${info?.images || 0} screenshots`);
  await p.evaluate(() => { window.__abxTestPatch = null; });
}

{
  await startExport(p, { kind: 'sop' });
  const w = await exportWindow(p);
  const download = w.waitForEvent('download', { timeout: 45000 }).catch(() => null);
  await w.waitForSelector('.xp');
  await p.goto(`${base}/extension/library.html`);
  const d = await download;
  const file = d && path.join(out, 'viewer-navigated.zip');
  if (d) await d.saveAs(file);
  const status = await w.locator('#xwStatus').textContent({ timeout: 5000 }).catch(() => '');
  const entries = file ? execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' }) : '';
  check('SOP: navigating the viewer to Library transfers download delivery to the export window',
    /sop\.md/.test(entries) && /images\/step-\d+\.png/.test(entries) && /download was requested/.test(status),
    `${file || 'no archive'}; ${status || 'no delivery status'}`);
  if (file && status) await w.screenshot({ path: path.join(out, 'sop-delivered.png') });
  await w.close();
}

check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
fs.writeFileSync(path.join(out, 'export-results.json'), JSON.stringify({ results, errors }, null, 1));
await ctx.close();
server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
