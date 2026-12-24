// Offview library: the home page. Session cards, search, rename, keep, trim, export, delete, import.
import { icon } from './ui/icons.js';
import { BRAND_MARK } from './ui/brand.js';
import { mountShell } from './ui/shell.js';
import { fmtTime, fmtBytes, fmtDate, monoColor, monoInitials, esc, neutralFileBase } from './core/format.js';
import { installCheatsheet, openCheatsheet, isTyping, GLOBAL_SHORTCUTS, LIBRARY_SHORTCUTS } from './ui/cheatsheet.js';
import { installDiag } from './ui/diag-client.js';
import { recordingBytes, liveDiskBytes, diskScale } from './core/storage.js';
import { recordingFiles } from './ui/storage-files.js';
import { applyShortcut } from './ui/shortcut.js';
import { mountExportJobs } from './ui/export-jobs.js';
// On-disk sizes: the per-session model, scaled so the recordings add up to what the browser really uses.
let scale = 1;
let files = new Map();
const sz = (s) => Math.round(recordingBytes(s, files.get(s.id)) * scale);
// The browser's two ways of putting a tab to sleep, named the same everywhere (library, popup, viewer).
const sleepWords = (f, d) => [f ? f + ' frozen' : '', d ? d + ' discarded' : ''].filter(Boolean).join(' · ');
import { redactHtml, redactPlain } from './ui/mask.js';
import { exportVideoPath, quickActions, copyRecordingSop } from './ui/quick-actions.js';
import { cardSummary, activityBins, scrubIndex } from './core/library-card.js';
import { displayName, groupOf } from './core/library-search.js';
import { librarySearch } from './ui/library-search.js';
import { createPosters } from './ui/library-posters.js';
import { mountSafeNotice, marksHtml } from './ui/safe-notice.js';
import { RELOAD_TEXT, RELOAD_TITLE, openExtensionsPage, workerMissing } from './ui/worker-missing.js';
import { mountUpgradeNotice } from './ui/upgrade-notice.js';
import { get, openDB } from './db.js';
import { recordingTime } from './core/summary.js';
import { UNFINISHED } from './core/password-cleaning.js';
import { isSample, welcomeHtml, ensureSample, copyAgentLine } from './ui/welcome.js';

installDiag('library');

const $ = (id) => document.getElementById(id);
const search = librarySearch($('content'));
const WELCOME_KEY = 'abx.welcome';

let sessions = null;     // null = loading
let loadError = '';
let noWorker = false;
const workerCheck = workerMissing();
let stats = null;
let query = '';
let menuFor = null;
let renaming = null;
let highlight = null;
// Poster frames only where the recordings are (the extension); a page outside it keeps the activity strip.
const posters = createPosters({ enabled: location.protocol === 'chrome-extension:', onUpdate: (e, kind) => posterUpdate(e, kind) });
// Pictures follow the person's privacy settings: a change (a site made private, a blur term added) repaints them all.
if (posters.enabled) {
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.abxSettings) { search.reset(); posters.reset(); render(); }
  });
  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.cmd !== 'library.changed') return;
    search.reset();
    if (query) render();
    if (msg.id) refreshRecording(msg.id).catch(() => load());
  });
}

async function send(msg) {
  try {
    const r = await chrome.runtime.sendMessage(msg);
    return r == null ? { error: 'No response from Offview' } : r;
  } catch (e) { return { error: String(e && e.message || e) }; }
}

