// Command menu: Cmd/Ctrl+K opens one searchable list of everything Studio can do, so the header keeps
// six controls. Plain JS, no build; the model (an input that filters a grouped list, arrows move, Enter runs)
// follows cmdk (MIT, idea only; no code copied). commands(): [{ id, label, group, keys?: string[], hint?, words?,
// run() }], read each time the menu opens so labels follow state ("Blur on" / "Reveal").
import { icon } from './icons.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

// Higher is better; null when the query does not match. Whole label prefix > word prefixes > initials ("bo" for
// "Blur options") > substring > the query's letters in order.
export function scoreCommand(cmd, query) {
  const q = norm(query).trim();
  if (!q) return 0;
  const label = norm(cmd.label), hay = label + ' ' + norm(cmd.group) + ' ' + norm((cmd.words || []).join(' '));
  if (label.startsWith(q)) return 400 - label.length;
  const words = hay.split(/[^a-z0-9]+/).filter(Boolean);
  const parts = q.split(/\s+/);
  if (parts.every((p) => words.some((w) => w.startsWith(p)))) return 300 - label.length;
  const initials = label.split(/[^a-z0-9]+/).filter(Boolean).map((w) => w[0]).join('');
  if (q.length > 1 && !q.includes(' ') && initials.startsWith(q)) return 250 - label.length;
  if (hay.includes(q)) return 200 - hay.indexOf(q);
  let i = 0;
  for (const ch of label) if (ch === q[i]) i++;
  return i === q.length && q.length > 1 ? 100 - label.length : null;
}

// Matching commands, best first; with no query, in their given order.
export function filterCommands(cmds, query) {
  const scored = [];
  cmds.forEach((c, i) => { const s = scoreCommand(c, query); if (s != null) scored.push({ c, s, i }); });
  if (norm(query).trim()) scored.sort((a, b) => b.s - a.s || a.i - b.i);
  return scored.map((x) => x.c);
}

let seq = 0;
export function createCommandMenu({ commands, placeholder = 'Type a command or search', label = 'Commands' }) {
  const n = ++seq;
  const dlg = document.createElement('dialog');
  dlg.className = 'dlg cmdk';
  dlg.id = 'cmdk';
  dlg.setAttribute('aria-label', label);
  dlg.innerHTML = '<div class="cmdk-search">' + icon('search', 16) +
    '<input class="cmdk-input" type="text" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="cmdk-list-' + n + '" autocomplete="off" spellcheck="false" aria-label="' + esc(label) + '" placeholder="' + esc(placeholder) + '"></div>' +
    '<div class="cmdk-list" id="cmdk-list-' + n + '" role="listbox" aria-label="' + esc(label) + '"></div>' +
    '<p class="cmdk-empty" role="status" aria-live="polite"></p>' +
    '<div class="cmdk-foot" aria-hidden="true"><span><kbd>\u2191</kbd><kbd>\u2193</kbd> move</span><span><kbd>Enter</kbd> run</span><span><kbd>Esc</kbd> close</span></div>';
  document.body.appendChild(dlg);
  const input = dlg.querySelector('.cmdk-input'), list = dlg.querySelector('.cmdk-list'), empty = dlg.querySelector('.cmdk-empty');
  let all = [], shown = [], active = 0;

  const optId = (i) => 'cmdk-' + n + '-o' + i;
  function paint() {
    shown = filterCommands(all, input.value);
    active = Math.max(0, Math.min(active, shown.length - 1));
    const grouped = !input.value.trim();
    let html = '', group = null;
    shown.forEach((c, i) => {
      if (grouped && c.group !== group) {
        if (group !== null) html += '</div>';
        group = c.group;
        html += '<div class="cmdk-group" role="group" aria-labelledby="' + optId(i) + 'g"><div class="cmdk-gh" id="' + optId(i) + 'g">' + esc(group) + '</div>';
      }
      html += '<div class="cmdk-opt" role="option" id="' + optId(i) + '" data-i="' + i + '" aria-selected="' + (i === active) + '">' +
        (c.ic ? icon(c.ic, 16) : '<span class="ic"></span>') + '<span class="cmdk-label">' + esc(c.label) + (c.hint ? '<small>' + esc(c.hint) + '</small>' : '') + '</span>' +
        (c.keys && c.keys.length ? '<span class="cmdk-keys">' + c.keys.map((k) => '<kbd>' + esc(k) + '</kbd>').join('') + '</span>' : '') + '</div>';
    });
    if (grouped && group !== null) html += '</div>';
    list.innerHTML = html;
    empty.textContent = shown.length ? '' : 'No command matches \u201c' + input.value.trim() + '\u201d.';
    sync();
  }
  function sync() {
    for (const el of list.querySelectorAll('.cmdk-opt')) el.setAttribute('aria-selected', String(Number(el.dataset.i) === active));
    if (shown.length) {
      input.setAttribute('aria-activedescendant', optId(active));
      list.querySelector('#' + optId(active))?.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }
  function run(i) {
    const c = shown[i];
    if (!c) return;
    dlg.close();
    c.run();
  }
  input.addEventListener('input', () => { active = 0; paint(); });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length) { active = (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length; sync(); }
    } else if (e.key === 'Home' && e.ctrlKey || e.key === 'PageUp') { e.preventDefault(); active = 0; sync(); }
    else if (e.key === 'End' && e.ctrlKey || e.key === 'PageDown') { e.preventDefault(); active = Math.max(0, shown.length - 1); sync(); }
    else if (e.key === 'Enter') { e.preventDefault(); run(active); }
    else if (e.key === 'Escape') { e.preventDefault(); dlg.close(); }
    else if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) { e.preventDefault(); dlg.close(); }
  });
  list.addEventListener('pointermove', (e) => { const o = e.target.closest('.cmdk-opt'); if (o && Number(o.dataset.i) !== active) { active = Number(o.dataset.i); sync(); } });
  list.addEventListener('click', (e) => { const o = e.target.closest('.cmdk-opt'); if (o) run(Number(o.dataset.i)); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

  return {
    el: dlg,
    get isOpen() { return dlg.open; },
    open() {
      if (dlg.open) return;
      all = commands().filter((c) => c && c.enabled !== false);
      input.value = '';
      active = 0;
      paint();
      dlg.showModal();
      input.focus();
    },
    close() { if (dlg.open) dlg.close(); },
    toggle() { if (dlg.open) dlg.close(); else this.open(); },
  };
}
