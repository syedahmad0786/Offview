// Zoomable multi-lane timeline: favicons per lane, step markers, frozen/gap hatching, idle group,
// range selection (in/out), scrubbing and hover previews. Collapsed, it is a compact scrubber: the ruler and one
// "All tabs" lane with every step; the tab lanes come back on demand (cb.onExpand).
import { esc, fmtTime, fmtTimecode } from './core/format.js';
import { taskLabel, studioOnly, asideDisclosure } from './core/conversation.js';
import { chatLane } from './core/chat-lane.js';
import { actorId, agentLanes } from './core/agent-lanes.js';
import { stepText, isMinorStep, upperBound, DENS_MS } from './core/session.js';
import { ownCommand, terminalLabel, terminalLanes } from './core/terminal.js';
import { icon } from './ui/icons.js';
import { faviconHtml } from './stage/stage.js';
import { failedText, gapLabel } from './core/lane-health.js';
import { COVERED_LABEL } from './core/window-coverage.js';
import { rulerMarks, rulerLabel } from './core/ruler.js';
import { resolveOverlappingGlyphs, GLYPH_GAP_PX } from './core/tick-pack.js';
import { problemRule, problemTypes } from './core/trace-problems.js';
import { changeTitle } from './core/code-changes.js';

// a step marker's button width in px (viewer.css .tl-lane .mk): packing keeps GLYPH_GAP_PX between neighbours
const MK_W = 9;

export class Timeline {
  constructor(els, model, cb) {
    this.e = els; this.m = model; this.cb = cb;
    this.v0 = model.start; this.v1 = model.end;
    this.sel = null;
    this.idleOpen = false;
    this.collapsed = false;
    this.activeTab = null;
    this.problems = [];
    this.T = model.start;
    this.curStep = -1;
    this.indexSteps();
    this.build();
    this.listeners = new AbortController();
    this.bind();
    this.resize = new ResizeObserver(() => { if (!this.listeners.signal.aborted) this.render(); });
    this.resize.observe(this.e.view);
  }

  dispose() {
    this.listeners.abort();
    this.resize.disconnect();
  }

  // Tab titles and step text through the viewer's blur (cb.textHtml / cb.attrText), plain when absent.
  html(t) { return this.cb.textHtml ? this.cb.textHtml(t) : esc(t); }
  attr(t) { return this.cb.attrText ? this.cb.attrText(t) : String(t ?? ''); }

  get span() { return Math.max(1, this.v1 - this.v0); }
  // Read once per drawing: asked for every mark and on every tick, it made the browser lay out the page each time.
  width() { return this.W ||= this.e.view.clientWidth || 1; }
  x(t) { return ((t - this.v0) / this.span) * this.width(); }
  t(x) { return this.v0 + (x / this.width()) * this.span; }
  clampView() {
    const total = this.m.end - this.m.start, min = 2000;
    let span = Math.min(total, Math.max(min, this.v1 - this.v0));
    let v0 = Math.max(this.m.start, Math.min(this.m.end - span, this.v0));
    this.v0 = v0; this.v1 = v0 + span;
  }

  // Progressive open: the full model replaces a one-tab model; a view showing the whole recording keeps doing so.
  setModel(model) {
    const whole = this.v0 <= this.m.start && this.v1 >= this.m.end;
    this.m = model;
    this.indexSteps();
    if (whole) { this.v0 = model.start; this.v1 = model.end; } else this.clampView();
    this.curStep = -1;
    this.build();
  }

  setCollapsed(c) { if (this.collapsed === !!c) return; this.collapsed = !!c; this.build(); }

  selectAgent(id) {
    this.agentId = id;
    for (const label of this.e.labels.querySelectorAll('[data-actor]')) label.setAttribute('aria-pressed', Number(label.dataset.actor) === id);
    for (const lane of this.e.lanes.querySelectorAll('[data-actor]')) lane.classList.toggle('picked', Number(lane.dataset.actor) === id);
  }

  setProblems(list) {
    if (!list.length && !this.problems.length) return;
    this.problems = list;
    this.build();
  }

  reveal(ts) {
    if (ts >= this.v0 && ts <= this.v1) return;
    const span = this.span;
    this.v0 = ts - span / 2;
    this.v1 = this.v0 + span;
    this.clampView();
    this.render();
  }

