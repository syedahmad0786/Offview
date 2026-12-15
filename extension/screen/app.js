import { chooseShare } from './share-control.js';

const pick = document.getElementById('pick');
const text = document.getElementById('status');
const tab = await chrome.tabs.getCurrent();
const request = Object.entries(await chrome.storage.session.get(null)).find(([key, value]) =>
  key.startsWith('screen-app:') && value.url === location.href && (value.tabId == null || value.tabId === tab.id))?.[1];
document.getElementById('skip').onclick = () => window.close();
if (request) {
  document.getElementById('title').textContent = `Agent took control of ${request.name}. Share that window?`;
  pick.disabled = false;
  pick.onclick = async () => {
    pick.disabled = true;
    const result = await chooseShare(request.token);
    if (result?.apps && !result.error) window.close();
    else {
      text.textContent = result?.error || 'No app window was shared.';
      pick.disabled = false;
    }
  };
} else text.textContent = 'This request is no longer active.';
