// Export surface: a popup, an embedded Studio renderer, or a background frame. Each steps an isolated replay stage
// and hands the output back to the viewer. The embedded surface only supports native DOM paint; the background
// surface is never painted and serialises its composition instead, so it runs while Studio is hidden. The offscreen
// surface is the background renderer in the worker's offscreen document (core/export-offscreen.js): it needs no
// Studio at all and hands the file to the worker.
import './shared/words.js';
import './shared/given-names.js';
import './shared/place-names.js';
import { runExport, LIMITS, makeRun, captureIdentity, requestStream, exportWindowSize } from './viewer-export.js';
import { Stage, defaultCreateReplayer } from './stage/stage.js';
import { withScreenLanes } from './screen/replayer.js';
import { probeDomPaint } from './core/dom-paint.js';
import { offerVideoSave } from './core/video-delivery.js';

const params = new URLSearchParams(location.search);
const id = params.get('id');
const ownerId = params.get('owner');
const offscreen = params.get('surface') === 'offscreen';
const background = offscreen || params.get('surface') === 'background';
const inline = background || params.get('surface') === 'studio';
const msg = document.getElementById('xwStatus');
const retry = document.getElementById('xwRetry');

function findHost(owner) {
  try {
    if (!id || !owner || owner.closed) return null;
    const s = owner.__abx;
    if (s?.disposed) return null;
    const host = s?.exportHost;
    if (host?.id !== id || host.inline !== inline || !!host.background !== background || (inline && !host.ownsFrame?.(window))) return null;
    return host;
  } catch (e) { return null; }
}

async function connect() {
  if (offscreen) {
    if (location.protocol !== 'chrome-extension:') return {};
    const { offscreenHost } = await import('./core/export-offscreen.js');
    return { owner: null, host: await offscreenHost(params.get('job')) };
  }
  if (inline) {
    if (location.protocol !== 'chrome-extension:' || parent === window) return {};
    return { owner: parent, host: findHost(parent) };
  }
  if (location.protocol !== 'chrome-extension:') {
    return { owner: window.opener, host: findHost(window.opener) };
  }
  if (!ownerId || !/^\d+$/.test(ownerId)) return {};
  const owner = chrome.extension.getViews({ type: 'tab', tabId: Number(ownerId) })[0];
  const tab = await chrome.tabs.getCurrent();
  if (!owner || !tab) return {};
  const deadline = performance.now() + LIMITS.launchMs;
  while (performance.now() < deadline) {
    const host = findHost(owner);
    if (!host?.claim) break;
    const claim = host.claim(tab.id, tab.windowId);
    if (claim === true) return { owner, host };
    if (claim === false) break;
    await new Promise(r => setTimeout(r, 50));
  }
  return {};
}