  indexSteps() {
    this.agents = agentLanes(this.m.traceRows || this.m.chat);
    this.changes = this.m.chat?.filter(m => m.change) || [];
    this.allMarks = [];
    this.tabMarks = new Map();
    this.agentMarks = [];
    this.tabAgentMarks = new Map();
    this.m.steps.forEach((s, i) => {
      if (isMinorStep(s)) return;
      const mark = { ts: s.ts, i, s };
      const agent = s.kind === 'marker';
      (agent ? this.agentMarks : this.allMarks).push(mark);
      const byTab = agent ? this.tabAgentMarks : this.tabMarks;
      const marks = byTab.get(s.tabId) || [];
      marks.push(mark);
      byTab.set(s.tabId, marks);
    });
  }

  // The marks in view, one per `px` pixels (the current step wins its bin).
  thinMarks(marks, W, px) {
    const out = [];
    if (!marks?.length) return out;
    const skip = px * this.span / W;
    const current = marks[upperBound(marks, this.curStep, 'i') - 1];
    for (let j = upperBound(marks, this.v0 - 0.01); j < marks.length;) {
      const first = marks[j];
      if (first.ts > this.v1) break;
      const lastTime = Math.min(this.v1, first.ts + skip - 0.01);
      out.push(current?.i === this.curStep && current.i >= first.i && current.ts <= lastTime ? current : first);
      j = Math.max(j + 1, upperBound(marks, lastTime));
    }
    return out;
  }

  // A lane's step and agent markers, packed (core/tick-pack.js) so no two glyphs overlap; a marker moved off its time
  // keeps the time in its label and in the hover preview. A lane too dense to pack at the fine bin is binned wider.
  markerHtml(lists, W) {
    const fit = Math.floor(W / (MK_W + GLYPH_GAP_PX));
    let px = this.span >= 1800000 ? 12 : 3, shown;
    for (;;) {
      shown = lists.flatMap((marks) => this.thinMarks(marks, W, px));
      if (shown.length <= fit || px >= W) break;
      px = Math.max(px * 2, MK_W + GLYPH_GAP_PX);
    }
    if (!shown.length) return '';
    const xs = shown.map(({ ts }) => (ts - this.v0) * W / this.span);
    const offsets = resolveOverlappingGlyphs(xs.map((x, index) => ({ index, position: (x / W) * 100, widthPx: MK_W })), W);
    let html = '';
    shown.forEach(({ ts, i, s }, n) => {
      const cls = s.kind === 'marker' ? 'agent-marker' : s.kind === 'click' || s.kind === 'select' ? 'click' : (s.kind === 'nav' || s.kind === 'spa') ? 'nav' : '';
      const off = offsets.get(n) || 0;
      html += `<button class="mk ${cls}${i === this.curStep ? ' cur' : ''}${off ? ' moved' : ''}" data-i="${i}" style="left:${xs[n] + off}px" tabindex="-1" aria-label="${esc(this.attr(stepText(s)))} at ${fmtTime(ts - this.m.start)}"></button>`;
    });
    return html;
  }

  rows() {
    // the conversation (core/conversation.js) is its own lane, first, collapsed or not
    const chat = this.agents.length ? this.agents.map(agent => ({ chat: true, agent })) : this.m.chat?.length ? [{ chat: true }] : [];
    if (this.changes.length) chat.push({ changes: true });
    if (this.problems.length) chat.push({ problems: true });
    if (!this.m.tabs.length) return chat;
    const shells = terminalLanes(this.m.terminals).map(terminal => ({ terminal }));
    if (this.collapsed) return [...chat, ...shells, { all: true }];
    // the chat's own page is the first tab lane, whether or not anyone touched it
    const talk = this.chatTab = chatLane(this.m)?.tabId, shown = (t) => !t.idle || t.tabId === talk;
    const active = this.m.tabs.filter(shown).sort((a, b) => Number(b.tabId === talk) - Number(a.tabId === talk)), idle = this.m.tabs.filter((t) => !shown(t));
    const rows = [...chat, ...active.map((t) => ({ tab: t })), ...shells];
    if (idle.length) {
      rows.push({ group: true, tabs: idle });
      if (this.idleOpen) for (const t of idle) rows.push({ tab: t, idle: true });
    }
    return rows;
  }

