// One question in the control panel, until the person answers it: may Offview film the tabs agents work in?
// (screen/tab-pictures.js). Settings, Agent control, changes the answer later.
import { icon } from './icons.js';

export async function mountFilmQuestion(box, { onChange } = {}) {
  if (!box) return;
  const ask = async () => {
    const [c, session] = await Promise.all([chrome.runtime.sendMessage({ cmd: 'agent.consent' }).catch(() => null), chrome.storage.session?.get('offviewKeeper')]);
    const open = !!c && !c.error && c.tabVideo === null && (c.enabled || c.asideChat === true) && session?.offviewKeeper !== true;
    box.innerHTML = open ? '<div class="sn" id="film-question" role="group" aria-labelledby="film-title">' + icon('film', 16) +
      '<div class="sn-body"><p id="film-title">Film the tabs your agents work in?</p>' +
      '<p>Offview then saves real video of a task’s own tabs, also in the background. Your other tabs are never filmed. The video is not blurred.</p>' +
      '<p>While it films, the browser says that Offview is debugging it. Cancel there ends the video.</p>' +
      '<div class="pp-answer"><button type="button" class="btn btn-sm btn-primary" data-film="yes">Yes, film them</button><button type="button" class="btn btn-sm" data-film="no">No</button></div></div></div>' : '';
    onChange?.();
  };
  box.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-film]');
    if (!button || !e.isTrusted || !navigator.userActivation.isActive || document.hidden) return;
    for (const b of box.querySelectorAll('button')) b.disabled = true;
    await chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { tabVideo: button.dataset.film === 'yes' } }).catch(() => null);
    await ask();
  });
  await ask();
}