function saveHere(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// The composition must fit the viewport at the output's device pixels (Element Capture only sees the viewport), and
// a popup's inner size is not exactly what window.open asked for (toolbars, window frame, rounding): grow or shrink
// the window by the difference, within the screen. The owning run bounds the browser API waits.
async function fitWindow(job, run) {
  run.check();
  const want = exportWindowSize(job, screen, devicePixelRatio || 1);
  const dw = want.w - innerWidth, dh = want.h - innerHeight;
  const was = innerWidth + 'x' + innerHeight;
  const info = { want: want.w + 'x' + want.h, was, scale: want.scale };
  const sizeOk = Math.abs(dw) <= 1 && Math.abs(dh) <= 1;
  try {
    if (globalThis.chrome && chrome.windows && chrome.windows.getCurrent) {
      const w = await run.wait(chrome.windows.getCurrent());
      run.check();
      const width = Math.min(screen.availWidth, w.width + dw), height = Math.min(screen.availHeight, w.height + dh);
      // centred on the screen (Chrome may ignore window.open's left/top, for example on Linux)
      const left = Math.round((screen.availLeft || 0) + (screen.availWidth - width) / 2), top = Math.round((screen.availTop || 0) + (screen.availHeight - height) / 2);
      if (sizeOk && Math.abs(w.left - left) <= 8 && Math.abs(w.top - top) <= 8) return info;
      info.outer = w.width + 'x' + w.height + '@' + w.left + ',' + w.top; info.asked = width + 'x' + height + '@' + left + ',' + top;
      const u = await run.wait(chrome.windows.update(w.id, { width, height, left, top }));
      info.got = u.width + 'x' + u.height + '@' + u.left + ',' + u.top;
    } else {
      info.via = 'resizeBy';
      if (!sizeOk) window.resizeBy(dw, dh);
      const ow = outerWidth + dw, oh = outerHeight + dh;
      window.moveTo(Math.round((screen.availLeft || 0) + (screen.availWidth - ow) / 2), Math.round((screen.availTop || 0) + (screen.availHeight - oh) / 2));
    }
  } catch (e) { run.check(); return { ...info, error: String(e && e.message || e).slice(0, 120) }; }
  if (sizeOk) return info;
  // the new size can reach this document several frames after the update on a busy machine: wait for it (bounded)
  const t0 = performance.now();
  while (performance.now() - t0 < 4000 && innerWidth + 'x' + innerHeight === was) await run.sleep(50);
  return { ...info, now: innerWidth + 'x' + innerHeight, ms: Math.round(performance.now() - t0) };
}

// Chrome's "sharing this tab" bar appears in this window once the capture starts and takes its height from the page:
// grow the window back before the composition is laid out (waits at most 1 s for the bar).
async function refitAfterStream(job, run) {
  const want = exportWindowSize(job, screen, devicePixelRatio || 1);
  if (innerHeight >= want.h - 1) {
    let resized;
    try {
      await run.wait(new Promise(r => { resized = r; addEventListener('resize', resized, { once: true }); }), 1000);
    } finally { removeEventListener('resize', resized); }
  }
  if (Math.abs(want.w - innerWidth) <= 1 && Math.abs(want.h - innerHeight) <= 1) return null;
  return fitWindow(job, run);
}

const visibilityDocuments = inline && frameElement ? [document, frameElement.ownerDocument] : [document];
const windowHidden = () => visibilityDocuments.some(doc => doc.hidden || doc.visibilityState !== 'visible');
const watchVisibility = listener => {
  for (const doc of visibilityDocuments) doc.addEventListener('visibilitychange', listener);
  return () => { for (const doc of visibilityDocuments) doc.removeEventListener('visibilitychange', listener); };
};

async function waitVisible(run) {
  while (windowHidden()) {
    let unwatch;
    try {
      await run.wait(new Promise(resolve => {
        const changed = () => { if (!windowHidden()) resolve(); };
        unwatch = watchVisibility(changed);
        changed();
      }));
    } finally { unwatch?.(); }
  }
  run.check();
}

async function waitForPaint(run, ms) {
  let frame, unwatch, ticked;
  try {
    ticked = await run.wait(new Promise(resolve => {
      unwatch = watchVisibility(() => { if (windowHidden()) resolve(false); });
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => resolve(true)); });
    }), ms);
  } finally {
    cancelAnimationFrame(frame);
    unwatch?.();
  }
  if (ticked !== true || windowHidden()) return false;
  if (inline) {
    const rect = frameElement?.getBoundingClientRect();
    return !!rect && frameElement.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
      rect.top < parent.innerHeight && rect.left < parent.innerWidth;
  }
  return performance.getEntriesByName('first-contentful-paint', 'paint').length > 0;
}

