// Detected sensitive text in Offview's own pages: stage chrome, step log, timeline, library and popup.
// The hidden text never reaches the DOM. A match becomes a same-length run of bullets inside a styled span,
// so the viewer's Reveal is a re-render with the plain text, and the library and popup have nothing to reveal.
// Attributes (title, aria-label) get placeholders instead: "Inbox - [email] - Mail".
import '../shared/detect.js';

const D = globalThis.ABX.detect;
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
const FILL_MAX = 40;

// Escaped HTML with every detected match replaced by a <span class="{cls}"> of bullets.
export function redactHtml(text, opts = {}, cls = 'abx-mask') {
  const s = text == null ? '' : String(text);
  const ms = D.findAll(s, opts);
  let out = '', last = 0;
  for (const m of ms) {
    out += escapeHtml(s.slice(last, m.start)) +
      `<span class="${cls}" data-kind="${m.kind}" role="img" aria-label="hidden ${m.kind}">${'•'.repeat(Math.min(FILL_MAX, m.end - m.start))}</span>`;
    last = m.end;
  }
  return out + escapeHtml(s.slice(last));
}

// An agent's model is a name that a person's name can stand in (Claude Opus 5.6). Written like that it is not taken for
// one, but a word the owner marked is hidden in it as everywhere.
export const modelOpts = (label, opts = {}) => /^Claude(?: [A-Z][a-z]+)? \d+(?:\.\d+)*$/.test(label) ? { ...opts, names: false } : opts;

// Plain text with placeholders, for attributes and anything else that is not HTML.
export function redactPlain(text, opts = {}) {
  const s = text == null ? '' : String(text);
  return D.placeholderText(s, opts);
}
