// Replay-time privacy blur. One instance per replay iframe document.
// Text matches become live Ranges in a CSS Custom Highlight ('abx-blur'); whole elements (avatars,
// name-autocomplete fields, inputs whose value matches, click-to-blur) get filter: blur(). The DOM is
// never restructured and text is never touched, so the replayer's node mirror stays intact.
import '../shared/words.js';
import '../shared/given-names.js';
import '../shared/place-names.js';
import '../shared/detect.js';
import { inlineContext, inlineText } from '../core/inline-text.js';
import { accountDisplayNames, markedContact } from '../core/names.js';
import { redactHtml } from '../ui/mask.js';

const D = globalThis.ABX.detect;

const HL = 'abx-blur';
const ATTR = 'data-abx-blur';
const SLICE_MS = 3;          // scanner budget per animation frame
const REBUILD_MS = 16;       // synchronous budget right after a document rebuild (before its first paint)
const INPUT_SWEEP_MS = 1000; // replayed input values change without DOM mutations
const PERSON_TEXT_MAX = 120; // a person-marked element with more text than this is a container, not a name
const NAME_FIELD = '[itemprop~="name" i]';
const PERSON_FIELDS = `${D.PERSON_SELECTORS},${NAME_FIELD}`;
const NAV = {
  parent: n => n.parentElement, sibling: (n, dir) => dir < 0 ? n.previousSibling : n.nextSibling,
  tag: n => n.nodeType === 3 ? '#text' : n.nodeType === 1 ? n.nodeName.toLowerCase() : '', text: n => n.textContent,
};
const SIDES = ['previousSibling', 'nextSibling'];
const SKIP = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'TITLE', 'TEXTAREA', 'HEAD']);
const WATCHED_ATTRS = ['value', 'alt', 'email', 'name', 'data-name', 'data-hovercard-id', 'data-hovercard-owner-id',
  'aria-label', 'title', 'itemprop', 'autocomplete', 'href'];

// Partial matches inside a text node are Ranges in the highlight. A text node that is entirely a match
// (a sender name, an email cell, a phone span) marks its parent element with data-abx-blur="text"
// instead: same look, but no Range, because Chromium re-validates every Range of a registered
// Highlight whenever one changes, which cost frames with hundreds of Ranges (measured, see tests/e2e).
const TEXT_SHADOW = '0 0 max(8px, .5em) rgba(31,29,26,.75)';
const TEXT_LOOK = `color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:${TEXT_SHADOW} !important`;
const BLUR_CSS =
  `::highlight(${HL}){color:transparent;text-shadow:${TEXT_SHADOW};background-color:rgba(31,29,26,.06)}\n` +
  `[${ATTR}="text"],[${ATTR}="text"] *{${TEXT_LOOK}}\n` +
  `[${ATTR}]:not([${ATTR}="text"]){filter:blur(max(8px, .3em)) !important}\n` +
  `[data-abx-cover]{background-image:none !important}`;
