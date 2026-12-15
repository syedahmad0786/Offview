// Keyboard cheat sheet: a dialog listing shortcuts, opened with "?" on every page.
// sections: [{ title, items: [{ keys: ['Alt', 'Shift', 'R'] | [['J'], ['K']], label }] }]
// A key list is one chord; a list of lists is alternatives ("J or K").
import { icon } from './icons.js';
import { applyShortcut } from './shortcut.js';
import { isMacPlatform, modKeys } from '../core/viewer-keys.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KEY_NAMES = { ArrowLeft: 'Left arrow', ArrowRight: 'Right arrow', ArrowUp: 'Up arrow', ArrowDown: 'Down arrow', Space: 'Space', Del: 'Delete', Esc: 'Escape', '⌘': 'Command' };
const KEY_GLYPHS = { ArrowLeft: '\u2190', ArrowRight: '\u2192', ArrowUp: '\u2191', ArrowDown: '\u2193' };

function chord(keys) {
  return keys.map((k) => `<kbd class="kbd" aria-label="${esc(KEY_NAMES[k] || k)}">${esc(KEY_GLYPHS[k] || k)}</kbd>`).join('<span class="cs-plus" aria-hidden="true">+</span>');
}

export function keysHtml(keys, sep) {
  const alts = Array.isArray(keys[0]) ? keys : [keys];
  return alts.map(chord).join(sep === ' ' ? '' : '<span class="cs-or">or</span>');
}

const STYLE = `
.cs-dlg { width: 680px; }
.cs-dlg:focus-visible { outline: none; }
.cs-dlg .dlg-body { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 32px; padding: 4px 20px 20px; max-height: min(70vh, 560px); overflow: auto; }
.cs-sec { break-inside: avoid; padding-top: 8px; }
.cs-sec h3 { font-size: var(--t-14); font-weight: 630; letter-spacing: -.02em; color: var(--ink); padding: 4px 0 8px; border-bottom: 1px solid var(--line); margin-bottom: 4px; }
.cs-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 34px; font-size: var(--t-13); }
.cs-dlg .kbd { min-width: 22px; height: 22px; padding-inline: 5px; font-size: 12px; background: var(--panel); color: var(--ink); }
.cs-keys { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.cs-plus, .cs-or { color: var(--ink-3); font-size: 11px; }
.cs-or { padding: 0 2px; }
.cs-hint { background: var(--panel); color: var(--ink-2); font-size: var(--t-12); padding: 12px 20px; }
@media (max-width: 720px) { .cs-dlg .dlg-body { grid-template-columns: 1fr; } }
`;

let dlg = null;
function ensure() {
  if (dlg) return dlg;
  if (!document.getElementById('cs-style')) {
    const st = document.createElement('style');
    st.id = 'cs-style';
    st.textContent = STYLE;
    document.head.appendChild(st);
  }
  dlg = document.createElement('dialog');
  dlg.className = 'dlg cs-dlg';
  dlg.tabIndex = -1;
  dlg.setAttribute('aria-labelledby', 'cs-title');
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  document.body.appendChild(dlg);
  return dlg;
}

export function openCheatsheet(sections) {
  const d = ensure();
  d.innerHTML = `<div class="dlg-head"><h2 id="cs-title">Keyboard shortcuts</h2>
    <button class="btn btn-ghost btn-icon" type="button" data-close aria-label="Close">${icon('x', 16)}</button></div>
    <div class="dlg-body">${(sections || []).map((s) => `<section class="cs-sec" aria-label="${esc(s.title)}"><h3>${esc(s.title)}</h3>
      ${s.items.map((it) => `<div class="cs-row"><span>${esc(it.label)}</span><span class="cs-keys"${it.record ? ' data-shortcut' : ''}>${keysHtml(it.keys, it.sep)}</span></div>`).join('')}</section>`).join('')}</div>
    <p class="cs-hint">Press <kbd class="kbd">?</kbd> on any Offview page to see this again.</p>`;
  d.querySelector('[data-close]').addEventListener('click', () => d.close());
  if (!d.open) { d.showModal(); d.focus(); }
  applyShortcut(d);
  return d;
}

export function isTyping(e) {
  const t = e.target;
  return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

export function installCheatsheet(sections) {
  const onKey = (e) => {
    if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey || isTyping(e)) return;
    if (document.querySelector('dialog[open]:not(.cs-dlg)')) return;
    e.preventDefault();
    if (dlg && dlg.open) dlg.close();
    else openCheatsheet(typeof sections === 'function' ? sections() : sections);
  };
  document.addEventListener('keydown', onKey);
  return () => document.removeEventListener('keydown', onKey);
}

// Shortcuts shared by every Offview page, for the cheat sheet and the Settings > Keyboard list.
export const GLOBAL_SHORTCUTS = {
  title: 'Everywhere',
  items: [
    { keys: ['Alt', 'Shift', 'R'], label: 'Start or stop recording', record: true },
    { keys: ['?'], label: 'Show keyboard shortcuts' },
  ],
};

export const LIBRARY_SHORTCUTS = {
  title: 'Library',
  items: [
    { keys: ['/'], label: 'Search recordings' },
    { keys: [['ArrowLeft'], ['ArrowRight'], ['ArrowUp'], ['ArrowDown']], sep: ' ', label: 'Move between recordings' },
    { keys: ['Enter'], label: 'Open the recording' },
    { keys: ['F2'], label: 'Rename' },
    { keys: ['Del'], label: 'Delete' },
  ],
};

const mac = isMacPlatform();
export const COMMAND_KEYS = modKeys('K', { mac });
export const VIEWER_SHORTCUTS = {
  title: 'Studio',
  items: [
    { keys: [['Space'], ['K']], label: 'Play or pause' },
    { keys: [['J'], ['L']], label: 'Slower or faster' },
    { keys: [['ArrowLeft'], ['ArrowRight']], label: 'Seek' },
    { keys: [[','], ['.']], label: 'Previous or next step' },
    { keys: [['I'], ['O']], label: 'Set in and out points' },
    { keys: COMMAND_KEYS, label: 'Command menu' },
    { keys: modKeys('Z', { mac }), label: 'Undo' },
    { keys: [']'], label: 'Show or hide the steps pane' },
    { keys: ['\\'], label: 'Show or hide the conversation pane' },
    { keys: ['E'], label: 'Export' },
    { keys: ['C'], label: 'Copy SOP' },
  ],
};
