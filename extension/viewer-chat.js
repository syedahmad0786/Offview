// Studio's conversation pane (Studio direction, change 10): the left pane
// lists what the person asked and what the agent answered. Each message has an mm:ss chip that seeks, the message in
// force at the playhead is highlighted, and the steps done under it are folded ("3 steps", a click opens them; each
// step seeks). The pane collapses with \ (remembered) so three panes fit at 1280; a recording without messages starts
// collapsed and opens on an empty state saying how the chat gets in. Text goes through the viewer's blur (textHtml).
// Model: model.chat (core/conversation.js).
import { fmtTime, fmtTimecode } from './core/format.js';
import { actorId, actorName } from './core/agent-lanes.js';
import { upperBound, isMinorStep } from './core/session.js';
import { icon } from './ui/icons.js';
import { studioOnly, asideDisclosure, codingRow, taskLabel } from './core/conversation.js';
import { asideHtml, saidHtml } from './core/aside-display.js';

const KIND = { instruction: 'Asked', plan: 'Plan', action: 'Doing', result: 'Result', question: 'Question', command: 'Command', output: 'Output' };
const KEY = 'abx.conv.open';
export const chatWho = (m) => (m.role === 'person' ? 'You' : 'Agent') + (m.task ? ' · Task ' + m.task : '');
export const chatKindLabel = (m) => KIND[m.intent] || '';
const SAY = 'offview say --role person --text "What you asked"';

// "Aside task" when the chat came from Aside, "Imported" when from a transcript file, else the agent's name if it gave one
export function chatSource(chat) {
  if (chat.some(m => m.src === 'aside' || codingRow(m))) return taskLabel(chat);
  if (chat.length && chat.every((m) => m.src === 'import')) return 'Imported';
  // the name an agent gave itself; "offview" is only the command's own name and says nothing about who wrote
  const names = new Set(chat.map((m) => m.agent).filter(Boolean));
  return names.size === 1 && !names.has('offview') ? [...names][0].slice(0, 24) : '';
}

// steps done between a message and the next one (the moves a person reads; tab focus and the like left out)
export function stepsUnder(steps, chat, i) {
  const from = chat[i].ts, to = i + 1 < chat.length ? chat[i + 1].ts : Infinity;
  const out = [];
  for (let j = upperBound(steps, from - 1); j < steps.length && steps[j].ts < to; j++) if (!isMinorStep(steps[j]) && steps[j].kind !== 'chat') out.push(j);
  return out;
}

export class ChatPanel {
  // els: { main (the .vm grid), pane, list, toggle, source }; cb: { onSeek(ts), onStep(step), textHtml, stepHtml, follow() }
  constructor(els, model, cb) {
    this.e = els; this.cb = cb; this.cur = -2; this.openSteps = new Set();
    this.ac = new AbortController();
    const signal = this.ac.signal;
    els.toggle.innerHTML = icon('panel-left', 16);
    els.pane.querySelector('.cv-mini').innerHTML = icon('message-square', 16) + '<span class="cv-dot num" hidden></span>';
    els.toggle.addEventListener('click', () => this.toggle(), { signal });
    // the person's import of an Aside task's chat: the bridge's own window asks which task, and whether
    if (els.aside && cb.importAside) {
      els.aside.innerHTML = icon('download', 16);
      els.aside.hidden = false;
      els.aside.addEventListener('click', () => this.importAside(), { signal });
    }
    els.pane.addEventListener('click', (e) => {
      if (e.target.closest('[data-all-agents]')) { this.cb.onAgent(0); return; }
      const fold = e.target.closest('[data-fold]');
      if (fold) { this.fold(Number(fold.dataset.fold)); return; }
      const st = e.target.closest('[data-step]');
      if (st) { const s = this.m.steps[Number(st.dataset.step)]; if (s) this.cb.onStep(s); return; }
      const t = e.target.closest('[data-seek]');
      if (t) {
        const i = Number(t.dataset.seek), m = this.chat[i];
        if (m?.change) this.cb.onChange(i);
        else if (m) this.cb.onSeek(m.ts, this.multi ? i : undefined);
        return;
      }
      if (e.target.closest('[data-copy-say]')) navigator.clipboard?.writeText(SAY).then(() => { e.target.closest('[data-copy-say]').textContent = 'Copied'; }, () => {});
    }, { signal });
    this.setModel(model);
  }

  dispose() { this.ac.abort(); this.e.main.classList.remove('conv-on', 'conv-min'); }

  get isOpen() { return this.e.main.classList.contains('conv-on'); }

  // open: remembered choice; without one, open when the recording has messages
  setModel(model) {
    this.m = model;
    this.chat = model.chat || [];
    let pref = null;
    try { pref = localStorage.getItem(KEY); } catch (e) { /* */ }
    this.openSteps.clear();
    this.setOpen(pref == null ? this.chat.length > 0 : pref === '1', false);
    this.build();
  }

  toggle() { this.setOpen(!this.isOpen, true); }

  selectAgent(id) {
    this.agentId = id;
    this.build();
  }

  async importAside() {
    const b = this.e.aside;
    if (b.disabled) return;
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try { await this.cb.importAside(); } finally { b.disabled = false; b.removeAttribute('aria-busy'); }
  }

  setOpen(open, remember) {
    this.e.pane.hidden = false;
    this.e.main.classList.toggle('conv-on', open);
    this.e.main.classList.toggle('conv-min', !open);
    this.e.toggle.setAttribute('aria-expanded', String(open));
    this.e.toggle.setAttribute('aria-label', open ? 'Hide the conversation (\\)' : 'Show the conversation (\\)');
    this.e.toggle.dataset.tip = open ? 'Hide (\\)' : 'Conversation (\\)';
    if (remember) { try { localStorage.setItem(KEY, open ? '1' : '0'); } catch (e) { /* */ } }
    if (open) { this.cur = -2; this.setTime(this.T ?? this.m.start); }
    window.dispatchEvent(new Event('resize'));
  }

