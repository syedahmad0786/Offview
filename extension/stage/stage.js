// Replay stage shared by the viewer and the export: tiles on one absolutely positioned layer
// (iframes are never re-parented, which would reload them), a replayer pool with three tiers
// (live / poster / card), Director and Grid layouts, the camera and the screen-space overlay.
import { EV, SRC, upperBound, veilAt, urlAt, sizeAt, typingSpans, stepText, isMinorStep, roiFor, grownRoiAfter } from '../core/session.js';
import { createDirector, decideTab, stripOrder, cameraPlan, evalCamera, viewTransform } from '../core/director.js';
import { buildTrack, sampleTrack, Spring, rippleAt, bubbleAt } from '../core/cursor.js';

const TRAIL_POINTS = 7, TRAIL_STEP_MS = 22;
import { esc, hostOf, siteName, shortUrl, monoColor, monoInitials } from '../core/format.js';
import { pageWindows } from '../handoff/pages.js';
import { screenSourceType } from '../core/screen-lane.js';
import { excludeVideoLanes, screenDirector } from '../core/export-scenes.js';
import { automaticScreen, frozenAt, hasScreenFrame } from '../core/screen-model.js';
import { gapLabel } from '../core/lane-health.js';
import { COVERED_LABEL } from '../core/window-coverage.js';
import { FRAME_FORMATS, exportFrameLayout, fitFrame } from '../core/export-frame.js';
import { icon } from '../ui/icons.js';
import { Overlay } from './overlay.js';
import { applyReplayPolicy, isReplayOffline, offlineEvents, OFFLINE_IMAGE_RULE } from './replay-policy.js';
import { pointerReplayEvents } from './replay-pointer.js';
import { holdScheme } from './replay-scheme.js';
import { showRecordedCanvases } from './replay-canvas.js';
import { holdScroll } from './replay-scroll.js';
import { lightState, steadyPause } from './replay-state.js';
import { nameUnbuilt, UNBUILT_RULES } from './replay-unbuilt.js';
import { keepBodyFont, OWN_FONT_RULE } from './replay-font.js';
import { BACK_RULES, showBacks } from './replay-backs.js';
import { dropTabPicture, renderTabPicture } from './tab-picture.js';
import { partAt, withoutPages } from '../core/tab-video.js';
import { holdMedia } from './replay-media.js';
import { measurePortrait, portraitBounds, portraitTransform } from './portrait.js';
import { ChatRail, AsidePage } from './chat-rail.js';
import { asideTranscript, asideTurns, hasTaskChat, taskActions } from '../core/conversation.js';
import { CHAT_TAB, chatLane, drawnChat } from '../core/chat-lane.js';
import { TerminalTiles } from './terminal-tiles.js';
import { hidePaths } from '../core/aside-display.js';
import { screenFocusAt } from '../core/screen-steps.js';
import { TaskView } from './task-view.js';

// live: replayers that play; poster: paused replayers shown as still pictures; past both caps a tile is a light card
// (favicon, title, last step and its time), so a 5 MB page never sits in the DOM just to be a thumbnail.
// keep: replayers kept in total, least recently needed dropped first; a card's replayer stays hidden (no layout or
// paint) until cardAfterMs or until keep is reached, because building a page again costs a long frame and leaves the
// old one as garbage (measured: churn, not live replayers, drove the process memory up). An export passes its own keep.
// backMs: outside a committed seek, going back less than this holds the page rather than rebuilding it.
// driftMs: a playing replayer further than this from the clock is corrected.
// A page build (new replayer, or a rewind) is split in two frames: the full snapshot, then the events up to the target
// time, with the tile shown as its card in between (catchUpEvents: below this many events, one frame). Not finer: every
// synchronous replay call re-inserts the touched subtrees once, so more slices cost more in total (measured).
// directorLive: playing replayers in Director (the main tile and the most recently active thumbnail); the other
// thumbnails are posters or cards. prewarmMs: in Director, the tab of an action this far ahead gets
// its replayer before the cut. createGapMs: while playing, a replayer for anything but the main tile waits this long
// after the previous one.
// Director filmstrip card heights (CSS px, caption included): min, compact default, max; caption; strip bar.
export const STRIP = { min: 64, def: 92, max: 200, cap: 22, bar: 18 };
export const POOL = { live: 4, poster: 3, keep: 10, posterRefreshMs: 5000, cardAfterMs: 60000, createPerFrame: 1, backMs: 1500, driftMs: 300, rewindMs: 5000,
  busyFrameMs: 50, catchUpEvents: 150, prewarmMs: 4000, idleCardMs: 4000, createGapMs: 600, directorLive: 2 };
const BUBBLE_KINDS = new Set(['click', 'select', 'key']);
// Director follows the work: it never cuts to the chat page by itself.
const autoCutModel = (model, exclude) => {
  const chat = chatLane(model)?.tabId;
  const out = model.tabs.filter(t => exclude?.(t) || t.tabId === chat);
  return out.length && out.length < model.tabs.length || exclude ? excludeVideoLanes(model, new Set(out.map(t => t.tabId))) : model;
};
const DRAWN_CHAT = { drawn: true };
const hiddenDocument = (tile) => !tile.visible && tile.tab.kind !== 'screen';

const cuts = new WeakMap(); // tab -> its own video without the pages the person excluded (videoOf)
const NOT_THERE = new Set(['gap', 'interrupted']); // veils over a moment nothing was recorded of
export function pageAt(tile, T) {
  const pages = tile.pages;
  if (!pages?.length) return null;
  const page = pages[upperBound(pages, T) - 1];
  if (!page) return T >= tile.tab.start && pages[0].meta === tile.tab.start ? pages[0] : null;
  return T < page.until ? page : null;
}

// The address of the page a tab went to and that has no picture yet at T, or ''. Its first picture can come seconds
// after the tab left the page before. An excluded page never has a window here, so it is never named.
function loadingUrl(tile, T) {
  if (pageAt(tile, T)) return urlAt(tile.tab, T);
  const next = tile.pages?.[upperBound(tile.pages, T)];
  return next?.since <= T ? urlAt(tile.tab, next.ts) : '';
}

function savedChangesDuringGap(tile, T) {
  const { tab, r } = tile;
  if (!r || tile.tier === 'card' || tab.errorOnly || tab.emptyReplay || tab.failed?.some(s => s.t0 <= T && T < s.t1)) return false;
  const spans = tab.life.filter(s => s.t0 <= T && (T < s.t1 || s.open && T === s.t1));
  if (spans.length !== 1) return false;
  const gap = spans[0];
  const page = tab.spans?.find(p => p.t0 <= T && T <= p.t1);
  if (!page || page.t0 < gap.t0 || tab.spans.some(p => p !== page && p.t0 <= page.t1 && p.t1 >= page.t0)) return false;
  if (tile.gapEvidence?.page !== page) {
    let full = Infinity, last = -Infinity, meta = false;
    for (let i = upperBound(tab.events, page.t0 - 1, 'timestamp'); i < tab.events.length; i++) {
      const e = tab.events[i];
      if (e.timestamp > page.t1) break;
      if (e.type === EV.Meta) {
        if (meta) break;
        meta = true;
      }
      if (meta && e.type === EV.FullSnapshot && e.data?.node?.childNodes?.length) full = Math.min(full, e.timestamp);
      if (e.type === EV.Incremental && e.data?.source === SRC.Mutation &&
          ['adds', 'removes', 'attributes', 'texts'].some(k => e.data[k]?.length)) last = e.timestamp;
    }
    tile.gapEvidence = { page, full, last };
  }
  const { full, last } = tile.gapEvidence;
  const clock = currentTime(r);
  return full < T && T <= last && clock != null && tab.start + clock > full && tab.start + clock <= last;
}

export function faviconHtml(tab, cls = 'fav') {
  if (tab.kind === 'screen') return `<span class="${cls === 'fav' ? 'fav-screen' : cls}" aria-hidden="true">${icon(tab.screen && tab.screen.surface === 'monitor' ? 'monitor' : 'app-window', 16)}</span>`;
  if (typeof tab.favicon === 'string' && tab.favicon.startsWith('data:image/')) return `<img class="${cls}" src="${esc(tab.favicon)}" alt="">`;
  const ch = monoInitials(tab.name || tab.host);
  return `<span class="${cls === 'fav' ? 'fav-mono' : cls}" style="background:${monoColor(tab.host || tab.name)}" aria-hidden="true">${esc(ch)}</span>`;
}

export const MASK_RULES = [
  'input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=range]):not([type=color]):not([type=file]):not([type=image]), textarea { -webkit-text-security: disc !important; }',
  '[contenteditable]:not([contenteditable="false"]), [contenteditable]:not([contenteditable="false"]) * { -webkit-text-security: disc !important; }',
];

export function defaultCreateReplayer(tab, root, opts) {
  const events = pointerReplayEvents(opts.offline ? offlineEvents(tab.events) : tab.events);
  const insertStyleRules = [OWN_FONT_RULE, ...(opts.originalFields ? [] : MASK_RULES)];
  if (opts.offline) insertStyleRules.push(OFFLINE_IMAGE_RULE);
  insertStyleRules.push(...UNBUILT_RULES);
  if (opts.drawn) insertStyleRules.push(...BACK_RULES);
  if (opts.studio) insertStyleRules.push(':root, :root * { scroll-behavior: auto !important; }');
  // eslint-disable-next-line no-undef
  const replayer = new rrweb.Replayer(events, {
    root, speed: opts.speed || 1, skipInactive: false, showWarning: false, showDebug: false, triggerFocus: false,
    // older recordings can hold parts a page kept out: an empty box of that size, drawn as a grey
    // area. It never covers a background the page gives such an element.
    blockClass: 'none:not(*), :where(.rr-block:empty[style^="width:"])',
    pauseAnimation: true, mouseTail: false, insertStyleRules, replayCanvas: !!opts.replayCanvas, liveMode: false,
  });
  if (replayer.on) {
    replayer.putScroll = holdScroll(replayer);
    holdMedia(replayer);
    lightState(replayer, events);
    holdScheme(replayer, events);
    steadyPause(replayer);
  }
  if (opts.replayCanvas && replayer.on) showRecordedCanvases(replayer);
  if (replayer.on) { nameUnbuilt(replayer); keepBodyFont(replayer); }
  if (opts.drawn) showBacks(replayer);
  // A page that has its own video too is laid out beside its scrollbar, as it was: text wraps at the same words in both.
  if (tab.video) replayer.iframe?.setAttribute('scrolling', 'auto');
  return replayer;
}

// Where a recorded point is on the page as it stands now: inside a frame it counts from the frame's own corner. Null when
// it has no place, or its frame is not on the page.
function placeOnPage(tile, p) {
  if (p.x == null) return null;
  let { x, y } = p;
  for (const id of p.frames || []) {
    const el = tile.r?.getMirror?.()?.getNode(id), r = el?.getBoundingClientRect?.();
    if (!r?.width || !el.offsetWidth) return null;
    const css = el.ownerDocument.defaultView.getComputedStyle(el), k = r.width / el.offsetWidth;
    x = r.left + (el.clientLeft + parseFloat(css.paddingLeft) + x) * k;
    y = r.top + (el.clientTop + parseFloat(css.paddingTop) + y) * k;
  }
  return { x, y };
}

