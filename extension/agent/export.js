import { protectedStep, studioOnly } from '../core/conversation.js';

// Closed, versioned projection of a recording for the redacted agent export (recording.export without raw).
// It rebuilds a new session file from an allow-list: every field it emits is one it knows how to sanitise, and
// anything else (unknown event types and sources, unknown node types, attributes, custom events, session or tab
// fields) is dropped, never copied. What survives:
//   - page structure: element tags, hashed class and id names (consistent within one file, salted per export),
//     numeric/keyword attributes, and CSS rebuilt from safe declarations only (no strings, url(), content,
//     escapes, attribute selectors or at-rules other than @media/@supports);
//   - every page text, comment and textarea content masked with bullets ('•', whitespace kept);
//   - pointer, scroll, viewport, click and input timing (input text masked here);
//   - steps as generic actions ("Clicked an item", "Went to <host>"); agent markers through the detectors;
//   - tab and session metadata as numbers, origins and host names.
// Dropped: link and image addresses (src, href, srcset, data URLs), titles, alt/aria/placeholder/value/data-*
// attributes, inline style strings that fail the CSS check, canvas, fonts, stylesheet-rule events, logs, plugins,
// favicons, blur terms, site lists, click-to-blur text and the typed-echo key and tags.
// Pure: no chrome.* calls; runs in the service worker and under node:test.

export const EXPORT_PROJECTION = 1;

const MASK = '•';
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const int = (x) => (Number.isInteger(x) ? x : 0);
const bool = (x) => x === true;
export const maskText = (s) => (typeof s === 'string' ? s.replace(/\S/gu, MASK) : '');

function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function originOf(u) {
  try { const x = new URL(String(u)); return /^https?:$/.test(x.protocol) ? x.origin + '/' : ''; } catch (e) { return ''; }
}
export function hostOf(u) { try { return new URL(String(u)).hostname; } catch (e) { return ''; } }

// ---------- CSS vocabulary ----------
// Everything an author can name (classes, ids, custom properties, font and animation names, unknown elements and
// keywords) is hashed; only the words below pass through as written. Rendering degrades gracefully where a word is
// missing from these lists (a hashed keyword is an invalid value, so the browser falls back to the default).
const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
const PROP_WORDS = words(`accent align all animation appearance aspect ratio backdrop backface background bottom box block border
  break caption caret clear clip color column columns contain container content counter cursor direction display empty end
  fill filter flex flow font gap grid height hyphens image inline inset isolation justify left letter line list margin mask
  max min mix blend object fit position offset opacity order orientation outline overflow overscroll padding page perspective
  place pointer events resize right rotate row rows scale scroll scrollbar shadow shape size snap behavior start stroke tab
  table layout text top touch action transform transition translate unicode bidi user select vertical visibility white space
  width will change word wrap writing mode z index items self area areas template auto basis grow shrink family weight style
  variant stretch kerning decoration underline thickness emphasis indent overflow rendering spacing radius collapse spacing
  attachment origin repeat sizing type delay duration iteration count name play state timing function property sizing
  rule span gutter color adjust interpolation smoothing osx webkit print scheme fill opacity dasharray dashoffset linecap
  linejoin miterlimit anchor inner outer stop cx cy x y r rx ry d paint vector effect content visibility sticky clamp
  orphans widows quotes hanging punctuation tap highlight overflow anchor contain intrinsic`);
const KEYWORDS = words(`auto none normal inherit initial unset revert revert-layer important block inline inline-block flex inline-flex
  grid inline-grid contents table table-row table-cell table-column table-row-group table-header-group table-footer-group
  table-caption table-column-group list-item flow-root run-in hidden visible collapse scroll clip static relative absolute
  fixed sticky left right center top bottom middle baseline sub super text-top text-bottom start end justify stretch
  space-between space-around space-evenly flex-start flex-end self-start self-end row row-reverse column column-reverse wrap
  nowrap wrap-reverse dense solid dashed dotted double groove ridge inset outset bold bolder lighter italic oblique
  small-caps uppercase lowercase capitalize underline overline line-through pre pre-wrap pre-line break-spaces break-word
  break-all keep-all anywhere ellipsis pointer default text move grab grabbing not-allowed wait progress help crosshair
  zoom-in zoom-out col-resize row-resize n-resize e-resize s-resize w-resize ne-resize nw-resize se-resize sw-resize
  ew-resize ns-resize nesw-resize nwse-resize all-scroll context-menu cell vertical-text alias copy no-drop
  cover contain fill repeat no-repeat repeat-x repeat-y round space border-box content-box padding-box local fixed
  ease ease-in ease-out ease-in-out linear step-start step-end steps cubic-bezier infinite alternate alternate-reverse reverse
  forwards backwards both running paused transparent currentcolor serif sans-serif monospace cursive fantasy system-ui
  ui-serif ui-sans-serif ui-monospace ui-rounded emoji math fangsong medium thin thick larger smaller xx-small x-small small
  large x-large xx-large xxx-large min-content max-content fit-content disc circle square decimal outside inside
  ltr rtl horizontal-tb vertical-rl vertical-lr isolate multiply screen overlay darken lighten color-dodge color-burn
  hard-light soft-light difference exclusion hue saturation color luminosity smooth instant manual mandatory proximity
  x y block-start inline-start both-edges first last of span and or not only screen print landscape portrait hover any
  coarse fine light dark reduce no-preference more less forced high contrast antialiased subpixel-antialiased grayscale
  optimizelegibility optimizespeed geometricprecision crisp-edges pixelated nonzero evenodd butt miter bevel
  stroke stroke-box view-box fill-box margin-box size inline-size layout paint style strict balance pretty stable
  scroll-position contents transform opacity left right auto-fill auto-fit minmax repeat subgrid masonry odd even n
  calc min max clamp var env rgb rgba hsl hsla hwb lab lch oklab oklch color-mix light-dark translate translatex translatey
  translatez translate3d scale scalex scaley scalez scale3d rotate rotatex rotatey rotatez rotate3d skew skewx skewy matrix
  matrix3d perspective blur brightness drop-shadow invert sepia saturate hue-rotate linear-gradient radial-gradient
  conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient to at closest-side
  farthest-side closest-corner farthest-corner ellipse inset polygon path circle fit-content from deg rad turn grad
  width height device-width device-height orientation prefers-color-scheme prefers-reduced-motion min-width max-width
  min-height max-height aspect-ratio resolution dppx dpi pointer any-pointer any-hover display-mode standalone
  browser minimal-ui fullscreen supports selector display prefers-contrast forced-colors active embed isolate-override
  plaintext match-parent mixed upright sideways safe unsafe legacy first-baseline last-baseline anchor-center`);
