// The real start/stop shortcut. Chrome does not grant a suggested key that another installed extension
// already holds, so the key is read from chrome.commands and, when unassigned, every place that advertises
// it offers "Set a shortcut" (the browser's shortcuts page) instead of a key that does nothing.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let cached;
// '' when unassigned, the key string ("Alt+Shift+R") when assigned, null outside the extension.
export async function recordShortcut() {
  if (cached !== undefined) return cached;
  try {
    if (!(globalThis.chrome && chrome.commands && chrome.commands.getAll)) return (cached = null);
    const all = await chrome.commands.getAll();
    const c = all.find((x) => x.name === 'toggle-recording');
    cached = c ? (c.shortcut || '') : '';
  } catch (e) { cached = null; }
  return cached;
}

export function shortcutKeys(s) {
  if (!s) return [];
  return s.includes('+') ? s.split('+').map((k) => k.trim()).filter(Boolean) : [s];
}

export function openShortcutSettings() {
  try { chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); } catch (e) { /* not in the extension */ }
}

// Fill every [data-shortcut] element: kbd keys when assigned, a "Set a shortcut" button when not.
// data-shortcut-prefix adds text before the keys ("or press").
export async function applyShortcut(root = document) {
  const s = await recordShortcut();
  if (s === null) { for (const el of root.querySelectorAll('[data-shortcut]')) el.setAttribute('data-shortcut-ready', ''); return s; }
  for (const el of root.querySelectorAll('[data-shortcut]')) {
    el.setAttribute('data-shortcut-ready', '');
    const prefix = el.dataset.shortcutPrefix ? esc(el.dataset.shortcutPrefix) + ' ' : '';
    if (s) {
      const keys = shortcutKeys(s);
      el.innerHTML = prefix + keys.map((k) => `<kbd class="kbd">${esc(k)}</kbd>`).join('');
      el.setAttribute('aria-label', 'Shortcut ' + keys.join(' '));
    } else {
      el.innerHTML = `<button type="button" class="btn btn-ghost btn-sm abx-set-shortcut">Set a shortcut</button>`;
      el.setAttribute('aria-label', 'No shortcut assigned');
      el.querySelector('button').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openShortcutSettings(); });
    }
  }
  return s;
}

// Plain-text form for sentences and toasts.
export function shortcutText(s, fallback = '') {
  if (s === null) return fallback;
  return s ? shortcutKeys(s).join('+') : '';
}
