// Offview control panel (the toolbar popup): choose what to record, Record / Stop, Open Studio, the three most
// recent recordings, live stats with add/remove this tab while recording, this site's rules and quick options.
// Opening it never starts anything; Record does, and the shortcut does.
import './shared/privacy.js';
import { icon } from './ui/icons.js';
import { BRAND_MARK } from './ui/brand.js';
import { fmtTime, fmtBytes, fmtDate, siteName, hostOf, monoColor, monoInitials, esc } from './core/format.js';
import { installDiag } from './ui/diag-client.js';
import { applyShortcut } from './ui/shortcut.js';
import { liveDiskBytes, diskScale } from './core/storage.js';
import { redactHtml, redactPlain } from './ui/mask.js';
import { inScope, normalizeScope, scopeAlso, scopeLabel } from './core/scope.js';
import { isEligibleTab, isWebTab } from './core/eligible.js';
import { screenSourceType, sizePerMinute } from './core/screen-lane.js';
import { renderHealthBlock } from './ui/health-block.js';
import { exportVideoPath, quickActionsHtml, runCopySop } from './ui/quick-actions.js';
import { agentRows, renderAgentRows } from './ui/agent-rows.js';
import { mountSafeNotice } from './ui/safe-notice.js';
import { RELOAD_TEXT, RELOAD_TITLE, openExtensionsPage, workerMissing } from './ui/worker-missing.js';
import { mountUpgradeNotice } from './ui/upgrade-notice.js';
import { mountFilmQuestion } from './ui/film-question.js';
import { mountShareControl } from './screen/share-control.js';
import { mountExportJobs } from './ui/export-jobs.js';
import { recordingTime } from './core/summary.js';
import { HOST_NAME } from './core/legacy.js';

installDiag('popup');

const P = globalThis.ABX.privacy;
const $ = (id) => document.getElementById(id);

let settings = P.withDefaults(null);
let stats = null;
let statsReady = false;
let recent = null;          // { recording, recent: [], total }
let tab = null;             // the active tab of the focused window
let windows = [];           // normal windows with their tabs (for counts and Choose tabs)
let chosen = new Set();     // Choose tabs selection
let pickerOpen = false;
let busy = false;
let actionError = '';
let noWorker = false;
let screens = [];           // screen and app lanes of the current recording (screen.list)
let health = null;          // the worker's recording health (core/health.js), only while recording
let agents = null;          // live agent recordings ({ cmd: 'agents.live' }), each with its own health
const stoppingAgents = new Set();

let diskScaleNow = 1;
async function refreshDiskScale() { try { const r = await send({ cmd: 'storage' }); if (r && !r.error) diskScaleNow = diskScale(r.usage, r.sessionsBytes); } catch (e) { /* model only */ } }
setTimeout(refreshDiskScale, 0);
async function send(msg) {
  try {
    const r = await chrome.runtime.sendMessage(msg);
    return r == null ? { error: 'No response' } : r;
  } catch (e) { return { error: String(e && e.message || e) }; }
}

async function loadSettings() {
  try {
    const got = await chrome.storage.local.get(P.SETTINGS_KEY);
    settings = P.withDefaults(got[P.SETTINGS_KEY]);
  } catch (e) { settings = P.withDefaults(null); }
}
async function saveSettings(mutate) {
  const next = P.withDefaults(settings);
  mutate(next);
  settings = next;
  render();
  ownWrites.push(JSON.stringify(next));
  if (ownWrites.length > 20) ownWrites.shift();
  await chrome.storage.local.set({ [P.SETTINGS_KEY]: next });
}
// storage.onChanged echoes every save back a moment later. The echo of an older save must not replace a newer
// choice made here meanwhile (the switch would flick back, and the next change would be saved without it): only
// the echo of this panel's latest save, or a change made elsewhere, is taken.
const ownWrites = [];
function settingsChanged(value) {
  const i = ownWrites.indexOf(JSON.stringify(P.withDefaults(value)));
  const stale = i !== -1 && i < ownWrites.length - 1;
  ownWrites.splice(0, i === -1 ? ownWrites.length : i + 1);
  if (stale) return;
  settings = P.withDefaults(value);
  render();
}

async function openStudio(opts = {}) {
  const r = await send(Object.assign({ cmd: 'studio.open' }, opts));
  if (r && r.error) {
    const path = opts.sessionId ? 'viewer.html?session=' + encodeURIComponent(opts.sessionId) : opts.page === 'settings' ? 'settings.html' : 'library.html';
    try { chrome.tabs.create({ url: chrome.runtime.getURL(path) }); } catch (e) { /* ignore */ }
  }
  window.close();
}
function openPage(path) {
  chrome.tabs.create({ url: chrome.runtime.getURL(path) });
  window.close();
}

const recording = () => !!(stats && stats.state && stats.state.recording);
const tabUrl = (t) => t?.url || t?.pendingUrl || '';
const recordable = (t) => isWebTab(t);
const excluded = (t) => !!P.excludedBy(tabUrl(t), settings);
const eligible = (t) => isEligibleTab(t, settings); // the worker's Start uses the same predicate (core/eligible.js)
function storageFull() {
  const msg = stats && stats.state && stats.state.error;
  return !!msg && !recording() && /storage|quota|full|space|disk/i.test(msg);
}
function elapsed() {
  const st = stats && stats.state;
  if (st?.startedAt) return recordingTime(st, st.recording).durationMs;
  return (stats && stats.durationMs) || 0;
}

// ---------- scope ----------
const SCOPES = [
  { mode: 'all', label: 'All tabs', ic: 'layers' },
  { mode: 'window', label: 'This window', ic: 'app-window' },
  { mode: 'tab', label: 'This tab', ic: 'square-mouse-pointer' },
  { mode: 'tabs', label: 'Choose tabs', ic: 'list' },
];
const allTabs = () => windows.flatMap((w) => w.tabs || []);
const curWindow = () => windows.find((w) => tab && w.id === tab.windowId) || windows.find((w) => w.focused) || windows[0] || null;
const countRec = (list) => list.filter(eligible).length;
const selectedTabIds = () => allTabs().filter((t) => chosen.has(t.id) && eligible(t)).map((t) => t.id);
const tabWords = (n) => n + (n === 1 ? ' tab' : ' tabs');
const titleAttr = (s) => ' title="' + esc(redactPlain(s, {})) + '"';

