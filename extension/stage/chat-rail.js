// The conversation in an exported walkthrough: a panel beside the page in 16:9 (a band under it in 9:16)
// with the instruction in force pinned on top and the latest turns below it, so a viewer sees what the person
// asked while watching the work it led to. It takes its own room in the composition (Stage.layoutExport) and never
// covers the page. Text goes through the export's blur (o.textHtml). Model: model.chat (core/conversation.js).
import { chatAt, studioOnly, asideDisclosure, taskLabel } from '../core/conversation.js';
import { asideHtml, asideVideoLayout, saidHtml, workedFor } from '../core/aside-display.js';
import { drawnChat } from '../core/chat-lane.js';
import { changeNote, changePanels, changeStats, changeTitle } from '../core/code-changes.js';
import { fmtTime } from '../core/format.js';
import { actorId, actorName, speaker } from '../core/agent-lanes.js';

const KIND = { instruction: 'Asked', plan: 'Plan', action: 'Doing', result: 'Result' };
const RECENT = 3;
const TAIL_MS = 1000;

const CLOSING_FRAMES = 45;   // about 1.5 s of video at 30 fps

// The time the panel shows at T. The video's frames never reach model.end, and with idle skipped they stop near the
// last moment kept, so from `tail` on the panel shows the conversation as of the end: the closing messages (after
// the last frame, or held at the end by clampChat) are in the last stretch of the video.
// From the export's frame plan (core/export-scenes.js buildScenePlan): the last frame drawn, and the closing stretch
// is its last CLOSING_FRAMES frames, within the last span.
export function railTailFromPlan(plan, model) {
  if (model?.browserEnd) return model.end;
  let last = null;
  for (const scene of plan?.scenes || []) for (const span of scene.spans || []) {
    if (!(span.frames > 0)) continue;
    const end = span.from + (span.frames - 1) * plan.dt;
    if (!last || end > last.end) last = { span, end };
  }
  return last ? Math.max(last.span.from, last.end - CLOSING_FRAMES * plan.dt) : null;
}
// Without a plan (a preview): from the last step, no later than a second before the end.
export function railTail(model) {
  if (model.browserEnd) return model.end;
  const steps = model.steps || [];
  const last = steps.length ? steps[steps.length - 1].ts : model.end;
  return Math.max(model.start, Math.min(last, model.end - TAIL_MS));
}
export const railTime = (model, tail, T) => (T >= tail ? Math.max(T, model.end) : T);

export class ChatRail {
  constructor(layer, model, o) {
    this.model = model; this.o = o; this.key = null; this.tail = Number.isFinite(o.chatTail) ? o.chatTail : railTail(model);
    this.multi = model.chat?.some(m => m.actor);
    this.el = document.createElement('div');
    this.el.className = 'chat-rail';
    this.el.setAttribute('aria-label', 'Conversation');
    this.el.innerHTML = '<div class="cr-head"><span class="cr-dot"></span>Conversation</div><div class="cr-ask"></div><div class="cr-feed"></div>';
    this.ask = this.el.querySelector('.cr-ask');
    this.feed = this.el.querySelector('.cr-feed');
    layer.appendChild(this.el);
  }

  // Room the panel takes from a W x H composition: { side } (16:9, px of width) or { band } (9:16, px of height).
  static room(W, H, vertical) {
    return vertical ? { band: Math.round(0.2 * H) } : { side: Math.round(0.25 * W) };
  }

  place(x, y, w, h, W, vertical) {
    Object.assign(this.el.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px', fontSize: (vertical ? 0.03 * W : 0.0112 * W) + 'px' });
    this.el.classList.toggle('is-band', !!vertical);
  }

  bubble(m, cls) {
    const who = this.multi ? m.role === 'person' ? 'You' : actorName(actorId(m)) :
      (m.role === 'person' ? 'You' : 'Agent') + (m.task ? ' · Task ' + m.task : '');
    const kind = KIND[m.intent] || '';
    return '<div class="cr-msg ' + m.role + (cls ? ' ' + cls : '') + '"><div class="cr-meta"><b>' + who + '</b>' + (kind ? '<span>' + kind + '</span>' : '') +
      '<i>' + fmtTime(Math.max(0, m.ts - this.model.start)) + '</i></div><div class="cr-text">' + saidHtml(this.o.words?.(m) || m, t => this.o.textHtml(t)) + '</div></div>';
  }

  render(T) {
    const chat = (this.model.chat || []).filter(m => !studioOnly(m));
    const at = chatAt(chat, railTime(this.model, this.tail, T));
    const ask = at?.instruction || null;
    const from = ask ? chat.indexOf(ask) + 1 : 0;
    const upto = at ? at.index : -1;
    const recent = [];
    for (let i = upto; i >= from && recent.length < RECENT; i--) recent.unshift(chat[i]);
    const key = (ask ? ask.ts : '-') + '|' + recent.map((m) => m.ts).join(',') + '|' + (this.o.textGen || 0);
    if (key === this.key) return;
    const fresh = recent.at(-1);
    const isNew = fresh && this.lastTs !== fresh.ts;
    this.lastTs = fresh?.ts;
    this.key = key;
    this.ask.innerHTML = ask ? this.bubble(ask, 'pinned') : '<div class="cr-empty">The conversation starts here.</div>';
    this.feed.innerHTML = recent.map((m, i) => this.bubble(m, (i === recent.length - 1 ? 'latest' + (isNew ? ' is-new' : '') : 'older'))).join('');
  }
}

function changeHtml(change, text) {
  const { added, removed } = changeStats(change);
  const panels = changePanels(change);
  return `<div class="code-view">
    <div class="code-top"><strong>${text(change.file)}</strong><span>${changeTitle(change)}</span>
      ${panels.length ? `<b>−${removed}</b><b>+${added}</b>` : ''}</div>
    ${panels.map(p => `<section class="code-panel${p.after ? ' after' : ''}">
      <h3>${p.label}</h3>
      ${p.rows.map(r => `<div class="code-line${r.mark === ' ' ? '' : ' delta'}"><i>${r.number}</i><b>${r.mark}</b><code>${text(r.text) || ' '}</code></div>`).join('')}
    </section>`).join('')}
    ${changeNote(change) ? `<p>${changeNote(change)}</p>` : ''}
  </div>`;
}

// The chat drawn from its messages, on the replay's clock: a page of its own between the work's pages, a tile in Grid,
// a column beside the work, or a clean export's lane. Its first line says that it is drawn and from what.
export class AsidePage extends ChatRail {
  constructor(layer, model, o) {
    super(layer, model, o);
    this.el.classList.add('aside-page');
    this.el.setAttribute('aria-label', taskLabel(model.chat));
    const head = this.el.querySelector('.cr-head'), drawn = drawnChat(model);
    head.className = 'cr-drawn';
    head.innerHTML = drawn ? `<b>${drawn.label}</b><span>${drawn.note}</span>` : '';
    this.ask.remove();
    this.el.hidden = true;
  }