// ---------- toasts ----------
function toast(text, iconName = 'check') {
  const box = $('toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = icon(iconName, 16) + '<span>' + esc(text) + '</span>';
  box.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

// ---------- helpers ----------
// Names and sites shown here go through the same detectors as the viewer's blur. The library has no Reveal:
// a detected email, phone, key or id in a recording name is always a bar (HTML) or a placeholder (attributes).
const nameHtml = (t) => redactHtml(t, {});
const nameAttr = (t) => esc(redactPlain(t, {}));
const activeId = () => (stats && stats.state && stats.state.recording && stats.state.sessionId) || null;

function favHtml(h) {
  const name = (h && (h.name || h.host)) || '?';
  if (h && h.favicon && /^data:image\//.test(h.favicon)) return '<img class="fav" alt="" title="' + nameAttr(name) + '" src="' + esc(h.favicon) + '">';
  return '<span class="fav-mono" title="' + nameAttr(name) + '" style="background:' + monoColor(name) + '">' + esc(monoInitials(name)) + '</span>';
}

const GROUPS = ['Today', 'Yesterday', 'This week', 'Earlier'];

// ---------- activity strip (the card's picture when no poster can be painted) ----------
function stripHtml(s, sum) {
  const bins = activityBins(s);
  if (sum.activity.kind !== 'peak') {
    return '<div class="sc-act sc-act-flat"><div class="sc-bars" aria-hidden="true">' + '<i class="zero"></i>'.repeat(48) + '</div>' +
      '<div class="sc-axis" aria-hidden="true"><span>0:00</span><span class="sc-note">' + esc(sum.activity.label) + '</span><span>' + sum.duration + '</span></div></div>';
  }
  const max = Math.max(...bins);
  const hot = new Set(bins.map((v, i) => [v, i]).filter(([v]) => v > 0).sort((a, b) => b[0] - a[0]).slice(0, 3).filter(([v]) => v >= max * 0.5).map(([, i]) => i));
  const bars = bins.map((v, i) => v <= 0 ? '<i class="zero"></i>'
    : '<i' + (hot.has(i) ? ' class="hot"' : '') + ' style="--h:' + Math.max(8, Math.round(Math.sqrt(v / max) * 100)) + '%"></i>').join('');
  return '<div class="sc-act" role="img" aria-label="Activity over ' + sum.duration + ', busiest around ' + sum.activity.at + '">' +
    '<div class="sc-bars">' + bars + '</div>' +
    '<div class="sc-axis" aria-hidden="true"><span class="sc-peak">' + esc(sum.activity.label) + '</span><span>' + sum.duration + '</span></div></div>';
}

// ---------- cards ----------
// The whole card is one link (the title's ::after covers it). The poster sits in .sc-media; Export video (placed
// over the poster, after the link in focus order) shows on hover or focus; everything else is in the ⋯ menu.
function cardHtml(s) {
  const hosts = Array.isArray(s.hosts) ? s.hosts : [];
  const shown = hosts.slice(0, 5);
  const frozen = (s.frozenTabs || 0) + (s.discardedTabs || 0);
  const name = displayName(s);
  const sum = cardSummary(s);
  const href = 'viewer.html?session=' + encodeURIComponent(s.id);
  const did = 'scd-' + esc(s.id);
  const p = posters.enabled ? posters.get(s) : null;
  const ready = !!(p && p.state === 'ready' && p.poster);
  const video = !s.damaged?.all && quickActions(s, activeId()).offer;
  const titleCell = renaming === s.id
    ? '<input class="input sc-rename" id="rename-input" value="' + esc(name) + '" aria-label="Recording name" maxlength="120">'
    : '<a class="sc-link" href="' + href + '" data-id="' + esc(s.id) + '" title="' + nameAttr(s.name || name) + '" aria-describedby="' + did + '">' + nameHtml(name) + '</a>';
  return '<article class="sc' + (highlight === s.id ? ' is-new' : '') + '" data-id="' + esc(s.id) + '"' + (p ? ' data-poster-key="' + esc(p.key) + '"' : '') + ' aria-label="' + nameAttr(name) + '">' +
    '<div class="sc-media' + (ready ? ' has-poster' : '') + '" data-poster="' + (p ? p.state : 'off') + '">' +
      stripHtml(s, sum) +
      '<img class="sc-poster" alt="" decoding="async"' + (ready ? ' src="' + esc(p.poster) + '"' : '') + '>' +
      '<span class="sc-scrub" aria-hidden="true"><i></i></span>' +
      '<span class="sc-dur" aria-hidden="true">' + sum.duration + '</span>' +
    '</div>' +
    '<div class="sc-body">' +
      '<div class="sc-top"><div class="sc-title">' + titleCell +
        '<div class="sc-meta">' + esc(fmtDate(s.startedAt)) +
          (s.keep ? '<span class="sc-kept" role="img" aria-label="Kept" data-tip="Kept: never auto-deleted">' + icon('bookmark', 12) + '</span>' : '') +
          (s.interrupted || s.damaged ? '<span class="sc-marks">' + marksHtml(s) + '</span>' : '') + '</div></div>' +
        (video ? '<button type="button" class="btn btn-sm sc-xv" data-act="quick-video" aria-label="Export video: ' + nameAttr(name) + '">' + icon('film', 14) + '<span>Export video</span></button>' : '') +
        '<div class="sc-tools">' +
          '<button type="button" class="btn btn-ghost btn-icon sc-more" data-act="menu" aria-haspopup="menu" aria-expanded="' + (menuFor === s.id) + '" aria-label="More actions for ' + nameAttr(name) + '">' + icon('ellipsis', 16) + '</button>' +
        '</div></div>' +
      '<div class="sc-foot">' +
        '<span class="sc-favs" aria-hidden="true">' + shown.map(favHtml).join('') + (hosts.length > 5 ? '<span class="sc-more-n">+' + (hosts.length - 5) + '</span>' : '') + '</span>' +
        '<span class="sc-tabs">' + esc(sum.counts || 'Nothing recorded') + '</span>' +
        (Array.isArray(s.screenLanes) && s.screenLanes.length ? '<span class="sc-tabs sc-screens" data-tip="' + esc(s.screenLanes.map((l) => l.label || 'Screen').join(', ') + ' · ' + fmtBytes(s.screenBytes || 0) + ' of screen video') + '">' + icon('monitor', 12) + s.screenLanes.length + (s.screenLanes.length === 1 ? ' screen' : ' screens') + '</span>' : '') +
        (frozen > 0 ? '<span class="badge badge-frozen" data-tip="Put to sleep by the browser to save memory">' + icon('snowflake', 12) + esc(sleepWords(s.frozenTabs || 0, s.discardedTabs || 0)) + '</span>' : '') +
        '<span class="sc-size" title="About ' + esc(fmtBytes(sz(s))) + ' on disk (estimate); ' + esc(fmtBytes(s.bytesStored || s.bytes || 0)) + ' of compressed recording' + (s.screenBytes ? ', ' + esc(fmtBytes(s.screenBytes)) + ' of screen video' : '') + '">' + esc(fmtBytes(sz(s))) + '</span>' +
      '</div>' +
    '</div>' +
    '<span class="sr-only" id="' + did + '">' + esc(sum.description + ', ' + fmtDate(s.startedAt) + ', ' + fmtBytes(sz(s)) + (s.keep ? ', kept' : '')) + '</span>' +
  '</article>';
}

function skeleton() {
  return '<div class="lb-head"><h1>Recordings</h1></div><section class="lb-group" aria-label="Loading"><div class="lb-grid">' +
    '<div class="card sk"><div class="skel"></div><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>'.repeat(3) + '</div></section>';
}

// One icon, one line, one button.
function emptyHtml() {
  return '<div class="empty-state lb-empty">' + BRAND_MARK +
    '<h2>No recordings yet</h2>' +
    '<p>Open the Offview control panel from the toolbar and press Record, or import a recording.</p>' +
    '<button type="button" class="btn btn-primary" data-act="import">' + icon('upload', 16) + 'Import a recording</button></div>';
}

function errorHtml() {
  if (noWorker) return '<div class="empty-state lb-empty" role="alert">' + icon('refresh-cw', 28) +
    '<h2>' + RELOAD_TITLE + '</h2><p>' + RELOAD_TEXT + '</p><button type="button" class="btn btn-primary" data-act="extensions">Open Extensions page</button></div>';
  return '<div class="empty-state lb-empty" role="alert">' + icon('database', 28) +
    '<h2>Could not open storage</h2><p>Offview could not read its recordings on this computer. Nothing has been deleted. If Retry does not help, restart the browser and open the library again.</p>' +
    (loadError ? '<span class="lb-detail">' + esc(loadError) + '</span>' : '') +
    '<button type="button" class="btn btn-primary" data-act="retry">' + icon('refresh-cw', 16) + 'Retry</button></div>';
}

function render() {
  if (renaming && $('rename-input')) return;
  const box = $('content');
  if (!query || !sessions || loadError) box.setAttribute('aria-busy', String(sessions === null && !loadError));
  const none = !!loadError || (Array.isArray(sessions) && !sessions.some((s) => s && s.id !== activeId()));
  $('q').disabled = none && !query;
  $('import').disabled = !!loadError;
  $('foot').classList.toggle('hidden', !!loadError);
  if (loadError) { box.innerHTML = errorHtml(); return; }
  if (sessions === null) { box.innerHTML = skeleton(); return; }
  const live = activeId();
  const list = sessions.filter((s) => s && s.id !== live);
  if (query) { search.show(query, list); posters.observe(box); return; }
  search.reset();
  if (!list.length) { box.innerHTML = live ? '' : emptyHtml(); applyShortcut(box); return; }
  let out = '<div class="lb-head"><h1>Recordings</h1><span class="subtle">' +
    list.length + (list.length === 1 ? ' recording' : ' recordings') + '</span>' +
    (list.filter(s => s.endedAt).length > 1 ? `<a class="btn lb-compare" href="compare.html">${icon('panel-left', 16)}Compare runs</a>` : '') + '</div>';
  const groups = new Map(GROUPS.map((g) => [g, []]));
  for (const s of list) groups.get(groupOf(s.startedAt)).push(s);
  for (const [g, items] of groups) {
    if (!items.length) continue;
    const gid = 'g-' + g.replace(/\s/g, '').toLowerCase();
    out += '<section class="lb-group" aria-labelledby="' + gid + '"><h2 id="' + gid + '">' + g + ' <span>' + items.length + '</span></h2>' +
      '<div class="lb-grid">' + items.map(cardHtml).join('') + '</div></section>';
  }
  const focused = document.activeElement;
  const card = focused?.closest('.sc')?.dataset.id;
  box.innerHTML = out;
  posters.observe(box);
  const ri = $('rename-input');
  if (ri) { ri.focus(); ri.select(); }
  else if (focused?.matches('.lb-compare')) box.querySelector('.lb-compare')?.focus({ preventScroll: true });
  else if (card) focusCard(card, focused.matches('.sc-more') ? '.sc-more' : focused.matches('.sc-xv') ? '.sc-xv' : '.sc-link');
}

// ---------- recording now ----------
function liveTime(startedAt) {
  const { durationMs } = recordingTime({ startedAt }, true);
  return durationMs == null ? '—' : fmtTime(durationMs);
}

function renderLive() {
  const box = $('live');
  const id = activeId();
  if (!id) { box.innerHTML = ''; return; }
  const s = stats.session || {};
  const t = stats.tabs && typeof stats.tabs === 'object' ? stats.tabs : { total: +stats.tabs || 0, captured: +stats.tabs || 0 };
  const frozen = (t.frozen || 0) + (t.discarded || 0);
  const started = stats.state.startedAt ?? s.startedAt;
  const html = '<section class="lb-live" aria-label="Recording now">' +
    '<div class="lb-live-id"><span class="badge badge-rec">REC</span><span class="lb-live-time" role="timer" id="live-time">' + liveTime(started) + '</span>' +
    '<div style="min-width:0"><b>' + nameHtml(displayName(s)) + '</b><span class="subtle">Started ' + esc(fmtDate(started)) + '</span></div></div>' +
    '<dl class="lb-live-stats">' +
      '<div><dt>Tabs</dt><dd>' + (t.captured || 0) + ' <small>/ ' + (t.total || 0) + '</small></dd></div>' +
      '<div><dt>Asleep</dt><dd title="' + esc(sleepWords(t.frozen || 0, t.discarded || 0) || 'None') + ' by the browser">' + icon('snowflake', 14) + frozen + '</dd></div>' +
      '<div><dt>Steps</dt><dd>' + (stats.steps || 0).toLocaleString() + '</dd></div>' +
      '<div><dt>On disk</dt><dd title="Estimate. ' + esc(fmtBytes(stats.bytesStored || 0)) + ' compressed, ' + ((stats.bytesRaw || 0) / 1048576).toFixed(1) + ' MB raw">' + esc(fmtBytes(Math.round(liveDiskBytes(stats) * scale))) + '</dd></div>' +
    '</dl>' +
    '<div class="lb-live-act"><a class="btn" href="viewer.html?session=' + encodeURIComponent(id) + '">' + icon('external-link', 16) + 'Open live session</a>' +
    '<button type="button" class="btn btn-rec" data-act="stop">' + icon('square', 16) + 'Stop</button></div></section>';
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const next = tpl.content.firstElementChild;
  const cur = box.firstElementChild;
  if (cur && cur.dataset.id === id) {
    const sync = (a, b) => { if (a.children.length !== b.children.length || !a.children.length) { if (a.innerHTML !== b.innerHTML) a.innerHTML = b.innerHTML; return; } [...a.children].forEach((c, i) => sync(c, b.children[i])); };
    sync(cur.querySelector('.lb-live-stats'), next.querySelector('.lb-live-stats'));
    sync(cur.querySelector('.lb-live-id'), next.querySelector('.lb-live-id'));
  } else {
    next.dataset.id = id;
    box.replaceChildren(next);
  }
}

// ---------- welcome ----------
// The full welcome until the first recording; after that it collapses into a one-line tip.
// The bundled sample is not the person's own recording: the welcome stays until they have made one.
const hasRecordings = () => Array.isArray(sessions) && sessions.some((s) => s && s.id !== activeId() && !isSample(s.id));
function renderWelcome() {
  const params = new URLSearchParams(location.search);
  try { if (params.get('welcome') === '1' && localStorage.getItem(WELCOME_KEY) !== 'dismissed') localStorage.setItem(WELCOME_KEY, 'show'); } catch (e) { /* storage blocked */ }
  let show = params.get('welcome') === '1';
  try { show = localStorage.getItem(WELCOME_KEY) === 'show'; } catch (e) { /* keep param */ }
  const box = $('welcome');
  if (!show || sessions === null) { box.innerHTML = ''; return; }
  const close = '<button type="button" class="btn btn-ghost btn-icon btn-sm lb-x" data-act="welcome-close" aria-label="Dismiss tip">' + icon('x', 16) + '</button>';
  if (hasRecordings()) {
    $('content').after(box);
    box.innerHTML = '<section class="lb-welcome is-tip" aria-label="Tip">' + icon('keyboard', 16) +
      '<p><b>Tip:</b> Record from the toolbar\'s control panel, or start and stop from any tab with</p><span class="lb-tip-key" data-shortcut></span>' + close + '</section>';
    applyShortcut(box);
    return;
  }
  $('live').before(box);
  box.innerHTML = welcomeHtml({ icon, close: close.replace('Dismiss tip', 'Dismiss welcome') });
  applyShortcut(box);
}

// ---------- footer ----------
async function renderFoot() {
  let r = await send({ cmd: 'storage' });
  if (!r || r.error || !r.quota) {
    try { const est = await navigator.storage.estimate(); r = { usage: est.usage || 0, quota: est.quota || 0 }; } catch (e) { r = null; }
  }
  const foot = $('foot');
  if (!r || r.error || !r.quota) { foot.innerHTML = '<a href="settings.html#storage">' + icon('hard-drive', 14) + 'Storage settings</a>'; return; }
  if (Array.isArray(sessions) && sessions.length) {
    const next = await recordingFiles(sessions.map((s) => s.id));
    const total = sessions.reduce((a, s) => a + recordingBytes(s, next.get(s.id)), 0);
    const k = diskScale(r.usage, total);
    const changed = Math.abs(k - scale) > 0.01 || [...next].some(([id, f]) => files.get(id)?.bytes !== f.bytes || files.get(id)?.moved !== f.moved) || next.size !== files.size;
    files = next; scale = k;
    if (changed) render();
  }
  const free = Math.max(0, r.quota - r.usage);
  foot.innerHTML = '<a href="settings.html#storage" aria-label="Storage: ' + esc(fmtBytes(free)) + ' free, Offview uses ' + esc(fmtBytes(r.usage)) + '. Open storage settings">' +
    icon('hard-drive', 14) + '<span>' + esc(fmtBytes(free)) + ' free · Offview uses ' + esc(fmtBytes(r.usage)) + '</span></a>';
}

// ---------- data ----------
async function refreshRecording(id) {
  const db = await openDB();
  let row;
  try { row = await get(db, 'sessions', id); }
  finally { db.close(); }
  if (!sessions) return;
  const i = sessions.findIndex(s => s.id === id);
  if (!row || row.discardedAt) {
    if (i < 0) return;
    sessions.splice(i, 1);
  } else if (i >= 0) sessions[i] = row;
  else {
    if (!row.endedAt) return;
    sessions.push(row);
    sessions.sort((a, b) => b.startedAt - a.startedAt);
  }
  if (menuFor === id) closeMenu(true);
  posters.keep(sessions);
  renderWelcome();
  if (!query) render();
  renderFoot();
}

async function load() {
  loadError = '';
  if (sessions === null) render();
  const [list, st] = await Promise.all([send({ cmd: 'sessions' }), send({ cmd: 'stats' })]);
  stats = st && !st.error ? st : null;
  if (!Array.isArray(list)) await workerCheck;
  if (!Array.isArray(list)) { loadError = (list && list.error) || 'Unexpected response'; sessions = []; }
  else sessions = list.slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  search.reset();
  posters.keep(sessions);
  renderLive();
  renderWelcome();
  render();
  renderFoot();
}

// A stray recording (stopped within ~3 s, nothing done) is discarded by the service worker; offer Undo here too.
let discardSeen = '';
function discardToast(d) {
  const left = d.at + (d.undoMs || 10000) - Date.now();
  if (left <= 0) return;
  const box = $('toasts');
  const el = document.createElement('div');
  el.className = 'toast lb-undo';
  el.innerHTML = icon('info', 16) + '<span>Discarded a recording under 3 s with no activity.</span><button type="button" class="btn btn-sm">Undo</button>';
  el.querySelector('button').addEventListener('click', async () => {
    const r = await send({ cmd: 'session.undoDiscard', id: d.id });
    el.remove();
    if (r && r.error) toast(r.error, 'triangle-alert'); else { toast('Recording restored'); load(); }
  });
  box.appendChild(el);
  setTimeout(() => el.remove(), left);
}

async function pollLive() {
  const st = await send({ cmd: 'stats' });
  const was = activeId();
  stats = st && !st.error ? st : null;
  const d = stats && stats.state && stats.state.discarded;
  if (d && d.id !== discardSeen) { discardSeen = d.id; discardToast(d); }
  const now = activeId();
  if (was !== now) { await load(); return; }
  if (now) renderLive();
}

const byId = (id) => (sessions || []).find((s) => s.id === id);
function patchSession(id, rec) {
  const i = sessions.findIndex((s) => s.id === id);
  if (i >= 0 && rec && typeof rec === 'object' && !rec.error) sessions[i] = Object.assign({}, sessions[i], rec);
}

function focusCard(id, sel = '.sc-link') {
  const el = document.querySelector('.sc[data-id="' + CSS.escape(id) + '"] ' + sel);
  if (el) el.focus();
}

// ---------- actions ----------
function startRename(id) {
  closeMenu();
  if (query) { query = ''; $('q').value = ''; }
  renaming = id;
  render();
  const inp = $('rename-input');
  if (!inp) return;
  const s = byId(id);
  const original = displayName(s);
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const name = inp.value.trim();
    renaming = null;
    if (save && name && name !== original) {
      const r = await send({ cmd: 'session.rename', id, name });
      if (r && r.error) toast('Could not rename: ' + r.error, 'triangle-alert');
      else { patchSession(id, r && r.id ? r : { name, autoName: false }); toast('Renamed'); }
    }
    render();
    focusCard(id);
  };
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  inp.addEventListener('blur', () => finish(true));
}

async function toggleKeep(id) {
  const s = byId(id);
  const keep = !s.keep;
  const r = await send({ cmd: 'session.keep', id, keep });
  if (r && r.error) { toast('Could not update: ' + r.error, 'triangle-alert'); return; }
  patchSession(id, r && r.id ? r : { keep });
  render();
  focusCard(id, '.sc-more');
  toast(keep ? 'Kept. Auto-cleanup will never delete it' : 'No longer kept', 'bookmark');
}

function dialog(html, cls = '') {
  const d = document.createElement('dialog');
  d.className = 'dlg lb-dlg ' + cls;
  d.innerHTML = html;
  document.body.appendChild(d);
  d.addEventListener('close', () => d.remove());
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  d.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => d.close()));
  d.showModal();
  return d;
}

