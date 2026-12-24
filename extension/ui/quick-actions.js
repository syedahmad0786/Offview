// One-click "Export video" and "Copy SOP" for a finished recording, on the Library cards and the control panel's
// recent list. Export video opens Studio with export=video (viewer.js starts the default export once); Copy SOP runs
// Studio's own SOP path (core/studio-sop.js) in this page and writes the clipboard here.
import { UNFINISHED } from '../core/password-cleaning.js';
import { recordingSopMarkdown, sopNotReady } from '../core/studio-sop.js';
import { exportBlurred } from '../core/studio-page.js';

export const exportVideoPath = (id) => 'viewer.html?session=' + encodeURIComponent(id) + '&export=video';

// offer: show the buttons (finished, not discarded, not the running recording). sopReason: why Copy SOP waits.
export function quickActions(s, activeId = null) {
  const offer = !!s && !!s.id && !!s.endedAt && !s.discardedAt && !s.recording && s.id !== activeId;
  return { offer, sopReason: offer ? (s.saving ? 'Still saving this recording. Try again in a moment.' : sopNotReady(s)) : null };
}

// compact (the control panel's recent rows, which stay one row high): icon-only buttons beside the row, named for
// the recording, with the words as tooltips. name must already be redacted for display.
export function quickActionsHtml(s, activeId, { icon, esc, cls = '', compact = false, name = '' }) {
  const q = quickActions(s, activeId);
  if (!q.offer) return '';
  const why = q.sopReason ? 'qa-why-' + esc(s.id) : '';
  const btn = 'btn btn-sm' + (compact ? ' btn-ghost btn-icon' : '');
  const of = compact && name ? ': ' + esc(name) : '';
  const tip = (text) => (compact ? ' aria-label="' + text + of + '" data-tip="' + text + '" data-tip-pos="top"' : '');
  const words = compact ? ' sr-only' : '';
  return '<div class="qa' + (cls ? ' ' + cls : '') + '" role="group" aria-label="Quick export">' +
    '<button type="button" class="' + btn + ' qa-video" data-act="quick-video"' + tip('Export video') + '>' + icon('film', compact ? 16 : 14) + '<span' + (compact ? ' class="sr-only"' : '') + '>Export video</span></button>' +
    '<button type="button" class="' + btn + ' qa-sop" data-act="quick-sop"' + tip('Copy SOP') + (q.sopReason ? ' disabled aria-describedby="' + why + '"' : '') + '>' +
      icon('copy', compact ? 16 : 14) + '<span class="qa-label' + words + '">Copy SOP</span></button>' +
    (q.sopReason ? '<span class="qa-why' + words + '" id="' + why + '">' + esc(q.sopReason) + '</span>' : '') + '</div>';
}

let shared = null;
async function deps() {
  shared ||= (async () => {
    await import('../shared/words.js');
    await import('../shared/given-names.js');
    await import('../shared/place-names.js');
    await import('../shared/privacy.js');
    await import('../shared/detect.js');
    const [dbm, routes, store] = await Promise.all([import('../db.js'), import('../core/routes.js'), import('../screen/store.js')]);
    return { dbm, relabel: routes.navLabel || routes.routeLabel || null, store };
  })();
  return shared;
}

// Resolves { steps } once the clipboard holds the SOP; rejects with an Error whose message is shown as is.
export async function copyRecordingSop(id) {
  const { dbm, relabel, store } = await deps();
  const own = await dbm.openDB();
  let session;
  try {
    if (!(await dbm.cleanRecording(own, id))) throw new Error(UNFINISHED + ' Open it in Studio to export it.');
    session = await dbm.get(own, 'sessions', id);
  } finally { own.close?.(); }
  const P = globalThis.ABX.privacy;
  const settings = P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]);
  const lanes = async (sessionId) => {
    const db = await store.openScreenDB();
    try { return await store.getLanes(db, sessionId); } finally { db.close?.(); }
  };
  const { md, steps } = await recordingSopMarkdown(id, { dbm, settings, P, D: globalThis.ABX.detect, relabel, lanes, covered: exportBlurred(settings, session) });
  try { await navigator.clipboard.writeText(md); }
  catch (e) { throw new Error('Clipboard is blocked here. Open the recording and use Export > SOP.'); }
  return { steps };
}

// The button's own confirmation: a short label change, then back.
export async function runCopySop(button, id, report) {
  if (button.disabled || button.getAttribute('aria-busy') === 'true') return;
  const label = button.querySelector('.qa-label');
  clearTimeout(button.qaReset);
  button.setAttribute('aria-busy', 'true');
  label.textContent = 'Copying…';
  try {
    const { steps } = await copyRecordingSop(id);
    label.textContent = 'Copied';
    report?.(`SOP copied · ${steps} steps`, 'copy');
    button.qaReset = setTimeout(() => { label.textContent = 'Copy SOP'; }, 2000);
  } catch (e) {
    label.textContent = 'Copy SOP';
    report?.(e.message || 'The SOP could not be copied.', 'triangle-alert');
  } finally {
    button.removeAttribute('aria-busy');
  }
}
