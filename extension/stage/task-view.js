// The Task view: a whole task in one picture, on the recording's clock. The conversation stands at the left, one to three
// tabs being worked in beside it, large enough to read, and at the right the agents and every tab in a small form. The
// structure is the same from the first frame to the last, and nothing has to be scrolled. It is drawn from the recording
// and says so. Where things stand is in LAYOUT; colours, type and spacing are in task-view.css alone.
import { firstPage } from '../core/clean-export.js';
import { taskStop } from '../core/task-lanes.js';
import { agentAt, agentsOf, duration, tabsOf, tabUsers } from '../core/task-agents.js';
import { agentIn, slotsOverTime, ownerOf, withUsers } from '../core/task-slots.js';
import { hostOf, siteName } from '../core/format.js';
import { asideTranscript } from '../core/conversation.js';
import { upperBound, urlAt } from '../core/session.js';
import { partAt } from '../core/tab-video.js';
import { ChatPane } from './chat-pane.js';
import { faviconHtml, titleAt } from './stage.js';
import { pageGap } from './task-hold.js';

// In a picture of 1920 x 1080, scaled as one to any other size. The columns never change during a recording.
export const LAYOUT = {
  W: 1920, H: 1080, top: 80, height: 976,
  chat: { x: 24, w: 700, bar: 48 }, slots: { x: 744, w: 772, cap: 32 }, rail: { x: 1536, w: 360, head: 28 },
  picture: { 1: { h: 482, pitch: 0 }, 2: { h: 434, pitch: 486 }, 3: { h: 280, pitch: 332 } }, // by the number of slots
  // One agent alone needs no list of agents, and with few tabs no small pictures: what is worked in gets their room. By
  // the number of tabs in the whole recording, so that nothing moves when a tab opens.
  one: [
    { upTo: 2, slots: { x: 744, w: 1152 }, rail: null },
    { upTo: 6, slots: { x: 744, w: 948 }, rail: { x: 1712, w: 184 }, small: { across: 1, h: 125, pic: 104, gap: 12 } },
  ],
  onePicture: { 1: { h: 944, pitch: 0 }, 2: { h: 446, pitch: 498 } },
  row: { full: 58, short: 38, gap: 6, all: 4 },  // with more agents than `all`, those not at work take a short row
  small: [                                       // every tab in a small form, by how many were opened so far
    { upTo: 6, across: 2, h: 130, pic: 109, gap: 10 }, { upTo: 18, across: 3, h: 92, pic: 71, gap: 10 },
    { upTo: 48, across: 2, h: 24, pic: 0, gap: 0 }, { upTo: Infinity, across: 3, h: 20, pic: 0, gap: 0 },
  ],
};
const FADE_MS = 240;
// While playing, the small tabs catch up within this many milliseconds of work per frame, each within TURN_MS.
const SYNC_MS = 7, TURN_MS = 160, PART_MS = 50;
const LATER_MS = 2000 + FADE_MS;
const BLANK_MS = 1000; // a tab that shows no page for longer after it opened takes no large place until it has one
// In a video the small tabs move on together, this often: each picture that differs has to be drawn.
const VIDEO_MS = 1000, BIG_PAGE = 1500, BIG_MS = 3000; // a page of so many elements less often