  build() {
    const rows = this.rows();
    this.e.labels.innerHTML = rows.map((r, i) => r.agent
      ? `<button class="tl-lab chat-row" data-actor="${r.agent.id}" aria-pressed="${this.agentId === r.agent.id}" style="padding-left:${12 + Math.min(r.agent.depth, 4) * 12}px" title="Show ${r.agent.name} in chat and Trace">${icon(r.agent.parentId ? 'list-tree' : 'message-square', 16)}<span class="nm">${r.agent.name}</span></button>`
      : r.chat
      ? `<button class="tl-lab chat-row" title="The conversation between the person and the agent">${icon('message-square', 16)}<span class="nm">${taskLabel(this.m.chat)}</span></button>`
      : r.terminal
      ? `<button class="tl-lab term-row" title="What the agent’s commands printed">${icon('square-terminal', 16)}<span class="nm">${terminalLabel(r.terminal)}</span></button>`
      : r.changes
      ? `<button class="tl-lab change-row" title="Review file changes in Trace">${icon('file-text', 16)}<span class="nm">Code changes</span> ${this.changes.length}</button>`
      : r.problems
      ? `<button class="tl-lab problem-row" title="Review problems in Trace">${icon('triangle-alert', 16)}<span class="nm">Problems</span> ${this.problems.length}</button>`
      : r.all
      ? `<button class="tl-lab all-row" aria-expanded="false" aria-controls="tlBody" title="Show a lane per tab">${icon('chevron-up', 16, 'chev')}<span class="nm">All tabs · ${this.m.tabs.length}</span></button>`
      : r.group
      ? `<button class="tl-lab grp-row" data-row="${i}" aria-expanded="${this.idleOpen}">${icon('chevron-down', 16, 'chev')}<span class="nm">Idle tabs · ${r.tabs.length}</span></button>`
      : `<button class="tl-lab" data-tab="${r.tab.tabId}" title="${esc(this.attr(r.tab.title || r.tab.name))}">${r.tab.tabId === this.chatTab ? icon('message-square', 16) : faviconHtml(r.tab)}<span class="nm">${r.tab.tabId === this.chatTab ? 'Chat page' : this.html(r.tab.name)}</span>${r.tab.life.some(s => s.kind === 'interrupted' || s.reason === 'interrupted' || s.reason === 'damaged') ? icon('triangle-alert', 16) : r.tab.life.some(s => s.kind === 'frozen' || s.kind === 'discarded') ? icon('snowflake', 16) : ''}</button>`).join('');
    this.rowsCache = rows;
    this.render();
  }

  render() {
    this.W = 0;
    const W = this.width();
    if (!W) return;
    const rows = this.rowsCache;
    const vis = (t0, t1) => t1 >= this.v0 && t0 <= this.v1;
    let html = '';
    for (const r of rows) {
      if (r.all) { html += this.allLaneHtml(W); continue; }
      if (r.chat) { html += this.chatLaneHtml(W, r.agent); continue; }
      if (r.terminal) { html += this.terminalLaneHtml(W, r.terminal); continue; }
      if (r.problems || r.changes) { html += this.eventLaneHtml(W, r.changes); continue; }
      const tabs = r.group ? r.tabs : [r.tab];
      let inner = '';
      for (const tab of tabs) {
        for (const s of tab.spans) if (vis(s.t0, s.t1)) {
          const a = Math.max(0, this.x(s.t0)), b = Math.min(W, this.x(s.t1));
          inner += `<div class="span" style="left:${a}px;width:${Math.max(3, b - a)}px"></div>`;
        }
        inner += this.densityHtml(tab, W);
        if (!r.group) for (const s of tab.failed || []) if (vis(s.t0, s.t1)) {
          const a = Math.max(0, this.x(s.t0)), b = Math.min(W, this.x(s.t1));
          inner += `<div class="life gap failed" style="left:${a}px;width:${Math.max(4, b - a)}px" title="${esc(failedText(s))}"></div>`;
        }
        if (!r.group) for (const s of tab.life) if (vis(s.t0, s.t1)) {
          const b = Math.min(W, this.x(s.t1)), a = Math.min(Math.max(0, this.x(s.t0)), b - 4);
          inner += `<div class="life ${s.kind === 'gap' || s.kind === 'interrupted' ? 'gap' : s.kind === 'covered' ? 'covered' : ''}${s.reason === 'blank' ? ' blank' : ''}"${s.reason ? ` data-reason="${esc(s.reason)}"` : ''} style="left:${a}px;width:${Math.max(4, b - a)}px" title="${s.kind === 'interrupted' ? 'Capture interrupted' : s.kind === 'gap' ? gapLabel(s.reason) : s.kind === 'covered' ? COVERED_LABEL : s.kind === 'discarded' ? 'Discarded by browser' : 'Frozen by browser'}"></div>`;
        }
      }
      if (!r.group) inner += this.markerHtml([this.tabMarks.get(r.tab.tabId), this.tabAgentMarks.get(r.tab.tabId)], W);
      const on = !r.group && r.tab.tabId === this.activeTab;
      html += `<div class="tl-lane${r.group ? ' grp-row' : ''}${on ? ' on' : ''}" ${r.group ? '' : `data-tab="${r.tab.tabId}"`}>${inner}</div>`;
    }
    this.e.lanes.innerHTML = html;
    this.cut?.render();
    this.renderRuler();
    this.renderSel();
    this.renderPlayhead();
    this.e.view.setAttribute('aria-valuemax', String(Math.round((this.m.end - this.m.start) / 1000)));
  }

