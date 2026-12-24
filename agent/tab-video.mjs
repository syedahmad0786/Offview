import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { extensionURL } from './browser.mjs';

const HOLD_MS = 10000;
const TURN_MS = 3000;
const STILL_MS = 3000;
const LEVELS = [{ fps: 10 }, { fps: 5 }, { fps: 2 }, { still: true }, { off: true }];
// The same where every tab has video: the part of the budget that is used. When the smallest part is still too much,
// live video goes to a few tabs only, as on a small computer, and comes back to all of them by the same calm seconds.
const SHARES = [{ fps: 10, share: 1 }, { fps: 5, share: 0.5 }, { fps: 2, share: 0.2 }, ...LEVELS.slice(1)];
const FRAME = { format: 'jpeg', quality: 80, maxWidth: 1280, maxHeight: 720 };
const IN_FLIGHT = 3;       // pictures Chrome sends before it waits for an answer
const QUIET_MS = 200;
const REST_MS = 1000;      // a page that stays the same is looked at this often
const PAUSE_MS = 60;       // so long without a command or an answer, the agent waits for nothing
const PATIENCE_MS = 1500;  // a picture does not wait longer than this for such a pause,
const APART_MS = 150;      // but those that do not wait come one by one with room between them
const SHOT_MS = 600;
const BUSY = 0.8;
const FINISH_MS = 3000;
// Reasons that pass by themselves within a moment: the page is only asked again.
const PASSING = new Set(['page-change', 'unconfirmed', 'busy']);

// Pictures a second for the whole browser: every tab has video. Without a graphics card less than four processors do not
// carry that beside the pages and the agent, and a few tabs have it by turns (pickLive).
export const pictureBudget = cpus => cpus >= 4 ? 30 : 0;
const MOVING_MS = 2500;    // a page whose last new picture is older than this costs nothing now
const ANIMATED_MS = 5000;  // moving for so long without an action, it only animates
const FEW = 3;             // with so few tabs two of them are filmed at the full rate, the chat and those acted on last
const STAYED_MS = 1000;    // acted on for so long without another tab in between, it is the tab an agent works in

// How many pictures a second each tab may have, all of them together within the budget: tab id -> rate. Every tab has at
// least its share, up to one a second. What is left goes to the tab an agent works in (10), then to the chat, to
// tabs acted on a moment ago and to pages that have just changed (5); a page that only animates keeps its one.
// tabs: { id, chat, actedAt, leadAt: since when no other tab was acted on, movedAt: its last new picture, movingSince: when it began to move without a pause }.
export function pictureRates(tabs, { budget, now }) {
  const moving = t => now - (t.movedAt ?? -Infinity) < MOVING_MS, recent = t => now - (t.actedAt ?? -Infinity) < HOLD_MS;
  const least = Math.min(1, budget / Math.max(1, tabs.filter(moving).length));
  const last = tabs.filter(t => t.actedAt).reduce((a, b) => (a && a.actedAt >= b.actedAt ? a : b), null);
  const animated = t => moving(t) && t !== last && !t.chat && !recent(t) && now - t.movingSince > ANIMATED_MS;
  const full = new Set(tabs.length <= FEW ? tabs.filter(t => t.chat || t.actedAt).sort((a, b) => !!b.chat - !!a.chat || b.actedAt - a.actedAt).slice(0, 2)
    : last && now - (last.leadAt || 0) >= STAYED_MS ? [last] : []);
  const order = t => full.has(t) || t === last ? 0 : t.chat ? 1 : recent(t) ? 2 : 3;
  let left = budget - least * tabs.filter(moving).length;
  const rates = new Map(tabs.map(t => [t.id, least]));
  for (const t of tabs.filter(t => !animated(t)).sort((a, b) => order(a) - order(b) || (b.actedAt || 0) - (a.actedAt || 0))) {
    const more = Math.max(0, Math.min((full.has(t) ? 10 : 5) - least, left));
    rates.set(t.id, least + more);
    if (moving(t)) left -= more;
  }
  return rates;
}

export const liveTabs = cpus => cpus >= 4 ? 2 : cpus >= 2 ? 1 : 0;

// What start and status say of it, for the agent to pass on.
export function videoNote(mode = 'auto', cpus = os.availableParallelism()) {
  if (mode === 'off') return 'No tab is filmed, as asked with --video off. Offview records the pages.';
  if (mode === 'all') return 'Real video of every tab, as asked with --video all.';
  if (pictureBudget(cpus)) return 'Real video of every tab: up to about 650 MB an hour with many busy tabs. --video off keeps the rebuilt pages only.';
  return `Offview can use only ${cpus} processor${cpus === 1 ? '' : 's'} on this computer, so it records the pages ${liveTabs(cpus) ? 'of every tab but films one tab at a time, a chat page first' : 'but films no tab'}. With 4 or more it films every tab.`;
}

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
  return live.map(t => t.id);
}

