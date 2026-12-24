// Replacing an unpacked install's files can leave the browser with no worker until the person clicks Reload on the
// Extensions page; a browser restart does not help. A request then fails, or waits forever while another Offview page
// is open, so ask the browser whether a worker runs. A slow start still counts as running.
export const RELOAD_TITLE = 'Offview needs a reload';
export const RELOAD_TEXT = 'Open the Extensions page and click Reload on Offview. Your recordings are safe.';
export const openExtensionsPage = () => chrome.tabs.create({ url: 'chrome://extensions/' });

export async function workerMissing() {
  if (!globalThis.chrome?.runtime?.getContexts) return false;
  try {
    for (let i = 0; i < 10; i++) {
      chrome.runtime.sendMessage({ cmd: 'stats' }).catch(() => {}); // wakes a worker that is only idle
      await new Promise(resolve => setTimeout(resolve, 300));
      if ((await chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] })).length) return false;
    }
    return true;
  } catch { return false; }
}