function scopeCount(mode) {
  if (mode === 'all') return tabWords(countRec(allTabs()));
  if (mode === 'window') return tabWords(countRec((curWindow() || {}).tabs || []));
  if (mode === 'tab') return eligible(tab) ? (redactHtml(siteName(tabUrl(tab)), {}) || 'this tab') : 'not recordable';
  const count = selectedTabIds().length;
  return count ? count + ' chosen' : 'pick tabs';
}

// What Record will send. null when nothing can be recorded with this choice.
function scopeRequest() {
  const mode = settings.recordScope;
  if (mode === 'all') return allTabs().some(eligible) ? { mode } : null;
  if (mode === 'window') { const w = curWindow(); return w?.tabs?.some(eligible) ? { mode, windowId: w.id } : null; }
  if (mode === 'tab') return eligible(tab) ? { mode, tabIds: [tab.id] } : null;
  const ids = selectedTabIds();
  return ids.length ? { mode, tabIds: ids } : null;
}

function renderScope() {
  const block = $('scope-block');
  const show = !!stats && !recording();
  block.classList.toggle('hidden', !show);
  if (!show) {
    document.body.classList.remove('is-picking');
    return;
  }
  const box = $('scopes');
  if (!box.childElementCount) {
    box.innerHTML = SCOPES.map((s) => '<button type="button" role="radio" class="pp-sc" data-scope="' + s.mode + '">' + icon(s.ic, 16) +
      '<span class="txt"><b>' + s.label + '</b><small></small></span></button>').join('');
    box.addEventListener('click', (e) => { const b = e.target.closest('[data-scope]'); if (b) pickScope(b.dataset.scope); });
    box.addEventListener('keydown', (e) => {
      const i = SCOPES.findIndex((s) => s.mode === settings.recordScope);
      const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      const next = SCOPES[(i + d + SCOPES.length) % SCOPES.length].mode;
      pickScope(next, true);
    });
  }
  box.querySelectorAll('[data-scope]').forEach((b) => {
    const on = b.dataset.scope === settings.recordScope;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
    const sm = b.querySelector('small');
    const v = scopeCount(b.dataset.scope);
    if (sm.innerHTML !== v) sm.innerHTML = v;
    sm.title = b.dataset.scope === 'tab' && eligible(tab) ? redactPlain(siteName(tabUrl(tab)), {}) : sm.textContent;
  });
  renderPicker();
  renderScreenOpt();
  renderAlso();
}

// Besides the tabs chosen above: the Aside task log and Aside window video the person allowed in Settings.
let also = null;
async function loadAlso() {
  const [c, helper] = await Promise.all([send({ cmd: 'agent.consent' }), send({ cmd: 'screen.native' })]);
  also = scopeAlso(c && !c.error ? c : {}, helper?.available === true);
  renderAlso();
}
function renderAlso() {
  const p = $('scope-also');
  const html = also ? '<b>Also recorded, whatever tabs you choose:</b> ' + esc(also) : '';
  if (p.innerHTML !== html) p.innerHTML = html;
  p.classList.toggle('hidden', !html);
}

function screenCost() {
  const c = sizePerMinute(Math.round(screen.width * devicePixelRatio), Math.round(screen.height * devicePixelRatio), settings.screenQuality);
  return { c, text: 'about ' + c.active + ' MB a minute while it changes' };
}
function renderScreenOpt() {
  const b = $('screen-opt');
  const on = !!settings.recordScreen;
  const { c } = screenCost();
  const html = icon(on ? 'check' : 'monitor', 14) + '<span>Screen or app</span>' + (on ? '<span class="cost">~' + c.active + ' MB/min</span>' : '');
  if (b.dataset.sig !== html) { b.dataset.sig = html; b.innerHTML = html; }
  b.setAttribute('aria-checked', String(on));
  b.setAttribute('aria-label', 'Also record a screen or app');
  b.dataset.tip = 'Record opens the capture window, where you choose App window or Entire screen. The video goes on the same timeline as your tabs. ' +
    c.w + '×' + c.h + ': about ' + c.active + ' MB a minute while the picture changes, up to ' + c.busy + ' MB when everything moves, nothing while it is still. Screen video is not blurred automatically.';
  b.dataset.tipPos = 'bottom';
}

function pickScope(mode, focus) {
  if (mode === 'tabs') pickerOpen = settings.recordScope === 'tabs' ? !pickerOpen : true;
  else pickerOpen = false;
  saveSettings((s) => { s.recordScope = mode; });
  if (focus) { const b = document.querySelector('[data-scope="' + mode + '"]'); if (b) b.focus(); }
}

function favImg(t) {
  const u = t && recordable(t) ? siteFavicon(t.url) : '';
  const name = t ? siteName(t.url || '') || t.title || '?' : '?';
  return u ? '<img class="pp-fav" alt="" src="' + esc(u) + '" data-mono="' + esc(redactPlain(name, {})) + '">' : favHtml(null, name);
}

function faviconRow(items, count, render) {
  const icons = items.slice(0, 5);
  const extra = count - icons.length;
  return icons.map(render).join('') + (extra > 0 ? '<span class="pp-fav-more">+' + extra + '</span>' : '');
}

function renderPicker() {
  const el = $('picker');
  const open = pickerOpen && settings.recordScope === 'tabs' && !recording();
  el.classList.toggle('hidden', !open);
  document.body.classList.toggle('is-picking', open);
  if (!open) { el.innerHTML = ''; delete el.dataset.sig; return; }
  const cur = curWindow();
  const wins = windows.slice().sort((a, b) => (a === cur ? -1 : b === cur ? 1 : 0));
  const html = wins.map((w, wi) => {
    const tabs = w.tabs || [];
    const head = (w === cur ? 'This window' : 'Window ' + (wi + 1)) + ' · ' + tabWords(tabs.length);
    return '<div class="pp-win" role="group" aria-label="' + esc(head) + '"><div class="pp-win-head">' +
      '<div class="pp-win-h">' + esc(head) + '</div><span class="pp-window-favs" aria-hidden="true">' +
      faviconRow(tabs, tabs.length, favImg) + '</span></div>' +
      tabs.map((t) => {
        const ok = eligible(t);
        const why = !recordable(t) ? 'Browser page' : excluded(t) ? 'Never recorded' : '';
        const title = t.title || siteName(t.url || '') || 'Untitled';
        const detail = why || hostOf(t.url || '');
        return '<label class="pp-tab' + (ok ? '' : ' is-off') + '"><input type="checkbox" data-tab="' + t.id + '"' + (chosen.has(t.id) && ok ? ' checked' : '') + (ok ? '' : ' disabled') + '>' +
          favImg(t) + '<span class="txt"><b' + titleAttr(title) + '>' + redactHtml(title, {}) +
          '</b><small' + titleAttr(detail) + '>' + redactHtml(detail, {}) + '</small></span></label>';
      }).join('') + '</div>';
  }).join('');
  if (el.dataset.sig !== html) {
    const top = el.scrollTop;
    const focused = el.contains(document.activeElement) ? document.activeElement.dataset.tab : null;
    el.innerHTML = html;
    el.dataset.sig = html;
    el.scrollTop = top;
    if (focused) el.querySelector('[data-tab="' + focused + '"]')?.focus({ preventScroll: true });
    wireFavFallback(el);
    el.querySelectorAll('input[data-tab]').forEach((i) => i.addEventListener('change', () => {
      const id = Number(i.dataset.tab);
      if (i.checked) chosen.add(id); else chosen.delete(id);
      chrome.storage.session && chrome.storage.session.set({ abxScopeTabs: [...chosen] }).catch(() => {});
      renderScope(); renderActions();
    }));
  }
}

