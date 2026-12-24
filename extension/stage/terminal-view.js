// What one agent's commands printed, as a terminal: every command with its output, the newest at the bottom, as it was
// at a moment. Plain HTML; the same words give the same markup, and the page is touched only when the picture changes.
//
//   const view = new TerminalView(parent, model, { actor, textHtml, unfold });   // unfold: a click opens a folded line
//   await view.ready;                 // the saved output is read (render before that shows the commands only)
//   view.render(T, { small });        // small: only the last lines that fit
//   view.next(T)                      // when the picture changes next, or null
//   view.running(T)                   // the command that runs at T, or null
//
// Nothing from after T is shown: no result, no time and no error of a command that still runs.
// Offview's own commands are one folded line without what they printed. The recording keeps all of it.
import { Output } from '../core/terminal-screen.js';
import { ownCommand, TERM_REASONS } from '../core/terminal.js';

const SHOWN = 120;    // lines of all commands together: more than the largest frame holds
const COLOUR = /^(?:\d|1[0-5])$/;
const SECRET = '[secret]';

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// How long something took: "0.3 s", "14m 02s", "1h 05m". Whole seconds while it still runs.
export function tookText(ms, running = false) {
  const s = Math.max(0, ms) / 1000, two = n => String(n).padStart(2, '0');
  if (s < 59.95) return (running ? Math.floor(s) : s.toFixed(1)) + ' s';
  const all = Math.floor(running ? s : Math.round(s));
  return all < 3600 ? `${Math.floor(all / 60)}m ${two(all % 60)}s` : `${Math.floor(all / 3600)}h ${two(Math.floor(all % 3600 / 60))}m`;
}

// A command as it stood at T: { state: running, done, failed or ended, code?, ms? }. No time for one that began before
// the recording, and "ended" when nothing says how.
export function resultAt(t, T) {
  const over = t.end != null && t.end <= T, ms = t.begun ? undefined : (over ? t.end : T) - t.start;
  return { state: !over ? 'running' : t.code === undefined ? 'ended' : t.code ? 'failed' : 'done', ...(over && t.code !== undefined && { code: t.code }), ...(ms !== undefined && { ms }) };
}

function styleOf(key) {
  if (!key) return null;
  const cls = [], css = [];
  let fg, bg;
  for (const p of key.split(' ')) {
    if (p[0] === 'f' && p.length > 1) fg = p.slice(1);
    else if (p[0] === 'b' && p.length > 1) bg = p.slice(1);
    else cls.push('t' + p);
  }
  // black words on the ground cannot be read
  if (fg === '0' && (bg === undefined || bg === '0') && !cls.includes('tV')) fg = '8';
  for (const [name, v] of [['--f', fg], ['--b', bg]]) if (v !== undefined) css.push(`${name}:${COLOUR.test(v) ? `var(--term-${v})` : /^#[0-9a-f]{6}$/.test(v) ? v : 'inherit'}`);
  if (fg !== undefined) cls.push('tf');
  if (bg !== undefined) cls.push('tb');
  return { cls: cls.join(' '), css: css.join(';') };
}

// The words go through textHtml whole, so blur sees the line and not its coloured pieces; the colours are laid over the
// result. Where blur changed how long the line is, it stays in one colour.
function lineNode(doc, { text, runs }, textHtml) {
  const line = doc.createElement('div');
  line.className = 'tl-line';
  line.innerHTML = text ? textHtml(text).replaceAll(SECRET, `<span class="term-sec">${SECRET}</span>`) : '&nbsp;';
  if (!text || !runs.some(([, key]) => key)) return line;
  if (line.textContent.length !== text.length) return line;
  const nodes = [], walk = doc.createTreeWalker(line, 4);
  while (walk.nextNode()) nodes.push(walk.currentNode);
  let r = 0, left = runs[0][0];
  for (let node of nodes) {
    while (node && node.data.length) {
      const take = Math.min(left, node.data.length), rest = take < node.data.length ? node.splitText(take) : null, style = styleOf(runs[r][1]);
      if (style) {
        const span = doc.createElement('span');
        span.className = style.cls;
        if (style.css) span.setAttribute('style', style.css);
        node.replaceWith(span);
        span.append(node);
      }
      left -= take;
      if (!left && r < runs.length - 1) left = runs[++r][0];
      node = rest;
    }
  }
  return line;
}