export class Stage {
  constructor(host, model, opts = {}) {
    this.host = host;
    this.model = model;
    this.o = Object.assign({
      mode: 'director', layout: 'editor', format: null, speed: 1, camera: true, trail: true, captions: false,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, textHtml: (t) => esc(t), attrText: (t) => String(t ?? ''),
      createReplayer: defaultCreateReplayer, onActivate: null, onReplayer: null, onReplayerGone: null, replayCanvas: false,
      showStrip: true, unit: 1, step: false, keep: POOL.keep, cardAfterMs: POOL.cardAfterMs, strip: null, onStrip: null,
    }, opts);
    this.offline = isReplayOffline(this.o.settings);
    if (this.offline) applyReplayPolicy(host.ownerDocument);
    // Director filmstrip: open or collapsed, and its card height (null: compact default for the stage height).
    this.strip = Object.assign({ open: true, h: null }, this.o.strip || {});
    this.dir = createDirector();
    this.cutModel = autoCutModel(model, this.o.excludeAutoCut);
    this.pinned = null;
    this.beside = false;
    this.mainId = null;
    this.playing = false;
    this.T = model.playStart || model.start;
    this.gridPage = 0;
    this.stripX = 0;
    this.idleOpen = false;
    this.tiles = new Map();
    this.plans = new Map();
    this.textGen = 0;
    this.nowWall = performance.now();
    this.suspended = false;
    this.stats = { created: 0, dropped: 0, rebuilds: 0, rewinds: 0 };
    host.classList.add('stage');
    host.classList.toggle('st-plain', !!this.o.plain);
    this.layer = document.createElement('div');
    this.layer.className = 'st-layer';
    host.appendChild(this.layer);
    this.head = document.createElement('div');
    this.head.className = 'st-head';
    this.layer.appendChild(this.head);
    this.chrome = document.createElement('div'); // strip labels, idle chip, pager, scroll buttons
    this.layer.appendChild(this.chrome);
    if (this.o.layout === 'editor' && this.o.showStrip && model.tabs.length > 1) this.mountStripBar();
    if (this.o.layout === 'export' && this.o.captions) this.mountCaptions();
    // the conversation panel of an export (stage/chat-rail.js): o.chat, else the person's Settings (on by default)
    this.mountTask();
    this.terminals = new TerminalTiles(this);
    if (this.o.layout === 'export' && this.wantsRail()) this.chatRail = new ChatRail(this.layer, model, this.o);
    if (this.o.layout === 'editor' && this.o.frame) this.setFrame(this.o.frame);
    for (const t of model.tabs) this.tiles.set(t.tabId, this.mountTile(t));
    this.bubbles = new Map();
    for (const t of model.tabs) this.bubbles.set(t.tabId, this.bubblesFor(t));
    this.typing = new Map(model.tabs.map((t) => [t.tabId, typingSpans(t, model.steps)]));
    this.head.addEventListener('click', (e) => { if (e.target.closest('.st-chat')) this.o.onChat?.(); if (e.target.closest('.st-term')) this.terminals.toggle(); });
    this.onWheel = (e) => this.wheel(e);
    host.addEventListener('wheel', this.onWheel, { passive: false });
    this.ro = new ResizeObserver(() => { this.layoutDirty = true; });
    this.ro.observe(host);
    this.layoutDirty = true;
  }

