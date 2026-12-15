// Studio shell: the one header that library (Recordings), viewer and settings share. Each page's header is
// <header class="appbar shell" data-shell="recordings|settings|viewer"> with an empty .shell-lead (filled here:
// brand + Recordings / Settings nav), then .shell-ctx (the page's own context: search, the recording's name)
// and .shell-actions (the page's actions, help last). Opening Studio never starts a recording.
import { BRAND_MARK } from './brand.js';
import { icon } from './icons.js';

export const SHELL_PAGES = [
  { id: 'recordings', href: 'library.html', label: 'Recordings', ic: 'library' },
  { id: 'settings', href: 'settings.html', label: 'Settings', ic: 'settings' },
];

export function shellLeadHtml(current) {
  const nav = SHELL_PAGES.map((p) => '<a class="shell-link" href="' + p.href + '"' + (p.id === current ? ' aria-current="page"' : '') + '>' + icon(p.ic, 16) + '<span>' + p.label + '</span></a>').join('');
  return '<a class="brand shell-brand" href="library.html" aria-label="Offview Studio: recordings">' + BRAND_MARK + '<span>Offview</span><span class="shell-tag">Studio</span></a>' +
    '<nav class="shell-nav" aria-label="Studio">' + nav + '</nav>';
}

export function mountShell(root = document) {
  const head = root.querySelector('[data-shell]');
  if (!head) return null;
  const lead = head.querySelector('.shell-lead');
  if (lead && !lead.childElementCount) lead.innerHTML = shellLeadHtml(head.dataset.shell);
  fitShell(head);
  return head;
}

// The header always fits the window: when its items need more room than there is, it steps down until they fit
// (data-fit 1: nav labels become icons; 2: action labels become icons; 3: the meta line and brand word go).
// The recording's name and the meta line truncate first (CSS). Labels stay readable to screen readers.
export const FIT_LEVELS = 3;
export function shellOverflows(head) {
  const vw = document.documentElement.clientWidth;
  const r = head.getBoundingClientRect();
  const ctx = head.querySelector('.shell-ctx');
  return head.scrollWidth > head.clientWidth + 0.5 || r.right > vw + 0.5 || r.left < -0.5 || document.documentElement.scrollWidth > vw + 0.5 ||
    !!(ctx && ctx.scrollWidth > ctx.clientWidth + 0.5);
}
export function fitShell(head) {
  if (!head || head.__abxFit) return;
  let busy = false;
  const fit = () => {
    if (busy) return;
    busy = true;
    let lvl = 0;
    head.dataset.fit = '0';
    while (lvl < FIT_LEVELS && shellOverflows(head)) head.dataset.fit = String(++lvl);
    busy = false;
  };
  head.__abxFit = fit;
  const ro = new ResizeObserver(() => fit());
  ro.observe(document.documentElement);
  ro.observe(head);
  new MutationObserver(() => fit()).observe(head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  head.addEventListener('input', () => fit());
  fit();
}
