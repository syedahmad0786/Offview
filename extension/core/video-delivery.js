import { fmtBytes } from './format.js';
import { offerCloudUpload } from './cloud-upload.js';
import { checkVideoSpoolOwner, withVideoSpoolOwner } from './video-spool-files.js';

export async function writeVideoFile(handle, blob, owner, progress) {
  if (!blob.size) throw new Error('Empty video');
  await checkVideoSpoolOwner(owner);
  const out = await handle.createWritable({ mode: 'exclusive' });
  try {
    for (let at = 0; at < blob.size; at += 4 * 1024 * 1024) {
      const part = blob.slice(at, at + 4 * 1024 * 1024);
      await out.write(part);
      progress(at + part.size);
    }
    await withVideoSpoolOwner(owner, 'shared', async () => {
      await checkVideoSpoolOwner(owner);
      await out.close();
    });
  } catch (error) {
    await out.abort().catch(() => {});
    throw error;
  }
  const saved = await handle.getFile();
  if (saved.size !== blob.size) throw new Error('Incomplete file');
  return saved.name;
}

export function offerVideoSave({ blob, name, owner, partial, destination, download, verified, ...review }) {
  const card = document.createElement('section');
  card.className = 'xdelivery';
  card.innerHTML = `<b></b><span role="status"></span><div class="xbar-foot"><span class="grow"></span><button class="btn btn-sm">Dismiss</button><button class="btn btn-sm btn-primary"></button></div>`;
  const title = card.querySelector('b');
  const status = card.querySelector('[role=status]');
  const [dismiss, save] = card.querySelectorAll('button');
  title.textContent = `${partial ? 'Partial video' : 'Video'} rendered · ${fmtBytes(blob.size)}`;
  const unconfirmed = 'Download unconfirmed. Check Downloads or save another copy here.';
  const picker = typeof window.showSaveFilePicker === 'function';
  save.textContent = picker ? 'Save as…' : 'Retry download';
  dismiss.onclick = () => card.remove();
  const deliver = async target => {
    if (save.disabled) return;
    save.disabled = dismiss.disabled = true;
    try {
      if (!picker && !target) {
        await withVideoSpoolOwner(owner, 'shared', async () => {
          await checkVideoSpoolOwner(owner);
          download(blob, name);
        });
        status.textContent = unconfirmed;
        return;
      }
      status.textContent = 'Choose a location…';
      const handle = target || await window.showSaveFilePicker({ suggestedName: name });
      status.textContent = 'Saving…';
      const file = await writeVideoFile(handle, blob, owner, n => { status.textContent = `Saving… ${fmtBytes(n)} of ${fmtBytes(blob.size)}`; });
      status.textContent = `Saved ${file} · ${fmtBytes(blob.size)}`;
      verified?.();
      save.remove();
      save.onclick = null;
      blob = null;
    } catch (e) {
      status.textContent = e.name === 'AbortError' ? 'Save cancelled. You can try again.' :
        e.name === 'NotFoundError' ? 'Recording or destination unavailable. Check it and try again.' :
          'Could not verify the file. Check disk space or choose another location.';
    } finally { save.disabled = dismiss.disabled = false; }
  };
  save.onclick = () => deliver();
  document.body.appendChild(card);
  if (review.timing && /\.mp4$/i.test(name)) void offerCloudUpload(card, { blob, owner, ...review });
  if (destination && name.split('.').pop() === destination.name.split('.').pop().toLowerCase()) void deliver(destination);
  else if (destination) status.textContent = `Choose a .${name.split('.').pop()} filename to match the rendered file.`;
  else {
    try {
      download(blob, name);
      status.textContent = unconfirmed;
    } catch { status.textContent = 'Download blocked. Save a copy here.'; }
  }
}