function confirmDelete(id) {
  closeMenu();
  const s = byId(id);
  if (!s) return;
  const name = displayName(s);
  const d = dialog('<div class="dlg-head"><h2 id="del-h">Delete this recording?</h2></div>' +
    '<div class="dlg-body"><p><b>' + nameHtml(name) + '</b> and its ' + (s.tabCount || 0) + ' tabs will be removed from this computer. This cannot be undone.</p>' +
    '<p>Frees about <b class="tnum">' + esc(fmtBytes(sz(s))) + '</b>.' + (s.keep ? ' It is marked Kept, so auto-cleanup would never have removed it.' : '') + '</p></div>' +
    '<div class="dlg-foot"><button type="button" class="btn" data-close>Cancel</button><button type="button" class="btn btn-ink" id="del-ok">' + icon('trash-2', 16) + 'Delete</button></div>');
  d.setAttribute('aria-labelledby', 'del-h');
  d.querySelector('[data-close]').focus();
  d.addEventListener('close', () => { if (byId(id)) focusCard(id); });
  d.querySelector('#del-ok').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    const r = await send({ cmd: 'session.delete', id });
    d.close();
    if (r && r.error) { toast('Could not delete: ' + r.error, 'triangle-alert'); return; }
    const idx = sessions.findIndex((x) => x.id === id);
    sessions = sessions.filter((x) => x.id !== id);
    render();
    toast(r && r.pending?.length ? 'Deleted. Some of its saved data is not cleared yet; Offview will try again' : 'Deleted. About ' + fmtBytes(sz(s)) + ' freed', r && r.pending?.length ? 'triangle-alert' : 'trash-2');
    const links = [...document.querySelectorAll('.sc-link')];
    (links[Math.min(idx, links.length - 1)] || $('q')).focus();
    renderFoot();
  });
}

