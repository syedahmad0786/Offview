// Offview settings. Every change is written to chrome.storage.local.abxSettings immediately.
import './shared/privacy.js';
import { icon } from './ui/icons.js';
import { BRAND_MARK } from './ui/brand.js';
import { mountShell } from './ui/shell.js';
import { fmtBytes, esc } from './core/format.js';
import { installCheatsheet, openCheatsheet, keysHtml, COMMAND_KEYS, GLOBAL_SHORTCUTS, LIBRARY_SHORTCUTS, VIEWER_SHORTCUTS } from './ui/cheatsheet.js';
import { installDiag } from './ui/diag-client.js';
import { applyShortcut } from './ui/shortcut.js';
import { recordingBytes } from './core/storage.js';
import { recordingFiles } from './ui/storage-files.js';
import { mountShareControl } from './screen/share-control.js';
import { installAgentSettings } from './settings-agent.js';

installDiag('settings');

const P = globalThis.ABX.privacy;
const KEY = P.SETTINGS_KEY;
const $ = (id) => document.getElementById(id);
const SHORTCUTS = [GLOBAL_SHORTCUTS, LIBRARY_SHORTCUTS, VIEWER_SHORTCUTS];
let settings = P.withDefaults(null);

async function send(msg) {
  try {
    const r = await chrome.runtime.sendMessage(msg);
    return r == null ? { error: 'No response from Offview' } : r;
  } catch (e) { return { error: String(e && e.message || e) }; }
}

// ---------- toasts ----------
let savedEl = null, savedTimer = 0;
function toast(text, iconName = 'check', ms = 3200) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = icon(iconName, 16) + '<span>' + esc(text) + '</span>';
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
  return el;
}
function saved() {
  clearTimeout(savedTimer);
  if (!savedEl || !savedEl.isConnected) savedEl = toast('Saved', 'check', 1e9);
  savedTimer = setTimeout(() => { if (savedEl) savedEl.remove(); savedEl = null; }, 1400);
}

// ---------- settings ----------
const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
function setPath(o, p, v) { const ks = p.split('.'); const last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; }

// Saves run one after another: each reads what the one before it stored, so two switches flipped in the same
// moment are both kept.
let saving = Promise.resolve();
function save(mutate) {
  const run = saving.then(() => saveNow(mutate));
  saving = run.catch(() => {});
  return run;
}
async function saveNow(mutate) {
  let cur = settings;
  try { cur = P.withDefaults((await chrome.storage.local.get(KEY))[KEY]); } catch (e) { /* use in-memory copy */ }
  mutate(cur);
  settings = cur;
  sync();
  try { await chrome.storage.local.set({ [KEY]: cur }); saved(); }
  catch (e) { toast('Could not save: ' + (e && e.message || e), 'triangle-alert'); }
}

// ---------- markup helpers ----------
function sw(key, label, desc, cls = '', full = '') {
  const id = 'opt-' + key.replace(/\./g, '-');
  return '<div class="opt ' + cls + '" data-row="' + key + '"><label class="txt" for="' + id + '"' + (full ? ' title="' + esc(full) + '"' : '') + '><b>' + label + '</b>' + (desc ? '<span>' + desc + '</span>' : '') + '</label>' +
    '<span class="switch"><input type="checkbox" role="switch" id="' + id + '" data-key="' + key + '"><span class="track"></span></span></div>';
}
function seg(key, label, opts) {
  return '<div class="seg st-seg" role="radiogroup" aria-label="' + esc(label) + '" data-seg="' + key + '">' +
    opts.map(([v, l]) => '<button type="button" role="radio" data-v="' + esc(String(v)) + '">' + esc(l) + '</button>').join('') + '</div>';
}
function listEditor(id, placeholder, addLabel) {
  return '<form class="st-add" data-list="' + id + '" novalidate><input class="input" id="' + id + '-input" placeholder="' + esc(placeholder) + '" aria-label="' + esc(addLabel) + '" autocomplete="off" spellcheck="false" aria-describedby="' + id + '-err">' +
    '<button class="btn" type="submit">' + icon('plus', 16) + 'Add</button></form><div class="st-err hidden" id="' + id + '-err" role="alert"></div><div id="' + id + '-list"></div>';
}