  // Compact scrubber lane: the recording's extent and every step of every tab (the tab on stage highlighted).
  allLaneHtml(W) {
    const a = Math.max(0, this.x(this.m.start)), b = Math.min(W, this.x(this.m.end));
    const inner = `<div class="span" style="left:${a}px;width:${Math.max(3, b - a)}px"></div>` + this.markerHtml([this.allMarks, this.agentMarks], W);
    return `<div class="tl-lane all-row">${inner}</div>`;
  }

  // The Conversation track: a ring per message (the person's in the accent colour, the one in force filled); a click jumps there.
  terminalLaneHtml(W, lane) {
    let html = '';
    for (const t of lane.runs) {
      const end = t.end ?? this.m.end;
      if (end < this.v0 || t.start > this.v1) continue;
      const a = Math.max(0, this.x(t.start)), b = Math.min(W, this.x(end));
      const label = `${fmtTime(Math.max(0, t.start - this.m.start))}: ${this.attr((ownCommand(t.cmd) || t.cmd || 'Command').split('\n')[0].slice(0, 120))}${t.code ? ` (exit ${t.code})` : ''}`;
      html += `<button class="tl-run${t.code ? ' failed' : ''}" data-at="${t.start}" style="left:${a}px;width:${Math.max(4, b - a)}px" tabindex="-1" aria-label="${esc(label)}" title="${esc(label)}"></button>`;
    }
    return `<div class="tl-lane term-row">${html}</div>`;
  }
  chatLaneHtml(W, agent) {
    let html = '', lastX = -Infinity;
    const start = agent?.start ?? agent?.first;
    if (start <= this.v1 && agent.last >= this.v0) {
      const x = Math.max(0, this.x(start));
      html = `<div class="span" style="left:${x}px;width:${Math.max(3, Math.min(W, this.x(agent.last)) - x)}px"></div>`;
    }
    this.m.chat.forEach((m, i) => {
      if (agent && actorId(m) !== agent.id) return;
      if (m.ts < this.v0 || m.ts > this.v1) return;
      const x = (m.ts - this.v0) * W / this.span;
      if (x - lastX < 4 && m.role !== 'person') return;
      lastX = x;
      const label = `${m.role === 'person' ? 'You' : agent?.name || 'Agent'} at ${(agent ? fmtTimecode : fmtTime)(m.ts - this.m.start)}: ${studioOnly(m) ? asideDisclosure(m) : esc(this.attr(m.text.slice(0, 120)))}`;
      html += `<button class="mk chat ${m.role}${m.intent === 'action' ? ' action' : ''}${i === this.curChat ? ' now' : ''}" data-c="${i}" style="left:${x}px" tabindex="-1" aria-label="${label}" title="${label}"></button>`;
    });
    return `<div class="tl-lane chat-row${agent && this.agentId === agent.id ? ' picked' : ''}"${agent ? ` data-actor="${agent.id}"` : ''}>${html}</div>`;
  }

