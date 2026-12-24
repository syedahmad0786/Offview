// The tabs of a running recording in the live view: the one at work large, all of them small under the agent that has them.
// Their pictures are the newest the recorder kept (screen/tab-stream.js). This page only asks for them: it films nothing,
// and the recording neither waits for it nor knows that it is open.
import { stepText } from './core/session.js';
import { gapReason } from './core/tab-video.js';
import { hostOf } from './core/format.js';
import { LIVE_CHANNEL } from './screen/tab-stream-channel.js';

const ASK_MS = 1000;
const STAY_MS = 3000;      // the large place changes at most this often
const FRESH_MS = 3500;     // a picture this new is live
const OLD_MS = 60000;      // one older than this is dimmed
const NONE_MS = 5000;      // without an answer for so long, nothing films this recording

const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };
const html = (node, words) => { if (node.words !== words) { node.words = words; node.innerHTML = words; } };
const make = (tag, cls, parent) => { const node = document.createElement(tag); if (cls) node.className = cls; parent?.append(node); return node; };
export const ago = (ms) => ms < FRESH_MS ? 'Live' : ms < 60000 ? Math.floor(ms / 1000) + ' s ago' : Math.floor(ms / 60000) + ' min ago';

// The tab with the newest step, which stays for a moment, or the one the person chose. was: { id, since }.
export function atWork(tabs, latest, was, picked, now) {
  const there = (id) => tabs.some((t) => t.tabId === id);
  if (there(picked)) return { id: picked, since: was?.id === picked ? was.since : now };
  if (was && there(was.id) && now - was.since < STAY_MS) return was;
  const at = (t) => latest.get(t.tabId)?.ts ?? t.start;
  const first = tabs.reduce((best, t) => !best || at(t) > at(best) ? t : best, null);
  return !first ? null : first.tabId === was?.id ? was : { id: first.tabId, since: now };
}