// ---------- header, actions ----------
function renderState() {
  const st = stats && stats.state;
  const box = $('state');
  $('watch').classList.toggle('hidden', !recording());
  $('watch').dataset.watch = recording() ? st.sessionId : '';
  if (!stats) {
    const text = statsReady ? 'Status unavailable' : 'Loading';
    if (box.textContent !== text) box.innerHTML = '<span class="pp-idle">' + text + '</span>';
    return;
  }
  if (recording()) {
    if (!$('timer') || !!box.querySelector('.badge-rec') === !!st.error) {
      box.innerHTML = (st.error ? '<span class="badge badge-accent">Capture paused</span>' : '<span class="badge badge-rec">REC</span>') +
        '<span class="pp-timer" role="timer" aria-live="off" aria-label="Elapsed time" id="timer"></span>';
    }
    $('timer').textContent = fmtTime(elapsed());
  } else {
    // the person's own recording is not running; say so when agents are recording beside it
    const n = agentRows(agents, Date.now()).length;
    const t = '<span class="pp-idle">' + (st && st.error ? 'Stopped' : n === 1 ? 'An agent is recording' : n ? n + ' agents are recording' : 'Not recording') + '</span>';
    if (box.innerHTML !== t) box.innerHTML = t;
  }
}

function renderError() {
  const err = $('err');
  if (noWorker) {
    err.classList.remove('hidden');
    if (err.dataset.sig === 'no-worker') return;
    err.dataset.sig = 'no-worker';
    err.innerHTML = icon('triangle-alert', 16) + '<div><b>' + RELOAD_TITLE + '</b><span>' + RELOAD_TEXT + '</span></div>' +
      '<button type="button" class="btn btn-sm" id="err-extensions" aria-label="Open Extensions page">Open</button>';
    return;
  }
  const msg = actionError || stats?.state?.error;
  const full = !actionError && storageFull();
  const detail = actionError ? '' : full
    ? '<span>Delete old recordings in Studio or turn on auto-cleanup in <a href="#" id="err-link">Storage settings</a>.</span>'
    : recording() ? '<span>Retry capture, reload a recording tab, or stop.</span>' : '<span>Record again to keep recording.</span>';
  const html = msg ? icon('triangle-alert', 16) + '<div><b>' + esc(redactPlain(msg, {})) + '</b>' + detail + '</div>' +
    (actionError ? '<button type="button" class="btn btn-sm" id="err-dismiss" aria-label="Dismiss error">Dismiss</button>'
      : recording() ? '<button type="button" class="btn btn-sm" id="err-retry">Retry</button>' : '') : '';
  err.classList.toggle('hidden', !msg);
  if (err.dataset.sig === html) return;
  err.dataset.sig = html;
  err.innerHTML = html;
}

$('err').addEventListener('click', async (e) => {
  if (e.target.closest('#err-link')) { e.preventDefault(); openPage('settings.html#storage'); }
  if (e.target.closest('#err-extensions')) return void openExtensionsPage();
  const retry = e.target.closest('#err-retry');
  if (retry) {
    retry.disabled = true;
    try { await send({ cmd: 'capture.retry' }); await refresh(true); }
    finally { retry.disabled = false; if (!retry.isConnected) $('toggle').focus(); }
    return;
  }
  if (!e.target.closest('#err-dismiss')) return;
  actionError = '';
  render();
  const focus = (recording() && $('tab-scope')) || (!$('toggle').disabled && $('toggle')) ||
    document.querySelector('.pp-sc[aria-checked="true"]');
  focus?.focus();
});

function renderUndo() {
  const el = $('undo');
  const d = stats && stats.state && stats.state.discarded;
  const left = d ? (d.at + (d.undoMs || 10000)) - Date.now() : 0;
  if (!d || recording() || left <= 0) { el.classList.add('hidden'); el.innerHTML = ''; el.dataset.id = ''; return; }
  if (el.dataset.id !== d.id) {
    el.dataset.id = d.id;
    el.innerHTML = icon('info', 16) + '<span>Discarded a recording under 3 s with no activity.</span><button type="button" class="btn btn-sm" id="undo-btn">Undo</button>';
    $('undo-btn').addEventListener('click', async () => {
      const r = await send({ cmd: 'session.undoDiscard', id: d.id });
      if (r && !r.error) {
        if (stats) stats.state = Object.assign({}, stats.state, { discarded: null });
        await refresh(true);
      }
    });
  }
  el.classList.remove('hidden');
}

