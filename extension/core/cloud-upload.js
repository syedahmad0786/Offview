import { fmtBytes } from './format.js';
import { checkVideoSpoolOwner } from './video-spool-files.js';

export async function callCloud(op, args) {
  const response = await chrome.runtime.sendMessage({ cmd: 'cloud', op, args });
  if (!response || response.error) throw new Error(response?.error || 'Connect the local bridge in Agent control first.');
  return response;
}

function encode(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read the local video.'));
    reader.readAsDataURL(blob);
  });
}

export async function offerCloudUpload(card, { blob, owner, timing, unblurred, includeScreens, showPrivate }) {
  const { origin } = await callCloud('status').catch(() => ({}));
  if (!origin || !card.isConnected) return;
  const button = document.createElement('button');
  button.className = 'btn';
  button.textContent = 'Upload to Offview Cloud';
  card.append(button);
  button.onclick = () => {
    const dialog = document.createElement('dialog');
    dialog.className = 'cloud-review';
    dialog.setAttribute('aria-labelledby', 'cloud-review-heading');
    dialog.innerHTML = `<h2 id="cloud-review-heading">Review cloud upload</h2>
      <video controls preload="metadata"></video><p></p><p role="status"></p>
      <div class="xbar-foot"><span class="grow"></span><button class="btn" autofocus>Cancel</button>
      <button class="btn btn-primary">Upload MP4 and timings</button></div>`;
    const preview = dialog.querySelector('video');
    const [cancel, upload] = dialog.querySelectorAll('button');
    const status = dialog.querySelector('[role=status]');
    dialog.querySelector('p').textContent = `${unblurred ? 'Page blur off.' : 'Uses Studio blur choices.'} ${showPrivate ? 'Private sites shown. ' : ''}${includeScreens ? 'Includes screen video. Window pixels may be unblurred.' : 'No screen video.'} ` +
      `Only this rendered MP4 (${fmtBytes(blob.size)}) and its frame count, rate and duration go to ${origin}. Changes to blur require a new export.`;
    preview.src = URL.createObjectURL(blob);
    cancel.onclick = () => dialog.close();
    dialog.onclose = () => { URL.revokeObjectURL(preview.src); dialog.remove(); };
    dialog.oncancel = e => { if (cancel.disabled) e.preventDefault(); };
    upload.onclick = async () => {
      upload.disabled = cancel.disabled = true;
      preview.pause();
      try {
        await checkVideoSpoolOwner(owner);
        const bytes = blob.size;
        const { id, partSize } = await callCloud('begin', { origin, bytes, timing });
        const parts = [];
        for (let offset = 0; offset < bytes; offset += partSize) {
          await checkVideoSpoolOwner(owner);
          status.textContent = `Uploading part ${parts.length + 1} of ${Math.ceil(bytes / partSize)}… Keep this tab open.`;
          const data = await encode(blob.slice(offset, offset + partSize));
          parts.push(await callCloud('part', { origin, id, number: parts.length + 1, data }));
        }
        await checkVideoSpoolOwner(owner);
        await callCloud('finish', { origin, id, parts, bytes });
        status.textContent = `Uploaded. Cloud ID: ${id}`;
        cancel.textContent = 'Done';
        upload.remove();
        button.remove();
      } catch (e) {
        status.textContent = 'Upload not verified. ' + e.message;
        upload.disabled = false;
      } finally { cancel.disabled = false; }
    };
    document.body.append(dialog);
    dialog.showModal();
  };
}