// id: the recording. root: where it stands. text(words): as the page may show them.
export function liveWork(root, { id, text }) {
  const channel = new BroadcastChannel(LIVE_CHANNEL), from = crypto.randomUUID();
  const pictures = new Map(), cells = new Map();   // tab -> { ts, blob } or { gap }; tab -> its small place
  const large = root.querySelector('#at-work'), shown = large.querySelector('canvas'), list = root.querySelector('#tabs');
  const part = Object.fromEntries(['mark', 'agent', 'title', 'host', 'does', 'tag', 'why'].map((k) => [k, large.querySelector('[data-' + k + ']')]));
  const follow = large.querySelector('.tv-follow');
  let tabs = [], latest = new Map(), agents = new Map(), covered = () => null, work = null, picked = null, order = '', heardAt = Date.now();

  // Why a tab has no picture. What the person set comes first: such a picture is not even asked for.
  const why = (tab) => covered(tab, Date.now()) || (pictures.get(tab.tabId)?.gap && 'No picture: ' + gapReason(pictures.get(tab.tabId).gap)) ||
    (Date.now() - heardAt > NONE_MS ? 'This recording takes no page pictures' : 'No picture of this tab yet');
  const pictureOf = (tab) => {
    const p = tab && pictures.get(tab.tabId);
    return p?.blob && !covered(tab, Date.now()) && !covered(tab, p.ts) ? p : null;
  };

  // canvas.of: the picture on it. A picture that may no longer be seen goes at once; a new one comes when it is decoded.
  async function draw(canvas, tab) {
    const p = pictureOf(tab);
    if (canvas.of === (p || null)) return;
    if (!p || canvas.tab !== tab.tabId) { canvas.width = canvas.height = 0; canvas.hidden = true; }
    canvas.of = p || null;
    canvas.tab = tab?.tabId;
    if (!p) return;
    const box = canvas.parentElement.getBoundingClientRect();
    const bitmap = await createImageBitmap(p.blob, { resizeWidth: Math.max(1, Math.round(box.width * devicePixelRatio)), resizeQuality: 'medium' }).catch(() => null);
    if (!bitmap) return;
    if (canvas.of === p && pictureOf(tabs.find((t) => t.tabId === canvas.tab)) === p) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('bitmaprenderer').transferFromImageBitmap(bitmap);
      canvas.hidden = false;
    } else bitmap.close();
  }

  function age(tab) {
    const p = pictureOf(tab);
    return p ? Date.now() - p.ts : null;
  }
  const doing = (tab) => { const last = latest.get(tab.tabId); return last ? text(stepText(last)) : 'Page recorded'; };

  function drawLarge() {
    const tab = tabs.find((t) => t.tabId === work?.id);
    large.hidden = !tab;
    if (!tab) return void draw(shown, null);
    const agent = agents.get(tab.agent), ms = age(tab);
    large.dataset.a = agent?.mark ?? '';
    part.mark.dataset.a = agent?.mark ?? '';
    part.mark.hidden = part.agent.hidden = !agent;
    html(part.agent, agent?.name || '');
    html(part.title, nameOf(tab));
    html(part.host, text(hostOf(tab.url) || ''));
    html(part.does, doing(tab));
    put(part.tag, ms === null ? 'No picture' : ago(ms));
    part.tag.classList.toggle('is-now', ms !== null && ms < FRESH_MS);
    large.classList.toggle('is-old', ms > OLD_MS);
    follow.hidden = picked === null;
    draw(shown, tab);
    part.why.hidden = ms !== null;
    put(part.why, why(tab) + '. Its steps are recorded.');
  }

  const nameOf = (tab) => text(tab.title || tab.name || 'Tab ' + (tab.idx + 1));
  function drawSmall(tab) {
    const cell = cells.get(tab.tabId), ms = age(tab), isLarge = tab.tabId === work?.id;
    cell.li.classList.toggle('is-large', isLarge);
    cell.li.classList.toggle('is-old', !isLarge && ms > OLD_MS);
    cell.button.setAttribute('aria-pressed', String(picked === tab.tabId));
    html(cell.name, nameOf(tab));
    html(cell.does, doing(tab));
    put(cell.age, ms === null ? '' : ago(ms));
    cell.age.classList.toggle('is-now', ms !== null && ms < FRESH_MS);
    cell.note.hidden = !isLarge && ms !== null;
    put(cell.note, isLarge ? 'Shown large' : why(tab));
    draw(cell.canvas, isLarge ? null : tab);
  }
  function show() {
    work = atWork(tabs, latest, work, picked, Date.now());
    drawLarge();
    tabs.forEach(drawSmall);
  }

  // Tabs keep their place: only what opens, closes or changes hands moves.
  function arrange() {
    const next = JSON.stringify(tabs.map((t) => [t.tabId, t.agent, agents.get(t.agent)?.name]));
    if (next === order) return;
    order = next;
    const open = new Set(tabs.map((t) => t.tabId));
    for (const tabId of cells.keys()) if (!open.has(tabId)) { cells.delete(tabId); pictures.delete(tabId); }
    for (const tab of tabs) {
      if (cells.has(tab.tabId)) continue;
      const li = make('li', 'tv-cell'), button = make('button', '', li), pic = make('span', 'tv-pic', button);
      button.type = 'button';
      button.dataset.tab = tab.tabId;
      const canvas = make('canvas', '', pic), note = make('small', '', pic), label = make('span', 'tv-lbl', button);
      canvas.hidden = true;
      cells.set(tab.tabId, { li, button, canvas, note, name: make('b', '', label), age: make('time', '', label), does: make('p', '', button) });
    }
    const groups = Map.groupBy(tabs, (t) => t.agent ?? null), known = [...groups.keys()].filter((a) => a !== null).sort((a, b) => a - b);
    const focused = document.activeElement;
    list.replaceChildren(...[...known, ...(groups.has(null) ? [null] : [])].map((a) => {
      const group = make('section', 'live-group'), agent = agents.get(a);
      group.dataset.a = agent?.mark ?? '';
      if (known.length) {
        const head = make('h3', '', group);
        if (agent) make('i', 'tv-mark', head).dataset.a = agent.mark;
        make('span', '', head).innerHTML = agent ? agent.name : 'Other tabs';
      }
      make('ul', '', group).append(...groups.get(a).map((t) => cells.get(t.tabId).li));
      return group;
    }));
    if (list.contains(focused)) focused.focus({ preventScroll: true });
  }

  list.onclick = (e) => {
    const tabId = Number(e.target.closest('[data-tab]')?.dataset.tab);
    if (!tabId) return;
    picked = picked === tabId ? null : tabId;
    show();
  };
  follow.onclick = () => { picked = null; work = null; show(); };

  channel.onmessage = ({ data: { to, tabs: got } }) => {
    if (to !== from) return;
    heardAt = Date.now();
    for (const tab of tabs) {
      const p = got[tab.tabId];
      if (!p) pictures.delete(tab.tabId);
      else if (p.gap) pictures.set(tab.tabId, { gap: p.gap });
      else if (p.data) pictures.set(tab.tabId, { ts: p.ts, blob: new Blob([Uint8Array.from(atob(p.data), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }) });
    }
    show();
  };
  function ask() {
    if (document.hidden || !tabs.length) return;
    const wanted = tabs.filter((t) => !covered(t, Date.now()));
    for (const t of tabs) if (!wanted.includes(t)) pictures.delete(t.tabId);
    channel.postMessage({ from, sessionId: id, known: Object.fromEntries(wanted.map((t) => [t.tabId, pictures.get(t.tabId)?.ts ?? 0])) });
    show();
  }
  const timer = setInterval(ask, ASK_MS);

  return {
    // users: tab -> the number of the agent that has it; names: the agents, in order: [{ id, name }] as the page may show
    // them. cover(tab, ts): why the person's settings let no picture of this moment be shown, or null.
    set(model, { users, names, cover }) {
      covered = cover;
      latest = new Map(model.steps.map((s) => [s.tabId, s]));
      agents = new Map(names.map((a, i) => [a.id, { name: a.name, mark: i && 1 + (i - 1) % 6 }]));
      tabs = model.tabs.filter((t) => !t.closedAt).map((t) => ({ ...t, agent: users.get(t.tabId) }));
      const closed = model.tabs.length - tabs.length;
      root.hidden = !model.tabs.length;
      put(root.querySelector('#pages-heading'), `Tabs ${tabs.length}${closed ? ` · ${closed} closed` : ''}`);
      arrange();
      ask();
      show();
    },
    // the recorder does not answer: what the person changed meanwhile is not known here, so no picture stays
    lost() { covered = () => 'Live updates are paused'; pictures.clear(); show(); },
    stop() { clearInterval(timer); channel.close(); pictures.clear(); },
  };
}
