import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { BRIDGE_KEY, EXTENSION_ID } from '../extension/agent/protocol.js';
import manifest from '../extension/manifest.json' with { type: 'json' };
import { Offview, OffviewError } from './client.mjs';

const root = `chrome-extension://${EXTENSION_ID}/`;
const unsupported = () => new OffviewError('unavailable', 'Browser work is not recorded. Use the persistent Chromium context running the connected Offview extension.');
const offviewWorker = context => context?.serviceWorkers?.().find(w => w.url() === root + manifest.background.service_worker);
const noWindow = () => new OffviewError('conflict', 'Cannot verify one task window. Use a dedicated browser or start with task tabs in one window.');
const noAnchor = () => new OffviewError('conflict', 'Cannot verify the claimed task tab in its original window and private group.');

async function taskWindow(worker, tabIds = [], any = false) {
  const id = await worker.evaluate(async ({ ids, any }) => {
    if (!ids.length) {
      const wins = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(w => !any || !w.incognito);
      return wins.length === 1 || any && wins.length ? Math.min(...wins.map(w => w.id)) : null;
    }
    const claimed = async id => {
      try { return await chrome.tabs.get(id); }
      catch (error) {
        if (error.message === `No tab with id: ${id}.`) return null;
        throw error;
      }
    };
    const tabs = (await Promise.all(ids.map(claimed))).filter(Boolean);
    if (!tabs.length) return null;
    const windowId = tabs[0].windowId;
    if (!tabs.every(t => t.windowId === windowId)) return null;
    const win = await chrome.windows.get(windowId);
    return win.type === 'normal' ? win.id : null;
  }, { ids: tabIds, any }).catch(() => null);
  if (!Number.isSafeInteger(id) || id < 0) throw noWindow();
  return id;
}

async function taskAnchor(worker, scope, tabId) {
  if (!Number.isSafeInteger(tabId) || tabId < 0 || !scope.tabIds?.includes(tabId) ||
      scope.removed?.includes(tabId) || scope.shared?.includes(tabId)) throw noAnchor();
  const target = await worker.evaluate(async id => {
    const { windowId, groupId, incognito } = await chrome.tabs.get(id);
    if (incognito || (await chrome.windows.get(windowId)).type !== 'normal') return null;
    if (groupId !== -1) {
      const group = await chrome.tabGroups.get(groupId);
      if (group.windowId !== windowId || group.shared !== false) return null;
    }
    return { windowId, groupId };
  }, tabId).catch(() => null);
  if (!target) throw noAnchor();
  return target;
}

// The Offview in this browser. Commands that carry browserContext are refused by an Offview in any other one.
export async function offviewContext(context) {
  const worker = offviewWorker(context);
  if (!worker) throw unsupported();
  const browserContext = await worker.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] }))[0]?.contextId).catch(() => null);
  if (!browserContext) throw unsupported();
  return { worker, browserContext };
}

// anyWindow: with several windows and no tab claimed yet, keep to the oldest one instead of refusing (own-chrome.mjs).
export async function taskBrowser(context, { sessionId, sessionKey = process.env.OFFVIEW_SESSION_KEY, dir, anchorTabId, anyWindow = false } = {}) {
  if (!sessionId || !sessionKey) throw new OffviewError('bad_request', 'Use the sessionId and sessionKey of the active task.');
  const { worker, browserContext } = await offviewContext(context);
  const client = new Offview({ sessionKey, dir });
  const scope = async () => {
    const live = await client.call('status', { browserContext });
    if (!live.recording || live.sessionId !== sessionId || !['tabs', 'tab'].includes(live.scope?.mode) || live.screen !== 'off') {
      throw new OffviewError('conflict', 'Start the keyed task with offview record in this browser before opening work pages.');
    }
    return live.scope;
  };
  const current = await scope();
  const call = (cmd, args) => client.call(cmd, cmd === 'tabs.add' ? { ...args, browserContext } : args);
  if (anchorTabId === undefined) return taskPages(context, worker, await taskWindow(worker, current.tabIds, anyWindow), sessionId, call);
  const { windowId, groupId } = await taskAnchor(worker, current, anchorTabId);
  async function checkAnchor(newTabId) {
    const live = await scope();
    const target = await taskAnchor(worker, live, anchorTabId);
    if (target.windowId !== windowId || target.groupId !== groupId) throw noAnchor();
    if (newTabId !== undefined && !live.tabIds.includes(newTabId)) throw noAnchor();
  }
  return taskPages(context, worker, windowId, sessionId, call, { groupId, checkAnchor });
}

