// Heavy page generators for the round-2 viewer perf fixture (perf/heavy.mjs). Server-side, seeded,
// fake data only (perf/pages/fake.js). Each page is shaped like a real heavy app in its first-snapshot
// size and node count, and keeps mutating with no input through the /_/push long-poll (network
// callbacks are not throttled in background tabs, timers are):
//   gmail  ~30k elements + ~1.3 MB inlined CSS => 4-7 MB first snapshot, ~10 mutations/s
//   yt     YouTube-like home feed: 120 video cards, live counters, ~3 mutations/s
//   x      X-like timeline: 120 posts with action bars and relative times, ~4 mutations/s
//   li     LinkedIn-like feed: 90 posts with reactions and a side rail, ~3 mutations/s
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bigCss } from '../server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sandbox = {};
new Function('globalThis', fs.readFileSync(path.join(here, '..', 'pages', 'fake.js'), 'utf8'))(sandbox);
const Fake = sandbox.FakeData;
export const HEAVY_TYPES = ['gmail', 'yt', 'x', 'li'];

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const cssCache = new Map();
function css(kind, bytes) {
  const k = kind + bytes;
  if (!cssCache.has(k)) cssCache.set(k, bigCss(kind.length * 7919, bytes));
  return cssCache.get(k);
}

// Obfuscated-looking class lists and jsaction strings, as in Google/Meta apps.
function cls(f, n = 3) { let s = []; for (let i = 0; i < n; i++) { let c = ''; const l = f.int(2, 5); for (let j = 0; j < l; j++) c += String.fromCharCode(97 + f.int(0, 25)); s.push(c + (f.r() < 0.4 ? f.int(0, 99) : '')); } return s.join(' '); }
function jsa(f) { const ev = ['click', 'mousedown', 'mouseover', 'focus', 'keydown']; let s = []; for (let i = 0; i < f.int(2, 4); i++) s.push(f.pick(ev) + ':' + cls(f, 1) + '.' + cls(f, 1).toUpperCase()); return s.join(';'); }
function wrap(f, depth, inner) { let s = inner; for (let i = 0; i < depth; i++) s = '<div class="' + cls(f) + '">' + s + '</div>'; return s; }

const SCRIPT = (rate, extra) => '<script>(' + function (RATE, EXTRA) {
  const qs = new URLSearchParams(location.search);
  let seed = Number(qs.get('seed')) || 1;
  const r = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (a) => a[Math.floor(r() * a.length)];
  const muts = [
    () => { const t = pick(document.querySelectorAll('[data-at]')); if (t) t.textContent = Math.max(1, Math.round((Date.now() - Number(t.dataset.at)) / 60000)) + 'm'; },
    () => { const t = pick(document.querySelectorAll('[data-row]')); if (t) t.classList.toggle('zE'); },
    () => { const t = pick(document.querySelectorAll('[data-count]')); if (t) t.textContent = String(Number(t.textContent.replace(/\D/g, '') || 0) + 1); },
    () => { const host = document.querySelector('#tips'); if (!host) return; if (host.childElementCount > 3) host.firstElementChild.remove(); const d = document.createElement('div'); d.className = 'tip'; d.textContent = 'Updated ' + new Date().toLocaleTimeString(); host.appendChild(d); },
    () => { const t = pick(document.querySelectorAll('[data-live]')); if (t) t.setAttribute('aria-busy', String(r() < 0.5)); },
  ];
  function tick() { try { pick(muts)(); EXTRA && EXTRA(r); } catch (e) { /* page keeps going */ } }
  function poll() { fetch('/_/push?ms=' + RATE, { cache: 'no-store' }).then(() => { tick(); poll(); }, () => setTimeout(poll, 1000)); }
  poll();
  // Infinite scroll: near the bottom, clone the last 10 items (a real feed appends fresh ones).
  addEventListener('scroll', () => {
    if (innerHeight + scrollY < document.documentElement.scrollHeight - 1600) return;
    const items = document.querySelectorAll('[data-item]');
    const host = items.length && items[items.length - 1].parentNode;
    if (!host || items.length > 400) return;
    for (let i = Math.max(0, items.length - 10); i < items.length; i++) host.appendChild(items[i].cloneNode(true));
  }, { passive: true });
} + ')(' + rate + ',' + (extra || 'null') + ')</scr' + 'ipt>';

function page(title, styles, body, rate, extra) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + styles +
    '</style><style>body{margin:0;font:14px/1.4 Arial,sans-serif;color:#202124}.zE{font-weight:700}.hid{display:none}img{display:block}</style></head><body>' +
    body + '<div id="tips" aria-live="polite"></div>' + SCRIPT(rate, extra) + '</body></html>';
}