const rect = (x, y, w, h) => ({ x, y, w, h });
// The boxes for a number of slots, tabs opened so far, and agents: a list of whether each is at work, the main one first.
// ratio: the height of the recording's pages by their width. A place is never higher than such a page fills.
function aloneLayout({ slots: place, rail: R, small }, { slots, tabs, ratio }) {
  const L = LAYOUT, fit = slots ? L.onePicture[slots] : null, h = fit && Math.min(fit.h, Math.round((place.w - 2) * ratio) + 1);
  const pic = small && Math.min(small.pic, Math.round(R.w * ratio)), step = small && small.h - small.pic + pic;
  return {
    chat: rect(L.chat.x, L.top, L.chat.w, L.height), agentsHead: null, agents: [],
    slots: Array.from({ length: slots }, (_, i) => rect(place.x, L.top + i * (fit.pitch - fit.h + h), place.w, L.slots.cap + h)),
    tabsHead: R && tabs ? rect(R.x, L.top, R.w, L.rail.head) : null, small: small ? { ...small, h: step, pic } : { across: 1, h: 0, pic: 0, gap: 0 },
    cells: R ? Array.from({ length: tabs }, (_, i) => rect(R.x, L.top + L.rail.head + i * (step + small.gap), R.w, step)) : [],
  };
}
// one: how many tabs the whole recording has when one agent works in it alone, else null.
export function taskLayout({ slots = 0, tabs = 0, agents = [true], ratio = 1, one = null }) {
  const own = one != null && slots <= 2 ? LAYOUT.one.find(o => one <= o.upTo) : null;
  if (own) return aloneLayout(own, { slots, tabs, ratio });
  const L = LAYOUT, bottom = L.top + L.height, S = L.slots, R = L.rail, fit = slots ? L.picture[slots] : null;
  const pic = fit && { h: Math.min(fit.h, Math.round((S.w - 2) * ratio) + 1), pitch: 0 };
  if (pic) pic.pitch = fit.pitch - fit.h + pic.h;
  let small = L.small.find(s => tabs <= s.upTo), rows = Math.ceil(tabs / small.across);
  const most = Math.floor((L.height - R.head * 2 - 200) / small.h), wide = (R.w - small.gap * (small.across - 1)) / small.across;
  if (small.pic) { const h = Math.min(small.pic, Math.round(wide * ratio)); small = { ...small, h: small.h - small.pic + h, pic: h }; }
  if (rows > most) { const across = Math.ceil(tabs / most); small = { ...small, across }; rows = Math.ceil(tabs / across); }
  const foot = rows ? rows * (small.h + small.gap) - small.gap : 0, cw = (R.w - 8 * (small.pic ? 0 : small.across - 1) - small.gap * (small.across - 1)) / small.across;
  const step = cw + (small.pic ? small.gap : 8), y0 = bottom - foot, room = (rows ? y0 - R.head - 16 : bottom) - L.top - R.head;
  const list = [];
  let y = L.top + R.head;
  for (const works of agents) {
    const h = agents.length > L.row.all && !works ? L.row.short : L.row.full;
    if (y + h > L.top + R.head + room) break;
    list.push({ ...rect(R.x, y, R.w, h), short: h === L.row.short });
    y += h + L.row.gap;
  }
  return {
    chat: rect(L.chat.x, L.top, L.chat.w, L.height), agentsHead: rect(R.x, L.top, R.w, R.head), agents: list,
    slots: Array.from({ length: slots }, (_, i) => rect(S.x, L.top + i * pic.pitch, S.w, S.cap + pic.h)),
    tabsHead: rows ? rect(R.x, y0 - R.head, R.w, R.head) : null, small,
    cells: Array.from({ length: tabs }, (_, i) => rect(R.x + (i % small.across) * step, y0 + Math.floor(i / small.across) * (small.h + small.gap), cw, small.h)),
  };
}

// The part of a page a slot shows when it is too low for all of it: [{ t, y }] in the page's own pixels, for a band of
// height h. A tab that comes forward shows its top, so a person knows the page, or the place of an action just made.
// The band stays while the action is inside, moves no further than it must, and is back at the top after a rest.
export const REST_MS = 4000;
export function bandOverTime(points, h, pageH, { starts = [], acts = [] } = {}) {
  const out = [{ t: -Infinity, y: 0 }], edge = Math.min(90, h / 4), low = Math.max(0, pageH - h);
  const go = (t, y) => { if (Math.abs(y - out.at(-1).y) > 1) out.push({ t, y }); };
  const hold = (y, p) => Math.max(0, Math.min(low, p.y < y + edge ? p.y - edge : p.y > y + h - edge ? p.y + edge - h : y));
  let last = null, active = -Infinity;
  const all = [...points.map(p => ({ t: p.ts, p })), ...acts.map(t => ({ t })), ...starts.map(t => ({ t, start: true }))].sort((a, b) => a.t - b.t);
  for (const { t, p, start } of [...all, { t: Infinity }]) {
    if (t - active > REST_MS) go(active + REST_MS, 0);
    if (t === Infinity) break;
    if (start) { go(t, last && t - last.ts <= REST_MS ? hold(0, last) : 0); continue; }
    active = t;
    if (p) { last = p; go(t, hold(out.at(-1).y, p)); }
  }
  return out;
}