  fold(i) {
    if (this.openSteps.has(i)) this.openSteps.delete(i); else this.openSteps.add(i);
    const li = this.e.list.querySelector('li[data-i="' + i + '"]');
    if (li) li.outerHTML = this.item(i);
    this.cur = -2;
    this.setTime(this.T ?? this.m.start);
  }

  item(i) {
    const m = this.cb.words?.(this.chat[i]) || this.chat[i], h = this.cb.textHtml;
    const kind = chatKindLabel(m);
    const file = m.change ? `<button type="button" class="cv-fold cv-file" data-seek="${i}">${icon('file-text', 14)} ${h(m.change.file)}</button>` : '';
    const text = '<div class="cv-text">' + (m.src === 'aside' || codingRow(m) ? asideHtml(m, h) : saidHtml(m, h)) + '</div>';
    const under = this.multi ? [] : stepsUnder(this.m.steps, this.chat, i);
    const open = this.openSteps.has(i);
    const t = (this.multi ? fmtTimecode : fmtTime)(Math.max(0, m.ts - this.m.start));
    const who = this.multi ? m.role === 'person' ? 'You' : actorName(actorId(m)) : chatWho(m);
    const steps = under.length ? '<button type="button" class="cv-fold" data-fold="' + i + '" aria-expanded="' + open + '">' + icon(open ? 'chevron-down' : 'chevron-right', 14) + under.length + (under.length === 1 ? ' step' : ' steps') + '</button>' +
      (open ? '<ol class="cv-steps">' + under.map((j) => '<li><button type="button" data-step="' + j + '"><span class="mono num">' + fmtTime(Math.max(0, this.m.steps[j].ts - this.m.start)) + '</span><span class="l">' + this.cb.stepHtml(this.m.steps[j]) + '</span></button></li>').join('') + '</ol>' : '') : '';
    return '<li class="cv-m ' + m.role + (m.intent ? ' k-' + m.intent : '') + '" data-i="' + i + '">' +
      '<div class="cv-meta"><button type="button" class="cv-t mono num" data-seek="' + i + '" aria-label="Go to ' + t + '">' + t + '</button><b>' + who + '</b>' + (kind ? '<span class="cv-kind">' + kind + '</span>' : '') + '</div>' +
      (studioOnly(m) ? `<details><summary>${asideDisclosure(m)}</summary>${text}</details>` : text) + file + steps + '</li>';
  }

  build() {
    const src = chatSource(this.chat);
    this.multi = this.chat.some(m => m.actor);
    this.indices = this.chat.flatMap((m, i) => !this.agentId || actorId(m) === this.agentId ? [i] : []);
    this.e.pane.querySelector('[data-all-agents]')?.remove();
    if (this.agentId) this.e.list.insertAdjacentHTML('beforebegin', `<button type="button" class="cv-agent" data-all-agents aria-label="Show all agents">${actorName(this.agentId)} ${icon('x', 14)}</button>`);
    const client = this.multi || this.chat.some(codingRow);
    this.e.pane.querySelector('#convTitle').textContent = client ? src : 'Conversation';
    this.e.source.textContent = src;
    this.e.source.hidden = !src || client;
    this.e.count.textContent = this.chat.length ? String(this.indices.length) + (this.m.session?.chatTruncated ? ' · cut' : '') : '';
    const dot = this.e.pane.querySelector('.cv-dot');
    dot.textContent = this.chat.length > 99 ? '99+' : String(this.chat.length);
    dot.hidden = !this.chat.length;
    if (!this.chat.length) {
      this.e.list.innerHTML = '<li class="cv-empty"><p class="cv-empty-h">No conversation in this recording</p><ul>' +
        '<li>An agent posts each turn with <code>say</code>: what you asked, its plan, what it did.</li>' +
        '<li>Or add a whole chat afterwards with <code>chat-import</code> (Claude Code, ChatGPT and plain text).</li>' +
        '<li>For an Aside task, use ' + icon('download', 14) + ' above: Offview\'s own window asks you which task, then adds its chat.</li></ul>' +
        '<button type="button" class="btn btn-sm" data-copy-say>' + icon('copy', 14) + 'Copy the say command</button>' +
        '<p class="cv-note">Only messages sent to Offview are shown, blurred like the page. Nothing leaves this computer.</p></li>';
    } else this.e.list.innerHTML = this.indices.map(i => this.item(i)).join('');
    this.cur = -2;
    this.setTime(this.T ?? this.m.start, true);
  }

  // re-render the text (the blur learned new names)
  refresh() { this.build(); }

  setTime(T, force = false) {
    this.T = T;
    if (!this.chat.length || !this.isOpen) return;
    if (this.chat[this.selectedChange]?.ts !== T) this.selectedChange = null;
    const index = this.selectedChange ?? upperBound(this.chat, T) - 1;
    const i = this.agentId ? this.indices.findLastIndex(n => n <= index) : index;
    if (i === this.cur && !force) return;
    const items = this.e.list.children;
    for (let j = 0; j < items.length; j++) {
      items[j].classList.toggle('later', j > i);
      items[j].classList.toggle('cur', j === i);
    }
    if (i >= 0 && items[i] && this.cb.follow()) items[i].scrollIntoView({ block: 'nearest' });
    this.cur = i;
  }
}