  // ---------- tiles ----------
  mountTile(tab) {
    const el = document.createElement('div');
    el.className = 'tile is-card' + (tab.kind === 'screen' ? ' is-screen' : '');
    el.dataset.tab = tab.tabId;
    const type = this.sourceType(tab);
    el.classList.toggle('has-source-type', !!type);
    el.innerHTML = `<div class="tile-cap">${faviconHtml(tab)}${type ? `<span class="source-type">${type}</span>` : ''}<span class="nm"></span><span class="url"></span></div>
      <div class="tile-frame"><div class="tile-screen"><div class="tile-cam"></div>
        <div class="tile-card"><div class="tc-head">${faviconHtml(tab)}<b${type ? ' class="source-type"' : ''}>${type}</b></div><div class="tc-title"></div><div class="tc-step"></div></div>
        <span class="tile-badge badge badge-frozen"></span><div class="tile-veil"></div></div></div>`;
    el.tabIndex = -1;
    el.setAttribute('role', 'button');
    el.addEventListener('click', () => this.o.onActivate && this.o.onActivate(tab.tabId));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.o.onActivate && this.o.onActivate(tab.tabId); } });
    this.layer.appendChild(el);
    const tile = {
      tab, el, pages: this.pagesFor(tab), screen: el.querySelector('.tile-screen'), cam: el.querySelector('.tile-cam'), frame: el.querySelector('.tile-frame'),
      veil: el.querySelector('.tile-veil'), badge: el.querySelector('.tile-badge'), urlEl: el.querySelector('.tile-cap .url'),
      cardStep: el.querySelector('.tc-step'), nameEls: el.querySelectorAll('.tile-cap .nm, .tc-head b:not(.source-type)'), cardTitle: el.querySelector('.tc-title'), tier: 'card', r: null, state: 'none', lastNeeded: 0, lastRefresh: 0, refreshedAt: -Infinity,
      vw: (tab.sizes[0] || {}).w || 1280, vh: (tab.sizes[0] || {}).h || 800, ovl: null, spring: new Spring(), rect: null, role: null, visible: false,
    };
    this.renderTileText(tile);
    return tile;
  }

  sourceType(tab) {
    if (this.o.layout === 'export') return '';
    if (this.talk?.picture === 'page' && tab.tabId === this.talk.tabId) return this.talk.confirmed ? 'Chat page' : 'Chat page, not confirmed';
    return tab.kind === 'screen' ? screenSourceType(tab.screen?.surface) : '';
  }

  pagesFor(tab) {
    if (tab.kind === 'screen' || !tab.events.length) return null;
    return pageWindows(tab, this.model.steps, this.model.end, url => this.excluded(url), this.o.layout === 'export' && this.o.plain);
  }

  // The page a tab has at T, once its replayer shows that one.
  pageReady(tile, T) {
    const { tab } = tile, page = pageAt(tile, T), clock = tile.r && currentTime(tile.r);
    const painted = clock == null ? T : tab.start + clock;
    return page && (clock == null || (painted > page.ts && Math.min(tab.end, painted) < page.until)) ? page : null;
  }

  renderSite(tile, T) {
    const { tab } = tile;
    const page = pageAt(tile, T), ready = this.pageReady(tile, T);
    const url = ready ? urlAt(tab, T) : '';
    const loading = ready ? '' : loadingUrl(tile, T);
    const name = ready || loading ? siteName(url || loading) : 'Page not shown';
    if (tile.site?.url === url && tile.site.name === name) return;
    const host = hostOf(url);
    tile.site = { url, host, since: page?.since, name, loading: !!loading, favicon: host && host === hostOf(tab.url) ? tab.favicon : '' };
    for (const f of tile.el.querySelectorAll('.tile-cap .fav, .tile-cap .fav-mono, .tc-head .fav, .tc-head .fav-mono')) f.outerHTML = faviconHtml(tile.site);
    this.renderTileText(tile);
  }

  renderTileText(tile) {
    const tab = tile.site || tile.tab;
    const type = this.sourceType(tab);
    const name = this.o.textHtml(tab.name);
    for (const n of tile.nameEls) n.innerHTML = name;
    const label = this.o.attrText(tab.name);
    tile.el.setAttribute('aria-label', `Show ${type ? type + (tab.name !== type ? ': ' + label : '') : label}`);
    tile.cardTitle.innerHTML = this.o.textHtml(tab.title || shortUrl(tab.url));
    tile.urlText = null; tile.cardText = null; tile.cardTitleKey = null;
  }

  bubblesFor(tab) {
    const out = [];
    const clicks = tab.clicks;
    for (const s of this.model.steps) {
      if (s.tabId !== tab.tabId || !BUBBLE_KINDS.has(s.kind)) continue;
      let best = null, bd = 400;
      const i = upperBound(clicks, s.ts);
      for (const c of [clicks[i - 1], clicks[i]]) if (c && Math.abs(c.ts - s.ts) <= bd) { best = c; bd = Math.abs(c.ts - s.ts); }
      let id = best ? best.id : null;
      if (id == null && s.kind !== 'click') {
        // a select or key step: its element is the field whose value changed nearest in time
        let cd = 400;
        for (const c of tab.changes || []) { const d = Math.abs(c.ts - s.ts); if (d <= cd) { cd = d; id = c.id; } }
      }
      out.push({ ts: s.ts, x: best ? best.x : null, y: best ? best.y : null, ...(best?.frames && { frames: best.frames }), id, text: stepText(s), key: s.ts + ':' + s.kind });
    }
    return out;
  }

  ensureReplayer(tile) {
    if (tile.r) return tile.r;
    if (tile.tab.kind !== 'screen' && !tile.tab.events.length) return null;
    let r;
    try { r = this.o.createReplayer(tile.tab, tile.cam, { speed: this.o.speed, replayCanvas: this.o.replayCanvas, originalFields: this.o.originalFields, offline: this.offline, studio: !this.o.step, drawn: !!this.o.drawn }); } catch (e) { console.warn('replayer failed', tile.tab.name, e); return null; }
    tile.r = r;
    tile.state = 'new';
    this.stats.created++;
    tile.el.classList.remove('is-card');
    if (r.on) {
      if (this.monitor && automaticScreen(tile.tab)) r.on('draw', () => {
        if (!r.t0s?.length && r.drawnT == null) {
          this.cutModel = excludeVideoLanes(this.cutModel, new Set([tile.tab.tabId]));
          this.monitor = screenDirector(this.cutModel);
        }
      });
      r.on('resize', (d) => { if (d && d.width) { tile.vw = d.width; tile.vh = d.height; tile.transformKey = null; } });
      r.on('fullsnapshot-rebuilded', () => { this.stats.rebuilds++; this.o.onRebuild && this.o.onRebuild(tile.tab, r); });
    }
    this.o.onReplayer && this.o.onReplayer(tile.tab, r);
    return r;
  }

  dropReplayer(tile) {
    if (!tile.r) return;
    dropTabPicture(tile);
    this.o.onReplayerGone && this.o.onReplayerGone(tile.tab, tile.r);
    try { tile.r.pause(); } catch (e) { /* */ }
    try { if (tile.r.destroy) tile.r.destroy(); } catch (e) { /* */ }
    tile.cam.innerHTML = '';
    tile.r = null;
    tile.state = 'none';
    tile.exactSeek = false;
    tile.catchUp = null;
    tile.slowed = false;
    this.stats.dropped++;
    tile.el.classList.add('is-card');
    if (tile.ovl) { tile.ovl.el.remove(); tile.ovl = null; }
  }

  offset(tile, T) { return T - tile.tab.start; }

  syncTile(tile, T, force) {
    const r = tile.r;
    if (!r) return;
    const page = pageAt(tile, T);
    const off = this.offset(tile, page && page.ts >= T ? page.ts + 1 : T), dur = tile.tab.end - tile.tab.start;
    if (r.isScreen) return this.syncScreen(tile, T, off, dur, force);
    try {
      if (off < 0) {
        if (force || tile.state !== 'before') { this.moveTo(tile, 0, false); tile.state = 'before'; tile.stepOff = null; }
      } else if (this.o.step && tile.tier === 'live') {
        // Stepped (export): the replayer never runs on its own clock; each frame seeks it forward to T.
        const target = off >= dur ? dur + 1 : off;
        if (force || tile.stepOff !== target) { r.pause(target); tile.state = 'paused'; tile.stepOff = target; tile.refreshedAt = T; }
      } else if (this.playing && tile.tier === 'live' && off <= dur) {
        if (force || tile.state !== 'playing') { this.moveTo(tile, off, true); tile.state = 'playing'; }
      } else if (force || tile.state !== 'paused' || tile.tier === 'poster') {
        // past the tab's last event: 1 ms beyond it, as the replayer applies only events strictly before its time
        if (force || tile.state !== 'paused') { this.moveTo(tile, off >= dur ? dur + 1 : off, false); tile.state = 'paused'; tile.refreshedAt = T; }
      }
    } catch (e) { console.warn('replayer sync failed', tile.tab.name, e); }
  }

  // A screen lane is video: any time is one decode away (no page rebuild), so it always gets the exact offset, in any
  // direction, at any tier but card. Playing (viewer, live tier) it runs on its own clock, re-anchored when it drifts;
  // otherwise, and in the stepped export at every tier, it shows exactly T.
  syncScreen(tile, T, off, dur, force) {
    const r = tile.r;
    if (this.playing && !this.o.step && tile.tier === 'live' && off >= 0 && off <= dur) {
      const drift = tile.state === 'playing' ? Math.abs(r.getCurrentTime() - off) : Infinity;
      if (force || drift > 150 * Math.max(1, this.o.speed)) { r.play(off); tile.state = 'playing'; }
      return;
    }
    if (force || tile.state !== 'paused' || tile.stepOff !== off) { r.pause(off); tile.state = 'paused'; tile.stepOff = off; tile.refreshedAt = T; }
  }

  // Moving a replayer back in time rebuilds its whole page from the full snapshot (hundreds of ms on a heavy page),
  // moving forward only applies the events in between. A replayer slightly ahead of the clock holds where it is.
  moveTo(tile, off, play) {
    const r = tile.r;
    const exact = tile.exactSeek;
    tile.exactSeek = false;
    if (exact && !play) {
      const first = tile.tab.events.find(e => e.type === 2);
      if (first) off = Math.max(off, first.timestamp - tile.tab.start + 1);
    }
    const c = tile.catchUp;
    if (c && off >= c.at) { c.to = off; c.play = play; return; }
    const cur = tile.state === 'new' || tile.state === 'none' ? null : currentTime(r);
    if (!exact && !c && cur != null && off < cur && cur - off < POOL.backMs * Math.max(1, this.o.speed)) {
      if (play) r.play(cur); else r.pause();
      return;
    }
    const rebuild = c || cur == null || off < cur;
    if (cur != null && off < cur) this.stats.rewinds++;
    tile.catchUp = null;
    if (tile.slowed) { tile.slowed = false; if (r.setConfig) r.setConfig({ speed: this.o.speed }); }
    if (rebuild) {
      const at = this.o.step ? null : buildSplit(tile.tab, off);
      if (at != null) {
        r.pause(at);
        tile.catchUp = { at, to: off, play, fresh: true };
        tile.el.classList.add('is-card');
        this.heavyDone = true;
        return;
      }
      this.heavyDone = true;
      if (c) tile.el.classList.remove('is-card');
    }
    if (play) r.play(off); else r.pause(off);
  }

  // Second half of a split page build: the events from the snapshot up to the target time.
  stepCatchUp(tile, T) {
    const c = tile.catchUp, r = tile.r;
    if (this.view && !this.o.step && this.view.catchUpPart(tile, T)) return;
    // A card's page has no layout, and a page without layout takes no scroll position: shown again first, in this turn.
    tile.el.classList.remove('is-card');
    const live = c.play && this.playing && tile.tier === 'live';
    const target = live ? Math.min(this.offset(tile, T), tile.tab.end - tile.tab.start) : c.to;
    try { r.pause(Math.max(c.at, target)); } catch (e) { /* */ }
    tile.catchUp = null;
    tile.state = 'paused';
    tile.el.classList.remove('is-late');
    this.syncTile(tile, T, true);
  }

  // A playing replayer runs on its own timer. Behind the clock it catches up forward (cheap); ahead of it, it is
  // slowed down until the clock catches up, never rewound (a rewind is a full rebuild), unless it is far off.
  correctDrift(tile, T) {
    const r = tile.r;
    const off = this.offset(tile, T);
    if (off > tile.tab.end - tile.tab.start) return;
    const cur = currentTime(r);
    if (cur == null) return;
    const k = Math.max(1, this.o.speed / 2), d = cur - off;
    if (d < -POOL.driftMs * k) this.moveTo(tile, off, true);
    else if (d > POOL.rewindMs * k) { tile.state = 'stale'; this.moveTo(tile, off, true); tile.state = 'playing'; }
    else if (d > POOL.driftMs * k) { if (!tile.slowed && r.setConfig) { tile.slowed = true; r.setConfig({ speed: this.o.speed / 2 }); } }
    else if (tile.slowed && d <= 0) { tile.slowed = false; if (r.setConfig) r.setConfig({ speed: this.o.speed }); }
  }

  // ---------- public API ----------
  setMode(m) { this.mode = m; this.o.mode = m; this.layoutDirty = true; }
  get mode() { return this.o.mode; }
  set mode(v) { this.o.mode = v; }
  setPinned(id) { this.pinned = id; this.layoutDirty = true; }
  // The chat in a column beside the work, in Director.
  setBeside(on) { this.beside = !!on; this.headKey = null; this.layoutDirty = true; }
  // The tabs of the work: all of them except the chat's own page.
  // A video shows no raw window pictures in the Task view.
  workTabs(model = this.model) { return model.tabs.filter(t => t.tabId !== (this.talk?.picture === 'page' ? this.talk.tabId : null) && !(this.o.layout === 'export' && t.kind === 'screen')); }
  // A clean export shows the Task view for its last lanes, and one page at a time, with nothing added, for the others.
  showTaskLane(lane) {
    if (lane === (this.taskLane || null)) return;
    this.taskLane = lane;
    Object.assign(this.o, { plain: !lane, clean: !lane, chat: !!lane, taskPart: lane?.part === 'agent' ? { agent: lane.agent } : null });
    this.host.classList.toggle('st-plain', this.o.plain);
    for (const t of this.tiles.values()) { t.pages = this.pagesFor(t.tab); t.site = null; }
    this.view?.remove();
    this.view = null;
    this.setMode(lane ? 'task' : 'director');
    this.setPinned(null);
    this.mountTask();
  }
  get besideShown() {
    return this.beside && !!this.talk && this.mode === 'director' && this.o.layout === 'editor' && !this.o.frame &&
      this.model.tabs.some(t => t.tabId !== this.talk.tabId);
  }
  setSpeed(s) {
    this.o.speed = s;
    this.plans.clear();
    for (const t of this.tiles.values()) if (t.r && t.r.setConfig) { t.slowed = false; t.r.setConfig({ speed: s }); }
    this.syncAll(true);
  }
  setOptions(o) { Object.assign(this.o, o); this.plans.clear(); this.layoutDirty = true; }
  // An export shows the conversation panel when the recording has one, unless o.chat or the person's Settings say no.
  // (an Aside task's export shows its conversation beside the pages too: its transcript cards are only glances)
  wantsRail() {
    if (this.mode === 'task' || (this.o.layout === 'export' && this.mode === 'grid' && this.talk)) return false;
    return !this.o.plain && (!this.weave || this.o.layout === 'export') && !!((this.o.chat ?? this.o.settings?.chatInVideo !== false) && this.model.chat?.length);
  }
  mountTask() {
    this.monitor = this.o.layout === 'editor' ? screenDirector(this.cutModel) : null;
    const selectedChange = this.task?.model.chat === this.model.chat ? this.task?.selectedChange : null;
    this.task?.el.remove();
    this.layer.classList.remove('show-task');
    this.task = null;
    const exporting = this.o.layout === 'export', wanted = !exporting || (this.o.chat ?? this.o.settings?.chatInVideo !== false);
    this.talk = this.o.clean || wanted ? chatLane(this.model) || drawnChat(this.model) : null;
    // weave: a task's messages take the stage between the actions they led to; other chats show only where asked for
    this.weave = !this.o.plain && this.talk?.picture === 'rendering' && hasTaskChat(this.model.chat);
    if (this.talk?.picture !== 'rendering' || (this.o.plain && !this.o.clean)) return;
    if (exporting && !this.weave && !this.o.clean && this.mode === 'director') return;
    const chat = this.o.clean ? this.model.said || this.model.chat : this.model.chat;
    const visible = asideTranscript(chat);
    this.turns = exporting ? asideTurns(visible) : chat;
    this.task = new AsidePage(this.layer, { ...this.model, chat: exporting ? visible : chat }, this.o);
    this.task.el.addEventListener('click', (e) => { if (this.mode === 'grid' && !e.target.closest('summary, button')) this.o.onActivate?.(CHAT_TAB); });
    this.task.selectedChange = selectedChange;
    this.pageActions = this.o.taskActions || taskActions(this.model);
    const first = this.turns[0];
    this.opening = first?.role === 'person' && !this.pageActions.some(s => s.ts < first.ts && s.kind !== 'nav');
  }
  renderTask(T) {
    const grid = this.mode === 'grid';
    const chat = this.turns;
    const delayed = chat.at(-1)?.ts > this.model.session?.endedAt;
    const closing = delayed ? Math.max(this.model.session.endedAt, this.o.chatTail ?? this.o.lastFrame) : this.o.lastFrame;
    const tail = closing && T >= closing && !this.o.story;
    const ts = this.taskTime ?? (tail ? this.o.endTime : this.opening ? Math.max(T, chat[0].ts) : T);
    const last = chat[upperBound(chat, ts) - 1];
    const page = this.pageActions[upperBound(this.pageActions, T) - 1];
    const main = this.tiles.get(this.mainId)?.tab;
    const covered = this.monitor?.at(T) != null || this.o.monitorTabs?.some(t => hasScreenFrame(t, T) || frozenAt(t, T));
    if (this.mode === 'task') return void (this.task.el.hidden = true); // the Task view draws the conversation itself
    const placed = grid || this.besideShown;
    const auto = this.weave && !placed && !this.o.story && !covered && (main?.kind !== 'screen' || automaticScreen(main)) && (this.o.layout === 'export' || this.pinned == null);
    const selected = this.task.model.chat[this.task.selectedChange]?.ts === T;
    const show = !placed && (selected || this.taskTime != null || (auto && last && (!page || last.ts >= page.ts)));
    this.layer.classList.toggle('show-task', show);
    this.task.el.hidden = !show && !(placed && this.chatPlaced);
    if (show || placed) this.task.render(selected || !this.weave ? T : ts, this.taskFrame);
  }

  mountCaptions() {
    if (this.cap) return;
    this.cap = document.createElement('div');
    this.cap.className = 'cap-bar';
    this.cap.innerHTML = '<span class="cap-n"></span><span class="cap-t"></span><span class="cap-s"></span>';
    this.layer.appendChild(this.cap);
    this.capKey = null;
  }
  // Studio's preview of the export (editor layout, Director): the main page, its site header and the captions bar
  // are laid out by the export's own geometry (core/export-frame.js) in a box of the export's aspect, scaled to fit.
  // frame: { format: '16x9' | '9x16', captions } or null for the plain editor stage.
  setFrame(frame) {
    if (!!this.o.plain !== !!frame?.plain) {
      this.o.plain = !!frame?.plain;
      this.host.classList.toggle('st-plain', this.o.plain);
      this.mountTask();
    }
    this.o.frame = frame && FRAME_FORMATS[frame.format] ? { format: frame.format, captions: !!frame.captions } : null;
    this.o.format = this.o.frame ? this.o.frame.format : null;
    this.host.classList.toggle('st-framed', !!this.o.frame);
    if (this.o.frame && !this.canvas) {
      this.canvas = document.createElement('div');
      this.canvas.className = 'st-canvas';
      this.canvas.setAttribute('aria-hidden', 'true');
      this.layer.prepend(this.canvas);
      this.note = document.createElement('p');
      this.note.className = 'st-frame-note';
      this.note.setAttribute('aria-hidden', 'true');
      this.layer.appendChild(this.note);
    }
    if (this.note) this.note.innerHTML = this.o.plain ? 'Plain preview · full page, no added effects' : this.o.frameNote || 'What you see is what exports';
    if (this.o.frame && this.o.frame.captions) this.mountCaptions();
    else if (this.cap) { this.cap.remove(); this.cap = null; }
    if (this.o.frame && this.wantsRail()) { if (!this.chatRail) this.chatRail = new ChatRail(this.layer, this.model, this.o); }
    else if (this.chatRail) { this.chatRail.el.remove(); this.chatRail = null; }
    this.headKey = this.capKey = null;
    this.plans.clear();
    this.layoutDirty = true;
  }
  // Re-render every tab title, URL and step text through textHtml (blur toggled, new names or self identifiers learned).
  refreshText() {
    this.textGen++;
    this.o.textGen = this.textGen;
    this.headKey = null; this.capKey = null;
    for (const t of this.tiles.values()) this.renderTileText(t);
    this.layoutDirty = true;
  }
  // Title or URL of a tab at T as HTML, through the blur (for tile captions, cards and lane B's light cards).
  tabTitleHtml(tab, T) { return this.o.textHtml(titleAt(tab, T) || shortUrl(urlAt(tab, T))); }
  setPlaying(p, T) { this.playing = p; if (T != null) this.T = T; this.syncAll(true); }
  // A seek moves the main tile now; every other replayer is marked stale and follows one per frame,
  // so a seek costs one page rebuild per frame at most instead of one per replayer in a single frame.
  seek(T, { exact = false } = {}) {
    this.T = T;
    this.dir.lastCut = -Infinity;
    for (const t of this.tiles.values()) { t.spring.x = null; if (t.ovl) t.ovl.reset(); }
    const main = this.tiles.get(this.mainId);
    for (const t of this.tiles.values()) {
      if (!t.r) continue;
      t.exactSeek = exact && !t.r.isScreen;
      if (t === main || t.state === 'new') this.syncTile(t, T, true);
      else t.state = 'stale';
    }
  }
  syncAll(force) {
    for (const t of this.tiles.values()) {
      if (!t.r || (t.tier === 'card' && (this.o.step || hiddenDocument(t)))) continue;
      this.syncTile(t, this.T, force);
    }
  }
  // Drop every replayer (viewer hidden for a while, or the export owns the screen); frames rebuild them lazily, main first.
  setSuspended(v) {
    this.suspended = !!v;
    if (this.suspended) for (const t of this.tiles.values()) { this.dropReplayer(t); t.tier = 'card'; }
    this.layoutDirty = true;
  }
  poolCounts() {
    const t = [...this.tiles.values()];
    return { live: t.filter((x) => x.r && x.tier === 'live').length, posters: t.filter((x) => x.r && x.tier === 'poster').length, replayers: t.filter((x) => x.r).length, ...this.stats };
  }
  tileFor(tabId) { return this.tiles.get(tabId); }
  liveTiles() { return [...this.tiles.values()].filter((t) => t.r && t.tier === 'live'); }
  setGridPage(p) { this.gridPage = p; this.layoutDirty = true; }
  toggleIdle(open = !this.idleOpen) { this.idleOpen = open; this.layoutDirty = true; }

  // Frees every replayer (the export runs its own stage); frame() builds them again as tiles are needed.
  releaseReplayers() {
    for (const t of this.tiles.values()) { this.dropReplayer(t); t.tier = 'card'; t.stepOff = null; }
    this.layoutDirty = true;
  }

  destroy() {
    this.host.removeEventListener('wheel', this.onWheel);
    this.ro.disconnect();
    for (const t of this.tiles.values()) this.dropReplayer(t);
    this.layer.remove();
  }

  // Progressive open: the full model replaces a one-tab model. Tiles (and replayers) of tabs already shown are kept,
  // the other tabs get new tiles; every per-model cache is rebuilt.
  setModel(model, { resetReplayers = false } = {}) {
    const old = this.tiles;
    this.model = model;
    this.cutModel = autoCutModel(model, this.o.excludeAutoCut);
    if (!this.cutModel.tabs.some(t => t.tabId === this.dir.shown)) this.dir = createDirector();
    this.tiles = new Map();
    for (const t of model.tabs) {
      const tile = old.get(t.tabId);
      if (tile) {
        if (resetReplayers) {
          this.dropReplayer(tile);
          tile.refreshedAt = -Infinity;
          tile.vw = t.sizes[0]?.w || 1280;
          tile.vh = t.sizes[0]?.h || 800;
          tile.transformKey = null;
        }
        tile.tab = t;
        tile.gapEvidence = null;
        tile.pages = this.pagesFor(t);
        tile.site = null;
        tile.track = null;
        if (!this.pageClip) tile.portrait = null;
        this.renderTileText(tile);
        this.tiles.set(t.tabId, tile);
      }
      else this.tiles.set(t.tabId, this.mountTile(t));
    }
    for (const [id, tile] of old) if (!this.tiles.has(id)) { this.dropReplayer(tile); tile.el.remove(); }
    this.bubbles = new Map(model.tabs.map((t) => [t.tabId, this.bubblesFor(t)]));
    this.mountTask();
    if (this.o.layout === 'editor') {
      if (this.chatRail) { this.chatRail.el.remove(); this.chatRail = null; }
      if (this.o.frame && this.wantsRail()) this.chatRail = new ChatRail(this.layer, model, this.o);
    }
    this.typing = new Map(model.tabs.map((t) => [t.tabId, typingSpans(t, model.steps)]));
    this.plans.clear();
    if (!this.stripBar && this.o.layout === 'editor' && this.o.showStrip && model.tabs.length > 1) this.mountStripBar();
    if (!model.tabs.length) {
      this.mainId = null;
      this.chrome.replaceChildren();
    }
    this.layoutDirty = true;
  }

  // ---------- filmstrip bar: resize (drag or arrow keys) and collapse (Enter, or the button) ----------
  mountStripBar() {
    const bar = this.stripBar = document.createElement('div');
    bar.className = 'st-stripbar';
    bar.innerHTML = `<div class="st-grip" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Tab strip height: drag, or use the arrow keys; Enter shows or hides the tab strip" aria-valuemin="${STRIP.min}" aria-valuemax="${STRIP.max}"></div>
      <button class="st-strip-toggle" type="button" aria-expanded="true"></button>`;
    this.layer.appendChild(bar);
    const grip = bar.querySelector('.st-grip'), btn = bar.querySelector('.st-strip-toggle');
    let drag = null;
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      drag = { y: e.clientY, h: this.strip.open ? this.stripTh || STRIP.min : 0 };
      document.body.classList.add('resizing');
    });
    grip.addEventListener('pointermove', (e) => { if (drag) this.setStrip(this.stripFromHeight(drag.h + (drag.y - e.clientY)), false); });
    const end = () => { if (!drag) return; drag = null; document.body.classList.remove('resizing'); this.setStrip({}, true); };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('dblclick', () => this.setStrip({ open: !this.strip.open }, true));
    grip.addEventListener('keydown', (e) => {
      const cur = this.strip.open ? this.strip.h ?? this.stripTh ?? STRIP.min : 0;
      let st = null;
      if (e.key === 'ArrowUp') st = this.strip.open ? this.stripFromHeight(cur + 8) : { open: true };
      else if (e.key === 'ArrowDown') st = this.stripFromHeight(cur - 8);
      else if (e.key === 'Home') st = { open: false };
      else if (e.key === 'End') st = { open: true, h: STRIP.max };
      else if (e.key === 'Enter' || e.key === ' ') st = { open: !this.strip.open };
      else return;
      e.preventDefault(); e.stopPropagation();
      this.setStrip(st, true);
    });
    btn.addEventListener('click', () => this.setStrip({ open: !this.strip.open }, true));
  }

  stripFromHeight(h) { return h < STRIP.min - 16 ? { open: false } : { open: true, h: Math.max(STRIP.min, Math.min(STRIP.max, Math.round(h))) }; }

  setStrip(st, save) {
    Object.assign(this.strip, st);
    this.layoutDirty = true;
    if (save && this.o.onStrip) this.o.onStrip({ ...this.strip });
  }

  // The strip bar sits on the strip's top edge (open) or the stage's bottom edge (collapsed); hidden in Grid.
  placeStripBar(y, W, pad) {
    const bar = this.stripBar;
    if (!bar) return;
    if (y == null) { bar.hidden = true; return; }
    bar.hidden = false;
    Object.assign(bar.style, { left: pad + 'px', width: Math.max(0, W - pad * 2) + 'px', top: Math.round(y) + 'px' });
    bar.classList.toggle('closed', !this.strip.open);
    const btn = bar.querySelector('.st-strip-toggle'), grip = bar.querySelector('.st-grip');
    const n = this.model.tabs.length - 1 - (this.besideShown && !this.task ? 1 : 0);
    const label = this.strip.open ? 'Hide tabs' : `Show tabs · ${n}`;
    if (btn.dataset.label !== label) { btn.dataset.label = label; btn.innerHTML = icon(this.strip.open ? 'chevron-down' : 'chevron-up', 16) + label; }
    btn.setAttribute('aria-expanded', String(this.strip.open));
    grip.setAttribute('aria-valuenow', String(this.strip.open ? this.stripTh : 0));
    grip.setAttribute('aria-valuetext', this.strip.open ? `Tab strip shown, cards ${this.stripTh} pixels high` : 'Tab strip hidden');
  }

  // ---------- per frame ----------
  frame(T, now = performance.now()) {
    const dt = Math.min(100, now - this.nowWall);
    this.nowWall = now;
    this.T = T;
    const m = this.model;
    // before the tabs are looked at: a file of this lane alone is made with none
    if (this.terminals.alone(this.pinned)) return this.terminals.frameAlone(this.pinned, T);
    if (!m.tabs.length) {
      if (this.task) {
        this.task.place(0, 0, this.host.clientWidth, this.host.clientHeight);
        this.task.el.hidden = false;
        this.task.render(this.taskTime ?? T, this.taskFrame);
      }
      return;
    }
    if (this.task && this.pinned === CHAT_TAB) return this.frameChat(T);
    this.terminals.leave();
    // after the chat: the pages are measured in this frame, so they must not still be hidden behind it
    if (this.task && this.mainId == null) this.layer.classList.remove('show-task');
    let main = null;
    if (this.mode === 'director' || this.mode === 'task') {
      const cutModel = this.monitor?.fallback.tabs.length ? this.monitor.fallback : this.cutModel?.tabs.length ? this.cutModel : m;
      const task = this.weave && this.o.layout === 'editor';
      const screen = task && cutModel.screenSteps?.length ? screenFocusAt(cutModel.screenSteps, T) : null;
      const action = this.monitor?.at(T) ?? (task ? screen?.laneId ?? this.pageActions[upperBound(this.pageActions, T) - 1]?.tabId : null);
      const free = id => this.tiles.has(id) && !(this.besideShown && id === this.talk.tabId);
      main = decideTab(this.dir, cutModel, T, { speed: this.o.speed, pinned: free(this.pinned) ? this.pinned : free(action) ? action : null });
      if (this.mode === 'task') main = (this.view ||= new TaskView(this, this.o.taskPart)).mainTab(main, T);
      if (main !== this.mainId) {
        const prev = this.mainId;
        if (this.o.layout === 'export') this.tiles.get(prev)?.el.classList.remove('is-entering');
        this.mainId = main;
        this.layoutDirty = true;
        this.cutFrom = prev;
        this.cutAt = now;
        this.cutT = T;
      }
    }
    const W = this.host.clientWidth, H = this.host.clientHeight;
    if (W !== this.lastW || H !== this.lastH) { this.lastW = W; this.lastH = H; this.layoutDirty = true; }
    if (this.o.layout === 'export' && this.mode === 'grid' && m.tabs.some(t => t.frozen && this.tiles.get(t.tabId)?.visible === frozenAt(t, T))) this.layoutDirty = true;
    if (this.view && this.view.shape !== this.view.shapeAt(T)) this.layoutDirty = true;
    if (this.terminals.moved(T)) this.layoutDirty = true;
    if (this.layoutDirty || (this.mode === 'director' && now - (this.lastOrderAt || 0) > 1000)) {
      this.layout(W, H, now);
      this.lastOrderAt = now;
      this.layoutDirty = false;
    }
    if (this.o.layout === 'export' && main != null && now - this.cutAt >= 260) {
      this.tiles.get(main).el.classList.remove('is-entering');
      this.head.classList.remove('swap');
    }
    this.assignTiers(now);
    this.syncReplayers(T, now, dt);
    for (const tile of this.tiles.values()) this.renderTile(tile, T, dt, now);
    if (this.mode === 'director' && main != null) this.renderHead(this.tiles.get(main), T);
    if (this.cap) this.renderCaptions(T);
    if (this.chatRail) this.chatRail.render(T);
    if (this.task) this.renderTask(T);
    this.terminals.render(T);
    if (this.view) this.view.render(T);
  }

  // The drawn chat alone in the picture (its lane of a clean export).
  frameChat(T) {
    if (this.mainId != null || this.layoutDirty) {
      this.mainId = null;
      this.chrome.replaceChildren();
      this.head.style.display = 'none';
      for (const t of this.tiles.values()) { t.visible = false; t.role = null; t.el.classList.add('is-hidden'); }
      this.layer.classList.add('show-task');
      this.task.place(0, 0, this.host.clientWidth, this.host.clientHeight);
      this.task.el.hidden = false;
      this.layoutDirty = false;
    }
    this.task.render(T, this.taskFrame);
  }

  syncReplayers(T, now, dt) {
    this.heavyDone = false;
    const ordered0 = this.priority ? this.priority.map((id) => this.tiles.get(id)).filter(Boolean) : [];
    for (const tile of new Set([...ordered0, ...this.tiles.values()])) {
      if (!tile.r || !tile.catchUp || tile.catchUp.fresh) continue;
      this.stepCatchUp(tile, T);
      this.heavyDone = true;
      break;
    }
    // Keep replayers in sync. At most one heavy move per frame (a stale tile after a seek, a new replayer, a poster
    // refresh); posters are frozen while frames are slow. Drift is checked every second, without rewinds.
    if (this.view) {
      this.view.sync(T, now);
      for (const t of this.tiles.values()) if (t.catchUp) t.catchUp.fresh = false;
      return;
    }
    let heavy = this.heavyDone;
    const busy = this.playing && dt > POOL.busyFrameMs;
    const ordered = this.priority ? this.priority.map((id) => this.tiles.get(id)).filter(Boolean) : [];
    for (const tile of new Set([...ordered, ...this.tiles.values()])) {
      if (!tile.r || tile.catchUp) continue;
      if (tile.r.isScreen) { if (tile.tier !== 'card') this.syncTile(tile, T, false); continue; } // cheap: follows T at every tier
      if (tile.tier === 'live') {
        if (tile.state === 'stale' || tile.state === 'new') { if (heavy) continue; heavy = true; this.syncTile(tile, T, true); continue; }
        this.syncTile(tile, T, false);
        if (this.playing && tile.state === 'playing' && now - (tile.lastDrift || 0) > 1000) {
          tile.lastDrift = now;
          try { this.correctDrift(tile, T); } catch (e) { /* */ }
        }
        if (tile.state === 'before' && T >= tile.tab.start) this.syncTile(tile, T, true);
      } else if (tile.tier === 'poster' && !heavy) {
        const must = tile.state === 'new' || tile.state === 'stale' || tile.state === 'playing';
        const stale = must || (!busy && now - tile.lastRefresh > POOL.posterRefreshMs);
        const changed = must || Math.abs(T - tile.refreshedAt) > 250;
        if (stale && changed) { tile.lastRefresh = now; this.syncTile(tile, T, true); heavy = true; }
      }
    }
    for (const t of this.tiles.values()) if (t.catchUp) t.catchUp.fresh = false;
  }

  assignTiers(now) {
    if (this.suspended) return;
    const want = new Map();
    const order = this.priority || [];
    let live = 0, poster = 0;
    const next = this.mode === 'director' && this.playing && this.pinned == null && this.o.layout !== 'export' ? this.upcomingTab() : null;
    if (next != null && this.tiles.has(next)) { want.set(next, 'poster'); poster++; }
    // Posters go first to visible tiles that already hold a replayer (no rebuild when the strip reorders).
    const view = this.mode === 'task';
    const maxLive = view ? (this.o.step ? Infinity : 1) : this.mode === 'director' && this.o.layout !== 'export' ? POOL.directorLive : POOL.live;
    const rest = [];
    for (const id of order) {
      const t = this.tiles.get(id);
      if (!t || !t.visible || want.has(id)) continue;
      if (live < maxLive && (t.role === 'main' || t.hot || view)) { want.set(id, 'live'); live++; }
      else rest.push(t);
    }
    for (const pass of [true, false]) {
      for (const t of rest) {
        if (poster >= (view ? Infinity : POOL.poster)) break;
        if (!want.has(t.tab.tabId) && !!t.r === pass) { want.set(t.tab.tabId, 'poster'); poster++; }
      }
    }
    if (next != null && want.get(next) === 'poster' && this.tiles.get(next).role === 'main') want.set(next, 'live');
    for (const t of this.tiles.values()) {
      const tier = want.get(t.tab.tabId) || 'card';
      if (tier !== 'card') {
        t.lastNeeded = now;
        if (!t.r) {
          const mayCreate = (this.created || 0) < POOL.createPerFrame && (t.role === 'main' || !this.playing || view || now - (this.lastCreateAt || -Infinity) > POOL.createGapMs);
          if (!mayCreate) continue;
          this.ensureReplayer(t); this.created = (this.created || 0) + 1; this.lastCreateAt = now;
        }
        if (t.tab.kind === 'screen') t.el.classList.toggle('is-card', !t.r);
        if (t.tier !== tier) { t.tier = tier; this.syncTile(t, this.T, true); }
        if (!t.ovl && (tier === 'live' || t.role === 'grid') && !(view && !t.hot)) t.ovl = new Overlay(t.screen);
      } else {
        if (t.tab.kind === 'screen') t.el.classList.add('is-card');
        if (t.tier !== 'card') { t.tier = 'card'; if (t.r) { try { t.r.pause(); } catch (e) { /* */ } t.state = 'paused'; } }
        if (t.r) {
          const idle = this.o.layout === 'editor' && hiddenDocument(t) && (!this.playing || this.pinned != null);
          const keepMs = idle ? Math.min(this.o.cardAfterMs, POOL.idleCardMs) : this.o.cardAfterMs;
          if (now - t.lastNeeded > keepMs) this.dropReplayer(t);
        }
      }
    }
    this.created = 0; // one new replayer (one full page build) per frame keeps cuts smooth
    const withR = [...this.tiles.values()].filter((t) => t.r).sort((a, b) => a.lastNeeded - b.lastNeeded);
    while (withR.length > (view ? this.tiles.size : this.o.keep)) { const t = withR.shift(); if (t.tier === 'card') this.dropReplayer(t); else break; }
  }

  // The tab of the next real action within prewarmMs (scaled by speed), if it is not on the main stage.
  upcomingTab() {
    const act = this.model.act || [];
    const horizon = this.T + POOL.prewarmMs * Math.max(1, this.o.speed);
    for (let i = upperBound(act, this.T); i < act.length && act[i].ts <= horizon; i++) {
      if (act[i].w >= 1 && act[i].tabId !== this.mainId) return act[i].tabId;
    }
    return null;
  }

  // ---------- layout ----------
  layout(W, H, now) {
    const m = this.model;
    this.chrome.innerHTML = '';
    for (const t of this.tiles.values()) { t.visible = false; t.role = null; t.hot = false; }
    const framed = this.o.layout === 'editor' && this.o.frame && this.mode === 'director';
    if (this.canvas && !framed) { this.canvas.style.display = 'none'; this.note.style.display = 'none'; this.frameBox = null; this.head.style.transform = ''; }
    if (this.cap && this.o.layout === 'editor' && !framed) this.cap.style.display = 'none';
    if (this.chatRail) this.chatRail.el.style.display = (this.o.layout === 'export' || framed) && !automaticScreen(this.tiles.get(this.mainId)?.tab) ? '' : 'none';
    this.host.classList.toggle('st-framed', !!framed);
    const side = this.besideShown ? Math.round(W * .36) : this.terminals.beside ? Math.round(W * .42) : 0;
    this.chatPlaced = false;
    this.terminals.clear();
    if (this.view && this.mode !== 'task') { this.view.remove(); this.view = null; }
    if (this.view) this.view.layout(W, H);
    else if (this.o.layout === 'export') this.layoutExport(W, H, now);
    else if (this.mode === 'grid') this.layoutGrid(W, H);
    else this.layoutDirector(W - side, H, now);
    if (side && !this.besideShown) this.terminals.placeBeside(W - side, side, H);
    else if (side) this.placeBeside(W - side, side, H);
    if (this.task && !this.chatPlaced) {
      const box = framed && this.frameBox;
      if (box) this.task.place(box.x, box.y, box.w, box.h);
      else this.task.place(0, 0, W, this.stripRect?.y || H);
    }
    for (const t of this.tiles.values()) {
      t.el.classList.toggle('is-hidden', !t.visible);
      t.el.tabIndex = t.visible && t.role !== 'main' ? 0 : -1;
    }
    void m;
  }

  place(tile, x, y, w, h, role) {
    tile.visible = true;
    tile.role = role;
    const tf = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    tile.el.style.setProperty('--tf', tf);
    tile.el.style.transform = tf;
    tile.el.style.width = Math.round(w) + 'px';
    tile.el.style.height = Math.round(h) + 'px';
    tile.boxH = Math.round(h);
    tile.el.classList.toggle('is-main', role === 'main');
    tile.el.classList.toggle('is-thumb', role === 'thumb');
    tile.el.classList.toggle('is-grid', role === 'grid');
    tile.transformKey = null;
  }

  placeChat(x, y, w, h) {
    this.chatPlaced = true;
    this.task.place(Math.round(x), Math.round(y), Math.round(w), Math.round(h), true);
  }
  placeBeside(x, w, H) {
    const pad = H < 760 ? 12 : 20;
    if (this.task) return this.placeChat(x, pad, w - pad, H - pad * 2);
    const tile = this.tiles.get(this.talk.tabId), fr = this.frameRectFor(tile, w - pad, H - pad * 2 - 26);
    this.place(tile, x + (w - pad - fr.w) / 2, (H - fr.h - 26) / 2, fr.w, fr.h + 26, 'grid');
    tile.hot = true;
    this.priority = [this.mainId, this.talk.tabId, ...this.priority.filter(id => id !== this.mainId)];
  }

  frameRectFor(tile, availW, availH) {
    const s = sizeAt(tile.tab, this.T);
    const k = Math.min(availW / s.w, availH / s.h);
    return { w: s.w * k, h: s.h * k };
  }

  layoutDirector(W, H, now) {
    const m = this.besideShown ? { ...this.model, tabs: this.model.tabs.filter(t => t.tabId !== this.talk.tabId) } : this.model;
    const tight = H < 760;
    const pad = tight ? 12 : 20, gap = tight ? 8 : 12;
    const main = this.tiles.get(this.mainId) || this.tiles.get(m.tabs[0].tabId);
    const hasStrip = m.tabs.length > 1 && this.o.showStrip;
    const others = hasStrip && this.strip.open;
    // One card height for every strip item (thumbnail, card, idle chip): CAP px of caption under a frame.
    const th = this.stripTh = Math.round(this.strip.h != null ? Math.max(STRIP.min, Math.min(STRIP.max, this.strip.h)) : Math.max(STRIP.min, Math.min(STRIP.def, H * 0.1)));
    const tw = Math.round((th - STRIP.cap) * 16 / 9), labelH = 18;
    const barH = this.stripBar ? STRIP.bar : 0;
    const stripH = others ? th + labelH + barH : hasStrip ? barH : 0;
    const headH = tight ? 32 : 36;
    if (this.o.frame) this.layoutFrame(main, pad, pad, W - pad * 2, H - pad * 2 - (stripH ? stripH + gap : 0));
    else {
      const availW = W - pad * 2, availH = H - pad * 2 - headH - (stripH ? stripH + gap : 0);
      const fr = this.frameRectFor(main, availW, Math.max(120, availH));
      const fx = pad + (availW - fr.w) / 2, fy = pad + headH + Math.max(0, (availH - fr.h) / 2);
      this.place(main, fx, fy, fr.w, fr.h, 'main');
      this.headRect = { x: fx, y: fy - headH + 2, w: fr.w };
      Object.assign(this.head.style, { left: fx + 'px', top: (fy - headH + 2) + 'px', width: fr.w + 'px', display: 'flex' });
    }
    if (this.cutFrom != null && this.cutFrom !== main.tab.tabId && now - this.cutAt < 50) {
      main.el.classList.remove('is-entering'); void main.el.offsetWidth; main.el.classList.add('is-entering');
      setTimeout(() => main.el.classList.remove('is-entering'), 260);
      this.head.classList.remove('swap'); void this.head.offsetWidth; this.head.classList.add('swap');
    }
    const priority = [main.tab.tabId];
    if (hasStrip) this.placeStripBar(others ? H - pad - th - labelH - barH : H - pad - barH, W, pad);
    else this.placeStripBar(null);
    if (!others) this.stripRect = null;
    if (others) {
      const order = stripOrder(m, this.T, main.tab.tabId);
      const y = H - pad - th;
      const items = [];
      let x = 0;
      const thumbWidth = (tab) => this.sourceType(tab) ? Math.max(tw, 132) : tw;
      const addThumb = (tab, idle = false) => {
        const w = thumbWidth(tab);
        items.push({ kind: 'tile', tab, x, w, idle });
        x += w + 10;
      };
      for (const g of order.groups) {
        const tab = g.tabs[0];
        items.push({ kind: 'label', site: g.site, tab, x, w: thumbWidth(tab) });
        for (const t of g.tabs) addThumb(t);
        x += 14;
      }
      if (order.idle.length) {
        items.push({ kind: 'idle', x, count: m.tabs.filter((t) => t.idle).length, tabs: order.idle });
        x += tw + 10;
        if (this.idleOpen) for (const t of order.idle) addThumb(t, true);
      }
      const contentW = x - 10;
      const viewW = W - pad * 2;
      this.stripMax = Math.max(0, contentW - viewW);
      this.stripX = Math.min(this.stripMax, Math.max(0, this.stripX));
      const x0 = pad - this.stripX;
      let hot = 0;
      for (const it of items) {
        const sx = x0 + it.x;
        const onScreen = sx + (it.w || tw) > 0 && sx < W;
        if (it.kind === 'label') {
          if (!onScreen) continue;
          const l = document.createElement('div');
          l.className = 'st-strip-label';
          l.innerHTML = faviconHtml(it.tab) + `<span class="nm">${this.o.textHtml(it.site)}</span>`;
          Object.assign(l.style, { left: Math.max(pad, sx) + 'px', top: (y - labelH) + 'px', maxWidth: it.w + 'px' });
          this.chrome.appendChild(l);
        } else if (it.kind === 'idle') {
          const b = document.createElement('button');
          b.className = 'st-idle';
          b.setAttribute('aria-expanded', String(this.idleOpen));
          b.innerHTML = `<span class="st-idle-box"><b>Idle tabs · ${it.count}</b><span class="favs">${it.tabs.slice(0, 6).map((t) => faviconHtml(t)).join('')}</span></span><span class="st-idle-cap">${this.idleOpen ? 'Hide idle tabs' : 'No interaction'}</span>`;
          Object.assign(b.style, { left: sx + 'px', top: y + 'px', width: tw + 'px', height: th + 'px', '--cap': STRIP.cap + 'px' });
          b.onclick = () => this.toggleIdle();
          this.chrome.appendChild(b);
        } else {
          const tile = this.tiles.get(it.tab.tabId);
          if (!onScreen) continue;
          this.place(tile, sx, y, it.w, th, 'thumb');
          if (!it.idle && hot < POOL.live - 1) { tile.hot = true; hot++; }
          priority.push(tile.tab.tabId);
        }
      }
      if (this.stripX > 0) this.addScroll('l', pad - 6, y + (th - STRIP.cap) / 2 - 14, -1);
      if (this.stripX < this.stripMax) this.addScroll('r', W - pad - 22, y + (th - STRIP.cap) / 2 - 14, 1);
      this.stripRect = { y: y - labelH, h: th + labelH };
    }
    this.priority = priority;
  }

  // The export composition, scaled into the area (ax, ay, aw, ah) with a line of text under it: the canvas (the
  // video's backdrop), the site header, the main page and the captions bar at the export's own sizes times scale.
  layoutFrame(main, ax, ay, aw, ah) {
    const NOTE = 26;
    const f = FRAME_FORMATS[this.o.frame.format];
    const vertical = this.o.frame.format === '9x16';
    const box = fitFrame(this.o.frame.format, aw, Math.max(60, ah - NOTE));
    const s = box.scale, cx = ax + box.x, cy = ay + Math.max(0, box.y);
    const rail = this.chatRail && !automaticScreen(main.tab);
    const g = exportFrameLayout(f.W, f.H, { plain: this.o.plain, vertical, captions: !!this.cap, unit: f.unit, src: sizeAt(main.tab, this.T), room: rail ? ChatRail.room(f.W, f.H, vertical) : null });
    Object.assign(this.canvas.style, { left: cx + 'px', top: cy + 'px', width: box.w + 'px', height: box.h + 'px', display: 'block' });
    this.place(main, cx + g.frame.x * s, cy + g.frame.y * s, g.frame.w * s, g.frame.h * s, 'main');
    this.frameUnit = f.unit * s;
    this.headTop = cy + g.headTop * s;
    this.headRect = { x: cx + g.frame.x * s, y: this.headTop, w: g.frame.w * s };
    Object.assign(this.head.style, { left: this.headRect.x + 'px', top: (this.headTop + (vertical ? main.band || 0 : 0)) + 'px', width: g.frame.w + 'px', display: 'flex', transform: `scale(${s})` });
    this.host.style.setProperty('--fs', s);
    if (this.cap) {
      Object.assign(this.cap.style, { display: '', left: cx + 'px', right: 'auto', width: box.w + 'px', top: (cy + box.h - g.capH * s) + 'px', bottom: 'auto', height: g.capH * s + 'px', fontSize: g.capFont * s + 'px' });
    }
    if (rail) this.chatRail.place(cx + g.rail.x * s, cy + g.rail.y * s, g.rail.w * s, g.rail.h * s, f.W * s, vertical);
    Object.assign(this.note.style, { left: ax + 'px', width: aw + 'px', top: (cy + box.h + 6) + 'px', display: 'block' });
    this.frameBox = { x: cx, y: cy, w: box.w, h: box.h, scale: s };
  }

  addScroll(side, x, y, dir) {
    const f = document.createElement('div');
    f.className = 'st-fade ' + side;
    Object.assign(f.style, { left: (side === 'l' ? 0 : x + 22 + 6 - 36) + 'px', top: (y - 30) + 'px', height: '120px' });
    this.chrome.appendChild(f);
    const b = document.createElement('button');
    b.className = 'st-scroll';
    b.setAttribute('aria-label', dir < 0 ? 'Scroll tabs left' : 'Scroll tabs right');
    b.innerHTML = icon(dir < 0 ? 'chevron-left' : 'chevron-right', 16);
    Object.assign(b.style, { left: x + 'px', top: y + 'px' });
    b.onclick = () => { this.stripX += dir * 560; this.layoutDirty = true; };
    this.chrome.appendChild(b);
  }

  wheel(e) {
    if (this.mode !== 'director' || !this.stripRect || this.o.layout === 'export') return;
    const r = this.host.getBoundingClientRect();
    const y = e.clientY - r.top;
    if (y < this.stripRect.y || y > this.stripRect.y + this.stripRect.h) return;
    e.preventDefault();
    this.stripX += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    this.layoutDirty = true;
  }

  gridTabs() {
    const { first, tabs } = this.chatFirst();
    const active = [...first, ...tabs.filter((t) => !t.idle), ...this.terminals.lanes];
    const idle = tabs.filter((t) => t.idle);
    return { list: this.idleOpen ? active.concat(idle) : active, idle };
  }

  // The chat is Grid's first tile: its page, or the drawn view.
  chatFirst() {
    const page = this.talk?.picture === 'page' && this.model.tabs.find(t => t.tabId === this.talk.tabId);
    return { first: page ? [page] : this.task ? [DRAWN_CHAT] : [], tabs: this.model.tabs.filter(t => t !== page) };
  }

  gridShape(W, n) {
    if (n <= 1) return [1, 1];
    if (n <= 2) return [2, 1];
    if (n <= 4) return [2, 2];
    if (n <= 6) return [3, 2];
    return W >= 1680 ? [4, 3] : [3, 3];
  }

  layoutGrid(W, H) {
    this.placeStripBar(null);
    const { list, idle } = this.gridTabs();
    const pad = 20, gap = 16, pagerH = 36;
    const [cols, rows] = this.gridShape(W, list.length || 1);
    const per = cols * rows;
    const pages = Math.max(1, Math.ceil(list.length / per));
    this.gridPages = pages;
    this.gridPage = Math.min(this.gridPage, pages - 1);
    const needPager = pages > 1 || idle.length;
    const gh = H - pad * 2 - (needPager ? pagerH : 0);
    const cw = (W - pad * 2 - gap * (cols - 1)) / cols, ch = (gh - gap * (rows - 1)) / rows;
    const slice = list.slice(this.gridPage * per, this.gridPage * per + per);
    const recent = this.model.act[upperBound(this.model.act, this.T) - 1];
    const byRecency = slice.filter(t => !t.drawn && !t.terminal).sort((a, b) => lastAct(b, this.T) - lastAct(a, this.T));
    const hotIds = new Set(byRecency.slice(0, POOL.live).map((t) => t.tabId));
    slice.forEach((t, i) => {
      const c = i % cols, r = Math.floor(i / cols);
      if (t.terminal) return this.terminals.place(t, pad + c * (cw + gap), pad + r * (ch + gap), cw, ch);
      if (t.drawn) return this.placeChat(pad + c * (cw + gap), pad + r * (ch + gap), cw, ch);
      const tile = this.tiles.get(t.tabId);
      const fr = this.frameRectFor(tile, cw, ch - 26);
      this.place(tile, pad + c * (cw + gap) + (cw - fr.w) / 2, pad + r * (ch + gap) + (ch - 26 - fr.h) / 2, fr.w, fr.h + 26, 'grid');
      tile.hot = hotIds.has(t.tabId);
      tile.el.classList.toggle('is-active', !!recent && recent.tabId === t.tabId && this.T - recent.ts < 2500);
    });
    this.priority = byRecency.map((t) => t.tabId);
    this.head.style.display = 'none';
    if (needPager) {
      const p = document.createElement('div');
      p.className = 'st-pager';
      p.innerHTML = (pages > 1 ? `<button class="btn btn-sm btn-icon btn-ghost" data-p="-1" aria-label="Previous page" ${this.gridPage === 0 ? 'disabled' : ''}>${icon('chevron-left', 16)}</button><span class="pg">${this.gridPage + 1} / ${pages}</span><button class="btn btn-sm btn-icon btn-ghost" data-p="1" aria-label="Next page" ${this.gridPage >= pages - 1 ? 'disabled' : ''}>${icon('chevron-right', 16)}</button>` : '')
        + (idle.length ? `<button class="btn btn-sm btn-ghost" data-idle="1" aria-expanded="${this.idleOpen}">${this.idleOpen ? 'Hide' : 'Show'} idle tabs · ${idle.length}</button>` : '');
      Object.assign(p.style, { left: '50%', bottom: (pad - 6) + 'px', transform: 'translateX(-50%)' });
      p.querySelectorAll('[data-p]').forEach((b) => { b.onclick = () => this.setGridPage(this.gridPage + Number(b.dataset.p)); });
      const ib = p.querySelector('[data-idle]'); if (ib) ib.onclick = () => this.toggleIdle();
      this.chrome.appendChild(p);
    }
  }

  // Clean composition for export: header, one main frame (Director) or a grid, optional captions bar.
  layoutExport(W, H, now) {
    const m = this.model;
    const vertical = this.o.format === '9x16';
    const cu = this.o.unit || 1;
    const pad = (vertical ? 48 : 48) * (W / (vertical ? 1080 : 1920));
    const capH = this.cap ? (vertical ? 0.15 * H : 0.11 * H) : 0;
    if (this.cap) {
      this.cap.style.height = capH + 'px';
      this.cap.style.fontSize = (vertical ? 0.034 * W * 1.18 : 0.0165 * W) + 'px';
    }
    // the conversation panel takes its own room: a column on the right (16:9) or a band under the page (9:16)
    const room = this.chatRail && !automaticScreen(this.tiles.get(this.mainId)?.tab) ? ChatRail.room(W, H, vertical) : null;
    const g0 = exportFrameLayout(W, H, { vertical, captions: !!this.cap, unit: cu, room });
    const side = g0.side;
    if (room) this.chatRail.place(g0.rail.x, g0.rail.y, g0.rail.w, g0.rail.h, W, vertical);
    if (this.mode === 'grid' && !vertical) {
      this.head.style.display = 'none';
      const { first, tabs } = this.chatFirst();
      const list = [...first, ...[...tabs.filter(t => !frozenAt(t, this.T)), ...this.terminals.lanes].slice(0, 9)];
      const [cols, rows] = this.gridShape(W - side, list.length || 1);
      const gap = 16 * cu, gh = H - pad * 2 - capH;
      const cw = (W - side - pad * 2 - gap * (cols - 1)) / cols, ch = (gh - gap * (rows - 1)) / rows;
      list.forEach((t, i) => {
        const c = i % cols, r = Math.floor(i / cols);
        if (t.terminal) return this.terminals.place(t, pad + c * (cw + gap), pad + r * (ch + gap), cw, ch);
        if (t.drawn) return this.placeChat(pad + c * (cw + gap), pad + r * (ch + gap), cw, ch);
        const tile = this.tiles.get(t.tabId);
        const fr = this.frameRectFor(tile, cw, ch - 26);
        this.place(tile, pad + c * (cw + gap) + (cw - fr.w) / 2, pad + r * (ch + gap) + (ch - 26 - fr.h) / 2, fr.w, fr.h + 26, 'grid');
      });
      const byRecency = list.filter(t => !t.drawn && !t.terminal).sort((a, b) => lastAct(b, this.T) - lastAct(a, this.T));
      byRecency.slice(0, POOL.live).forEach((t) => { this.tiles.get(t.tabId).hot = true; });
      this.priority = byRecency.map((t) => t.tabId);
      return;
    }
    const main = this.tiles.get(this.mainId) || this.tiles.get(m.tabs[0].tabId);
    const g = exportFrameLayout(W, H, { plain: this.o.plain, vertical, captions: !!this.cap, unit: cu, src: sizeAt(main.tab, this.T), room });
    const { x: fx, y: fy, w: fw } = g.frame;
    this.place(main, fx, fy, fw, g.frame.h, 'main');
    this.headTop = g.headTop;
    Object.assign(this.head.style, { left: fx + 'px', top: (this.headTop + (vertical ? main.band || 0 : 0)) + 'px', width: fw + 'px', display: 'flex' });
    this.head.style.setProperty('--cu', cu);
    if (!this.o.plain && !this.o.monitorTabs?.length && this.cutFrom != null && this.cutFrom !== main.tab.tabId && now - this.cutAt < 50 && !this.o.reduced) {
      main.el.classList.remove('is-entering'); void main.el.offsetWidth; main.el.classList.add('is-entering');
      this.head.classList.remove('swap'); void this.head.offsetWidth; this.head.classList.add('swap');
    }
    this.priority = [main.tab.tabId];
  }

  // ---------- rendering ----------
  planFor(tile) {
    const key = tile.tab.tabId;
    const W = tile.screen.clientWidth || 16, H = tile.screen.clientHeight || 9;
    const aspect = Math.round((W / H) * 50) / 50;
    let p = this.plans.get(key);
    if (!p || p.aspect !== aspect) {
      const tab = tile.tab;
      const acts = [];
      for (const c of tab.clicks) {
        if (c.x == null || c.frames) continue; // the plan is made before the page, and so the frame's place, is there
        const s = sizeAt(tab, c.ts);
        const roi = roiFor(tab, c.ts, c.x, c.y, 1000);
        acts.push({ ts: c.ts, x: c.x, y: c.y, w: s.w, h: s.h, roi });
        const g = grownRoiAfter(tab, c.ts, roi);
        if (g) acts.push({ ts: g.ts, x: c.x, y: c.y, w: s.w, h: s.h, roi: { x: g.x, y: g.y, w: g.w, h: g.h } });
      }
      const track = this.trackFor(tile);
      for (const sp of this.typing.get(key) || []) {
        const pos = sampleTrack(track, sp.t0, p => p.frames ? null : p);
        if (pos) { const s = sizeAt(tab, sp.t0); acts.push({ ts: sp.t0, x: pos.x, y: pos.y, w: s.w, h: s.h, roi: roiFor(tab, sp.t0, null, null, 10000) }); }
      }
      acts.sort((a, b) => a.ts - b.ts);
      p = cameraPlan(acts, { speed: this.o.speed, vertical: this.o.format === '9x16', aspect });
      p.aspect = aspect;
      this.plans.set(key, p);
    }
    return p;
  }

  trackFor(tile) {
    if (!tile.track) tile.track = buildTrack(tile.tab.events);
    return tile.track;
  }

  portraitFor(tile) {
    const clip = this.pageClip;
    if (!tile.portrait || tile.portrait.clip !== clip) {
      const bounds = portraitBounds(tile.tab, clip || {}, (tab, checks, include) =>
        measurePortrait(tab, checks, include, defaultCreateReplayer), this.pageRange, this.model.videoEventActivity);
      tile.portrait = { clip, bounds };
    }
    return tile.portrait.bounds;
  }

  // The tabs' own video. A clean export makes each tab's video a file of its own, so there only its Task films have it here.
  get pictures() { return this.o.pictures && (!this.o.pictures.task || this.taskLane) ? this.o.pictures : null; }

  // Whether a tab's own video has a picture at T that may be shown.
  filmed(tab, T) {
    const part = this.pictures?.shown(tab.tabId) && partAt(this.videoOf(tab), T);
    return !!part && part.kind !== 'gap';
  }
  // A tab's own video without the pages the person excluded, and without the last picture of one after the tab left it.
  videoOf(tab) {
    const { video, navs = [] } = tab, patterns = globalThis.ABX?.privacy?.effectivePatterns;
    if (!video || !patterns) return video;
    const key = [this.o.settings, this.model.session?.settings].map(s => s ? patterns(s).join('\n') : '').join('\n\n');
    let cut = cuts.get(tab);
    if (cut?.key !== key || cut.of !== video) cuts.set(tab, cut = { key, of: video, video: withoutPages(video, navs.map(n => n.ts), T => urlAt(tab, T), url => this.excluded(url)) });
    return cut.video;
  }
  excluded(url) {
    const by = globalThis.ABX?.privacy?.excludedBy;
    return !!url && !!(by?.(url, this.o.settings) || by?.(url, this.model.session?.settings));
  }

  // What a tile shows of its rebuilt page as it was last drawn for T: the page, the one before that still stands, or nothing.
  rebuilt(tile, T) {
    const { classList } = tile.veil;
    if (tile.cam.style.visibility === 'hidden' || classList.contains('show') && !classList.contains('dim') && !classList.contains('partial')) return null;
    return !tile.pages || pageAt(tile, T) ? 'page' : 'held';
  }

  // How long from T a tab has nothing to show of its page, looking max ms ahead: 0 when it has, Infinity when it stays so.
  emptyFor(tile, T, max) {
    const { tab } = tile;
    if (tab.kind === 'screen') return 0;
    for (let t = T; t <= T + max; t += 50) {
      if (this.filmed(tab, t) || (!tile.pages || pageAt(tile, t)) && !NOT_THERE.has(veilAt(this.model, tab, t)?.kind)) return t - T;
    }
    return Infinity;
  }

  renderTile(tile, T, dt, now) {
    const tab = tile.tab;
    if (!tile.visible) return;
    // its own video goes on while the rebuilt page is not there yet
    const film = this.filmed(tab, T);
    if (tile.pages && !(film && tile.site?.url && !pageAt(tile, T))) this.renderSite(tile, T);
    const missing = !film && tile.site?.url === '';
    // until the next page is there, the rebuilt page under the video can still be the one the person excluded
    const alone = film && !!tile.pages && this.videoOf(tab) !== tab.video && !this.pageReady(tile, T);
    const hides = missing || alone ? 'hidden' : '';
    if (tile.cam.style.visibility !== hides) tile.cam.style.visibility = hides;
    const address = tile.site ? shortUrl(tile.site.url) : shortUrl(urlAt(tab, T));
    if (tile.urlEl) {
      const u = (tile.role === 'thumb' && !tile.site) || this.view ? titleAt(tab, T) || address : address;
      const k = this.textGen + '|' + u;
      if (k !== tile.urlText) { tile.urlEl.innerHTML = this.o.textHtml(u); tile.urlText = k; }
    }
    let v = missing ? { kind: 'missing', reason: tile.site.loading && tile.site.name } : veilAt(this.model, tab, T);
    if (film && NOT_THERE.has(v?.kind)) v = null;
    const held = v?.kind === 'covered';
    const partial = held || (this.o.layout === 'editor' && v?.kind === 'gap' && v.reason === 'not_attached' && savedChangesDuringGap(tile, T));
    const vk = partial && !held ? 'partial' : v ? v.kind + (v.at || '') + (v.reason || '') + (missing ? this.textGen : '') : '';
    if (vk !== tile.veilKey) {
      tile.veilKey = vk;
      let html = '', badge = '';
      if (v) {
        if (v.kind === 'before') html = `Opens at ${fmtClock(v.at)}`;
        else if (v.kind === 'closed') html = 'Tab closed';
        else if (v.kind === 'frozen') { html = `${icon('snowflake', 16)}<span>Frozen by browser</span>`; badge = `${icon('snowflake', 16)}Frozen`; }
        else if (v.kind === 'discarded') { html = `${icon('snowflake', 16)}<span>Discarded by browser</span>`; badge = 'Discarded'; }
        else if (held) html = `${icon('snowflake', 16)}<span>${COVERED_LABEL}</span>`;
        else if (partial) html = 'Gap reported · Showing saved page changes only';
        else if (v.kind === 'gap') html = esc(gapLabel(v.reason));
        else if (v.kind === 'interrupted') html = 'Capture interrupted';
        else if (v.kind === 'missing') html = v.reason ? `<span>Loading ${this.o.textHtml(v.reason)}…</span>` : 'No recorded page at this moment';
      }
      tile.veil.style.background = missing ? 'var(--raised)' : '';
      tile.veil.innerHTML = html;
      tile.veil.classList.toggle('show', !!v);
      tile.veil.classList.toggle('dim', !!v && v.kind === 'idle');
      tile.veil.classList.toggle('partial', partial);
      tile.badge.innerHTML = badge;
      tile.badge.classList.toggle('show', !!badge && tile.role !== 'main');
    }
    const plainTile = missing || (this.view && !tile.hot);
    if (tile.ovl && tile.ovl.el.hidden !== plainTile) tile.ovl.el.hidden = plainTile;
    if (missing) return;
    if (tile.tier === 'card' || !tile.r) {
      const si = upperBound(this.model.steps, T) - 1;
      let last = '';
      for (let i = si; i >= 0 && i > si - 400; i--) { const s = this.model.steps[i]; if (s.tabId === tab.tabId && !isMinorStep(s)) { last = stepText(s); break; } }
      const at = lastAct(tab, T);
      const when = last && at > -Infinity ? ' · ' + fmtClock(at - this.model.start) : '';
      const ck = this.textGen + '|' + last + when;
      if (ck !== tile.cardText) { tile.cardStep.innerHTML = this.o.textHtml(last) + when; tile.cardText = ck; }
      const title = tile.site ? address : titleAt(tab, T) || address;
      const tk = this.textGen + '|' + title;
      if (tk !== tile.cardTitleKey) { tile.cardTitle.innerHTML = this.o.textHtml(title); tile.cardTitleKey = tk; }
      return;
    }
    const size = { w: tile.vw, h: tile.vh };
    const useCam = this.o.camera && !this.o.reduced && tile.role === 'main' && tab.kind !== 'screen';
    const manual = tile.role === 'main' && tab.kind !== 'screen' && this.o.cutZoom?.(T, size);
    const cam = this.o.plain ? null : manual || (useCam ? evalCamera(this.planFor(tile), T) : null);
    const cover = !this.o.plain && this.o.format === '9x16' && tile.role === 'main' && !automaticScreen(tab);
    const W = tile.screen.clientWidth || 1;
    const slot = this.view && this.view.transform(tile, W, tile.screen.clientHeight || 1, size, T);
    // 9:16: the transform is computed for the whole placed box, whatever the card currently shows of it
    const boxH = cover ? (tile.boxH || tile.screen.clientHeight || 1) : (tile.screen.clientHeight || 1);
    // 9:16 with the camera: the plan already holds the portrait framing (fit-relative zoom, cover crop at rest)
    let vt = cover && !cam ? coverTransform(W, boxH, size.w, size.h, null) : slot || viewTransform(W, boxH, size.w, size.h, cam);
    if (cover && !cam && !this.o.camera && tab.kind !== 'screen' && size.w * vt.s > W) {
      const bounds = this.portraitFor(tile);
      if (bounds) vt = portraitTransform(W, boxH, size.w, size.h, bounds);
    }
    // 9:16 with a wide page: the card shrinks to the page's rendered height, centred, so no white band shows.
    const band = cover && size.h * vt.s < boxH - 1 ? Math.ceil((boxH - size.h * vt.s) / 2) : 0;
    if (band !== (tile.band || 0)) {
      tile.band = band;
      tile.frame.style.top = band ? band + 'px' : '';
      tile.frame.style.bottom = band ? band + 'px' : '';
      if (cover && this.headTop != null) this.head.style.top = (this.headTop + band) + 'px';
    }
    if (band) vt = { s: vt.s, tx: vt.tx, ty: vt.ty - band };
    const H = boxH - 2 * band;
    const key = `${vt.s.toFixed(4)}:${vt.tx.toFixed(1)}:${vt.ty.toFixed(1)}`;
    if (key !== tile.transformKey) { tile.cam.style.transform = `translate(${vt.tx}px, ${vt.ty}px) scale(${vt.s})`; tile.transformKey = key; }
    if (this.pictures && (!this.view || tile.hot)) renderTabPicture(tile, T, { ...this.pictures, video: this.videoOf(tab), alone, barred: at => this.excluded(urlAt(tab, at)) });
    else if (tile.picture) dropTabPicture(tile);
    if (!tile.ovl || (this.view && !tile.hot)) return;
    const unit = tile.role === 'main' && this.frameBox ? this.frameUnit : (this.o.unit || 1) * (tile.role === 'main' ? 1 : Math.max(0.55, Math.min(0.85, W / 900)));
    const map = (p) => ({ x: vt.tx + p.x * vt.s, y: vt.ty + p.y * vt.s });
    const place = (p) => placeOnPage(tile, p);
    const T0 = T;
    const raw = T0 >= tab.start ? sampleTrack(this.trackFor(tile), T0, place) : null;
    if (this.o.plain) return tile.ovl.render({ cursor: !this.o.clean && raw && map(raw), unit: vt.s * 0.65, trail: false, ripples: [], bounds: { w: W, h: H }, now });
    let cursor = null;
    if (raw) {
      const target = map(raw);
      if (tile.spring.x == null || Math.hypot(tile.spring.x - target.x, tile.spring.y - target.y) > Math.max(W, H) * 0.6) tile.spring.snap(target);
      else tile.spring.step(target, dt);
      cursor = { x: tile.spring.x, y: tile.spring.y };
    }
    const speed = this.o.speed;
    const since = tile.site?.since ?? -Infinity;
    const ripples = rippleAt(tab.clicks, T0, speed).filter(c => c.ts >= since).map((c) => ({ at: place(c), u: c.u })).filter(c => c.at).map((c) => ({ ...map(c.at), u: c.u }));
    let bubble = null;
    const b = bubbleAt(this.bubbles.get(tab.tabId), T0, speed);
    if (b && b.ts >= since) {
      const spot = place(b), anchor = spot ? map(spot) : cursor;
      let target = null;
      if (b.id != null) {
        try {
          const node = tile.r && tile.r.getMirror && tile.r.getMirror().getNode(b.id);
          if (node && node.getBoundingClientRect) { const rr = node.getBoundingClientRect(); if (rr.width && rr.height) target = { x: vt.tx + rr.left * vt.s, y: vt.ty + rr.top * vt.s, w: rr.width * vt.s, h: rr.height * vt.s }; }
        } catch (e) { /* */ }
      }
      if (anchor) bubble = { x: anchor.x, y: anchor.y, alpha: b.alpha, key: this.textGen + ':' + b.key, html: this.o.textHtml(b.text), target };
    }
    let typing = null;
    const spans = this.typing.get(tab.tabId) || [];
    for (let i = spans.length - 1; i >= 0; i--) {
      const s = spans[i];
      if (s.t0 < since) break;
      if (s.t0 > T0) continue;
      if (T0 <= s.t1) {
        let rect = null;
        try {
          const node = tile.r.getMirror && tile.r.getMirror().getNode(s.id);
          if (node && node.getBoundingClientRect) { const rr = node.getBoundingClientRect(); if (rr.width) rect = { x: vt.tx + rr.left * vt.s, y: vt.ty + rr.top * vt.s, w: rr.width * vt.s, h: rr.height * vt.s }; }
        } catch (e) { /* */ }
        if (!rect && cursor) rect = { x: cursor.x - 10, y: cursor.y - 10, w: 20, h: 20 };
        if (rect && !(bubble && bubble.alpha > 0.5 && b && Math.abs(b.ts - s.t0) < 300)) typing = { ...rect, text: s.label, html: this.o.textHtml(s.label), key: this.textGen + ':' + s.t0 + ':' + s.id, alpha: Math.min(1, (s.t1 - T0) / (160 * Math.max(1, speed))) };
      }
      break;
    }
    const busy = bubble ? (r) => pageContentUnder(tile, vt, r) : null;
    // the trail: where the recorded pointer was just before T (recording time, so a frame-stepped export draws the
    // same trail as playback and a cut or a jump leaves no marks behind), moved with the drawn cursor
    let trail = null;
    if (this.o.trail && cursor && !this.o.reduced) {
      const track = this.trackFor(tile), here = map(raw), step = TRAIL_STEP_MS * Math.max(1, speed);
      trail = [];
      for (let i = 1; i <= TRAIL_POINTS; i++) {
        const t = T0 - i * step;
        const p = t >= Math.max(tab.start, since) ? sampleTrack(track, t, place) : null;
        if (!p) break;
        const q = map(p);
        trail.push({ x: q.x - here.x + cursor.x, y: q.y - here.y + cursor.y });
      }
    }
    tile.ovl.render({ cursor, unit, trail, ripples, bubble, typing, busy, bounds: { w: W, h: H }, reduced: this.o.reduced, now });
  }

  renderHead(tile, T) {
    if (!tile) return;
    const site = tile.site || tile.tab;
    const url = tile.site?.url ?? urlAt(tile.tab, T);
    const type = this.sourceType(tile.tab);
    const pin = this.pinned != null && this.o.layout !== 'export' ? `<span class="badge pin">${icon('pin', 16)}Pinned</span>` : '';
    // Screen video is stored and shown as recorded: say so where it plays (blur boxes are added by hand).
    const raw = tile.tab.kind === 'screen' && type ? `<span class="badge badge-screen" title="Screen and app video is not blurred automatically. Press X to draw boxes that cover parts of it in replay and exports; the stored video keeps the original.">not auto-blurred</span>` : '';
    const tool = this.task?.model.chat[this.taskTool];
    const chat = this.talk && this.o.onChat && this.o.layout === 'editor' && !this.o.frame && this.model.tabs.some(t => t.tabId !== this.talk.tabId)
      ? `<button type="button" class="btn btn-sm btn-ghost st-chat" aria-pressed="${this.beside}">${icon('message-square', 16)}${this.beside ? 'Hide chat' : 'Chat beside'}</button>` : '';
    const shell = this.terminals.button();
    const key = this.textGen + '|' + tile.tab.tabId + '|' + url + '|' + site.name + '|' + pin + raw + chat + shell + '|' + this.taskTool;
    if (key === this.headKey) return;
    this.headKey = key;
    this.head.classList.toggle('has-source-type', !!type);
    this.head.innerHTML = `${faviconHtml(site)}${type ? `<span class="source-type">${type}</span>` : ''}<span class="nm">${this.o.textHtml(site.name)}</span><span class="url">${this.o.textHtml(tool ? hidePaths(tool.text) : shortUrl(url))}</span>${raw}${pin}${chat}${shell}`;
  }

  renderCaptions(T) {
    const steps = this.model.steps;
    const focus = this.mode === 'director' ? this.mainId : null;
    let i = upperBound(steps, T) - 1;
    // a scroll says nothing new ("Scrolled the page" stood under half of a film): the step before it keeps the bar
    while (i >= 0 && (isMinorStep(steps[i]) || steps[i].kind === 'scroll' || (focus != null && steps[i].tabId !== focus))) i--;
    let s = i >= 0 ? steps[i] : null;
    const k = Math.max(1, (this.o.speed || 1) / 4);
    const switched = focus != null && this.cutFrom != null && this.cutT != null && this.cutT <= T && (!s || s.ts < this.cutT - 2500 * k);
    if (switched) s = null;
    const focusTab = focus != null ? this.model.tabs.find((t) => t.tabId === focus) : null;
    const site = this.tiles?.get(s?.tabId ?? focus)?.site;
    if (site?.url === '' || s?.ts < site?.since) s = null;
    const key = (switched ? 'switch:' + focus : s ? `${s.tabId}:${i}:${s.ts}` : 'none') + '|' + (site?.url ?? '');
    if (key === this.capKey) return;
    this.capKey = key;
    const n = s ? steps.slice(0, i + 1).filter((x) => !isMinorStep(x)).length : 0;
    const tab = s ? this.model.tabs.find((t) => t.tabId === s.tabId) : focusTab;
    this.cap.querySelector('.cap-n').textContent = s ? String(n) : '';
    this.cap.querySelector('.cap-n').style.visibility = s ? 'visible' : 'hidden';
    const tEl = this.cap.querySelector('.cap-t');
    tEl.innerHTML = s ? this.o.textHtml(stepText(s)) : '';
    this.cap.querySelector('.cap-s').innerHTML = this.o.format === '9x16' || site?.url === '' ? '' : (tab ? this.o.textHtml(site?.name ?? tab.name) : '');
  }
}

