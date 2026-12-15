// Studio tabs the worker opened for an agent video export. Such a tab is closed when the last job that used
// it ends, unless the person took it over: they selected it (tabs.onActivated) or it no longer shows the Studio page
// it was opened for. A selected tab is never closed, so closing never changes the selected tab or the focused window.
// Kept in chrome.storage.session by tab id, so a worker restart keeps the knowledge. Jobs live in the worker's memory
// and end with it, so entries an earlier worker left belong to ended jobs and are closed when the worker starts.
const KEY = 'abxExportTabs';

export function exportTabs(browser = chrome) {
  const selecting = new Set(), taken = new Set();
  let all = {};
  let chain = browser.storage.session.get(KEY).then(x => { all = x[KEY] || {}; }).catch(() => {});
  const edit = fn => (chain = chain.then(async () => {
    if (await fn()) await browser.storage.session.set({ [KEY]: all });
  }).catch(() => {}));
  const forget = tabId => edit(() => tabId in all && delete all[tabId]);
  async function close(tabId, url) {
    selecting.delete(tabId);
    if (taken.has(tabId)) return;
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (tab && !tab.active && (tab.pendingUrl || tab.url) === url) await browser.tabs.remove(tabId).catch(() => {});
  }
  // Noted at once: a selection that wakes the worker is known before the tabs an earlier worker left are looked at.
  // The worker's own selection is passed over once; a selection after it is the person's.
  browser.tabs.onActivated.addListener(({ tabId }) => { if (!selecting.delete(tabId)) { taken.add(tabId); forget(tabId); } });
  browser.tabs.onRemoved.addListener(tabId => { selecting.delete(tabId); taken.delete(tabId); forget(tabId); });
  edit(async () => {
    const left = Object.entries(all);
    all = {};
    for (const [tabId, entry] of left) await close(Number(tabId), entry.url);
    return left.length;
  });
  return {
    settled: () => chain,
    opened: (tabId, url, job) => edit(() => { all[tabId] = { url, jobs: [job] }; return true; }),
    use: (tabId, job) => edit(() => all[tabId] && !all[tabId].jobs.includes(job) && all[tabId].jobs.push(job)),
    // The worker selects Studio itself only for a continuation; that one selection is not the person's.
    selecting: (tabId, on) => (on ? selecting.add(tabId) : selecting.delete(tabId)),
    release: (job, after) => edit(async () => {
      await after;
      let changed = false;
      for (const [tabId, entry] of Object.entries(all)) {
        if (!entry.jobs.includes(job)) continue;
        changed = true;
        entry.jobs = entry.jobs.filter(j => j !== job);
        if (entry.jobs.length) continue;
        delete all[tabId];
        await close(Number(tabId), entry.url);
      }
      return changed;
    }),
  };
}