async function inactivePage(context, worker, windowId, address) {
  const url = address + '#' + randomUUID();
  const tabId = await worker.evaluate(async opts => (await chrome.tabs.create(opts)).id, { windowId, active: false, url })
    .catch(() => { throw noWindow(); });
  const discard = () => worker.evaluate(async ({ tabId, url }) => {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url === url && !tab.pendingUrl) await chrome.tabs.remove(tabId);
  }, { tabId, url }).catch(() => {});
  const verified = groupId => worker.evaluate(async ({ tabId, windowId, url, groupId }) => {
    const tab = await chrome.tabs.get(tabId);
    return tab.windowId === windowId && !tab.active && tab.url === url && !tab.pendingUrl &&
      (groupId === undefined || tab.groupId === groupId);
  }, { tabId, windowId, url, groupId }).catch(() => false);
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    const page = context.pages().find(p => p.url() === url);
    if (page) {
      if (!await verified()) { await discard(); throw noWindow(); }
      return { page, tabId, url, discard, verified };
    }
    await pause(25);
  }
  await discard();
  throw new OffviewError('unavailable', 'Could not verify the new inactive Offview tab.');
}

function taskPages(context, worker, windowId, sessionId, call, anchor) {
  const managed = new WeakMap(), observed = new Set(), pending = new Map();
  const watch = page => {
    const check = () => {
      if (/^https?:/.test(page.url())) {
        done();
        observed.add(page);
      }
    };
    const done = () => {
      page.off('framenavigated', check);
      page.off('close', done);
      pending.delete(page);
    };
    pending.set(page, done);
    page.on('framenavigated', check);
    page.once('close', done);
    check();
  };
  context.on('page', watch);

  async function newPage() {
    if (anchor) await anchor.checkAnchor();
    const { page, tabId, discard, verified } = await inactivePage(context, worker, windowId, 'about:blank');
    try {
      const claim = await call('tabs.add', { id: sessionId, tabIds: [tabId] });
      if (claim.sessionId !== sessionId || claim.tabs?.[0]?.outcome !== 'added') throw new OffviewError('conflict', 'Task page was not claimed.');
      if (anchor) {
        if (anchor.groupId !== -1) {
          if (!await verified(-1)) throw noAnchor();
          await worker.evaluate(opts => chrome.tabs.group(opts), { groupId: anchor.groupId, tabIds: [tabId] })
            .catch(() => { throw noAnchor(); });
        }
        await anchor.checkAnchor(tabId);
      }
      if (!await verified(anchor?.groupId)) throw noWindow();
      managed.set(page, tabId);
      return page;
    } catch (error) {
      await discard();
      throw error;
    }
  }

  async function coverage() {
    const health = await call('health', { id: sessionId, check: 'pages' });
    let unverifiedPages = 0;
    for (const page of observed) {
      let owner = page;
      const seen = new Set();
      while (owner && !managed.has(owner) && !seen.has(owner)) {
        seen.add(owner);
        owner = await owner.opener().catch(() => null);
      }
      if (!managed.has(owner)) unverifiedPages++;
    }
    if (!unverifiedPages) return health;
    const note = 'Independent pages outside this task adapter were observed. Their coverage is unverified. Use the task’s newPage() before work.';
    return { ...health, unverifiedPages, recordingAlert: [health.recordingAlert, note].filter(Boolean).join(' ') };
  }

  function dispose() {
    context.off('page', watch);
    for (const done of pending.values()) done();
    observed.clear();
  }
  return { newPage, adopt: (page, tabId) => managed.set(page, tabId), tabId: page => managed.get(page), coverage, dispose };
}