function openTrim(id) {
  closeMenu();
  const s = byId(id);
  if (!s) return;
  const d = dialog('<div class="dlg-head"><h2 id="trim-h">Trim recording</h2><button type="button" class="btn btn-ghost btn-icon" data-close aria-label="Close">' + icon('x', 16) + '</button></div>' +
    '<div class="dlg-body"><p><b>' + nameHtml(displayName(s)) + '</b> uses about <b class="tnum" id="trim-size">' + esc(fmtBytes(sz(s))) + '</b> on disk.</p>' +
    '<div class="lb-trim-opt">' + icon('layers', 16) + '<div class="txt"><b>Remove idle tabs</b><span>Deletes tabs where nothing happened after the page loaded. Tabs with clicks, typing or navigation stay.</span>' +
      '<div id="trim-res" class="lb-trim-res hidden" role="status"></div></div>' +
      '<button type="button" class="btn btn-sm" id="trim-idle">Remove</button></div>' +
    '<div class="lb-trim-opt">' + icon('scissors', 16) + '<div class="txt"><b>Keep only a range</b><span>Select the range on the timeline in the replay, then choose Trim to selection.</span></div>' +
      '<a class="btn btn-sm" href="viewer.html?session=' + encodeURIComponent(id) + '">Open replay</a></div></div>');
  d.setAttribute('aria-labelledby', 'trim-h');
  d.addEventListener('close', () => focusCard(id));
  d.querySelector('#trim-idle').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.innerHTML = icon('loader-circle', 14) + 'Trimming';
    const r = await send({ cmd: 'session.trim', id, dropIdleTabs: true });
    const res = d.querySelector('#trim-res');
    res.classList.remove('hidden');
    if (r && r.error) { res.style.color = 'var(--rec)'; res.textContent = 'Could not trim: ' + r.error; b.disabled = false; b.textContent = 'Remove'; return; }
    const before = sz(byId(id));
    const list = await send({ cmd: 'sessions' });
    if (Array.isArray(list)) { const fresh = list.find((x) => x.id === id); if (fresh) patchSession(id, fresh); }
    else patchSession(id, { bytesStored: Math.max(0, (s.bytesStored || 0) - ((r && r.freedBytes) || 0)) });
    const freed = Math.max(0, before - sz(byId(id)));
    res.innerHTML = icon('check', 14) + (freed ? 'About ' + fmtBytes(freed) + ' freed' : 'No idle tabs to remove');
    b.textContent = 'Removed';
    d.querySelector('#trim-size').textContent = fmtBytes(sz(byId(id)));
    render();
    renderFoot();
  });
}

