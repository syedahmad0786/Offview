// Real video of an agent recording's tabs in the browser the agent works in, also behind another tab or in a minimized
// window. The worker attaches Chrome's debugger to the web pages of that recording's own tabs and to no other tab;
// live-tabs.js picks what is live, picture-guard.js answers for every picture, tab-stream.js encodes and saves.
// Off until the person said yes once (ui/film-question.js, agent/consent.js).
import { owns } from '../core/session-membership.js';
import { delay } from './delay.js';
import { MODEST, liveVideo } from './live-tabs.js';
import { tabFrames } from './tab-frames.js';
import { STREAM_CHANNEL } from './tab-stream-channel.js';

export const GUARD_FILES = ['shared/sanitize.js', 'screen/picture-guard.js'];
const SYNC_MS = 1000;
const REFUSED_MS = 5000;     // a tab Chrome did not let Offview film is asked for again
// The browser's own answers tell how busy it is: a question that takes 5 to 50 ms at rest. Filming makes room when they
// get slow: it ends for a minute, and for the rest of the recording when that happens again.
const SLOW_MS = 400, STUCK_MS = 2500, SLOW_TIMES = 4;
const PAUSE_MS = 60000;
const LAST_MS = 700;         // Stop waits this long for each tab's last picture; nothing taken later is kept
const STOP_MS = 2500;        // and this long for the videos to be saved. What takes longer goes on after it
// The page that encodes and saves can stand still, or wait for a disk or a database that does. Nothing but the pictures
// may notice: it is asked for little at a time, and one question without an answer in this time ends the filming.
const LATE_MS = 1500;        // a picture that takes so long to be saved is late
const ANSWER_MS = 3000, OPEN_MS = 10000, CLOSE_MS = 8000;
const OPEN_TRIES = 3;
// Work without input (a script that scrolls, a page that opens, reading) also names the tab an agent works in, but a page
// can do the same by itself: it counts after a calm moment of that tab, and once no other tab had input for a while.
const AWAY_MS = 10000;       // a window minimized for less is not worth a word
const CALM_MS = 2000, INPUT_MS = 5000;

const webPage = (tab) => !tab.discarded && /^https?:/.test(tab.url || '');

// What live-tabs.js and tab-frames.js speak to, over chrome.debugger: a tab's session is its id.
export function debuggerPipe({ attach, detach, sendCommand }) {
  const listeners = { event: new Set(), close: new Set() };
  const emit = (type, value) => { for (const fn of [...listeners[type]]) fn(value); };
  return {
    emit,
    on: (type, fn) => { listeners[type].add(fn); },
    once: (type, fn) => { listeners[type].add(fn); },
    off: (type, fn) => { listeners[type].delete(fn); },
    async send(method, params = {}, session, { timeout = 10000 } = {}) {
      if (method === 'Target.attachToTarget') {
        await attach(Number(params.targetId));
        return { sessionId: params.targetId };
      }
      if (method === 'Target.detachFromTarget') return detach(Number(params.sessionId));
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(method + ' timed out.')), timeout); });
      try { return await Promise.race([sendCommand({ tabId: Number(session) }, method, params), late]) || {}; } finally { clearTimeout(timer); }
    },
    receive: ({ tabId }, method, params = {}) => emit('event', { method, params, sessionId: String(tabId) }),
  };
}

// The encoder in the shared offscreen page (tab-stream.js). Only that page listens, so no other page is sent a picture.
function encoderCalls() {
  const channel = new BroadcastChannel(STREAM_CHANNEL), waiting = new Map(), from = crypto.randomUUID();
  let last = 0;
  channel.onmessage = ({ data }) => {
    if (data.to !== from) return;
    waiting.get(data.n)?.(data);
    waiting.delete(data.n);
  };
  const call = async (method, values, timeout = { open: OPEN_MS, close: CLOSE_MS }[method] || ANSWER_MS) => {
    const n = ++last;
    let timer;
    const { value, error } = await new Promise((resolve) => {
      waiting.set(n, resolve);
      timer = setTimeout(() => { waiting.delete(n); resolve({ error: 'The encoder page did not answer.' }); }, timeout);
      channel.postMessage({ from, n, method, values });
    });
    clearTimeout(timer);
    if (error) throw new Error(error);
    return value;
  };
  return { call, close: () => channel.close() };
}

