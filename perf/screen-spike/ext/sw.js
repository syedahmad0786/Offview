self.choose = (sources, tabId) => new Promise((res) => {
  try {
    const cb = (id, opts) => res({ id, opts, err: chrome.runtime.lastError && chrome.runtime.lastError.message });
    if (tabId != null) chrome.tabs.get(tabId, (tab) => chrome.desktopCapture.chooseDesktopMedia(sources, tab, cb));
    else chrome.desktopCapture.chooseDesktopMedia(sources, cb);
  } catch (e) { res({ throw: String(e) }); }
});
self.makeOffscreen = async () => {
  try { await chrome.offscreen.createDocument({ url: 'off.html', reasons: ['DISPLAY_MEDIA', 'USER_MEDIA'], justification: 'spike' }); return 'ok'; } catch (e) { return String(e); }
};