export class TerminalView {
  constructor(parent, model, { actor = 1, textHtml = esc, unfold = false } = {}) {
    this.o = { textHtml, unfold };
    this.gen = 0;
    this.open = new Set();
    this.el = parent.ownerDocument.createElement('div');
    this.el.className = 'term-view';
    this.body = parent.ownerDocument.createElement('div');
    this.body.className = 'term-body';
    const clip = parent.ownerDocument.createElement('div');
    clip.className = 'term-clip';
    clip.append(this.body);
    this.el.append(clip);
    parent.append(this.el);
    this.key = null;
    if (unfold) {
      this.el.addEventListener('click', e => { if (this.toggle(e.target.closest?.('.term-fold')?.dataset.run)) e.stopPropagation(); });
      this.el.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && this.toggle(e.target.dataset?.run)) { e.preventDefault(); e.stopPropagation(); } });
    }
    this.setModel(model, actor);
  }

  toggle(run) {
    if (!run) return false;
    if (!this.open.delete(run)) this.open.add(run);
    this.gen++;
    if (this.at) this.render(...this.at);
    this.el.querySelector(`[data-run="${run}"]`)?.focus({ preventScroll: true });
    return true;
  }
  folded(r) { return !!r.own && !this.open.has(r.t.run); }

  setModel(model, actor = this.actor) {
    this.actor = actor;
    const all = model?.terminals;
    const had = new Map((this.runs || []).map(r => [r.t.run, r.out]));
    this.runs = (all?.list || []).filter(t => t.actor === actor).map(t => { const out = had.get(t.run) || new Output(t); out.t = t; return { t, out, own: ownCommand(t.cmd) }; });
    this.gaps = actor === 1 ? all?.gaps || [] : [];
    this.key = null;
    this.ready = Promise.all(this.runs.map(r => r.out.load())).then(() => { this.key = null; return this; });
  }

  // The words are drawn again: blur was switched, or a name learned.
  refresh() { this.gen++; this.key = null; }

  running(T) { return this.runs.findLast(({ t }) => t.start <= T && (t.end == null || t.end > T))?.t ?? null; }
  last(T) { return this.runs.findLast(({ t }) => t.start <= T)?.t ?? null; }

  next(T) {
    let at = Infinity;
    const later = v => { if (v != null && v > T && v < at) at = v; };
    for (const r of this.runs) { const { t, out } = r; later(t.start); later(t.named); later(t.end); if (!this.folded(r) && (t.start <= T || t.start < at)) later(out.next(T)); }
    for (const g of this.gaps) later(g.ts);
    return at === Infinity ? null : at;
  }

  // The last moment up to T when the picture changed, or null.
  prev(T) {
    let at = -Infinity;
    for (const r of this.runs) {
      const { t, out } = r;
      if (t.start > T) continue;
      const i = this.folded(r) ? 0 : out.index(T);
      at = Math.max(at, t.start, i ? out.events[i - 1].t : -Infinity, t.end != null && t.end <= T ? t.end : -Infinity);
    }
    return at === -Infinity ? null : at;
  }

  render(T, { small = false, lines = SHOWN } = {}) {
    this.at = [T, { small, lines }];
    const key = [this.gen, small, lines, ...this.runs.filter(({ t }) => t.start <= T).map(r => ({ ...r, i: this.folded(r) ? 'f' : r.out.index(T) })).map(({ t, i }) => `${i}${t.end != null && t.end <= T ? 'e' : ''}${t.cmd && !(t.named > T) ? 'c' : ''}`), this.gaps.filter(g => g.ts <= T).length].join('|');
    if (key === this.key) return false;
    this.key = key;
    const doc = this.el.ownerDocument, blocks = [];
    let left = lines;
    const parts = [...this.runs.filter(({ t }) => t.start <= T).map(r => ({ at: r.t.start, ...r })), ...this.gaps.filter(g => g.ts <= T).map(g => ({ at: g.ts, gap: g }))].sort((a, b) => a.at - b.at);
    for (let i = parts.length - 1; i >= 0 && left > 0; i--) {
      const block = doc.createElement('div'), { t, out, own, gap } = parts[i];
      if (gap) {
        block.className = 'term-gap';
        block.textContent = TERM_REASONS[gap.reason] || 'Part of the live terminal output is missing.';
        left--;
      } else {
        block.className = 'term-cmd';
        const folded = this.folded(parts[i]), rows = folded ? [] : out.tail(T, left), known = t.cmd && !(t.named > T), { state, code, ms } = resultAt(t, T);
        // the line Offview writes itself. Its place is kept while the name is not known, so nothing moves when it comes
        const prompt = doc.createElement('div');
        prompt.className = 'term-prompt';
        prompt.innerHTML = '<i>$ </i>' + (known ? this.o.textHtml(folded ? own : t.cmd) : '<span class="term-name"></span>');
        if (own && known && this.o.unfold) {
          prompt.classList.add('term-fold');
          for (const [k, v] of Object.entries({ 'data-run': t.run, role: 'button', tabindex: '0', 'aria-expanded': String(!folded), title: folded ? 'Show the whole command and what it printed' : 'Fold' })) prompt.setAttribute(k, v);
        }
        if (state !== 'running') {
          const result = doc.createElement('span');
          result.className = 'term-result';
          result.dataset.state = state;
          result.textContent = (state === 'failed' ? `exit ${code}` : state) + (ms === undefined ? '' : ` · ${tookText(ms)}`);
          prompt.append(result);
        }
        if (rows.length < left) block.append(prompt);
        for (const row of rows) block.append(lineNode(doc, row, this.o.textHtml));
        left -= rows.length + 1;
      }
      blocks.unshift(block);
    }
    this.el.classList.toggle('is-small', small);
    this.body.replaceChildren(...blocks);
    return true;
  }

  dispose() { this.el.remove(); }
}