  // tile: a part of the picture (Grid, beside the work), where the words are set for its own size.
  place(x, y, w, h, tile = false) {
    this.el.classList.toggle('is-tile', tile);
    const video = !tile && (this.o.layout === 'export' || this.o.frame) ? asideVideoLayout(w, h) : null;
    Object.assign(this.el.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px',
      fontSize: (video?.size ?? (tile ? Math.max(12, Math.min(w / 40, h / 24)) : Math.max(12, Math.min(w / 57, h / 36)))) + 'px' });
    this.feed.style.width = video ? video.width + 'px' : '';
    this.feed.style.paddingInline = video ? '0' : '';
    if (this.count) this.feed.scrollTop = this.feed.scrollHeight;
  }

  render(T, frame) {
    const chat = this.model.chat;
    if (chat[this.selectedChange]?.ts !== T) this.selectedChange = null;
    const n = frame?.through ?? (this.selectedChange ?? chatAt(chat, T)?.index ?? -1) + 1;
    const key = n + '|' + (this.o.textGen || 0);
    const change = chat[n - 1]?.change;
    if (change) {
      if (key !== this.key) {
        this.key = key;
        this.count = 0;
        const by = this.multi ? `<div class="aside-by">${actorName(actorId(chat[n - 1]))}</div>` : '';
        this.feed.innerHTML = by + changeHtml(change, this.o.textHtml);
        this.feed.scrollTop = 0;
      }
      if (frame) this.feed.scrollTop = Math.round((this.feed.scrollHeight - this.feed.clientHeight) * frame.progress);
      return;
    }
    if (key !== this.key) {
      this.key = key;
      if (!this.count) this.feed.replaceChildren();
      this.updateFeed(chat, n);
      this.feed.scrollTop = this.feed.scrollHeight;
    }
    if (frame && this.feed.lastElementChild) {
      const end = this.feed.scrollHeight - this.feed.clientHeight;
      const start = Math.min(end, Math.max(0, this.feed.lastElementChild.offsetTop - 24));
      this.feed.scrollTop = Math.round(start + (end - start) * frame.progress);
    }
  }

  updateFeed(chat, n) {
    const gen = this.o.textGen || 0;
    if (this.gen !== gen || this.count > n) {
      this.feed.replaceChildren();
      this.count = 0;
      this.gen = gen;
    }
    this.feed.insertAdjacentHTML('beforeend', chat.slice(this.count, n).map((m, k) => {
      const prev = chat[this.count + k - 1];
      const step = m.intent === 'action';
      const icon = step && chat[this.count + k + 1]?.intent === 'command' ? '›_' : '‹/›';
      const elapsed = workedFor(chat, this.count + k);
      const work = elapsed ? `<div class="aside-group">${elapsed} ﹀</div>` : '';
      const by = this.multi && speaker(m, prev);
      const head = by ? `<div class="aside-by">${by}</div>` : !this.multi && step && prev?.intent !== 'action' && chat[this.count + k + 1]?.intent === 'action' ? '<div class="aside-group">Ran actions ﹀</div>' : '';
      const words = asideHtml(this.o.words?.(m) || m, t => this.o.textHtml(t));
      const text = step && m.text === 'Error' ? '<span class="aside-error">Error</span>' :
        `<div class="aside-text">${step ? `<span class="aside-icon">${icon}</span>` : m.intent === 'command' ? '$ ' : ''}${words}</div>`;
      const body = studioOnly(m) ? `<details><summary>${asideDisclosure(m)}</summary>${text}</details>` : text;
      return `${work}${head}<div class="aside-line ${m.role} ${m.intent || ''}">${body}</div>`;
    }).join(''));
    this.count = n;
  }
}
