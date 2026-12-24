// Agent control in the service worker: builds the command router over the recorder's own functions, answers
// runtime messages from extension pages (the in-browser command page) and keeps the native messaging bridge
// (agent/host.mjs) connected while the person has Agent control on. Off by default; see docs/AGENT-CONTROL.md.
import { HOST_NAME, BRIDGE_KEY, SCREEN_ORIGIN_KEY, PROTOCOL, AgentError, fail, ok } from './protocol.js';
import { cancelHelperWait } from './aside-delegation.js';
import { asideChoices } from './aside-choice.js';
import { createRouter } from './router.js';
import { agentBrowser, asideConsent, codingConsent, getConsent, getMediaConsent, setConsent, takeProfile, tabVideoConsent, windowConsent } from './consent.js';
import { codingTarget } from './coding-record.js';
import { createFileChannel } from './media-channel.js';
import { createEditJobs } from './edit-jobs.js';
import { ownerExports } from './owner-render.js';
import { exportJobs } from './export-jobs.js';
import { cloudRenderRequest } from './cloud.js';
import { choicesOf } from '../core/privacy-choices.js';

const LEGACY_KEY = 'abxAgent'; // early builds kept the consent in chrome.storage.local; never read, removed at start

const PART_CHARS = 4 * 1024 * 1024;   // responses above this go to the host in parts (Chrome caps one message at 64 MiB)
const RETRY_MS = [2000, 5000, 15000];  // then the 1-minute alarm
const HELLO_MS = 45000; // the host answers once its pipe is private; on Windows that check alone can take many seconds
const ALARM = 'abx-agent-bridge';
const EDIT_ALARM = 'abx-edit-expiry';

// The backup folder (safe/backup.js) uses the same port for its own requests, { type: 'backup', id, op, args },
// answered by agent/backup.mjs in the host. It is up only while the bridge is (Agent control on).
const backupCalls = new Map();
const backupUp = new Set();
let backupPort = null;
let asideAvailable = false;
let backupSeq = 0;
// What the other end answers besides commands: a list from the keeper of an agent's browser, null (everything) from the
// person's own bridge.
let services = null;
const serves = (type) => !services || services.includes(type);
function backupDown() {
  backupPort = null;
  services = null;
  for (const c of backupCalls.values()) c.reject(new Error('The bridge disconnected'));
  backupCalls.clear();
}
export const bridge = {
  connected: (type) => !!backupPort && serves(type),
  asideAvailable: () => !!backupPort && asideAvailable,
  onConnect: (fn) => { backupUp.add(fn); },
  call(op, args = {}, ms = 60000) {
    const p = serves('backup') && backupPort;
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
    const p = serves(request.type) && backupPort;
    if (!p) return Promise.reject(new Error('The bridge is not connected'));
    const id = ++backupSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { backupCalls.delete(id); reject(new Error('The bridge did not answer')); }, ms);
      backupCalls.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      try { p.postMessage({ ...request, id, expires: Date.now() + ms }); } catch (e) { backupCalls.get(id)?.reject(e); backupCalls.delete(id); }
    });
  },
};