const NAMED_COLORS = words(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown
  burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
  darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue
  darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite
  forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory
  khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen
  lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
  limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive
  olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum
  powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver
  skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder field
  fieldtext highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext`);
const UNITS = words(`px em rem vh vw vmin vmax vb vi svh svw lvh lvw dvh dvw ch ex cap ic lh rlh cm mm q in pt pc deg rad grad turn
  s ms hz khz fr dpi dpcm dppx x cqw cqh cqi cqb cqmin cqmax`);
const TAGS = words(`html head body title base link meta style script noscript template slot main header footer nav section article
  aside address h1 h2 h3 h4 h5 h6 hgroup p hr pre blockquote ol ul li dl dt dd figure figcaption div a em strong small s cite q
  dfn abbr ruby rt rp data time code var samp kbd sub sup i b u mark bdi bdo span br wbr ins del picture source img iframe
  embed object param video audio track map area table caption colgroup col tbody thead tfoot tr td th form label input button
  select datalist optgroup option textarea output progress meter fieldset legend details summary dialog menu canvas search
  font center big tt strike frame frameset marquee
  svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textpath lineargradient radialgradient stop
  clippath mask pattern filter image foreignobject marker desc metadata switch view animate animatetransform animatemotion
  set feblend fecolormatrix fecomponenttransfer fecomposite feconvolvematrix fediffuselighting fedisplacementmap fedropshadow
  feflood fefunca fefuncb fefuncg fefuncr fegaussianblur feimage femerge femergenode femorphology feoffset fespecularlighting
  fetile feturbulence fedistantlight fepointlight fespotlight math mi mn mo ms mtext mrow msup msub mfrac msqrt mroot`);
const PSEUDO = words(`hover active focus focus-visible focus-within visited link any-link checked disabled enabled required optional
  read-only read-write placeholder-shown default indeterminate valid invalid in-range out-of-range empty root target first-child
  last-child only-child first-of-type last-of-type only-of-type nth-child nth-last-child nth-of-type nth-last-of-type not is
  where has lang dir before after first-letter first-line selection placeholder marker backdrop file-selector-button
  -webkit-scrollbar -webkit-scrollbar-thumb -webkit-scrollbar-track -webkit-scrollbar-corner -webkit-scrollbar-button
  -webkit-scrollbar-track-piece -webkit-inner-spin-button -webkit-outer-spin-button -webkit-search-cancel-button
  -webkit-input-placeholder -webkit-details-marker -webkit-autofill -moz-placeholder -moz-focus-inner -ms-clear -ms-expand
  modal fullscreen open popover-open autofill host part defined playing paused state odd even n of`);

// ---------- CSS ----------
const SAFE_VALUE = /^[\w\s#%.,()+\-*/!]*$/;
const BAD_VALUE = /url\(|attr\(|image-set|image\(|expression|element\(|src\(|-moz-binding|behavior/i;
const BAD_PROPS = new Set(['content', 'quotes', 'behavior', 'binding', 'grid-template-areas', 'grid-area', 'font-feature-settings', 'font-variation-settings', 'counter-set', 'counter-reset', 'counter-increment', 'string-set']);
const VENDOR = /^-(webkit|moz|ms|o)-/;
const bare = (w) => w.toLowerCase().replace(VENDOR, '');
const known = (w) => KEYWORDS.has(w) || NAMED_COLORS.has(w) || KEYWORDS.has(bare(w));
function safeProp(prop, H) {
  prop = String(prop).trim();
  if (prop.startsWith('--')) return /^--[\w-]{1,100}$/.test(prop) ? '--' + H(prop.slice(2)) : null;
  prop = prop.toLowerCase();
  if (!/^-?[a-z][a-z0-9-]{0,60}$/.test(prop) || BAD_PROPS.has(bare(prop))) return null;
  return bare(prop).split('-').every((w) => PROP_WORDS.has(w)) ? prop : null;
}
// Values: numbers with known units, hex colours and known keywords pass; custom properties and any other word
// (font, animation and grid names, unknown keywords) are hashed; strings, url() and escapes drop the declaration.
const TOKEN = /(--[\w-]+)|(\d*\.?\d+(?:e[+-]?\d+)?)([a-z%]*)|(#[0-9a-f]{3,8})(?![\w-])|(-?[a-z_][\w-]*)/gi;
function safeValue(value, H) {
  value = String(value).trim();
  if (!value || value.length > 400 || !SAFE_VALUE.test(value) || BAD_VALUE.test(value)) return null;
  let bad = false;
  const out = value.replace(TOKEN, (m, cp, n, unit, hex, id) => {
    if (cp) return '--' + H(cp.slice(2));
    if (n !== undefined) { if (unit && unit !== '%' && !UNITS.has(unit.toLowerCase())) bad = true; return m; }
    if (hex) return m;
    return known(id.toLowerCase()) ? id : H(id);
  });
  return bad ? null : out;
}
function safeDecl(prop, value, H) {
  const p = safeProp(prop, H);
  const v = p && safeValue(value, H);
  return p && v ? p + ':' + v : null;
}
function declarations(block, H) {
  const out = [];
  for (const d of block.split(';')) {
    if (/[\\"']/.test(d)) continue;
    const i = d.indexOf(':');
    if (i < 1) continue;
    const s = safeDecl(d.slice(0, i), d.slice(i + 1), H);
    if (s) out.push(s);
  }
  return out.join(';');
}
// Media queries and media attributes: only known features, keywords and units.
function mediaOk(q) {
  if (typeof q !== 'string' || q.length > 300 || !/^[\w\s():,.<>=/-]*$/.test(q)) return false;
  for (const m of q.matchAll(/(\d*\.?\d+)([a-z%]*)|(-?[a-z_][\w-]*)/gi)) {
    if (m[1] !== undefined) { if (m[2] && m[2] !== '%' && !UNITS.has(m[2].toLowerCase())) return false; }
    else if (!known(m[3].toLowerCase())) return false;
  }
  return true;
}
function tagOf(t, H) {
  const w = String(t || '').toLowerCase();
  if (TAGS.has(w)) return w;
  return w.includes('-') ? 'x-' + H(w) : H(w);
}
function* delimiters(text, marks, from = 0) {
  let quote = '';
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (marks.includes(ch)) yield i;
  }
}
function stripComments(text) {
  let start = 0, out = '';
  while (text.includes('/*', start)) {
    let comment;
    for (const i of delimiters(text, '/', start)) {
      if (text[i + 1] === '*') { comment = i; break; }
    }
    if (comment == null) break;
    out += text.slice(start, comment);
    const end = text.indexOf('*/', comment + 2);
    if (end < 0) return out;
    start = end + 2;
  }
  return out + text.slice(start);
}
function* selectors(sel) {
  let start = 0, depth = 0;
  for (const i of delimiters(sel, '()[],')) {
    const ch = sel[i];
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (depth < 0) return;
    if (!depth && ch === ',') { yield sel.slice(start, i); start = i + 1; }
  }
  if (!depth) yield sel.slice(start);
}
const VISIBILITY = /\[\s*aria-hidden\s*=\s*(?:true|false|"true"|"false"|'true'|'false')\s*\]|\[role=(?:tabpanel|"tabpanel"|'tabpanel')\]\[data-state=(?:inactive|"inactive"|'inactive')\]/;
const ESCAPED_CLASS = /\.(?=[\w-]*\\)(?:[\w-]|\\[:!.]|\\\[(?:[\w-]|\\[.,()])+\\\])+/;
const LOCAL_SELECTOR_PART = new RegExp(`(${VISIBILITY.source}|${ESCAPED_CLASS.source})`);
function safeSelector(sel, H, scopedStyles) {
  const parts = [];
  for (let s of selectors(sel)) {
    s = s.trim();
    if (!s || s.length > 500) continue;
    const tokens = scopedStyles ? s.split(LOCAL_SELECTOR_PART) : [s];
    let bad = false;
    for (let i = 0; i < tokens.length; i++) {
      if (i % 2) {
        if (tokens[i].startsWith('.')) tokens[i] = '.' + H(tokens[i].slice(1).replaceAll('\\', ''));
        continue;
      }
      if (!/^[\w\s.#>+~*:(),-]*$/.test(tokens[i])) { bad = true; break; }
      tokens[i] = tokens[i].replace(/(::?|[.#])?(-?[_a-zA-Z][\w-]*)/g, (m, p, name) => {
        if (p === '.' || p === '#') return p + H(name);
        if (p) { if (!PSEUDO.has(name.toLowerCase())) bad = true; return m; }
        const w = name.toLowerCase();
        return PSEUDO.has(w) && !TAGS.has(w) ? w : tagOf(w, H); // element names, and nth-child words such as odd or n
      });
    }
    if (!bad) parts.push(tokens.join(''));
  }
  return parts.join(',');
}
function layerName(name, H) {
  if (!name) return null;
  const parts = name.split('.');
  return parts.every(part => /^(?!-(?:\d|$))[a-z_-][\w-]{0,99}$/i.test(part)) ? parts.map(part => H(part)).join('.') : null;
}
const FLEX_MATCH = /\[\s*(data-[a-z][\w-]{0,63})\s*=\s*(["']?)([\w-]{1,64})\2\s*\]/i;
function videoFlexRules(prelude, decls, H, links, out) {
  const flex = decls.split(';').filter(d => /^flex(?:-basis)?:\s*(?:[\d.]+\s+[\d.]+\s+)?[\d.]+%\s*(?:!important)?$/i.test(d));
  if (!flex.length) return;
  for (const raw of selectors(prelude)) {
    const s = raw.trim();
    if (s.length > 500 || !s.includes('.')) continue;
    const match = FLEX_MATCH.exec(s);
    if (!match) continue;
    const shape = s.replace(FLEX_MATCH, '.predicate').split(/\s+/);
    if (shape.length < 2 || !shape.every(part => /^(?:\.[a-z_-][\w-]*)+$/i.test(part))) continue;
    const key = match[1].toLowerCase(), value = match[3];
    if (!links.has(key)) links.set(key, { attr: `data-layout-${links.size}`, values: new Map() });
    const { attr, values } = links.get(key);
    if (!values.has(value)) values.set(value, `v${values.size}`);
    const classes = part => part.replace(/\.([\w-]+)/g, (_, name) => '.' + H(name));
    const sel = classes(s.slice(0, match.index)) + `[${attr}=${values.get(value)}]` + classes(s.slice(match.index + match[0].length));
    out.push(sel + '{' + flex.join(';') + '}');
  }
}
// Brace-depth parser over a comment-free stylesheet. Anything it cannot read is dropped.
export function projectCss(text, H, scopedStyles = false, flexLinks = null) {
  if (typeof text !== 'string' || !text) return '';
  const css = stripComments(text);
  const out = [];
  let i = 0;
  const n = css.length;
  function block(from) {
    let depth = 0;
    for (const j of delimiters(css, '{}', from)) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') { depth--; if (depth === 0) return [css.slice(from + 1, j), j + 1]; }
    }
    return [css.slice(from + 1), n];
  }
  while (i < n) {
    while (i < n && /\s/.test(css[i])) i++;
    const open = delimiters(css, css[i] === '@' ? '{;' : '{', i).next().value;
    if (open == null) break;
    const prelude = css.slice(i, open).trim();
    if (css[open] === ';') {
      const order = scopedStyles && /^@layer\s+(.+)$/is.exec(prelude);
      if (order) {
        const names = order[1].split(',').map(name => layerName(name.trim(), H));
        if (names.every(Boolean)) out.push(`@layer ${names.join(',')};`);
      }
      i = open + 1;
      continue;
    }
    const [inner, end] = block(open);
    i = end;
    if (prelude.startsWith('@')) {
      const m = /^@(media|supports)\b([\s\S]*)$/i.exec(prelude);
      if (m && mediaOk(m[2])) {
        const innerCss = projectCss(inner, H, scopedStyles, flexLinks);
        if (innerCss) out.push('@' + m[1].toLowerCase() + ' ' + m[2].trim() + '{' + innerCss + '}');
      } else if (scopedStyles) {
        const scope = /^@scope\s*\(\s*([.#])([a-z_-][\w-]{0,99})\s*\)$/i.exec(prelude);
        const layer = layerName(/^@layer\s+(.+)$/i.exec(prelude)?.[1], H);
        if (scope || layer) {
          const innerCss = projectCss(inner, H, scopedStyles, flexLinks);
          if (layer) out.push(`@layer ${layer}` + (innerCss ? `{${innerCss}}` : ';'));
          else if (innerCss) out.push(`@scope (${scope[1]}${H(scope[2])}){${innerCss}}`);
        }
      }
      continue;
    }
    const sel = safeSelector(prelude, H, scopedStyles);
    const flex = flexLinks && /\[\s*data-/i.test(prelude) && /flex/i.test(inner);
    if ((!sel && !flex) || /[{}]/.test(inner)) continue;
    const decls = declarations(inner, H);
    if (sel && decls) out.push(sel + '{' + decls + '}');
    if (flex) videoFlexRules(prelude, decls, H, flexLinks, out);
  }
  return out.join('\n');
}
function projectStyleAttr(v, H) {
  if (typeof v === 'string') return declarations(v, H);
  if (v && typeof v === 'object') { // mutation style diff: { prop: value | [value, priority] | false }
    const o = {};
    for (const [p, x] of Object.entries(v)) {
      const sp = safeProp(p, H);
      if (!sp) continue;
      if (x === false) { o[sp] = false; continue; }
      const val = safeValue(Array.isArray(x) ? x[0] : x, H);
      if (val) o[sp] = Array.isArray(x) && x[1] === 'important' ? [val, 'important'] : val;
    }
    return o;
  }
  return null;
}

// ---------- attributes ----------
// Layout sizes only. Value-bearing numbers (value, min, max, low, high, optimum, step, start, aria-value*) are content:
// a meter's limit or a progress value is business data, so they are dropped like every other unlisted attribute.
const NUMERIC = new Set(['width', 'height', 'colspan', 'rowspan', 'tabindex', 'size', 'cols', 'rows', 'rr_width', 'rr_height', 'rr_scrollleft', 'rr_scrolltop', 'opacity', 'span']);
const BOOLEAN = new Set(['disabled', 'checked', 'selected', 'hidden', 'readonly', 'multiple', 'open', 'required', 'autofocus', 'novalidate', 'inert']);
const ARIA_BOOL = new Set(['aria-hidden', 'aria-expanded', 'aria-selected', 'aria-checked', 'aria-disabled', 'aria-pressed', 'aria-current', 'aria-busy', 'aria-modal']);
const INPUT_TYPES = new Set(['text', 'password', 'email', 'tel', 'url', 'number', 'search', 'checkbox', 'radio', 'submit', 'button', 'reset', 'file', 'hidden', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'range', 'image']);
const XMLNS = new Set(['http://www.w3.org/2000/svg', 'http://www.w3.org/1999/xlink', 'http://www.w3.org/1999/xhtml', 'http://www.w3.org/1998/Math/MathML']);
const KNOWN_ATTRS = new Set([...NUMERIC, ...BOOLEAN, ...ARIA_BOOL, 'class', 'id', 'style', '_csstext', 'type', 'role', 'dir', 'lang', 'rel', 'media', 'charset',
  'xmlns', 'xmlns:xlink', 'fill', 'stroke', 'color', 'stop-color', 'rr_mediastate']);
// <meta name="color-scheme">: the words a page may use to say which colour schemes it allows. No other metadata passes.
const SCHEME_WORDS = new Set(['normal', 'light', 'dark', 'only']);
const schemeWords = (content) => String(content ?? '').toLowerCase().split(/[\s,]+/).filter(w => SCHEME_WORDS.has(w)).join(' ') || 'normal';
const SAFE_PAINT = /^(none|currentcolor|transparent|inherit|#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla)\([\d\s.,%/]+\)|[a-z]{3,20})$/i;

function projectAttrs(attrs, { H, css, scopedStyles, layoutAttrs }, mutation = false) {
  const out = {};
  if (!attrs || typeof attrs !== 'object') return out;
  for (const [k0, v] of Object.entries(attrs)) {
    const k = String(k0).toLowerCase();
    if (layoutAttrs && k.startsWith('data-')) layoutAttrs.push({ out, k, v, mutation });
    if (scopedStyles && k === 'data-state') {
      if (v === 'inactive') out[k] = v;
      else if (mutation) out[k] = null;
      continue;
    }
    if (v === null) { if (KNOWN_ATTRS.has(k)) out[k0] = null; continue; } // attribute removal in a mutation
    if (k === 'class') { if (typeof v === 'string') out.class = v.split(/\s+/).filter(Boolean).map(H).join(' '); continue; }
    if (k === 'id') { if (typeof v === 'string' && v) out.id = H(v); continue; }
    if (k === 'style') { const s = projectStyleAttr(v, H); if (s && (typeof s !== 'string' || s)) out.style = s; continue; }
    if (k === '_csstext') { const s = css(v); if (s) out._cssText = s; continue; }
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
    const sv = String(v);
    if (NUMERIC.has(k)) { if (/^-?\d+(\.\d+)?(px|%|em)?$/.test(sv.trim())) out[k0] = sv.trim(); continue; }
    if (BOOLEAN.has(k)) { out[k0] = ''; continue; }
    if (ARIA_BOOL.has(k)) { if (/^(true|false|mixed|page|step)$/.test(sv)) out[k0] = sv; continue; }
    if (k === 'type') { if (INPUT_TYPES.has(sv.toLowerCase())) out.type = sv.toLowerCase(); continue; }
    if (k === 'role') { if (/^[a-z]{2,20}$/.test(sv)) out.role = sv; continue; }
    if (k === 'dir') { if (/^(ltr|rtl|auto)$/.test(sv)) out.dir = sv; continue; }
    if (k === 'lang') { if (/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(sv)) out.lang = sv; continue; }
    if (k === 'rel') { if (sv.toLowerCase() === 'stylesheet') out.rel = 'stylesheet'; continue; }
    if (k === 'media') { if (mediaOk(sv)) out.media = sv; continue; }
    if (k === 'charset') { if (/^utf-8$/i.test(sv)) out.charset = sv; continue; }
    if (k === 'xmlns' || k === 'xmlns:xlink') { if (XMLNS.has(sv)) out[k0] = sv; continue; }
    if (k === 'fill' || k === 'stroke' || k === 'color' || k === 'stop-color') { const c = sv.trim(); if (SAFE_PAINT.test(c) && (!/^[a-z]+$/i.test(c) || known(c.toLowerCase()))) out[k0] = c; continue; }
    if (k === 'rr_mediastate') { if (/^(played|paused)$/.test(sv)) out[k0] = sv; continue; }
    // everything else (src, href, srcset, alt, title, placeholder, value, min, max, aria-value*, data-*, name, for, content,
    // SVG geometry such as d, points, viewBox, x, y, r and transform, rr_dataURL...) is dropped
  }
  return out;
}

// ---------- nodes ----------
function projectNode(node, policy, parentTag = '') {
  if (!node || typeof node !== 'object' || !Number.isInteger(node.id)) return null;
  const p = projectNodeOnly(node, policy, parentTag);
  if (p && Number.isInteger(node.rootId)) p.rootId = node.rootId;
  return p;
}
function projectNodeOnly(node, policy, parentTag) {
  const { H, text, css } = policy;
  switch (node.type) {
    case 0: return { type: 0, id: node.id, childNodes: kids(node, policy, ''), ...(node.compatMode === 'BackCompat' || node.compatMode === 'CSS1Compat' ? { compatMode: node.compatMode } : {}) };
    case 1: return { type: 1, id: node.id, name: 'html', publicId: '', systemId: '' };
    case 2: {
      // Vector graphics are drawn data (a chart's series is its path): an <svg> becomes an empty placeholder box of
      // its own size, and nothing inside it is kept.
      if (node.isSVG === true && String(node.tagName || '').toLowerCase() !== 'svg') return null;
      if (String(node.tagName || '').toLowerCase() === 'svg') {
        const a = projectAttrs(node.attributes, policy);
        const keep = { class: a.class, id: a.id, width: a.width, height: a.height, style: (typeof a.style === 'string' && a.style ? a.style + ';' : '') + 'background-color:#e5e7eb' };
        for (const k of Object.keys(keep)) if (keep[k] === undefined) delete keep[k];
        return { type: 2, id: node.id, tagName: 'svg', attributes: Object.assign(keep, { xmlns: 'http://www.w3.org/2000/svg' }), childNodes: [], isSVG: true };
      }
      const tag = /^[a-z][a-z0-9-]{0,60}$/i.test(String(node.tagName || '')) ? tagOf(node.tagName, H) : 'div';
      const el = { type: 2, id: node.id, tagName: tag, attributes: projectAttrs(node.attributes, policy), childNodes: tag === 'script' ? [] : kids(node, policy, tag) };
      if (String(node.tagName || '').toLowerCase() === 'meta' && String(node.attributes?.name || '').trim().toLowerCase() === 'color-scheme') {
        Object.assign(el.attributes, { name: 'color-scheme', content: schemeWords(node.attributes.content) });
        policy.schemeMetas?.add(node.id); // a later change of its content passes too, checked the same way
      }
      if (node.isSVG === true) el.isSVG = true;
      if (node.needBlock === true) el.needBlock = true;
      if (node.isShadowHost === true) el.isShadowHost = true;
      if (node.isShadow === true) el.isShadow = true;
      return el;
    }
    case 3: {
      const style = node.isStyle === true || parentTag === 'style';
      return style ? { type: 3, id: node.id, textContent: css(node.textContent), isStyle: true } : { type: 3, id: node.id, textContent: text(node.textContent, node.id) };
    }
    case 4: return { type: 4, id: node.id, textContent: '' };
    case 5: return { type: 5, id: node.id, textContent: '' };
    default: return null;
  }
}
function kids(node, policy, tag) {
  const out = [];
  for (const c of Array.isArray(node.childNodes) ? node.childNodes : []) { const p = projectNode(c, policy, tag); if (p) out.push(p); }
  return out;
}

// ---------- events ----------
const pos = (p) => ({ x: num(p.x), y: num(p.y), id: int(p.id), timeOffset: num(p.timeOffset) });
function projectIncremental(d, policy) {
  const { text } = policy;
  if (!d || typeof d !== 'object') return null;
  switch (d.source) {
    case 0: return {
      source: 0,
      texts: (d.texts || []).filter((t) => t && Number.isInteger(t.id)).map((t) => ({ id: t.id, value: t.value == null ? null : text(String(t.value), t.id) })),
      attributes: (d.attributes || []).filter((a) => a && Number.isInteger(a.id)).map((a) => {
        const attributes = projectAttrs(a.attributes, policy, true);
        if (policy.schemeMetas?.has(a.id) && a.attributes && 'content' in a.attributes) attributes.content = a.attributes.content === null ? null : schemeWords(a.attributes.content);
        return { id: a.id, attributes };
      }),
      removes: (d.removes || []).filter((r) => r && Number.isInteger(r.id)).map((r) => ({ parentId: int(r.parentId), id: r.id, ...(r.isShadow === true ? { isShadow: true } : {}) })),
      adds: (d.adds || []).filter((a) => a && a.node).map((a) => {
        const node = projectNode(a.node, policy);
        return node ? { parentId: int(a.parentId), nextId: Number.isInteger(a.nextId) ? a.nextId : null, ...(Number.isInteger(a.previousId) ? { previousId: a.previousId } : {}), node } : null;
      }).filter(Boolean),
    };
    case 1: case 6: case 12: return { source: d.source, positions: (d.positions || []).filter(Boolean).map(pos) };
    case 2: { const o = { source: 2, type: int(d.type), id: int(d.id) }; if (typeof d.x === 'number') { o.x = num(d.x); o.y = num(d.y); } return o; }
    case 3: return { source: 3, id: int(d.id), x: num(d.x), y: num(d.y) };
    case 4: return { source: 4, width: num(d.width), height: num(d.height) };
    case 5: return { source: 5, id: int(d.id), text: maskText(String(d.text || '')), isChecked: bool(d.isChecked) };
    default: return null;
  }
}
export function projectEvents(events, H, text = maskText, { pageUrl = originOf, scopedStyles = false, videoFlex = false } = {}) {
  const flexLinks = videoFlex ? new Map() : null, layoutAttrs = videoFlex ? [] : null;
  const policy = { H, text, scopedStyles, layoutAttrs, schemeMetas: new Set(), css: value => projectCss(value, H, scopedStyles, flexLinks) };
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== 'object') continue;
    const timestamp = num(e.timestamp);
    const d = e.data || {};
    let data = null;
    if (e.type === 0 || e.type === 1) data = {};
    else if (e.type === 2) { const node = projectNode(d.node, policy); if (node) data = { node, initialOffset: { left: num(d.initialOffset && d.initialOffset.left), top: num(d.initialOffset && d.initialOffset.top) } }; }
    else if (e.type === 3) data = projectIncremental(d, policy);
    else if (e.type === 4) data = { href: pageUrl(d.href) || 'about:blank', width: num(d.width), height: num(d.height) };
    else if (e.type === 5) {
      if (d.tag === 'abx-roi' && d.payload) { const p = d.payload; data = { tag: 'abx-roi', payload: { x: num(p.x), y: num(p.y), w: num(p.w), h: num(p.h), grow: bool(p.grow) } }; }
      else if (d.tag === 'abx-tick') data = { tag: 'abx-tick', payload: { wake: bool(d.payload && d.payload.wake) } };
      else if (d.tag === 'abx-scheme') data = { tag: 'abx-scheme', payload: { dark: bool(d.payload && d.payload.dark) } };
    }
    if (data) out.push({ type: e.type, data, timestamp });
  }
  if (flexLinks?.size) for (const { out, k, v, mutation } of layoutAttrs) {
    const link = flexLinks.get(k);
    if (!link) continue;
    const token = link.values.get(v);
    if (token || mutation) out[link.attr] = token ?? null;
  }
  return out;
}

// ---------- session, tabs, steps ----------
const STEP_KINDS = new Set(['click', 'type', 'key', 'select', 'toggle', 'nav', 'spa', 'focus', 'open', 'close', 'frozen', 'resumed', 'discarded', 'restored', 'excluded', 'gap', 'scope', 'marker', 'note', 'chat', 'scroll', 'loaderror', 'uncaptured']);
const GENERIC = { click: ['Clicked', 'an item'], type: ['Typed in', 'a field'], select: ['Chose', 'an option'], toggle: ['Changed', 'a setting'], key: ['Pressed', 'a key'],
  focus: ['Switched to', 'this tab'], open: ['Opened', 'a new tab'], close: ['Closed', 'tab'], frozen: ['Frozen by the browser', ''], resumed: ['Resumed', ''],
  discarded: ['Discarded by the browser', ''], restored: ['Reloaded after discard', ''], excluded: ['Excluded site', ''], gap: ['Gap in the recording', ''], scope: ['Changed', 'the recording scope'],
  scroll: ['Scrolled', 'the page'], loaderror: ['Page failed to load', ''], uncaptured: ['Not captured', ''] };
const EARLY = { closed_early: 'Closed before recording could start', stopped_early: 'Recording stopped before this tab was recorded' };
const TAB_STATUS = new Set(['live', 'frozen', 'discarded', 'excluded', 'unsupported', 'closed', 'uncaptured']);
const hostName = (h) => (typeof h === 'string' && /^[a-z0-9.-]{1,253}$/i.test(h) ? h.toLowerCase() : '');
const ids = (a) => (Array.isArray(a) ? a.filter(Number.isInteger) : []);

// R: text redactor (redact.js textRedactor) used for agent markers and host names; salt: random per export.
export function projectDump(dump, { R, salt = String(Math.random()) } = {}) {
  const memo = new Map();
  const H = (name) => {
    let h = memo.get(name);
    if (!h) { h = 'h' + cyrb53(salt + '\u0000' + name).toString(36); memo.set(name, h); }
    return h;
  };
  const text = (s) => (R && s ? R.text(String(s)) : '');
  const s = dump.session || {};
  const sc = s.scope && typeof s.scope === 'object' ? s.scope : null;
  const session = {
    id: String(s.id || 'export').replace(/[^\w-]/g, '').slice(0, 40) || 'export',
    name: 'Redacted recording', autoName: false,
    startedAt: num(s.startedAt), endedAt: s.endedAt == null ? null : num(s.endedAt), keep: false, version: 2,
    quality: ['lite', 'balanced', 'full'].includes(s.quality) ? s.quality : 'balanced',
    windowId: Number.isInteger(s.windowId) ? s.windowId : null,
    tabCount: num(s.tabCount), capturedTabs: num(s.capturedTabs), stepCount: num(s.stepCount), interactions: num(s.interactions),
    frozenTabs: num(s.frozenTabs), discardedTabs: num(s.discardedTabs), excludedTabs: num(s.excludedTabs), unsupportedTabs: num(s.unsupportedTabs),
    hosts: (Array.isArray(s.hosts) ? s.hosts : []).slice(0, 50).map((h) => ({ host: hostName(h && h.host), name: hostName(h && h.host), favicon: '', interactions: num(h && h.interactions), tabs: num(h && h.tabs) })),
    activity: (Array.isArray(s.activity) ? s.activity : []).slice(0, 48).map(num),
    aliases: Object.fromEntries(Object.entries(s.aliases && typeof s.aliases === 'object' ? s.aliases : {}).filter(([k, v]) => /^\d+$/.test(k) && Number.isInteger(v))),
    blurNodes: [],
    ...(sc ? { scope: { mode: ['all', 'window', 'tab', 'tabs', 'group'].includes(sc.mode) ? sc.mode : 'all', windowId: Number.isInteger(sc.windowId) ? sc.windowId : null, tabIds: ids(sc.tabIds), removed: ids(sc.removed), ...(sc.mode === 'group' ? { groupId: Number.isInteger(sc.groupId) ? sc.groupId : null } : {}) } } : {}),
    ...(s.trim && Number.isFinite(s.trim.from) && Number.isFinite(s.trim.to) ? { trim: { from: s.trim.from, to: s.trim.to } } : {}),
    ...(s.startedBy ? { startedBy: { agent: text(s.startedBy.agent), via: ['native', 'page', 'message'].includes(s.startedBy.via) ? s.startedBy.via : null } } : {}),
    redacted: { projection: EXPORT_PROJECTION, text: 'masked', steps: 'generic', addresses: 'origin' },
  };
  const tabs = (Array.isArray(dump.tabs) ? dump.tabs : []).filter((t) => t && Number.isInteger(t.tabId)).map((t) => ({
    sessionId: session.id, tabId: t.tabId, windowId: Number.isInteger(t.windowId) ? t.windowId : null,
    url: originOf(t.url), title: hostOf(t.url), favicon: '', firstSeen: num(t.firstSeen), lastSeen: num(t.lastSeen),
    status: TAB_STATUS.has(t.status) ? t.status : 'live', wasFrozen: bool(t.wasFrozen), wasDiscarded: bool(t.wasDiscarded), aliases: ids(t.aliases),
    ...(EARLY[t.uncapturedReason] ? { uncapturedReason: t.uncapturedReason, ...(Number.isFinite(t.closedAt) ? { closedAt: t.closedAt } : {}) } : {}),
  }));
  const steps = (Array.isArray(dump.steps) ? dump.steps : []).filter((st) => st && !studioOnly(st) && STEP_KINDS.has(st.kind) && (Number.isInteger(st.tabId) || ((st.kind === 'note' || st.kind === 'chat') && st.tabId == null))).map((st) => {
    st = protectedStep(st);
    if (st.kind === 'note') {
      const title = text(st.target || st.label);
      return { sessionId: session.id, tabId: Number.isInteger(st.tabId) ? st.tabId : null, ts: num(st.ts), kind: 'note', verb: 'Note', target: title, context: '', label: ('Note ' + title).trim(), text: text(st.text), url: '', title };
    }
    if (st.kind === 'chat') {
      const role = st.role === 'person' ? 'person' : 'agent', head = role === 'person' ? 'Person' : 'Agent';
      return { sessionId: session.id, tabId: 0, ts: num(st.ts), kind: 'chat', role, ...(['instruction', 'plan', 'action', 'result'].includes(st.intent) ? { intent: st.intent } : {}),
        verb: head, target: '', context: '', label: head, text: s.chatHidden === true ? '[hidden]' : text(st.text), url: '', title: '', src: ['post', 'import', 'aside'].includes(st.src) ? st.src : 'post' };
    }
    let verb, target;
    if (st.kind === 'marker') { verb = 'Marker'; target = text(st.target || st.label); }
    else if (st.kind === 'nav' || st.kind === 'spa') { verb = 'Went to'; target = hostOf(st.url) || 'a page'; }
    else [verb, target] = GENERIC[st.kind];
    const o = { sessionId: session.id, tabId: st.tabId, ts: num(st.ts), kind: st.kind, verb, target, context: '', label: (verb + (target ? ' ' + target : '')).trim(), url: originOf(st.url), title: '' };
    if (st.kind === 'loaderror' && Number.isInteger(st.status) && st.status >= 400 && st.status <= 599) { o.status = st.status; o.label += ' (' + st.status + ')'; }
    if (st.kind === 'uncaptured' && EARLY[st.reason]) { o.reason = st.reason; o.verb = o.label = EARLY[st.reason]; }
    if (st.kind === 'gap') { o.ms = num(st.ms); o.n = num(st.n); o.fromSeq = num(st.fromSeq); o.toSeq = num(st.toSeq); }
    return o;
  });
  const chunks = (Array.isArray(dump.chunks) ? dump.chunks : []).filter((c) => c && Number.isInteger(c.tabId)).map((c) => ({
    tabId: c.tabId, pageId: /^[\w-]{1,40}$/.test(String(c.pageId)) ? String(c.pageId) : H(String(c.pageId)), seq: int(c.seq), t0: num(c.t0), t1: num(c.t1),
    events: projectEvents(c.events, H),
  }));
  return { format: 'afr-session', version: 2, session, tabs, chunks, steps };
}
