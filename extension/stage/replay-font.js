// The text size and font of a rebuilt page's body. Chrome gives every document of an extension, the replay's frames too,
// a rule of its own: body { font-size: 75% } and the system font. OWN_FONT_RULE comes after it and before the page's
// rules, and puts back what the page itself says. It also stands above the page's rules of the lowest rank (* and
// :where()), so those that set text are written again right behind it for the body, each with its own condition.
import { EV, SRC } from '../core/session.js';

export const OWN_FONT_RULE = 'body { font-family: revert-layer; font-size: revert-layer; }';
const PROPS = ['font-family', 'font-size'];
const STYLE_RULE = 8; // the capture event of a rule a script put into or took out of a sheet
const MAYBE = /\*|:where\(/;
const LOWEST = /^(?:\*|(?:\*?:where\([^()]*(?:\([^()]*\)[^()]*)*\))+)$/;
function parts(selector) {
  const out = [''];
  let depth = 0;
  for (const ch of selector) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && !depth) out.push(''); else out[out.length - 1] += ch;
  }
  return out.map((s) => s.trim());
}

function lowestRules(list, out) {
  for (const rule of list) {
    if (rule.styleSheet) { if (rule.layerName == null) { try { lowestRules(rule.styleSheet.cssRules, out); } catch { /* not readable */ } } continue; }
    if (rule.selectorText != null) {
      const lowest = MAYBE.test(rule.selectorText) ? parts(rule.selectorText).filter((s) => LOWEST.test(s)) : [];
      if (!lowest.length) continue;
      const text = PROPS.filter((p) => rule.style.getPropertyValue(p)).map((p) => `${p}:${rule.style.getPropertyValue(p)};`).join('');
      if (text) out.push(`body:is(${lowest.join(',')}){${text}}`);
      continue;
    }
    const at = rule.media ? '@media ' + rule.media.mediaText : rule.constructor.name === 'CSSSupportsRule' ? '@supports ' + rule.conditionText : null;
    if (!at) continue;
    const inner = [];
    lowestRules(rule.cssRules, inner);
    if (inner.length) out.push(`${at}{${inner.join('')}}`);
  }
}

export function keepBodyFont(replayer) {
  let queued = false, changed = true, sheet = null, written = '', count = 0, sheets = 0;
  function write() {
    queued = false;
    const doc = replayer.iframe?.contentDocument, own = doc?.documentElement?.querySelector(':scope > style')?.sheet;
    if (!own || !doc.body || !changed && own === sheet && doc.styleSheets.length === sheets) return;
    changed = false;
    sheets = doc.styleSheets.length;
    const at = [...own.cssRules].findIndex((r) => r.selectorText === 'body' && r.style.fontSize === 'revert-layer') + 1;
    if (!at) return;
    if (own !== sheet) { sheet = own; written = ''; count = 0; }
    const rules = [];
    for (const s of doc.styleSheets) if (s !== own && !s.disabled) { try { lowestRules(s.cssRules, rules); } catch { /* not readable */ } }
    if (rules.join('') === written) return;
    while (count) own.deleteRule(at + --count);
    for (const rule of rules) { try { own.insertRule(rule, at + count); count++; } catch { /* not a rule here */ } }
    written = rules.join('');
  }
  // Reading every rule of a page takes time: only after a change that can matter, or when a sheet came or went.
  const soon = (matters) => { changed ||= matters; if (!queued) { queued = true; queueMicrotask(write); } };
  const styles = (n) => n?.tagName === 'style' || n?.tagName === 'link' || !!n?.childNodes?.some(styles);
  replayer.on('fullsnapshot-rebuilded', () => soon(true));
  replayer.on('event-cast', ({ type, data }) => {
    if (type !== EV.Incremental) return;
    if (data.source === STYLE_RULE) { if (data.removes?.length || data.adds?.some((r) => MAYBE.test(r.rule))) soon(true); return; }
    if (data.source !== SRC.Mutation) return;
    const matters = !!(data.adds?.some((a) => styles(a.node)) || data.attributes?.some((a) => 'media' in a.attributes || '_cssText' in a.attributes) ||
      data.texts?.some((t) => replayer.getMirror().getNode(t.id)?.parentNode?.localName === 'style'));
    if (matters || data.removes?.length) soon(matters);
  });
}
