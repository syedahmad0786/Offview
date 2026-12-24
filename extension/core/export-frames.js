// Hosts background export frames (export.html?surface=offscreen) in whichever offscreen document Offview has open:
// its own export host (export-host.html), or the screen-sharing page while a window is shared, since a browser
// allows one offscreen document per extension. Only the worker asks (core/export-queue.js).
// Chrome gives an offscreen document no manifest API, so the worker's address comes from the packaged file.
import manifest from '../manifest.json' with { type: 'json' };
import { JOB_ID } from './export-jobs.js';

export const exportFrames = () => document.querySelectorAll('iframe[data-export-job]');

export function hostExportFrames() {
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (typeof m?.exportFrames !== 'string' || sender.id !== chrome.runtime.id || sender.tab) return;
    if (sender.url && sender.url.split(/[?#]/)[0] !== chrome.runtime.getURL(manifest.background.service_worker)) return;
    if (m.exportFrames === 'open' && JOB_ID.test(m.id || '')) {
      if (!document.querySelector(`iframe[data-export-job="${m.id}"]`)) {
        const frame = document.createElement('iframe');
        frame.dataset.exportJob = m.id;
        frame.allow = "display-capture 'none'";
        frame.style.cssText = 'width:1280px;height:720px;border:0';
        frame.src = chrome.runtime.getURL(`export.html?surface=offscreen&job=${m.id}`);
        document.body.appendChild(frame);
      }
      reply({ ok: true });
    } else if (m.exportFrames === 'close') {
      for (const f of exportFrames()) if (!m.id || f.dataset.exportJob === m.id) f.remove();
      reply({ ok: true, left: exportFrames().length });
    } else if (m.exportFrames === 'list') {
      reply({ ok: true, ids: [...exportFrames()].map(f => f.dataset.exportJob) });
    } else return;
  });
}
