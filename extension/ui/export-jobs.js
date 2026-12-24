// Background exports in the toolbar panel and Library: each job's progress, Cancel while it runs, Retry and Dismiss
// once it ended. State comes from the worker (core/export-queue.js) through chrome.storage.local.
import { icon } from './icons.js';
import { esc, fmtBytes } from '../core/format.js';
import { STATE_KEY, getReceipt, jobActive, jobLine } from '../core/export-jobs.js';
import { addPlace, copyPath, placeButtons, savedPath, showInFolder } from './export-saved.js';

const DAY = 24 * 60 * 60 * 1000;
const send = (op, id) => chrome.runtime.sendMessage({ exportJob: op, id }).catch(() => null);

// The Cloud upload review for a finished background export (core/cloud-upload.js), from the copy the export kept.
export async function offerReceiptUpload(j, { open = false } = {}) {
  const { offerCloudUpload } = await import('../core/cloud-upload.js');
  let blob;
  try { blob = await getReceipt(j.id); } catch { return false; }
  const card = document.createElement('section');
  card.className = 'xdelivery';
  card.innerHTML = '<b></b><span role="status"></span><div class="xbar-foot"><span class="grow"></span><button class="btn btn-sm">Dismiss</button></div>';
  card.querySelector('b').textContent = `Video saved · ${fmtBytes(blob.size)}`;
  card.querySelector('button').onclick = () => card.remove();
  addPlace(card, j);
  card.hidden = open;
  document.body.appendChild(card);
  await offerCloudUpload(card, { blob, ...j.receipt });
  const upload = [...card.querySelectorAll('button')].find(b => b.textContent === 'Upload to Offview Cloud');
  if (!upload) { card.remove(); return false; }
  if (open) {
    upload.click();
    document.querySelector('dialog.cloud-review')?.addEventListener('close', () => card.remove(), { once: true });
  }
  return true;
}

let upload = false;
function row(j) {
  const active = jobActive(j);
  const pct = Math.round(Math.min(1, Math.max(0, j.frac || 0)) * 100);
  const size = j.status === 'done' && j.bytes ? ' · ' + fmtBytes(j.bytes) : '';
  const ic = j.status === 'done' && !j.partial ? 'check' : active ? 'film' : j.status === 'cancelled' ? 'x' : 'triangle-alert';
  const where = j.status === 'done' && j.where ? j.where.split(/[\\/]/).pop() : '';
  const line = j.status === 'done' ? jobLine({ ...j, where }) + size : jobLine(j);
  // the copy kept inside Offview for the Cloud upload review takes disk space until the job is discarded
  const kept = j.status === 'done' && j.receipt ? `A copy${j.bytes ? ' (' + fmtBytes(j.bytes) + ')' : ''} stays in Offview for the Cloud upload until you discard this.` : '';
  return `<li class="xj" data-export-job="${esc(j.id)}" data-status="${esc(j.status)}">
    <span class="xj-ic">${icon(ic, 16)}</span>
    <div class="xj-body"><b class="xj-title">${esc(j.title || 'Video')}</b>
      <span class="xj-line" role="status">${esc(line)}</span>${kept ? `<span class="xj-line xj-kept">${esc(kept)}</span>` : ''}
      ${active ? `<div class="progress" role="progressbar" aria-label="Export progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>` : ''}</div>
    <div class="xj-acts">${active ? (j.status === 'delivering' ? '' : '<button type="button" class="btn btn-sm" data-export-cancel>Cancel</button>')
      : (j.status !== 'done' ? '<button type="button" class="btn btn-sm btn-primary" data-export-retry>Retry</button>' : '') +
        placeButtons(j) +
        (j.status === 'done' && j.receipt && upload ? '<button type="button" class="btn btn-sm" data-export-upload>Upload to Offview Cloud</button>' : '') +
        `<button type="button" class="btn btn-ghost btn-icon btn-sm" data-export-dismiss aria-label="Discard ${esc(j.title || 'export')}${j.status === 'done' ? '' : ' and its export data'}" data-tip="${j.status === 'done' ? (j.receipt ? 'Discard (removes the copy kept for Cloud upload; the saved file stays)' : 'Discard (the saved file stays)') : 'Discard (Retry will no longer be possible)'}">${icon('x', 14)}</button>`}</div>
  </li>`;
}

// Mounts the list into section (hidden while there is nothing to show) and keeps it current.
export function mountExportJobs(section, list, { max = 4, cloud = false } = {}) {
  upload = cloud;
  if (!globalThis.chrome?.storage?.onChanged) return Promise.resolve();
  const render = all => {
    const now = Date.now();
    const shown = (Array.isArray(all) ? all : []).filter(j => jobActive(j) || now - (j.endedAt || j.updatedAt || 0) < DAY).slice(-max).reverse();
    section.classList.toggle('hidden', !shown.length);
    section.hidden = !shown.length;
    const html = shown.map(row).join('');
    if (list.innerHTML !== html) list.innerHTML = html;
  };
  list.addEventListener('click', async e => {
    const b = e.target.closest('button');
    const li = b?.closest('[data-export-job]');
    if (!li) return;
    if (b.hasAttribute('data-export-show') || b.hasAttribute('data-export-copy')) {
      const got = await chrome.storage.local.get(STATE_KEY).catch(() => ({}));
      const j = got[STATE_KEY]?.find(x => x.id === li.dataset.exportJob);
      // a row shows only the file's name: when the clipboard is refused, the whole path is put there to select
      const said = b.hasAttribute('data-export-show') ? await showInFolder(j) : await copyPath(j) ? 'Path copied.' : savedPath(j);
      if (said) li.querySelector('.xj-line').textContent = said;
      return;
    }
    if (b.hasAttribute('data-export-upload')) {
      const got = await chrome.storage.local.get(STATE_KEY).catch(() => ({}));
      const j = got[STATE_KEY]?.find(x => x.id === li.dataset.exportJob);
      if (!j || !(await offerReceiptUpload(j, { open: true }))) li.querySelector('.xj-line').textContent = 'The copy for Offview Cloud is no longer available.';
      return;
    }
    const op = b.hasAttribute('data-export-cancel') ? 'cancel' : b.hasAttribute('data-export-retry') ? 'retry' : b.hasAttribute('data-export-dismiss') ? 'dismiss' : null;
    if (!op) return;
    b.disabled = true;
    const r = await send(op, li.dataset.exportJob);
    if (!r?.ok && r?.error) li.querySelector('.xj-line').textContent = r.error;
    else if (!r?.ok && op !== 'dismiss') li.querySelector('.xj-line').textContent = 'Offview could not ' + op + ' this export. Try again.';
    b.disabled = false;
  });
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes[STATE_KEY]) render(changes[STATE_KEY].newValue); });
  return chrome.storage.local.get(STATE_KEY).then(got => render(got[STATE_KEY]), () => render([]));
}