// deps: { allowed(): Promise<whether the person's yes stands>, active(): recordings' states, aliasOf(id, tabId), tell(id, reason): why there is no video, for the agent, lost(id, reason): the same, for good, away(id, { since, ms }): how long its window was minimized with nothing drawn, openEncoder(): Promise<boolean>, endVideo(id, at, reason): ends the rows of a video whose page did not, log }
export function installPictures(deps) {
  const films = new Map(), openedAt = new Map(); // openedAt: tab -> when its page opened, while anything is filmed: it may join later
  let refusals = 0, encode = null, share = 1, sampled = null;
  const call = (...args) => (encode ||= encoderCalls()).call(...args);
  const stateOf = (id) => deps.active().find((s) => s.sessionId === id);
  // A tab two recordings share is filmed for the first of them, the one its page is told of (recorderOptions in sw.js).
  const ownerOf = (tabId) => deps.active().find((s) => s.pictures && owns(s.scope, tabId))?.sessionId;
  const filmOf = (tabId) => [...films.values()].find((f) => f.tabs.has(tabId));

  // The share of the processors that is taken. Without that permission late pictures alone tell that it is much.
  async function measure() {
    if (!chrome.system?.cpu) return;
    const { processors } = await chrome.system.cpu.getInfo();
    const now = processors.reduce((a, { usage }) => ({ idle: a.idle + usage.idle, total: a.total + usage.total }), { idle: 0, total: 0 });
    if (sampled && now.total > sampled.total) share = 1 - (now.idle - sampled.idle) / (now.total - sampled.total);
    sampled = now;
  }

  // ---------- the guard, in every frame of the recording's tabs only ----------
  const inject = (target) => chrome.scripting.executeScript({ target, files: GUARD_FILES, injectImmediately: true }).catch(() => {});
  if (chrome.debugger) chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, documentLifecycle, transitionType, transitionQualifiers = [] }) => {
    if (!frameId && documentLifecycle === 'active' && transitionType !== 'reload' && !transitionQualifiers.includes('client_redirect')) {
      if (films.size) openedAt.set(tabId, Date.now());
      moved(tabId);
    }
    const film = filmOf(tabId);
    if (!film || !documentId) return;
    film.pages?.committed(String(tabId), frameId);
    inject({ tabId, documentIds: [documentId] });
  });

  // ---------- Chrome's debugger ----------
  const covers = (film, tabId) => films.get(film.id) === film && !film.lost && film.tabs.has(tabId) && ownerOf(tabId) === film.id;
  const foreign = () => new Error('This tab is not the recording’s.');
  async function attach(film, tabId) {
    const target = { tabId };
    if (!covers(film, tabId)) throw foreign();
    try {
      await chrome.debugger.attach(target, '1.3').catch(async (error) => {
        if (!/already attached/i.test(error.message)) throw error;
        await chrome.debugger.detach(target);          // left by a worker that ended
        if (!covers(film, tabId)) throw foreign();
        await chrome.debugger.attach(target, '1.3');
      });
    } catch (error) {
      if (!covers(film, tabId)) throw error;
      deps.log('tab-video.refused', { error: String(error.message).slice(0, 120) });
      film.refused.set(tabId, Date.now());
      drop(film, tabId);
      gap(film, tabId, 'refused');
      throw error;
    }
    film.refused.delete(tabId);
    if (covers(film, tabId)) return;
    await detach(tabId);
    throw foreign();
  }
  const detach = (tabId) => chrome.debugger.detach({ tabId }).catch(() => {});
  function drop(film, tabId) {
    if (!film.tabs.delete(tabId)) return;
    film.pipe.emit('event', { method: 'Target.targetDestroyed', params: { targetId: String(tabId) } });
  }
  chrome.debugger?.onEvent.addListener((source, method, params) => { filmOf(source.tabId)?.pipe.receive(source, method, params); });
  chrome.debugger?.onDetach.addListener(({ tabId }, reason) => {
    const film = filmOf(tabId);
    if (!film) return;
    // The bar belongs to all of them: closing it ends every one.
    if (reason === 'canceled_by_user') return void [...films.values()].forEach((f) => lose(f, 'cancelled'));
    drop(film, tabId);
    // Chrome also ends it by itself, for a page with a frame that nobody may debug. A tab that was closed has no gap.
    film.refused.set(tabId, Date.now());
    chrome.tabs.get(tabId).then((t) => { if (webPage(t) && !film.tabs.has(tabId) && ownerOf(tabId) === film.id && !film.cut) gap(film, tabId, 'refused'); }, () => {});
  });

  // ---------- the tab the agent works in ----------
  function lead(film, tabId) {
    film.leadAt = Date.now();
    film.moved = null;
    if (film.live && film.tabs.has(tabId)) film.live.acted(String(tabId));
    else film.acted = tabId;                         // before its pictures began
  }
  function acted(tabId) {
    const film = films.get(ownerOf(tabId));
    if (!film) return;
    film.usedAt.set(tabId, film.inputAt = Date.now());
    lead(film, tabId);
  }
  // at: when it was. One that came before the last sign of work says nothing about now.
  function moved(tabId, at = Date.now()) {
    const film = films.get(ownerOf(tabId));
    if (!film || at < film.leadAt) return;
    const calm = at - (film.usedAt.get(tabId) || 0) >= CALM_MS;
    film.usedAt.set(tabId, at);
    if (!calm) return;
    if (Date.now() - film.inputAt < INPUT_MS) film.moved = tabId;
    else lead(film, tabId);
  }

  // ---------- a recording ----------
  const gap = (film, tabId, reason) => call('gap', [{ tabId: deps.aliasOf(film.id, tabId), at: Date.now(), reason }, film.id]).catch(() => {});

  // Its pictures end here: the pages go on, and every tab says why it has no video.
  function end(film, reason) {
    film.pipe.emit('close');
    film.pages?.close();
    const tabs = [...film.tabs];
    film.tabs.clear();
    for (const tabId of tabs) {
      detach(tabId);
      film.told.add(tabId);
      gap(film, tabId, reason);
    }
  }
  function lose(film, reason) {
    if (film.lost) return;
    film.lost = reason;
    end(film, reason);
    deps.lost(film.id, reason).catch(() => {});
    deps.log('tab-video.ended', { reason });
  }

  // ---------- is the browser still quick? ----------
  // reason: 'slow' for the browser's own answers, 'encoder' for those of the page that saves the pictures.
  function took(film, ms, reason = 'slow') {
    if (film.lost || film.paused || film.cut) return;
    film.late[reason] = Math.max(0, (film.late[reason] || 0) + (ms >= (reason === 'encoder' ? LATE_MS : SLOW_MS) ? 1 : -0.25));
    if (ms < STUCK_MS && film.late[reason] < SLOW_TIMES) return;
    deps.log('tab-video.slow', { ms: Math.round(ms), again: film.pauses > 0, reason });
    if (film.pauses++) return lose(film, reason);
    film.paused = Date.now() + (deps.pauseMs || PAUSE_MS);
    film.pausedBy = reason;
    end(film, reason);
  }
  // silent: the page left the last question without an answer, so Stop does not wait for it either.
  async function saved(film, method, values) {
    const began = performance.now();
    try {
      const answer = await call(method, values);
      film.silent = false;
      if (method === 'picture') took(film, performance.now() - began, 'encoder');
      return answer;
    } catch (error) {
      if (performance.now() - began >= ANSWER_MS) {
        film.silent = true;
        took(film, performance.now() - began, 'encoder');
      }
      throw error;
    }
  }
  async function timed(film, promise) {
    const began = performance.now(), stuck = setTimeout(() => took(film, STUCK_MS), STUCK_MS);
    try { return await promise; } finally {
      clearTimeout(stuck);
      const ms = performance.now() - began;
      if (ms < STUCK_MS) took(film, ms);
    }
  }

  async function sync(film) {
    if (film.syncing || film.cut) return;
    film.syncing = true;
    try {
      await measure().catch(() => {});
      const now = Date.now(), scope = stateOf(film.id)?.scope;
      if (!scope) return;
      if (film.moved !== null && now - film.inputAt >= INPUT_MS) lead(film, film.moved);
      if (film.paused && now >= film.paused) {
        Object.assign(film, { paused: 0, late: {} });
        film.told.clear();
        begin(film);
      }
      // Only its own tabs are looked at: a list of all of them is long work for a browser with hundreds.
      const mine = [...new Set([...scope.tabIds, ...scope.descendants])].filter((id) => ownerOf(id) === film.id);
      const all = await timed(film, Promise.all(mine.map((id) => chrome.tabs.get(id).catch(() => null))));
      if (films.get(film.id) !== film || film.cut || !stateOf(film.id)) return;
      const open = all.filter((t) => t && webPage(t) && ownerOf(t.id) === film.id).map((t) => t.id);
      for (const tabId of film.tabs) if (!open.includes(tabId)) { drop(film, tabId); detach(tabId); }
      for (const tabId of open) {
        if (film.lost || film.paused) {
          if (!film.told.has(tabId)) { film.told.add(tabId); gap(film, tabId, film.lost || film.pausedBy); }
          continue;
        }
        if (filmOf(tabId) || now - (film.refused.get(tabId) || 0) < REFUSED_MS) continue;
        film.tabs.add(tabId);
        inject({ tabId, allFrames: true });
        film.pipe.emit('event', { method: 'Target.targetCreated', params: { targetInfo: { type: 'page', targetId: String(tabId) } } });
        if (film.acted === tabId) { film.acted = null; film.live.acted(String(tabId)); }
        if (film.usedAt.has(tabId)) continue;
        if (film.begun) moved(tabId, openedAt.get(tabId) || 0);
        else film.usedAt.set(tabId, 0);
      }
      film.begun = true;
      await lookAway(film, all);
    } finally { film.syncing = false; }
  }

  // Aside on Windows draws nothing at all while its window is minimized. How long that was, for the person: from the gap that
  // says so until a picture comes or the window is back. since: it still is, saved once it lasts.
  async function lookAway(film, tabs) {
    if (film.darkAt === null || film.lost || film.paused) return backAgain(film);
    const windows = [...new Set(tabs.filter((t) => t && film.tabs.has(t.id)).map((t) => t.windowId))];
    const states = await Promise.all(windows.map((id) => chrome.windows.get(id).then((w) => w.state, () => '')));
    if (!states.length || states.some((s) => s !== 'minimized')) return backAgain(film);
    film.awayAt ??= Math.max(film.darkAt ?? Date.now(), film.backAt);
    if (film.awaySaid || Date.now() - film.awayAt < (deps.awayMs || AWAY_MS)) return;
    film.awaySaid = true;
    await deps.away(film.id, { since: film.awayAt, ms: film.awayMs });
  }
  async function backAgain(film, now = Date.now()) {
    const { awayAt, awaySaid } = film;
    Object.assign(film, { awayAt: null, awaySaid: false, backAt: now });
    if (awayAt === null || now - awayAt < (deps.awayMs || AWAY_MS)) return;
    film.awayMs += now - awayAt;
    await deps.away(film.id, { since: null, ms: film.awayMs });
  }

  function undrawn(film, is) {
    if (film.undrawn === is) return;
    if (is || film.undrawn) deps.tell(film.id, is ? 'hidden' : null).catch(() => {});
    film.undrawn = is;
  }

  async function open(film) {
    const running = () => films.get(film.id) === film && !film.cut;
    for (let opened = false, failed = 0; !opened;) {
      const page = await deps.openEncoder().catch(() => false);
      if (!running()) return;
      opened = page && await (film.encoder = call('open', [film.id]).catch(() => false));
      // Without the page (an export has the only one there may be) it waits its turn; a page that does not open its store counts.
      if (page && !opened && running() && ++failed >= OPEN_TRIES) return lose(film, 'encoder');
      if (!opened) await delay(1000);
      if (!running()) return;
    }
    if (!film.lost) begin(film);
    await sync(film);
    if (running()) film.timer = setInterval(() => { sync(film).catch(() => {}); }, SYNC_MS);
  }

  function begin(film) {
    film.pipe = debuggerPipe({ attach: (tabId) => attach(film, tabId), detach, sendCommand: (...args) => chrome.debugger.sendCommand(...args) });
    const pages = film.pages = tabFrames(film.pipe, { recording: film.id, guard: (tabId, documentId) => { inject({ tabId, documentIds: [documentId] }); }, blank: (ids) => { for (const id of ids) film.blank.add(id); } });
    const check = async (target, options) => {
      const tabId = Number(target);
      if (!covers(film, tabId)) return { reason: 'unconfirmed' };
      const state = await pages.check(target, options);
      return { tabId: deps.aliasOf(film.id, tabId), ...state };
    };
    const encoder = {
      call(method, ...values) {
        if (method === 'close') return call(method, [film.cut || values[0], film.id]);
        if (film.lost || film.paused || film.cut) return Promise.resolve({ dropped: true });
        // Chrome draws nothing in a window that was minimized from its start.
        if (method === 'picture') {
          film.darkAt = null;
          undrawn(film, false);
        } else if (method === 'gap' && values[0].reason === 'hidden') {
          film.darkAt ??= values[0].at;
          if (film.undrawn === undefined) undrawn(film, true);
        }
        return saved(film, method, [...values, film.id]);
      },
      detach() {},
    };
    // One live tab in the whole browser: the first recording that films has it.
    const limit = () => navigator.hardwareConcurrency > 1 && films.values().next().value === film ? 1 : 0;
    film.live = liveVideo({ pipe: film.pipe, pages: { ...pages, check }, encoder, taken: () => share, chatTab: async () => null, id: film.id, limit, emulate: true, log: deps.log, ...MODEST });
  }

  return {
    async start(id) {
      if (!stateOf(id)?.pictures || films.has(id)) return;
      // A no can come while a yes, or the start of a recording, is still on its way here.
      const before = refusals, yes = await deps.allowed().catch(() => false), state = stateOf(id);
      if (!state?.pictures || films.has(id)) return;
      if (!yes || refusals !== before) return void await deps.lost(id, 'off');
      const film = { id, tabs: new Set(), told: new Set(), refused: new Map(), encoder: null, live: null, pages: null, blank: new Set(), late: {}, paused: 0, pauses: 0, timer: null, syncing: false, cut: 0, acted: null, moved: null, begun: false, usedAt: new Map(), inputAt: 0, leadAt: 0, darkAt: null, awayAt: null, awayMs: 0, awaySaid: false, backAt: 0, undrawn: undefined, silent: false, pausedBy: null,
        lost: state.picturesLost || (chrome.debugger ? null : 'permission') };
      film.pipe = debuggerPipe({});
      films.set(id, film);
      open(film).catch((error) => { deps.log('tab-video.failed', { error: String(error.message).slice(0, 120) }); });
      if (film.lost && !state.picturesLost) await deps.lost(id, film.lost);
    },
    // The person turned filming off: for what records now, that is the end of it.
    off() {
      refusals++;
      for (const film of films.values()) lose(film, 'off');
    },
    // Each tab's last picture. No later one is kept, so that the video ends where the pages do.
    async last(id) {
      const film = films.get(id);
      if (!film || film.cut) return;
      if (film.live && !film.lost && !film.paused) await Promise.race([film.live.last(), delay(LAST_MS)]);
      await Promise.race([backAgain(film).catch(() => {}), delay(LAST_MS)]);
      film.cut = Date.now();
      clearInterval(film.timer);
    },
    // Every video is saved when this answers, or it goes on by itself: a stop never waits longer than STOP_MS.
    async stop(id) {
      const film = films.get(id);
      if (!film) return;
      film.cut ||= Date.now();
      clearInterval(film.timer);
      const closing = (async () => {
        await film.encoder;                            // may still be opening
        if (film.live && !film.lost) return film.live.finish({ now: true });
        return !film.encoder || call('close', [film.cut, id]);
      })();
      let saved = false;
      const closed = closing.then((answer) => { if (answer) saved = true; }, () => {});
      if (!film.silent) await Promise.race([closed, delay(STOP_MS, null, { ref: false })]);
      film.pages?.close();
      films.delete(id);
      for (const tabId of film.tabs) detach(tabId);
      if (!films.size) openedAt.clear();
      deps.log('tab-video.stop', { saved, errorFrames: film.blank.size });
      // Its rows say that they are still being written until somebody ends them, and the recording's file waits for that.
      Promise.race([closed, delay(film.silent ? ANSWER_MS : CLOSE_MS, null, { ref: false })]).then(async () => {
        if (!saved) await deps.endVideo(id, film.cut, film.lost || 'encoder');
        if (films.size) return;
        encode?.close();
        encode = null;
      }).catch(() => {});
    },
    of: (tabId) => filmOf(tabId)?.id,
    acted,
    moved,
  };
}