  eventLaneHtml(W, changes) {
    const events = changes ? this.changes : this.problems, name = changes ? 'change' : 'problem';
    const width = 18, slots = Math.max(1, Math.floor(W / (width + GLYPH_GAP_PX)));
    const first = upperBound(events, this.v0 - 0.01), end = upperBound(events, this.v1);
    const groups = [];
    for (let i = first; i < end; i++) {
      const p = events[i], x = this.x(p.ts);
      const bin = end - first > slots ? Math.min(slots - 1, Math.floor(x * slots / W)) : i;
      if (groups.at(-1)?.bin === bin) groups.at(-1).count++;
      else groups.push({ bin, i, p, x, count: 1 });
    }
    const offsets = resolveOverlappingGlyphs(groups.map(({ x, i }) => ({ index: i, position: x / W * 100, widthPx: width })), W);
    const markers = groups.map(({ i, p, x, count }) => {
      const type = changes ? { label: changeTitle(p.change), icon: 'file-text' } : problemTypes[p.kind];
      const description = changes ? this.attr(p.change.file) : problemRule(p);
      const label = esc(`${type.label} at ${fmtTimecode(p.ts - this.m.start)} · ${description}${count > 1 ? ` +${count - 1} more` : ''}`);
      const left = Math.max(0, Math.min(W - width, x + (offsets.get(i) || 0) - width / 2));
      return `<button class="tl-event tl-${name}" type="button" data-${name}="${i}" style="left:${left}px" tabindex="-1" aria-label="${label}" title="${label}">${count > 1 ? count > 99 ? '99+' : count : icon(type.icon, 13)}</button>`;
    });
    return `<div class="tl-lane ${name}-row">${markers.join('')}</div>`;
  }

  // Activity marks inside a lane: runs of equal intensity over 4 px bins (rate of weighted events per second).
  densityHtml(tab, W) {
    const d = tab.dens;
    if (!d || !d.length) return '';
    const every = tab.densityMs || DENS_MS;
    const px = 4, msPerPx = (this.v1 - this.v0) / W, binMs = msPerPx * px;
    let html = '', runX = -1, runL = 0;
    const flush = (x) => { if (runL) html += `<i class="dn l${runL}" style="left:${runX}px;width:${Math.max(2, x - runX - 1)}px"></i>`; };
    for (let x = 0; x < W; x += px) {
      const t0 = this.v0 + x * msPerPx, t1 = t0 + binMs;
      const i0 = Math.max(0, Math.floor((t0 - this.m.start) / every)), i1 = Math.min(d.length, Math.ceil((t1 - this.m.start) / every));
      let v = 0;
      for (let i = i0; i < i1; i++) v += d[i];
      const rate = v / Math.max(every, (i1 - i0) * every) * 1000;
      const l = rate >= 6 ? 3 : rate >= 1.5 ? 2 : rate > 0.05 ? 1 : 0;
      if (l !== runL) { flush(x); runX = x; runL = l; }
    }
    flush(W);
    return html;
  }

  // Labels at least 120 px apart and ticks that subdivide them, at every zoom level (core/ruler.js).
  renderRuler() {
    const W = this.width();
    const { labelMs, labels, ticks } = rulerMarks(this.v0 - this.m.start, this.v1 - this.m.start, (W / this.span) * 1000);
    let html = '';
    for (const t of labels) {
      const x = this.x(this.m.start + t), label = rulerLabel(t, labelMs);
      if (x + 5 + label.length * 7 <= W) html += `<span style="left:${x}px">${label}</span>`;
    }
    for (const t of ticks) html += `<i style="left:${this.x(this.m.start + t)}px"></i>`;
    this.e.ruler.innerHTML = html;
  }

  renderSel() {
    const s = this.sel;
    if (!s) { this.e.sel.hidden = true; return; }
    const a = this.x(s.from), b = this.x(s.to);
    this.e.sel.hidden = false;
    this.e.sel.style.left = a + 'px';
    this.e.sel.style.width = Math.max(2, b - a) + 'px';
  }

