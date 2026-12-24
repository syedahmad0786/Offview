// Keeps the person's own Chrome where they left it while an agent works in its tabs (agent/own-chrome.mjs). Chrome
// brings its window to the front for every new tab it opens itself, and for a click in the selected tab, also when the
// window is minimized. A tab that Offview opens does not. So Offview opens a page's links to a new tab itself
// (content.js onNewTab), and puts the window back for the rest: a page's own window.open.
const RAISE_MS = 150; // from Chrome coming to the front to the news of the new tab that brought it there
const LOOK_MS = 1000; // not every way to minimize a window is announced

// agentTab(tabId): is it a tab of an agent that is connected to this Chrome now? working(): is there such an agent?
export function createQuietWindow({ agentTab, working, now = Date.now }) {
  let seen = new Map(); // window -> { place: 'minimized' | 'behind' | 'front', tabId: its selected tab }
  let lookedAt = 0, raisedAt = 0, timer = null;

  async function look() {
    if (!working()) {
      clearInterval(timer);
      timer = null;
      return seen.clear();
    }
    timer ||= setInterval(() => void look().catch(() => {}), LOOK_MS);
    const [windows, selected] = await Promise.all([chrome.windows.getAll(), chrome.tabs.query({ active: true })]);
    if (now() - raisedAt < RAISE_MS) return;
    lookedAt = now();
    seen = new Map(windows.map((w) => [w.id, {
      place: w.state === 'minimized' ? 'minimized' : w.focused ? 'front' : 'behind',
      tabId: selected.find((t) => t.windowId === w.id)?.id,
    }]));
    // Minimized with the agent's tab selected: its next click would bring the window up.
    for (const [windowId, w] of seen) {
      if (w.place !== 'minimized' || !agentTab(w.tabId)) continue;
      const others = (await chrome.tabs.query({ windowId })).filter((t) => !agentTab(t.id));
      const last = others.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
      if (last) await chrome.tabs.update(w.tabId = last.id, { active: true });
    }
  }

  function focused(windowId) {
    if (!working()) return;
    if (windowId !== chrome.windows.WINDOW_ID_NONE) raisedAt = now();
    setTimeout(() => void look().catch(() => {}), RAISE_MS + 10);
  }

  // Chrome made this tab for the page in openerId. (tabs.onCreated names the selected tab as its opener instead.)
  async function opened(tabId, openerId) {
    if (!agentTab(openerId)) return;
    const [tab, opener] = await Promise.all([chrome.tabs.get(tabId), chrome.tabs.get(openerId)]);
    const was = seen.get(tab.windowId) || seen.get(opener.windowId);
    if (!was || was.place === 'front') return;
    if (raisedAt > lookedAt && now() - raisedAt > RAISE_MS) return; // the person brought it up
    await chrome.windows.update(tab.windowId, was.place === 'minimized' ? { state: 'minimized' } : { focused: false });
    if (tab.active && seen.has(tab.windowId) && was.tabId != null) await chrome.tabs.update(was.tabId, { active: true });
  }

  // A link to a new tab. Selected at once only where Chrome would do so and the person is looking at the page.
  async function open(tabId, url, select) {
    const tab = await chrome.tabs.get(tabId);
    const watched = select && tab.active && (await chrome.windows.get(tab.windowId)).focused;
    return chrome.tabs.create({ windowId: tab.windowId, index: tab.index + 1, openerTabId: tabId, url, active: watched });
  }
  return { look, focused, opened, open };
}