const QUALITY = [
  ['lite', 'Lite', 'Smallest files. Long runs with many tabs.', 'cursor 150 ms · idle 8 s · no video, players or ads'],
  ['balanced', 'Balanced', 'Smooth replay, small files. Right for most runs.', 'cursor 100 ms · idle 4 s · no video or players'],
  ['full', 'Full', 'Everything, at the highest rate. Largest files.', 'cursor 50 ms · no idle throttling · nothing left out'],
];
// Everything past the common settings of a section, folded. settings-agent.js and settings-telemetry.js use the same markup.
const advanced = (what, html) => '<details class="st-advanced"><summary>Advanced<span class="sr-only"> ' + what + ' settings</span></summary><div class="st-more-body">' + html + '</div></details>';

function build() {
  $('recording').innerHTML = '<h2 id="h-recording">Recording</h2>' +
    '<div class="st-card">' +
      '<div class="st-block st-row"><div class="txt"><b id="q-label">Capture quality</b></div>' +
        '<div class="seg st-seg st-quality" role="radiogroup" aria-labelledby="q-label">' + QUALITY.map(([v, n, d, m]) =>
          '<button type="button" class="st-q" role="radio" data-q="' + v + '" title="' + esc(d + ' ' + m) + '">' + n + '</button>').join('') + '</div></div>' +
      sw('openViewerOnStop', 'Open the replay when I stop', '', '', 'The replay opens on the new recording, ready to play.') +
      '<div class="st-block st-row st-screen"><div class="txt"><b>Screen sharing</b><span id="window-recorder-state" role="status"></span><span>Shared windows and screens include what you type. Automatic blur applies to pages, not screen video.</span></div><button id="window-recorder" class="btn" type="button" hidden>Stop sharing</button></div>' +
    '</div>' +
    advanced('recording', '<p class="st-intro">How Offview captures your tabs. Defaults work for most agent runs. Capture quality applies to new recordings, and when you stop, the replay opens on the new recording, ready to play.</p>' +
      '<div class="st-card"><ul class="st-qlist" aria-label="Capture quality levels">' + QUALITY.map(([v, n, d, m]) =>
        '<li class="st-qitem"><b>' + n + (v === 'balanced' ? '<span class="st-def">Default</span>' : '') + '</b><span>' + d + '</span><small class="mono">' + m + '</small></li>').join('') + '</ul></div>' +
      '<div class="st-card">' +
        sw('recordCanvas', 'Record canvas', 'Captures charts and drawings that use canvas, such as Meta Ads graphs.') +
        '<div class="st-warn hidden" id="canvas-warn">' + icon('triangle-alert', 14) + '<span>Drawings are sampled about once a second and can add several MB per minute. Some WebGL charts and cross-site images cannot be read. Text inside drawings is not blurred.</span></div>' +
        sw('saveImages', 'Save pictures and fonts', 'Keeps the pictures and web fonts a page showed in the recording, so it looks the same offline. One from the page’s own site is read from the browser’s cache with no request. When a page cannot hand one over, most often one from another site, Offview downloads that one file again from the address the page loaded it from: no cookies, no sign-in, no referrer, pictures and fonts only. If a picture’s host refuses that, Offview reads the copy the page has, and a request the browser’s cache cannot answer names the page’s site, unless the page’s markup asks for no referrer (a rule sent only in the site’s response header cannot be seen). Ones that could not be saved are counted in the recording. Increases recording size and applies to new captures.') +
        sw('captureStyles', 'Capture page styles', 'Keeps a page’s stylesheets in the recording so it looks the same offline. When a page cannot hand a stylesheet over, Offview downloads that one file again from the address the page loaded it from: no cookies, no sign-in, no referrer, CSS only. For page capture, this and “Save pictures and fonts” above are the only network requests Offview makes for page assets. Off: no stylesheet is requested, such pages can look plain, and the recording says so. Applies to new captures.') +
        sw('recordIframes', 'Same-origin iframes', 'Records frames from the same site, such as embedded editors. Frames from other sites are not recorded.') +
        sw('chatInVideo', 'Show the conversation in videos and offline HTML', 'Videos cut to the Aside task or show other conversations beside the page. Blurred like the rest. Off: video shows only pages and HTML leaves out chat and Trace. Studio and the SOP still include the conversation.') +
      '</div>');

  $('privacy').innerHTML = '<h2 id="h-privacy">Privacy</h2>' +
    '<div class="st-card">' +
      sw('blur.enabled', 'Blur sensitive text', 'Names, companies, emails, money, phones, addresses, IDs. Older recordings too.', '', 'Older recordings follow this switch too, except where you chose blur for one in Studio.') +
      sw('privateSuggested', 'Suggested mail, chat and banking sites', 'Use for shared formats. In Studio, switch on full blur in the Blur menu.') +
    '</div>' +
    advanced('privacy', '<p class="st-intro">Blur hides sensitive text when you watch or export. Strict privacy removes it before anything is saved.</p>' +
      '<div class="st-card">' +
        sw('replayOffline', 'Offline replay', 'Never load images, fonts or other assets from the original sites in replay or video and SOP exports. If off, those hosts can see the asset requests and when they happen. Reopen an existing replay to apply changes.') +
        '<div class="st-block"><div class="txt"><b>Page recordings keep what you type</b><span>Fields and editors keep original text, except passwords and recognized card numbers, security codes and expiry dates. Strict privacy removes typing permanently. Step labels never include typed values. Library JSON keeps the text, not the fingerprints or key.</span></div></div>' +
        sw('strictPrivacy', 'Strict privacy', 'Detected emails, phone numbers, card and account numbers, and prices and amounts are replaced before anything is saved. Permanent.') +
        '<div class="st-block"><div class="txt"><b>Always strict on these sites</b><span id="strict-sites-desc">Strict privacy for chosen sites only, such as your CRM or inbox.</span></div>' +
          listEditor('strict', 'crm.example.com', 'Add a site for strict privacy') + '</div>' +
      '</div>' +
      '<h3 class="st-sub" id="h-blur">Blur on replay</h3><p class="st-intro">Blur is applied when you watch or export. The recording itself is unchanged.</p>' +
      '<div class="st-card">' +
        sw('blur.amounts', 'Prices and amounts', 'On by default for Studio pages. Blurs amounts with a currency mark, such as $1,240.00 or PKR 85,000. Existing choices are kept. Strict privacy always replaces them.') +
        sw('blur.names', 'Blur names', 'Studio looks for marked identities, names beside email addresses, names in simple tables and company suffixes such as LLC and Ltd. Add important names below.', 'top') +
        '<div class="st-block"><div class="txt"><b>Client and company names</b><span>Always blurred wherever they appear: pages, step log, captions and SOPs.</span></div>' +
          '<form class="st-add" data-list="terms" novalidate><input class="input" id="terms-input" placeholder="Add a name, such as Northwind" aria-label="Add a name to blur" autocomplete="off" spellcheck="false" style="font-family:var(--font);font-size:13px" aria-describedby="terms-err">' +
          '<button class="btn" type="submit">' + icon('plus', 16) + 'Add</button></form><div class="st-err hidden" id="terms-err" role="alert"></div><div class="st-chips" id="terms-list" aria-label="Names to blur"></div></div>' +
        '<div class="st-block st-limits"><div class="txt"><b>What blur does not catch</b><span id="blur-limits">Studio can blur images and logos separately. ' +
          'Plain names, company names without a suffix and handles can be missed. Text inside images, video and canvas is never read. For mail and chat, use the list below.</span></div></div>' +
      '</div>' +
      '<h3 class="st-sub" id="h-private">Blur all text on these sites</h3><p class="st-intro">Sites you add are fully blurred in exports. For suggested sites, use the Blur menu to apply full blur in Studio and videos you export from its inspector. Shared formats and automatic exports have separate protections.</p>' +
      '<div class="st-card">' +
        '<div class="st-block"><div class="txt"><b>Suggested sites</b><span>Gmail, Outlook, Yahoo Mail, Proton Mail, Slack, WhatsApp Web, Messenger, Telegram, Discord, Teams and the banking list.</span></div>' +
          '<details class="st-count"><summary>' + P.PRIVATE_SUGGESTED.length + ' sites</summary><ul class="mono">' + P.PRIVATE_SUGGESTED.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul></details></div>' +
        '<div class="st-block"><div class="txt"><b>Your sites</b><span>Add any site to blur all of its text in exports, such as your CRM.</span></div>' +
          listEditor('private', 'crm.example.com', 'Add a site to blur all text on') + '</div>' +
      '</div>');

  $('exclusions').innerHTML = '<h2 id="h-exclusions">Site exclusions</h2>' +
    '<p class="st-intro">Packs are off by default. Your list and enabled packs exclude page lanes, not window video.</p>' +
    '<div class="st-card st-packs" id="packs">' + P.PRESETS.map((p) =>
      '<div class="opt st-pack"><label class="txt" for="pack-' + p.id + '"><b>' + esc(p.name) + '</b><span>' + esc(p.description) + '</span></label>' +
        '<span class="switch"><input type="checkbox" role="switch" id="pack-' + p.id + '" data-pack="' + p.id + '"><span class="track"></span></span></div>').join('') +
      '<div class="st-block st-sites"><div class="txt"><b id="excl-label">Your sites</b></div>' +
        '<form class="st-add" data-list="excl" novalidate><input class="input" id="excl-input" placeholder="example.com" aria-label="Exclude a site from page capture" autocomplete="off" spellcheck="false" aria-describedby="excl-err">' +
        '<button class="btn" type="submit">' + icon('plus', 16) + 'Add</button></form><div class="st-err hidden" id="excl-err" role="alert"></div>' +
        '<details class="st-count" id="excl-fold"><summary id="excl-count"></summary><div id="excl-list"></div></details></div>' +
    '</div>' +
    advanced('site exclusion', '<p class="st-intro">Matching pages appear as excluded in replay. Window or screen video still shows anything visible. ' +
        'A site covers its subdomains. Use *.example.com for a wildcard or example.com/billing for one section.</p>' +
      '<div class="st-card">' + P.PRESETS.map((p) => '<div class="st-block"><div class="txt"><b>' + esc(p.name) + '</b><span>' + esc(p.description) + '</span></div>' +
        '<details class="st-count"><summary>' + p.patterns.length + ' sites</summary><ul class="mono">' + p.patterns.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul></details></div>').join('') + '</div>');

  $('storage').innerHTML = '<h2 id="h-storage">Storage</h2>' +
    '<div class="st-card"><div id="meter" aria-live="polite"><div class="st-meter-head"><b>Measuring</b></div><div class="st-meter"></div><div class="st-legend">&nbsp;</div></div>' +
      '<div class="st-block st-row"><div class="txt"><b>Delete recordings older than</b></div>' + seg('cleanup.maxAgeDays', 'Delete recordings older than', [[0, 'Off'], [7, '7 days'], [30, '30 days'], [90, '90 days']]) + '</div>' +
    '</div>' +
    advanced('storage', '<p class="st-intro">Recordings are kept in this browser on this computer. Each finished recording is also saved as its own file there, so it can be restored if the browser closes without warning. The Recordings figure above includes these files. ' +
        'Auto-cleanup runs once a day. Kept recordings and the one being recorded are never deleted.</p>' +
      '<div class="st-card">' +
        '<div class="st-block st-row"><div class="txt"><b>Keep total size under</b><span>Oldest recordings go first.</span></div>' + seg('cleanup.maxTotalMB', 'Keep total size under', [[0, 'Off'], [1024, '1 GB'], [2048, '2 GB'], [5120, '5 GB'], [10240, '10 GB']]) + '</div>' +
        '<div class="st-block st-clean"><button type="button" class="btn" id="clean-now">' + icon('archive', 16) + 'Clean up now</button><span class="subtle" id="clean-hint"></span></div>' +
      '</div>');

  $('keyboard').innerHTML = '<h2 id="h-keyboard">Keyboard</h2><p class="st-intro">Press <kbd class="kbd">?</kbd> on any Offview page for its shortcuts, or <span class="cs-keys">' + keysHtml(COMMAND_KEYS) + '</span> in Studio for every command.</p>' +
    '<div class="st-card"><div class="st-block st-keyrow"><div class="txt"><b>Start or stop recording</b></div><span class="cs-keys" data-shortcut>' + keysHtml(GLOBAL_SHORTCUTS.items[0].keys) + '</span>' +
      '<div class="st-keyacts"><button type="button" class="btn" id="shortcut-sheet">' + icon('keyboard', 16) + 'Show all shortcuts</button><button type="button" class="btn" id="shortcut-page" title="Change the recording shortcut in your browser\'s extension shortcuts page">' + icon('external-link', 16) + 'Change shortcut</button></div></div></div>';
  applyShortcut($('keyboard'));
  $('shortcut-sheet').addEventListener('click', () => openCheatsheet(SHORTCUTS));

  let version = '';
  try { version = chrome.runtime.getManifest().version; } catch (e) { /* not in an extension */ }
  $('about').innerHTML = '<h2 id="h-about">About</h2>' +
    '<div class="st-card"><div class="st-about">' + BRAND_MARK + '<b>Offview</b><span class="mono">Version ' + esc(version || 'unknown') + '</span></div>' +
      '<ul class="st-facts">' +
        '<li>' + icon('shield-check', 16) + '<span><b>Recordings stay local.</b> Optional Offview Cloud uploads confirmed exports, or an original you approve for Render in cloud. Online replay can contact asset hosts.</span></li>' +
      '</ul>' +
    '</div>' +
    advanced('about', '<div class="st-card"><ul class="st-facts">' +
        '<li>' + icon('download', 16) + '<span><b>You can turn off page asset requests.</b> With “Capture page styles” and “Save pictures and fonts” on (Recording settings, both on by default), a stylesheet, picture or font a recorded page could not hand over is downloaded from the address the page itself loaded it from, once for each page of a recording that shows it (once more if Offview no longer has it): no cookies, no sign-in, no referrer (except for a picture whose host refuses that and that the browser’s cache no longer has: that request names the page’s site, unless the page’s markup asks for no referrer), no redirects followed, and only CSS, pictures and fonts are kept (a stylesheet up to 16 MB, a picture or font up to 12 MB). It is stored with the recording. Each download is listed in Diagnostics by site and size.</span></li>' +
        '<li>' + icon('info', 16) + '<span><b>Usage data is sent only if you turn it on.</b> With “Share anonymous usage data” on (Usage data settings, off by default), small anonymous usage events go to PostHog: no page content, addresses, titles, typed text, recording ids or file paths. Each request is shown under What was sent. With usage data off, Offview makes no analytics requests. Offview Cloud is separate and off by default.</span></li>' +
        '<li>' + icon('hard-drive', 16) + '<span><b>Recordings are not encrypted.</b> Anyone who can open this browser profile can watch them. Blur changes what is shown; Strict privacy changes what is saved.</span></li>' +
        '<li>' + icon('file-text', 16) + '<span><b>Source available.</b> Free to use, including at work and for clients. You may not build a competing product from it. Each version becomes MIT after two years. Third-party components and their licences are listed in <span class="mono">THIRD_PARTY_NOTICES.md</span> in the extension folder.</span></li>' +
      '</ul>' +
      '<div class="st-diag"><div class="txt"><b>Diagnostics</b><span>A local log of errors, restarts, reconnects, storage writes and replay speed, for bug reports. It holds no page content, typed text or full addresses (only site origins).</span></div>' +
        '<div class="row"><button type="button" class="btn" id="diag-export">' + icon('download', 16) + 'Export diagnostics</button><button type="button" class="btn btn-ghost" id="diag-clear">Clear</button></div></div>' +
    '</div>');

  wire();
}

// ---------- sync UI from settings ----------
function renderList(kind) {
  const isExcl = kind === 'excl';
  const items = isExcl ? settings.exclusions : kind === 'private' ? settings.privateSites : settings.strictSites;
  const box = $(kind + '-list');
  if (isExcl) {
    $('excl-count').textContent = items.length + (items.length === 1 ? ' site' : ' sites');
    $('excl-fold').classList.toggle('hidden', !items.length);
    if (lastAdded.startsWith('excl:')) $('excl-fold').open = true;
  }
  if (!items.length) {
    box.innerHTML = '<div class="st-list-empty">' + (isExcl ? 'No sites yet. Add one above, or turn on a list.' : 'No sites yet.') + '</div>';
    return;
  }
  box.innerHTML = '<ul class="st-list">' + items.map((p) => '<li' + (lastAdded === kind + ':' + p ? ' class="is-new"' : '') + '>' + icon(isExcl ? 'ban' : kind === 'private' ? 'eye-off' : 'shield', 16, 'lead') + '<span class="mono">' + esc(p) + '</span>' +
    '<button type="button" class="btn btn-ghost btn-icon" data-remove="' + kind + '" data-v="' + esc(p) + '" aria-label="Remove ' + esc(p) + '">' + icon('x', 16) + '</button></li>').join('') + '</ul>';
}
function renderTerms() {
  const t = settings.blur.terms;
  $('terms-list').innerHTML = t.map((x) => '<span class="st-chip"><span>' + esc(x) + '</span><button type="button" data-remove="terms" data-v="' + esc(x) + '" aria-label="Remove ' + esc(x) + '">' + icon('x', 14) + '</button></span>').join('');
}
let lastAdded = '';

function sync() {
  document.querySelectorAll('input[data-key]').forEach((i) => { i.checked = !!getPath(settings, i.dataset.key); });
  $('opt-blur-amounts').checked = settings.studioAmounts;
  document.querySelectorAll('.st-q').forEach((b) => {
    const on = b.dataset.q === settings.quality;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll('[data-seg]').forEach((g) => {
    const v = String(getPath(settings, g.dataset.seg));
    const btns = [...g.querySelectorAll('button')];
    const any = btns.some((b) => b.dataset.v === v);
    btns.forEach((b, i) => {
      const on = b.dataset.v === v || (!any && i === 0);
      b.setAttribute('aria-checked', String(on));
      b.setAttribute('aria-pressed', String(on));
      b.tabIndex = on ? 0 : -1;
    });
  });
  document.querySelectorAll('input[data-pack]').forEach((i) => { i.checked = settings.presets.includes(i.dataset.pack); });
  $('canvas-warn').classList.toggle('hidden', !settings.recordCanvas);
  const blurOff = !settings.blur.enabled;
  for (const k of ['blur.amounts', 'blur.names']) {
    const row = document.querySelector('[data-row="' + k + '"]');
    row.classList.toggle('is-off', blurOff);
    row.querySelector('input').disabled = blurOff;
  }
  $('strict-sites-desc').textContent = settings.strictPrivacy
    ? 'Strict privacy is on for every site, so this list has no effect until you turn it off.'
    : 'Strict privacy for chosen sites only, such as your CRM or inbox.';
  renderList('excl');
  renderList('strict');
  renderList('private');
  renderTerms();
  lastAdded = '';
  const off = !settings.cleanup.maxAgeDays && !settings.cleanup.maxTotalMB;
  $('clean-now').disabled = off;
  $('clean-hint').textContent = off ? 'Turn on a rule above to clean up.' : '';
}

// ---------- storage meter ----------
async function renderMeter() {
  let r = await send({ cmd: 'storage' });
  if (!r || r.error || !r.quota) {
    try {
      const est = await navigator.storage.estimate();
      r = { usage: est.usage || 0, quota: est.quota || 0 };
    } catch (e) { r = null; }
  }
  // recordings: their rows in the database plus their files, each byte counted where it lives
  const list = r ? await send({ cmd: 'sessions' }) : null;
  if (r && Array.isArray(list)) {
    const files = await recordingFiles(list.map((s) => s.id));
    r = { ...r, sessionsBytes: list.reduce((a, s) => a + recordingBytes(s, files.get(s.id)), 0), count: list.length };
  }
  const box = $('meter');
  if (!r || !r.quota) { box.innerHTML = '<div class="st-meter-head"><span>Storage details are not available right now.</span></div><div class="st-legend"></div>'; return; }
  const usage = Math.max(r.usage || 0, r.sessionsBytes || 0);
  const rec = Math.min(r.sessionsBytes || 0, usage);
  const other = Math.max(0, usage - rec);
  const free = Math.max(0, r.quota - usage);
  const pct = (n) => Math.max(0, Math.min(100, (n / r.quota) * 100)).toFixed(2) + '%';
  box.innerHTML = '<div class="st-meter-head"><b>Offview uses ' + esc(fmtBytes(usage)) + '</b><span>' + esc(fmtBytes(free)) + ' free of ' + esc(fmtBytes(r.quota)) + ' available to it</span></div>' +
    '<div class="st-meter" role="meter" aria-label="Storage used" aria-valuemin="0" aria-valuemax="' + Math.round(r.quota) + '" aria-valuenow="' + Math.round(usage) + '" aria-valuetext="' + esc(fmtBytes(usage) + ' of ' + fmtBytes(r.quota)) + '">' +
      '<i class="rec" style="width:' + pct(rec) + '"></i><i class="oth" style="width:' + pct(other) + '"></i></div>' +
    '<div class="st-legend"><span><i class="rec"></i>Recordings (' + (r.count || 0) + ') ' + esc(fmtBytes(rec)) + '</span><span><i class="oth"></i>Other Offview data ' + esc(fmtBytes(other)) + '</span><span><i class="free"></i>Free ' + esc(fmtBytes(free)) + '</span></div>';
}

// ---------- events ----------
function addTo(kind, raw) {
  const err = $(kind + '-err');
  const input = $(kind + '-input');
  const fail = (m) => { err.innerHTML = icon('triangle-alert', 14) + '<span>' + esc(m) + '</span>'; err.classList.remove('hidden'); input.setAttribute('aria-invalid', 'true'); input.focus(); };
  err.classList.add('hidden'); input.removeAttribute('aria-invalid');
  if (kind === 'terms') {
    const v = raw.trim().replace(/\s+/g, ' ');
    if (v.length < 2) return fail('Enter at least 2 characters.');
    if (settings.blur.terms.some((t) => t.toLowerCase() === v.toLowerCase())) return fail('“' + v + '” is already on the list.');
    input.value = '';
    return save((s) => { s.blur.terms.push(v); });
  }
  if (!raw.trim()) return fail('Enter a site, such as example.com.');
  const n = P.normalizePattern(raw);
  if (!n) return fail('That is not a site. Try example.com, *.example.com or example.com/billing.');
  const field = kind === 'excl' ? 'exclusions' : kind === 'private' ? 'privateSites' : 'strictSites';
  if (settings[field].map((p) => P.normalizePattern(p)).includes(n)) return fail(n + ' is already on the list.');
  if (kind === 'excl') {
    const pack = P.PRESETS.find((p) => settings.presets.includes(p.id) && p.patterns.includes(n));
    if (pack) return fail(n + ' is already covered by ' + pack.name + '.');
  }
  input.value = '';
  lastAdded = kind + ':' + n;
  return save((s) => { s[field].push(n); });
}

async function exportDiagnostics() {
  const r = await send({ cmd: 'diag.export' });
  if (!r || r.error || !Array.isArray(r.entries)) { toast('Could not read diagnostics' + (r && r.error ? ': ' + r.error : ''), 'triangle-alert'); return; }
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const name = `offview-diagnostics-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.json`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(r, null, 1)], { type: 'application/json' }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  toast(`Diagnostics saved · ${r.entries.length} entries`, 'check');
}

function wire() {
  const dx = $('diag-export'), dc = $('diag-clear');
  if (dx) dx.addEventListener('click', exportDiagnostics);
  if (dc) dc.addEventListener('click', async () => { const r = await send({ cmd: 'diag.clear' }); toast(r && r.ok ? 'Diagnostics cleared' : 'Could not clear diagnostics', r && r.ok ? 'check' : 'triangle-alert'); });
  document.addEventListener('change', (e) => {
    const t = e.target;
    const on = t.checked; // the choice as made: an earlier save redraws the switches before this one runs
    if (t.dataset.key) save((s) => {
      setPath(s, t.dataset.key, on);
      if (t.dataset.key === 'blur.amounts') s.studioAmounts = on;
      if (t.dataset.key === 'blur.enabled') s.blur.chosen = true;
    });
    else if (t.dataset.pack) save((s) => { s.presets = s.presets.filter((x) => x !== t.dataset.pack); if (on) s.presets.push(t.dataset.pack); });
  });
  document.addEventListener('click', (e) => {
    const q = e.target.closest('.st-q');
    if (q) { save((s) => { s.quality = q.dataset.q; }); return; }
    const sb = e.target.closest('[data-seg] button');
    if (sb) {
      const path = sb.closest('[data-seg]').dataset.seg;
      const v = sb.dataset.v;
      save((s) => setPath(s, path, /^\d+$/.test(v) ? +v : v));
      return;
    }
    const rm = e.target.closest('[data-remove]');
    if (rm) {
      const kind = rm.dataset.remove, v = rm.dataset.v;
      const next = rm.closest('li, .st-chip');
      const sib = next && (next.nextElementSibling || next.previousElementSibling);
      const sibV = sib && sib.querySelector('[data-remove]') && sib.querySelector('[data-remove]').dataset.v;
      save((s) => {
        if (kind === 'terms') s.blur.terms = s.blur.terms.filter((x) => x !== v);
        else if (kind === 'excl') s.exclusions = s.exclusions.filter((x) => x !== v);
        else if (kind === 'private') s.privateSites = s.privateSites.filter((x) => x !== v);
        else s.strictSites = s.strictSites.filter((x) => x !== v);
      }).then(() => {
        const again = sibV && document.querySelector('[data-remove="' + kind + '"][data-v="' + CSS.escape(sibV) + '"]');
        (again || $(kind + '-input')).focus();
      });
    }
  });
  document.addEventListener('submit', (e) => {
    const f = e.target.closest('[data-list]');
    if (!f) return;
    e.preventDefault();
    addTo(f.dataset.list, $(f.dataset.list + '-input').value);
  });
  document.addEventListener('input', (e) => {
    const f = e.target.closest('[data-list]');
    if (f && e.target.getAttribute('aria-invalid')) { e.target.removeAttribute('aria-invalid'); $(f.dataset.list + '-err').classList.add('hidden'); }
  });
  // roving focus in radio groups
  document.addEventListener('keydown', (e) => {
    const g = e.target.closest && e.target.closest('[role="radiogroup"]');
    if (!g || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const btns = [...g.querySelectorAll('[role="radio"]')];
    const i = btns.indexOf(e.target);
    const n = btns[(i + (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1) + btns.length) % btns.length];
    n.focus(); n.click();
  });
  $('clean-now').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    const r = await send({ cmd: 'cleanup.run' });
    b.disabled = false;
    if (!r || r.error) toast('Could not clean up: ' + ((r && r.error) || 'no response'), 'triangle-alert');
    else if (!r.deleted || !r.deleted.length) toast('Nothing to clean up. Every recording is within your rules', 'check');
    else toast('Deleted ' + r.deleted.length + (r.deleted.length === 1 ? ' recording' : ' recordings') + '. ' + fmtBytes(r.freedBytes || 0) + ' freed', 'archive');
    renderMeter();
  });
  $('shortcut-page').addEventListener('click', () => {
    try { chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); } catch (e) { toast('Open your browser\'s extension shortcuts page to change it', 'info'); }
  });
}

// ---------- nav scroll spy ----------
function spy() {
  const links = new Map([...document.querySelectorAll('.st-nav a')].map((a) => [a.dataset.sec, a]));
  const set = (id) => links.forEach((a, k) => a.setAttribute('aria-current', String(k === id)));
  const secs = [...document.querySelectorAll('.st-sec')];
  let raf = 0;
  const update = () => {
    raf = 0;
    // only the sections the filter shows
    const shown = secs.filter((sec) => !sec.classList.contains('st-out'));
    if (!shown.length) return set(null);
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) return set(shown[shown.length - 1].id);
    let cur = shown[0].id;
    for (const sec of shown) if (sec.getBoundingClientRect().top <= 140) cur = sec.id;
    set(cur);
  };
  window.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(update); }, { passive: true });
  window.addEventListener('abx-settings-filter', () => { if (!raf) raf = requestAnimationFrame(update); });
  set((location.hash || '#recording').slice(1));
  document.querySelector('.st-nav').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-sec]');
    if (!a) return;
    set(a.dataset.sec);
    setTimeout(() => { const h = $('h-' + a.dataset.sec); if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); } }, 0);
  });
}

