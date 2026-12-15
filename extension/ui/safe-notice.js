// The recovery notice (panel, Studio library and replay): what came back after the browser closed without warning
// and what did not, from the worker's report (safe.report). Dismissing it anywhere clears it everywhere.
import { icon } from './icons.js';
import { esc } from '../core/format.js';
import { redactPlain } from './mask.js';
import { safeNotice, recordingMarks } from '../core/safe-notice.js';

export const REPORT_KEY = 'abxSafeReport';
const clean = (n) => redactPlain(n, {});

async function send(msg) {
  try { return await chrome.runtime.sendMessage(msg); } catch (e) { return null; }
}

function html(notice, href) {
  const warn = notice.tone === 'warn';
  const para = (s) => '<p>' + s.map((p) => typeof p === 'string' ? esc(p) : '<a href="' + esc(href(p.id)) + '" data-sn-id="' + esc(p.id) + '">' + esc(p.name) + '</a>').join('') + '</p>';
  return '<div class="sn' + (warn ? ' sn-warn' : '') + '">' + icon(warn ? 'triangle-alert' : 'refresh-cw', 16) +
    '<div class="sn-body">' + notice.sentences.map(para).join('') + '</div>' +
    '<button type="button" class="btn btn-sm sn-x" data-sn-dismiss aria-label="Dismiss this notice about restored recordings">Dismiss</button></div>';
}

// box: an element that stays in the page (it carries role="status"). opts: { only?: recording id, open?(id): open
// a recording yourself (the panel), nameOf?(item), onChange?(shown), afterDismiss?() }.
export function mountSafeNotice(box, opts = {}) {
  if (!box || typeof chrome === 'undefined' || !chrome.runtime?.id) return { refresh() {} };
  box.setAttribute('role', 'status');
  box.setAttribute('aria-live', 'polite');
  box.classList.add('sn-box');
  const href = (id) => 'viewer.html?session=' + encodeURIComponent(id);
  let sig = null;
  const show = (report) => {
    const notice = safeNotice(report, { only: opts.only, nameOf: opts.nameOf, clean });
    const next = notice ? html(notice, href) : '';
    if (next === sig) return;
    sig = next;
    box.innerHTML = next;
    opts.onChange?.(!!next);
  };
  box.addEventListener('click', async (e) => {
    const link = e.target.closest('[data-sn-id]');
    if (link && opts.open) { e.preventDefault(); opts.open(link.dataset.snId); return; }
    if (!e.target.closest('[data-sn-dismiss]')) return;
    const hadFocus = box.contains(document.activeElement);
    show(null);
    await send({ cmd: 'safe.dismiss' });
    if (hadFocus) opts.afterDismiss?.();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && REPORT_KEY in changes) show(changes[REPORT_KEY].newValue || null);
  });
  const refresh = async () => { const r = await send({ cmd: 'safe.report' }); show(r && !r.error ? r.report || null : null); };
  refresh();
  return { refresh };
}

// Small marks for a recording (library card, Studio header): Interrupted, Damaged. The detail is the tooltip and is
// read out with the mark.
export function marksHtml(s, cls = '') {
  return recordingMarks(s).map((m) => '<span class="badge ' + (m.kind === 'damaged' ? 'badge-damaged' : 'badge-warn') + (cls ? ' ' + cls : '') + '" data-mark="' + m.kind + '" title="' + esc(m.detail) + '">' +
    icon('triangle-alert', 12) + esc(m.label) + '<span class="sr-only">: ' + esc(m.detail) + '</span></span>').join('');
}
