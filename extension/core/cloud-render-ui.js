import { fmtBytes } from './format.js';

const send = async msg => {
  const r = await chrome.runtime.sendMessage({ cmd: 'cloudRender', ...msg });
  if (!r || r.error) throw new Error(r?.error || 'Offview Cloud is unavailable.');
  return r;
};
const minutes = ms => ms >= 60000 ? Math.round(ms / 60000) + ' min' : Math.max(1, Math.round(ms / 1000)) + ' s';

// Studio's "Render in cloud": one recording, after the person reads that the unblurred original is uploaded.
export function openCloudRender({ id, mode, fps, format = '16x9', speed = 1, include, style }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'cloud-review cloud-render';
  dialog.setAttribute('aria-labelledby', 'cloud-render-heading');
  dialog.innerHTML = `<h2 id="cloud-render-heading">Render in Offview Cloud</h2>
    <p class="cloud-render-what" role="status">Preparing the recording…</p>
    <p class="cloud-render-warn" hidden></p>
    <label class="cloud-render-ack" hidden><input type="checkbox"> I understand this uploads the unblurred original of the included pages</label>
    <div class="progress" hidden><i style="width:0"></i></div>
    <div class="xbar-foot"><span class="grow"></span><button class="btn" data-close autofocus>Cancel</button>
    <button class="btn btn-primary" data-upload disabled>Upload original and render</button></div>`;
  const what = dialog.querySelector('.cloud-render-what'), warn = dialog.querySelector('.cloud-render-warn');
  const ack = dialog.querySelector('.cloud-render-ack'), box = ack.querySelector('input');
  const bar = dialog.querySelector('.progress'), fill = bar.querySelector('i');
  const close = dialog.querySelector('[data-close]'), upload = dialog.querySelector('[data-upload]');
  let review = null, render = null, timer = 0, busy = false, live = false;
  const stopPolling = () => { clearTimeout(timer); timer = 0; };
  dialog.oncancel = e => { if (busy) e.preventDefault(); };
  dialog.onclose = () => { stopPolling(); dialog.remove(); };
  box.onchange = () => { upload.disabled = !box.checked || !review; };
  async function poll() {
    try {
      const s = await send({ op: 'status', render });
      fill.style.width = s.progress + '%';
      const original = s.cleanup === 'pending' ? 'Deleting the uploaded original; your Worker retries until it is gone.' : 'The uploaded original was deleted.';
      what.textContent = s.state === 'done' ? `Rendered. The MP4 is in your Offview Cloud library (video ${s.videos[0]?.slice(0, 8)}).` :
        s.state === 'failed' ? 'Render failed: ' + (s.error || 'unknown error') + '. ' + original :
          s.state === 'cancelled' ? 'Render cancelled. ' + original :
            `${s.state === 'queued' ? 'Starting the renderer' : 'Rendering'}… ${s.progress}%. You can close this; the render continues.`;
      if (['done', 'failed', 'cancelled'].includes(s.state)) {
        live = false;
        close.textContent = 'Done';
        return;
      }
    } catch (e) { what.textContent = 'Could not check the render: ' + e.message; }
    timer = setTimeout(poll, 3000);
  }
  close.onclick = async () => {
    if (live) {
      close.disabled = true;
      try { await send({ op: 'cancel', render }); } catch (e) { what.textContent = 'Could not cancel: ' + e.message; }
      close.disabled = false;
      stopPolling();
      return poll();
    }
    dialog.close();
  };
  upload.onclick = async () => {
    upload.disabled = close.disabled = box.disabled = true;
    busy = true;
    what.textContent = `Uploading ${fmtBytes(review.bytes)}… Keep Offview open.`;
    try {
      ({ id: render } = await send({ op: 'submit', id, mode, fps, format, speed, include, style, confirm: review.confirm }));
      bar.hidden = false;
      live = true;
      close.textContent = 'Cancel render';
      upload.remove();
      poll();
    } catch (e) {
      what.textContent = 'Upload not completed: ' + e.message;
      upload.disabled = !box.checked;
    } finally { busy = false; close.disabled = box.disabled = false; }
  };
  document.body.append(dialog);
  dialog.showModal();
  send({ op: 'prepare', id, mode, fps, format, speed, include, style }).then(r => {
    review = r;
    what.textContent = `${mode === 'walkthrough' ? 'Walkthrough' : 'Full recording'} at ${fps} fps · ${format === '9x16' ? 'Vertical' : 'Landscape'} ${speed}× · ${minutes(r.durationMs)} recorded · ${r.tabs} tab${r.tabs === 1 ? '' : 's'} · ${fmtBytes(r.bytes)} to ${r.origin}`;
    warn.textContent = r.review;
    warn.hidden = ack.hidden = false;
  }, e => { what.textContent = 'Cannot render this recording in the cloud: ' + e.message; });
}
