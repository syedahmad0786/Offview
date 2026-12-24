// The command output lanes in Studio's stage: a tile each in Grid, one beside the page in Director, and alone in the
// picture of a clean export. The drawing itself is terminal-view.js.
import { terminalLabel, terminalLanes, terminalTab } from '../core/terminal.js';
import { icon } from '../ui/icons.js';
import { resultAt, TerminalView, tookText } from './terminal-view.js';

export class TerminalTiles {
  constructor(stage) {
    this.stage = stage;
    this.shown = false;
    this.lanes = [];
    this.gen = stage.textGen;
    this.mount();
  }

  mount() {
    const { layer, model, o } = this.stage;
    for (const lane of this.lanes) lane.el.remove();
    this.source = model.terminals;
    this.lanes = o.plain && !o.clean ? [] : terminalLanes(model.terminals).map(t => {
      const el = document.createElement('div'), tabId = terminalTab(t.actor), name = terminalLabel(t);
      el.className = 'term-tile is-hidden';
      el.dataset.tab = tabId;
      el.innerHTML = `<div class="term-cap">${icon('square-terminal', 14)}<b></b><span></span></div><div class="term-frame"></div>`;
      el.querySelector('b').textContent = name;
      layer.append(el);
      const view = new TerminalView(el.lastElementChild, model, { actor: t.actor, textHtml: text => this.stage.o.textHtml(text), unfold: o.layout === 'editor' });
      return { terminal: true, tabId, actor: t.actor, name, el, view, state: el.querySelector('.term-cap span'), placed: false };
    });
    this.ready = Promise.all(this.lanes.map(l => l.view.ready)).then(() => { this.stage.layoutDirty = true; });
  }

  alone(id) { return id != null && this.lanes.some(l => l.tabId === id); }
  get beside() { const { stage } = this; return this.shown && !!this.lanes.length && stage.mode === 'director' && stage.o.layout === 'editor' && !stage.o.frame; }
  toggle(on = !this.shown) {
    this.shown = !!on;
    if (this.shown) this.stage.beside = false;
    this.stage.headKey = null;
    this.stage.layoutDirty = true;
  }
  button() {
    const { stage } = this;
    if (!this.lanes.length || stage.o.layout !== 'editor' || stage.o.frame) return '';
    const on = this.beside && !stage.besideShown;
    return `<button type="button" class="btn btn-sm btn-ghost st-term" aria-pressed="${on}">${icon('square-terminal', 16)}${on ? 'Hide commands' : 'Commands beside'}</button>`;
  }

  // When the terminals on screen changed last and change next: playback does not skip over what they print.
  around(T) {
    const on = this.lanes.filter(l => l.placed), prev = on.map(l => l.view.prev(T)).filter(v => v != null), next = on.map(l => l.view.next(T)).filter(v => v != null);
    return { ...(prev.length && { prev: { ts: Math.max(...prev) } }), ...(next.length && { next: { ts: Math.min(...next) } }) };
  }

  clear() { for (const l of this.lanes) l.placed = false; }
  place(lane, x, y, w, h, bare = false) {
    lane.placed = true;
    lane.small = h < 260;
    lane.el.classList.toggle('is-bare', bare);
    Object.assign(lane.el.style, { left: Math.round(x) + 'px', top: Math.round(y) + 'px', width: Math.round(w) + 'px', height: Math.round(h) + 'px' });
    // 80 columns in an exported picture (a letter is .6em wide, the edges take 2em); never under a readable size
    const film = this.stage.o.layout === 'export';
    lane.el.style.setProperty('--term-size', Math.max(12, film ? Math.floor(w / 5) / 10 : Math.min(13, Math.round(w / 44))) + 'px');
    lane.el.style.setProperty('--term-line', film ? '1.25' : '1.54');
  }
  placeBeside(x, w, H) {
    const pad = H < 760 ? 12 : 20, T = this.stage.T;
    // the agent whose command runs, else the one that ran last
    this.at = this.pick(T);
    this.place(this.at, x, pad, w - pad, H - pad * 2);
  }
  pick(T) {
    const running = this.lanes.filter(l => l.view.running(T));
    return (running.length ? running : this.lanes).reduce((a, b) => ((b.view.last(T)?.start ?? -1) > (a.view.last(T)?.start ?? -1) ? b : a));
  }

  // Another agent's commands belong beside the page now: placed in the same frame, so none shows the one before.
  moved(T) { return this.beside && !this.stage.besideShown && this.pick(T) !== this.at; }

  render(T) {
    const { stage } = this;
    this.leave();
    if (stage.model.terminals !== this.source) { this.mount(); stage.layoutDirty = true; }
    if (stage.textGen !== this.gen) { this.gen = stage.textGen; for (const l of this.lanes) l.view.refresh(); }
    for (const l of this.lanes) {
      l.el.classList.toggle('is-hidden', !l.placed);
      if (l.placed) this.draw(l, T);
    }
  }
  draw(l, T) {
    l.view.render(T, { small: l.small });
    const now = l.view.running(T), last = now || l.view.last(T);
    const { state, code, ms } = last ? resultAt(last, T) : {};
    const text = !last ? 'Not started' : (now ? 'Running' : state === 'failed' ? `Exit ${code}` : state === 'done' ? 'Done' : 'Ended')
      + (ms === undefined ? '' : (now ? ' ' : state === 'done' ? ' in ' : ' after ') + tookText(ms, !!now));
    if (l.state.textContent !== text) { l.state.textContent = text; l.state.dataset.state = state || 'none'; }
  }

  // Back to the pages: they are measured in this frame, so they must not still be hidden behind a lane.
  leave() { if (this.single != null) { this.single = null; this.stage.layer.classList.remove('show-term'); this.stage.layoutDirty = true; } }

  // One lane alone in the picture (its file in a clean export).
  frameAlone(id, T) {
    const { stage } = this, lane = this.lanes.find(l => l.tabId === id);
    if (this.single !== id || stage.layoutDirty) {
      this.single = id;
      stage.mainId = null;
      stage.chrome.replaceChildren();
      stage.head.style.display = 'none';
      stage.layer.classList.remove('show-task');
      stage.layer.classList.add('show-term');
      if (stage.task) stage.task.el.hidden = true;
      for (const t of stage.tiles.values()) { t.visible = false; t.role = null; t.el.classList.add('is-hidden'); }
      this.clear();
      for (const l of this.lanes) l.el.classList.toggle('is-hidden', l !== lane);
      this.place(lane, 0, 0, stage.host.clientWidth, stage.host.clientHeight, true);
      stage.layoutDirty = false;
    }
    this.draw(lane, T);
  }
}
