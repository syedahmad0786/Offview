// Which tabs of a recording in the person's own browser have live video, and their pictures from Chrome's screencast to the
// encoder. It runs in the extension's worker (tab-pictures.js). A browser Offview opens has its own rule for this, with
// video of every tab: agent/tab-video.mjs.
import { delay } from './delay.js';

const HOLD_MS = 10000;
const TURN_MS = 3000;
const STILL_MS = 3000;
const LEVELS = [{ fps: 10 }, { fps: 5 }, { fps: 2 }, { still: true }, { off: true }];
const FRAME = { format: 'jpeg', quality: 80, maxWidth: 1280, maxHeight: 720 };
const IN_FLIGHT = 3;       // pictures Chrome sends before it waits for an answer
const QUIET_MS = 200;
const BUSY = 0.8;
const FINISH_MS = 3000;
const REFRESH_MS = [1000, 2000, 4000, 8000]; // while the pictures it asks for show nothing new
const AGAIN_MS = 300;
const UNDRAWN_MS = 2000;   // Chrome sends the first picture of a page at once, whether or not the page changes
// Reasons that pass by themselves within a moment: the page is only asked again.
const PASSING = new Set(['page-change', 'unconfirmed', 'busy']);
// In a person's own browser the video takes what is left: one tab, few and small pictures, and no gap or new start of
// the screencast for a moment that passes. Chrome makes the next picture only when it is due, and so misses what changed
// before that: a page that stays still is asked for a new one now and then. levels: as LEVELS. calm: how long such a moment may last.
export const MODEST = { levels: [{ fps: 5 }, { fps: 2 }, { still: true }, { off: true }], frame: { format: 'jpeg', quality: 70, maxWidth: 960, maxHeight: 960, maxFramesInFlight: 1 }, stillMs: 15000, calm: 2000 };

export const liveTabs = cpus => cpus >= 4 ? 2 : cpus >= 2 ? 1 : 0;

// Which tabs have live video now: the chat, then the tab an agent acted on last, which keeps its place for ten seconds.
// Every other tab gets one short turn, so that none stays without a live picture, those an agent acted on first. After
// that the places go to the tabs acted on last. Turns take one place at a time; when there is only one, the tab acted on
// last has it between two turns. held: tab -> { at: when it got its place, turn: whether as such a turn }.
export function pickLive(tabs, held, limit, now) {
  const live = tabs.filter(t => t.chat).slice(0, limit);
  const places = limit - live.length, rest = tabs.filter(t => !t.chat);
  const acted = rest.filter(t => t.actedAt).sort((a, b) => b.actedAt - a.actedAt);
  const inTurn = t => t !== acted[0] && !!held.get(t.id)?.turn;
  const waiting = rest.filter(t => t !== acted[0] && !t.turned && !held.has(t.id) && Number.isInteger(t.tabId))
    .sort((a, b) => (a.actedAt || Infinity) - (b.actedAt || Infinity) || 0);
  const add = t => { if (t && live.length < limit && !live.includes(t)) live.push(t); };
  rest.filter(t => held.has(t.id) && now - held.get(t.id).at < (inTurn(t) ? TURN_MS : HOLD_MS)).forEach(add);
  const latest = rest.filter(t => held.has(t.id)).sort((a, b) => held.get(b.id).at - held.get(a.id).at)[0];
  const turn = () => { if (!live.some(inTurn)) add(waiting[0]); };
  if (latest && !inTurn(latest) && !live.includes(acted[0])) turn();
  add(acted[0]);
  if (places > 1) turn();
  acted.forEach(add);
  waiting.forEach(add);
  rest.filter(t => t.rich && t.turned).sort((a, b) => held.has(b.id) - held.has(a.id)).forEach(add); // one that moves by itself first
  // a place nobody else wants stays with its tab, or goes to any other
  rest.filter(t => Number.isInteger(t.tabId)).sort((a, b) => held.has(b.id) - held.has(a.id)).forEach(add);
  return live.map(t => t.id);
}

