// One agent's conversation as it went: the person's messages, the answers arriving, "Worked for" with its steps ticking,
// pictures and files. Everything shown at T follows from T alone, so playback, a jump and an export draw the same.
import { asideHtml, hidePaths } from '../core/aside-display.js';
import { blocksHtml } from '../core/chat-blocks.js';
import { esc } from '../core/format.js';
import { duration } from '../core/task-agents.js';

const STEP = new Set(['action', 'command', 'output']);
const KEEP = 80;            // rows drawn at once; earlier ones have scrolled away
const ARRIVE_MS = 2400;     // a message whose start is not known arrives within this time after it was complete
const CHARS_PER_MS = .45;

const did = d => d ? [d.read && 'read ' + d.read + (d.read === 1 ? ' file' : ' files'),
  d.edited && 'edited ' + d.edited + (d.edited === 1 ? ' file' : ' files') + (d.added || d.removed ? ' +' + (d.added || 0) + ' −' + (d.removed || 0) : ''),
  d.commands && 'ran ' + (d.commands === 1 ? 'a command' : d.commands + ' commands'), d.searches && 'searched the web'].filter(Boolean).join(', ') : '';

export class ChatPane {
  constructor(o, className = '') {
    this.o = o;
    this.el = document.createElement('section');
    this.el.className = 'cp ' + className;
    this.el.innerHTML = '<div class="cp-feed"></div>';
    this.feed = this.el.firstElementChild;
    // Studio opens a step's command on a click; a video shows its title alone
    this.opened = new Set();
    if (o.layout === 'editor') for (const type of ['click', 'keydown']) this.feed.addEventListener(type, e => {
      const step = e.target.closest('.has-command');
      if (!step || (type === 'click' ? getSelection()?.toString() : e.key !== 'Enter' && e.key !== ' ')) return;
      if (type === 'keydown') { e.preventDefault(); e.stopPropagation(); }
      const m = this.rows[step.dataset.step], open = !this.opened.delete(m);
      if (open) this.opened.add(m);
      step.classList.toggle('is-open', open);
      step.setAttribute('aria-expanded', open);
    });
  }

  setRows(rows) {
    if (this.rows === rows) return;
    this.rows = rows;
    this.from = this.to = 0;
    this.feed.replaceChildren();
  }

  // from: the message was being written since then; until: all of it is there
  span(m) {
    if (m.role === 'person' || m.intent === 'agent' || STEP.has(m.intent)) return { from: m.ts, until: m.ts };
    if (m.startedAt < m.ts) return { from: m.startedAt, until: m.ts };
    return { from: m.ts, until: m.ts + Math.min(ARRIVE_MS, String(m.text || '').length / CHARS_PER_MS) };
  }

  rowHtml(m, i) {
    const html = (text, code) => code ? this.o.textHtml(hidePaths(text)) : asideHtml({ ...m, intent: '', text }, t => this.o.textHtml(t));
    const words = this.o.words?.(m)?.text ?? m.text;
    const files = (m.files || []).map(f => f.kind === 'image' && f.src ? '<img src="' + esc(f.src) + '" alt="">' :
      '<span class="cp-file">' + this.o.textHtml(f.name || (f.kind === 'image' ? 'Picture' : 'File')) + (f.kind === 'image' ? '<em>not saved</em>' : '') + '</span>').join('');
    const more = files ? '<div class="cp-files">' + files + '</div>' : '';
    if (m.role === 'person') return '<div class="cp-ask">' + this.o.textHtml(words) + more + '</div>';
    if (m.intent === 'agent') {
      const { who, done } = m;
      return '<div class="cp-agent" data-a="' + this.numberOf(who) + '"><i class="tv-mark" data-a="' + this.numberOf(who) + '"></i><span><b>' + this.o.textHtml(who.title) + '</b> ' + (done ? who.state === 'failed' ? 'failed' : who.state === 'stopped' ? 'was stopped' : 'came back' : 'started') + (m.text ? '. <small>' + this.o.textHtml(m.text) + '</small>' : '') +
        '</span><em>' + (done ? duration(who.end - who.start) : (this.o.modelHtml || this.o.textHtml)(who.model || '')) + '</em></div>';
    }
    if (STEP.has(m.intent)) {
      const note = did(m.did);
      const command = m.command && this.o.layout === 'editor', open = this.opened.has(m);
      return '<div class="cp-step' + (command ? ' has-command' + (open ? ' is-open' : '') + '" role="button" tabindex="0" aria-expanded="' + open : '') + '" data-step="' + i + '"><i></i><span>' + (m.intent === 'output' ? '<code>' + this.o.textHtml(hidePaths(words)) + '</code>' : html(words, m.intent === 'command')) + (command ? '<code>' + this.o.textHtml(hidePaths(this.o.words?.(m.command)?.text ?? m.command.text)) + '</code>' : '') + (note ? '<em>' + esc(note) + '</em>' : '') + '</span></div>' + more;
    }
    return '<div class="cp-say' + (m.intent === 'result' ? ' is-result' : '') + '">' + blocksHtml(words, html) + '</div>' + more;
  }