  renderPlayhead() {
    const x = this.x(this.T);
    this.e.playhead.style.transform = `translateX(${x}px)`;
    this.e.playhead.style.visibility = x < -2 || x > this.width() + 2 ? 'hidden' : 'visible';
  }

  setTime(T, follow, si) {
    this.T = T;
    if (follow && (T > this.v1 - this.span * 0.04 || T < this.v0) && this.span < this.m.end - this.m.start) {
      const span = this.span; this.v0 = T - span * 0.1; this.v1 = this.v0 + span; this.clampView(); this.render();
    } else this.renderPlayhead();
    this.e.view.setAttribute('aria-valuenow', String(Math.round((T - this.m.start) / 1000)));
    this.e.view.setAttribute('aria-valuetext', fmtTime(T - this.m.start));
    const ci = this.m.chat?.length ? upperBound(this.m.chat, T) - 1 : -1;
    if (ci !== this.curChat) {
      this.curChat = ci;
      this.e.lanes.querySelector('.mk.chat.now')?.classList.remove('now');
      this.e.lanes.querySelector(`.mk.chat[data-c="${ci}"]`)?.classList.add('now');
    }
    if (si !== this.curStep) {
      const prev = this.e.lanes.querySelector('.mk.cur:not(.chat)'); if (prev) prev.classList.remove('cur');
      this.curStep = si;
      const mk = this.e.lanes.querySelector(`.mk[data-i="${si}"]`);
      if (mk) mk.classList.add('cur');
      else if (this.m.steps[si]?.kind === 'marker') this.render();
    }
  }

  setActiveTab(id) {
    if (id === this.activeTab) return;
    this.activeTab = id;
    this.e.lanes.querySelectorAll('.tl-lane').forEach((n) => n.classList.toggle('on', Number(n.dataset.tab) === id));
    this.e.labels.querySelectorAll('.tl-lab[data-tab]').forEach((n) => n.classList.toggle('on', Number(n.dataset.tab) === id));
  }

  zoom(factor, atT = this.T) {
    const span = this.span * factor;
    const f = (atT - this.v0) / this.span;
    this.v0 = atT - f * span; this.v1 = this.v0 + span;
    this.clampView(); this.render();
  }
  fit() { this.v0 = this.m.start; this.v1 = this.m.end; this.render(); }

  setSelection(sel) {
    if (sel && this.m.session?.trim) sel = { from: Math.max(this.m.start, sel.from), to: Math.min(this.m.end, sel.to) };
    // the hold after the recorded end is only played: there is nothing in it to keep, cut or export
    if (sel && this.m.recordedTo != null) sel = { from: sel.from, to: Math.min(this.m.recordedTo, sel.to) };
    if (sel && sel.to - sel.from < 300) sel = null;
    this.sel = sel;
    this.renderSel();
    this.cb.onSelect(sel);
  }