async function exportJson(id) {
  closeMenu();
  const s = byId(id);
  try {
    const db = await import('./db.js');
    toast('Preparing export', 'file-down');
    const dump = await db.dumpSession(await db.openDB(), id);
    const blob = new Blob([JSON.stringify(dump)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = neutralFileBase(s.startedAt) + '.offview.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast('Exported ' + fmtBytes(blob.size) + '. Unblurred; typed-echo blur is not portable.', 'download');
  } catch (e) {
    toast('Could not export: ' + (e && e.message || e), 'triangle-alert');
  }
}

async function confirmExport(id) {
  closeMenu(true);
  const store = await import('./db.js');
  const clean = await store.cleanRecording(await openDB(), id).catch(() => false);
  const d = dialog('<div class="dlg-head"><h2 id="export-h">Export recording JSON?</h2></div>' +
    '<div class="dlg-body">' + (clean ? '' : '<p data-unfinished><strong>' + esc(UNFINISHED) + '</strong> Check it before you share this file.</p>') + '<p>This file contains the stored recording, without replay blur. It may include private page content and saved images.</p>' +
    '<p>Personal settings, typed-echo tags and their key are not included. Typed-echo blur will not work after import. Nothing is uploaded by Offview.</p></div>' +
    '<div class="dlg-foot"><button type="button" class="btn" data-close autofocus>Cancel</button>' +
    '<button type="button" class="btn btn-primary" data-download>Export JSON</button></div>');
  d.setAttribute('aria-labelledby', 'export-h');
  d.querySelector('[data-download]').onclick = () => { d.close(); exportJson(id); };
}

// A recording file made by "offview export --as file" (safe/handover.js): copied into this extension's own storage
// in pieces, then read by the worker as untrusted data. It becomes a new recording and never replaces one.
const FILE_MAGIC = [0x41, 0x42, 0x58, 0x53, 0x41, 0x46, 0x45, 0x31];
async function importRecordingFile(file) {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => n.toString(16).padStart(2, '0')).join('');
  const root = await navigator.storage.getDirectory();
  const area = await root.getDirectoryHandle('handover-v1', { create: true });
  const dir = await area.getDirectoryHandle('in-' + token, { create: true });
  const piece = 8 * 1024 * 1024;
  try {
    for (let n = 0, at = 0; at < file.size || !n; n++, at += piece) {
      const out = await (await dir.getFileHandle(String(n).padStart(8, '0'), { create: true })).createWritable();
      try { await out.write(file.slice(at, at + piece)); await out.close(); } catch (e) { await out.abort().catch(() => {}); throw e; }
    }
    const got = await send({ cmd: 'library.importFile', token });
    if (!got?.id) throw new Error(got?.error || 'The file could not be read');
    return got;
  } catch (e) {
    await area.removeEntry('in-' + token, { recursive: true }).catch(() => {});
    throw e;
  }
}

async function importFile(file) {
  if (!file) return;
  const head = new Uint8Array(await file.slice(0, FILE_MAGIC.length).arrayBuffer());
  if (head.length === FILE_MAGIC.length && FILE_MAGIC.every((b, i) => head[i] === b)) {
    try {
      const got = await importRecordingFile(file);
      highlight = got.id;
      await load();
      focusCard(got.id);
      toast('Imported “' + (got.name || 'recording') + '”' + (got.omitted?.length ? '. ' + got.omitted.join(' ') : ''), 'upload');
      setTimeout(() => { highlight = null; }, 600);
    } catch (e) {
      toast('Could not import: ' + (e && e.message || e), 'triangle-alert');
    }
    return;
  }
  let dump;
  try { dump = JSON.parse(await file.text()); } catch (e) { toast('That file is not an Offview recording (not valid JSON)', 'triangle-alert'); return; }
  if (!dump || typeof dump !== 'object' || !(dump.format === 'afr-session' || dump.session)) { toast('That file is not an Offview recording', 'triangle-alert'); return; }
  try {
    const db = await import('./db.js');
    if (typeof db.importDump !== 'function') throw new Error('import is not available in this build yet');
    const id = await db.importDump(await db.openDB(), dump);
    highlight = id;
    await load();
    focusCard(id);
    toast('Imported “' + ((dump.session && dump.session.name) || 'recording') + '”', 'upload');
    setTimeout(() => { highlight = null; }, 600);
  } catch (e) {
    toast('Could not import: ' + (e && e.message || e), 'triangle-alert');
  }
}

// The welcome's sample: imported once from the file in the extension, then opened in Studio's Task view, which shows
// the conversation, the tabs being worked in and the agents together.
async function openSample(button) {
  const status = $('sample-status');
  button.disabled = true;
  if (status) status.textContent = 'Opening the sample…';
  try {
    const id = await ensureSample();
    location.href = 'viewer.html?session=' + encodeURIComponent(id) + '&mode=task';
  } catch (e) {
    button.disabled = false;
    if (status) status.textContent = 'The sample could not be opened: ' + (e && e.message || e);
  }
}

async function copySop(id) {
  toast('Copying SOP…', 'copy');
  try { const { steps } = await copyRecordingSop(id); toast('SOP copied · ' + steps + ' steps', 'copy'); }
  catch (e) { toast(e.message || 'The SOP could not be copied.', 'triangle-alert'); }
}

// ---------- menu ----------
function closeMenu(restore) {
  const m = document.querySelector('.lb-menu');
  if (!m) return;
  const id = menuFor;
  m.remove();
  menuFor = null;
  document.querySelectorAll('.sc-more[aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  if (restore && id) focusCard(id, '.sc-more');
}

function openMenu(id, anchor) {
  closeMenu();
  const s = byId(id);
  if (!s) return;
  menuFor = id;
  anchor.setAttribute('aria-expanded', 'true');
  const m = document.createElement('div');
  m.className = 'menu lb-menu';
  m.setAttribute('role', 'menu');
  m.setAttribute('aria-label', 'Actions for ' + anchor.closest('.sc').getAttribute('aria-label'));
  const item = (act, ic, label, sub, cls = '', off = false) => '<button type="button" role="menuitem" tabindex="-1" class="' + cls + '" data-mact="' + act + '"' + (off ? ' aria-disabled="true"' : '') + '>' + icon(ic, 16) + '<span>' + label + (sub ? '<small>' + sub + '</small>' : '') + '</span></button>';
  const q = quickActions(s, activeId());
  const sop = q.offer && !s.damaged?.all ? item('sop', 'copy', 'Copy SOP', esc(q.sopReason || 'Markdown how-to, blurred like Studio'), '', !!q.sopReason) : '';
  const compare = s.endedAt ? item('compare', 'panel-left', 'Compare with…') : '';
  m.innerHTML = item('open', 'external-link', 'Open') + item('rename', 'pencil', 'Rename') +
    item('keep', 'bookmark', s.keep ? 'Stop keeping' : 'Keep', s.keep ? '' : 'Never auto-deleted') + item('trim', 'scissors', 'Trim…') +
    compare + '<hr>' + sop + item('export', 'file-down', 'Export JSON', 'Unblurred; no typed-echo blur after import') +
    '<hr>' + item('delete', 'trash-2', 'Delete…', 'Frees about ' + esc(fmtBytes(sz(s))));
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  const mw = m.offsetWidth, mh = m.offsetHeight;
  let left = Math.min(window.innerWidth - mw - 8, r.right - mw);
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
  m.style.left = Math.max(8, left) + 'px';
  m.style.top = top + 'px';
  const items = [...m.querySelectorAll('[role="menuitem"]')];
  items[0].focus();
  m.addEventListener('keydown', (e) => {
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items[0].focus(); }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1].focus(); }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeMenu(true); }
  });
  m.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mact]');
    if (!b || b.getAttribute('aria-disabled') === 'true') return;
    const act = b.dataset.mact;
    if (act === 'open') { closeMenu(); location.href = 'viewer.html?session=' + encodeURIComponent(id); }
    else if (act === 'compare') { closeMenu(); location.href = 'compare.html?left=' + encodeURIComponent(id); }
    else if (act === 'rename') startRename(id);
    else if (act === 'keep') { closeMenu(); toggleKeep(id); }
    else if (act === 'trim') openTrim(id);
    else if (act === 'sop') { closeMenu(true); copySop(id); }
    else if (act === 'export') confirmExport(id);
    else if (act === 'delete') confirmDelete(id);
  });
}