  render(T, gen = 0) {
    const { rows, feed } = this;
    if (!rows) return;
    if (T < this.T) for (const row of feed.children) row.shown = null; // back in time: less of a message may be there
    this.T = T;
    let n = 0;
    while (n < rows.length && this.span(rows[n]).from <= T) n++;
    if (n < this.to || gen !== this.gen || n - this.to > KEEP) { feed.replaceChildren(); this.from = this.to = Math.max(0, n - KEEP); this.gen = gen; }
    for (; this.to < n; this.to++) {
      const i = this.to, m = rows[i], row = document.createElement('div');
      row.className = 'cp-row';
      row.dataset.i = i;
      row.innerHTML = (m.role !== 'person' && rows[i - 1]?.role === 'person' ? '<div class="cp-work" data-work="' + i + '"></div>' : '') + this.rowHtml(m, i);
      feed.append(row);
    }
    while (feed.childElementCount > KEEP) { feed.firstElementChild.remove(); this.from++; }
    for (const el of feed.querySelectorAll('.cp-work')) put(el, workedAt(rows, Number(el.dataset.work), T));
    for (const el of feed.querySelectorAll('.cp-step')) {
      const i = Number(el.dataset.step), m = rows[i], next = rows.slice(i + 1).find(x => x.intent !== 'agent');
      // when it was over: its result, else the next thing that happened. Its outcome is not known before that.
      const end = m.endedAt ?? (next ? this.span(next).from : m.ok != null ? m.ts : Infinity);
      const state = T < end ? 'running' : m.ok === false ? 'failed' : 'done';
      if (el.dataset.state !== state) el.dataset.state = state;
    }
    for (let i = this.from; i < n; i++) { const row = feed.children[i - this.from]; if (row.shown !== 1) this.arrive(rows[i], row, T); }
    if (!this.reading) feed.scrollTop = feed.scrollHeight;
    const full = feed.scrollTop > 4;
    if (this.full !== full) { this.full = full; this.el.classList.toggle('is-full', full); }
  }

  // How much of a message is there at T. Its words are blurred first and hidden after, so no part of a hidden word shows.
  arrive(m, row, T) {
    const { from, until } = this.span(m), k = until > from && T < (this.end ?? Infinity) ? Math.min(1, (T - from) / (until - from)) : 1; // at the end of the recording all of it is there
    if (row.shown === k) return;
    row.shown = k;
    if (!row.querySelector('.cp-say')) return;
    const say = row.querySelector('.cp-say');
    row.parts ||= textParts(say);
    let left = Math.ceil(row.parts.reduce((s, p) => s + p.text.length, 0) * k);
    for (const p of row.parts) {
      let show = p.whole ? left > 0 ? p.text : '' : p.text.slice(0, Math.max(0, left));
      if (show.length < p.text.length && !p.whole) show = show.replace(/\S+$/, '');
      if (p.node.nodeValue !== show) p.node.nodeValue = show;
      left -= p.text.length;
    }
    for (const b of say.querySelectorAll('p, h2, h3, h4, pre, .ti, tr, blockquote')) b.hidden = k < 1 && !b.textContent.replace(/[•\d.]+/, '').trim();
    const more = row.querySelector('.cp-files');
    if (more) more.hidden = k < 1;
  }
}

function textParts(el) {
  const out = [], walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const node = walk.currentNode;
    if (!node.parentElement.closest('.ti > i')) out.push({ node, text: node.nodeValue, whole: !!node.parentElement.closest('.abx-redact') });
  }
  return out;
}

// "Worked for" as far as it is known at T: until the turn's last message the work is still going on.
export function workedAt(rows, i, T) {
  let last = i;
  while (last + 1 < rows.length && rows[last + 1].role !== 'person') last++;
  const end = rows[last].ts;
  return (T < end ? 'Working for ' : 'Worked for ') + duration(Math.min(T, end) - rows[i - 1].ts);
}
function put(el, text) { if (el.textContent !== text) el.textContent = text; }