function renderActions() {
  const btn = $('toggle');
  const full = storageFull();
  $('anyway').classList.toggle('hidden', !full);
  const req = recording() ? true : scopeRequest();
  btn.disabled = busy || !stats || (!full && !req);
  if (!recording()) btn.removeAttribute('aria-label');
  let html;
  if (full) {
    btn.className = 'btn btn-lg btn-primary pp-go';
    html = icon('hard-drive', 16) + '<span>Free up space</span>';
    $('anyway').innerHTML = icon('circle-dot', 16) + 'Record anyway';
    $('anyway').disabled = busy || !scopeRequest();
  } else if (recording()) {
    btn.className = 'btn btn-lg pp-stop pp-go';
    html = icon('square', 16) + '<span>Stop</span>';
    btn.setAttribute('aria-label', settings.openViewerOnStop ? 'Stop and open the replay' : 'Stop recording');
  } else {
    btn.className = 'btn btn-lg btn-rec pp-go';
    html = icon('circle-dot', 16) + '<span>Record</span>';
  }
  if (btn.innerHTML !== html) btn.innerHTML = html;
  const hint = $('hint-text');
  let text = '';
  if (!stats) text = noWorker ? '' : statsReady ? 'Waiting for recording status…' : '';
  else if (!recording() && !full && !req) text = settings.recordScope === 'tabs' ? 'Tick at least one tab that can be recorded.' : 'Open a recordable web page or choose another scope.';
  else text = recording() ? 'Stop from anywhere:' : 'Start from anywhere:';
  if (hint.textContent !== text) hint.textContent = text;
  $('hint').classList.toggle('is-warn', !stats || (!recording() && !full && !req));
}

// ---------- live block ----------
function tabCounts() {
  const t = stats && stats.tabs;
  if (t && typeof t === 'object') return { total: t.total || 0, captured: t.captured || 0, frozen: (t.frozen || 0) + (t.discarded || 0), f: t.frozen || 0, d: t.discarded || 0 };
  return { total: +t || 0, captured: +t || 0, frozen: 0 };
}

function renderLive() {
  const box = $('live');
  box.classList.toggle('hidden', !recording());
  if (!recording()) return;
  const el = $('readout');
  const t = tabCounts();
  const steps = stats.steps || 0;
  const stored = stats.bytesStored != null ? stats.bytesStored : (stats.session && stats.session.bytesStored) || 0;
  const raw = stats.bytesRaw != null ? stats.bytesRaw : stored;
  const cells = [
    ['Tabs', '<span>' + t.captured + '</span><small>/ ' + t.total + '</small>', t.captured + ' of ' + t.total + ' tabs in this recording captured so far', ''],
    ['Asleep', icon('snowflake', 14) + '<span>' + t.frozen + '</span>', 'Tabs the browser put to sleep to save memory (' + ([t.f ? t.f + ' frozen' : '', t.d ? t.d + ' discarded' : ''].filter(Boolean).join(', ') || 'none') + '). What they recorded before is kept.', t.frozen ? '' : 'is-zero'],
    ['Steps', '<span>' + steps.toLocaleString() + '</span>', 'Clicks, typing and page changes logged', ''],
    ['On disk', '<span>' + esc(fmtBytes(Math.round(diskScaleNow * liveDiskBytes({ bytesStored: stored, chunkCount: stats.chunkCount || 0, steps, tabs: { total: t.total } })) + screenBytes())) + '</span>', 'Estimate of the space this recording takes on disk. ' + fmtBytes(stored) + ' compressed, ' + (raw / 1048576).toFixed(1) + ' MB raw' + (screens.length ? ', plus ' + fmtBytes(screenBytes()) + ' of screen video' : ''), ''],
  ];
  if (el.querySelectorAll('.pp-cell').length !== cells.length) {
    el.innerHTML = '<dl style="display:contents">' + cells.map(([k]) => '<div class="pp-cell" tabindex="0"><dt>' + k + '</dt><dd></dd></div>').join('') + '</dl>';
  }
  el.querySelectorAll('.pp-cell').forEach((c, i) => {
    const [, v, tip, cls] = cells[i];
    c.className = 'pp-cell ' + cls;
    if (c.dataset.tip !== tip) c.dataset.tip = tip;
    const dd = c.querySelector('dd');
    if (dd.innerHTML !== v) dd.innerHTML = v;
  });
  renderThisTab();
}

const screenBytes = () => screens.reduce((a, l) => a + (l.bytes || 0), 0);

async function openScreens() {
  const r = await send({ cmd: 'screen.open' });
  acceptActionResult(r);
}

function renderThisTab() {
  const el = $('thistab');
  const scope = normalizeScope(stats.state.scope, stats.state.windowId);
  const label = scopeLabel(scope, scope.tabIds.length);
  const uncaptured = stats.tabs?.uncaptured || 0;
  const live = screens.filter((l) => l.state === 'live');
  const types = [...new Set(live.map((l) => screenSourceType(l.surface)))];
  const describe = (l) => {
    const type = screenSourceType(l.surface);
    return l.label && l.label !== type ? type + ': ' + redactPlain(l.label, {}) : type;
  };
  const summaries = screens.map((l) => describe(l) + (l.state === 'live' ? '' : ' (ended)'));
  const chip = types.length ? types.join(' · ') : 'Video sources';
  const sourceIcon = types.length > 1 ? '' : icon(live[0]?.surface === 'window' ? 'app-window' : 'monitor', 14);
  const accessibleName = chip + '. Open capture window. ' +
    (live.length ? live.length + (live.length === 1 ? ' live source: ' : ' live sources: ') + live.map(describe).join('; ') : 'No live sources.');
  const scr = screens.length
    ? '<button type="button" class="pp-scrlink' + (live.length ? ' is-live' : '') + '" id="screen-show" aria-label="' + esc(accessibleName) + '" data-tip="' + esc(summaries.join('\n') + '\n' + fmtBytes(screenBytes()) + ' · Open the capture window to add, mark or stop.') + '" data-tip-pos="bottom">' + sourceIcon + esc(chip) + '</button>'
    : '<button type="button" class="pp-scrlink" id="screen-add" data-tip="Open the capture window to choose App window or Entire screen." data-tip-pos="bottom">' + icon('plus', 14) + 'Screen or app</button>';
  const scopeLine = '<div class="pp-scopeline">' + icon('layers', 14) + '<span>Recording <b>' + esc(label) + '</b>' +
    (stats.state.startedBy ? ' · Started by an agent' : '') +
    (scope.removed.length ? ' · ' + scope.removed.length + ' removed' : '') +
    (uncaptured ? ' · ' + tabWords(uncaptured) + ' not captured' : '') + '</span>' + scr + '</div>';
  let row;
  if (!tab || !recordable(tab)) {
    row = '<div class="pp-tabrow">' + favHtml(null, '?') + '<span class="txt"><b>This tab</b><small>Browser pages are never recorded</small></span></div>';
  } else {
    const on = inScope(scope, tab, tab.id);
    const name = tab.title || siteName(tab.url);
    row = '<div class="pp-tabrow" data-tab="' + tab.id + '">' + favImg(tab) + '<span class="txt"><b' + titleAttr(name) + '>' + redactHtml(name, {}) + '</b><small>' + (excluded(tab) ? 'Never recorded on this site' : on ? 'In this recording' : 'Not in this recording') + '</small></span>' +
      (excluded(tab) ? '' : '<button type="button" class="btn btn-sm" id="tab-scope" data-on="' + on + '"' + (busy ? ' disabled' : '') + '>' + icon(on ? 'minus' : 'plus', 14) + (on ? 'Remove tab' : 'Add tab') + '</button>') + '</div>';
  }
  const html = scopeLine + row;
  if (el.dataset.sig === html) return;
  el.dataset.sig = html;
  el.innerHTML = html;
  wireFavFallback(el);
  const sa = $('screen-add'); if (sa) sa.addEventListener('click', openScreens);
  const ss = $('screen-show'); if (ss) ss.addEventListener('click', openScreens);
  const b = $('tab-scope');
  if (b) b.addEventListener('click', async () => {
    if (busy) return;
    busy = true; b.disabled = true;
    const r = await send({ cmd: b.dataset.on === 'true' ? 'scope.remove' : 'scope.add', tabId: tab.id, via: 'popup' });
    busy = false;
    acceptActionResult(r);
    await refresh();
    const nb = $('tab-scope'); if (nb) { nb.disabled = busy; nb.focus(); }
  });
}

