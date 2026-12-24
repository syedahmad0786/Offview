// New tabs of an agent's own in the person's Chrome, for a recording named with "offview start NAME --connect":
//   import { ownTabs } from '<connect.module>';
//   const tabs = await ownTabs(chromium, connect.start);   // Playwright's chromium, with OFFVIEW_SESSION_KEY set
//   const page = await tabs.newPage();                     // already recorded, in the background
// The recording starts once the person has pressed Allow in Chrome, never before. Allow is Chrome's, for the whole
// browser: the agent could reach every tab and cookie. This helper uses only new tabs and reads no cookie, but it cannot
// hold the agent to that. It disconnects when the recording ends, whoever ended it.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Offview, OffviewError } from './client.mjs';
import { browserProfile } from './install-browsers.mjs';
import { agentDir } from './paths.mjs';
import { offviewContext, taskBrowser } from './task-browser.mjs';

export const ALLOW = 'In the Chrome that has Offview, the person opens chrome://inspect/#remote-debugging, ticks “Allow remote debugging for this browser instance”, and presses Allow when Chrome asks.';
export const PRESS_ALLOW = 'The person presses Allow when Chrome asks for this connection.';
export const NO_QUESTION = 'This Chrome was started with a debugging port, so it does not ask before an agent connects: get the person’s yes yourself first.';
const FILMED = ' If they have let Offview film agents’ tabs, real video of this task’s tabs is saved, and it cannot be blurred.';
const needsPerson = message => { throw new OffviewError('needs_person', message, ALLOW); };

const listening = port => new Promise(resolve => {
  const socket = net.connect(port, '127.0.0.1');
  const end = up => { socket.destroy(); resolve(up); };
  socket.setTimeout(1000, () => end(false)).once('connect', () => end(true)).once('error', () => end(false));
});

// The browsers this install was set up in, never Aside: it records its own tabs.
function profiles(dir) {
  let targets = [];
  try { targets = JSON.parse(fs.readFileSync(path.join(dir, 'install.json'), 'utf8')).targets || []; } catch {}
  return [...new Set(targets.filter(t => t.browser !== 'aside').map(t => t.file ? path.dirname(path.dirname(t.file)) : browserProfile(t.browser)))];
}

// The address Chrome itself wrote down when the person allowed debugging, or null.
export async function chromeAddress(dir = agentDir()) {
  for (const profile of profiles(dir)) {
    let port, route;
    try { [port, route] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/); } catch { continue; }
    if (/^\d{1,5}$/.test(port) && /^\/devtools\/browser\/[\w-]+$/.test(route) && await listening(Number(port))) return `ws://127.0.0.1:${port}${route}`;
  }
  return null;
}

