// Small formatting helpers shared by pages and the service worker.
export function fmtTime(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s % 60).padStart(2, '0');
}

// m:ss.t for timecodes in the editor
export function fmtTimecode(ms) {
  const t = Math.max(0, ms || 0);
  return fmtTime(t) + '.' + Math.floor((t % 1000) / 100);
}

export function fmtDuration(ms) {
  const s = Math.round((ms || 0) / 1000);
  if (s < 60) return s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '');
  return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
}

export function fmtBytes(n) {
  const b = Math.max(0, n || 0);
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(b < 10 * 1024 ? 1 : 0) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';
}

export const validTime = ts => Number.isFinite(ts) && ts > 0 && ts <= 8.64e15;

export function fmtDate(ts, now = Date.now()) {
  if (!validTime(ts)) return 'Date unknown';
  const d = new Date(ts);
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const day = new Date(ts); day.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 86400000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (diff === 0) return 'Today, ' + time;
  if (diff === 1) return 'Yesterday, ' + time;
  if (diff > 1 && diff < 7) return d.toLocaleDateString([], { weekday: 'long' }) + ', ' + time;
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString([], sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + time;
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

// "offview-2026-12-19-1415": a file name from the recording's start time alone (local time), never from its pages
export function neutralFileBase(startedAt) {
  const d = new Date(Number.isFinite(startedAt) ? startedAt : Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return Number.isNaN(d.getTime()) ? 'offview-recording' : `offview-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function shortUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol === 'data:' || x.protocol === 'blob:') return x.protocol;
    const path = x.pathname.length > 1 ? x.pathname : '';
    return x.hostname.replace(/^www\./, '') + path + (x.hash.length > 1 && !x.hash.includes('=') ? x.hash.slice(0, 32) : '');
  } catch { return ''; }
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Friendly site names for well-known agent targets; falls back to the bare host.
const SITES = [
  [/mail\.google\.com/, 'Gmail'], [/(gohighlevel|leadconnectorhq|msgsndr)\./, 'GoHighLevel'],
  [/adsmanager\.facebook\.com|business\.facebook\.com\/adsmanager/, 'Meta Ads'], [/business\.facebook\.com/, 'Meta Business'],
  [/facebook\.com/, 'Facebook'], [/instagram\.com/, 'Instagram'], [/linkedin\.com/, 'LinkedIn'], [/(^|\.)(x|twitter)\.com/, 'X'],
  [/docs\.google\.com\/spreadsheets/, 'Google Sheets'], [/docs\.google\.com/, 'Google Docs'],
  [/drive\.google\.com/, 'Google Drive'], [/calendar\.google\.com/, 'Google Calendar'], [/app\.slack\.com/, 'Slack'],
  [/notion\.so/, 'Notion'], [/skool\.com/, 'Skool'], [/attio\.com/, 'Attio'], [/youtube\.com/, 'YouTube'], [/godaddy\.com/, 'GoDaddy'],
  [/upwork\.com/, 'Upwork'], [/clay\.com/, 'Clay'], [/n8n/, 'n8n'], [/airtable\.com/, 'Airtable'], [/hubspot\.com/, 'HubSpot'],
  [/wikipedia\.org/, 'Wikipedia'], [/news\.ycombinator\.com/, 'Hacker News'], [/github\.com/, 'GitHub'], [/httpbin\.org/, 'httpbin'],
];
export function siteName(url) {
  let hp = '';
  try { const u = new URL(url); hp = u.hostname + u.pathname; } catch (e) { return 'Tab'; }
  for (const [re, n] of SITES) if (re.test(hp)) return n;
  return hostOf(url) || 'Tab';
}

// Deterministic warm monogram colours for sites without a favicon.
const MONO = ['#8A5A3C', '#5B6B4E', '#4F6D86', '#7A5C7E', '#8C6D1F', '#4E7A74', '#8A4B4B', '#5E5A86'];
export function monoColor(key) {
  let h = 0;
  for (const c of String(key || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return MONO[h % MONO.length];
}

// Two-letter monogram for a site without a favicon: "Hacker News" -> "HN", "httpbin" -> "Ht".
export function monoInitials(name) {
  const words = String(name || '').replace(/^www\./i, '').split(/[\s._-]+/).filter((w) => /[a-z0-9]/i.test(w));
  if (!words.length) return '?';
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
  const w = words[0];
  return w[0].toUpperCase() + (w[1] || '').toLowerCase();
}