function acceptActionResult(r) {
  actionError = r?.code === 'no-eligible-tabs'
    ? 'Choose at least one tab that can be recorded, or pick another scope.'
    : r?.error || (r?.ok === false ? 'Action failed. Try again.' : '');
  renderError();
  return !actionError;
}

// ---------- recent ----------
function renderRecent() {
  const block = $('recent-block');
  const show = !storageFull() && !!recent;
  block.classList.toggle('hidden', !show);
  if (!show) return;
  const list = recent.recent || [];
  const live = recording() || !!recent.recording;
  const html = list.length ? list.map((s) => {
    const name = String(s.name || '').trim();
    const shown = (s.autoName ? name.replace(/\s+·\s+[^·]*\d[^·]*$/, '') : name) || 'Untitled recording';
    const { durationMs: dur } = recordingTime(s);
    const hosts = s.hosts?.length ? s.hosts : [null];
    const date = fmtDate(s.startedAt);
    const tabs = s.tabCount ? tabWords(s.tabCount) : '';
    const meta = [date, dur > 0 ? fmtTime(dur) : '', tabs].filter(Boolean).join(' · ');
    return '<li class="pp-rr" data-rid="' + esc(s.id) + '"><button type="button" class="pp-ri" data-id="' + esc(s.id) + '" aria-label="Open ' + esc(redactPlain(shown, {})) + ', ' + esc(meta) + '">' +
      '<b class="pp-ri-name"' + titleAttr(shown) + '>' + redactHtml(shown, {}) + '</b>' +
      '<span class="pp-ri-meta" title="' + esc(meta) + '">' + esc(date) + (dur > 0 ? ' · <span class="mono">' + esc(fmtTime(dur)) + '</span>' : '') + (tabs ? ' · ' + esc(tabs) : '') + '</span>' +
      '<span class="pp-ri-fav" aria-hidden="true">' + faviconRow(hosts, Math.max(s.tabCount || 0, hosts.length), (h) => favHtml(h, shown)) + '</span>' +
      '<span class="qa-status" aria-hidden="true"></span>' +
      icon('chevron-right', 16) + '</button>' + (live ? '' : quickActionsHtml(s, null, { icon, esc, cls: 'pp-quick', compact: true, name: redactPlain(shown, {}) })) + '</li>';
  }).join('') : '<li class="pp-none">No recordings yet. Record, then find them here and in Studio.</li>';
  $('recent-note').classList.toggle('hidden', live || !list.length);
  const box = $('recent');
  if (box.dataset.sig === html) return;
  box.dataset.sig = html;
  box.innerHTML = html;
  box.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => openStudio({ sessionId: b.dataset.id })));
  box.querySelectorAll('[data-act="quick-video"]').forEach((b) => b.addEventListener('click', () => openPage(exportVideoPath(b.closest('[data-rid]').dataset.rid))));
  box.querySelectorAll('[data-act="quick-sop"]').forEach((b) => b.addEventListener('click', () => {
    const row = b.closest('[data-rid]');
    runCopySop(b, row.dataset.rid, (text, kind) => quickStatus(row, text, kind));
  }));
}

// The recent list's Copy SOP answer (the panel has no toasts): shown in place of the row's date line for a moment,
// so the row keeps its height, and announced through the list's live region.
function quickStatus(row, text, kind) {
  const el = row.querySelector('.qa-status');
  const warn = kind === 'triangle-alert';
  clearTimeout(row.qaStatusTimer);
  el.classList.toggle('is-warn', warn);
  el.textContent = text;
  el.title = text;
  row.classList.add('has-status');
  $('recent-live').textContent = text;
  row.qaStatusTimer = setTimeout(() => { row.classList.remove('has-status'); el.textContent = ''; el.removeAttribute('title'); }, warn ? 8000 : 3000);
}