function hiddenMenus(f, n) {
  let menus = '';
  for (let i = 0; i < n; i++) { let items = ''; for (let k = 0; k < 14; k++) items += '<div role="menuitem" class="' + cls(f) + '" jsaction="' + jsa(f) + '">' + wrap(f, 2, '<span>' + esc(f.sentence(1, 3)) + '</span>') + '</div>'; menus += '<div role="menu" class="hid ' + cls(f) + '">' + items + '</div>'; }
  return menus;
}

function gmail(seed) {
  const f = Fake.make(seed);
  const me = f.person();
  const t0 = Date.now();
  let nav = '';
  for (let i = 0; i < 70; i++) nav += '<div class="' + cls(f) + '" role="link" jsaction="' + jsa(f) + '" data-tooltip="' + esc(f.sentence(1, 2)) + '">' + wrap(f, 3, '<span class="' + cls(f, 2) + '">' + esc(f.sentence(1, 2)) + '</span><span data-count class="' + cls(f, 1) + '">' + f.int(0, 900) + '</span>') + '</div>';
  let rows = '';
  for (let i = 0; i < 100; i++) {
    const p = f.person();
    const at = t0 - i * f.int(3, 40) * 60000;
    const cells = [
      '<td class="' + cls(f) + '">' + wrap(f, 3, '<div role="checkbox" aria-checked="false" jsaction="' + jsa(f) + '" class="' + cls(f) + '"></div>') + '</td>',
      '<td class="' + cls(f) + '">' + wrap(f, 2, '<span role="button" aria-label="Not starred" class="' + cls(f) + '" jsaction="' + jsa(f) + '"></span>') + '</td>',
      '<td class="' + cls(f) + '">' + wrap(f, 3, '<span class="yP" email="' + esc(p.email) + '" name="' + esc(p.name) + '" data-hovercard-id="' + esc(p.email) + '">' + esc(p.name) + '</span>') + '</td>',
      '<td class="' + cls(f) + '">' + wrap(f, 4, '<span class="bog"><span>' + esc(f.sentence(3, 8)) + '</span></span><span class="y2"> - ' + esc(f.sentence(10, 24)) + '</span>') + '</td>',
      '<td class="' + cls(f) + '">' + wrap(f, 2, '<ul class="' + cls(f) + '">' + ['Archive', 'Delete', 'Mark as read', 'Snooze'].map((a) => '<li role="button" aria-label="' + a + '" data-tooltip="' + a + '" jsaction="' + jsa(f) + '" class="' + cls(f) + '"></li>').join('') + '</ul>') + '</td>',
      '<td class="' + cls(f) + '">' + wrap(f, 2, '<span data-at="' + at + '" title="' + new Date(at).toUTCString() + '">' + Math.round((t0 - at) / 60000) + 'm</span>') + '</td>',
    ];
    rows += '<tr data-row data-item class="' + cls(f) + (f.r() < 0.3 ? ' zE' : '') + '" jsaction="' + jsa(f) + '" jscontroller="' + cls(f, 1) + '" role="row" tabindex="-1">' + cells.join('') + '</tr>';
  }
  // Preloaded, hidden conversation views and menus: Gmail keeps thousands of such nodes in the DOM.
  let hidden = '';
  for (let c = 0; c < 62; c++) {
    let msgs = '';
    for (let m = 0; m < 6; m++) {
      const p = f.person();
      let paras = '';
      for (let k = 0; k < 8; k++) paras += '<div dir="ltr" class="' + cls(f) + '">' + wrap(f, 2, '<span>' + esc(f.sentence(12, 30)) + '.</span>') + '</div>';
      msgs += '<div class="adn ads" data-message-id="#msg-f:' + (seed * 1e6 + c * 100 + m) + '" jsaction="' + jsa(f) + '"><div class="gs"><span class="gD" email="' + esc(p.email) + '" name="' + esc(p.name) + '">' + esc(p.name) + '</span>' + wrap(f, 3, '<span class="g3" data-at="' + (t0 - m * 3600000) + '">' + (m + 1) + 'h</span>') + paras + '</div></div>';
    }
    hidden += '<div class="hid" role="list" data-thread="' + c + '">' + msgs + '</div>';
  }
  const menus = hiddenMenus(f, 60);
  const body = '<div class="nH" style="display:flex"><nav style="width:240px;flex:none" class="' + cls(f) + '"><div class="T-I" role="button">Compose</div>' + nav + '</nav>' +
    '<main style="flex:1;min-width:0"><div class="' + cls(f) + '"><input aria-label="Search mail" placeholder="Search mail" style="width:60%"><span>' + esc(me.email) + '</span></div>' +
    '<table role="grid" class="F cf zt" style="width:100%;table-layout:fixed"><tbody>' + rows + '</tbody></table></main></div>' + hidden + menus;
  return page('Inbox (' + f.int(100, 4000) + ') - ' + me.email + ' - Mail', css('gmail', 1_500_000), body, 100);
}

