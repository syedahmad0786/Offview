import { scenePlanOf, spanTime } from './walkthrough-plan.js';
import { capturedPictures, exportPrivacyIssue, pageOnlyVideo } from './export-privacy.js';
import { projectVideoChunks } from '../handoff/model.js';
import { fmtTime } from './format.js';
import { createProtectedSceneWindow, ProtectedSceneError } from './protected-agent-scene.js';
import { createProtectedLayout, paintProtectedLayout, prepareProtectedLayout, ProtectedChecksumError } from './protected-agent-layout.js';
import { EncoderError, canvasFrame, detachVideoOutput, openAvcSpool, openVideoSpool } from './video-spool.js';
import { checkVideoSpoolOwner, videoSpoolOwner, withVideoSpoolOwner } from './video-spool-files.js';
import { videoOmissions } from './video-omissions.js';

const WIDTH = 1280, HEIGHT = 720;
const WINDOW_MS = 120_000;
const REASONS = {
  source: 'The selected recording changed or could not be loaded.',
  privacy: 'Recorded page content could not be verified for protected export.',
  'privacy-checksum': 'A protected video frame failed its pixel integrity check. No file was saved.',
  'omitted-majority': 'More than half of the output timeline could not be rendered safely. No file was saved.',
  unsupported: 'Protected agent video requires WebCodecs H.264 and an offscreen canvas.',
  timeout: 'The protected video renderer did not respond in time. No file was saved.',
  encode: 'The protected video could not be encoded or saved.',
  'no-content': 'No verified page content is available in the selected recording range.',
};

class VideoFailure extends Error {
  constructor(reason) { super(REASONS[reason]); this.reason = reason; }
}

const format = (ctx, fillStyle, font) => { ctx.fillStyle = fillStyle; ctx.font = font; };
const label = (ctx, text, x, y, max = 1050) => ctx.fillText(text, x, y, max);
const clock = (ms) => {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':') +
    '.' + String(ms % 1000).padStart(3, '0');
};

function checksum(seed, text) {
  for (let i = 0; i < text.length; i++) seed = Math.imul(seed ^ text.charCodeAt(i), 0x01000193);
  return seed >>> 0;
}

function scenePainter(canvas) {
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  if (!ctx) throw new VideoFailure('unsupported');
  let previous = null;
  return async (scene, tabId, t, start) => {
    const body = scene.coverage === 'page' ? scene.raster : null;
    const time = scene.omission ? '' : fmtTime(t - start);
    const key = JSON.stringify([scene.coverage, scene.site, tabId, time, scene.scroll, scene.width, scene.height,
      scene.point, scene.click, scene.scrolling, scene.omission]);
    if (previous?.key === key && previous?.body === body) return { repeat: true, evidence: previous.evidence };
    const stamp = checksum(0x811c9dc5, key);
    ctx.fillStyle = '#f1ebe1';
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = '#faf7f2';
    ctx.fillRect(40, 38, 1200, 644);
    ctx.fillStyle = '#26221d';
    ctx.fillRect(40, 38, 1200, 74);
    ctx.fillStyle = '#ed8c56';
    ctx.fillRect(60, 64, 18, 18);
    format(ctx, '#faf7f2', 'bold 26px system-ui');
    label(ctx, scene.site || 'Protected page', 96, 85, 860);
    format(ctx, '#e8c7aa', '18px system-ui');
    label(ctx, time, 1140, 84, 76);
    const evidence = !!body?.rows.length;
    if (body) {
      await paintProtectedLayout(canvas, scene);
      if (scene.point && scene.point.x >= 0 && scene.point.x <= scene.width && scene.point.y >= 0 && scene.point.y <= scene.height) {
        const x = 1181, y = 135 + scene.point.y / scene.height * 510;
        ctx.fillStyle = scene.click ? '#b64220' : '#984828';
        ctx.beginPath();
        ctx.arc(x, y, scene.click ? 9 : 5, 0, 2 * Math.PI);
        ctx.fill();
      }
      if (scene.scrolling) {
        format(ctx, '#984828', '16px system-ui');
        label(ctx, 'Scroll', 1168, 672, 56);
      }
    } else if (scene.omission) {
      const { tab, fromMs, toMs } = scene.omission;
      format(ctx, '#6d6256', 'bold 32px system-ui');
      label(ctx, 'Scene omitted: couldn’t render safely', 86, 310);
      format(ctx, '#6d6256', '25px system-ui');
      label(ctx, `(tab ${tab}, ${clock(fromMs)}–${clock(toMs)})`, 86, 354);
    } else {
      format(ctx, '#6d6256', '24px system-ui');
      label(ctx, 'Page content is protected', 86, 170);
    }
    const marker = ctx.createImageData(2, 1);
    marker.data.set([stamp >>> 24, stamp >>> 16 & 255, stamp >>> 8 & 255, 255, stamp & 255, 19, 251, 255]);
    ctx.putImageData(marker, 0, 0);
    try {
      const observed = ctx.getImageData(0, 0, 2, 1).data;
      if (!observed.every((byte, i) => byte === marker.data[i])) throw new ProtectedChecksumError();
    } catch { throw new ProtectedChecksumError(); }
    ctx.fillStyle = '#f1ebe1';
    ctx.fillRect(0, 0, 2, 1);
    previous = { key, body, evidence };
    return { repeat: false, evidence };
  };
}

