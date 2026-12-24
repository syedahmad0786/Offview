// Settings > Usage data: the opt-in switch for anonymous usage analytics, what is and is not sent, and the last
// request bodies verbatim. The state and the sent log live in chrome.storage.local (STATE_KEY, LOG_KEY) and only the
// service worker writes them, accepting opt-in only from this page. The event list is drawn from
// core/telemetry.js, the same allow-list the sender checks, so it cannot drift from what may be sent.
import { EVENTS, COMMON, FIELDS, SURFACES, TABS, DURATIONS, EXPORT_KINDS, ERROR_CODES, BROWSERS, OSES, STATE_KEY, LOG_KEY } from './core/telemetry.js';
import { esc } from './core/format.js';
import { icon } from './ui/icons.js';

const DOCS = 'https://github.com/syedahmad0786/Offview/blob/main/docs/TELEMETRY.md';
const $ = (id) => document.getElementById(id);
const FROM = { panel: 'Settings', cli: 'the offview command' };
const VALUES = {
  app_version: ['The Offview version number, such as 1.0.0.'],
  browser_family: ['The browser family.', BROWSERS],
  os_family: ['The operating system family.', OSES],
  surface: ['Where the action came from.', SURFACES],
  tabs: ['Tabs in the recording, as a range.', TABS],
  duration: ['How long it took, as a range.', DURATIONS],
  export_kind: ['What was exported.', EXPORT_KINDS],
  ok: ['Whether the export finished.', ['true', 'false']],
  error_code: ['A fixed error word.', ERROR_CODES],
  $process_person_profile: ['Tells PostHog to build no person profile.', ['false']],
  $geoip_disable: ['Tells PostHog not to look up a location from the request\'s address.', ['true']],
};
const when = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '');
const words = (list) => list.map((v) => '<span class="mono">' + esc(v) + '</span>').join(', ');
let busy = false;

function schema() {
  const events = Object.entries(EVENTS).map(([name, e]) => '<dt class="mono">' + esc(name) + '</dt><dd>' + esc(e.when) +
    (e.fields.length ? ' Also: ' + e.fields.map((f) => '<span class="mono">' + esc(f) + '</span>' + (e.required.includes(f) ? '' : ' (when known)')).join(', ') + '.' : '') + '</dd>').join('');
  const fields = Object.keys(FIELDS).map((f) => {
    const [what, list] = VALUES[f] || ['Checked by core/telemetry.js.'];
    return '<dt class="mono">' + esc(f) + '</dt><dd>' + esc(what) + (list ? ' Allowed: ' + words(list) + '.' : '') + '</dd>';
  }).join('');
  return '<details class="st-tel-schema"><summary>Every event and field</summary>' +
    '<p>Each request holds <span class="mono">api_key</span> (Offview\'s write-only PostHog project key) and <span class="mono">batch</span>, a list of events. ' +
    'Each event holds its name, <span class="mono">distinct_id</span> (the random install id) and these fields: ' + words(COMMON) + '. Anything else, or any value not listed here, is never sent.</p>' +
    '<h3>Events</h3><dl>' + events + '</dl><h3>Fields and their allowed values</h3><dl>' + fields + '</dl></details>';
}