function feedPage(seed, kind) {
  const f = Fake.make(seed + kind.length * 101);
  const t0 = Date.now();
  const n = kind === 'yt' ? 120 : kind === 'x' ? 120 : 90;
  let items = '';
  for (let i = 0; i < n; i++) {
    const p = f.person();
    const img = '<img src="/_/img/' + ((seed * 31 + i) % 200) + '.svg" width="' + (kind === 'yt' ? 360 : 480) + '" height="' + (kind === 'yt' ? 202 : 270) + '" alt="' + esc(f.sentence(2, 5)) + '" loading="lazy">';
    const actions = ['Reply', 'Repost', 'Like', 'Views', 'Bookmark', 'Share'].map((a) => '<div role="button" aria-label="' + a + '" class="' + cls(f) + '" data-live>' + wrap(f, 3, '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 2l3 7h7l-6 4 2 7-6-4-6 4 2-7-6-4h7z"></path></svg><span data-count>' + f.int(0, 9000) + '</span>') + '</div>').join('');
    let body;
    if (kind === 'yt') body = wrap(f, 4, img) + '<div class="' + cls(f) + '">' + actions + '</div>' + wrap(f, 4, '<a id="video-title" href="#v' + i + '" title="' + esc(f.sentence(5, 12)) + '">' + esc(f.sentence(5, 12)) + '</a>') + wrap(f, 2, '<a class="channel" href="#c' + i + '">' + esc(p.company) + '</a>') + wrap(f, 2, '<span data-count>' + f.int(1000, 900000) + '</span> views · <span data-at="' + (t0 - i * 7200000) + '">' + (i + 1) + 'h</span>');
    else if (kind === 'x') body = wrap(f, 2, '<img class="avatar" src="/_/img/' + (i % 50) + '.svg" width="40" height="40" alt="' + esc(p.name) + '">') + wrap(f, 3, '<span data-testid="User-Name">' + esc(p.name) + '</span> <span>@' + esc(p.first.toLowerCase() + p.last.toLowerCase()) + '</span> · <time data-at="' + (t0 - i * 600000) + '">' + (i + 1) + 'm</time>') + wrap(f, 2, '<div data-testid="tweetText" lang="en">' + esc(f.sentence(12, 40)) + '</div>') + (i % 3 === 0 ? img : '') + '<div role="group" class="' + cls(f) + '">' + actions + '</div>';
    else body = wrap(f, 3, '<img class="avatar" src="/_/img/' + (i % 50) + '.svg" width="48" height="48" alt="' + esc(p.name) + '"><span class="feed-shared-actor__name">' + esc(p.name) + '</span><span>' + esc(p.company) + '</span>') + wrap(f, 2, '<div class="feed-shared-text">' + esc(f.sentence(20, 60)) + '</div>') + (i % 2 === 0 ? img : '') + wrap(f, 2, '<span data-count>' + f.int(0, 3000) + '</span> reactions') + '<div class="' + cls(f) + '">' + actions + '</div>';
    items += '<article data-item class="' + cls(f) + '" jsaction="' + jsa(f) + '" style="padding:12px;border-bottom:1px solid #ddd">' + body + '</article>';
  }
  let rail = '';
  for (let i = 0; i < 40; i++) rail += '<div class="' + cls(f) + '">' + wrap(f, 3, '<span>' + esc(f.sentence(2, 6)) + '</span><span data-count>' + f.int(1, 999) + '</span>') + '</div>';
  const layout = kind === 'yt'
    ? '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:16px;padding:16px">' + items + '</div>'
    : '<div style="display:flex;gap:24px;justify-content:center"><main style="width:600px">' + items + '</main><aside style="width:320px">' + rail + '</aside></div>';
  const title = kind === 'yt' ? 'YouTube' : kind === 'x' ? 'Home / X' : 'Feed | LinkedIn';
  return page(title, css(kind, kind === 'yt' ? 600_000 : 450_000), '<header class="' + cls(f) + '" style="height:56px;position:sticky;top:0;background:#fff;z-index:2"><input aria-label="Search" placeholder="Search"></header>' + layout + hiddenMenus(f, kind === 'yt' ? 90 : 60), kind === 'x' ? 250 : 330);
}

export function heavyPage(type, seed) {
  if (type === 'gmail') return gmail(seed);
  return feedPage(seed, type);
}