  bind() {
    const view = this.e.view;
    const signal = this.listeners.signal;
    const on = (type, fn, opts) => view.addEventListener(type, fn, { ...opts, signal });
    this.e.labels.addEventListener('click', (e) => {
      const b = e.target.closest('.tl-lab');
      if (!b) return;
      if (b.dataset.actor) this.cb.onAgent(Number(b.dataset.actor));
      else if (b.classList.contains('term-row')) this.cb.onTerminal?.();
      else if (b.classList.contains('chat-row')) this.cb.onChat?.();
      else if (b.classList.contains('problem-row')) this.cb.onProblem?.();
      else if (b.classList.contains('change-row')) this.cb.onChange?.(0);
      else if (b.dataset.tab != null) this.cb.onPin(Number(b.dataset.tab));
      else if (b.classList.contains('grp-row')) { this.idleOpen = !this.idleOpen; this.build(); }
      else if (b.classList.contains('all-row')) this.cb.onExpand?.();
    }, { signal });
    let drag = null;
    const evT = (e) => this.t(e.clientX - view.getBoundingClientRect().left);
    const clampT = (t) => Math.max(this.m.start, Math.min(this.m.end, t));
    on('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('.tl-event')) return;
      const h = e.target.closest('.h');
      const onRuler = e.target.closest('.tl-ruler');
      view.setPointerCapture(e.pointerId);
      if (h && this.sel) { drag = { kind: 'handle', which: h.dataset.h }; return; }
      const mk = e.target.closest('.mk');
      if (mk?.dataset.c != null) {
        const i = Number(mk.dataset.c), m = this.m.chat[i];
        if (this.agents.length && m) this.cb.onAgent(actorId(m), i);
        else if (m) this.cb.onSeek(m.ts, false);
        drag = null;
        return;
      }
      if (mk) { const s = this.m.steps[Number(mk.dataset.i)]; this.cb.onStep(s); drag = null; return; }
      const t = clampT(evT(e));
      if (onRuler || e.shiftKey) { drag = { kind: 'select', from: t, x: e.clientX, click: !!onRuler && !e.shiftKey }; if (!drag.click) this.setSelection(null); return; }
      drag = { kind: 'scrub' };
      this.cb.onSeek(t, true);
    });
    on('click', e => {
      const b = e.target.closest('.tl-event');
      if (b?.dataset.change != null) this.cb.onChange?.(Number(b.dataset.change));
      else if (b) this.cb.onProblem?.(Number(b.dataset.problem));
    });
    on('pointermove', (e) => {
      const t = clampT(evT(e));
      this.hover(e, t);
      if (!drag) return;
      if (drag.kind === 'scrub') this.cb.onSeek(t, true);
      else if (drag.click && Math.abs(e.clientX - drag.x) < 4) return; // a hand is never quite still in a click
      else if (drag.kind === 'select') { drag.click = false; const a = Math.min(drag.from, t), b = Math.max(drag.from, t); this.sel = { from: a, to: b }; this.renderSel(); }
      else if (drag.kind === 'handle') {
        const s = { ...this.sel };
        if (drag.which === 'in') s.from = Math.min(t, s.to - 300); else s.to = Math.max(t, s.from + 300);
        this.sel = s; this.renderSel();
      }
    });
    const end = (e) => {
      if (!drag) return;
      if (drag.click) { if (e.type === 'pointerup') this.cb.onSeek(drag.from, false); drag = null; return; }
      if (drag.kind === 'scrub') this.cb.onSeek(this.T, false);
      if (drag.kind === 'select' || drag.kind === 'handle') this.setSelection(this.sel);
      drag = null;
    };
    on('pointerup', end);
    on('pointercancel', end);
    on('pointerleave', () => { this.e.hover.hidden = true; this.cb.onHover(null); });
    on('wheel', (e) => {
      // Ctrl/⌘ + wheel (and a trackpad pinch) zooms at the pointer, in proportion to the wheel's travel
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const dy = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
        if (dy) this.zoom(Math.min(2, Math.max(0.5, Math.pow(1.0025, dy))), evT(e));
        return;
      }
      const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : (e.shiftKey ? e.deltaY : 0);
      if (!dx || this.span >= this.m.end - this.m.start) return;
      e.preventDefault();
      const dt = (dx / this.width()) * this.span;
      this.v0 += dt; this.v1 += dt; this.clampView(); this.render();
    }, { passive: false });
    on('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); e.stopPropagation();
        const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.altKey ? 100 : e.shiftKey ? 1000 : 5000);
        this.cb.onSeek(clampT(this.T + d), false);
      }
    });
  }

  hover(e, t) {
    if (e.target.closest('.tl-event')) { this.e.hover.hidden = true; this.cb.onHover(null); return; }
    // a step marker previews its own step and time (a packed marker may sit a few px off its time)
    const mk = e.target.closest?.('.mk[data-i]');
    const step = mk ? this.m.steps[Number(mk.dataset.i)] : null;
    if (step) t = step.ts;
    const x = this.x(t);
    this.e.hover.hidden = false;
    this.e.hover.style.transform = `translateX(${x}px)`;
    if (step) { this.cb.onHover({ tabId: step.tabId ?? null, t, step: Number(mk.dataset.i), clientX: e.clientX, laneRect: e.target.closest('.tl-lane, .tl-ruler')?.getBoundingClientRect() }); return; }
    const lane = e.target.closest('.tl-lane[data-tab]');
    this.cb.onHover(lane ? { tabId: Number(lane.dataset.tab), t, clientX: e.clientX, laneRect: lane.getBoundingClientRect() } : { tabId: null, t, clientX: e.clientX, laneRect: e.target.closest('.tl-lane, .tl-ruler')?.getBoundingClientRect() });
  }
}