// ---------- keyboard: arrows move between cards by geometry ----------
function moveFocus(from, key) {
  const links = [...document.querySelectorAll('.sc-link')];
  const i = links.indexOf(from);
  if (i < 0) return;
  if (key === 'ArrowLeft') return links[i - 1] && links[i - 1].focus();
  if (key === 'ArrowRight') return links[i + 1] && links[i + 1].focus();
  if (key === 'Home') return links[0].focus();
  if (key === 'End') return links[links.length - 1].focus();
  const rect = (el) => el.closest('.sc').getBoundingClientRect();
  const a = rect(from);
  const cx = a.left + a.width / 2;
  const down = key === 'ArrowDown';
  const cands = links.map((l) => ({ l, r: rect(l) })).filter(({ r }) => (down ? r.top > a.top + 4 : r.top < a.top - 4));
  if (!cands.length) return;
  const rowTop = down ? Math.min(...cands.map((c) => c.r.top)) : Math.max(...cands.map((c) => c.r.top));
  const row = cands.filter((c) => Math.abs(c.r.top - rowTop) < 4);
  row.sort((p, q) => Math.abs(p.r.left + p.r.width / 2 - cx) - Math.abs(q.r.left + q.r.width / 2 - cx));
  row[0].l.focus();
  row[0].l.closest('.sc').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return;
  if (e.key === '/' && !isTyping(e) && !document.querySelector('dialog[open]')) { e.preventDefault(); $('q').focus(); $('q').select(); return; }
  if (e.key === 'Escape' && document.querySelector('.lb-menu')) { closeMenu(true); return; }
  if (e.key === 'Escape' && (e.target === $('q') || e.target.closest('.lb-result')) && $('q').value) {
    e.preventDefault(); $('q').value = ''; query = ''; render(); $('q').focus(); return;
  }
  if (query && ['ArrowDown', 'ArrowUp'].includes(e.key) && (e.target === $('q') || e.target.closest('.lb-moment'))) {
    const links = [$('q'), ...document.querySelectorAll('.lb-moment')];
    const next = links[links.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) { e.preventDefault(); next.focus(); return; }
  }
  const link = document.activeElement && document.activeElement.closest && document.activeElement.closest('.sc-link');
  if (!link) {
    if (document.activeElement === $('q') && e.key === 'ArrowDown') { const f = document.querySelector('.sc-link'); if (f) { e.preventDefault(); f.focus(); } }
    return;
  }
  const id = link.dataset.id;
  if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) { e.preventDefault(); moveFocus(link, e.key); }
  else if (e.key === 'F2') { e.preventDefault(); startRename(id); }
  else if (e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); confirmDelete(id); }
});