// What the person must do before an agent connects. Chrome's own switch answers no plain web request; a debugging port
// given when Chrome was started does, and then Chrome never asks.
export async function chromeAsk(dir = agentDir()) {
  const address = await chromeAddress(dir);
  if (!address) return ALLOW + FILMED;
  const open = await fetch(`http://${new URL(address).host}/json/version`, { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false);
  return (open ? NO_QUESTION : PRESS_ALLOW) + FILMED;
}

// Calls end() once: when running(signal) says no, or when it failed or gave no answer in time five times in a row.
// A question still open when its time is up, or when the watch ends, is cancelled.
export function whileRecording(running, end, { everyMs = 3000, answerMs = 3000, misses = 5 } = {}) {
  let missed = 0, stopped = false, asking = null;
  (async () => {
    while (!stopped) {
      await delay(everyMs, null, { ref: false });
      if (stopped) return;
      asking = new AbortController();
      const late = setTimeout(() => asking.abort(), answerMs);
      const answer = await running(asking.signal).catch(() => null);
      clearTimeout(late);
      missed = answer === null ? missed + 1 : 0;
      if (!stopped && (answer === false || missed >= misses)) { stopped = true; end(); }
    }
  })();
  return () => { stopped = true; asking?.abort(); };
}

// Tells Offview that this agent is here, for as long as this process runs: the bridge sees the connection end, also when
// the process is killed. Resolves once Offview knows. The connection is made again when only the bridge went away.
async function staying(client, sessionKey, everyMs = 1000) {
  let socket = null, over = false;
  const hold = () => client.call('agent.here', { sessionKey }, { stay: s => {
    if (over) return void s.destroy();
    socket = s;
    s.unref();
    s.once('close', async () => { while (!over && !await hold().then(() => true, () => false)) await delay(everyMs, null, { ref: false }); });
  } });
  await hold();
  return () => { over = true; socket.destroy(); };
}

// Offview opens a page's links to a new tab itself (extension/agent/quiet-window.js), so Playwright does not know where
// such a tab came from: tell the page it was opened from, as for any other popup.
// owned() gives the tabs of the recording: no other tab is ever looked at.
function followLinks(context, worker, owned, { newPage, adopt, ...tabs }) {
  const pages = new Map(); // tab id -> page
  const add = (page, tabId) => { pages.set(tabId, page); page.once('close', () => pages.delete(tabId)); };
  const opened = async page => {
    for (let i = 0; i < 20 && !page.isClosed(); i++) {
      const found = await worker.evaluate(async ({ url, ids }) => {
        const tabs = await Promise.all(ids.map(id => chrome.tabs.get(id).catch(() => null)));
        const tab = tabs.find(t => t && [t.url, t.pendingUrl].includes(url));
        return tab && { id: tab.id, from: tab.openerTabId };
      }, { url: page.url(), ids: (await owned()).filter(id => !pages.has(id)) });
      if (found) {
        add(page, found.id);
        adopt(page, found.id);
        if (!await page.opener()) pages.get(found.from)?.emit('popup', page);
        return;
      }
      await delay(50, null, { ref: false });
    }
  };
  const watch = page => { if (pages.size) opened(page).catch(() => {}); };
  context.on('page', watch);
  return { ...tabs,
    async newPage() { const page = await newPage(); add(page, tabs.tabId(page)); return page; },
    dispose() { context.off('page', watch); tabs.dispose(); } };
}

// start: the arguments of the recording, from the answer of "offview start NAME --connect". Leave it out to join a
// recording of this task that already runs.
export async function ownTabs(chromium, start, { sessionKey = process.env.OFFVIEW_SESSION_KEY, dir = agentDir() } = {}) {
  if (!sessionKey) throw new OffviewError('bad_request', 'OFFVIEW_SESSION_KEY is not set.', 'Run offview start "Task name" --connect, and set OFFVIEW_SESSION_KEY to the sessionKey it returns.');
  const client = new Offview({ dir, sessionKey, client: 'cli', agent: process.env.OFFVIEW_AGENT });
  let live = await client.call('status');
  if (!live.recording && !start) {
    throw new OffviewError('conflict', 'No recording of this task is running in the person’s Chrome.', 'Run offview start "Task name" --connect, and pass connect.start from its answer.');
  }
  const address = await chromeAddress(dir) || needsPerson('Chrome does not allow a connection yet.');
  const browser = await chromium.connectOverCDP(address, { noDefaults: true, timeout: 90000 })
    .catch(() => needsPerson('Chrome did not accept the connection.'));
  let started = false, leave = () => {};
  try {
    const [context] = browser.contexts();
    // Asked before Start and again in it, so that Offview in another browser never starts anything.
    let worker, browserContext;
    try {
      ({ worker, browserContext } = await offviewContext(context));
      await client.call('status', { browserContext });
    } catch {
      throw new OffviewError('unavailable', 'Offview is connected to another browser than this Chrome, so nothing here would be recorded.',
        'The person turns Agent control off in the other browser and on in this Chrome’s Offview Settings. Only one browser can be connected at a time.');
    }
    if (!live.recording) {
      live = await client.call('start', { ...start, browserContext });
      started = true;
    }
    leave = await staying(client, sessionKey);
    const tabs = followLinks(context, worker, async () => {
      const { scope } = await client.call('status');
      return [...scope?.tabIds || [], ...scope?.descendants || []];
    }, await taskBrowser(context, { sessionId: live.sessionId, sessionKey, dir, anyWindow: true }));
    let unwatch = () => {};
    const close = async () => { unwatch(); leave(); tabs.dispose(); await browser.close(); };
    unwatch = whileRecording(async signal => {
      const now = await client.call('status', {}, { signal });
      return !!now.recording && now.sessionId === live.sessionId;
    }, () => close().catch(() => {}));
    browser.once('disconnected', () => { unwatch(); leave(); });
    return { ...tabs, sessionId: live.sessionId, close };
  } catch (error) {
    leave();
    await browser.close();
    if (started) await client.call('stop').catch(() => {});
    throw error;
  }
}