async function main() {
  const { owner, host: initialHost } = await connect();
  let host = initialHost;
  if (!host) {
    if (offscreen) chrome.runtime.sendMessage({ exportJob: 'done', id: params.get('job'), result: { status: 'failed', reason: 'package',
      message: 'This export’s data is no longer available. Start it again from Studio.' } }).catch(() => {});
    msg.textContent = 'This export is no longer running. You can close this window.';
    return;
  }
  const surface = background ? 'background renderer' : inline ? 'Studio tab' : 'export window';
  if (inline) document.body.classList.add('xw-studio');
  if (!host.startup(background ? 'export-setup-timeout' : 'window-paint-timeout', `Preparing the ${surface}…`)) return;
  const job = host.job;
  const personVideo = host.personVideo;
  const destination = host.destination && structuredClone(host.destination);
  let replay = { model: host.model, knownNames: host.knownNames, selfTerms: host.selfTerms, settings: host.settings,
    indexed: host.indexed, recordingRevision: host.recordingRevision, recordingId: host.recordingId };
  let opts = structuredClone(host.blurOpts());
  // Screen lanes play from this window's own reads of the screen database; the blur boxes are copied, not shared.
  const sess = host.model.session || {};
  const screenBoxes = JSON.parse(JSON.stringify(sess.screenBlur || []));
  const createReplayer = withScreenLanes(defaultCreateReplayer, { sessionId: sess.id, boxes: () => screenBoxes });
  Object.assign(LIMITS, host.limits);
  const connected = () => !!host && (offscreen ? !host.ended : findHost(owner) === host);
  let active = null, useSharing = false;
  addEventListener('pagehide', () => {
    if (connected()) host.windowClosed = true;
    active?.abort(job.kind === 'video' ? 'interrupted' : 'cancel');
  });
  async function start() {
    if (active || (host && !connected())) return;
    msg.textContent = '';
    retry.hidden = true;
    const startup = active = makeRun();
    if (connected()) host.abort = kind => startup.abort(kind);
    let phase = background ? 'export-setup-timeout' : 'window-paint-timeout', handoff = false;
    const stage = (reason, text) => {
      startup.check();
      if (host && (!connected() || !host.startup(reason, text))) startup.abort('cancel');
      startup.check();
      phase = reason;
      msg.textContent = text;
    };
    const visible = async () => {
      if (windowHidden()) stage('window-hidden', `Waiting for the ${surface} to become visible…`);
      if (inline) await recover(startup);
      else await waitVisible(startup);
    };
    const painted = async () => {
      do {
        await visible();
        stage('window-paint-timeout', `Waiting for the ${surface} to paint…`);
      } while (!(await waitForPaint(startup)));
    };
    const timer = setTimeout(() => startup.abort(inline && !background && windowHidden() ? 'window-hidden' : phase,
      'The export could not start in time.'), LIMITS.launchMs);
    const testFault = window.__abxExportTest === true ? window.__abxExportFault : null;
    let result, rangeSource, streamP, native = false;
    let visibilityEpoch = 0, verifiedEpoch = -1;
    let recovery;
    const recover = async run => {
      run.check();
      if (recovery?.run !== run && windowHidden()) {
        const pending = { run };
        recovery = pending;
        pending.ready = Promise.resolve().then(async () => {
          if (!connected() || !(await host.recoverStudio(window, run, windowHidden))) {
            run.abort('window-hidden');
          }
        }).finally(() => { if (recovery === pending) recovery = null; });
      }
      if (recovery?.run === run) await recovery.ready;
      run.check();
    };
    const unwatch = background ? () => {} : watchVisibility(() => {
      if (!windowHidden()) return;
      visibilityEpoch++;
      if (inline && active && !active.stop) void recover(active).catch(() => {});
    });
    const verifyPaint = async () => {
      await painted();
      if (!useSharing && location.protocol === 'chrome-extension:') {
        let paintChecks = inline ? 4 : 1;
        for (;;) {
          await visible();
          if (windowHidden()) continue;
          stage('window-paint-timeout', 'Checking the export renderer…');
          const epoch = visibilityEpoch;
          const probe = await startup.wait(probeDomPaint(startup.signal));
          if (epoch !== visibilityEpoch || windowHidden()) continue;
          startup.check();
          native = probe.supported;
          if (!native && connected()) host.diag('export.launch_probe_failed', { kind: job.kind, attempt: host.attempt,
            surface: inline ? 'studio-tab' : 'popup', reason: probe.reason || 'checksum' });
          if (!native && probe.reason !== 'unavailable' && --paintChecks > 0) {
            await startup.sleep(150);
            continue;
          }
          if (!native && (inline || job.presentation === 'plain' || host?.nativeAvailable || probe.reason !== 'unavailable')) {
            const reason = host?.noRefocus && probe.checksum ? 'privacy-checksum' : 'window-paint-timeout';
            if (connected()) host.launchFailed(reason, inline && probe.reason === 'unavailable' ?
              'This browser does not support export in Studio. No tab sharing or download was started.' : undefined);
            return false;
          }
          verifiedEpoch = epoch;
          break;
        }
      }
      return true;
    };
    try {
      if (!background && !(await verifyPaint())) return;
      if (!background) stage('window-fit-timeout', 'Sizing the export window…');
      const fit = background ? { via: 'dom-serialised', hidden: windowHidden() }
        : native ? { via: 'dom-paint', viewport: `${innerWidth}x${innerHeight}` } : await fitWindow(job, startup);
      window.__abxFit = [fit];
      if (connected()) host.diag('export.window', fit);
      document.title = (job.kind === 'video' ? 'Exporting video' : 'Exporting SOP') + ' · Offview';
      stage('export-setup-timeout', 'Preparing the export renderer…');
      let blurMod = null;
      try {
        if (testFault === 'privacy-module') throw new Error('Test: blur import failed');
        blurMod = await startup.wait(import('./stage/blur.js'));
      } catch (e) { startup.check(); }
      if (replay.indexed) {
        stage('export-data-timeout', 'Loading recording data for export…');
        const { openRangeSource } = await startup.wait(import('./core/export-range.js'));
        startup.check();
        rangeSource = await startup.wait(openRangeSource(replay.model, replay.recordingRevision, startup.signal));
      }
      if (background) {
        // Nothing to wait for: this surface is never painted.
      } else if (inline) {
        while (windowHidden() || visibilityEpoch !== verifiedEpoch) {
          if (!(await verifyPaint())) return;
        }
      } else {
        while (windowHidden()) await painted();
      }
      if (connected()) host.diag(background ? 'export.launch_background' : 'export.launch_painted', { kind: job.kind, attempt: host.attempt,
        surface: background ? 'background' : inline ? 'studio-tab' : 'popup', visible: !windowHidden(), focused: document.hasFocus(), native });
      stage('export-setup-timeout', 'Starting export…');
      if (host && (!connected() || !host.ready())) return;
      handoff = true;
      clearTimeout(timer);
      msg.textContent = '';
      const captureHandle = native || background ? null : captureIdentity();
      streamP = native || background ? Promise.resolve(null) : (async () => requestStream())();
      streamP.catch(() => {});
      const state = { ...replay, blurMod, rangeSource, stage: null, exporting: false };
      result = await runExport(state, {
        Stage, createReplayer, testFault, captureHandle, native, inline, background, personVideo, recoversHidden: !!host?.recoversHidden,
        ...(inline && !background && { visibility: {
          hidden: windowHidden, epoch: () => visibilityEpoch, verifiedEpoch, recover,
          paint: run => waitForPaint(run, LIMITS.setupMs),
        } }),
        blurOpts: () => opts,
        toast: (t, ic) => { if (connected() && !host.noRefocus) host.toast(t, ic); },
        setPlaying() {},
        save(blob, name, video) {
          if (connected()) {
            if (host.deliver) return host.deliver(blob, name, video);
            if (host.save(blob, name, video) === true) return destination ? 'file-pending' : 'viewer-requested';
            throw new Error('Studio cancelled this export before the download.');
          }
          if (inline || host?.published || host?.ended) throw new Error('Studio is no longer available to save the export.');
          if (personVideo && video) {
            offerVideoSave({ blob, name, ...video, destination, download: saveHere });
            if (destination) return 'file-pending';
          } else saveHere(blob, name);
          return 'popup-requested';
        },
        progress: (p) => { if (connected()) host.progress(p); },
        onRun: (run) => { active = run; if (connected()) host.abort = (kind) => run.abort(kind); },
        afterStream: async (run) => {
          const refit = makeRun();
          const abort = () => refit.abort('cancel');
          run.check();
          run.signal.addEventListener('abort', abort, { once: true });
          const timer = setTimeout(() => refit.abort('refit-timeout'), 6000);
          try {
            const r = await refitAfterStream(job, refit);
            if (r) window.__abxFit.push(r);
            if (r && connected()) host.diag('export.window', { ...r, after: 'stream' });
          } catch (e) {
            run.check();
            if (refit.stop?.kind !== 'refit-timeout') throw e;
          } finally {
            clearTimeout(timer);
            run.signal.removeEventListener('abort', abort);
          }
        },
      }, job, streamP);
    } catch (e) {
      streamP?.then((s) => s?.getTracks().forEach((t) => t.stop()), () => {});
      if (startup.stop?.kind === 'cancel' || startup.stop?.kind === 'interrupted') {
        result = { status: 'cancelled', reason: 'user' };
      } else {
        const reason = startup.stop?.kind || (phase === 'export-data-timeout' ? 'export-data-load' : 'export-setup');
        const message = startup.stop?.message || (reason === 'export-data-load' ?
          'The recording data could not be loaded. Reopen the recording if it changed.' : 'The export could not be prepared.');
        if (!handoff && connected()) { host.launchFailed(reason, startup.stop ? undefined : message); return; }
        result = { status: 'failed', reason: handoff ? 'error' : reason, message, retry: !handoff };
      }
    } finally {
      clearTimeout(timer);
      unwatch();
      rangeSource?.close();
      active = null;
    }
    if (connected()) { host.abort = null; host.done(result); }
    if (inline) return;
    host = null;
    msg.textContent = result.delivery === 'file-pending' ? 'Video rendered. Check the save status below.' :
      result.delivery ? `${result.unconfirmed ? 'Video rendered. Check Downloads.' : 'Export finished.'} The download was requested.` : `${result.message || 'Export ended.'} No download was requested.`;
    retry.hidden = !result.retry;
    if (result.retry) {
      if (native && ['source-paint', 'source-marker', 'restriction-rejected'].includes(result.reason)) useSharing = true;
      retry.textContent = useSharing ? 'Retry with tab sharing' : 'Retry';
      retry.focus();
    }
    else { retry.onclick = null; replay = null; opts = null; }
  }
  retry.onclick = start;
  start();
}
main().catch(() => { msg.textContent = 'The export window could not connect to Studio.'; });
