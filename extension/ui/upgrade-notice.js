// The upgrade notice (core/upgrade-notice.js) in the control panel and Library: shown above Start until the person
// dismisses it in either place.
import { icon } from './icons.js';
import { esc } from '../core/format.js';
import { UPGRADE_NOTICE_KEY, upgradeText } from '../core/upgrade-notice.js';

export function mountUpgradeNotice(box, { onChange } = {}) {
  if (!box || typeof chrome === 'undefined' || !chrome.storage?.local) return Promise.resolve();
  let sig = null;
  const show = record => {
    const t = upgradeText(record);
    const next = t ? '<div class="sn sn-warn" id="upgrade-notice" role="note" aria-labelledby="upgrade-title">' + icon('triangle-alert', 16) +
      '<div class="sn-body"><p id="upgrade-title">' + esc(t.title) + '</p>' + t.lines.map(l => '<p>' + esc(l) + '</p>').join('') + '</div>' +
      '<button type="button" class="btn btn-sm sn-x" data-upgrade-dismiss>Got it</button></div>' : '';
    if (next === sig) return;
    sig = next;
    box.innerHTML = next;
    onChange?.(!!next);
  };
  box.addEventListener('click', e => {
    if (!e.isTrusted || !navigator.userActivation.isActive || document.hidden || !e.target.closest('[data-upgrade-dismiss]')) return;
    void chrome.storage.local.remove(UPGRADE_NOTICE_KEY).catch(() => {});
  });
  const refresh = async () => {
    const session = await chrome.storage.session?.get('offviewKeeper');
    if (session?.offviewKeeper === true) return show(null);
    const got = await chrome.storage.local.get(UPGRADE_NOTICE_KEY);
    show(got[UPGRADE_NOTICE_KEY] || null);
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'local' && UPGRADE_NOTICE_KEY in changes) || (area === 'session' && 'offviewKeeper' in changes)) void refresh().catch(() => {});
  });
  return refresh().catch(() => show(null));
}
