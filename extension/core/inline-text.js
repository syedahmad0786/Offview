// The words around a text that is split by formatting: "Mr. <b>Porto</b>", "<span>Paris</span> Jackson". One walk for the
// live page (stage/blur.js) and for recorded nodes (core/names.js, handoff/model.js).
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'em', 'font', 'i', 'mark', 'small', 'span', 'strong', 'u']);
const MAX = 60, STEPS = 12;

// nav: { parent(node), sibling(node, dir), tag(node) ('#text', '' for a comment, else lower case), text(node) }.
// dir: -1 the words before, 1 the words after. A word that runs on into the text is no separate word: then ''.
export function inlineText(node, dir, nav) {
  let out = '';
  for (let at = node, i = 0; at && i < STEPS && out.trim().length < MAX; i++) {
    const next = nav.sibling(at, dir);
    if (!next) {
      at = nav.parent(at);
      if (!at || !INLINE.has(nav.tag(at))) break;
      continue;
    }
    at = next;
    const tag = nav.tag(at);
    if (tag === '' || tag === 'wbr') continue;
    if (tag !== '#text' && !INLINE.has(tag)) break;
    const text = nav.text(at);
    out = dir < 0 ? text.slice(-MAX * 2) + out : out + text.slice(0, MAX * 2);
  }
  return dir < 0 ? out.slice(-MAX * 2) : out.slice(0, MAX * 2);
}

// A text with what stands around it: { lead, text, tail }; a side that is not a separate word is left out.
export function inlineContext(node, nav) {
  const text = nav.text(node), lead = inlineText(node, -1, nav), tail = inlineText(node, 1, nav);
  const word = /[\p{L}\p{M}\p{N}]/u;
  const joins = (a, b) => word.test(a.slice(-1)) && word.test(b[0] || '');
  return { lead: joins(lead, text) ? '' : lead, text, tail: joins(text, tail) ? '' : tail };
}