document.addEventListener('click', (e) => {
  const m = document.querySelector('.lb-menu');
  if (m && !m.contains(e.target) && !e.target.closest('.sc-more')) closeMenu();
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const card = b.closest('.sc');
  const id = card && card.dataset.id;
  const act = b.dataset.act;
  if (act === 'keep' && id) toggleKeep(id);
  else if (act === 'quick-video' && id) location.href = exportVideoPath(id);
  else if (act === 'menu' && id) { if (menuFor === id) closeMenu(true); else openMenu(id, b); }
  else if (act === 'import') $('import-file').click();
  else if (act === 'retry') { sessions = null; load(); }
  else if (act === 'extensions') openExtensionsPage();
  else if (act === 'clear') { $('q').value = ''; query = ''; render(); $('q').focus(); }
  else if (act === 'sample-open') openSample(b);
  else if (act === 'copy-line') copyAgentLine(b);
  else if (act === 'welcome-close' || act === 'welcome-skip') {
    try { localStorage.setItem(WELCOME_KEY, 'dismissed'); } catch (err) { /* ignore */ }
    $('welcome').innerHTML = '';
    $('q').focus();
  } else if (act === 'stop') {
    b.disabled = true;
    send({ cmd: 'stop', via: 'library' }).then(load);
  }
});
window.addEventListener('resize', () => closeMenu());
window.addEventListener('scroll', () => closeMenu(), { passive: true });

