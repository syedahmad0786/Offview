// Content-script injection helpers (pure).

export const CONTENT_FILES = ['lib/afr-capture.js', 'shared/privacy.js', 'shared/detect.js', 'shared/diag.js', 'shared/labels.js', 'shared/recorder.js', 'shared/sanitize.js', 'shared/blank.js', 'shared/styles.js', 'content.js'];
export const CONTENT_MATCHES = ["http://*/*", "https://*/*"];

// Path rules are enforced at runtime; Chrome match patterns don't preserve our segment semantics.
export function excludeMatchesFor(patterns) {
  const out = new Set();
  for (const raw of patterns || []) {
    const p = String(raw || '').toLowerCase();
    if (!p) continue;
    if (p.includes('/')) continue;
    let host = p;
    if (host.startsWith('*.')) host = host.slice(2);
    if (!host || host.includes('*') || !/^[a-z0-9.-]+$/.test(host)) continue;
    out.add('*://' + host + '/*');
    out.add('*://*.' + host + '/*');
  }
  return [...out];
}

// Initial status of a tab at Start.
// An empty tab: there is no page in it that a recording could have missed.
export const isBlank = (url) => /^(?:about:blank(?:[?#].*)?|chrome:\/\/(?:newtab|new-tab-page)\/?)$/.test(url || '');

export function tabStatus(tab, isExcluded) {
  const url = (tab && (tab.url || tab.pendingUrl)) || '';
  if (!/^https?:/i.test(url)) return 'unsupported';
  if (isExcluded(url)) return 'excluded';
  if (tab.discarded) return 'discarded';
  if (tab.frozen) return 'frozen';
  return 'live';
}
