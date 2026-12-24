import { canRetryVisible, videoOmissions } from './video-omissions.js';

const WAIT_MS = 60 * 60 * 1000;
const ACK_MS = 5000;
const RECHECK_MS = 250;
const RECHECK_MAX_MS = 5000;
const PAINT_MS = 4000;
const terminalReasons = new Set([
  'busy', 'conflict', 'stale', 'offline', 'window-hidden', 'source', 'timeout',
  'privacy-checksum', 'omitted-majority', 'user', 'error',
]);
const visible = () => !document.hidden && document.visibilityState === 'visible';

export async function deferredStudioOwner(reason) {
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id == null || tab.windowId == null) return null;
    const ownerWindow = await chrome.windows.get(tab.windowId);
    const minimized = ownerWindow?.state === 'minimized';
    // The browser's word decides: a page in a minimized window or an unselected tab may still report itself visible.
    // A background tab is offered too: the worker may select it in its shown window (the select-and-restore fallback).
    const hidden = minimized || !tab.active || !visible();
    return hidden && ownerWindow?.id === tab.windowId && (minimized || reason === 'omitted-majority' || !tab.active)
      ? { tabId: tab.id, windowId: tab.windowId, minimized } : null;
  } catch { return null; }
}

export function deferredVideoOffer(result) {
  if (result?.status !== 'failed' || result.delivery || result.bytes || !canRetryVisible(result.reason)) return null;
  const omissions = result.reason === 'omitted-majority' ? videoOmissions(result, true) : null;
  return { type: 'defer', status: 'failed', reason: result.reason, ...omissions };
}

function terminalResult(result = {}) {
  if (result.status === 'done' && !result.partial && result.delivery === 'viewer-requested' &&
      Number.isSafeInteger(result.bytes) && result.bytes > 0 && Number.isSafeInteger(result.frames) && result.frames > 0 &&
      typeof result.mime === 'string' && /^video\/(?:mp4|webm)(?:;codecs=[\w.]+)?$/.test(result.mime)) {
    const omissions = videoOmissions(result);
    if (omissions) return { status: 'done', bytes: result.bytes, frames: result.frames, mime: result.mime, delivery: result.delivery, ...omissions };
  }
  const reason = terminalReasons.has(result.reason) ? result.reason : 'error';
  const omissions = reason === 'omitted-majority' ? videoOmissions(result, true) : null;
  return { status: result.status === 'cancelled' ? 'cancelled' : 'failed', reason, ...omissions };
}

function waitNotice(cancel) {
  const notice = document.createElement('section');
  notice.className = 'xbar';
  notice.setAttribute('aria-label', 'Waiting video export');
  notice.innerHTML = `<div class="xbar-head"><b>Video export is waiting</b></div>
    <div class="xbar-foot"><div class="xbar-status" role="status">Show the browser window containing Offview Studio; export will continue. Studio will select this recording’s tab if needed.</div>
    <button class="btn btn-sm" type="button">Cancel export</button></div>`;
  notice.querySelector('button').addEventListener('click', cancel);
  document.body.append(notice);
  return notice;
}