// Offset (from the tab's first event) of the last full snapshot at or before off.
const snapshotOffsets = new WeakMap();
function snapshotBefore(tab, off) {
  let fs = snapshotOffsets.get(tab);
  if (!fs) { fs = tab.events.filter((e) => e.type === 2).map((e) => e.timestamp - tab.start); snapshotOffsets.set(tab, fs); }
  let best = null;
  for (const x of fs) { if (x <= off) best = x; else break; }
  return best;
}

// Where to split a page build at off into two steps (the snapshot, then the events), or null when one step is cheap.
export function buildSplit(tab, off) {
  const from = snapshotBefore(tab, off);
  return from != null && eventsBetween(tab, from, off) > POOL.catchUpEvents ? from + 1 : null;
}

function eventsBetween(tab, a, b) {
  const ev = tab.events, t0 = tab.start;
  const idx = (off) => { let lo = 0, hi = ev.length; while (lo < hi) { const m = (lo + hi) >> 1; if (ev[m].timestamp - t0 <= off) lo = m + 1; else hi = m; } return lo; };
  return idx(b) - idx(a);
}

function currentTime(r) {
  try { const t = r.getCurrentTime(); return Number.isFinite(t) ? t : null; } catch (e) { return null; }
}

export function titleAt(tab, T) {
  for (let i = upperBound(tab.navs, T) - 1; i >= 0; i--) if (tab.navs[i].title) return tab.navs[i].title;
  return tab.title || '';
}