function deadline(promise, signal, ms, reason) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const abort = () => settle(reject, signal.reason);
    const timer = setTimeout(() => settle(reject, new VideoFailure(reason)), ms);
    const settle = (done, value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      done(value);
    };
    signal?.addEventListener('abort', abort, { once: true });
    promise.then(value => settle(resolve, value), error => settle(reject, error));
  });
}

async function codec(fps, signal, software) {
  const base = { width: WIDTH, height: HEIGHT, bitrate: 2_000_000, bitrateMode: 'variable', framerate: fps,
    latencyMode: 'quality', avc: { format: 'avc' } };
  const which = software ? [{ hardwareAcceleration: 'prefer-software' }, {}] : [{}];
  for (const more of which) for (const name of ['avc1.640028', 'avc1.4d0028', 'avc1.42e028']) {
    const cfg = { ...base, ...more, codec: name };
    const supported = await deadline(globalThis.VideoEncoder.isConfigSupported(cfg), signal, 5000, 'timeout');
    if (supported.supported) return cfg;
  }
  throw new VideoFailure('unsupported');
}

// The computer's encoder can fail in the middle: then the same video once more, with the browser's own.
export async function renderProtectedAgentVideo(o) {
  return await renderWith(o, false) || renderWith(o, true);
}

async function renderWith({ model, job, blur, settings, loadWindow, signal, progress, save, owner }, software) {
  let spool, sink, layout, reason = 'source';
  try {
    signal?.throwIfAborted();
    if (!model?.session?.endedAt || !settings || !blur || typeof loadWindow !== 'function' || typeof save !== 'function') {
      throw new VideoFailure('source');
    }
    const issue = exportPrivacyIssue(model.session, blur);
    if (issue) return { status: 'failed', reason: issue.kind, message: issue.message };
    const pageOnly = job?.pageOnly === true && pageOnlyVideo(model.session);
    if ((capturedPictures(model.session) && !pageOnly) || job?.kind !== 'video' || job.includeScreens ||
        job.unblurred || job.showPrivate || job.layout !== 'director' || job.separate || job.titleCard) {
      throw new VideoFailure('privacy');
    }
    const fps = job.fps === 30 ? 30 : 15;
    const ids = new Set(job.tabIds || []);
    const tabs = new Map(model.tabs.filter(t => t.kind !== 'screen' && ids.has(t.tabId)).map(t => [t.tabId, t]));
    if (ids.size !== tabs.size || !tabs.size) throw new VideoFailure('no-content');
    const plan = scenePlanOf(model, { ...job, tabIds: [...tabs.keys()], fps, notes: false });
    if (!plan.frames || !plan.scenes.every(s => tabs.has(s.tabId) && !s.cardFrames)) throw new VideoFailure('no-content');

    reason = 'unsupported';
    if (!globalThis.VideoEncoder || !globalThis.VideoFrame || !globalThis.OffscreenCanvas || !globalThis.document || !globalThis.Image) {
      throw new VideoFailure('unsupported');
    }
    const cfg = await codec(fps, signal, software);
    const layoutLimit = AbortSignal.timeout(5000);
    layout = await createProtectedLayout(signal ? AbortSignal.any([signal, layoutLimit]) : layoutLimit);
    const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
    const paint = scenePainter(canvas);
    reason = 'encode';
    owner ??= await videoSpoolOwner(model.session.id, model.session);
    spool = await openVideoSpool(null, plan.frames, { owner });
    signal?.throwIfAborted();
    sink = openAvcSpool({
      spool, cfg, canvas, fps, ...(software && { frameOf: canvasFrame }), encodeMs: 8000, finishMs: 30000,
      wait: async (p, ms) => {
        try { await deadline(p, signal, ms, 'encode'); return true; }
        catch (error) { if (!signal?.aborted && error instanceof VideoFailure) return false; throw error; }
      },
    });

    const lateRasters = new WeakSet();
    const readyRasters = new WeakSet();
    let reportDeadline = Infinity;
    let i = 0, classified = 0, window = null, verified = 0, masked = 0, omittedFrames = 0, pending = null, majority = false;
    const omittedScenes = [];
    const tabOrdinals = new Map([...tabs.keys()].map((id, index) => [id, index + 1]));
    const outputMs = (frame) => Math.round(frame * 1000 / fps);
    const write = async (frame, tabId, time) => {
      signal?.throwIfAborted();
      reason = 'privacy';
      const { repeat, evidence } = await deadline(paint(frame, tabId, time, model.start), signal, 8000, 'timeout');
      if (evidence) verified++;
      reason = 'encode';
      await sink.add(i++, repeat);
      if (i === 1 || i % fps === 0 || i === plan.frames) progress?.({ frac: i / plan.frames, frames: i, text: `${i} / ${plan.frames} frames` });
    };
    const flushOmission = async () => {
      if (!pending) return;
      if (omittedScenes.length >= 65536) throw new VideoFailure('privacy');
      const { tab, first, count } = pending;
      const fromMs = outputMs(first), toMs = outputMs(first + count);
      const omission = { tab, fromMs, toMs, durationMs: toMs - fromMs };
      omittedScenes.push(omission);
      if (!majority) for (let j = 0; j < count; j++) await write({ coverage: 'omitted', omission }, tab, model.start);
      pending = null;
    };
    for (const scene of plan.scenes) {
      for (const span of scene.spans) {
        for (let j = 0; j < span.frames; j++) {
          signal?.throwIfAborted();
          const frameIndex = classified++;
          const time = spanTime(span, j * plan.dt * (span.rate || 1));
          const tabId = scene.tabId;
          if (!window || window.tabId !== tabId || time >= window.to) {
            reason = 'source';
            const from = model.start + Math.floor((time - model.start) / WINDOW_MS) * WINDOW_MS;
            const to = Math.min(model.end, from + WINDOW_MS);
            const data = await deadline(Promise.resolve(loadWindow({ from, to, tabIds: [tabId] })), signal, 30_000, reason);
            window = { tabId, to, frame: null };
            try {
              const chunks = pageOnly ? projectVideoChunks(data.chunks) : data?.chunks;
              window.frame = createProtectedSceneWindow(chunks, tabs.get(tabId), settings, blur,
                model.session.settings, model.session.blurNodes, layout.measure);
            } catch (error) {
              if (!(error instanceof ProtectedSceneError)) throw error;
            }
          }
          reason = 'privacy';
          let frame;
          try { frame = window.frame?.(time); }
          catch (error) {
            if (!(error instanceof ProtectedSceneError)) throw error;
            window.frame = null;
          }
          const tab = tabOrdinals.get(tabId);
          if (frame?.raster?.rows.length) {
            if (!readyRasters.has(frame.raster) && !lateRasters.has(frame.raster)) {
              try {
                const ms = Math.min(8000, reportDeadline - performance.now());
                if (ms <= 0) throw new VideoFailure('timeout');
                await deadline(prepareProtectedLayout(frame), signal, ms, 'timeout');
                readyRasters.add(frame.raster);
              }
              catch (error) {
                if (!(error instanceof VideoFailure && error.reason === 'timeout') &&
                    !(majority && error instanceof ProtectedChecksumError)) throw error;
                lateRasters.add(frame.raster);
              }
            }
            if (lateRasters.has(frame.raster)) frame = null;
          }
          if (frame?.coverage !== 'masked' && !frame?.raster?.rows.length) {
            if (++omittedFrames * 2 > plan.frames && !majority) {
              majority = true;
              reportDeadline = performance.now() + 1500;
              sink.close();
              sink = null;
              try { await spool.discard(); spool = null; } catch {}
            }
            if (pending && pending.tab !== tab) await flushOmission();
            pending ??= { tab, first: frameIndex, count: 0 };
            pending.count++;
            continue;
          }
          await flushOmission();
          if (frame.coverage === 'masked') masked++;
          if (!majority) await write(frame, tabId, time);
        }
      }
    }
    await flushOmission();
    signal?.throwIfAborted();
    if (classified !== plan.frames) throw new VideoFailure('no-content');
    const omittedDurationMs = omittedScenes.reduce((sum, scene) => sum + scene.durationMs, 0);
    const timelineDurationMs = outputMs(classified);
    const omissionReport = { omittedScenes, omittedDurationMs, timelineDurationMs };
    if (!videoOmissions(omissionReport, true)) throw new VideoFailure('privacy');
    if (majority) return { status: 'failed', reason: 'omitted-majority', message: REASONS['omitted-majority'], ...omissionReport };
    if (i !== plan.frames) throw new VideoFailure('no-content');
    const blob = await sink.finish();
    const detached = await detachVideoOutput(blob, { signal });
    const delivery = await withVideoSpoolOwner(owner, 'shared', async () => {
      reason = 'source';
      await checkVideoSpoolOwner(owner);
      signal?.throwIfAborted();
      reason = 'encode';
      await sink.releaseStaging();
      signal?.throwIfAborted();
      return save(detached, 'offview-protected.mp4');
    });
    return { status: 'done', kind: 'video', mime: 'video/mp4', bytes: blob.size, width: WIDTH, height: HEIGHT,
      frames: i, durationMs: Math.round(i * 1000 / fps), delivery, ...omissionReport,
      diag: { renderer: 'protected-svg', verifiedFrames: verified, maskedFrames: masked, unavailableFrames: omittedFrames } };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled', reason: 'user' };
    if (error instanceof EncoderError && !software) return null;
    if (error?.name === 'TimeoutError') reason = 'timeout';
    if (error instanceof VideoFailure) reason = error.reason;
    if (error instanceof ProtectedChecksumError) reason = 'privacy-checksum';
    if (error instanceof ProtectedSceneError) reason = 'privacy';
    return { status: 'failed', reason, message: REASONS[reason] };
  } finally {
    layout?.close();
    sink?.close();
    await spool?.discard().catch(() => {});
  }
}
