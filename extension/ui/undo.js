// Undo, not confirm: an edit in Studio applies at once and says so in a toast with an Undo button
// (and Cmd/Ctrl+Z), instead of asking first in a dialog. The stack holds { label, undo(), redo()? } entries;
// an entry whose alive() turns false (a deferred change that has since been made for good) is skipped.
// The toast pattern follows sonner's toast-with-action (MIT, idea only; no code copied).
import { icon } from './icons.js';

export function createUndoStack({ limit = 50 } = {}) {
  const done = [], undone = [];
  const live = (list) => { while (list.length && list[list.length - 1].alive && !list[list.length - 1].alive()) list.pop(); return list[list.length - 1] || null; };
  return {
    push(entry) {
      done.push(entry);
      if (done.length > limit) done.shift();
      undone.length = 0;
      return entry;
    },
    drop(entry) {
      for (const list of [done, undone]) { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); }
    },
    has: (entry) => done.includes(entry),
    peekUndo: () => live(done),
    peekRedo: () => live(undone),
    async undo() {
      const e = live(done);
      if (!e) return null;
      done.pop();
      await e.undo();
      if (e.redo) undone.push(e);
      return e;
    },
    async redo() {
      const e = live(undone);
      if (!e) return null;
      undone.pop();
      await e.redo();
      done.push(e);
      return e;
    },
    get size() { return done.length; },
  };
}

const STEP_MS = 250;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// A toast with one action ("Undo") and its key hint. It stays while hovered or focused and closes after ms
// otherwise (ms 0: until closed); onExpire runs when it closes without the action. Returns { el, close(), expire() }.
export function actionToast(host, { text, ic = 'check', action = 'Undo', keys = [], ms = 6000, onAction, onExpire }) {
  const el = document.createElement('div');
  el.className = 'toast toast--action';
  el.innerHTML = icon(ic, 16) + '<span class="toast-text">' + esc(text) + '</span>' +
    '<button type="button" class="toast-act">' + esc(action) +
    (keys.length ? '<span class="toast-keys" aria-hidden="true">' + keys.map((k) => '<kbd>' + esc(k) + '</kbd>').join('') + '</span>' : '') + '</button>';
  host.appendChild(el);
  let timer = 0, left = ms, closed = false, at = null;
  const sticky = !(ms > 0);
  const close = (acted) => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    document.removeEventListener('pointermove', moved, true);
    const hadFocus = el.contains(document.activeElement);
    el.classList.add('toast--out');
    setTimeout(() => el.remove(), 200);
    if (hadFocus) document.activeElement.blur();
    if (!acted && onExpire) onExpire();
  };
  // Time passes in small steps, each counted as two at most: while the page is too busy to show the toast or to hear
  // the pointer, hardly any of it passes.
  const run = () => {
    if (sticky || closed || timer) return;
    let last = performance.now();
    timer = setInterval(() => {
      const now = performance.now();
      left -= Math.min(now - last, 2 * STEP_MS);
      last = now;
      if (left <= 0) close(false);
    }, STEP_MS);
  };
  const hold = () => { if (closed || !timer) return; clearInterval(timer); timer = 0; left = Math.max(1200, left); };
  const place = (e) => e.clientX + ':' + e.clientY;
  // Another toast can push this one away from under a pointer that rests on it: it is held until the pointer moves.
  function moved(e) {
    if (place(e) === at) return;
    document.removeEventListener('pointermove', moved, true);
    if (!el.matches(':hover') && !el.contains(document.activeElement)) run();
  }
  el.addEventListener('pointerenter', (e) => { at = place(e); hold(); });
  el.addEventListener('pointermove', (e) => { at = place(e); });
  el.addEventListener('focusin', hold);
  el.addEventListener('pointerleave', (e) => {
    if (closed || timer || el.contains(document.activeElement)) return;
    if (e.pointerType === 'mouse' && place(e) === at) document.addEventListener('pointermove', moved, true); else run();
  });
  el.addEventListener('focusout', (e) => { if (!closed && !timer && !el.contains(e.relatedTarget) && !el.matches(':hover')) run(); });
  el.querySelector('.toast-act').addEventListener('click', () => { close(true); onAction && onAction(); });
  run();
  return { el, close: () => close(true), expire: () => close(false) };
}