function lastAct(tab, T) {
  const a = tab.actTs;
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= T) lo = m + 1; else hi = m; }
  return lo > 0 ? a[lo - 1] : -Infinity;
}

function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// Vertical exports fill the portrait frame ("cover") and follow the action horizontally.
// Share of sample points in a tile-px rect that land on page content (text or a control) in the replay.
const CONTROL = /^(INPUT|TEXTAREA|SELECT|BUTTON|IMG|SVG|CANVAS|VIDEO|LABEL|A)$/;
function pageContentUnder(tile, vt, r) {
  let doc;
  try { doc = tile.r && tile.r.iframe && tile.r.iframe.contentDocument; } catch (e) { return 0; }
  if (!doc) return 0;
  const pts = [[0.12, 0.2], [0.5, 0.2], [0.88, 0.2], [0.12, 0.8], [0.5, 0.8], [0.88, 0.8], [0.3, 0.5], [0.7, 0.5]];
  let n = 0;
  for (const [fx, fy] of pts) {
    const el = doc.elementFromPoint((r.x + r.w * fx - vt.tx) / vt.s, (r.y + r.h * fy - vt.ty) / vt.s);
    if (!el || el === doc.body || el === doc.documentElement) continue;
    if (CONTROL.test(el.tagName.toUpperCase()) || [...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())) n++;
  }
  return n / pts.length;
}

export function coverTransform(W, H, w, h, c) {
  const s0 = Math.max(W / w, H / h) * 0.86;
  const z = c ? Math.max(1, c.z / 1.6) : 1;
  const s = s0 * z;
  const cx = c ? c.cx : w / 2, cy = c ? c.cy : h / 2;
  let tx = W / 2 - cx * s, ty = H / 2 - cy * s;
  if (w * s <= W) tx = (W - w * s) / 2; else tx = Math.min(0, Math.max(W - w * s, tx));
  if (h * s <= H) ty = (H - h * s) / 2; else ty = Math.min(0, Math.max(H - h * s, ty));
  return { s, tx, ty };
}
