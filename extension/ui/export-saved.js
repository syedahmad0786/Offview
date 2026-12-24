// One click from "saved" to the file. A file the browser downloaded can be shown in its folder; the path of any saved
// file can be copied, and stays on view to select. The two do not depend on each other: the browser answers "does the
// file still exist" from memory (it checks the disk later, and not more than once in ten seconds), so Show in folder is
// a best effort and Copy path is always there beside it.
import { fmtBytes } from '../core/format.js';
import { icon } from './icons.js';

// j: a finished job from core/export-queue.js ({ status, where, downloadId, bytes, partial }).
export const savedPath = j => (j?.status === 'done' && typeof j.where === 'string' && /[\\/]/.test(j.where) ? j.where : '');
export const canShow = (j, api = globalThis.chrome) => j?.status === 'done' && Number.isInteger(j.downloadId) && typeof api?.downloads?.show === 'function';

// Asks the browser to open the file's folder. Returns words for the person only when the browser no longer knows the
// download; whether the file itself is still there is not known here.
export async function showInFolder(j, api = globalThis.chrome) {
  if (!canShow(j, api)) return '';
  const found = await api.downloads.search({ id: j.downloadId }).catch(() => null);
  if (Array.isArray(found) && !found.length) return 'The browser no longer lists this download.' + (savedPath(j) ? ' Its path can still be copied.' : '');
  api.downloads.show(j.downloadId);
  return '';
}

// true when the path is on the clipboard
export async function copyPath(j, clipboard = globalThis.navigator?.clipboard) {
  if (!savedPath(j)) return false;
  try { await clipboard.writeText(savedPath(j)); return true; } catch { return false; }
}

export const savedTitle = (j, clean) => (j.partial ? (clean ? 'Clean lanes' : 'Video') + ' partly saved: stopped before the end' : clean ? 'Clean lanes saved' : 'Video saved') + (j.bytes ? ' · ' + fmtBytes(j.bytes) : '');

// Puts the place and its buttons into a save card: card has a [role=status] line and a .xbar-foot with its buttons.
export function addPlace(card, j) {
  const line = card.querySelector('[role=status]'), foot = card.querySelector('.xbar-foot');
  line.textContent = savedPath(j) || (j.where || '');
  line.classList.add('xsaved-path');
  const say = (text) => {
    let note = card.querySelector('.xsaved-note');
    if (!note) { note = document.createElement('span'); note.className = 'xsaved-note'; line.after(note); }
    note.textContent = text;
  };
  const button = (label, primary, run) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-sm' + (primary ? ' btn-primary' : '');
    b.textContent = label;
    b.onclick = async () => { b.disabled = true; try { await run(); } finally { b.disabled = false; } };
    foot.appendChild(b);
  };
  if (savedPath(j)) button('Copy path', !canShow(j), async () => say(await copyPath(j) ? 'Path copied.' : 'Select the path above and copy it.'));
  if (canShow(j)) button('Show in folder', true, async () => { const said = await showInFolder(j); if (said) say(said); });
}

// The same two for a row of the export list (ui/export-jobs.js), as HTML: the row has no room for two labels.
export const placeButtons = (j) => (canShow(j) ? '<button type="button" class="btn btn-sm" data-export-show>Show in folder</button>' : '') +
  (savedPath(j) ? '<button type="button" class="btn btn-ghost btn-icon btn-sm" data-export-copy aria-label="Copy the file\'s path" data-tip="Copy the file\'s path">' + icon('copy', 14) + '</button>' : '');

// Studio's card for a video that a background export saved. It stays until it is dismissed: the person may be away.
export function savedCard(j, { clean = false } = {}) {
  const card = document.createElement('section');
  card.className = 'xdelivery xsaved';
  card.innerHTML = '<b></b><span role="status"></span><div class="xbar-foot"><span class="grow"></span><button type="button" class="btn btn-sm">Dismiss</button></div>';
  card.querySelector('b').textContent = savedTitle(j, clean);
  card.querySelector('button').onclick = () => card.remove();
  addPlace(card, j);
  document.body.appendChild(card);
  return card;
}