async function localControl(context, worker, sessionKey) {
  if (!worker) throw new OffviewError('unavailable', 'Supply the persistent task browser with Offview already running.');
  const windowId = await taskWindow(worker);
  const { page, url, discard } = await inactivePage(context, worker, windowId, root + 'agent.html');
  try {
    await page.waitForFunction(() => !!window.offview, null, { timeout: 5000 });
  } catch {
    await discard();
    throw new OffviewError('unavailable', 'The separate browser’s Offview agent page did not load.');
  }
  async function call(cmd, args) {
    const response = await page.evaluate(({ url, cmd, args }) => {
      if (location.href !== url) return null;
      return window.offview.call(cmd, args, 'task-browser');
    }, { url, cmd, args: { ...args, sessionKey } });
    if (!response?.ok) throw new OffviewError(response?.error?.code || 'unavailable', response?.error?.message || 'The Offview control page changed.');
    return response.result;
  }
  return { call, discard, windowId };
}

export async function recordSiblingBrowser(context) {
  const worker = offviewWorker(context);
  const busy = worker && await worker.evaluate(async key => (await chrome.storage.session.get(key))[key]?.state === 'busy', BRIDGE_KEY);
  if (!busy) throw new OffviewError('conflict', 'Use a separate task browser with Agent control already enabled while another browser holds the bridge.');
  const sessionKey = randomUUID(), label = 'Task browser ' + randomUUID().slice(0, 8);
  const control = await localControl(context, worker, sessionKey);
  let start;
  try {
    start = await control.call('start', { name: label, screen: 'off', autopilot: { exportVideo: false, exportSop: false } });
    if (!start.recording || start.reused || !start.sessionId) throw new OffviewError('conflict', 'No new separate recording was confirmed.');
  } catch (error) {
    await control.discard();
    throw error;
  }
  const id = start.sessionId;
  const identity = { separateLibrary: true, label, sessionId: id };
  const pages = taskPages(context, worker, control.windowId, id, control.call);
  let stopped, liveWarning;
  async function readBack(local) {
    const { recording: row, recordingAlert, stopped: end } = await local.call('recording.get', { id, steps: false });
    if (row?.id !== id || row.startedBy?.agent !== 'task-browser' || !row.endedAt || row.recording) {
      throw new OffviewError('conflict', 'The stopped recording was not found in this browser’s Library.');
    }
    const saved = (stopped ? stopped.saved === true : end?.sessionId === id && end.reason !== 'error') &&
      row.capturedTabs > 0 && !row.damaged?.all;
    const earlier = !stopped && `Recording stopped before save. ${end?.note || 'Check the saved coverage.'}`;
    const note = [...new Set([earlier, liveWarning, stopped?.recordingAlert, recordingAlert,
      !saved && 'No saved task page snapshot was confirmed.'].filter(Boolean))].join(' ');
    return { ...identity, saved, endedAt: row.endedAt, tabs: row.tabs, capturedTabs: row.capturedTabs, steps: row.steps,
      ...(note && { recordingAlert: note }) };
  }
  async function save() {
    const health = await pages.coverage().catch(() => ({ recordingAlert: 'Live page coverage could not be verified.' }));
    liveWarning = health.recordingAlert;
    try { stopped = await control.call('stop', { id, export: { video: false, sop: false } }); }
    catch (error) { if (error.code !== 'conflict') throw error; }
    pages.dispose();
    try { return await readBack(control); } finally { await control.discard(); }
  }
  async function reopen(restartedContext) {
    const local = await localControl(restartedContext, offviewWorker(restartedContext), sessionKey);
    try { return await readBack(local); } finally { await local.discard(); }
  }
  return { ...identity, newPage: pages.newPage, coverage: pages.coverage, save, reopen };
}