const LEGACY_CSS = `${D.AVATAR_SELECTORS},${D.NAME_AUTOCOMPLETE_SELECTOR}{filter:blur(8px) !important}`;
const FILLER = /^[\s.,;:()<>[\]"'|\-–—•·]*$/;
// Where a page names its signed-in account ("Google Account: Jane Doe (jane@x.com)", "Signed in as jane@x.com").
const ACCOUNT = /account|signed in|logged in|profile/i;
// Export guard: while a freshly rebuilt document is still being scanned, the whole document is blurred,
// so no unscanned frame reaches a video. Off by default (a seek in the viewer would flash); the export
// pipeline turns it on with setGuard(true).
const GUARD_CSS = `html{filter:blur(10px) !important}`;
// "Blur all text on this site": every text node, pseudo-element text, image, video, canvas, field and
// background image of the page. A stylesheet only: no scan, nothing to wait for, no DOM change. FULL_CSS is the
// viewer's soft look; FULL_BARS_CSS (exports) leaves no glyph at all, only a flat bar through each line.
const MEDIA_SEL = 'img,svg,video,canvas,picture,iframe,embed,object,input,textarea,select,[role="img"]';
const TEXT_SEL = 'body,body *,body *::before,body *::after,body *::marker,body *::placeholder';
export const FULL_CSS =
  `${TEXT_SEL}{color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:0 0 8px rgba(31,29,26,.75) !important;caret-color:transparent !important}\n` +
  `body *{background-image:none !important}\nsvg text,svg tspan{fill:transparent !important}\n${MEDIA_SEL}{filter:blur(12px) !important}`;
export const FULL_BARS_CSS =
  `${TEXT_SEL}{color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:none !important;caret-color:transparent !important;` +
  `text-decoration:line-through solid #D8D1C4 0.9em !important;text-decoration-skip-ink:none !important}\n` +
  `body *{background-image:none !important}\nsvg text,svg tspan{fill:transparent !important}\n${MEDIA_SEL}{filter:blur(18px) !important}`;

const now = () => performance.now();
const raf = (fn) => (typeof document !== 'undefined' && document.hidden) || typeof requestAnimationFrame !== 'function'
  ? setTimeout(fn, 16) : requestAnimationFrame(fn);

// Instances that share one knownNames Set, so a name learned in one tab is blurred in all of them.
const shared = new WeakMap();
function peers(set) {
  let s = shared.get(set);
  if (!s) { s = { members: new Set(), places: new Set(), timer: 0, version: 0 }; shared.set(set, s); }
  return s;
}

// One wrapper of attachShadow per window, shared by every instance on its document.
const HOOKS = Symbol('abx.shadow');
function shadowHooks(win) {
  let set = win[HOOKS];
  if (set) return set;
  set = new Set();
  win[HOOKS] = set;
  const proto = win.Element && win.Element.prototype;
  const attach = proto && proto.attachShadow;
  if (typeof attach === 'function') {
    proto.attachShadow = function attachShadow(...args) {
      const root = attach.apply(this, args);
      for (const fn of set) { try { fn(root); } catch { /* one reader's failure is not the page's */ } }
      return root;
    };
  }
  return set;
}

function sheetFor(doc, win, css) {
  try {
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync(css);
    return { sheet, el: null };
  } catch {
    const el = doc.createElement('style');
    el.setAttribute('data-abx', '');
    el.textContent = css;
    return { sheet: null, el };
  }
}

// selfTerms: optional Set of the session's self identifiers, shared across tabs like knownNames;
// account emails this document shows are added to it. Never persisted.
// full: blur all text and images of the page (private sites); fullCss: FULL_CSS (default) or FULL_BARS_CSS. The full
// look is independent of `enabled` (an "unblurred" export still hides private sites unless asked not to).
export function createBlur(doc, { opts = {}, knownNames = new Set(), selfTerms = null, blurNodes = null, enabled = true, guard = false, sliceMs = SLICE_MS, full = false, fullCss = FULL_CSS, onDirty, onAccount, onDetect, mediaId } = {}) {
  const win = doc.defaultView;
  if (!win) throw new Error('createBlur: document has no window');
  const hasHighlight = !!(win.CSS && win.CSS.highlights && win.Highlight);
  const hl = hasHighlight ? new win.Highlight() : null;
  const main = sheetFor(doc, win, BLUR_CSS + (opts.pageBlur ? '' : LEGACY_CSS));
  const guardSheet = sheetFor(doc, win, GUARD_CSS);
  const fullSheet = sheetFor(doc, win, fullCss);
  let fullOn = !!full;

  let on = enabled !== false;
  let options = { ...opts };
  const effOf = (o) => ({ ...o, knownNames, ...(selfTerms && { self: selfTerms }), onDetect });
  let eff = effOf(options);
  const siteOf = (o) => (o.site instanceof Set ? o.site : new Set(o.site || []));
  let site = siteOf(options);
  const ranges = new Map();          // Text -> Range[]
  const marks = new Map();           // Text | person Element -> element marked data-abx-blur="text"
  const queue = new Map();           // Node -> deep (bool)
  const partial = new Map();         // long Text -> { offset, matches }
  const auto = new Set();            // elements we blurred because of their value
  const manualIds = new Set();       // replay node ids blurred by click (survive rebuilds)
  const manualEls = new Set();
  const children = new Map();        // nested iframe element -> child instance
  const roots = new Set();           // shadow roots of this document (web components): styled, watched and scanned like it
  let job = null;                    // TreeWalker over a queued subtree
  let scheduled = false, guardOn = false, removed = 0, wantNodes = false, detached = false;
  let revision = 0;
  const invalidate = () => { revision++; onDirty?.(); };
  let budgetLeft = sliceMs, budgetAt = 0;
  const stats = { slices: 0, totalMs: 0, maxSliceMs: 0, syncMs: 0, nodes: 0, texts: 0, ranges: 0, rebuilds: 0, lastFullScanMs: 0 };
  let fullScanStart = 0;

  const me = { version: 0, rescanText: () => queueAll() };
  const group = peers(knownNames);
  group.members.add(me);

  // ---------- styles and highlight registration ----------
  function attachStyles() {
    for (const s of [main, guardSheet, fullSheet]) {
      if (s.sheet) {
        const list = doc.adoptedStyleSheets || [];
        if (!list.includes(s.sheet)) { try { doc.adoptedStyleSheets = [...list, s.sheet]; } catch { /* old engines */ } }
      } else if (!s.el.isConnected) {
        const parent = doc.head || doc.documentElement;
        if (parent) parent.appendChild(s.el);
      }
    }
    for (const root of roots) styleRoot(root);
    applyVisibility();
  }
  // A document's stylesheets and its mutation observer stop at a shadow root, so each root gets both.
  function styleRoot(root) {
    if (main.sheet) {
      const list = root.adoptedStyleSheets || [];
      if (!list.includes(main.sheet)) { try { root.adoptedStyleSheets = [...list, main.sheet]; } catch { /* old engines */ } }
    } else if (!root.querySelector('style[data-abx]')) {
      const el = main.el.cloneNode(true);
      root.appendChild(el);
    }
  }
  function ensureRoot(root) {
    if (!root || detached || roots.has(root)) return;
    roots.add(root);
    styleRoot(root);
    try { mo.observe(root, WATCH); } catch { /* not a node of this document */ }
  }
  function* scopes() {
    yield doc;
    for (const root of roots) { if (root.isConnected) yield root; else roots.delete(root); }
  }
  function setSheet(s, active) {
    if (s.sheet) s.sheet.disabled = !active;
    else s.el.media = active ? '' : 'not all';
  }
  function applyVisibility() {
    setSheet(main, on);
    setSheet(guardSheet, on && guardOn);
    setSheet(fullSheet, fullOn);
    if (!hl) return;
    const reg = win.CSS.highlights;
    if (on) { if (reg.get(HL) !== hl) reg.set(HL, hl); } else if (reg.get(HL) === hl) reg.delete(HL);
  }

  // ---------- queue ----------
  function enqueue(node, deep) {
    if (!node || detached) return;
    if (queue.has(node)) { if (deep) queue.set(node, true); } else queue.set(node, !!deep);
    schedule();
  }
  function queueAll() {
    invalidate();
    job = null;
    queue.clear();
    partial.clear();
    if (doc.documentElement) {
      fullScanStart = now();
      prelearn();
      me.version = group.version;
      enqueue(doc.documentElement, true);
    }
    wantNodes = true;
    schedule();
  }
  function schedule() {
    if (scheduled || detached) return;
    scheduled = true;
    raf(tick);
  }
  function tick() {
    scheduled = false;
    if (detached) return;
    budgetLeft = sliceMs; budgetAt = now();
    work(sliceMs);
    if (pendingOwn()) schedule();
  }
  function pendingOwn() { return queue.size + (job ? 1 : 0) + partial.size; }

  // ---------- scanning ----------
  function skipParent(el) {
    for (let p = el; p && p.nodeType === 1; p = p.parentNode) if (SKIP.has(p.nodeName)) return true;
    return false;
  }

  function makeWalker(root) {
    return doc.createTreeWalker(root, 0x1 | 0x4, {
      acceptNode: (n) => (n.nodeType === 1 && SKIP.has(n.nodeName) && n !== root ? 2 : 1),
    });
  }

  function work(budget, sync) {
    if (budget <= 0) return;
    const t0 = now();
    let n = 0;
    for (;;) {
      if (partial.size) {
        const [t, p] = partial.entries().next().value;
        partial.delete(t);
        scanText(t, p);
      } else if (job) {
        const node = job.nextNode();
        if (!node) { job = null; continue; }
        visit(node);
      } else if (queue.size) {
        const [node, deep] = queue.entries().next().value;
        queue.delete(node);
        if (!node.isConnected || node.ownerDocument !== doc) continue;
        if (node.nodeType === 3) {
          if (!skipParent(node.parentNode)) scanText(node);
        } else if (node.nodeType === 1) {
          if (skipParent(node)) continue;
          visit(node);
          if (deep && node.firstChild) job = makeWalker(node);
        } else if (node.nodeType === 11) {
          if (node.host && skipParent(node.host)) continue;
          if (node.firstChild) job = makeWalker(node);
        }
      } else break;
      if ((++n & 3) === 0 && now() - t0 >= budget) break;
    }
    const dt = now() - t0;
    budgetLeft -= dt;
    stats.slices++; stats.totalMs += dt; stats.nodes += n;
    if (sync) stats.syncMs = Math.max(stats.syncMs, dt);
    else if (dt > stats.maxSliceMs) stats.maxSliceMs = dt;
    if (!pendingOwn()) finishPass();
  }

  function finishPass() {
    if (fullScanStart) { stats.lastFullScanMs = now() - fullScanStart; fullScanStart = 0; }
    if (guardOn) { guardOn = false; applyVisibility(); }
    if (wantNodes) { wantNodes = false; applyBlurNodes(); }
    if (removed > 256) gc();
  }

  function visit(node) {
    if (node.nodeType === 3) { scanText(node); return; }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.nodeName;
    if (tag === 'IFRAME' || tag === 'FRAME') { ensureChild(el); return; }
    if (el.shadowRoot) { ensureRoot(el.shadowRoot); enqueue(el.shadowRoot, true); }
    if (manualIds.size) {
      const id = nodeId(el);
      if (id != null && manualIds.has(id) && el.getAttribute(ATTR) !== 'manual') { el.setAttribute(ATTR, 'manual'); manualEls.add(el); }
    }
    if (el.attributes.length) learnAccount(el);
    if (eff.pageBlur) checkImage(el);
    if (tag === 'IMG') {
      if (eff.names !== false && el.matches(D.AVATAR_SELECTORS)) {
        learn(el.getAttribute('alt')); learn(el.getAttribute('title')); learn(el.getAttribute('aria-label'));
      }
      return;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') { checkField(el); }
    if (eff.studioPage && eff.names !== false && tag === 'TD' && !el.childElementCount && el.cellIndex >= 0) {
      const label = headingRow(el.closest('table'), el.parentElement)?.cells[el.cellIndex]?.textContent.trim();
      const text = el.textContent.trim();
      if (label && D.heldPlace(text, eff, label)) unmark(el);
      else if (label && D.labelledName(label, text) || /^(?:(?:customer|contact|full|client) )?name$/i.test(label) && D.studioName(text)) person(el);
      else if (/^(?:company|business|organization)(?: name)?$/i.test(label) && text && text.length <= 80 && /\p{L}/u.test(text)) {
        if (D.blurItem(eff, 'companies', text)) mark(el, el);
        else unmark(el);
      }
      else if (el.attributes.length && isPerson(el)) person(el);
      else if (marks.has(el)) unmark(el);
    } else if (el.attributes.length && isPerson(el)) person(el);
    else if (personClass(el)) person(el);
    else if (tag === 'A') profileLink(el);
    else if (marks.has(el)) unmark(el);
  }

  function neighbor(node, side) {
    for (let i = 0; i < 5 && (node = node?.[side]); i++) {
      if (node.nodeType === 8 || node.nodeName === 'BR' || (node.nodeType === 3 && !node.data.trim())) continue;
      return node;
    }
  }

  const classPerson = el => !!el?.getAttribute && D.PERSON_CLASS.test(el.getAttribute('class') || '');
  // An element whose class names a person ("author", "assignee", "user-name") and whose own text is a name.
  function personClass(el) {
    const cls = el.getAttribute('class');
    if (eff.names === false || !cls || el.childElementCount || !D.PERSON_CLASS.test(cls) || el.closest('button,select,[role="button"]')) return false;
    const text = el.textContent.trim();
    return text.length <= 60 && !!D.studioName(text);
  }

  // The row that names a table's columns: its thead's first row, else a first row made only of th cells.
  function headingRow(table, row) {
    if (!table) return null;
    if (table.tHead?.rows[0]) return table.tHead.rows[0];
    const first = table.rows[0];
    return first && first !== row && first.cells.length && [...first.cells].every(c => c.nodeName === 'TH') ? first : null;
  }

  // a column heading (in a thead, scoped to its column, or in a table's first row), not a row header holding a value
  function headerCell(el) {
    if (el?.closest?.('thead')) return true;
    const th = el?.closest?.('th');
    if (!th || /^row/i.test(th.getAttribute('scope') || '')) return false;
    const row = th.parentElement;
    return /^col/i.test(th.getAttribute('scope') || '') || !row?.previousElementSibling && !row?.parentElement?.previousElementSibling;
  }

  // A name shown beside its label in another node: "Customer" then "Maria Okafor", <dt>/<dd>, or under a table header.
  function labelledMatch(t, text) {
    if (eff.names === false || !D.labelledName) return null;
    const name = text.trim();
    if (!name || name.length > 80 || headerCell(t.parentElement)) return null;
    const labels = [];
    const before = neighbor(t, 'previousSibling');
    if (before) labels.push(before.textContent);
    else {
      const parent = t.parentElement;
      const prior = parent && neighbor(parent, 'previousSibling');
      if (prior) labels.push(prior.textContent);
      const cell = parent?.closest?.('td,th');
      if (cell && cell.cellIndex >= 0) labels.push(headingRow(cell.closest('table'), cell.parentElement)?.cells[cell.cellIndex]?.textContent || '');
    }
    for (const label of labels) {
      const found = label && D.labelledName(label, name);
      if (!found || !D.blurItem(eff, 'names', found)) continue;
      learn(found);
      if (D.heldPlace(found, eff, label)) continue;
      const start = text.indexOf(found);
      return start < 0 ? null : { start, end: start + found.length, kind: 'name' };
    }
    return null;
  }

  function isPerson(el) {
    if (eff.studioPage && el.hasAttribute('data-name') && !el.hasAttribute('email') &&
        !D.studioName(el.getAttribute('data-name')) && el.matches('button,a,select,[role="button"]')) return false;
    if (el.matches(D.PERSON_SELECTORS)) return true;
    if (eff.names === false || !el.matches(NAME_FIELD) || el.closest('[itemtype],button,select,[role="button"]')) return false;
    return markedContact(D, site, el.textContent, direction => neighbor(el, direction < 0 ? 'previousSibling' : 'nextSibling')?.textContent);
  }

  // Anchor text of a link to a person's profile on a known social site (linkedin.com/in/…, github.com/<user>,
  // threads.net/@…, x.com/<user>, instagram.com/<user>) is a name or a handle.
  function profileLink(el) {
    const href = el.getAttribute('href');
    if (eff.names === false || !href || !D.profileHandle(href)) { if (marks.get(el) === el) unmark(el); return; }
    const text = el.textContent || '';
    learn(text);
    if (!text.trim() || text.length > PERSON_TEXT_MAX || !D.blurItem(eff, 'names', text)) unmark(el);
    else mark(el, el);
  }

  function personText(el) {
    const text = el.textContent || '';
    if (!eff.studioPage) return text;
    const name = D.studioName(text);
    if (!name) return '';
    const marked = el.childElementCount && D.studioName(el.getAttribute('data-name'));
    return marked && name !== marked && name.includes(marked) ? '' : name;
  }

  function person(el) {
    const text = personText(el);
    if (eff.names !== false) {
      learn(el.getAttribute('name'));
      if (eff.studioPage) learn(el.getAttribute('data-name'));
      learn(text);
      const aria = el.getAttribute('aria-label');
      if (aria && /^From:/i.test(aria)) learn(aria);
    }
    const place = eff.names !== false && D.heldPlace(text.trim(), eff) && !el.matches('[email],[data-hovercard-id],[data-hovercard-owner-id],[itemtype*="Person"] *,[aria-label^="From:"]') && !D.PERSON_CLASS.test(el.getAttribute('class') || '');
    if (place || !text.trim() || text.length > PERSON_TEXT_MAX || eff.studioPage && eff.names === false || !D.blurItem(eff, 'names', text)) unmark(el);
    else mark(el, el);
  }

  function mark(key, el) {
    const prev = marks.get(key);
    if (prev && prev !== el) unmark(key);
    marks.set(key, el);
    if (!el.hasAttribute(ATTR)) el.setAttribute(ATTR, 'text');
  }
  function unmark(key) {
    const el = marks.get(key);
    if (!el) return;
    marks.delete(key);
    for (const [k, v] of marks) if (v === el) return; // still claimed by another key
    if (el.getAttribute(ATTR) === 'text') el.removeAttribute(ATTR);
  }

  function autoMask(el, hit) {
    if (hit && !el.hasAttribute(ATTR)) { el.setAttribute(ATTR, 'auto'); auto.add(el); }
    else if (!hit && auto.has(el)) { auto.delete(el); if (el.getAttribute(ATTR) === 'auto') el.removeAttribute(ATTR); }
  }

  function checkImage(el) {
    const image = el.localName === 'img' || el.localName === 'svg';
    const cover = el.hasAttribute('data-abx-cover');
    if (!image && !cover && !el.hasAttribute('style') && !el.classList.length && !el.id) return;
    if (cover) el.removeAttribute('data-abx-cover');
    const src = image ? el.getAttribute('src') || '' : win.getComputedStyle(el).backgroundImage;
    if (!image && !src.includes('url(')) {
      if (auto.has(el) && !el.matches('input,textarea,select')) autoMask(el, false);
      return;
    }
    const label = el.getAttribute('alt') || el.getAttribute('aria-label') || el.getAttribute('title') || '';
    const logo = el.hasAttribute('data-abx-logo') || /logo/i.test(`${label} ${el.id} ${el.getAttribute('class')} ${src.slice(0, 256).split('data:')[0]}`) || src.includes('#abx-logo') ||
      el.closest('header,nav,[role="banner"],[role="navigation"]');
    const kind = logo ? 'logos' : 'images';
    const id = mediaId?.(el) ?? nodeId(el);
    const hint = el.id || (el.localName === 'svg' ? 'Graphic' : image ? 'Picture' : 'Background');
    const hit = D.blurItem(eff, kind, `${id}:${label}`, label || `${hint} · ${String(id).split(':').at(-1)}`);
    if (!image && (el.childElementCount || el.textContent.trim())) {
      if (hit) el.setAttribute('data-abx-cover', '');
    } else autoMask(el, hit);
  }

  function checkField(el) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') return autoMask(el, false);
    const value = el.value != null ? String(el.value) : '';
    const nameField = el.matches(D.NAME_AUTOCOMPLETE_SELECTOR);
    if (nameField) {
      if (eff.names !== false && value && !/^\*+$/.test(value)) learn(value);
      if (!eff.pageBlur) return;
    }
    if (eff.pageBlur && value && !/^\*+$/.test(value)) {
      const hint = `${el.getAttribute('autocomplete') || ''} ${el.name || ''} ${el.id} ${el.labels?.[0]?.textContent || ''}`;
      const category = type === 'email' || /\be-?mail\b/i.test(hint) ? 'emails' :
        type === 'tel' || /\b(?:phone|telephone|mobile|tel)\b/i.test(hint) ? 'phones' :
        /\b(?:company|organization)\b/i.test(hint) ? 'companies' :
        nameField || /\b(?:(?:full|contact|customer|first|last)[ _-]?name|custname)\b/i.test(hint) ? 'names' :
        /\b(?:street-address|address-line[1-3]|street address)\b/i.test(hint) ? 'addresses' : null;
      if (category && D.blurItem(eff, category, value)) return autoMask(el, true);
    }
    autoMask(el, value.length > 0 && !/^\*+$/.test(value) && D.findAll(value, eff).length > 0);
  }

  function scanText(t, progress) {
    const text = t.data;
    stats.texts++;
    if (!text || text.length < 2) { dropRanges(t); unmark(t); return; }
    const around = !progress && text.length <= D.MAX_SCAN - 300 && eff.names !== false && D.mentionsPlace(text) ? inlineContext(t, NAV) : null;
    if (around) seePlaces(around.lead + text + around.tail, false);
    let matches;
    if (text.length <= D.MAX_SCAN) {
      // "Mr. <b>Porto</b>" and "<span>Paris</span> Jackson": what stands around a place says which it is
      matches = around && (around.lead || around.tail) ? D.findInContext(around, eff) : D.findSensitive(text, eff);
      const split = D.runsOn(text, () => ({ lead: inlineText(t, -1, NAV), tail: inlineText(t, 1, NAV) }));
      if (split) matches = D.withSplit(matches, split, eff);
    } else {
      // Page a long text node through 10 kB windows, one window per visit.
      const p = progress && progress.len === text.length ? progress : { offset: 0, matches: [], len: text.length };
      D.findSensitive(text, eff, p.offset, p.matches);
      p.offset += D.MAX_SCAN;
      if (p.offset < text.length) { partial.set(t, p); return; }
      matches = p.matches;
    }
    if (!matches.some(m => m.kind === 'name')) {
      const named = labelledMatch(t, text);
      if (named && !matches.some(m => m.start < named.end && m.end > named.start)) matches = [...matches, named].sort((a, b) => a.start - b.start);
    }
    const signals = matches.some(m => m.contacts) ? matches.flatMap(m => m.contacts || m) : matches;
    if (eff.names !== false) {
      for (const m of matches) if (m.kind === 'name' && !m.company && !m.word) learn(text.slice(m.start, m.end));
      if (signals.some(m => m.kind === 'email' || m.kind === 'phone')) {
        for (const node of [t, t.parentElement]) for (const side of SIDES) {
          const field = neighbor(node, side);
          if (field?.nodeType === 1 && field.matches(NAME_FIELD) && !marks.has(field)) enqueue(field, false);
        }
      }
    }
    if (selfTerms && signals.length && /(?:signed|logged) in as/i.test(text)) {
      for (const m of signals) if (m.kind === 'email') learnSelf(text.slice(m.start, m.end));
    }
    const parent = t.parentNode;
    if (matches.length && parent && parent.nodeType === 1 && parent.childNodes.length === 1 && parent !== doc.body && wholly(text, matches)) {
      dropRanges(t);
      mark(t, parent);
      return;
    }
    unmark(t);
    const old = ranges.get(t);
    if (old && old.length === matches.length &&
      old.every((r, i) => r.startContainer === t && r.startOffset === matches[i].start && r.endOffset === matches[i].end)) return;
    if (old) dropRanges(t);
    if (!matches.length) return;
    const rs = [];
    for (const m of matches) {
      const r = doc.createRange();
      r.setStart(t, m.start);
      r.setEnd(t, Math.min(m.end, text.length));
      rs.push(r);
    }
    addRanges(t, rs);
  }

  function wholly(text, matches) {
    let last = 0;
    for (const m of matches) { if (!FILLER.test(text.slice(last, m.start))) return false; last = m.end; }
    return FILLER.test(text.slice(last));
  }

  function addRanges(key, rs) {
    ranges.set(key, rs);
    if (hl) for (const r of rs) hl.add(r);
    stats.ranges += rs.length;
  }
  function dropRanges(key) {
    const rs = ranges.get(key);
    if (!rs) return;
    ranges.delete(key);
    if (hl) for (const r of rs) hl.delete(r);
  }
  function gc() {
    removed = 0;
    for (const key of ranges.keys()) if (!key.isConnected || key.ownerDocument !== doc) dropRanges(key);
    for (const key of [...marks.keys()]) if (!key.isConnected) unmark(key);
    for (const el of auto) if (!el.isConnected) auto.delete(el);
    for (const el of manualEls) if (!el.isConnected) manualEls.delete(el);
    for (const [frame, child] of children) if (!frame.isConnected) { child.detach(); children.delete(frame); }
  }

  // ---------- names ----------
  // Names the page marks up (senders, avatars, name fields) are collected before the text pass,
  // so one pass usually suffices instead of a second pass per newly learned name.
  function prelearn() {
    for (const scope of scopes()) {
      for (const el of scope.querySelectorAll('[aria-label*="@"],[title*="@"]')) learnAccount(el);
      if (eff.names === false) continue;
      for (const el of scope.querySelectorAll('title,h1')) seePlaces(el.textContent.trim(), true);
      for (const el of scope.querySelectorAll(PERSON_FIELDS)) {
        if (!isPerson(el)) continue;
        const text = personText(el);
        if (text.length <= PERSON_TEXT_MAX) learn(text);
        if (eff.studioPage) learn(el.getAttribute('data-name'));
        learn(el.getAttribute('name'));
      }
      for (const el of scope.querySelectorAll(D.AVATAR_SELECTORS)) { learn(el.getAttribute('alt')); learn(el.getAttribute('title')); }
      for (const el of scope.querySelectorAll(D.NAME_AUTOCOMPLETE_SELECTOR)) if (el.value && !/^\*+$/.test(el.value)) learn(el.value);
    }
  }

  function learnAccount(el) {
    if (eff.names !== false) for (const label of [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('alt')]) learn(D.avatarLabelName(label));
    for (const label of [el.getAttribute('aria-label'), el.getAttribute('title')]) {
      if (!label?.includes('@') || !ACCOUNT.test(label)) continue;
      if (selfTerms) learnSelf(label);
      if (eff.names === false) continue;
      for (const name of accountDisplayNames(label, D)) {
        if (knownNames.has(name)) continue;
        knownNames.add(name);
        group.version++;
        bump();
        if (onAccount) queueMicrotask(onAccount);
      }
    }
  }

  function learn(raw) {
    if (!raw || eff.names === false) return;
    const name = eff.studioPage ? D.studioName(raw) : D.cleanName(raw);
    if (!name || knownNames.has(name)) return;
    knownNames.add(name);
    group.version++;
    const words = name.split(' ');
    // "Zainab Malik" also hides "Hi Zainab," elsewhere, where the word is written as a name (detect.js nameWords); short
    // words, common words and site words ("Job", "Gen", "Google") are never added on their own (over-blur).
    if (words.length >= 2 && words.length <= 3 && !D.isPlaceName(name)) for (const w of words) if (D.isNameLike(w) && D.wordOk(w, site)) knownNames.add(w);
    markPlaces();
    bump();
  }

  // The places this session's pages use as places (detect.js placesUsed); those that are also part of a learned name
  // are kept with the names, so the word stays readable where it is the place.
  function seePlaces(text, title) {
    if (eff.names === false) return;
    let added = false;
    for (const p of D.placesUsed(text, title)) if (!group.places.has(p)) { group.places.add(p); added = true; }
    if (added && markPlaces()) bump();
  }
  function markPlaces() {
    const size = knownNames.size;
    if (group.places.size) for (const mark of D.placeMarks(group.places, knownNames)) knownNames.add(mark);
    if (knownNames.size === size) return false;
    group.version++;
    return true;
  }

  // Account emails the page names become session terms (their local part, see detect.selfTermsFromEmail).
  function learnSelf(text) {
    let added = false;
    for (const t of D.selfIdentifiers([text])) if (!selfTerms.has(t)) { selfTerms.add(t); added = true; }
    if (!added) return;
    group.version++;
    bump();
  }

  function bump() {
    if (!group.timer) {
      group.timer = setTimeout(() => {
        group.timer = 0;
        for (const m of group.members) if (m.version < group.version) m.rescanText();
      }, 150);
    }
  }

  // ---------- nested iframes (recorded same-origin frames) ----------
  function ensureChild(frame) {
    let cd = null;
    try { cd = frame.contentDocument; } catch { cd = null; }
    const cur = children.get(frame);
    if (cur && cur.doc === cd) return;
    invalidate();
    if (cur) { cur.detach(); children.delete(frame); }
    if (!frame.__abxLoad) {
      frame.__abxLoad = true;
      frame.addEventListener('load', () => { if (!detached) ensureChild(frame); });
    }
    if (!cd || !cd.defaultView) return;
    const child = createBlur(cd, { opts: options, knownNames, selfTerms, blurNodes: null, enabled: on, guard, sliceMs, full: fullOn, fullCss, onDirty: invalidate, onAccount, onDetect, mediaId });
    children.set(frame, child);
  }

  // ---------- element blur ----------
  function nodeId(n) {
    const sn = n && n.__sn;
    return sn && typeof sn.id === 'number' ? sn.id : null;
  }
  function applyBlurNodes() {
    if (typeof blurNodes !== 'function') return;
    let list;
    try { list = blurNodes(); } catch { list = null; }
    if (!list) return;
    for (const n of list) {
      if (!n || !n.isConnected || n.ownerDocument !== doc) continue;
      if (n.nodeType === 1) { const v = n.getAttribute(ATTR); if (v !== 'manual' && v !== 'session') n.setAttribute(ATTR, 'session'); }
      else if (n.nodeType === 3 && !ranges.has(n)) {
        const r = doc.createRange();
        r.selectNodeContents(n);
        addRanges(n, [r]);
      }
    }
  }
  function blurElement(target) {
    let el = target && target.nodeType === 3 ? target.parentElement : target;
    if (!el || el.nodeType !== 1) return null;
    el.setAttribute(ATTR, 'manual');
    manualEls.add(el);
    for (const [k, v] of marks) if (v === el) marks.delete(k);
    const id = nodeId(el);
    if (id != null) manualIds.add(id);
    return { nodeId: id, text: (el.textContent || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
  }
  function unblurElement(target) {
    const el = target && target.nodeType === 3 ? target.parentElement : target;
    if (!el || el.nodeType !== 1) return;
    manualEls.delete(el);
    const id = nodeId(el);
    if (id != null) manualIds.delete(id);
    if (el.getAttribute(ATTR) === 'manual' || el.getAttribute(ATTR) === 'session') el.removeAttribute(ATTR);
    for (const [k, v] of marks) if (v === el) marks.delete(k);
    enqueue(el, true);
  }

  // ---------- document rebuilds and mutations ----------
  function rebuild() {
    stats.rebuilds++;
    if (hl) hl.clear();
    ranges.clear();
    marks.clear();
    auto.clear();
    manualEls.clear();
    for (const c of children.values()) c.detach();
    children.clear();
    roots.clear();
    attachStyles();
    if (guard) { guardOn = true; applyVisibility(); }
    queueAll();
  }

  // A replay lifts a class from the page's root and sets it again at every step. When the root's class ends as it
  // began, nothing changed: the page keeps its marks and does not count as a new picture.
  const rootOnly = (rec) => rec.type === 'attributes' && rec.attributeName === 'class' && rec.target === doc.documentElement;
  function onMutations(records) {
    const first = records.find(rootOnly);
    if (first && first.oldValue === doc.documentElement.getAttribute('class')) records = records.filter((rec) => !rootOnly(rec));
    if (!records.length) return;
    invalidate();
    let rebuilt = false;
    for (const rec of records) {
      const t = rec.target;
      if (rec.type === 'childList') {
        if (t === doc) {
          for (const n of rec.addedNodes) if (n.nodeType === 1) rebuilt = true;
          continue;
        }
        for (const n of rec.addedNodes) {
          if (n.nodeType === 1) enqueue(n, true);
          else if (n.nodeType === 3) enqueue(n, false);
        }
        if (rec.removedNodes.length) removed += rec.removedNodes.length;
        if (rec.addedNodes.length) wantNodes = true;
        if (eff.studioPage) {
          for (const n of rec.removedNodes) if (n.nodeType === 3) unmark(n);
          if (t.nodeName === 'TD') enqueue(t, false);
          if (t.childNodes.length > 1 && t.getAttribute?.(ATTR) === 'text') {
            for (const n of t.childNodes) if (marks.has(n)) enqueue(n, false);
          }
        }
        // A person-marked element's text changed: re-check the nearest one.
        if (t.nodeType === 1 && t.closest) { const p = t.closest(PERSON_FIELDS); if (p) enqueue(p, false); }
        if (t.nodeType === 1 && classPerson(t)) enqueue(t, false);
      } else if (rec.type === 'characterData') {
        enqueue(t, false);
        if (eff.studioPage && t.parentElement?.nodeName === 'TD') enqueue(t.parentElement, false);
        const p = t.parentElement && t.parentElement.closest(PERSON_FIELDS);
        if (p) enqueue(p, false);
        if (classPerson(t.parentElement)) enqueue(t.parentElement, false);
      } else if (rec.type === 'attributes') {
        if (rec.attributeName === ATTR) continue;
        enqueue(t, false);
      }
    }
    if (rebuilt) { rebuild(); work(REBUILD_MS, true); }
    else {
      if (now() - budgetAt > 16) { budgetLeft = sliceMs; budgetAt = now(); }
      work(budgetLeft);
    }
    if (pendingOwn()) schedule();
  }

  const WATCH = { childList: true, subtree: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: [...WATCHED_ATTRS, 'type', 'src', 'class', 'style', 'data-abx-logo'] };
  const mo = new MutationObserver(onMutations);
  mo.observe(doc, WATCH);
  // A shadow root attached to an element that is already in the document makes no mutation record: it is seen
  // through the window's attachShadow, so its content is scanned from the first node put into it.
  const onShadow = (root) => { if (root && root.ownerDocument === doc) ensureRoot(root); };
  shadowHooks(win).add(onShadow);

  function checkFields() {
    if (detached || !doc.documentElement) return;
    for (const scope of scopes()) for (const el of scope.querySelectorAll('input,textarea,select')) checkField(el);
  }
  const sweep = setInterval(checkFields, INPUT_SWEEP_MS);

  attachStyles();
  if (doc.documentElement) {
    if (guard) { guardOn = true; applyVisibility(); }
    queueAll();
    work(REBUILD_MS, true);
  }

  const api = {
    doc,
    get revision() { return revision; },
    get pending() {
      let p = pendingOwn();
      for (const c of children.values()) p += c.pending;
      return p;
    },
    // how much has been looked at so far: a scan that is slow still moves
    get scanned() {
      let n = stats.nodes;
      for (const c of children.values()) n += c.scanned;
      return n;
    },
    get enabled() { return on; },
    get full() { return fullOn; },
    // For renderers that serialise the document instead of painting it: the marked spans of a text node, the
    // detector with this instance's current terms, and a synchronous drain for documents that get no frames.
    get terms() { return group.version; },
    ranges(node) {
      const rs = ranges.get(node);
      return rs ? rs.map((r) => [r.startOffset, r.endOffset]) : null;
    },
    check(text) { return D.findSensitive(text, eff); },
    field(el) { if (!detached && el?.matches?.('input,textarea,select')) checkField(el); },
    flush(budget = 50) {
      if (detached) return 0;
      if (eff.pageBlur) checkFields();
      const until = now() + budget;
      for (;;) {
        if (me.version < group.version) me.rescanText();
        if (!pendingOwn()) break;
        const left = until - now();
        if (left <= 0) break;
        work(left, true);
      }
      let p = pendingOwn();
      for (const c of children.values()) p += c.flush(Math.max(1, until - now()));
      return p;
    },
    setFull(v) {
      v = !!v;
      if (v === fullOn) return;
      fullOn = v;
      applyVisibility();
      for (const c of children.values()) c.setFull(v);
    },
    stats,
    setEnabled(v) {
      on = !!v;
      applyVisibility();
      for (const c of children.values()) c.setEnabled(on);
    },
    setOptions(o) {
      if (!!o.pageBlur !== !!options.pageBlur) {
        const css = BLUR_CSS + (o.pageBlur ? '' : LEGACY_CSS);
        if (main.sheet) main.sheet.replaceSync(css);
        else main.el.textContent = css;
      }
      options = { ...o };
      eff = effOf(options);
      site = siteOf(options);
      for (const c of children.values()) c.setOptions(options);
      for (const el of auto) if (el.getAttribute(ATTR) === 'auto') el.removeAttribute(ATTR);
      auto.clear();
      queueAll();
    },
    rescan() {
      if (hl) hl.clear();
      ranges.clear();
      for (const key of [...marks.keys()]) unmark(key);
      attachStyles();
      for (const c of children.values()) c.rescan();
      queueAll();
    },
    setGuard(v) {
      guard = !!v;
      if (!guard && guardOn) { guardOn = false; applyVisibility(); }
      for (const c of children.values()) c.setGuard(guard);
    },
    blurElement,
    unblurElement,
    detach() {
      if (detached) return;
      detached = true;
      mo.disconnect();
      clearInterval(sweep);
      try { shadowHooks(win).delete(onShadow); } catch { /* window gone */ }
      group.members.delete(me);
      for (const c of children.values()) c.detach();
      children.clear();
      if (hl) {
        hl.clear();
        try { if (win.CSS.highlights.get(HL) === hl) win.CSS.highlights.delete(HL); } catch { /* window gone */ }
      }
      for (const s of [main, guardSheet, fullSheet]) {
        if (s.sheet) { try { doc.adoptedStyleSheets = (doc.adoptedStyleSheets || []).filter((x) => x !== s.sheet); } catch { /* gone */ } }
        else if (s.el.isConnected) s.el.remove();
      }
      for (const el of [...auto, ...manualEls]) el.removeAttribute(ATTR);
      for (const root of roots) {
        if (main.sheet) { try { root.adoptedStyleSheets = (root.adoptedStyleSheets || []).filter((x) => x !== main.sheet); } catch { /* gone */ } }
        else for (const el of root.querySelectorAll('style[data-abx]')) el.remove();
        for (const el of root.querySelectorAll(`[${ATTR}]`)) el.removeAttribute(ATTR);
      }
      roots.clear();
      for (const el of doc.querySelectorAll(`[${ATTR}]`)) el.removeAttribute(ATTR);
      for (const el of doc.querySelectorAll('[data-abx-cover]')) el.removeAttribute('data-abx-cover');
      auto.clear(); manualEls.clear(); ranges.clear(); marks.clear(); queue.clear(); partial.clear(); job = null;
    },
  };
  return api;
}

// ---------- UI text ----------
// Escaped HTML with every detected match as a <span class="abx-redact"> of bullets (styles in stage/blur.css).
// The matched text itself is never in the DOM; Reveal re-renders with plain text.
export function blurHtml(text, opts = {}) {
  return redactHtml(text, opts, 'abx-redact');
}

// Click-to-blur target under a point in the replay document's own viewport coordinates
// (divide the stage offset by the replayer's scale first). Prefers the smallest element that
// shows text directly, or an image-like element.
const MEDIA = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'PICTURE', 'INPUT', 'TEXTAREA', 'SELECT', 'IFRAME']);
export function hitTestElement(doc, x, y) {
  if (!doc || typeof doc.elementsFromPoint !== 'function') return null;
  const stack = doc.elementsFromPoint(x, y);
  let best = null, bestArea = Infinity, fallback = null;
  for (let el of stack) {
    if (el === doc.documentElement || el === doc.body) continue;
    if (el.ownerSVGElement) el = el.ownerSVGElement;
    if (!fallback) fallback = el;
    const tag = el.nodeName.toUpperCase();
    let ok = MEDIA.has(tag);
    if (!ok) for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && c.data.trim()) { ok = true; break; }
    if (!ok) continue;
    const r = el.getBoundingClientRect();
    const area = r.width * r.height;
    if (area > 0 && area < bestArea) { best = el; bestArea = area; }
  }
  return best || fallback;
}