export function waitForDeferredVideo({ port, signal, owner, offer, render, accepted, offlineSettings, diag }) {
  const controller = new AbortController();
  let phase = 'offer', expiresAt = 0, timer, recheck, notice, checking = false, attempt = 0;
  let sawMinimized = owner.minimized, sawFocus = false, selectionRequested = false, selectionAttempts = 0, visibilityEpoch = 0, readiness = 0;
  let recheckDelay = RECHECK_MS;
  let resolve;
  const done = new Promise(r => { resolve = r; });
  const send = message => {
    try { port.postMessage(message); return true; } catch { return false; }
  };
  const log = (phase, reason) => diag?.('export.deferred', { phase, attempt, ...(reason && { reason }) });
  function finish(message, disconnect = false) {
    if (phase === 'done') return;
    phase = 'done';
    controller.abort();
    clearTimeout(timer);
    clearTimeout(recheck);
    notice?.remove();
    signal.removeEventListener('abort', disconnected);
    port.onMessage.removeListener(receive);
    document.removeEventListener('visibilitychange', visibilityChanged);
    window.removeEventListener('focus', kick);
    window.removeEventListener('pageshow', kick);
    window.removeEventListener('pagehide', cancel);
    chrome.windows.onBoundsChanged?.removeListener(boundsChanged);
    chrome.windows.onFocusChanged?.removeListener(focusChanged);
    chrome.tabs.onActivated?.removeListener(activated);
    chrome.storage.onChanged.removeListener(settingsChanged);
    log('final', message?.status || message?.reason || message?.type || 'disconnected');
    if (message) send(message);
    if (disconnect) try { port.disconnect(); } catch {}
    resolve();
  }
  function disconnected() { finish(); }
  function cancel() { finish({ type: 'cancel', ...(phase !== 'running' && due() && { reason: 'expired' }) }, true); }
  const due = () => expiresAt > 0 && Date.now() >= expiresAt;
  async function ownerState() {
    try {
      const [tab, ownerWindow] = await Promise.all([chrome.tabs.getCurrent(), chrome.windows.get(owner.windowId)]);
      if (tab?.id !== owner.tabId || tab.windowId !== owner.windowId || ownerWindow?.id !== owner.windowId) return null;
      return { active: tab.active, minimized: ownerWindow.state === 'minimized', focused: ownerWindow.focused };
    } catch { return null; }
  }
  function paint() {
    return new Promise(resolve => {
      let frame, timeout;
      const done = painted => {
        clearTimeout(timeout);
        cancelAnimationFrame(frame);
        controller.signal.removeEventListener('abort', stop);
        document.removeEventListener('visibilitychange', stop);
        resolve(painted);
      };
      const stop = () => done(false);
      if (controller.signal.aborted || !visible()) { stop(); return; }
      controller.signal.addEventListener('abort', stop, { once: true });
      document.addEventListener('visibilitychange', stop, { once: true });
      timeout = setTimeout(stop, PAINT_MS);
      frame = requestAnimationFrame(() => done(visible()));
    });
  }
  async function restored(select = false) {
    const current = await ownerState();
    if (!current || controller.signal.aborted) return false;
    if (current.minimized) {
      sawMinimized = true;
      selectionRequested = false;
      selectionAttempts = 0;
      return false;
    }
    if (!current.active) {
      if (select && !selectionRequested && selectionAttempts < 2 && !due() && (sawMinimized || (sawFocus && current.focused))) {
        selectionRequested = true;
        selectionAttempts++;
        recheckDelay = RECHECK_MS;
        log('selection-requested', sawMinimized ? 'owner-restored' : 'owner-focused');
        try { await chrome.tabs.update(owner.tabId, { active: true }); } catch { selectionRequested = false; }
      }
      return false;
    }
    if (select && readiness < 1) { readiness = 1; log('tab-active'); }
    if (select && visible() && readiness < 2) { readiness = 2; log('visible'); }
    const epoch = visibilityEpoch;
    if (!await paint()) return false;
    const latest = await ownerState();
    return epoch === visibilityEpoch && visible() && latest?.active && !latest.minimized;
  }
  function schedule() {
    if (phase !== 'waiting' || recheck != null) return;
    recheck = setTimeout(() => { recheck = null; void wake(); }, recheckDelay);
    recheckDelay = Math.min(RECHECK_MAX_MS, recheckDelay * 2);
  }
  function kick() {
    if (phase !== 'waiting') return;
    clearTimeout(recheck);
    recheck = null;
    recheckDelay = RECHECK_MS;
    void wake();
  }
  async function wake() {
    if (phase !== 'waiting' || checking) return;
    if (due()) { cancel(); return; }
    checking = true;
    try {
      if (await restored(true) && phase === 'waiting' && !due()) {
        phase = 'claiming';
        attempt++;
        log('resume-requested');
        if (!send({ type: 'resume', attempt })) disconnected();
      }
    } finally {
      checking = false;
      if (phase === 'waiting' && due()) cancel();
      else schedule();
    }
  }
  function boundsChanged(w) { if (w.id === owner.windowId) kick(); }
  function focusChanged(id) {
    sawFocus = id === owner.windowId;
    if (sawFocus) kick();
  }
  function visibilityChanged() { visibilityEpoch++; kick(); }
  function activated(t) { if (t.windowId === owner.windowId) kick(); }
  function settingsChanged(changes, area) {
    if (area === 'local' && !offlineSettings(changes)) cancel();
  }
  function waitAgain(reason) {
    if (due()) { phase = 'rearming'; cancel(); return; }
    phase = 'rearming';
    log('rearm', reason);
    timer = setTimeout(cancel, expiresAt - Date.now());
    if (!send({ type: 'wait', attempt })) disconnected();
  }
  async function receive(message) {
    if (phase === 'done') return;
    if (phase !== 'running' && due()) { cancel(); return; }
    if (message?.type === 'ping') { send({ type: 'pong' }); return; }
    if (message?.type === 'cancel') { finish(null, true); return; }
    if (phase === 'offer' && message?.type === 'deferred') {
      const expiry = message.expiresAt;
      const ms = expiry - Date.now();
      if (!Number.isSafeInteger(expiry) || !(ms > 0 && ms <= WAIT_MS)) { cancel(); return; }
      expiresAt = expiry;
      clearTimeout(timer);
      timer = setTimeout(cancel, ms);
      accepted();
      notice = waitNotice(cancel);
      phase = 'waiting';
      log('waiting');
      void wake();
      return;
    }
    if (message?.attempt !== attempt) return;
    if (message.type === 'wait' && (phase === 'claiming' || phase === 'rearming')) {
      if (phase === 'claiming') log('rearm', 'worker-not-ready');
      phase = 'waiting';
      readiness = 0;
      recheckDelay = RECHECK_MS;
      if (!notice.isConnected) document.body.append(notice);
      schedule();
      return;
    }
    if (phase !== 'claiming' || message.type !== 'resume') return;
    phase = 'preflight';
    log('authorized');
    const painted = await restored();
    if (phase !== 'preflight') return;
    clearTimeout(timer);
    if (!painted || due()) { waitAgain('grant-not-visible'); return; }
    phase = 'running';
    log('rendering');
    notice?.remove();
    let result;
    try { result = await render(controller.signal, message.surface); }
    catch { result = { status: 'failed', reason: 'error' }; }
    if (controller.signal.aborted) return;
    if (result?.status === 'failed' && result.reason === 'window-hidden' && !result.delivery && !result.bytes && !result.partial) {
      waitAgain('render-not-visible');
    } else finish(terminalResult(result));
  }
  if (signal.aborted) { disconnected(); return { done, cancel }; }
  signal.addEventListener('abort', disconnected, { once: true });
  port.onMessage.addListener(receive);
  document.addEventListener('visibilitychange', visibilityChanged);
  window.addEventListener('focus', kick);
  window.addEventListener('pageshow', kick);
  window.addEventListener('pagehide', cancel, { once: true });
  chrome.windows.onBoundsChanged?.addListener(boundsChanged);
  chrome.windows.onFocusChanged?.addListener(focusChanged);
  chrome.tabs.onActivated?.addListener(activated);
  chrome.storage.onChanged.addListener(settingsChanged);
  timer = setTimeout(cancel, ACK_MS);
  if (!send(offer)) disconnected();
  return { done, cancel };
}
