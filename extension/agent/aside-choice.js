import { fail, ok, validateRequest } from './protocol.js';
import { workspaceWithoutVideo } from './recording-alert.js';

const lifetime = 120000;
const unavailable = () => fail(null, 'conflict', 'This task choice is no longer available. Do not begin work.');

export function asideChoices({ settings, status, start, windowVideo = async () => false }) {
  const pending = new Map();
  const windows = new Map();
  let counter;

  async function nextNumber() {
    counter ||= chrome.storage.session.get('asideChoiceNumber').then(s => s.asideChoiceNumber || 0);
    counter = counter.then(async last => {
      const number = last + 1;
      await chrome.storage.session.set({ asideChoiceNumber: number });
      return number;
    });
    return counter;
  }

  async function current({ tab, documentId }) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'], tabIds: [tab.id],
      documentIds: [documentId], windowIds: [tab.windowId], frameIds: [0] });
    return contexts.length === 1;
  }

  function connect(port) {
    if (port.name !== 'aside-choice') return;
    const sender = port.sender;
    const page = chrome.runtime.getURL('agent.html');
    if (sender?.id !== chrome.runtime.id || !sender.tab || sender.tab.incognito || sender.frameId !== 0 ||
        !sender.documentId || sender.url?.split(/[?#]/)[0] !== page) return port.disconnect();
    const token = crypto.randomUUID();
    let closed = false, timer, started = false;
    function finish(result) {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      pending.delete(token);
      if (result) port.postMessage(result);
    }
    port.onDisconnect.addListener(() => finish());
    port.onMessage.addListener(req => {
      if (started) return;
      started = true;
      prepare(req).catch(() => finish(unavailable()));
    });

    async function prepare(req) {
      const { sessionKey, asideTask, workspace, screen, ...extra } = req.args || {};
      if (req.agent !== 'aside' || req.cmd !== 'choose-task' || !['off', 'window'].includes(screen) || !sessionKey ||
          !validateRequest({ ...req, cmd: 'status', args: { sessionKey } }).ok || Object.keys(extra).length ||
          (asideTask !== undefined && (typeof asideTask !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(asideTask))) ||
          (workspace !== undefined && workspace !== true && workspace !== 'true')) {
        return finish(fail(req.id, 'bad_request', 'Use a private Aside key, screen off or window and no tab or window scope.'));
      }
      if (!(await settings()).enabled) return finish(fail(req.id, 'disabled', 'Agent control is off.'));
      const live = await status({ callerKey: sessionKey });
      if (live?.recording) {
        if (live.startedBy?.agent !== 'aside' || live.startedBy.via !== 'page' || live.startedBy.screen !== screen ||
            live.scope?.mode !== 'tabs' || !!live.startedBy.workspace !== !!workspace) return finish(unavailable());
        return finish(ok(req.id, { recording: true, sessionId: live.sessionId, reused: true, screen,
          ...(screen === 'off' && workspaceWithoutVideo(live.startedBy)) }));
      }
      const win = await chrome.windows.get(sender.tab.windowId);
      if (win.type !== 'normal' || win.incognito || !await current(sender) || closed) return finish(unavailable());
      const number = await nextNumber();
      if (closed || pending.size >= 8 || [...pending.values()].some(p => p.key === sessionKey || p.sender.documentId === sender.documentId ||
          (asideTask && p.task === asideTask))) return finish(unavailable());
      const expiresAt = Date.now() + lifetime;
      const args = { sessionKey, screen, name: `Aside task ${number}`, ...(workspace && { workspace: true }), ...(asideTask && { asideTask }) };
      const choice = { sender, key: sessionKey, task: asideTask, number, expiresAt, finish, screen,
        valid: async () => (await settings()).enabled && await current(sender) && !closed && Date.now() < expiresAt,
        run: binding => start({ ...req, cmd: 'start', args }, sender.tab, { valid: choice.valid, binding }) };
      pending.set(token, choice);
      port.postMessage(ok(req.id, { waiting: true, number, expiresAt }));
      timer = setInterval(() => {
        if (!choice.busy && Date.now() >= expiresAt) return finish(unavailable());
        port.postMessage({ waiting: true });
      }, 20000);
    }
  }

  async function offerWindow(windowId, valid, accept) {
    const number = await nextNumber();
    if (!valid()) return;
    const token = crypto.randomUUID();
    windows.set(token, { windowId, number, valid, accept });
    return { number, remove: () => windows.delete(token) };
  }

  async function popup({ action, token, windowId, proof }, sender) {
    if (sender?.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html') || sender.tab ||
        !Number.isInteger(windowId) || !(await settings()).enabled) return unavailable();
    const contexts = () => chrome.runtime.getContexts({ contextTypes: ['POPUP'], documentUrls: [sender.url], frameIds: [0], incognito: false });
    const open = await contexts();
    if (open.length !== 1 || (sender.documentId && sender.documentId !== open[0].documentId)) return unavailable();
    const eligible = p => p && !p.busy && p.sender.tab.windowId === windowId && p.expiresAt > Date.now();
    if (action === 'list') {
      const choices = [];
      for (const [token, p] of pending) {
        if (eligible(p) && await current(p.sender)) choices.push({ token, number: p.number, ...(p.screen === 'window' && { video: true }) });
      }
      if (choices.some(c => c.video) && !await windowVideo()) for (const c of choices) delete c.video;
      if (windows.size && await windowVideo()) for (const [token, w] of windows) {
        if (w.windowId === windowId && w.valid()) choices.push({ token, number: w.number, video: true, windowOnly: true });
      }
      return ok(null, { choices });
    }
    const currentPopup = async () => {
      const now = await contexts();
      return !!open[0].documentId && now.length === 1 && now[0].documentId === open[0].documentId;
    };
    const ready = Promise.withResolvers();
    const binding = typeof proof === 'string' && /^[a-f0-9]{32}$/.test(proof) && await currentPopup()
      ? { proof, valid: currentPopup, finish: ready.resolve } : null;
    async function verified() {
      const timer = setTimeout(() => ready.resolve(false), 6000);
      try { return await ready.promise; } finally { clearTimeout(timer); }
    }
    const w = windows.get(token);
    if (w) {
      if (w.windowId !== windowId || !w.valid() || !['record', 'cancel'].includes(action)) return unavailable();
      windows.delete(token);
      const requested = await w.accept(action === 'record' && await windowVideo() ? binding : null);
      return ok(null, { windowOnly: true, verified: !!(requested && binding && await verified()), cancelled: action === 'cancel' });
    }
    const p = pending.get(token);
    if (!eligible(p) || !['record', 'cancel'].includes(action)) return unavailable();
    p.busy = true;
    if (action === 'cancel') {
      p.finish(fail(null, 'cancelled', 'The owner declined this task recording.'));
      return ok(null, { cancelled: true });
    }
    if (!await current(p.sender).catch(() => false) || pending.get(token) !== p || p.expiresAt <= Date.now()) {
      p.finish(unavailable());
      return unavailable();
    }
    const result = await p.run(p.screen === 'window' && await windowVideo() ? binding : null).catch(unavailable);
    p.finish(result);
    if (result.ok && !result.result.reused) {
      const id = result.result.sessionId;
      await chrome.storage.session.set({ ['asideChoice:' + id]: p.number }).catch(() => {});
    }
    return result.ok ? ok(null, { recording: true, ...(binding && p.screen === 'window' && !result.result.reused && { verified: await verified() }) }) : unavailable();
  }

  return {
    connect, popup, offerWindow,
    waiting: key => [...pending.values()].some(p => p.key === key),
    cancel() { windows.clear(); for (const p of pending.values()) p.finish(unavailable()); },
  };
}