// Video is the first thing to give way. What tells is how long a picture takes from the screen to here, on a machine
// whose processors are busy: 5 to 30 ms with room, 70 and more on a crowded one, well before clicks get slow. Late
// pictures on a machine at rest (a graphics card that hands them out slowly) say nothing about load. One late picture
// means nothing either; two seconds of them do. A step up needs eight calm seconds, and twice as many each time the last
// one did not hold, up to a minute. patient: a step that is left for the next only after twenty seconds of them.
export function loadLevel({ slowMs = 60, downMs = 2000, upMs = 8000, steps = LEVELS.length, patient = -1 } = {}) {
  let level = 0, slow = 0, badSince = null, goodSince = null, wait = upMs, raisedAt = -Infinity;
  return {
    get level() { return level; },
    note(ms, now, busy = true) {
      slow += ((busy ? Math.min(ms, 2000) : 0) - slow) * 0.3;
      if (slow > slowMs) {
        goodSince = null;
        badSince ??= now;
        if (now - badSince < (level === patient ? 20000 : downMs) || level === steps - 1) return;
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

// The share of the processors this process may use that is taken, by anything on the machine, over the last second or so.
export function machineLoad(read = os.cpus, usable = os.availableParallelism()) {
  const sample = () => { const all = read(); return { at: Date.now(), count: all.length, idle: all.reduce((n, c) => n + c.times.idle, 0) }; };
  let last = sample(), share = 0;
  return () => {
    if (Date.now() - last.at < 1000) return share;
    const now = sample();
    share = Math.max(0, (now.count - (now.idle - last.idle) / (now.at - last.at)) / usable);
    last = now;
    return share;
  };
}

// The extension page that encodes and saves. It is asked again for a new page if Chrome ended it.
async function encoderPage(pipe, control, id) {
  let object = null, session = null, opening = null;
  const lost = message => {
    if (message.method === 'Target.detachedFromTarget' && message.params.sessionId === session) object = session = null;
  };
  pipe.on('event', lost);

  async function open() {
    for (let i = 0; i < 100; i++) {
      if (await control.evaluate(`ABX.tabVideo.open(${JSON.stringify(id)})`, { repeat: true })) {
        const { targetInfos } = await pipe.send('Target.getTargets', { filter: [{ type: 'background_page' }] });
        const page = targetInfos.find(t => t.url === extensionURL + 'screen/share.html');
        if (page) {
          session ||= (await pipe.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })).sessionId;
          const { result } = await pipe.send('Runtime.evaluate', { expression: 'globalThis.offviewTabStream' }, session);
          if (result.objectId) {
            object = result.objectId;
            await call('open', id);
            return;
          }
        }
      }
      await delay(100);
    }
    throw new Error('Offview could not open its encoder page.');
  }
  async function call(method, ...values) {
    if (!object && method !== 'open') await (opening ||= open().finally(() => { opening = null; }));
    const { result, exceptionDetails } = await pipe.send('Runtime.callFunctionOn', {
      objectId: object, functionDeclaration: `function (...values) { return this.${method}(...values); }`,
      arguments: values.map(value => ({ value })), awaitPromise: true, returnByValue: true,
    }, session, { timeout: 15000 });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split('\n')[0] || 'The encoder failed.');
    return result.value;
  }
  await (opening = open().finally(() => { opening = null; }));
  return { call, detach: () => { pipe.off('event', lost); if (session) return pipe.send('Target.detachFromTarget', { sessionId: session }).catch(() => {}); } };
}

// Real pictures of background tabs. pages: the relay's page targets, which confirm every picture.
export async function tabVideo({ pipe, control, pages, id, mode = 'auto', cpus = os.availableParallelism(), budget = pictureBudget(cpus), taken = machineLoad(), load, log = () => {} }) {
  if (mode === 'off') return null;
  const limit = mode === 'all' ? Infinity : liveTabs(cpus);
  const encoder = await encoderPage(pipe, control, id);
  const levels = mode === 'auto' && budget > 0 ? SHARES : LEVELS;
  // Pages that load take the whole machine for some seconds. Every tab keeps the smallest part of the budget meanwhile.
  load ||= loadLevel({ steps: levels.length, patient: levels.findLastIndex(l => l.share) });
  const tabs = new Map();
  const held = new Map();
  let ended = false, heardAt = 0, lead = null, chatTab = null, beat = Date.now(), measuredAt = 0, failures = 0, finishing = null, kept = null;
  const ending = new Set();

  function measure(ms, now) {
    const { level } = load;
    measuredAt = now;
    const busy = taken();
    load.note(ms, now, busy >= BUSY);
    if (load.level !== level) log('tab-video', { ...levels[load.level], was: levels[level], late: Math.round(ms), busy: +busy.toFixed(2) });
  }
  const send = (method, params, tab, timeout = 5000) => pipe.send(method, params, tab.session, { timeout });
  const every = tab => 1000 / (tab.fps || levels[load.level].fps || 1);
  const share = () => levels[load.level].share;
  const reason = () => load.level ? 'load' : undefined;

  function tabOf(target) {
    if (!tabs.has(target)) tabs.set(target, { id: target, unanswered: [], stillAt: Date.now(), rest: 0 });
    return tabs.get(target);
  }

  // Which tab of the recording a page is. Asked as soon as the page can say: the chat's place depends on it.
  function name(tab) {
    return tab.naming ||= pages.check(tab.id).then(({ tabId }) => { if (Number.isInteger(tabId)) tab.tabId = tabId; }, () => {})
      .finally(() => { tab.naming = null; });
  }

  function acted(target) {
    if (!target || ended) return;
    const tab = tabOf(target), now = Date.now();
    if (lead !== target) { lead = target; tab.leadAt = now; }
    tab.actedAt = now;
    // what this does to the page is seen in the next pause
    tab.rest = 0;
    if (tab.parked) tab.due = Math.min(tab.due, now + QUIET_MS);
    choose();
  }

  // ---------- pictures out of Chrome ----------
  // One at a time for each tab: a start that overlaps a stop would leave Chrome sending while nobody listens, and Chrome
  // then refuses every later start.
  const inOrder = (tab, fn) => (tab.casts = (tab.casts || Promise.resolve()).then(fn));
  async function begin(tab) {
    tab.session = pages.session(tab.id);
    if (!tab.session) return;
    Object.assign(tab, { parked: false, casting: true, unanswered: [], next: null, missed: false });
    try { await send('Page.startScreencast', FRAME, tab); } catch {
      await send('Page.stopScreencast', {}, tab).catch(() => {});
      await send('Page.startScreencast', FRAME, tab).catch(() => { tab.casting = false; });
    }
  }
  async function end(tab) {
    clearTimeout(tab.quiet);
    tab.parked = false;
    tab.next = null;
    if (!tab.casting) return;
    tab.casting = false;
    await send('Page.stopScreencast', {}, tab).catch(() => {});
  }
  const castOn = tab => inOrder(tab, () => tab.casting ? null : begin(tab));
  const castOff = tab => inOrder(tab, () => end(tab));
  const recast = tab => inOrder(tab, async () => { await end(tab); if (!ended && tab.live) await begin(tab); });
  // While Chrome films a page it draws it several times slower where there is no graphics card, and clicks in it wait for
  // that. So only the tab with the full rate is filmed all the time. Any other is filmed for one picture, which comes at
  // once and shows the page as it is, and is left alone until its next is due: later and later while nothing changes.
  const park = tab => inOrder(tab, async () => {
    await end(tab);
    if (!tab.live || ended) return;
    Object.assign(tab, { parked: true, due: tab.lastAt + Math.max(every(tab), tab.rest) });
    shoot();
  });
  // One tab after the other, and in the pauses of the agent: while it waits for an answer, the machine is its own.
  let shooting = false, shotAt = 0;
  async function shoot() {
    if (shooting) return;
    shooting = true;
    try {
      while (!ended) {
        const tab = [...tabs.values()].filter(t => t.parked).sort((a, b) => a.due - b.due)[0], now = Date.now();
        if (!tab) return;
        if (now < tab.due) await delay(Math.min(50, tab.due - now));
        else if (now - heardAt < PAUSE_MS && (now - tab.due < PATIENCE_MS || now - shotAt < APART_MS)) await delay(20);
        else {
          const taken = new Promise(resolve => { tab.taken = resolve; });
          await castOn(tab);
          await Promise.race([taken, delay(SHOT_MS)]);
          shotAt = Date.now();
        }
      }
    } finally { shooting = false; }
  }
  function answer(tab, keep) {
    while (tab.unanswered.length > keep) send('Page.screencastFrameAck', { sessionId: tab.unanswered.shift() }, tab).catch(() => {});
  }

  // Chrome does not draw a page it takes for hidden and gives out its last picture again and again: on a Mac that is the
  // chat page, which only Offview knows of, and every tab once the agent has left. Such a page is told that it has the
  // focus, as the tools of most agents tell their pages. Until it is drawn again it has no picture.
  function rouse(tab) {
    if (tab.roused === tab.session) return;
    tab.roused = tab.session;
    send('Emulation.setFocusEmulationEnabled', { enabled: true }, tab).catch(() => {});
  }

  function onEvent({ method, params, sessionId }) {
    if (method === 'Target.targetDestroyed') return void gone(params.targetId);
    if (!method.startsWith('Page.screencast')) return;
    const tab = [...tabs.values()].find(t => t.casting && t.session === sessionId);
    if (!tab) return;
    if (method === 'Page.screencastVisibilityChanged') {
      tab.unseen = !params.visible;
      if (params.visible) return;
      rouse(tab);
      if (tab.live) refuse(tab, Date.now(), 'hidden');
      return;
    }
    const now = Date.now();
    tab.unanswered.push(params.sessionId);
    if (tab.unseen) return answer(tab, 0);
    if (tab.unanswered.length >= IN_FLIGHT) tab.missed = true;
    const ts = Math.floor(Math.min(params.metadata.timestamp * 1000, now));
    tab.next = { ts, late: now - ts, data: params.data };
    if (tab.wanted) return tab.wanted(tab.next);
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
        for (let wait; tab.live && (wait = (tab.lastAt || 0) + every(tab) * 0.9 - Date.now()) > 0;) {
          await Promise.race([delay(wait), new Promise(resolve => { tab.sooner = resolve; })]);
        }
        const picture = tab.next;
        tab.next = null;
        if (!picture || !tab.live) break;
        tab.lastAt = Date.now();
        const { lastData } = tab;
        await keep(tab, picture, 'video');
        tab.taken?.();
        if (share() && every(tab) > 100 && tab.live && tab.lastData) {
          tab.rest = tab.lastData !== lastData ? 0 : Math.min(Math.max(REST_MS, tabs.size * 80), Math.max(every(tab), tab.rest * 2));
          await park(tab);
          break;
        }
        answer(tab, IN_FLIGHT - 1);
      }
    } finally { tab.busy = false; }
  }

  // ---------- pictures into the recording ----------
  // Asked after the picture was taken, the page must say that nothing in it was hidden then, that it had been drawn
  // since, and that it is the page of this recording's tab. Anything else is a gap.
  async function keep(tab, { ts, late, data }, kind) {
    let state = await pages.check(tab.id);
    if (!state.reason && state.sessionId !== id) state = { reason: 'unconfirmed' };
    if (!state.reason && (state.clearAt == null || state.clearAt > ts || state.readyAt > ts)) state = { ...state, reason: 'page-change' };
    if (Number.isInteger(state.tabId)) tab.tabId = state.tabId;
    if (state.reason) {
      measure(late, Date.now());
      return refuse(tab, Math.min(ts, state.since ?? ts), state.reason);
    }
    if (tab.gap) tab.gap = null;
    if (data === tab.lastData && kind === tab.lastKind) {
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
      const now = Date.now();
      if (!(now - tab.movedAt < MOVING_MS)) tab.movingSince = now;
      tab.movedAt = now;
      Object.assign(tab, { lastData: data, lastKind: kind, shown: true });
      return true;
    } catch (error) {
      if (!failures++) log('tab-video', { failure: String(error.message).slice(0, 200) });
      return refuse(tab, ts, 'encoder');
    }
  }

  async function refuse(tab, at, why) {
    tab.lastData = null;
    if (tab.gap !== why) {
      tab.gap = why;
      if (Number.isInteger(tab.tabId)) await encoder.call('gap', { tabId: tab.tabId, at, reason: why }).catch(() => {});
    }
    if (tab.live && !tab.again && !ended) {
      const single = share() && every(tab) > 100;
      if (single) castOff(tab);
      tab.again = setTimeout(async () => {
        tab.again = null;
        if (!tab.live || ended) return;
        const { reason: still, clearAt } = await pages.check(tab.id);
        if (still || clearAt == null) await refuse(tab, Date.now(), still || 'page-change');
        else {
          await delay(Math.max(0, clearAt - Date.now()));
          await recast(tab);
        }
      }, single ? REST_MS : PASSING.has(why) ? 100 : 500);
    }
    return false;
  }

  // One picture of a tab without live video.
  async function still(tab) {
    if (tab.busy) return;
    tab.busy = true;
    try {
      const first = new Promise(resolve => { tab.wanted = resolve; });
      await castOn(tab);
      const picture = await Promise.race([first, delay(1500, null, { ref: false })]);
      tab.wanted = null;
      await castOff(tab);
      if (picture) await keep(tab, picture, 'still');
      else await refuse(tab, Date.now(), 'hidden');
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
    if (finishing) return;
    const now = Date.now();
    const { fps } = levels[load.level];
    const known = [...tabs.values()].filter(t => !ending.has(t.id) && (kept == null || t.tabId === kept)).map(t => ({ ...t, chat: isChat(t), actedAt: mode === 'all' ? t.actedAt || 1 : t.actedAt }));
    const rates = share() ? pictureRates(known.filter(t => t.chat || t.actedAt || Number.isInteger(t.tabId)), { budget: budget * share(), now }) : null;
    const live = new Set(rates ? rates.keys() : fps ? pickLive(known, held, limit, now) : []);
    for (const tab of tabs.values()) {
      const was = tab.fps;
      tab.fps = rates ? Math.min(fps, rates.get(tab.id) ?? fps) : fps;
      if (!(tab.fps > was)) continue;
      tab.sooner?.();
      if (tab.parked && every(tab) <= 100) castOn(tab);
    }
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
    tab.again = tab.gap = null;
    tab.stillAt = 0;
    await castOff(tab);
    if (!levels[load.level].fps && Number.isInteger(tab.tabId)) {
      tab.crowded = true;
      await refuse(tab, at, 'load');
    } else if (levels === SHARES && !share() && Number.isInteger(tab.tabId)) {
      tab.shown = false; // it would have video now: what it lacks is named, until it has pictures again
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
    const state = await pages.check(tab.id, { content: true });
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
    choose();
    // A tab chosen before its session was there, or whose start Chrome refused.
    for (const tab of tabs.values()) if (tab.live && !tab.casting && !tab.parked && !tab.again) tab.starting ||= inOrder(tab, () => tab.live && !tab.casting ? begin(tab) : null).finally(() => { tab.starting = null; });
    const due = [...tabs.values()].filter(t => !t.live && !t.looking && !ending.has(t.id) && (kept == null || t.tabId === kept) && now - t.stillAt >= STILL_MS).sort((a, b) => a.stillAt - b.stillAt)[0];
    if (due) {
      due.stillAt = now;
      due.looking = look(due).catch(() => {}).finally(() => { due.looking = null; });
    }
  }, 250);
  const chats = setInterval(() => {
    control.evaluate(`chrome.storage.session.get('offviewChatTab').then(s => s.offviewChatTab?.sessionId === ${JSON.stringify(id)} ? s.offviewChatTab.tabId : null)`, { repeat: true })
      .then(tabId => { chatTab = tabId; }, () => {});
  }, 1000);
  pipe.on('event', onEvent);
  function halt() {
    clearInterval(rounds);
    clearInterval(chats);
    ended = true;
    pipe.off('event', onEvent);
    for (const tab of tabs.values()) for (const timer of [tab.quiet, tab.again]) clearTimeout(timer);
  }
  pipe.once('close', halt);

  // The last picture of each of these tabs, asked again whether it has anything a rebuilt page cannot show. Bounded:
  // Stop never waits longer for it.
  function settle(list) {
    const last = list.map(async tab => {
      const { live } = tab;
      tab.live = false;
      clearTimeout(tab.again);
      tab.sooner?.();
      while (tab.busy) await delay(20);
      await castOff(tab);
      if (!live) return look(tab, true);
      tab.lastKind = null;
      await still(tab);
    });
    return Promise.race([delay(FINISH_MS, null, { ref: false }), Promise.allSettled(last)]);
  }

  function finish() {
    return finishing ||= (async () => {
      clearInterval(rounds);
      clearInterval(chats);
      await settle([...tabs.values()].filter(t => !ending.has(t.id)));
      halt();
      const saved = await encoder.call('close', Date.now()).catch(() => null);
      await encoder.detach();
      await control.evaluate('ABX.tabVideo.close()', { repeat: true }).catch(() => {});
      return saved;
    })();
  }

  log('tab-video', { mode, live: mode === 'all' || share() ? 'all' : limit, cpus, ...(share() && { budget }) });
  return { every: !!share(), acted, heard: () => { heardAt = Date.now(); }, only, finish, level: () => load.level, live: () => [...tabs.values()].filter(t => t.live).map(t => t.tabId) };
}
