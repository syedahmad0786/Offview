// Agent control in the service worker: builds the command router over the recorder's own functions, answers
// runtime messages from extension pages (the in-browser command page) and keeps the native messaging bridge
// (agent/host.mjs) connected while the person has Agent control on. Off by default; see docs/AGENT-CONTROL.md.
import { HOST_NAME, BRIDGE_KEY, PROTOCOL, AgentError, fail, ok } from './protocol.js';
import { cancelHelperWait } from './aside-delegation.js';
import { asideChoices } from './aside-choice.js';
import { createRouter } from './router.js';
import { asideConsent, codingConsent, getConsent, getMediaConsent, setConsent, windowConsent } from './consent.js';
import { codingTarget } from './coding-record.js';
import { createFileChannel } from './media-channel.js';
import { createEditJobs } from './edit-jobs.js';

const LEGACY_KEY = 'abxAgent'; // pre-regression builds kept the consent in chrome.storage.local; never read, removed at start

const PART_CHARS = 4 * 1024 * 1024;   // responses above this go to the host in parts (Chrome caps one message at 64 MiB)
const RETRY_MS = [2000, 5000, 15000];  // then the 1-minute alarm
const ALARM = 'abx-agent-bridge';
const EDIT_ALARM = 'abx-edit-expiry';

// The backup folder (safe/backup.js) uses the same port for its own requests, { type: 'backup', id, op, args },
// answered by agent/backup.mjs in the host. It is up only while the bridge is (Agent control on).
const backupCalls = new Map();
const backupUp = new Set();
let backupPort = null;
let asideAvailable = false;
let backupSeq = 0;
function backupDown() {
  backupPort = null;
  for (const c of backupCalls.values()) c.reject(new Error('The bridge disconnected'));
  backupCalls.clear();
}
export const bridge = {
  connected: () => !!backupPort,
  asideAvailable: () => !!backupPort && asideAvailable,
  onConnect: (fn) => { backupUp.add(fn); },
  call(op, args = {}, ms = 60000) {
    const p = backupPort;
    if (!p) return Promise.reject(new Error('The bridge is not connected'));
    const id = ++backupSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { backupCalls.delete(id); reject(new Error('The bridge did not answer')); }, ms);
      backupCalls.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      try { p.postMessage({ type: 'backup', id, op, args }); } catch (e) { backupCalls.get(id)?.reject(e); backupCalls.delete(id); }
    });
  },
  // The person's import of an Aside task's chat (agent/aside-import.mjs in the host): the bridge shows its own window,
  // then answers with the chosen task's messages or why there are none. Resolves with that answer, ok or not.
  asideImport(dest, ms) {
    return this.asideRequest({ type: 'aside-import', dest }, ms);
  },
  asideRequest(request, ms) {
    const p = backupPort;
    if (!p) return Promise.reject(new Error('The bridge is not connected'));
    const id = ++backupSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { backupCalls.delete(id); reject(new Error('The bridge did not answer')); }, ms);
      backupCalls.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      try { p.postMessage({ ...request, id }); } catch (e) { backupCalls.get(id)?.reject(e); backupCalls.delete(id); }
    });
  },
};

