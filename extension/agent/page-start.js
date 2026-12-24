(() => {
  if (globalThis.__offviewPage) return;
  const page = globalThis.__offviewPage = {};
  const events = new AbortController();
  const notify = (change) => chrome.runtime.sendMessage({ offviewPage: { pageId: page.pageId, ...change } });
  function early(at = Date.now()) {
    if (page.readyAt || page.earlyAt || page.skip) return;
    page.earlyAt = at;
    events.abort();
    notify({ earlyAt: at }).catch(() => {});
  }
  for (const type of ['click', 'pointerdown', 'keydown', 'input', 'submit', 'wheel', 'touchstart']) {
    window.addEventListener(type, () => early(), { capture: true, passive: true, signal: events.signal });
  }
  page.timeout = early;
  page.end = () => {
    events.abort();
    page.skip = true;
    page.readyAt = null;
  };
  page.ready = (pageId, owner) => {
    events.abort();
    if (page.pageId === pageId && page.readyAt) return;
    Object.assign(page, owner, { pageId, readyAt: Date.now(), skip: false });
    notify({ readyAt: page.readyAt }).catch(() => {});
  };
  notify({}).then(identity => {
    if (identity?.skip && !page.readyAt) page.end();
  }).catch(() => {});
})();