function favHtml(h, fallbackName) {
  if (h && h.favicon && /^data:image\//.test(h.favicon)) return '<img class="pp-fav" alt="" src="' + esc(h.favicon) + '">';
  const name = (h && (h.name || h.host)) || fallbackName || '?';
  return '<span class="fav-mono pp-fav" aria-hidden="true" style="background:' + monoColor(name) + '">' + esc(monoInitials(name)) + '</span>';
}

// ---------- this site ----------
function siteFavicon(url) {
  try {
    const u = new URL(chrome.runtime.getURL('/_favicon/'));
    u.searchParams.set('pageUrl', new URL(url).origin + '/'); // the origin is enough for a favicon; paths can hold handles and tokens
    u.searchParams.set('size', '32');
    return u.toString();
  } catch (e) { return ''; }
}

function renderSite() {
  const el = $('site');
  const hide = !$('suggest').classList.contains('hidden') || !$('undo').classList.contains('hidden');
  el.classList.toggle('hidden', hide);
  const url = tab && tab.url || '';
  let html;
  if (!/^https?:/i.test(url)) {
    html = '<div class="pp-site-note">' + icon('info', 16) + '<span>Browser and extension pages are never recorded as page lanes. Open a website to set rules for it.</span></div>';
    if (el.dataset.sig !== html) { el.innerHTML = html; el.dataset.sig = html; }
    return;
  }
  const host = hostOf(url);
  const name = siteName(url);
  const fav = tab.favIconUrl ? siteFavicon(url) : '';
  const id = '<div class="pp-site-id">' +
    (fav ? '<img class="pp-fav" alt="" src="' + esc(fav) + '" data-mono="' + esc(redactPlain(name, {})) + '">' : favHtml(null, name)) +
    '<div class="txt"><b' + titleAttr(name) + '>' + redactHtml(name, {}) + '</b><span class="mono"' + titleAttr(host) + '>' + redactHtml(host, {}) + '</span></div>';
  const by = P.excludedBy(url, settings);
  if (by) {
    const own = settings.exclusions.some((p) => P.normalizePattern(p) === by);
    const pack = !own && P.PRESETS.find((x) => settings.presets.includes(x.id) && x.patterns.includes(by));
    html = id + '</div><div class="pp-site-note">' + icon('ban', 16) + '<span>Never recorded here' +
      (pack ? ', part of <b>' + esc(pack.name) + '</b>. ' : ' (matches <span class="mono">' + esc(by) + '</span>). ') +
      (own ? '<button type="button" class="pp-linkbtn" id="site-undo">Record this site again</button>' : '<button type="button" class="pp-linkbtn" id="site-manage">Manage</button>') +
      '</span></div>';
  } else {
    const globalStrict = !!settings.strictPrivacy;
    const strictHere = P.strictFor(url, settings);
    html = id + '<button type="button" class="btn btn-sm" id="site-exclude" data-tip="Never record ' + esc(redactPlain(host, {})) + '" data-tip-pos="top">' + icon('ban', 14) + 'Never record</button></div>' +
      '<label class="pp-inline pp-site-strict"' + (globalStrict ? ' data-tip="Strict privacy is on for every site" data-tip-pos="top"' : '') + '><span>Always strict on this site</span><span class="switch"><input type="checkbox" id="site-strict" role="switch"' +
      (strictHere ? ' checked' : '') + (globalStrict ? ' disabled' : '') + '><span class="track"></span></span></label>';
  }
  if (el.dataset.sig === html) return;
  el.dataset.sig = html;
  el.innerHTML = html;
  const u = $('site-undo');
  if (u) u.addEventListener('click', () => saveSettings((s) => { s.exclusions = s.exclusions.filter((p) => P.normalizePattern(p) !== by); }));
  const m = $('site-manage');
  if (m) m.addEventListener('click', () => openPage('settings.html#exclusions'));
  const ex = $('site-exclude');
  if (ex) ex.addEventListener('click', async () => {
    const r = await send({ cmd: 'site.exclude', url });
    if (r && !r.error && r.exclusions) settings = P.withDefaults(r);
    else if (r && r.error) await saveSettings((s) => { const n = P.normalizePattern(host); if (n && !s.exclusions.includes(n)) s.exclusions.push(n); });
    render();
  });
  const st = $('site-strict');
  if (st) st.addEventListener('change', async (e) => {
    const on = e.target.checked;
    const r = await send({ cmd: 'site.strict', url, on });
    if (r && !r.error && r.strictSites) settings = P.withDefaults(r);
    else if (r && r.error) await saveSettings((s) => {
      const n = P.normalizePattern(host);
      s.strictSites = s.strictSites.filter((p) => P.normalizePattern(p) !== n);
      if (on && n) s.strictSites.push(n);
    });
    render();
  });
  wireFavFallback(el);
}

function wireFavFallback(root) {
  root.querySelectorAll('img[data-mono]').forEach((img) => img.addEventListener('error', () => {
    img.insertAdjacentHTML('afterend', favHtml(null, img.dataset.mono));
    img.remove();
  }, { once: true }));
}

// ---------- suggestion ----------
// Offered only while a site from the banking pack is open in some tab, where the choice means something.
function bankOpen() {
  const pack = P.PRESETS.find((p) => p.id === 'banking');
  return !!pack && allTabs().some((t) => t.url && pack.patterns.some((p) => P.patternMatches(p, t.url)));
}
function renderSuggest() {
  const el = $('suggest');
  const pack = P.PRESETS.find((p) => p.id === 'banking');
  if (!pack || settings.suggestedPresets || settings.presets.includes('banking') || !bankOpen() || recording() || document.body.classList.contains('is-picking')) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  if (!el.classList.contains('hidden')) return;
  el.classList.remove('hidden');
  el.innerHTML = '<div class="pp-sug">' + icon('shield-check', 16) +
    '<b>Skip banking sites?</b><div class="row"><button type="button" class="btn btn-sm btn-primary" id="sug-on">Turn on</button><button type="button" class="btn btn-sm btn-ghost" id="sug-no">Not now</button></div>' +
    '<p>' + esc(pack.name) + ': never record ' + pack.patterns.length + ' sites such as PayPal, Wise and Chase.</p></div>';
  $('sug-on').addEventListener('click', () => saveSettings((s) => { if (!s.presets.includes('banking')) s.presets.push('banking'); s.suggestedPresets = true; }));
  $('sug-no').addEventListener('click', () => saveSettings((s) => { s.suggestedPresets = true; }));
}

// ---------- options (footer) ----------
function renderOptions() {
  document.querySelectorAll('#quality button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.q === settings.quality)));
  document.querySelectorAll('input[data-key]').forEach((inp) => { inp.checked = !!settings[inp.dataset.key]; });
}
$('quality').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-q]');
  if (b) saveSettings((s) => { s.quality = b.dataset.q; });
});
document.querySelectorAll('input[data-key]').forEach((inp) => inp.addEventListener('change', () => saveSettings((s) => { s[inp.dataset.key] = inp.checked; })));

function render() {
  renderState();
  renderError();
  renderUndo();
  renderHealthBlock($('health'), recording() ? health : null);
  renderAgents();
  renderScope();
  renderLive();
  renderActions();
  renderSuggest();
  renderSite();
  renderRecent();
  renderOptions();
  fit();
}

