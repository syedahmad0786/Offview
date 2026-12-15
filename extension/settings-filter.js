// Settings > Filter settings: shows only the settings whose label or description matches what is typed, opens the
// Advanced folds that hold a match and hides sections with none. Every control stays in the page, so nothing about
// a setting changes. "/" focuses the box (unless you are typing in a field) and Escape clears it.
import { icon } from './ui/icons.js';
import { isTyping } from './ui/cheatsheet.js';

const ITEMS = '.opt, .st-block, .st-warn, .st-qitem, .st-about, .st-facts > li, .st-diag, #meter';
const main = document.getElementById('main');
const box = document.getElementById('st-filter');
const none = document.getElementById('st-nomatch');
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const textOf = (el) => norm(el.textContent + ' ' + [...el.querySelectorAll('[title]')].map((t) => t.title).join(' '));
let before = null; // each fold's open state before the filter opened or hid it

box.insertAdjacentHTML('beforebegin', icon('search', 16));

function apply() {
  try { filter(); } finally { window.dispatchEvent(new Event('abx-settings-filter')); }
}
function filter() {
  const words = norm(box.value).split(' ').filter(Boolean);
  const hit = (el) => { const t = textOf(el); return words.every((w) => t.includes(w)); };
  main.querySelectorAll('.st-out, .st-first').forEach((el) => el.classList.remove('st-out', 'st-first'));
  main.classList.toggle('is-filtering', words.length > 0);
  if (!words.length) {
    if (before) for (const [d, open] of before) if (d.isConnected) d.open = open;
    before = null;
    none.textContent = '';
    return;
  }
  if (!before) before = new Map([...main.querySelectorAll('details')].map((d) => [d, d.open]));
  let found = 0;
  for (const sec of main.querySelectorAll('.st-sec')) {
    const h = sec.querySelector('h2');
    if (h && hit(h)) { found++; for (const d of sec.querySelectorAll('details')) if (before.has(d)) d.open = before.get(d); continue; }
    const items = [...sec.querySelectorAll(ITEMS)].filter((el) => !el.classList.contains('hidden'));
    const match = new Set(items.filter(hit));
    const inner = (el) => items.filter((k) => k !== el && el.contains(k));
    // a match shows; a row inside a group shows when the group matched on its own words, not through another row
    for (const el of items) {
      if (match.has(el)) continue;
      const group = items.find((p) => p !== el && p.contains(el) && match.has(p));
      if (!group || inner(group).some((k) => match.has(k))) el.classList.add('st-out');
    }
    const seen = (el) => !el.closest('.st-out, .hidden');
    const firstOf = (box) => [...box.children].find((c) => (c.matches(ITEMS) || c.querySelector(ITEMS)) && seen(c) && (c.matches(ITEMS) || [...c.querySelectorAll(ITEMS)].some(seen)));
    for (const card of sec.querySelectorAll('.st-card')) {
      if (!card.querySelector(ITEMS)) continue;
      if (![...card.querySelectorAll(ITEMS)].some(seen)) { card.classList.add('st-out'); continue; }
      const first = firstOf(card);
      if (first) { first.classList.add('st-first'); if (first.matches('.st-facts')) { const li = firstOf(first); if (li) li.classList.add('st-first'); } }
    }
    for (const sub of sec.querySelectorAll('.st-sub')) {
      let n = sub.nextElementSibling;
      while (n && !n.classList.contains('st-card')) n = n.nextElementSibling;
      if (!n || n.classList.contains('st-out')) sub.classList.add('st-out');
    }
    for (const d of sec.querySelectorAll('details:not(.st-advanced)')) {
      if (!before.has(d)) before.set(d, d.open);
      const item = d.parentElement.closest(ITEMS);
      d.open = !!item && match.has(item) && seen(item) && hit(d) || before.get(d);
    }
    for (const d of sec.querySelectorAll('details.st-advanced')) {
      const has = [...d.querySelectorAll(ITEMS)].some((el) => match.has(el));
      d.open = has;
      d.classList.toggle('st-out', !has);
    }
    if (match.size) found++;
    else sec.classList.add('st-out');
  }
  const say = found ? '' : 'No settings match “' + box.value.trim() + '”';
  if (none.textContent === say + (say ? 'Clear' : '')) return;
  none.textContent = '';
  if (!say) return;
  none.insertAdjacentHTML('beforeend', '<span></span><button type="button" class="btn" id="st-filter-clear">Clear</button>');
  none.firstChild.textContent = say;
}

function clear() { box.value = ''; apply(); }

let raf = 0;
box.addEventListener('input', apply);
box.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !box.value) return;
  e.preventDefault();
  e.stopPropagation();
  clear();
});
none.addEventListener('click', (e) => { if (e.target.closest('#st-filter-clear')) { clear(); box.focus(); } });
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
  if (e.key === '/' && !isTyping(e)) { e.preventDefault(); box.focus(); box.select(); }
  else if (e.key === 'Escape' && box.value && e.target !== box && !isTyping(e)) { e.preventDefault(); clear(); }
});
// a nav link to a section the filter hides clears the filter
document.querySelector('.st-nav').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-sec]');
  const sec = a && document.getElementById(a.dataset.sec);
  if (sec && sec.classList.contains('st-out')) clear();
});
// lists and status lines redraw while the page is open: keep the filter applied to what is there now
new MutationObserver((list) => {
  if (!box.value.trim() || raf || list.every((m) => none.contains(m.target))) return;
  raf = requestAnimationFrame(() => { raf = 0; apply(); });
}).observe(main, { childList: true, subtree: true });