function toast(text, iconName) {
  const box = $('toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = icon(iconName, 16) + '<span>' + esc(text) + '</span>';
  box.appendChild(el);
  setTimeout(() => el.remove(), iconName === 'check' ? 1400 : 3200);
}

function sentItem(s) {
  const body = String(s.body ?? '');
  const ok = typeof s.status === 'number' && s.status >= 200 && s.status < 300;
  const status = typeof s.status === 'number' ? 'HTTP ' + s.status : String(s.status || 'unknown');
  return '<li><div class="st-tel-meta"><time>' + esc(when(s.at)) + '</time><b class="' + (ok ? 'ok' : 'bad') + '">' + esc(status) + '</b><span class="mono">' + esc(s.url || '') + '</span></div>' +
    '<pre tabindex="0" aria-label="Request body sent ' + esc(when(s.at)) + '">' + esc(body) + '</pre></li>';
}

async function render() {
  let s = null;
  try { s = await chrome.runtime.sendMessage({ cmd: 'telemetry' }); } catch (e) { s = null; }
  if (!s || s.error) { $('tel-state').textContent = 'Could not read the usage data setting' + (s && s.error ? ': ' + s.error : '.'); return; }
  if (!busy) $('tel-on').checked = !!s.enabled;
  $('tel-state').innerHTML = s.enabled
    ? '<b>On.</b> Install id <span class="mono">' + esc(s.installId || '') + '</span>. Turned on from ' + esc(FROM[s.changedFrom] || 'Settings') + ' on ' + esc(when(s.changedAt)) + '.' +
      (s.inert ? ' This copy of Offview has no analytics key, so nothing is sent.' : s.waiting ? ' ' + s.waiting + (s.waiting === 1 ? ' event is' : ' events are') + ' waiting to be sent.' : '')
    : '<b>Off.</b> Nothing is sent and no install id is kept.';
  const sent = Array.isArray(s.sent) ? s.sent.slice().reverse() : [];
  $('tel-sent').innerHTML = sent.length ? '<ol class="st-tel-sent">' + sent.map(sentItem).join('') + '</ol>' : '<p class="st-tel-none">Nothing has been sent.</p>';
}

export function installTelemetrySettings() {
  const sec = $('usage');
  if (!sec) return;
  sec.innerHTML = '<h2 id="h-usage">Usage data</h2>' +
    '<div class="st-card">' +
      '<div class="opt top"><div class="txt"><label for="tel-on"><b>Share anonymous usage data to help improve Offview</b></label>' +
        '<span>Anonymous feature counts, error codes and versions, with a random id. Never page content, addresses, titles, typed text or file paths.</span></div>' +
        '<span class="switch"><input type="checkbox" role="switch" id="tel-on" aria-describedby="tel-desc tel-state"><span class="track"></span></span></div>' +
      '<div class="st-block"><p id="tel-state" role="status"></p></div>' +
    '</div>' +
    '<details class="st-advanced"><summary>Advanced<span class="sr-only"> usage data settings</span></summary><div class="st-more-body">' +
      '<p class="st-intro">Optional, and off until you turn it on. Anonymous counts of what gets used and what fails help decide what to fix next. Recordings never leave this browser.</p>' +
      '<div class="st-card"><div class="st-block"><div class="txt"><b>What is sent</b><span id="tel-desc">Sends which features you use, tab counts and lengths in rough ranges, error codes, the Offview version and your browser and system type, with a random id made when you turn this on. Never page content, addresses, titles, typed text, notes, recording names or ids, or file paths.</span></div>' +
        '<p class="st-tel-docs"><a href="' + DOCS + '" target="_blank" rel="noopener noreferrer">See every event and field' + icon('external-link', 14) + '</a></p>' + schema() + '</div></div>' +
      '<h3 class="st-sub" id="h-usage-sent">What was sent</h3>' +
      '<p class="st-intro">The last requests exactly as they left this browser, byte for byte, newest first.</p>' +
      '<div class="st-card"><div class="st-block" id="tel-sent" aria-labelledby="h-usage-sent"></div></div>' +
    '</div></details>';
  $('tel-on').addEventListener('change', async (e) => {
    const want = e.target.checked;
    if (want && (!e.isTrusted || !navigator.userActivation.isActive)) {
      e.target.checked = false;
      return;
    }
    busy = true;
    let r = null;
    try { r = await chrome.runtime.sendMessage({ cmd: 'telemetry', set: want }); } catch (err) { r = { error: String((err && err.message) || err) }; }
    busy = false;
    if (!r || r.error || r.enabled !== want) {
      e.target.checked = !want;
      toast('Could not change usage data: ' + ((r && r.error) || 'no response from Offview'), 'triangle-alert');
    } else toast('Saved', 'check');
    render();
  });
  chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && (ch[STATE_KEY] || ch[LOG_KEY])) render(); });
  render();
}

installTelemetrySettings();