export function installAgent(deps) {
  const editJobs = createEditJobs({ storage: chrome.storage?.session, getSession: deps.getSession });
  const router = createRouter({ ...deps, managed: () => managed }, editJobs);
  let port = null;
  let editOnly = false;
  const videoCalls = new Map();
  const videoPorts = new WeakSet();
  const setupByPort = new WeakMap();
  let deferredRequest;
  let attempts = 0;
  let retryTimer = null;
  let helloTimer = null;
  let lastStatus = '';
  let managed = false;
  let keeper;

  const settings = () => getConsent();
  // In a browser Offview opened, the yes given at install replaces the prompt: the caller's own recordings only.
  async function ownsRecording(session, key) {
    const by = session?.startedBy;
    if (!by || !key) return false;
    return by.callerKey ? by.callerKey === key : !!by.keyTag && by.keyTag === await deps.keyTag(key);
  }
  const exports = ownerExports({ settings, agentBrowser, owns: ownsRecording, media: deps.media, getSession: deps.getSession, render: (s, batch) => router.person.ownerRender(s, batch), cancelExport: deps.cancelExport, claimExport: deps.claimExport, dismissExport: deps.dismissExport });
  chrome.runtime.onConnect?.addListener(exports.connect);
  chrome.runtime.onMessage?.addListener(exports.message);
  const choices = asideChoices({ settings, status: deps.status, windowVideo: windowConsent, start: (req, tab, valid) => handle(req, 'page', undefined, tab, valid) });
  chrome.runtime.onConnect?.addListener(choices.connect);

  // Bridge state for Settings and the agent page, in chrome.storage.session: its default access level is
  // TRUSTED_CONTEXTS, so content scripts can neither read nor write it. It is display only, never authority.
  // One change at a time: two together would each read the old state, and the later save would undo the other's.
  let bridgeSaves = Promise.resolve();
  function setBridge(patch) {
    const save = bridgeSaves.then(() => saveBridge(patch));
    bridgeSaves = save.catch(() => {});
    return save;
  }
  async function saveBridge(patch) {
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

  // The person's site and privacy choices go to the bridge, so that browsers Offview opens for agents follow them.
  // A bridge that is off has no connection, but what it was told before still counts there: a change is then handed
  // over on a connection of its own, which carries nothing else.
  let handover;
  async function shareChoices(again = false) {
    if (managed) return;
    const { offviewShared: shared } = await chrome.storage.local.get('offviewShared');
    if (!port && !shared) return;
    const browser = shared?.browser || crypto.randomUUID(), choices = choicesOf(await deps.getSettings());
    const sent = JSON.stringify(choices);
    if (!again && shared?.sent === sent) return;
    if (!shared) await chrome.storage.local.set({ offviewShared: { browser } });
    const message = { type: 'privacy', browser, choices };
    if (port) return void send(message);
    handover?.disconnect();
    const own = handover = chrome.runtime.connectNative(HOST_NAME);
    const timer = setTimeout(() => own.disconnect(), 20000);
    const done = () => { clearTimeout(timer); if (handover === own) handover = null; };
    own.onDisconnect.addListener(() => { void chrome.runtime.lastError; done(); });
    own.onMessage.addListener(async msg => {
      if (msg.type !== 'privacy') return;
      await choicesSaved(msg);
      own.disconnect();
      done();
    });
    own.postMessage(message);
  }
  const choicesSaved = async ({ browser, saved }) => {
    if (saved) await chrome.storage.local.set({ offviewShared: { browser, sent: JSON.stringify(saved) } });
  };

  function send(msg) { try { port && port.postMessage(msg); return true; } catch (e) { return false; } }
  // media files to the host's media folder: only while the bridge is connected
  const files = createFileChannel((msg) => !!port && !editOnly && serves('file') && send(msg), { connected: () => !!port && !editOnly && serves('file') });

  function reply(id, res) {
    let text;
    try { text = JSON.stringify(res); } catch (e) { text = JSON.stringify(fail(res && res.id, 'internal', 'Result could not be serialized')); }
    if (text.length <= PART_CHARS) return send({ type: 'res', id, json: text });
    const n = Math.ceil(text.length / PART_CHARS);
    for (let i = 0; i < n; i++) if (!send({ type: 'part', id, i, n, data: text.slice(i * PART_CHARS, (i + 1) * PART_CHARS) })) return false;
    return true;
  }

  const TELEMETRY_CMDS = new Set(['telemetry.status', 'telemetry.set']);
  async function telemetryCommand(req) {
    const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
    try {
      if (!deps.telemetry) return fail(id, 'unavailable', 'Usage data is not available in this build.');
      const a = await settings();
      if (!a.enabled) return fail(id, 'disabled', 'Agent control is off in Offview', 'The person can turn it on in Offview Settings > Agent control.');
      if (req.cmd === 'telemetry.set') {
        const on = req.args && req.args.enabled;
        if (typeof on !== 'boolean') return fail(id, 'bad_request', 'enabled must be true or false');
        if (on && req.noTrack === true) return fail(id, 'forbidden', 'DO_NOT_TRACK or OFFVIEW_TELEMETRY=0 is set where the command ran.');
        if (on) return fail(id, 'forbidden', 'To share usage data, turn it on in Offview Settings > Usage data.');
        const r = await deps.telemetry.set(false, 'cli');
        deps.log('telemetry.set', { enabled: r.enabled, from: 'cli' });
        return ok(id, req.client === 'cli' ? r : { enabled: r.enabled });
      }
      if (req.client !== 'cli') return fail(id, 'forbidden', 'Only the offview command can read usage data sharing.');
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
    if (msg.type === 'req' && ['owner.render', 'owner.clean', 'owner.status'].includes(msg.req?.cmd)) {
      const owner = port;
      const controller = msg.req.cmd !== 'owner.status' ? new AbortController() : null;
      if (controller) videoCalls.set(msg.id, controller);
      void exports.handle(msg.req, controller?.signal).then(res => { if (port === owner) reply(msg.id, res); })
        .finally(() => { if (controller && videoCalls.get(msg.id) === controller) videoCalls.delete(msg.id); });
    } else if (msg.type === 'req' && msg.req?.cmd === 'cloud.render') {
      const owner = port;
      const controller = new AbortController();
      videoCalls.set(msg.id, controller);
      const fields = Object.hasOwn(msg.req.args || {}, 'editHandle') ? null : { settings, cloudRender: deps.cloudRender, authorize: r => router.cloudAuthorize(r), approve: (review, signal) => exports.approveCloud(review, signal), signal: controller.signal, log: deps.log };
      void (fields ? cloudRenderRequest(msg.req, fields) : Promise.resolve(fail(null, 'forbidden', 'An edit prompt cannot upload to the cloud.')))
        .then(res => { if (port === owner) reply(msg.id, res); })
        .finally(() => { if (videoCalls.get(msg.id) === controller) videoCalls.delete(msg.id); });
    } else if (msg.type === 'req' && msg.req?.cmd === 'agent.here') {
      const owner = port, key = msg.req.args?.sessionKey;
      if (typeof key === 'string' && key) here.set(msg.id, key);
      void settings().then(a => (a.enabled && here.has(msg.id) ? deps.agentHere(key) : null)).then(
        id => (id ? ok(null, { sessionId: id }) : fail(null, 'not_found', 'No recording of this task is running.')),
        () => fail(null, 'internal', 'Offview could not note the connection.')).then(res => { if (port === owner) reply(msg.id, res); });
    } else if (msg.type === 'gone') {
      left([msg.id], true);
    } else if (msg.type === 'req' && TELEMETRY_CMDS.has(msg.req?.cmd)) {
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
        error => {
          if (port === owner) reply(msg.id, fail(null, 'internal',
            owner === keeper && error?.message || 'Offview could not run the command.'));
        },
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
    } else if (msg.type === 'aside-import' || msg.type === 'aside-record' || msg.type === 'coding-record' || msg.type === 'cloud') {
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
    } else if (msg.type === 'privacy') {
      void choicesSaved(msg).then(() => shareChoices()).catch(() => {});
    } else if (msg.type === 'file-ack') {
      files.onAck(msg);
    } else if (msg.type === 'hello' || msg.type === 'status') {
      // also from a browser that waits because another one holds the bridge
      void shareChoices(true).catch(() => {});
      if (msg.type === 'hello') {
        deps.screenPort?.(msg.screenAvailable === true && msg.listening !== false ? port : null);
        // which browser the helper found it was started by (agent/windows-capture.mjs), so Settings offers window video only in Aside
        if (['aside', 'other', 'unknown'].includes(msg.screenOrigin)) chrome.storage.local.set({ [SCREEN_ORIGIN_KEY]: msg.screenOrigin }).catch(() => {});
      }
      asideAvailable = msg.asideAvailable === true;
      attempts = 0;
      clearTimeout(helloTimer);
      if (msg.listening === false) setupByPort.delete(port);
      else setupByPort.set(port, msg.setup || null);
      services = Array.isArray(msg.services) ? msg.services : null;
      if (msg.listening !== false) deps.bridgeBack?.();
      if (!editOnly && backupPort !== port) { backupPort = port; if (serves('backup')) for (const fn of backupUp) { try { Promise.resolve(fn()).catch(() => {}); } catch (e) { /* listener */ } } }
      setBridge({ state: msg.listening === false ? 'busy' : 'connected', error: msg.listening === false ? (msg.reason || 'Another browser holds agent control') : null, reason: msg.reason || null, hostVersion: msg.version || null, at: Date.now() });
    }
  }

  // Agents connected to the person's own Chrome: the request that said so -> its key. The last one of a key counts.
  const here = new Map();
  function left(ids, gone) {
    const keys = new Set(ids.map(id => here.get(id)).filter(Boolean));
    for (const id of ids) here.delete(id);
    for (const key of keys) if (![...here.values()].includes(key)) void deps.agentLeft(key, gone).catch(() => {});
  }

  function cancelVideoCalls() {
    exports.cancel();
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
    if (managed) {
      if (!keeper) return;
      port = keeper;
      onHostMessage(keeper.hello);
      return;
    }
    // saved first: the bridge can answer before a later save lands, which would then hide that it is connected
    await setBridge({ state: 'connecting', error: null, at: Date.now(), reason }).catch(() => {});
    let p;
    try { p = chrome.runtime.connectNative(HOST_NAME); } catch (e) {
      await setBridge({ state: 'error', error: String(e && e.message || e), at: Date.now(), reason });
      return scheduleRetry();
    }
    port = p;
    p.onMessage.addListener(msg => { if (port === p) onHostMessage(msg); });
    const lost = (state, error, missing) => {
      if (port === p) clearTimeout(helloTimer);
      // A bridge that never carried a video request (a missing host's failed connect) leaves page-started jobs alone.
      if (port === p) { deps.screenPort?.(null); port = null; files.reset(); cancelVideoCalls(); left([...here.keys()], false); if (videoPorts.has(p)) deps.cancelDeferredVideo?.(); }
      if (backupPort === p) backupDown();
      setBridge({ state, error, at: Date.now() }).catch(() => {});
      scheduleRetry(missing);
    };
    p.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
      const missing = /not found|not registered|forbidden|Access to the specified native messaging host/i.test(err);
      lost(missing ? 'not_installed' : 'disconnected', err || 'The bridge exited', missing);
    });
    // a host that starts and never answers is said to be silent and started again, not waited for
    clearTimeout(helloTimer);
    helloTimer = setTimeout(() => {
      if (port !== p) return;
      lost('error', 'The bridge started but did not answer. Offview tries again.', false);
      try { p.disconnect(); } catch (e) { /* closed */ }
    }, deps.helloMs ?? HELLO_MS);
    send({ type: 'hello', v: PROTOCOL, version: deps.version || null, id: chrome.runtime.id });
  }

  async function disconnect() {
    cancelVideoCalls();
    clearTimeout(retryTimer);
    clearTimeout(helloTimer);
    attempts = 0;
    chrome.alarms.clear(ALARM).catch(() => {});
    if (port) { const p = port; deps.screenPort?.(null); port = null; files.reset(); left([...here.keys()], false); if (backupPort === p) backupDown(); try { p.disconnect(); } catch (e) { /* closed */ } }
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

  // Only the debugging pipe of the process that launched this browser can add offviewHost and call this.
  async function connectKeeper(hello, show, permitted, choices) {
    const send = globalThis.offviewHost;
    if (typeof send !== 'function') return false;
    await takeProfile({ permitted, used: deps.profileUsed });
    managed = true;
    if (choices) await deps.followPerson(choices);
    await chrome.storage.session.set({ offviewKeeper: true });
    await deps.welcomed();
    await syncing;
    if (port) await disconnect();
    if (!keeper && !show) chrome.tabs.onCreated.addListener(async tab => {
      try {
        const window = await chrome.windows.get(tab.windowId, { populate: true });
        if (window.type === 'normal' && window.tabs.length > 1) {
          await chrome.windows.create({ tabId: tab.id, focused: false });
        }
      } catch {
        if (await chrome.tabs.get(tab.id).catch(() => null)) globalThis.offviewWindowFailure = true;
      }
    });
    keeper = { hello, postMessage: msg => send(JSON.stringify(msg)), disconnect() {} };
    globalThis.ABX.receiveKeeper = msg => {
      if (port === keeper) onHostMessage(msg);
      else if (msg.type === 'req') keeper.postMessage({ type: 'res', id: msg.id, json: JSON.stringify(fail(msg.req.id, 'disabled', 'Agent control is off in Offview.')) });
    };
    await sync('keeper');
    return true;
  }

  chrome.runtime.onMessage?.addListener((msg, sender, reply) => {
    if (!msg?.offviewPage || sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0 ||
        !sender.documentId || !/^https?:/.test(sender.url)) return;
    deps.keeperPage(msg.offviewPage, sender).then(reply, () => reply({ skip: true }));
    return true;
  });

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
      const film = from === chrome.runtime.getURL('popup.html') && typeof msg.set.tabVideo === 'boolean' && Object.keys(msg.set).length === 1;
      if (!sender || sender.id !== chrome.runtime.id || !(revokeWindow || film || from === SETTINGS_URL || from.startsWith(SETTINGS_URL + '#') || from.startsWith(SETTINGS_URL + '?'))) {
        deps.log('agent.consent.refused', { from: from.startsWith('chrome-extension://') ? from.split('?')[0].split('#')[0] : 'web' });
        return { error: 'Only Offview Settings can change Agent control' };
      }
      const s = msg.set || {};
      const next = await setConsent({ ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}), ...(typeof s.allowRaw === 'boolean' ? { allowRaw: s.allowRaw } : {}), ...(typeof s.allowLoosen === 'boolean' ? { allowLoosen: s.allowLoosen } : {}), ...(typeof s.allowExport === 'boolean' ? { allowExport: s.allowExport } : {}),
        ...(typeof s.asideChat === 'boolean' ? { asideChat: s.asideChat } : {}),
        ...(typeof s.claudeChat === 'boolean' ? { claudeChat: s.claudeChat } : {}),
        ...(typeof s.codexChat === 'boolean' ? { codexChat: s.codexChat } : {}),
        ...(typeof s.windowVideo === 'boolean' ? { windowVideo: s.windowVideo } : {}),
        ...(typeof s.tabVideo === 'boolean' ? { tabVideo: s.tabVideo } : {}),
        ...(typeof s.autoExportVideo === 'boolean' ? { autoExportVideo: s.autoExportVideo } : {}), ...(typeof s.autoExportSop === 'boolean' ? { autoExportSop: s.autoExportSop } : {}),
        ...(Number.isInteger(s.autoStopMinutes) ? { autoStopMinutes: s.autoStopMinutes } : {}),
        ...(typeof s.allowFrames === 'boolean' ? { allowFrames: s.allowFrames } : {}), ...(typeof s.allowEdit === 'boolean' ? { allowEdit: s.allowEdit } : {}) });
      if (s.windowVideo === false) await deps.stopWindows?.();
      if (typeof s.tabVideo === 'boolean') await deps.filmTabs?.(s.tabVideo);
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
    return { ...await getConsent(), ...await getMediaConsent(), asideChat: await asideConsent(), windowVideo: await windowConsent(), tabVideo: await tabVideoConsent(),
      claudeChat: await codingConsent('claude'), codexChat: await codingConsent('codex') };
  }
  chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM || alarm.name === EDIT_ALARM) sync('alarm').catch(() => {}); });

  return {
    router,
    shareChoices,
    offerWindow: choices.offerWindow,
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
      managed = typeof globalThis.offviewHost === 'function' ||
        (await chrome.storage.local.get?.('offviewManagedProfile'))?.offviewManagedProfile === true;
      if (globalThis.ABX) {
        globalThis.ABX.connectKeeper = connectKeeper;
        globalThis.ABX.exportJobs = exportJobs({ getSession: deps.getSession, getSettings: deps.getSettings, prepare: deps.media?.prepare, exports });
      }
      await setBridge({ consent: await getConsent() });
      await sync('start');
      void shareChoices().catch(() => {});
    },
    status: async () => Object.assign({ connected: !!port }, (await chrome.storage.session.get(BRIDGE_KEY))[BRIDGE_KEY] || {}),
  };
}