// ---------- boot ----------
// One icon per section in the side list, so a section is found by shape as well as by name.
const NAV_ICONS = { recording: 'circle-dot', privacy: 'eye-off', exclusions: 'ban', storage: 'hard-drive', keyboard: 'keyboard', agent: 'bot', cloud: 'upload', usage: 'gauge', about: 'info' };

async function init() {
  mountShell();
  for (const a of document.querySelectorAll('.st-nav a')) a.insertAdjacentHTML('afterbegin', icon(NAV_ICONS[a.dataset.sec || 'cloud'], 16));
  $('help').innerHTML = icon('keyboard', 18);
  $('help').addEventListener('click', () => openCheatsheet(SHORTCUTS));
  installCheatsheet(SHORTCUTS);
  try { settings = P.withDefaults((await chrome.storage.local.get(KEY))[KEY]); } catch (e) { settings = P.withDefaults(null); }
  build();
  installAgentSettings(sw('hideCode', 'Hide code'));
  mountShareControl($('window-recorder'), $('window-recorder-state'));
  sync();
  spy();
  renderMeter();
  if (location.hash) {
    const t = document.getElementById(location.hash.slice(1));
    const fold = t && t.closest('details.st-advanced');
    if (fold) fold.open = true;
    if (t) requestAnimationFrame(() => t.scrollIntoView({ block: 'start' }));
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[KEY]) return;
    settings = P.withDefaults(changes[KEY].newValue);
    sync();
  });
}
init();