// Video is the first thing to give way. What tells is how long a picture takes from the screen to here, on a machine
// whose processors are busy: 5 to 30 ms with room, 70 and more on a crowded one, well before clicks get slow. Late
// pictures on a machine at rest (a graphics card that hands them out slowly) say nothing about load. One late picture
// means nothing either; two seconds of them do. A step up needs eight calm seconds, and twice as many each time the last
// one did not hold, up to a minute.
export function loadLevel({ slowMs = 60, downMs = 2000, upMs = 8000, steps = LEVELS.length } = {}) {
  let level = 0, slow = 0, badSince = null, goodSince = null, wait = upMs, raisedAt = -Infinity;
  return {
    get level() { return level; },
    note(ms, now, busy = true) {
      slow += ((busy ? Math.min(ms, 2000) : 0) - slow) * 0.3;
      if (slow > slowMs) {
        goodSince = null;
        badSince ??= now;
        if (now - badSince < downMs || level === steps - 1) return;
        level++;
        if (now - raisedAt < 30000) wait = Math.min(wait * 2, 60000);
        raisedAt = -Infinity;
      } else {
        badSince = null;
        goodSince ??= now;
        if (now - goodSince < wait || !level) return;
        level--;
        raisedAt = now;
      }
      badSince = goodSince = null;
    },
  };
}