// ---------- poster scrub: painted on the first hover, then follows the pointer across the picture ----------
function scrubReset(card) {
  const media = card && card.querySelector('.sc-media');
  if (!media || !media.classList.contains('is-scrubbing')) return;
  media.classList.remove('is-scrubbing');
  const e = posters.peek(card.dataset.posterKey);
  const img = media.querySelector('.sc-poster');
  if (img && e && e.poster) img.src = e.poster;
}
function scrubMove(ev) {
  const card = ev.target.closest && ev.target.closest('.sc[data-poster-key]');
  document.querySelectorAll('.sc-media.is-scrubbing').forEach((m) => { if (m.closest('.sc') !== card) scrubReset(m.closest('.sc')); });
  if (!card || renaming) return;
  const media = card.querySelector('.sc-media');
  const r = media.getBoundingClientRect();
  if (ev.clientX < r.left || ev.clientX >= r.right || ev.clientY < r.top || ev.clientY >= r.bottom) { scrubReset(card); return; }
  const key = card.dataset.posterKey;
  const e = posters.peek(key);
  if (!e || e.state !== 'ready') return;
  posters.hover(key);
  if (!e.frames || !e.frames.length) return;
  const i = scrubIndex((ev.clientX - r.left) / r.width, e.frames.length);
  const img = media.querySelector('.sc-poster');
  const next = e.frames[i] || e.poster;
  if (img && img.getAttribute('src') !== next) img.src = next;
  media.classList.add('is-scrubbing');
  media.style.setProperty('--scrub', String((i + 1) / e.frames.length));
}
function posterUpdate(e, kind) {
  const card = document.querySelector('.sc[data-poster-key="' + CSS.escape(e.key) + '"]');
  if (!card) return;
  const media = card.querySelector('.sc-media');
  if (kind === 'poster') {
    media.dataset.poster = e.state;
    if (e.poster) { media.querySelector('.sc-poster').src = e.poster; media.classList.add('has-poster'); }
  } else media.dataset.scrub = e.scrub;
}

// ---------- boot ----------
mountShell();
$('content').addEventListener('pointermove', scrubMove);
$('content').addEventListener('pointerleave', () => document.querySelectorAll('.sc-media.is-scrubbing').forEach((m) => scrubReset(m.closest('.sc'))));
$('search-ic').outerHTML = icon('search', 16);
$('q-clear').innerHTML = icon('x', 15);
$('import').innerHTML = icon('upload', 16) + 'Import';
$('help').innerHTML = icon('keyboard', 18);
$('import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', (e) => { importFile(e.target.files[0]); e.target.value = ''; });
$('help').addEventListener('click', () => openCheatsheet([GLOBAL_SHORTCUTS, LIBRARY_SHORTCUTS]));
let qTimer = 0;
$('q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(() => { query = $('q').value.trim(); render(); }, 80); });
installCheatsheet([GLOBAL_SHORTCUTS, LIBRARY_SHORTCUTS]);
renderWelcome();
mountExportJobs($('exports-block'), $('exports'), { max: 5, cloud: true });
mountUpgradeNotice($('upgrade'));
// Agents that record in their own browser save to the Offview library, which is another browser profile: a person
// who looks for those recordings here is told where they are. Not shown inside a browser Offview opened itself.
(async () => {
  if (!globalThis.chrome?.storage?.session) return;
  const [local, session] = await Promise.all([chrome.storage.local.get('offviewManagedProfile'), chrome.storage.session.get('abxAgentBridge')]).catch(() => [{}, {}]);
  if (local.offviewManagedProfile === true || session.abxAgentBridge?.state !== 'connected') return;
  const box = $('agent-library');
  box.innerHTML = icon('film', 16) + '<span>Recordings your agents make in their own browser are kept in the Offview library, not here. To open it, run <code>offview studio</code> in a terminal.</span>';
  box.hidden = false;
})();
mountSafeNotice($('safe'), { afterDismiss: () => $('main').focus(), onChange: (shown) => { if (shown && sessions) load(); } });
load();
void workerCheck.then(missing => {
  if (!missing) return;
  noWorker = true;
  loadError = RELOAD_TITLE;
  render();
});
// a round is left out while the one before is still waiting for its answer, for at most ten seconds
let polling = 0;
setInterval(() => {
  if (Date.now() - polling < 10000) return;
  const began = polling = Date.now();
  pollLive().catch(() => {}).finally(() => { if (polling === began) polling = 0; });
}, 1000);
setInterval(() => { const el = $('live-time'); if (el && stats?.state) el.textContent = liveTime(stats.state.startedAt ?? stats.session?.startedAt); }, 250);