function fit() {
  const body = document.body;
  body.style.height = '';
  if (body.classList.contains('is-picking') || !$('agents-block').classList.contains('hidden')) {
    const main = $('main');
    const overflows = () => main.scrollHeight > main.clientHeight + 1;
    if (overflows()) stretchToFrame();
    if (overflows()) $('site').classList.add('hidden');
    if (overflows()) $('recent-block').classList.add('hidden');
  }
  if (body.classList.contains('is-stretched')) return;
  const h = body.getBoundingClientRect().height;
  const dpr = window.devicePixelRatio;
  if (!h || h >= 600 || (Number.isInteger(dpr) && Number.isInteger(h))) return;
  // Chrome can floor the popup to a device pixel. Round up to one that also leaves scrollHeight and innerHeight
  // reporting the same CSS pixel, with a small guard for subpixel layout rounding.
  let css = Math.ceil(h - 0.02);
  const deviceRounded = (n) => Math.ceil(n * dpr - 0.0001) / dpr;
  while (css < 600 && deviceRounded(css) - css > 0.45) css++;
  body.style.height = Math.min(600, deviceRounded(css) + 0.04) + 'px';
}
// The page is in a frame taller than its content (not a toolbar popup, which Chrome sizes to the content).
function stretchToFrame() {
  const body = document.body;
  if (body.classList.contains('is-stretched')) return true;
  if (innerHeight <= body.getBoundingClientRect().height + 2) return false;
  body.classList.add('is-stretched');
  return true;
}

let stretchTimer = 0;
function checkStretch() {
  clearTimeout(stretchTimer);
  stretchTimer = setTimeout(() => {
    if (!stretchToFrame()) return;
    renderSite();
    renderRecent();
    fit();
    document.querySelector('#picker input:focus-visible')?.scrollIntoView({ block: 'nearest' });
  }, 300);
}
window.addEventListener('resize', checkStretch);

// ---------- agent recordings ----------
// Recordings agents started with a session key run beside the person's own. Each is listed with its health, and
// the person can stop any of them here; it is then saved like any other recording.
function renderAgents() {
  const rows = agentRows(agents, Date.now());
  for (const id of [...stoppingAgents]) if (!rows.some((r) => r.sessionId === id)) stoppingAgents.delete(id);
  $('agents-block').classList.toggle('hidden', !rows.length);
  renderAgentRows($('agents'), rows, { busy: stoppingAgents });
}
$('agents').addEventListener('click', async (e) => {
  const sh = e.target.closest('button[data-share]');
  if (sh && !stoppingAgents.has(sh.dataset.share)) {
    stoppingAgents.add(sh.dataset.share);
    renderAgents();
    await send({ cmd: 'agents.share', sessionId: sh.dataset.share, on: sh.getAttribute('aria-pressed') !== 'true' });
    stoppingAgents.delete(sh.dataset.share);
    await refresh(true);
    return;
  }
  const b = e.target.closest('button[data-stop]');
  if (!b || stoppingAgents.has(b.dataset.stop)) return;
  stoppingAgents.add(b.dataset.stop);
  renderAgents();
  const r = await send({ cmd: 'agents.stop', sessionId: b.dataset.stop });
  if (r?.error) stoppingAgents.delete(b.dataset.stop);
  await refresh(true);
});

// ---------- actions ----------
document.addEventListener('click', async e => {
  const button = e.target.closest('button[data-watch]');
  const id = button?.dataset.watch;
  if (!id || button.disabled) return;
  button.disabled = true;
  try {
    const url = chrome.runtime.getURL('live.html?session=' + encodeURIComponent(id));
    await chrome.tabs.create({ url, active: false });
    button.textContent = 'Tab opened';
    $('recent-live').textContent = 'Live Studio opened in a background tab.';
    setTimeout(() => { button.textContent = 'Watch live'; button.disabled = false; }, 2400);
  } catch {
    button.disabled = false;
    acceptActionResult({ error: 'Could not open live Studio. Try again.' });
  }
});
$('anyway').addEventListener('click', () => startStop());
$('toggle').addEventListener('click', () => {
  if (storageFull()) openPage('settings.html#storage');
  else startStop();
});
$('studio').addEventListener('click', () => openStudio());

async function startStop() {
  if (busy || !stats) return;
  const wasRecording = recording();
  const req = wasRecording ? null : scopeRequest();
  if (!wasRecording && !req) return;
  busy = true; renderActions();
  const r = wasRecording ? await send({ cmd: 'stop', via: 'popup' }) : await send({ cmd: 'start', scope: req, via: 'popup' });
  busy = false;
  if (acceptActionResult(r)) {
    if (!wasRecording && settings.recordScreen) { await openScreens(); return; }
    pickerOpen = false;
  } else if (r?.code === 'no-eligible-tabs') {
    pickerOpen = settings.recordScope === 'tabs';
    await loadWindows();
  }
  await refresh(true);
}

async function loadWindows() {
  try {
    windows = (await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })) || [];
  } catch (e) {
    try { const ts = await chrome.tabs.query({}); const by = new Map(); for (const t of ts) { if (!by.has(t.windowId)) by.set(t.windowId, { id: t.windowId, tabs: [] }); by.get(t.windowId).tabs.push(t); } windows = [...by.values()]; } catch (e2) { windows = []; }
  }
}

let recentAt = 0;
async function refresh(forceRecent) {
  const r = await send({ cmd: 'stats' });
  stats = r?.state && !r.error ? r : null;
  statsReady = true;
  if (recording()) { const l = await send({ cmd: 'screen.list' }); screens = l && Array.isArray(l.lanes) ? l.lanes : []; } else screens = [];
  health = recording() ? await send({ cmd: 'health' }) : null;
  agents = await send({ cmd: 'agents.live' });
  if (agents?.recordings?.length && chrome.storage.session) {
    const labels = await chrome.storage.session.get(agents.recordings.map(r => 'asideChoice:' + r.sessionId)).catch(() => ({}));
    for (const r of agents.recordings) {
      const number = labels['asideChoice:' + r.sessionId];
      if (r.agent === 'aside' && Number.isSafeInteger(number)) r.agent = `Aside task ${number}`;
    }
  }
  // the recent list is read on open, after Start/Stop/Undo and every 5 s, so it never goes stale
  if (forceRecent || !recent || Date.now() - recentAt > 5000) {
    const list = await send({ cmd: 'recent', limit: 3 });
    if (list && !list.error && Array.isArray(list.recent)) { recent = list; recentAt = Date.now(); }
  }
  render();
}

async function currentTab() {
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'], populate: true });
    const t = w && w.tabs && w.tabs.find((x) => x.active);
    if (t) return t;
  } catch (e) { /* fall through */ }
  try {
    const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return t || null;
  } catch (e) { return null; }
}

function tick() {
  if (recording() && $('timer')) $('timer').textContent = fmtTime(elapsed());
  renderUndo();
}