// Real pictures of background tabs. pages: the relay's page targets, which confirm every picture.
// encoder: { call(method, ...values), detach() } of tab-stream.js. taken(): how much of the machine is taken, from 0 to 1.
// chatTab(): the recording's chat tab, if it has one. emulate: a hidden or minimized tab draws only while Chrome is told
// that it has the focus.
export function liveVideo({ pipe, pages, encoder, taken, chatTab: findChat, id, mode = 'auto', cpus, limit = () => mode === 'all' ? Infinity : liveTabs(cpus), emulate = false, log = () => {},
  levels = LEVELS, frame = FRAME, stillMs = STILL_MS, calm = 0 }) {
  const load = loadLevel({ steps: levels.length });
  const tabs = new Map();
  const held = new Map();
  let settled = null, ended = false, chatTab = null, beat = Date.now(), measuredAt = 0, failures = 0, finishing = null, kept = null;
  const ending = new Set();

  function measure(ms, now) {
    const { level } = load;
    measuredAt = now;
    const busy = taken();
    load.note(ms, now, busy >= BUSY);
    if (load.level !== level) log('tab-video', { ...levels[load.level], was: levels[level], late: Math.round(ms), busy: +busy.toFixed(2) });
  }
  const send = (method, params, tab, timeout = 5000) => pipe.send(method, params, tab.session, { timeout });
  // calm: a page with very many frames takes long to answer, and is asked less often: a third of the time at most.
  const every = tab => Math.max(1000 / (levels[load.level].fps || 1), calm && (tab.askMs || 0) * 3);
  const reason = () => load.level ? 'load' : undefined;

  function tabOf(target) {
    if (!tabs.has(target)) tabs.set(target, { id: target, unanswered: [], stillAt: Date.now() });
    return tabs.get(target);
  }

  // resting: a frame of the page does not answer, so it can have no picture for now, and needs no live place.
  async function ask(tab, options) {
    const began = performance.now(), state = await pages.check(tab.id, options);
    tab.askMs = performance.now() - began;
    tab.resting = !!state.resting;
    return state;
  }

  // Which tab of the recording a page is. Asked as soon as the page can say: the chat's place depends on it.
  function name(tab) {
    return tab.naming ||= pages.check(tab.id).then(({ tabId }) => { if (Number.isInteger(tabId)) tab.tabId = tabId; }, () => {})
      .finally(() => { tab.naming = null; });
  }

  function acted(target) {
    if (!target || ended) return;
    Object.assign(tabOf(target), { actedAt: Date.now(), same: 0 });
    choose();
  }

  // ---------- pictures out of Chrome ----------
  // One at a time for each tab: a start that overlaps a stop would leave Chrome sending while nobody listens, and Chrome
  // then refuses every later start.
  const inOrder = (tab, fn) => (tab.casts = (tab.casts || Promise.resolve()).then(fn));
  async function begin(tab) {
    tab.session = pages.session(tab.id);
    if (!tab.session) return;
    Object.assign(tab, { casting: true, castAt: Date.now(), unanswered: [], next: null, missed: false, drawn: false });
    if (emulate && !tab.emulated) await send('Emulation.setFocusEmulationEnabled', { enabled: true }, tab).catch(() => {});
    tab.emulated = emulate;
    try { await send('Page.startScreencast', frame, tab); } catch {
      await send('Page.stopScreencast', {}, tab).catch(() => {});
      await send('Page.startScreencast', frame, tab).catch(() => { tab.casting = false; });
    }
  }
  // again: it starts anew at once, and the page goes on thinking that it is looked at.
  async function end(tab, again = false) {
    clearTimeout(tab.quiet);
    tab.next = null;
    if (!tab.casting) return;
    tab.casting = false;
    await send('Page.stopScreencast', {}, tab).catch(() => {});
    if (again || !tab.emulated) return;
    tab.emulated = false;
    await send('Emulation.setFocusEmulationEnabled', { enabled: false }, tab).catch(() => {});
  }
  const castOn = tab => inOrder(tab, () => tab.casting ? null : begin(tab));
  const castOff = tab => inOrder(tab, () => end(tab));
  const recast = tab => inOrder(tab, async () => {
    tab.recastAt = Date.now();
    await end(tab, !ended && tab.live);
    if (!ended && tab.live) await begin(tab);
  });
  function answer(tab, keep) {
    while (tab.unanswered.length > keep) send('Page.screencastFrameAck', { sessionId: tab.unanswered.shift() }, tab).catch(() => {});
  }

  function onEvent({ method, params, sessionId }) {
    if (method === 'Target.targetDestroyed') return void gone(params.targetId);
    if (!method.startsWith('Page.screencast')) return;
    const tab = [...tabs.values()].find(t => t.casting && t.session === sessionId);
    if (!tab) return;
    if (method === 'Page.screencastVisibilityChanged') {
      if (!params.visible && tab.live) refuse(tab, Date.now(), 'hidden');
      return;
    }
    const now = Date.now();
    tab.drawn = true;
    tab.unanswered.push(params.sessionId);
    if (tab.unanswered.length >= IN_FLIGHT) tab.missed = true;
    const ts = Math.floor(Math.min(params.metadata.timestamp * 1000, now));
    tab.next = { ts, late: now - ts, data: params.data };
    if (tab.wanted) return tab.wanted(tab.next);
    if (calm) return void pump(tab);
    // Chrome sends nothing while the page stays the same. What changed while it waited for an answer is asked for once
    // the page is quiet.
    clearTimeout(tab.quiet);
    tab.quiet = setTimeout(() => { if (tab.missed) recast(tab); else answer(tab, 0); }, Math.max(QUIET_MS, every(tab) * 1.5));
    pump(tab);
  }

  async function pump(tab) {
    if (tab.busy) return;
    tab.busy = true;
    try {
      while (tab.next && tab.live && !ended) {
        const wait = (tab.lastAt || 0) + every(tab) * 0.9 - Date.now();
        if (wait > 0) await delay(wait);
        const picture = tab.next;
        tab.next = null;
        if (!picture || !tab.live) break;
        tab.lastAt = Date.now();
        await keep(tab, picture, 'video');
        if (!calm) answer(tab, IN_FLIGHT - 1);
        else tab.quiet = setTimeout(() => answer(tab, 0), Math.max(0, tab.lastAt + every(tab) * 0.9 - Date.now()));
      }
    } finally { tab.busy = false; }
  }

  // ---------- pictures into the recording ----------
  // Asked after the picture was taken, the page must say that nothing in it was hidden then, that it had been drawn
  // since, and that it is the page of this recording's tab. Anything else is a gap.
  async function keep(tab, { ts, late, data }, kind) {
    let state = await ask(tab);
    if (!state.reason && state.sessionId !== id) state = { reason: 'unconfirmed' };
    if (!state.reason && (state.clearAt == null || state.clearAt > ts || state.readyAt > ts)) state = { ...state, reason: 'page-change' };
    if (Number.isInteger(state.tabId)) tab.tabId = state.tabId;
    if (state.reason) {
      measure(late, Date.now());
      return refuse(tab, Math.min(ts, state.since ?? ts), state.reason);
    }
    tab.gap = tab.failing = null;
    if (data === tab.lastData && kind === tab.lastKind) {
      tab.same = (tab.same || 0) + 1;
      measure(late, Date.now());
      return true;
    }
    const began = Date.now();
    try {
      const saved = await encoder.call('picture', { tabId: tab.tabId, ts, kind, ...(kind === 'video' && { fps: levels[load.level].fps }), reason: reason() }, data);
      measure(saved?.held ? late : Math.max(late, Date.now() - began), Date.now());
      if (saved?.gone) return finish();
      if (!saved?.ok) return false;
      failures = 0;
      Object.assign(tab, { lastData: data, lastKind: kind, shown: true, same: 0 });
      return true;
    } catch (error) {
      if (!failures++) log('tab-video', { failure: String(error.message).slice(0, 200) });
      return refuse(tab, ts, 'encoder');
    }
  }

  async function refuse(tab, at, why) {
    if (why === 'page-change' && tab.gap === 'hidden') why = 'hidden'; // a page that is never drawn cannot say that it was
    tab.lastData = null;
    tab.failing ||= at;
    const passes = calm && tab.live && !tab.gap && PASSING.has(why) && at - tab.failing < calm;
    if (tab.gap !== why && !passes) {
      tab.gap = why;
      if (Number.isInteger(tab.tabId)) await encoder.call('gap', { tabId: tab.tabId, at, reason: why }).catch(() => {});
    }
    if (tab.resting) choose();
    if (tab.live && !tab.again && !ended) {
      tab.again = setTimeout(async () => {
        tab.again = null;
        if (!tab.live || ended) return;
        if (calm && !tab.failing) return;               // it went on by itself
        if (calm && PASSING.has(why) && !tab.resting) return void recast(tab); // the next picture is asked like any other
        const { reason: still, clearAt } = await ask(tab);
        if (still || clearAt == null) await refuse(tab, Date.now(), still || 'page-change');
        else {
          await delay(Math.max(0, clearAt - Date.now()));
          if (!calm || tab.failing) await recast(tab);
        }
      }, !PASSING.has(why) || tab.resting ? 500 : calm ? Math.max(AGAIN_MS, every(tab)) : 100);
    }
    return false;
  }

  // One picture of a tab without live video.
  async function still(tab) {
    if (tab.busy) return;
    tab.busy = true;
    try {
      const until = Date.now() + 1500;
      for (;;) {
        const first = new Promise(resolve => { tab.wanted = resolve; });
        await castOn(tab);
        const picture = await Promise.race([first, delay(1500, null, { ref: false })]);
        tab.wanted = null;
        const saved = picture ? await keep(tab, picture, 'still') : await refuse(tab, Date.now(), 'hidden');
        // A tab that draws only while it is filmed cannot say that it was drawn before its first picture.
        const again = emulate && !saved && tab.gap === 'page-change' && Date.now() < until && !ended;
        if (again) await delay(150);
        await castOff(tab);
        if (!again) return;
      }
    } finally {
      tab.wanted = null;
      tab.busy = false;
    }
  }

  // ---------- which tabs ----------
  // After Stop is asked for, one tab may go on (a chat whose last reply is still coming). The others get their last
  // picture and end here.
  async function only(tabId) {
    const unnamed = [...tabs.values()].filter(t => !Number.isInteger(t.tabId));
    if (unnamed.length) await Promise.race([delay(1000, null, { ref: false }), Promise.all(unnamed.map(name))]);
    const rest = [...tabs.values()].filter(t => t.tabId !== tabId);
    for (const tab of rest) ending.add(tab.id);
    await settle(rest);
    await Promise.allSettled(rest.filter(t => Number.isInteger(t.tabId)).map(t => encoder.call('leave', { tabId: t.tabId, at: Date.now() })));
    kept = tabId;
    choose();
  }

  const isChat = tab => chatTab != null && tab.tabId === chatTab;
  function choose() {
    if (finishing || settled) return;
    const now = Date.now();
    const { fps } = levels[load.level];
    const known = [...tabs.values()].filter(t => !ending.has(t.id) && !t.resting && (kept == null || t.tabId === kept)).map(t => ({ ...t, chat: isChat(t), actedAt: mode === 'all' ? t.actedAt || 1 : t.actedAt }));
    const live = new Set(fps ? pickLive(known, held, limit(), now) : []);
    for (const tab of tabs.values()) {
      if (live.has(tab.id) === !!tab.live || ending.has(tab.id)) continue;
      tab.live = live.has(tab.id);
      if (tab.live) {
        const latest = Math.max(...known.filter(t => !t.chat).map(t => t.actedAt || 0));
        held.set(tab.id, { at: now, turn: !tab.turned && !isChat(tab) && !(tab.actedAt && tab.actedAt === latest) });
        tab.turned = true;
        tab.lastAt = 0;
        start(tab);
      } else {
        held.delete(tab.id);
        leave(tab, now);
      }
    }
  }
  async function start(tab) {
    while (tab.busy) await delay(20);
    if (tab.live) await castOn(tab);
  }
  async function leave(tab, at) {
    clearTimeout(tab.again);
    tab.again = tab.gap = tab.failing = null;
    tab.stillAt = 0;
    await castOff(tab);
    if (!levels[load.level].fps && Number.isInteger(tab.tabId)) {
      tab.crowded = true;
      await refuse(tab, at, 'load');
    } else if (Number.isInteger(tab.tabId)) await encoder.call('leave', { tabId: tab.tabId, at }).catch(() => {});
    tab.lastData = null;
  }
  function gone(target) {
    const tab = tabs.get(target);
    if (!tab) return;
    tabs.delete(target);
    held.delete(target);
    tab.live = tab.casting = false;
    clearTimeout(tab.quiet);
    clearTimeout(tab.again);
    if (Number.isInteger(tab.tabId) && !ended) encoder.call('leave', { tabId: tab.tabId, at: Date.now() }).catch(() => {});
    choose();
  }

  async function look(tab, last = false) {
    const state = await ask(tab, { content: true });
    if (state.resting) return void await refuse(tab, Date.now(), state.reason);
    if (Number.isInteger(state.tabId)) tab.tabId = state.tabId;
    if (!state.reason || state.rich) tab.rich = state.rich;
    if ((tab.live || ended) && !last) return;
    if (tab.rich || tab.crowded || isChat(tab) || last && !tab.turned) return levels[load.level].off ? refuse(tab, Date.now(), 'load') : still(tab);
    if (tab.shown) {
      tab.shown = false;
      if (Number.isInteger(tab.tabId)) await encoder.call('leave', { tabId: tab.tabId, at: Date.now() }).catch(() => {});
    }
  }

  // ---------- the clock ----------
  const rounds = setInterval(() => {
    const now = Date.now();
    if (now - measuredAt > 1000) measure(Math.max(0, now - beat - 250), now); // nothing changed on any page
    beat = now;
    if (levels[load.level].fps) for (const tab of tabs.values()) tab.crowded = false;
    for (const target of pages.ids()) {
      const tab = tabOf(target);
      if (!Number.isInteger(tab.tabId)) name(tab);
    }
    // Free while a page rests; it says when another page is there.
    for (const tab of tabs.values()) if (tab.resting && now - (tab.askedAt || 0) > 1000) { tab.askedAt = now; ask(tab).catch(() => {}); }
    choose();
    if (calm) for (const tab of tabs.values()) {
      const since = now - Math.max(tab.lastAt || 0, tab.castAt || 0);
      if (tab.live && tab.casting && tab.drawn && !tab.busy && !tab.gap && !tab.again && since > REFRESH_MS[Math.min(tab.same || 0, REFRESH_MS.length - 1)]) recast(tab);
    }
    for (const tab of tabs.values()) if (tab.live && tab.casting && !tab.drawn && !tab.gap && now - tab.castAt > UNDRAWN_MS) refuse(tab, tab.castAt, 'hidden');
    // A tab chosen before its session was there, or whose start Chrome refused.
    for (const tab of tabs.values()) if (tab.live && !tab.casting) tab.starting ||= inOrder(tab, () => tab.live && !tab.casting ? begin(tab) : null).finally(() => { tab.starting = null; });
    const due = [...tabs.values()].filter(t => !t.live && !t.looking && !ending.has(t.id) && (kept == null || t.tabId === kept) && now - t.stillAt >= stillMs).sort((a, b) => a.stillAt - b.stillAt)[0];
    if (due) {
      due.stillAt = now;
      due.looking = look(due).catch(() => {}).finally(() => { due.looking = null; });
    }
  }, 250);
  const chats = setInterval(() => { findChat().then(tabId => { chatTab = tabId; }, () => {}); }, 1000);
  pipe.on('event', onEvent);
  function halt() {
    clearInterval(rounds);
    clearInterval(chats);
    ended = true;
    pipe.off('event', onEvent);
    for (const tab of tabs.values()) { clearTimeout(tab.quiet); clearTimeout(tab.again); }
  }
  pipe.once('close', halt);

  // The last picture of each of these tabs, asked again whether it has anything a rebuilt page cannot show. Bounded:
  // Stop never waits longer for it.
  function settle(list) {
    const last = list.map(async tab => {
      const { live } = tab;
      tab.live = false;
      clearTimeout(tab.again);
      while (tab.busy) await delay(20);
      await castOff(tab);
      if (!live) return look(tab, true);
      tab.lastKind = null;
      await still(tab);
    });
    return Promise.race([delay(FINISH_MS, null, { ref: false }), Promise.allSettled(last)]);
  }

  // The last picture of every tab. Nothing new starts after it is asked for.
  function last() {
    clearInterval(rounds);
    clearInterval(chats);
    return settled ||= settle([...tabs.values()].filter(t => !ending.has(t.id)));
  }

  // now: what is saved by now is all.
  function finish({ now = false } = {}) {
    return finishing ||= (async () => {
      if (!now) await last();
      halt();
      const saved = await encoder.call('close', Date.now()).catch(() => null);
      await encoder.detach();
      return saved;
    })();
  }

  log('tab-video', { mode, live: mode === 'all' ? 'all' : limit(), cpus });
  return { acted, only, last, finish, level: () => load.level, live: () => [...tabs.values()].filter(t => t.live).map(t => t.tabId) };
}