const LOGO = '<svg class="tv-logo" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 2v3H6a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h3a2 2 0 0 0 2-2V9h3v1a5 5 0 0 1-5 5H6a5 5 0 0 1-5-5V7a5 5 0 0 1 5-5Z"/><path d="M8 1h2a5 5 0 0 1 5 5v2h-3V6a2 2 0 0 0-2-2H8Z"/></svg>';
const px = (el, b) => { el.hidden = !b; if (b) Object.assign(el.style, { left: b.x + 'px', top: b.y + 'px', width: b.w + 'px', height: b.h + 'px' }); };
const boxStyle = b => `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
const mark = a => `<i class="tv-mark" data-a="${a}"></i>`;
const DOING = { click: 'Clicking', type: 'Typing', key: 'Typing', select: 'Choosing', toggle: 'Clicking', scroll: 'Scrolling', nav: 'Loading', spa: 'Loading', open: 'Opening' };

export class TaskView {
  // part: null for the whole task, or { agent } for one agent alone: its conversation and its tabs.
  constructor(stage, part = null) {
    this.stage = stage;
    this.part = part;
    this.el = document.createElement('div');
    this.el.className = 'task-view';
    this.el.innerHTML = `<div class="tv-page"><header>${LOGO}<h1></h1><span class="tv-tag">Task view, drawn from the recording, not a film of the screen</span><span class="tv-count"></span><span class="tv-later" hidden></span><b class="tv-clock"></b></header>
      <div class="tv-line"><i></i></div><div class="tv-who"></div><h3 class="tv-ah"></h3><div class="tv-agents"></div><h3 class="tv-th"></h3><div class="tv-cards"></div><div class="tv-small"></div></div>`;
    const $ = q => this.el.querySelector(q);
    [this.page, this.title, this.count, this.later, this.clock, this.line, this.who, this.agentsHead, this.rows, this.tabsHead, this.cards, this.small] =
      ['.tv-page', 'h1', '.tv-count', '.tv-later', '.tv-clock', '.tv-line i', '.tv-who', '.tv-ah', '.tv-agents', '.tv-th', '.tv-cards', '.tv-small'].map($);
    this.pane = new ChatPane(stage.o);
    this.page.append(this.pane.el);
    this.pane.feed.addEventListener('wheel', () => { const f = this.pane.feed; this.pane.reading = f.scrollTop + f.clientHeight < f.scrollHeight - 40; }, { passive: true });
    this.rows.addEventListener('click', e => { const row = e.target.closest('[data-agent]'); if (row) this.show(Number(row.dataset.agent)); });
    this.small.addEventListener('click', e => { const cell = e.target.closest('[data-tab]'); if (cell) stage.o.onActivate?.(Number(cell.dataset.tab)); });
    this.cards.addEventListener('click', e => { if (e.target.closest('.tv-follow')) stage.o.onActivate?.(stage.pinned); });
    stage.layer.prepend(this.el);
  }

  remove() {
    this.el.remove();
    this.stage.layer.classList.remove('is-task-view');
    for (const t of this.stage.tiles.values()) { t.el.style.opacity = ''; t.slot = null; }
  }

  // One agent alone, or the whole task again.
  show(id) {
    this.part = id === this.main?.id || this.part?.agent === id ? null : { agent: id };
    this.model = this.shape = null;
    this.stage.layoutDirty = true;
  }

  // The whole recording. The stage holds only the loaded part of a long one, and what stands where must not follow from it.
  get whole() { return this.stage.o.whole?.() || this.stage.model; }

  // Where the chat's own page stands in the picture, its words still say who worked when.
  said(m) {
    if (this.heard?.of !== m) this.heard = { of: m, chat: asideTranscript((this.stage.o.layout === 'export' && m.said) || m.chat || NONE) };
    return this.heard.chat;
  }

  // Read once per model: the agents, who used which tab, and which tabs stand large when.
  read() {
    const { stage } = this, m = this.whole, exporting = stage.o.layout === 'export', chat = (!exporting && stage.task?.model.chat) || (stage.talk ? this.said(m) : NONE);
    if (this.loaded !== stage.model) {
      this.loaded = stage.model;
      this.bands = new Map(); // from the clicks of the loaded part
      const shapes = stage.workTabs().filter(t => t.kind !== 'screen').flatMap(t => (t.sizes || NONE).filter(s => s.w >= s.h && s.h > s.w / 3).map(s => s.h / s.w));
      if (shapes.length) this.ratio = Math.max(...shapes, this.ratio || 0);
    }
    if (this.model === m && this.chat === chat) return;
    this.model = m;
    this.chat = chat;
    const agents = agentsOf(m, chat);
    if (!agents.length) agents.push({ id: 1, parentId: null, title: m.session?.name || 'Task', model: '', start: m.start, end: null, state: 'active', rows: [] });
    this.main = agents.find(a => a.parentId == null) || agents[0];
    this.lead = agents.find(a => a.id === this.part?.agent) || this.main;
    const said = m.tabs.some(t => t.agents?.length), users = said ? null : tabUsers(m, chat);
    const seen = stage.workTabs(m).map(t => (users?.has(t.tabId) ? { ...t, agents: users.get(t.tabId) } : t));
    const pages = this.part ? seen : withUsers(seen.map(t => ({ ...t, start: Math.max(t.start, firstPage(t)) })), agents, this.main.id).map((t, i) => ({ ...t, start: seen[i].start })), own = this.part && tabsOf({ tabs: pages }, this.lead.id).tabs;
    this.tabs = (own ? pages.filter(t => own.includes(t)) : pages).slice().sort((a, b) => a.start - b.start || a.tabId - b.tabId);
    this.agents = [this.main, ...agents.filter(a => a !== this.main)];
    this.one = this.agents.length === 1 ? this.tabs.length : null;
    this.large = slotsOverTime({ tabs: this.tabs.map(t => (firstPage(t) - t.start > BLANK_MS ? { ...t, start: firstPage(t) } : t)), act: m.act, agents: this.part ? [this.lead] : this.agents, start: m.start, end: m.end, lead: this.lead.id, alone: !!this.part, quick: this.one != null && this.one <= 2 });
    this.answers = this.lead.rows.some(m => m.role === 'agent' && !['action', 'command', 'output'].includes(m.intent));
    // the main conversation says when a subagent starts and what it came back with
    const others = this.lead === this.main ? this.agents.slice(1) : NONE, line = (a, ts, done) => ({ ts, role: 'agent', intent: 'agent', who: a, done, text: done ? plain(a.rows.at(-1)?.text) : '' });
    this.pane.end = this.stop = exporting ? taskStop(m) : m.end; // in a video the reply that came after Stop too
    this.pane.setRows([...this.lead.rows, ...others.flatMap(a => [line(a, a.start), ...(a.end != null && a.end <= this.stop ? [line(a, a.end, true)] : [])])].sort((a, b) => a.ts - b.ts));
    this.pane.numberOf = a => this.numberOf(a);
    this.doing = new Map(this.tabs.map(t => [t.tabId, m.steps.filter(x => x.tabId === t.tabId && DOING[x.kind])]));
    this.byId = new Map(this.tabs.map(t => [t.tabId, t]));
    this.bands = new Map();
    this.forward = new Map(this.tabs.map(t => [t.tabId, [...new Set(this.large.flatMap(l => l.slots.filter(s => s.tabId === t.tabId).map(s => s.since)))]]));
    this.key = null;
  }

  // The slots at T. A tab picked in Studio takes the first one until the work is followed again.
  slotsAt(T) {
    this.read();
    const now = this.large[upperBound(this.large, T, 't') - 1]?.slots || NONE;
    const pick = this.stage.pinned;
    if (pick == null || !this.tabs.some(t => t.tabId === pick)) return now;
    const at = now.findIndex(s => s.tabId === pick), picked = { agent: null, tabId: pick, since: -Infinity, picked: true };
    return at >= 0 ? now.map((s, i) => (i === at ? { ...s, picked: true } : s)) : [picked, ...now.slice(1)];
  }
  mainTab(want, T) { return this.slotsAt(T)[0]?.tabId ?? this.tabs[0]?.tabId ?? null; }
  // The tabs that stand in the picture. One agent alone has a tab only while it is that agent's: not before, and not
  // once another agent works in it.
  opened(T) { return this.tabs.filter(t => t.start <= T && (!this.part || ownerOf(t, T) === this.lead.id)); }
  // A video of one agent alone names no other: their last words stand beside their names.
  started(T) { return (this.part && this.stage.o.layout === 'export' ? [this.lead] : this.agents).filter((a, i) => !i || a.start <= T).map(a => ({ a, ...(agentAt(a, T) || { state: 'active', workedMs: 0 }) })); }
  shapeAt(T) {
    return [this.slotsAt(T).map(s => s.agent + ':' + s.tabId + !!s.earlier + !!s.picked), this.tabs.filter(t => t.closedAt && t.closedAt <= T).length,
      this.started(T).map(x => x.a.id + x.state), this.opened(T).map(t => { const at = this.namedAt(t, T); return [t.tabId, titleAt(t, at), urlAt(t, at)]; }), this.ratio].join('|');
  }
  // In a video a tab keeps its last picture until its next page is there (task-hold.js), and its name with it.
  namedAt(tab, T) {
    const { stage } = this, tile = stage.o.layout === 'export' && stage.tiles.get(tab.tabId);
    if (!tile || stage.filmed(tile.tab, T)) return T;
    return pageGap(stage.model, tile, T)?.from ?? T;
  }
  // Whose a tab is when nothing says so: with other agents at work nobody's, and it has no name and no mark.
  get nobody() { return this.part || this.agents.length < 2 ? this.lead.id : null; }
  // The main agent is 0; the subagents are 1 to 6 in the order they started, and then again.
  numberOf(a) { return a === null || a === undefined ? '' : a === this.main ? 0 : 1 + (this.agents.indexOf(a) - 1) % 6; }

  layout(W, H) {
    const { stage } = this, T = stage.T, slots = this.slotsAt(T), tabs = this.opened(T), opened = tabs.length, text = stage.o.textHtml, named = stage.o.modelHtml || text;
    this.shape = this.shapeAt(T);
    const list = this.list = this.started(T);
    const k = this.k = Math.min(W / LAYOUT.W, H / LAYOUT.H), x0 = (W - LAYOUT.W * k) / 2, y0 = (H - LAYOUT.H * k) / 2;
    const at = this.at = taskLayout({ slots: slots.length, tabs: opened, agents: list.map(x => x.state === 'active'), ratio: this.ratio, one: this.one });
    stage.layer.classList.add('is-task-view');
    stage.placeStripBar(null);
    stage.head.style.display = 'none';
    Object.assign(this.page.style, { left: x0 + 'px', top: y0 + 'px', transform: k === 1 ? '' : `scale(${k})` });
    stage.layer.style.setProperty('--tv-k', k);
    // the words are drawn large enough to read; the chat's own page stands in only where no answer was saved
    const chatPage = !this.part && !this.answers && stage.talk?.picture === 'page' ? stage.tiles.get(stage.talk.tabId) : null, { bar } = LAYOUT.chat;
    px(this.who, { ...at.chat, h: bar });
    px(this.pane.el, chatPage ? null : at.chat);
    px(this.agentsHead, at.agentsHead);
    px(this.tabsHead, at.tabsHead);
    for (const t of stage.tiles.values()) { t.slot = null; t.fade = 1; t.el.style.opacity = ''; t.el.classList.remove('is-slot'); }
    const place = (tile, b) => stage.place(tile, x0 + b.x * k, y0 + b.y * k, b.w * k, b.h * k, 'grid');
    if (chatPage) { place(chatPage, { ...at.chat, y: at.chat.y + bar, h: at.chat.h - bar }); chatPage.hot = true; }
    const siteOf = ({ tab: loaded }) => { const tab = this.byId.get(loaded.tabId) || loaded; if (tab.kind === 'screen') return tab; const url = urlAt(tab, this.namedAt(tab, T)), host = hostOf(url); return { name: siteName(url), host, favicon: host === hostOf(tab.url) ? tab.favicon : '' }; };
    const nameOf = tile => { const tab = this.byId.get(tile.tab.tabId) || tile.tab; return text(titleAt(tab, this.namedAt(tab, T)) || siteOf(tile).name || ''); };
    this.cards.innerHTML = slots.map((s, i) => {
      const tile = stage.tiles.get(s.tabId), b = at.slots[i], a = this.agents.find(x => x.id === (s.agent ?? agentIn(this.byId.get(s.tabId), T, this.nobody))), { cap } = LAYOUT.slots;
      const pic = { x: b.x + 1, y: b.y + cap, w: b.w - 2, h: b.h - cap - 1 };
      place(tile, pic);
      tile.hot = true;
      tile.slot = s;
      tile.el.classList.add('is-slot');
      return `<section class="tv-card" data-a="${this.numberOf(a)}" style="${boxStyle(b)}"><div class="tv-cap">${a ? `${mark(this.numberOf(a))}<b class="tv-name">${text(a === this.main ? 'Main agent' : a.title)}</b>` : ''}${
        faviconHtml(siteOf(tile))}<b>${nameOf(tile)}</b><span>${text(siteOf(tile).host || '')}</span><em data-slot="${i}"></em>${
        s.picked && stage.o.layout === 'editor' ? '<button type="button" class="tv-follow">Follow the work</button>' : ''}<small class="tv-tag"></small></div></section>`;
    }).join('');
    const { pic } = at.small;
    this.small.innerHTML = tabs.map((tab, i) => {
      const b = at.cells[i], tile = stage.tiles.get(tab.tabId);
      if (!b) return '';
      const { slot } = tile, a = this.agents.find(x => x.id === (slot?.agent ?? agentIn(tab, T, this.nobody)));
      if (pic && !slot) place(tile, { ...b, h: pic });
      const works = !!slot || list.some(x => x.a === a && x.a !== this.lead && x.state === 'active' && this.current(x.a, T) === tab.tabId);
      const cls = ['tv-cell', !pic && 'is-line', slot && 'is-large', works && !slot?.earlier && 'is-working', tab.closedAt && tab.closedAt <= T && 'is-closed'].filter(Boolean).join(' ');
      return `<button type="button" class="${cls}" data-tab="${tab.tabId}" data-a="${this.numberOf(a)}" style="${boxStyle(b)}"><span class="tv-pic" style="height:${pic}px">${slot ? (a ? mark(this.numberOf(a)) : '') + '<small>Shown large</small>' : ''}</span><span class="tv-lbl">${
        faviconHtml(siteOf(tile))}<b>${nameOf(tile)}</b></span></button>`;
    }).join('');
    stage.chatPlaced = false;
    this.title.innerHTML = text(this.whole.session?.name || 'Task');
    this.who.innerHTML = `${mark(this.numberOf(this.lead))}<b>${text(this.lead === this.main ? 'Main agent' : this.lead.title)}</b>${this.lead.model ? `<small class="tv-model">${named(this.lead.model)}</small>` : ''}<em>${this.lead === this.main ? 'Conversation' : 'Subagent of Main agent'}</em>`;
    const large = slots.map(s => s.tabId);
    stage.priority = [...(chatPage ? [stage.talk.tabId] : []), ...large, ...tabs.map(t => t.tabId).filter(id => pic && !large.includes(id))];
    this.key = null;
  }
  // The tab an agent used last.
  current(a, T) {
    const { act } = this.whole;
    for (let i = upperBound(act, T) - 1; i >= 0; i--) { const tab = this.tabs.find(t => t.tabId === act[i].tabId); if (tab && agentIn(tab, act[i].ts, this.nobody) === a.id) return tab.tabId; }
    return null;
  }

  // What happens in a slot at T, in a word or two.
  action(slot, T) {
    if (this.stage.o.layout === 'editor' && this.stage.tiles.get(slot.tabId)?.el.classList.contains('is-card')) return 'Drawing the page…';
    if (slot.earlier) return 'Earlier';
    const steps = this.doing.get(slot.tabId) || NONE, last = steps[upperBound(steps, T) - 1];
    if (!last) return 'Open';
    const ago = T - last.ts;
    return ago < 2500 ? DOING[last.kind] : ago < 15000 ? 'Reading' : 'Idle ' + time(ago);
  }

  render(T) {
    const { stage } = this, m = this.whole, gen = stage.o.textGen || 0, text = stage.o.textHtml, L = LAYOUT, { list } = this;
    // a video without its waits says how much later it goes on
    const cut = stage.later && T >= stage.later.at && T - stage.later.at < LATER_MS ? stage.later : null;
    if (this.later.hidden === !!cut) this.later.hidden = !cut;
    if (cut) {
      put(this.later, time(cut.ms) + ' later');
      const o = String(Math.round(100 * Math.min(1, (LATER_MS - T + cut.at) / FADE_MS)) / 100);
      if (this.later.style.opacity !== o) this.later.style.opacity = o;
    }
    T += stage.late || 0; // a video goes on for a reply that came after Stop
    put(this.clock, time(T - m.start) + ' / ' + time(this.stop - m.start));
    this.line.style.width = Math.round((time.floor(T - m.start) / Math.max(1, time.floor(this.stop - m.start))) * 1872) + 'px';
    const tabs = this.opened(T), open = tabs.length, closed = tabs.filter(t => t.closedAt && t.closedAt <= T).length;
    put(this.count, [stage.o.layout === 'editor' && stage.o.blurOn?.() && 'Blur on', open + (open === 1 ? ' tab' : ' tabs'), list.length + (list.length === 1 ? ' agent' : ' agents')].filter(Boolean).join('   ·   '));
    put(this.agentsHead, 'Agents ' + list.length);
    put(this.tabsHead, 'Tabs ' + open + (closed ? ' · ' + closed + ' closed' : ''));
    if (!this.pane.el.hidden) this.pane.render(T, gen);
    for (const tile of stage.tiles.values()) if (tile.slot) {
      const { since } = tile.slot;
      // no fade when the tab leaves its page in the middle of it: its last picture would stay half faded
      if (tile.fadeFor !== since) { tile.fadeFor = since; tile.fades = stage.o.layout !== 'export' || !(pageGap(stage.model, tile, since + FADE_MS)?.to > since + FADE_MS) || !!pageGap(stage.model, tile, since); }
      const o = tile.fades ? Math.min(1, Math.max(.02, (T - since) / FADE_MS)) : 1;
      if (tile.fade !== o) { tile.fade = o; tile.el.style.opacity = o < 1 ? String(o) : ''; }
    }
    for (const el of this.cards.querySelectorAll('[data-slot]')) { const s = this.slotsAt(T)[Number(el.dataset.slot)]; if (!s) continue;
      const does = this.action(s, T), card = el.closest('.tv-card'), part = partAt(stage.tiles.get(s.tabId)?.tab.video, T);
      const real = part && stage.filmed(stage.tiles.get(s.tabId).tab, T);
      put(card.querySelector('.tv-tag'), real ? part.kind === 'still' ? 'Still picture' : 'Tab video' : 'Rebuilt page');
      const works = !s.earlier && !does.startsWith('Idle') && list.some(x => x.a.id === s.agent && x.state === 'active');
      put(el, does);
      if (card.classList.contains('is-working') !== works) card.classList.toggle('is-working', works);
    }
    const said = a => a.rows[upperBound(a.rows, T, 'ts') - 1], rows = list.slice(0, this.at.agents.length);
    const key = [gen, ...rows.map(x => x.a.id + x.state + (said(x.a)?.ts ?? ''))].join('|');
    if (key !== this.key) {
      this.key = key;
      this.rows.innerHTML = rows.map(({ a, state }, i) => {
        const b = this.at.agents[i], words = plain(said(a)?.text);
        return `<button type="button" class="tv-agent is-${state}${b.short ? ' is-short' : ''}" data-agent="${a.id}" data-a="${this.numberOf(a)}"${this.part && a === this.lead ? ' aria-current="true"' : ''} style="${boxStyle(b)}">${mark(this.numberOf(a))}<span class="id"><b>${
          text(a === this.main ? 'Main agent' : a.title)}</b>${a.model ? `<small class="tv-model">${(stage.o.modelHtml || text)(a.model)}</small>` : ''}</span><em></em>${b.short ? '' : `<p>${text(words)}</p>`}</button>`;
      }).join('');
    }
    rows.forEach((x, i) => {
      const t = duration(agentAt(x.a, T)?.workedMs || 0);
      put(this.rows.children[i].querySelector('em'), x.state === 'active' ? 'Working ' + t : x.state === 'failed' ? 'Failed' : x.state === 'stopped' ? 'Stopped' : '✓ ' + t);
    });
  }

  // A page stands at the top of its place, as wide as it is. Where a slot is lower than the page, the part with the
  // action shows. A page higher than it is wide is shown whole.
  transform(tile, W, H, size, T) {
    const s = W / size.w, h = H / s;
    if (size.h <= h + 1) return { s, tx: 0, ty: 0 };
    if (!tile.slot || size.h > size.w) return null;
    const id = tile.tab.tabId + ':' + Math.round(h) + ':' + size.h;
    let band = this.bands.get(id);
    if (!band) this.bands.set(id, band = bandOverTime(tile.tab.clicks.filter(c => c.x != null && !c.frames), h, size.h, { starts: this.forward.get(tile.tab.tabId), acts: (this.doing.get(tile.tab.tabId) || NONE).filter(x => x.kind !== 'open').map(x => x.ts) }));
    const i = upperBound(band, T, 't') - 1, to = band[i], from = band[i - 1] || to;
    const u = Math.min(1, (T - to.t) / FADE_MS), e = 1 - (1 - u) ** 3;
    return { s, tx: 0, ty: -(from.y + (to.y - from.y) * e) * s };
  }

  // A jump far into a busy page has thousands of changes to catch up with. They are made a part per frame, out of sight,
  // so the rest of the picture plays on. True while more is left.
  catchUpPart(tile, T) {
    const c = tile.catchUp, { events, start, end } = tile.tab, target = Math.min(T, end) - start;
    const next = events[upperBound(events, start + c.at, 'timestamp') + (c.part ||= 200)];
    if (!next || next.timestamp - start >= target) return false;
    tile.el.classList.remove('is-card');
    tile.el.classList.add('is-late');
    const t0 = performance.now();
    c.at = next.timestamp - start;
    c.to = Math.max(c.to, c.at);
    tile.r.pause(c.at);
    const ms = performance.now() - t0;
    c.part = Math.max(50, Math.min(5000, Math.round(c.part * Math.min(2, PART_MS / Math.max(1, ms)))));
    return true;
  }

  // Keeps every picture in step. The first slot plays; each other tab is moved forward only when it changed, the slots
  // first and then the longest waiting, and only as much per frame as leaves the playback smooth.
  sync(T, now) {
    const { stage } = this, from = performance.now(), beat = (tile, t) => Math.floor((t - this.whole.start) / (tile.r.iframe?.contentDocument?.getElementsByTagName('*').length > BIG_PAGE ? BIG_MS : VIDEO_MS));
    const due = [];
    // A heavy page costs more than its own work: the browser lays it out and paints it after this. The frame that
    // followed the last small tab shows how much, and the next one waits twice as long, so the large tabs stay smooth.
    if (this.moved) { this.moved = false; this.restUntil = now + Math.min(2000, 2 * Math.max(0, now - this.lastNow - 20)); }
    this.lastNow = now;
    const resting = !stage.o.step && stage.playing && now < (this.restUntil || 0);
    for (const id of stage.priority || []) {
      const tile = stage.tiles.get(id);
      if (!tile?.r || !tile.visible || tile.catchUp) continue;
      const first = tile.state === 'stale' || tile.state === 'new', moved = T < tile.refreshedAt || changed(tile.tab, tile.refreshedAt, T);
      if (tile.tier === 'live') {
        const waits = stage.o.step && !tile.hot && T >= tile.refreshedAt && beat(tile, T) === beat(tile, tile.refreshedAt);
        if (first || !stage.o.step || tile.r.isScreen || (moved && !waits)) stage.syncTile(tile, T, first);
        continue;
      }
      if (first || tile.state === 'playing' || (moved && (tile.hot || now - (tile.lastRefresh || 0) >= TURN_MS))) due.push(tile);
    }
    due.sort((a, b) => !!b.hot - !!a.hot || (a.lastRefresh || 0) - (b.lastRefresh || 0));
    for (const tile of due) {
      if (!tile.hot && resting) break;
      tile.lastRefresh = now;
      stage.syncTile(tile, T, true);
      if (!tile.hot) this.moved = true;
      if (performance.now() - from > SYNC_MS) break;
    }
  }
}

const NONE = [];
function put(el, text) { if (el.textContent !== text) el.textContent = text; }
function changed(tab, a, b) {
  const i = upperBound(tab.events, a, 'timestamp');
  return i < tab.events.length && tab.events[i].timestamp <= b;
}
// The first line of a message without its marks.
const plain = text => String(text || '').replace(/[*#`|]/g, '').split('\n').find(l => l.trim()) || '';
time.floor = ms => Math.max(0, Math.floor(ms / 1000));
function time(ms) {
  const s = time.floor(ms);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