function popupProof() {
  return new Promise(resolve => {
    const port = chrome.runtime.connectNative(HOST_NAME);
    const timer = setTimeout(() => { port.disconnect(); resolve(null); }, 4000);
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      clearTimeout(timer);
      resolve(null);
    });
    port.onMessage.addListener(m => {
      if (m.type !== 'window-parent') return;
      clearTimeout(timer);
      setTimeout(() => port.disconnect(), 15000);
      resolve(m.proof);
    });
    port.postMessage({ type: 'window-parent' });
  }).catch(() => null);
}

async function taskChoices() {
  if (!chrome.extension.getViews({ type: 'popup' }).includes(window)) return;
  const { id: windowId } = await chrome.windows.getCurrent();
  const send = (action, token, proof) => chrome.runtime.sendMessage({ cmd: 'agent', choice: { action, windowId, token, proof } });
  const choices = (await send('list'))?.result?.choices;
  if (!choices?.length) return;
  document.body.classList.add('is-choosing');
  $('task-choices').classList.remove('hidden');
  $('state').textContent = 'Task requests';
  $('panel-controls').addEventListener('click', () => {
    document.body.classList.remove('is-choosing');
    $('task-choices').classList.add('hidden');
    initPanel();
  });
  if (choices.some(c => c.video)) {
    $('choice-note').textContent = 'Match the number shown in Aside. Only tasks waiting in this window appear here. With window video, Offview also films this browser window: everything visible in it, including what you type.';
  }
  for (const { number, token, video, windowOnly } of choices) {
    const row = document.createElement('li');
    row.className = 'pp-agent-head';
    for (const action of ['record', 'cancel']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = action === 'record' ? 'btn btn-primary' : 'btn btn-ghost';
      if (action === 'record') button.disabled = !!$('upgrade-notice');
      button.textContent = action === 'record' ? `Record task ${number}${video ? ' with window video' : ''}` : 'Cancel';
      if (windowOnly) button.textContent = action === 'record' ? `Record window for task ${number}` : 'Pages only';
      if (action === 'cancel') button.setAttribute('aria-label', `Cancel task ${number}`);
      button.addEventListener('click', async event => {
        if (!event.isTrusted || !navigator.userActivation.isActive) return;
        for (const b of row.children) b.disabled = true;
        if (video && action === 'record') button.textContent = 'Keep open while checking…';
        const proof = video && action === 'record' ? await popupProof() : null;
        const response = (await chrome.windows.getCurrent()).id === windowId && await send(action, token, proof).catch(() => null);
        row.setAttribute('role', 'status');
        row.textContent = !response?.ok ? `Task ${number} unavailable. Check its status in Aside.`
          : response.result.windowOnly ? response.result.verified ? `Window verified for task ${number}.` : `Task ${number} continues without verified window video.`
          : response.result.verified === false ? `Recording task ${number}. Window video not verified.`
          : response.result.cancelled ? `Task ${number} cancelled.` : `Recording task ${number}.`;
        fit();
      });
      row.append(button);
    }
    $('choice-list').append(row);
  }
  document.body.classList.add('is-ready');
  return true;
}

async function init() {
  $('brand').innerHTML = BRAND_MARK + '<span>Offview</span>';
  await mountUpgradeNotice($('upgrade'), { onChange: pending => {
    for (const button of $('choice-list').querySelectorAll('.btn-primary')) button.disabled = pending;
    if (document.body.classList.contains('is-ready')) { checkStretch(); fit(); }
  } });
  if (!await taskChoices().catch(() => false)) await initPanel();
}

async function initPanel() {
  mountFilmQuestion($('film'), { onChange: fit }).catch(() => {});
  mountShareControl($('window-recorder'), $('window-recorder-state'), true).then(fit);
  mountExportJobs($('exports-block'), $('exports'), { max: 2 }).then(fit);
  $('studio').insertAdjacentHTML('afterbegin', icon('library', 16));
  $('go-settings').innerHTML = icon('settings', 16);
  $('go-settings').addEventListener('click', () => openStudio({ page: 'settings' }));
  $('screen-opt').addEventListener('click', () => saveSettings((x) => { x.recordScreen = !x.recordScreen; }));
  applyShortcut();
  mountSafeNotice($('safe'), { open: (id) => openStudio({ sessionId: id }), onChange: () => { if (document.body.classList.contains('is-ready')) { checkStretch(); fit(); } }, afterDismiss: () => $('toggle').focus() });
  await loadSettings();
  renderOptions();
  let savedSelection = false;
  try {
    const got = chrome.storage.session ? await chrome.storage.session.get('abxScopeTabs') : {};
    if (Array.isArray(got?.abxScopeTabs)) {
      savedSelection = true;
      for (const id of got.abxScopeTabs) chosen.add(Number(id));
    }
  } catch (e) { /* not available */ }
  [tab] = await Promise.all([currentTab(), loadWindows()]);
  const open = new Set(allTabs().map((t) => t.id));
  chosen = new Set([...chosen].filter((id) => open.has(id)));
  if (!savedSelection && eligible(tab)) chosen.add(tab.id);
  await loadAlso().catch(() => {});
  await refresh(true);
  document.body.classList.add('is-ready');
  checkStretch();
  // a round is left out while the one before is still waiting for its answers: a slow worker is not asked faster than
  // it answers. A round that has no answer after ten seconds no longer holds the next one back.
  let refreshing = 0;
  setInterval(() => {
    if (Date.now() - refreshing < 10000) return;
    const began = refreshing = Date.now();
    refresh().catch(() => {}).finally(() => { if (refreshing === began) refreshing = 0; });
  }, 1000);
  setInterval(tick, 250);
  setInterval(() => Promise.all([loadWindows(), recording() ? null : loadAlso().catch(() => {})]).then(() => {
    if (!recording()) { renderScope(); renderActions(); fit(); }
  }), 3000);
  chrome.runtime.onMessage.addListener((m) => { if (m?.screenChanged) void loadAlso().catch(() => {}); });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.abxAgentBridge) void loadAlso().catch(() => {});
    if (area !== 'local' || !changes[P.SETTINGS_KEY]) return;
    settingsChanged(changes[P.SETTINGS_KEY].newValue);
  });
}

init();
void workerMissing().then(missing => {
  if (!missing) return;
  noWorker = statsReady = true;
  document.body.classList.add('is-ready');
  render();
});