export function installAgent(deps) {
  const editJobs = createEditJobs({ storage: chrome.storage?.session, getSession: deps.getSession });
  const router = createRouter(deps, editJobs);
  let port = null;
  let editOnly = false;
  const videoCalls = new Map();
  const videoPorts = new WeakSet();
  const setupByPort = new WeakMap();
  let deferredRequest;
  let attempts = 0;
  let retryTimer = null;
  let lastStatus = '';

  const settings = () => getConsent();
  const choices = asideChoices({ settings, status: deps.status, windowVideo: windowConsent, start: (req, tab, valid) => handle(req, 'page', undefined, tab, valid) });
  chrome.runtime.onConnect?.addListener(choices.connect);

  // Bridge state for Settings and the agent page, in chrome.storage.session: its default access level is
  // TRUSTED_CONTEXTS, so content scripts can neither read nor write it. It is display only, never authority.
  async function setBridge(patch) {
    const cur = (await chrome.storage.session.get(BRIDGE_KEY))[BRIDGE_KEY] || {};
    const next = Object.assign({}, cur, patch);
    await chrome.storage.session.set({ [BRIDGE_KEY]: next }).catch(() => {});
    if (patch.state && patch.state + (patch.error || '') !== lastStatus) {
      lastStatus = patch.state + (patch.error || '');
      deps.log('agent.bridge', { state: patch.state, reason: patch.reason || null });
    }
  }

  async function handle(req, via, signal, callerTab = null, choiceValid = null) {
    const ctx = { via, signal, callerTab, choiceValid };
    if (!choiceValid && (req?.cmd === 'start' || req?.cmd === 'open' && req.args?.start) && choices.waiting(req.args?.sessionKey)) {
      return fail(req.id, 'conflict', 'Wait for the owner to choose this task in Offview.');
    }
    if (req?.args?.browserContext !== undefined) {
      const matches = via === 'native' && await chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] }).catch(() => []);
      if (!matches || !matches.some(c => c.contextId === req.args.browserContext)) {
        return fail(req.id, 'conflict', 'This browser does not own the Offview bridge. Its pages are not recorded.');
      }
    }
    if (via === 'native') ctx.coding = codingTarget(req);
    if (callerTab && via === 'page' && req?.agent === 'aside' && (req.cmd === 'open' || req.cmd === 'start') && req.args?.sessionKey && Object.hasOwn(req.args, 'asideTask')) {
      const { asideTask, ...args } = req.args;
      if (typeof asideTask !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(asideTask)) return fail(req.id, 'bad_request', 'Invalid Aside task id.');
      req = { ...req, args };
      ctx.asideTask = asideTask;
    }
    // DO_NOT_TRACK or OFFVIEW_TELEMETRY=0 where the command ran: nothing this command causes becomes an analytics event
    const release = req && req.noTrack === true && deps.telemetry ? deps.telemetry.hold() : null;
    let res;
    try { res = await router.handle(req, ctx); } finally { if (release) release(); }
    if (req?.cmd === 'media.direct' && ctx.editFor) {
      if (res.ok && res.result?.draft) chrome.runtime.sendMessage({ cmd: 'agent.draftSaved', id: ctx.editFor }).catch(() => {});
      setTimeout(() => sync('draft').catch(() => {}), 1000);
    }
    const cmd = req && typeof req.cmd === 'string' ? req.cmd.slice(0, 40) : 'invalid';
    setBridge({ last: { cmd, ok: res.ok, code: res.ok ? null : res.error.code, via, agent: ctx.agent || null, at: Date.now() } }).catch(() => {});
    return res;
  }

  function send(msg) { try { port && port.postMessage(msg); return true; } catch (e) { return false; } }
  // media files to the host's media folder: only while the bridge is connected
  const files = createFileChannel((msg) => !!port && !editOnly && send(msg), { connected: () => !!port && !editOnly });

  function reply(id, res) {
    let text;
    try { text = JSON.stringify(res); } catch (e) { text = JSON.stringify(fail(res && res.id, 'internal', 'Result could not be serialized')); }
    if (text.length <= PART_CHARS) return send({ type: 'res', id, json: text });
    const n = Math.ceil(text.length / PART_CHARS);
    for (let i = 0; i < n; i++) if (!send({ type: 'part', id, i, n, data: text.slice(i * PART_CHARS, (i + 1) * PART_CHARS) })) return false;
    return true;
  }

  // `offview telemetry status|on|off|show` (the offview command only: not an MCP tool, not on the agent page).
  // The switch is the same one as Settings > Usage data; the CLI turns it on only for a person who typed it.
  const TELEMETRY_CMDS = new Set(['telemetry.status', 'telemetry.set']);
  async function telemetryCommand(req) {
    const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
    try {
      if (!deps.telemetry) return fail(id, 'unavailable', 'Usage data is not available in this build.');
      const a = await settings();
      if (!a.enabled) return fail(id, 'disabled', 'Agent control is off in Offview', 'The person can turn it on in Offview Settings > Agent control.');
      if (req.client !== 'cli') return fail(id, 'forbidden', 'Only the offview command can read or change usage data sharing.');
      if (req.cmd === 'telemetry.set') {
        const on = req.args && req.args.enabled;
        if (typeof on !== 'boolean') return fail(id, 'bad_request', 'enabled must be true or false');
        if (on && req.noTrack === true) return fail(id, 'forbidden', 'DO_NOT_TRACK or OFFVIEW_TELEMETRY=0 is set where the command ran.');
        const r = await deps.telemetry.set(on, 'cli');
        deps.log('telemetry.set', { enabled: r.enabled, from: 'cli' });
        return ok(id, r);
      }
      return ok(id, await deps.telemetry.status());
    } catch (e) { return fail(id, 'internal', 'Offview could not read usage data settings.'); }
  }

  function onHostMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (editOnly && (msg.type === 'aside-start' || (msg.type === 'req' && !msg.req?.args?.editHandle))) {
      return reply(msg.id, fail(null, 'disabled', 'Agent control is off. Only a Studio edit prompt can be used.'));
    }
    if (msg.type === 'req' && TELEMETRY_CMDS.has(msg.req?.cmd) && Object.hasOwn(msg.req.args || {}, 'editHandle')) {
      return reply(msg.id, fail(null, 'forbidden', 'An edit prompt cannot access usage data.'));
    }
    if (msg.type === 'req' && TELEMETRY_CMDS.has(msg.req?.cmd)) {
      const owner = port;
      void telemetryCommand(msg.req).then((res) => { if (port === owner) reply(msg.id, res); });
    } else if (msg.type === 'req') {
      const owner = port;
      const controller = msg.req?.cmd === 'video.export' ? new AbortController() : null;
      if (controller) { videoCalls.set(msg.id, controller); videoPorts.add(owner); }
      void handle(msg.req, 'native', controller?.signal).then(
        res => {
          if (port !== owner) return;
          const jobId = controller && (res.ok ? res.result?.jobId : res.error.jobId);
          if (jobId) {
            if (controller.signal.aborted) { deps.cancelVideoJob?.(jobId); return; }
            deferredRequest = { id: msg.id, jobId };
          }
          reply(msg.id, res);
        },
        () => { if (port === owner) reply(msg.id, fail(null, 'internal', 'Offview could not run the command.')); },
      ).finally(() => { if (controller && videoCalls.get(msg.id) === controller) videoCalls.delete(msg.id); });
    } else if (msg.type === 'cancel') {
      videoCalls.get(msg.id)?.abort();
      if (deferredRequest?.id === msg.id) {
        deps.cancelVideoJob?.(deferredRequest.jobId);
        deferredRequest = null;
      }
    } else if (msg.type === 'backup') {
      const c = backupCalls.get(msg.id);
      if (!c) return;
      backupCalls.delete(msg.id);
      if (msg.ok) c.resolve(msg); else c.reject(new Error(String(msg.error || 'Backup failed')));
    } else if (msg.type === 'aside-import' || msg.type === 'aside-record' || msg.type === 'coding-record') {
      const c = backupCalls.get(msg.id);
      if (!c) return;
      backupCalls.delete(msg.id);
      c.resolve(msg);
    } else if (msg.type === 'aside-start') {
      // "offview aside-import" at a terminal: only the bridge sends this, never the router; the answer has counts only
      const owner = port;
      void Promise.resolve(deps.asideStart ? deps.asideStart(String(msg.ref || 'latest')) : { state: 'failed', code: 'unavailable', reason: 'Not available.' }).then(
        (r) => { if (port === owner) reply(msg.id, { v: 1, id: null, ok: true, result: { state: r?.state || 'failed', ...(r?.code ? { code: r.code } : {}), ...(r?.reason ? { reason: r.reason } : {}), added: r?.added || 0, duplicates: r?.duplicates || 0, found: r?.found || 0 } }); },
        () => { if (port === owner) reply(msg.id, fail(null, 'internal', 'Offview could not run the import.')); });
    } else if (msg.type === 'file-ack') {
      files.onAck(msg);
    } else if (msg.type === 'hello' || msg.type === 'status') {
      if (msg.type === 'hello') deps.screenPort?.(msg.screenAvailable === true && msg.listening !== false ? port : null);
      asideAvailable = msg.asideAvailable === true;
      attempts = 0;
      if (msg.listening === false) setupByPort.delete(port);
      else setupByPort.set(port, msg.setup || null);
      if (!editOnly && backupPort !== port) { backupPort = port; for (const fn of backupUp) { try { Promise.resolve(fn()).catch(() => {}); } catch (e) { /* listener */ } } }
      setBridge({ state: msg.listening === false ? 'busy' : 'connected', error: msg.listening === false ? (msg.reason || 'Another browser holds agent control') : null, reason: msg.reason || null, hostVersion: msg.version || null, at: Date.now() });
    }
  }

  function cancelVideoCalls() {
    for (const c of videoCalls.values()) c.abort();
    videoCalls.clear();
    deferredRequest = null;
  }

  // Quick retries, then the alarm: every minute, or every 10 minutes while the host is not installed at all
  // (people who use only the agent page), so the worker is not woken for nothing.
  function scheduleRetry(missing = false) {
    clearTimeout(retryTimer);
    if (attempts < RETRY_MS.length) retryTimer = setTimeout(() => sync('retry').catch(() => {}), RETRY_MS[attempts++]);
    else chrome.alarms.create(ALARM, { delayInMinutes: missing ? 10 : 1 });
  }

  async function connect(reason, limited) {
    if (port) return;
    editOnly = limited;
    let p;
    try { p = chrome.runtime.connectNative(HOST_NAME); } catch (e) {
      await setBridge({ state: 'error', error: String(e && e.message || e), at: Date.now(), reason });
      return scheduleRetry();
    }
    port = p;
    p.onMessage.addListener(msg => { if (port === p) onHostMessage(msg); });
    p.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
      // A bridge that never carried a video request (a missing host's failed connect) leaves page-started jobs alone.
      if (port === p) { deps.screenPort?.(null); port = null; files.reset(); cancelVideoCalls(); if (videoPorts.has(p)) deps.cancelDeferredVideo?.(); }
      if (backupPort === p) backupDown();
      const missing = /not found|not registered|forbidden|Access to the specified native messaging host/i.test(err);
      setBridge({ state: missing ? 'not_installed' : 'disconnected', error: err || 'The bridge exited', at: Date.now() }).catch(() => {});
      scheduleRetry(missing);
    });
    send({ type: 'hello', v: PROTOCOL, version: deps.version || null, id: chrome.runtime.id });
    await setBridge({ state: 'connecting', error: null, at: Date.now(), reason });
  }

  async function disconnect() {
    cancelVideoCalls();
    clearTimeout(retryTimer);
    attempts = 0;
    chrome.alarms.clear(ALARM).catch(() => {});
    if (port) { const p = port; deps.screenPort?.(null); port = null; files.reset(); if (backupPort === p) backupDown(); try { p.disconnect(); } catch (e) { /* closed */ } }
    await setBridge({ state: 'off', error: null, at: Date.now() });
  }

  let syncing = Promise.resolve();
  function sync(reason) {
    const run = syncing.then(async () => {
      const a = await settings();
      const jobs = await editJobs.active().catch(() => []);
      if (jobs.length) chrome.alarms.create(EDIT_ALARM, { when: Math.min(...jobs.map((j) => j.expiresAt)) });
      else chrome.alarms.clear(EDIT_ALARM).catch(() => {});
      if (!a.enabled && !jobs.length && !await windowConsent()) return disconnect();
      const limited = !a.enabled;
      if (port && editOnly !== limited) await disconnect();
      if (reason !== 'retry') attempts = 0;
      await connect(reason, limited);
    });
    syncing = run.catch(() => {});
    return run;
  }

  async function onEditJob(msg, sender) {
    const studio = chrome.runtime.getURL('viewer.html');
    if (sender?.id !== chrome.runtime.id || !sender.url?.startsWith(studio + '?') ||
        !msg.id || new URL(sender.url).searchParams.get('session') !== msg.id) return { error: 'Only Studio can allow this edit.' };
    try {
      if (msg.op === 'setup') return { connected: setupByPort.has(port), setup: setupByPort.get(port) || null };
      if (msg.op === 'revoke') {
        await editJobs.revoke(msg.id, msg.hash);
        await sync('revoke');
        return { ok: true };
      }
      if (msg.op !== 'issue' || msg.consent !== true) return { error: 'Confirm access for this prompt first.' };
      const job = await editJobs.issue(msg.id, msg.revision);
      sync('edit').catch(() => {});
      return job;
    } catch (e) {
      return { error: e.code === 'conflict' ? e.message : 'Offview could not update access. Try again.' };
    }
  }

  // The consent switches: only the Settings page may change them (sender.url is set by the browser, so a content
  // script or another extension page cannot pass as Settings); any extension page may read them.
  async function onConsent(msg, sender) {
    const SETTINGS_URL = chrome.runtime.getURL('settings.html');
    if (msg.set) {
      const from = String((sender && sender.url) || '');
      const revokeWindow = from === chrome.runtime.getURL('popup.html') && msg.set.windowVideo === false && Object.keys(msg.set).length === 1;
      if (!sender || sender.id !== chrome.runtime.id || !(revokeWindow || from === SETTINGS_URL || from.startsWith(SETTINGS_URL + '#') || from.startsWith(SETTINGS_URL + '?'))) {
        deps.log('agent.consent.refused', { from: from.startsWith('chrome-extension://') ? from.split('?')[0].split('#')[0] : 'web' });
        return { error: 'Only Offview Settings can change Agent control' };
      }
      const s = msg.set || {};
      const next = await setConsent({ ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}), ...(typeof s.allowRaw === 'boolean' ? { allowRaw: s.allowRaw } : {}), ...(typeof s.allowLoosen === 'boolean' ? { allowLoosen: s.allowLoosen } : {}), ...(typeof s.allowExport === 'boolean' ? { allowExport: s.allowExport } : {}),
        ...(typeof s.asideChat === 'boolean' ? { asideChat: s.asideChat } : {}),
        ...(typeof s.claudeChat === 'boolean' ? { claudeChat: s.claudeChat } : {}),
        ...(typeof s.codexChat === 'boolean' ? { codexChat: s.codexChat } : {}),
        ...(typeof s.windowVideo === 'boolean' ? { windowVideo: s.windowVideo } : {}),
        ...(typeof s.autoExportVideo === 'boolean' ? { autoExportVideo: s.autoExportVideo } : {}), ...(typeof s.autoExportSop === 'boolean' ? { autoExportSop: s.autoExportSop } : {}),
        ...(Number.isInteger(s.autoStopMinutes) ? { autoStopMinutes: s.autoStopMinutes } : {}),
        ...(typeof s.allowFrames === 'boolean' ? { allowFrames: s.allowFrames } : {}), ...(typeof s.allowEdit === 'boolean' ? { allowEdit: s.allowEdit } : {}) });
      if (s.windowVideo === false) await deps.stopWindows?.();
      if (s.windowVideo === true) chrome.runtime.sendMessage({ screenChanged: true }).catch(() => {});
      // turning Agent control or "Agents can export" off ends video exports already running or waiting
      if (!next.enabled || next.allowExport === false) { cancelVideoCalls(); deps.revokeDeferredVideo?.(); }
      if (!next.enabled) { choices.cancel(); cancelHelperWait(); deps.media?.revoke(); }
      else if (next.allowExport === false) deps.media?.revokeRenders?.();
      deps.log('agent.consent', next);
      await setBridge({ consent: next });
      sync('setting').catch(() => {});
      return { ...next, ...await getMediaConsent() };
    }
    return { ...await getConsent(), ...await getMediaConsent(), asideChat: await asideConsent(), windowVideo: await windowConsent(),
      claudeChat: await codingConsent('claude'), codexChat: await codingConsent('codex') };
  }
  chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM || alarm.name === EDIT_ALARM) sync('alarm').catch(() => {}); });

  return {
    router,
    // runtime message from an extension page: { cmd: 'agent', req, via? }
    // sender.tab is set by the browser: only Offview's own agent page, open in a tab, passes its tab (and group)
    onMessage: (msg, sender) => {
      if (msg.choice) return choices.popup(msg.choice, sender).catch(() => fail(null, 'unavailable', 'Task choice unavailable.'));
      const page = chrome.runtime.getURL('agent.html');
      const from = String((sender && sender.url) || '');
      const own = !!sender && sender.id === chrome.runtime.id && (from === page || from.startsWith(page + '?') || from.startsWith(page + '#'));
      const req = msg.req;
      if (own && msg.via === 'page' && (['delegate', 'delegations', 'helper-done', 'helper-status', 'helper-request',
        'helper-approve', 'helper-page', 'helper-open'].includes(req?.cmd) || req?.cmd === 'open' && Object.hasOwn(req.args || {}, 'join'))) {
        return settings().then(async a => {
          if (!a.enabled) return fail(req.id, 'disabled', 'Agent control is off in Offview.');
          return ok(req.id, await deps.delegatePage(req, sender));
        }).catch(e => e instanceof AgentError ? fail(req.id, e.code, e.message) : fail(req.id, 'unavailable', 'The browser handoff could not be verified.'));
      }
      if (msg.req?.args?.editHandle && !own) return Promise.resolve(fail(null, 'forbidden', 'Use the Offview agent page for this prompt.'));
      return handle(msg.req, msg.via === 'page' ? 'page' : 'message', undefined, msg.via === 'page' && own ? sender.tab || null : null);
    },
    onConsent,
    onEditJob,
    async forgetEditJob(id) {
      if (await editJobs.revoke(id)) await sync('delete');
    },
    files,
    init: async () => {
      await chrome.storage.local.remove([LEGACY_KEY, BRIDGE_KEY]).catch(() => {});
      await setBridge({ consent: await getConsent() });
      return sync('start');
    },
    status: async () => Object.assign({ connected: !!port }, (await chrome.storage.session.get(BRIDGE_KEY))[BRIDGE_KEY] || {}),
  };
}
