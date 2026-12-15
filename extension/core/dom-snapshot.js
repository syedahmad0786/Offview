// DOM snapshot for the background renderer: one rendered subtree as a standalone SVG <foreignObject> document.
// Every style comes from getComputedStyle of the live node (no stylesheet, selector or script is copied), elements
// that are not rendered are left out, the only URLs kept are data: images, and masked text is replaced by bars before
// serialisation, so the SVG source never holds text the privacy scanner marked.
const XHTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
const MATHML = 'http://www.w3.org/1998/Math/MathML';
const BAR = '#D8D1C4';

const INHERITED = ['color', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-variant-caps',
  'font-variant-numeric', 'font-variant-ligatures', 'font-variant-east-asian', 'font-feature-settings', 'font-variation-settings',
  'font-kerning', 'font-optical-sizing', 'letter-spacing', 'word-spacing', 'line-height', 'text-align', 'text-align-last',
  'text-indent', 'text-transform', 'white-space-collapse', 'text-wrap-mode', 'text-wrap-style', 'word-break', 'overflow-wrap',
  'line-break', 'hyphens', 'tab-size', 'direction', 'writing-mode', 'text-orientation', 'text-shadow', 'text-rendering',
  '-webkit-text-fill-color', '-webkit-text-stroke-width', '-webkit-text-stroke-color', '-webkit-text-security',
  '-webkit-font-smoothing', 'text-size-adjust', 'text-box-edge', 'text-underline-offset', 'text-underline-position', 'text-decoration-skip-ink', 'list-style-type',
  'list-style-position', 'quotes', 'visibility', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'paint-order', 'text-anchor', 'dominant-baseline',
  'shape-rendering', 'clip-rule', 'color-scheme', 'accent-color'];
const BOX = ['display', 'position', 'top', 'right', 'bottom', 'left', 'float', 'clear', 'z-index', 'box-sizing', 'width', 'height',
  'min-width', 'min-height', 'max-width', 'max-height', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'border-top-width', 'border-right-width',
  'border-bottom-width', 'border-left-width', 'border-top-style', 'border-right-style', 'border-bottom-style',
  'border-left-style', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
  'overflow-x', 'overflow-y', 'opacity', 'vertical-align', 'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink',
  'flex-basis', 'order', 'justify-content', 'align-items', 'align-self', 'align-content', 'justify-items', 'justify-self',
  'row-gap', 'column-gap', 'grid-template-columns', 'grid-template-rows', 'grid-template-areas', 'grid-auto-flow',
  'grid-auto-columns', 'grid-auto-rows', 'grid-row-start', 'grid-row-end', 'grid-column-start', 'grid-column-end',
  'table-layout', 'text-decoration-line', 'text-decoration-style', 'text-decoration-color', 'text-decoration-thickness',
  'text-overflow', 'unicode-bidi', 'background-color', 'background-image', 'background-position-x', 'background-position-y',
  'background-size', 'background-repeat', 'background-attachment', 'background-origin', 'background-clip', 'box-shadow',
  'outline-style', 'outline-width', 'outline-color', 'outline-offset', 'transform', 'transform-origin', 'translate', 'rotate',
  'scale', 'filter', 'backdrop-filter', 'clip-path', 'clip', 'mix-blend-mode', 'isolation', 'object-fit', 'object-position',
  'aspect-ratio', 'content-visibility', 'column-count', 'column-width', 'column-rule-style', 'column-rule-width',
  'column-rule-color', 'column-span', 'counter-reset', 'counter-increment', 'counter-set', 'appearance', 'scrollbar-width',
  'scrollbar-gutter', 'stop-color', 'stop-opacity', 'flood-color', 'flood-opacity', 'vector-effect', 'mask-type',
  'list-style-image', 'contain', 'will-change', 'perspective', 'transform-style', 'backface-visibility', 'zoom',
  'text-box-trim', 'mask-image', 'mask-size', 'mask-position', 'mask-repeat', 'mask-mode', 'mask-composite', 'mask-clip', 'mask-origin'];
const PROPS = [...INHERITED, ...BOX];
const NI = INHERITED.length;
const WIDTH = PROPS.indexOf('width'), HEIGHT = PROPS.indexOf('height'), DISPLAY = PROPS.indexOf('display');
const GRID_TRACKS = ['grid-template-columns', 'grid-template-rows'].map(p => PROPS.indexOf(p));
const POSITION = PROPS.indexOf('position'), VISIBILITY = PROPS.indexOf('visibility');
const OVERFLOW_X = PROPS.indexOf('overflow-x'), OVERFLOW_Y = PROPS.indexOf('overflow-y');
const BG_IMAGE = PROPS.indexOf('background-image'), MASK_IMAGE = PROPS.indexOf('mask-image');
const LINE_HEIGHT = PROPS.indexOf('line-height'), FONT_SIZE = PROPS.indexOf('font-size');
const ZOOM = PROPS.indexOf('zoom'), BG_COLOR = PROPS.indexOf('background-color');
const BOX_SIZING = PROPS.indexOf('box-sizing'), MIN_W = PROPS.indexOf('min-width'), MIN_H = PROPS.indexOf('min-height');
const [BORDER_T, BORDER_R, BORDER_B, BORDER_L] = ['top', 'right', 'bottom', 'left'].map(side => PROPS.indexOf('border-' + side + '-width'));
// A line's width computes to 0 while its style is none, so the baseline's width is 0. A page that sets a style and a
// zero width (the common reset "border: 0 solid") then equals the baseline in width only: written without it, the
// picture would draw the default medium line. Width index -> style index; a width goes out whenever its style does.
const LINE_STYLE = new Map(['border-top', 'border-right', 'border-bottom', 'border-left', 'outline', 'column-rule'].map(p => [PROPS.indexOf(p + '-width'), PROPS.indexOf(p + '-style')]));
const SIZED = new Set(['img', 'canvas', 'input', 'select', 'textarea', 'button', 'progress', 'meter']);
const URL_PROPS = new Set(['background-image', 'list-style-image', 'clip-path', 'filter', 'backdrop-filter', 'fill', 'stroke', 'mask-image'].map(p => PROPS.indexOf(p)));
const SVG_ONLY = new Set(['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap',
  'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'paint-order', 'text-anchor',
  'dominant-baseline', 'shape-rendering', 'clip-rule', 'stop-color', 'stop-opacity', 'flood-color', 'flood-opacity',
  'vector-effect', 'mask-type'].map(p => PROPS.indexOf(p)));
const SKIP = new Set(['script', 'style', 'link', 'meta', 'title', 'base', 'head', 'template', 'source', 'track', 'param', 'datalist']);
const HOLE = new Set(['iframe', 'frame', 'object', 'embed', 'video', 'audio', 'applet', 'portal', 'fencedframe']);
const KEEP_ATTRS = {
  td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'], col: ['span'], colgroup: ['span'], ol: ['start', 'reversed', 'type'],
  li: ['value'], details: ['open'], dialog: ['open'], progress: ['value', 'max'], meter: ['value', 'min', 'max', 'low', 'high', 'optimum'],
  img: ['width', 'height'], textarea: ['rows', 'cols'], select: ['multiple', 'size'], optgroup: ['label'], button: ['disabled'],
  fieldset: ['disabled'],
};
const QUIRK_SKIP = new Set(['input', 'textarea', 'select', 'button', 'option', 'optgroup', 'img', 'br', 'hr', 'table', 'tbody', 'thead', 'tfoot', 'tr', 'colgroup', 'col']);
const TEXT_INPUT = new Set(['', 'text', 'search', 'email', 'tel', 'url', 'password', 'number', 'date', 'datetime-local', 'month', 'week', 'time']);
const LABEL_INPUT = new Set(['button', 'submit', 'reset']);
const LIMITS = { nodes: 60_000, depth: 400, bytes: 24_000_000, dataUrl: 2_000_000, dataTotal: 12_000_000, pairs: 2_000_000 };
const XML_BAD = /[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const NAME = /^[A-Za-z_][\w.-]*$/;

export class SnapshotError extends Error {
  constructor(reason) { super('The page could not be serialised for background rendering: ' + reason); this.name = 'SnapshotError'; this.reason = reason; }
}

const text = s => s.replace(XML_BAD, '\uFFFD').replace(/[&<>]/g, c => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
const attr = s => text(String(s)).replace(/"/g, '&quot;');
export const xmlText = text;
const cssString = s => '"' + s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\a ') + '"';
const px = n => (Math.round(n * 100) / 100) + 'px';

// Which properties the user-agent sheet sets for a tag, found once per tag in an empty same-origin frame with no
// author styles. Inherited properties are probed under a parent whose values no user-agent rule uses, so a rule that
// happens to set the initial value (nested lists, links, table parts) is still seen.
const SENTINEL = 'color:rgb(1,2,3);font-family:abx-none;font-size:37px;font-weight:350;font-style:oblique 7deg;font-stretch:87%;' +
  'font-variant-caps:unicase;font-variant-numeric:slashed-zero;font-variant-ligatures:no-contextual;font-variant-east-asian:ruby;' +
  'font-feature-settings:"abxs";font-variation-settings:"abxs" 1;font-kerning:none;font-optical-sizing:none;letter-spacing:1.5px;' +
  'word-spacing:1.5px;line-height:41px;text-align:justify;text-align-last:justify;text-indent:3px;text-transform:full-width;' +
  'white-space-collapse:break-spaces;text-wrap-mode:nowrap;text-wrap-style:pretty;word-break:keep-all;overflow-wrap:anywhere;' +
  'line-break:strict;hyphens:none;tab-size:7;text-orientation:upright;' +
  'text-shadow:rgb(1,2,3) 1px 1px 1px;text-rendering:geometricprecision;-webkit-text-fill-color:rgb(3,2,1);' +
  '-webkit-text-stroke-width:3px;-webkit-text-stroke-color:rgb(3,2,2);-webkit-text-security:square;-webkit-font-smoothing:antialiased;' +
  'text-underline-offset:3px;text-underline-position:under;text-decoration-skip-ink:none;list-style-type:square;' +
  'list-style-position:inside;quotes:"a" "b";visibility:collapse;border-collapse:collapse;border-spacing:3px 4px;caption-side:bottom;' +
  'empty-cells:hide;fill:rgb(1,2,4);fill-opacity:.37;fill-rule:evenodd;stroke:rgb(1,2,5);stroke-width:3.7px;stroke-opacity:.37;' +
  'stroke-linecap:square;stroke-linejoin:bevel;stroke-dasharray:3px,7px;stroke-dashoffset:3px;stroke-miterlimit:7;paint-order:stroke;' +
  'text-anchor:end;dominant-baseline:hanging;shape-rendering:crispedges;clip-rule:evenodd;color-scheme:light dark;accent-color:rgb(1,2,6)';

function createBaseline(host) {
  const frame = host.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = 'position:absolute!important;left:0!important;top:0!important;width:400px!important;height:300px!important;border:0!important;visibility:hidden!important;pointer-events:none!important;z-index:-1!important';
  (host.body || host.documentElement).appendChild(frame);
  const doc = frame.contentDocument;
  if (!doc?.body) { frame.remove(); throw new SnapshotError('baseline'); }
  const win = doc.defaultView;
  // Two probes: user-agent rules use logical properties, which land on the other side in a right-to-left box.
  const probes = ['ltr', 'rtl'].map((direction) => {
    const probe = doc.createElement('abx-p');
    probe.style.cssText = SENTINEL + ';direction:' + direction;
    const svg = doc.createElementNS(SVG, 'svg');
    const plain = doc.createElement('abx-x');
    const group = doc.createElementNS(SVG, 'g');
    svg.append(group);
    probe.append(plain, svg);
    doc.body.appendChild(probe);
    return { probe, svg, plain, group };
  });
  const cache = new Map();
  const read = el => { const cs = win.getComputedStyle(el); return PROPS.map(p => cs.getPropertyValue(p)); };
  for (const p of probes) { p.initial = read(p.plain); p.svgInitial = read(p.group); }
  const direction = PROPS.indexOf('direction');
  const none = PROPS.map(() => false);
  return {
    frame, initial: probes[0].initial, svgInitial: probes[0].svgInitial,
    of(ns, tag, variant) {
      const key = (ns === SVG ? 's:' : 'h:') + tag + (variant ? '|' + variant : '');
      let ua = cache.get(key);
      if (ua) return ua;
      try {
        ua = none.slice();
        for (const p of probes) {
          const el = ns === SVG ? doc.createElementNS(SVG, tag) : doc.createElement(tag);
          if (variant) for (const pair of variant.split(',')) { const [k, v = ''] = pair.split('='); el.setAttribute(k, v); }
          const inSvg = ns === SVG && tag !== 'svg';
          (inSvg ? p.svg : p.probe).appendChild(el);
          const values = read(el), from = inSvg ? p.svgInitial : p.initial;
          for (let i = 0; i < values.length; i++) if (values[i] !== from[i]) ua[i] = true;
          el.remove();
        }
        ua[direction] = false;
      } catch { ua = none; }
      cache.set(key, ua);
      return ua;
    },
    close() { frame.remove(); },
  };
}


function safeUrls(value, state, blank = 'none') {
  if (!value.includes('url(')) return value;
  return value.replace(/url\((?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*))\)/g, (m, a, b, c) => {
    const u = (a ?? b ?? c ?? '').trim();
    if (u.startsWith('#')) return m;
    if (/^data:image\//i.test(u) && state.data(u.length)) return m;
    state.stats.droppedUrls++;
    return blank;
  });
}

const CLEAR = /^rgba\(0, 0, 0, 0\)$|^transparent$/;
const marker = (x, y, height = '1px') => (x || y ? '<i style="position:absolute;left:' + px(x) + ';top:' + px(y) +
  ';width:1px;height:' + height + ';visibility:hidden;scroll-initial-target:nearest;scroll-snap-align:start"></i>' : '');

// One snapshotter serves one export. It keeps the user-agent baseline, the generated class names, and the last
// serialisation of each nested document, so a frame in which a page only scrolled reuses that page's markup.
//
// render(root, opts): root is an element or a document element. opts: width, height (CSS px of the output),
// privacy ({ full, ranges(textNode), check(string), verify(textNode, data), masked(el) }), frame(iframe) ->
// { privacy, key, scroll } for a same-origin frame that should be drawn (anything else is an empty box),
// key (reuse the root document while it is unchanged), scroll ({ x, y } of the root document), canvas(element)
// (read its recorded PNG, if any), trace (array that receives each serialised element).
//
// The result is { pieces, units, width, height, stats }. pieces is the SVG markup in order: strings, and numbers
// that stand for a large string that seldom changes: FONTS for the caller's font rules, and for each kept document
// its markup (2 * id) and its style rules (2 * id + 1), both in units (id -> { body, css }). Two results with equal
// pieces are the same picture, so a caller compares them without building the whole markup, and sends a document's
// markup to its decoder once. assemble(result, fontCss) gives the SVG as one string.
export const FONTS = 0;
export function assemble(shot, fontCss = '') {
  return shot.pieces.map(p => (typeof p === 'string' ? p : p === FONTS ? text(fontCss) : p % 2 ? shot.units.get((p - 1) / 2).css : shot.units.get(p / 2).body)).join('');
}

export function createSnapshotter({ host, fontCss = '' } = {}) {
  let baseline = null;
  let classes = new Map(), rules = new Map(), units = new WeakMap(), epoch = 0, unitIds = 0;
  const base = (doc) => {
    if (!baseline || !baseline.frame.isConnected) baseline = createBaseline(host || doc);
    return baseline;
  };

  function render(root, opts = {}) {
    const baselineNow = base(root.ownerDocument);
    if (classes.size > 60_000) { classes = new Map(); rules = new Map(); units = new WeakMap(); epoch++; }
    const stats = { nodes: 0, elements: 0, texts: 0, masked: 0, late: 0, joined: 0, droppedUrls: 0, holes: 0, frames: 0, reused: 0, bytes: 0 };
    let dataBytes = 0;
    const state = { stats, data(n) { if (n > LIMITS.dataUrl || dataBytes + n > LIMITS.dataTotal) return false; dataBytes += n; return true; } };
    let out = '', used = new Set();
    const shown = new Map(); // id -> { body, css } of each kept document in this picture
    let unitDepth = 0;
    const PIECE = /\u0001U(\d+)\u0002/;
    const classFor = (body, name = '') => {
      const key = name + '{' + body;
      let c = classes.get(key);
      if (!c) {
        c = (name ? 'p' : 'c') + classes.size.toString(36);
        classes.set(key, c);
        rules.set(c, '.' + c + name + '{' + body + '}');
      }
      used.add(c);
      return c;
    };

    function declarations(values, ua, parent, svgEl, extra) {
      const initial = svgEl ? baselineNow.svgInitial : baselineNow.initial;
      const item = /flex|grid/.test(parent[DISPLAY] || '');
      let s = '';
      for (let i = 0; i < PROPS.length; i++) {
        if (i === WIDTH || i === HEIGHT) continue;
        if (!svgEl && SVG_ONLY.has(i)) continue;
        let v = values[i];
        // A flex or grid item computes an automatic minimum as "auto", every other box as zero.
        const style = LINE_STYLE.get(i);
        if (!ua[i] && v === (i < NI ? parent[i] : initial[i]) && !((i === MIN_W || i === MIN_H) && item) && !(style !== undefined && values[style] !== initial[style])) continue;
        // A mask image that cannot load hides the box on the live page too.
        if (URL_PROPS.has(i)) v = safeUrls(v, state, i === MASK_IMAGE ? 'linear-gradient(transparent,transparent)' : 'none');
        if (v === '') continue;
        s += PROPS[i] + ':' + v + ';';
      }
      return extra ? s + extra : s;
    }

    // The class for one pseudo-element, or '' when it draws nothing. Generated text is page text: when it could be
    // part of a detected value the class is decided with the document's text (see endRun), and until then the
    // result is a placeholder.
    function pseudo(el, win, name, values, ctx, later) {
      const cs = win.getComputedStyle(el, name);
      const content = cs.getPropertyValue('content');
      const drawn = !!content && content !== 'none' && content !== 'normal';
      if (name !== '::marker' && !drawn) return '';
      if (cs.getPropertyValue('display') === 'none') return '';
      let body = '';
      if (name === '::marker') {
        for (const p of ['color', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant-numeric']) {
          const v = cs.getPropertyValue(p), i = PROPS.indexOf(p);
          if (v !== values[i]) body += p + ':' + v + ';';
        }
        if (!drawn) return body && classFor(body, name);
      } else {
        for (let i = 0; i < PROPS.length; i++) {
          let v = cs.getPropertyValue(PROPS[i]);
          const style = LINE_STYLE.get(i);
          if ((i < NI ? v === values[i] : v === baselineNow.initial[i]) && !(style !== undefined && cs.getPropertyValue(PROPS[style]) !== baselineNow.initial[style])) continue;
          if (URL_PROPS.has(i)) v = safeUrls(v, state, i === MASK_IMAGE ? 'linear-gradient(transparent,transparent)' : 'none');
          if (v !== '') body += PROPS[i] + ':' + v + ';';
        }
      }
      const shown = safeUrls(content, state).replace(XML_BAD, '');
      const plain = /"/.test(shown) ? pseudoText(shown) : '';
      const privacy = ctx.privacy;
      const cls = (hide) => classFor('content:' + (hide ? shown.replace(STRING, '""') : shown) + ';' + body, name);
      if (!plain || (!privacy && !ctx.masked)) return cls(false);
      if (ctx.masked || privacy?.full) { later.push({ el, data: plain, index: -1 }); return cls(true); }
      if (!privacy.check) return cls(false);
      const own = plain.length >= 3 ? (privacy.check(plain) || []).map(m => [m.start, m.end]) : [];
      const piece = { el, data: plain, index: texts.length, spans: own, render: (spans) => { if (spans.length) stats.late++; return cls(spans.length > 0); } };
      texts.push('');
      later.push(piece);
      return '\u0001' + piece.index + '\u0002';
    }

    const STRING = /"((?:[^"\\]|\\.)*)"/g;
    function pseudoText(content) {
      let plain = '';
      for (const m of content.matchAll(STRING)) {
        try { plain += m[1].replace(/\\([0-9a-f]{1,6}) ?|\\(.)/gi, (x, hex, ch) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : ch)); } catch { plain += m[1]; }
      }
      return plain;
    }

    // Text is checked three times: each node on its own (the scanner's marks and a fresh check), each line of text,
    // and the lines that touch. A line is the text between two block-level boxes, its pieces joined with nothing
    // between them, so "name", "@", "host" in three spans or in generated content is one text, as it is to a
    // reader. Two lines touch when the last glyph of one and the first glyph of the other sit side by side with
    // less than a space between them (flex and grid items, table cells, SVG labels, floats); those are joined too,
    // in the order they stand on the page, which flex order and floats can make different from document order. A
    // match is hidden in every piece it covers. Until its document ends, a piece's markup is a placeholder (its two
    // control characters cannot occur in the output).
    let run = null, texts = [];
    const TOKEN = /\u0001(\d+)\u0002/g;
    const resolve = (markup) => (texts.length ? markup.replace(TOKEN, (m, i) => texts[i]) : markup);
    const join = (piece, ctx) => {
      const check = ctx.privacy?.check;
      if (check && piece.data) (run ||= Object.assign([], { check, range: ctx.range })).push(piece);
    };
    const breakRun = () => { if (run && run[run.length - 1]) run.push(null); };

    // The box of the first or last glyph of a line, or null when it has none. Generated text has no box of its own
    // to ask for: the box of its element stands in.
    function glyph(line, last, range) {
      for (let k = last ? line.length - 1 : 0; k >= 0 && k < line.length; k += last ? -1 : 1) {
        const p = line[k], at = last ? p.data.search(/\S\s*$/u) : p.data.search(/\S/u);
        if (at < 0) continue;
        try {
          let rects;
          if (p.node) {
            range.setStart(p.node, at);
            range.setEnd(p.node, at + 1);
            rects = range.getClientRects();
          } else rects = p.el.getClientRects();
          return rects[last ? rects.length - 1 : 0] || null;
        } catch { return null; }
      }
      return null;
    }

    // The lines put into the rows a reader sees: a line continues with the line whose first glyph stands right
    // beside its last glyph, wherever that line is in the document (flex order and floats move boxes). Every pair
    // of glyphs near each other is compared, found through a grid of 32 px cells; a page with more comparisons
    // than the limit is not drawn. Returns null when no two lines touch, else the rows and more rows to read: each
    // touching pair that is not next to each other in a row (boxes lying on top of each other touch several), and
    // each row whose order is not certain, the other way round.
    function visual(lines, range) {
      const n = lines.length, ends = new Array(n), firsts = new Array(n), cells = new Map(), near = new Array(n);
      const cell = (v) => Math.max(-32768, Math.min(32767, Math.floor(v / 32)));
      let work = 0;
      const over = (r, pad, each) => {
        const x1 = cell(r.right + pad), y1 = cell(r.bottom);
        for (let x = cell(r.left - pad); x <= x1; x++) {
          for (let y = cell(r.top); y <= y1; y++) {
            if (++work > LIMITS.pairs) throw new SnapshotError('size');
            each((x + 32768) * 65536 + y + 32768);
          }
        }
      };
      for (let i = 0; i < n; i++) {
        const r = glyph(lines[i], false, range);
        ends[i] = glyph(lines[i], true, range);
        if (!r || !(r.height > 0)) continue;
        firsts[i] = r;
        over(r, 0, (key) => { const list = cells.get(key); if (list) list.push(i); else cells.set(key, [i]); });
      }
      const seen = new Int32Array(n).fill(-1), links = [];
      for (let i = 0; i < n; i++) {
        const e = ends[i];
        if (!e || !(e.height > 0)) continue;
        const found = [];
        over(e, e.height / 4, (key) => {
          const list = cells.get(key);
          if (!list) return;
          for (const j of list) {
            if (j === i || seen[j] === i) continue;
            seen[j] = i;
            if (++work > LIMITS.pairs) throw new SnapshotError('size');
            const r = firsts[j], h = Math.min(e.height, r.height);
            if (Math.min(e.bottom, r.bottom) - Math.max(e.top, r.top) < h / 2) continue;
            const gap = Math.max(r.left - e.right, e.left - r.right);
            if (gap <= h / 4) found.push([0, Math.abs(gap), i, j]);
          }
        });
        if (!found.length) continue;
        // Two boxes of one glyph each touch both ways round. The way the block's text runs comes first; a row with
        // such a link is read in the other order as well (see below), since letters need not run the block's way.
        let rtl = false;
        try {
          const p = lines[i][lines[i].length - 1], el = p.node ? p.node.parentElement : p.el;
          rtl = el.ownerDocument.defaultView.getComputedStyle(el).direction === 'rtl';
        } catch { /* left to right */ }
        for (const link of found) {
          const r = firsts[link[3]];
          link[0] = (rtl ? r.right <= e.right : r.left >= e.left) ? 0 : 1;
          links.push(link);
        }
      }
      if (!links.length) return null;
      const next = new Array(n).fill(-1), before = new Array(n).fill(-1);
      for (const [, , i, j] of links.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3])) {
        if (next[i] >= 0 || before[j] >= 0) continue;
        let k = j;
        while (k >= 0 && k !== i) k = next[k];
        if (k === i) continue; // would close a ring
        next[i] = j; before[j] = i;
      }
      const rows = [], pairs = [], linked = new Set(links.map(link => link[2] * n + link[3]));
      for (let i = 0; i < n; i++) {
        if (before[i] >= 0) continue;
        const row = [];
        let twoWay = false;
        for (let k = i; k >= 0; k = next[k]) {
          row.push(lines[k]);
          if (next[k] >= 0 && linked.has(next[k] * n + k)) twoWay = true;
        }
        rows.push(row);
        if (twoWay) pairs.push(row.slice().reverse());
      }
      for (const [, , i, j] of links) if (next[i] !== j) pairs.push([lines[i], lines[j]]);
      return { rows, pairs };
    }

    // The rows as one text, a line break between two rows, and where each piece is in it.
    function lay(rows) {
      let joined = '';
      const parts = [], spans = [];
      rows.forEach((row, r) => {
        if (r) joined += '\n';
        const span = { start: joined.length, end: 0, first: parts.length, last: 0 };
        row.forEach((pieces, i) => {
          let line = '';
          const offsets = pieces.map((p) => { const at = line.length; line += p.data; return at; });
          // Space at the touching ends of two lines is not drawn.
          const lead = i ? line.length - line.trimStart().length : 0;
          const kept = i < row.length - 1 ? line.trimEnd().length : line.length;
          const base = joined.length - lead, lo = joined.length, hi = lo + Math.max(0, kept - lead);
          joined += line.slice(lead, kept);
          pieces.forEach((p, k) => {
            const at = base + offsets[k];
            parts.push({ p, at, lo: Math.min(hi, Math.max(lo, at)), hi: Math.min(hi, Math.max(lo, at + p.data.length)) });
          });
        });
        span.end = joined.length; span.last = parts.length;
        spans.push(span);
      });
      return { joined, parts, rows: spans };
    }

    function hide(parts, from, to) {
      let first = 0, end = parts.length - 1;
      while (first < end) { const mid = (first + end + 1) >> 1; if (parts[mid].lo <= from) first = mid; else end = mid - 1; }
      for (let i = first; i < parts.length && parts[i].lo < to; i++) {
        const { p, at } = parts[i], a = Math.max(from, parts[i].lo) - at, b = Math.min(to, parts[i].hi) - at;
        if (b <= a || p.index < 0 || p.spans.some(k => k[0] <= a && k[1] >= b)) continue;
        p.spans.push([a, b]);
        if (p.node) stats.late++;
      }
    }

    function scan(check, { joined, parts }, from, to) {
      for (let at = from; at < to; at += 8000) {
        const part = joined.slice(at, Math.min(to, at + 8400));
        if (part.length < 3) break;
        for (const m of check(part) || []) hide(parts, m.start + at, m.end + at);
      }
    }

    // A value right beside a hidden one can be read as part of it and missed: "a@b.example" followed by
    // "c@d.example" with nothing between is no address at all. So the text between two hidden stretches of a row is
    // also read on its own, and with only the one before or only the one after it.
    function beside(check, laid) {
      for (const row of laid.rows) {
        if (row.last - row.first < 2) continue;
        let hidden = [];
        for (let i = row.first; i < row.last; i++) {
          const { p, at, lo, hi } = laid.parts[i];
          if (hi <= lo) continue;
          if (p.index < 0) hidden.push([lo, hi]);
          else for (const [a, b] of p.own) { const from = Math.max(lo, at + a), to = Math.min(hi, at + b); if (to > from) hidden.push([from, to]); }
        }
        if (!hidden.length) continue;
        hidden = hidden.sort((x, y) => x[0] - y[0]).reduce((list, k) => {
          const before = list[list.length - 1];
          if (before && k[0] < before[1]) before[1] = Math.max(before[1], k[1]); else list.push(k);
          return list;
        }, []);
        for (let i = 0; i <= hidden.length; i++) {
          const from = i ? hidden[i - 1][1] : row.start, to = i < hidden.length ? hidden[i][0] : row.end;
          if (to <= from) continue;
          scan(check, laid, from, to);
          if (i) scan(check, laid, Math.max(hidden[i - 1][0], from - 400), Math.min(to, from + 8000));
          if (i < hidden.length) scan(check, laid, Math.max(from, to - 8000), Math.min(hidden[i][1], to + 400));
        }
      }
    }

    function endRun() {
      const all = run;
      if (!all) return;
      run = null;
      const lines = [];
      let line = [], seen = false;
      for (const p of [...all, null]) {
        if (p) { line.push(p); seen ||= /\S/u.test(p.data); } else { if (seen) lines.push(line); line = []; seen = false; }
      }
      if (lines.length > 1 || lines[0]?.length > 1) {
        for (const p of all) if (p && p.index >= 0) p.own = p.spans.slice();
        let laid = lay(lines.map(pieces => [pieces]));
        scan(all.check, laid, 0, laid.joined.length);
        const seen = lines.length > 1 && visual(lines, all.range);
        if (seen) {
          stats.joined += lines.length - seen.rows.length;
          laid = lay(seen.rows);
          scan(all.check, laid, 0, laid.joined.length);
          if (seen.pairs.length) {
            const pairs = lay(seen.pairs);
            scan(all.check, pairs, 0, pairs.joined.length);
            beside(all.check, pairs);
          }
        }
        beside(all.check, laid);
      }
      for (const p of all) if (p && p.index >= 0) texts[p.index] = p.render(p.spans);
    }

    const bars = (node, start, end, ctx) => {
      stats.masked++;
      if (ctx.svg) return '';
      let rects = [], out = '';
      try {
        ctx.range.setStart(node, start);
        ctx.range.setEnd(node, end);
        rects = [...ctx.range.getClientRects()].filter(r => r.width > 0.5);
      } catch { /* no boxes */ }
      const k = ctx.zoom || 1;
      for (let i = 0; i < rects.length && i < 64; i++) {
        out += '<i style="display:inline-block;width:' + px(rects[i].width / k) + ';height:0.82em;vertical-align:baseline;background:' + BAR + ';border-radius:3px"></i>';
      }
      return out;
    };

    function spanned(node, data, spans, ctx) {
      if (!spans.length) return text(data);
      spans = spans.map(([a, b]) => [Math.max(0, a), Math.min(data.length, b)]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
      let at = 0, out = '';
      for (const [a, b] of spans) {
        if (b <= at) continue;
        const from = Math.max(a, at);
        if (from > at) out += text(data.slice(at, from));
        out += bars(node, from, b, ctx);
        at = b;
      }
      return at < data.length ? out + text(data.slice(at)) : out;
    }

    function textNode(node, ctx) {
      const data = node.data;
      if (!data) return;
      stats.texts++;
      if (ctx.editable) { out += text(data.replace(/\S/gu, '*')); return; }
      const privacy = ctx.privacy;
      if (ctx.masked || privacy?.full) {
        if (/\S/u.test(data)) out += bars(node, 0, data.length, ctx);
        else out += text(data);
        if (ctx.masked && !privacy?.full) join({ node, data, index: -1 }, ctx);
        return;
      }
      if (!privacy) { out += text(data); return; }
      let spans = (privacy.ranges?.(node) || []).slice();
      if (data.length >= 3 && privacy.verify) {
        const late = privacy.verify(node, data);
        if (late?.length) {
          const extra = late.filter(m => !spans.some(k => k[0] <= m[0] && k[1] >= m[1]));
          if (extra.length) { stats.late += extra.length; spans = [...spans, ...extra]; }
        }
      }
      if (!privacy.check) { out += spanned(node, data, spans, ctx); return; }
      join({ node, data, spans, index: texts.length, render: (found) => spanned(node, data, found, ctx) }, ctx);
      out += '\u0001' + texts.length + '\u0002';
      texts.push('');
    }

    function children(el, ctx, depth) {
      const sr = el.shadowRoot;
      const list = sr ? sr.childNodes : el.localName === 'slot' && el.assignedNodes ? (el.assignedNodes().length ? el.assignedNodes() : el.childNodes) : el.childNodes;
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (n.nodeType === 3) textNode(n, ctx);
        else if (n.nodeType === 1) element(n, ctx, depth + 1);
      }
    }

    function svgAttrs(el) {
      let s = '';
      for (const a of el.attributes) {
        let name = a.name;
        if (name === 'xlink:href') {
          if (el.hasAttribute('href')) continue;
          name = 'href';
        }
        if (name === 'class' || name === 'style' || name.startsWith('on') || name.startsWith('xmlns') || name.startsWith('data-') ||
            name.startsWith('aria-') || !NAME.test(name)) continue;
        let value = a.value;
        if (name === 'href') {
          if (!(value.startsWith('#') || (el.localName === 'image' && /^data:image\//i.test(value) && state.data(value.length)))) continue;
        } else if (/url\(/.test(value)) value = safeUrls(value, state);
        s += ' ' + name + '="' + attr(value) + '"';
      }
      return s;
    }

    function hiddenSvg(el, depth) {
      // A sprite sheet that is not displayed can still be the target of <use>.
      if (++stats.nodes > LIMITS.nodes || depth > LIMITS.depth) throw new SnapshotError('size');
      const tag = el.localName;
      if (!NAME.test(tag) || tag === 'script' || tag === 'style' || tag === 'title' || tag === 'desc' || tag === 'foreignObject') return;
      out += '<' + tag + svgAttrs(el) + '>';
      for (const n of el.children) if (n.namespaceURI === SVG) hiddenSvg(n, depth + 1);
      out += '</' + tag + '>';
    }

    function element(el, ctx, depth, rootStyle) {
      if (++stats.nodes > LIMITS.nodes || depth > LIMITS.depth) throw new SnapshotError('size');
      const ns = el.namespaceURI;
      if (ns !== XHTML && ns !== SVG && ns !== MATHML) return;
      const tag = ns === XHTML ? el.localName.toLowerCase() : el.localName;
      if (!NAME.test(tag) || tag === 'abx-p' || (ns === XHTML && SKIP.has(tag))) return;
      if (ns === SVG && (tag === 'script' || tag === 'style' || tag === 'title' || tag === 'desc' || tag === 'metadata')) return;
      if (ns === MATHML) { stats.holes++; return; }
      const doc = el.ownerDocument, win = doc.defaultView;
      const cs = win.getComputedStyle(el);
      const display = cs.getPropertyValue('display');
      if (display === 'none') {
        if (ns === SVG && tag === 'svg' && !ctx.svg && el.querySelector('[id]')) {
          out += '<svg xmlns="' + SVG + '" style="display:none">';
          for (const n of el.children) if (n.namespaceURI === SVG) hiddenSvg(n, depth + 1);
          out += '</svg>';
        }
        return;
      }
      stats.elements++;
      opts.trace?.push(el);
      // Only inline-level boxes continue the line of text around them.
      const block = !/^(?:inline|contents|ruby)/.test(display);
      if (block) breakRun();
      const svgEl = ns === SVG;
      let variant = '';
      if (ns === XHTML) {
        if (tag === 'input') variant = 'type=' + ((el.getAttribute('type') || '').toLowerCase().replace(/[^a-z-]/g, '') || 'text');
        else if (tag === 'a' || tag === 'area') variant = el.hasAttribute('href') ? 'href=#' : '';
        else if (tag === 'select') variant = el.multiple || el.size > 1 ? 'multiple' : '';
        else if (tag === 'details' || tag === 'dialog') variant = el.hasAttribute('open') ? 'open' : '';
      }
      const ua = baselineNow.of(ns, tag, variant);
      const values = new Array(PROPS.length);
      for (let i = 0; i < PROPS.length; i++) values[i] = !svgEl && SVG_ONLY.has(i) ? ctx.values[i] : cs.getPropertyValue(PROPS[i]);
      if (display.includes('grid') && el.computedStyleMap) {
        const map = el.computedStyleMap();
        for (const i of GRID_TRACKS) if (map.get(PROPS[i])?.toString() === 'none') values[i] = 'none';
      }
      let extra = '', inline = '', attrs = '';
      const privacy = ctx.privacy;
      const nested = ns === XHTML && (tag === 'iframe' || tag === 'frame') ? nestedFrame(el) : null;
      const hole = ns === XHTML && HOLE.has(tag);
      const masked = ctx.masked || !!privacy?.masked?.(el);
      if (rootStyle) extra += rootStyle;
      // A size the page left to layout stays automatic (a fixed height would stop margins collapsing through the box);
      // a size the page set, and every replaced box, gets its used value.
      let w = values[WIDTH], h = values[HEIGHT];
      let pinW = !!w && w !== 'auto', pinH = !!h && h !== 'auto';
      if (!svgEl && !hole && !SIZED.has(tag) && (pinW || pinH)) {
        try {
          const map = el.computedStyleMap();
          if (pinW && map.get('width')?.value === 'auto') pinW = false;
          if (pinH && (map.get('height')?.value === 'auto' || display === 'table' || display === 'inline-table')) pinH = false;
        } catch { /* keep the used values */ }
        if ((pinW || pinH) && values[BOX_SIZING] === 'content-box') {
          // The used size of a content box leaves out its scrollbar; the declared size does not.
          const oy = values[OVERFLOW_Y], ox = values[OVERFLOW_X];
          if (pinW && (oy === 'auto' || oy === 'scroll')) {
            const bar = el.offsetWidth - el.clientWidth - parseFloat(values[BORDER_L]) - parseFloat(values[BORDER_R]);
            if (bar > 1 && bar < 40) w = px(parseFloat(w) + bar);
          }
          if (pinH && (ox === 'auto' || ox === 'scroll')) {
            const bar = el.offsetHeight - el.clientHeight - parseFloat(values[BORDER_T]) - parseFloat(values[BORDER_B]);
            if (bar > 1 && bar < 40) h = px(parseFloat(h) + bar);
          }
        }
      }
      if (pinW) inline += 'width:' + w + ';';
      if (pinH) inline += 'height:' + h + ';';
      let outTag = tag, scrolled = '';
      const frame = ctx.frame;
      if (!svgEl) {
        if (!hole && el !== frame?.root && el !== frame?.body) {
          scrolled = marker(el.scrollLeft, el.scrollTop);
          if (scrolled && values[POSITION] === 'static') extra += 'position:relative;';
        }
        if (hole) {
          outTag = 'div';
          if (!nested) stats.holes++;
          if (display === 'inline') extra += 'display:inline-block;';
          if (!nested && values[BG_IMAGE] === 'none' && CLEAR.test(values[BG_COLOR])) extra += 'background-color:#eae7e2;';
        } else if (tag === 'img') {
          const src = el.currentSrc || el.getAttribute('src') || '';
          if (/^data:image\//i.test(src) && state.data(src.length)) attrs += ' src="' + attr(src) + '"';
          else { outTag = 'div'; if (display === 'inline') extra += 'display:inline-block;'; }
        } else if (tag === 'canvas') {
          const src = opts.canvas?.(el);
          outTag = src && state.data(src.length) ? 'img' : 'div';
          if (outTag === 'img') attrs += ' src="' + attr(src) + '"';
          else if (display === 'inline') extra += 'display:inline-block;';
        } else if (tag === 'input') {
          const type = (el.getAttribute('type') || '').toLowerCase();
          attrs += ' type="' + attr(/^[a-z-]{1,20}$/.test(type) ? type : 'text') + '"';
          if (type === 'checkbox' || type === 'radio') { if (el.checked) attrs += ' checked=""'; }
          else if (LABEL_INPUT.has(type)) {
            const label = el.value || '';
            attrs += ' value="' + attr(masked || privacy?.full || (privacy?.check && label.length >= 3 && privacy.check(label)?.length) ? '' : label) + '"';
          } else if (type === 'range') { for (const k of ['min', 'max', 'step']) if (el.hasAttribute(k)) attrs += ' ' + k + '="' + attr(el.getAttribute(k)) + '"'; attrs += ' value="' + attr(el.value) + '"'; }
          else if (type === 'color') attrs += ' value="' + attr(el.value) + '"';
          else if (type !== 'file' && type !== 'image' && type !== 'hidden') {
            // A typed value is never drawn: one star for each character, whatever the field holds.
            const n = Math.min(64, (el.value || '').length);
            if (n) attrs += ' value="' + '*'.repeat(n) + '"';
            else if (!masked && !privacy?.full) {
              const hint = el.getAttribute('placeholder') || '';
              if (hint && !(privacy?.check && hint.length >= 3 && privacy.check(hint)?.length)) attrs += ' placeholder="' + attr(hint) + '"';
            }
          }
          if (el.disabled) attrs += ' disabled=""';
        } else if (tag === 'option') {
          if (el.selected) attrs += ' selected=""';
        }
        if (variant === 'href=#') attrs += ' href="#"';
        for (const k of KEEP_ATTRS[tag] || []) {
          if (!el.hasAttribute(k)) continue;
          let value = el.getAttribute(k);
          // A group's label is drawn as text, so it follows the rules for text.
          if (tag === 'optgroup' && (masked || privacy?.full || (privacy?.check && value.length >= 3 && privacy.check(value)?.length))) value = value.replace(/\S/gu, '\u2022');
          attrs += ' ' + k + '="' + attr(value) + '"';
        }
        const dir = el.getAttribute('dir');
        if (dir === 'rtl' || dir === 'ltr' || dir === 'auto') attrs += ' dir="' + dir + '"';
      } else attrs += svgAttrs(el);
      if (frame && (el === frame.root || (el === frame.body && frame.overflowVisible))) {
        // The root's overflow (or the body's, when the root has none) belongs to the viewport, not to the element.
        if (el === frame.root) frame.overflowVisible = values[OVERFLOW_X] === 'visible' && values[OVERFLOW_Y] === 'visible';
        values[OVERFLOW_X] = values[OVERFLOW_Y] = 'visible';
      }
      let childValues = values;
      if (!svgEl && !hole && tag !== 'html' && doc.compatMode === 'BackCompat' && !QUIRK_SKIP.has(tag)) {
        // Quirks mode: an inline box with no text of its own adds no height to its lines. An SVG document is never
        // in quirks mode, so the box gets a zero line height here and its children state their own.
        let own = false, images = 0, other = false;
        for (let n = el.firstChild; n && !own; n = n.nextSibling) {
          if (n.nodeType === 3) own = /\S/u.test(n.data);
          else if (n.nodeType === 1) { if (n.localName === 'br') own = true; else if (n.localName === 'img') images++; else other = true; }
        }
        if (!own && (images || other)) {
          extra += images && !other ? 'line-height:0;font-size:0;' : 'line-height:0;';
          childValues = values.slice();
          childValues[LINE_HEIGHT] = childValues[FONT_SIZE] = null;
        }
      }
      let cls = classFor(declarations(values, ua, ctx.values, svgEl, extra));
      const after = [];
      if (!svgEl && !hole) {
        // Generated text takes its place in the document's text: a marker and ::before ahead of the children.
        const own = masked === ctx.masked ? ctx : { ...ctx, masked }, before = [];
        for (const name of display === 'list-item' ? ['::marker', '::before'] : ['::before']) {
          const c = pseudo(el, win, name, values, own, before);
          if (c) cls += ' ' + c;
        }
        for (const piece of before) join(piece, ctx);
        const c = pseudo(el, win, '::after', values, own, after);
        if (c) cls += ' ' + c;
      }
      const nsAttr = ns !== ctx.ns ? ' xmlns="' + ns + '"' : '';
      out += '<' + outTag + nsAttr + ' class="' + cls + '"' + (inline ? ' style="' + inline + '"' : '') + attrs + '>';
      if (nested) out += frameHtml(nested.doc, nested.opts, el.clientWidth, el.clientHeight, values, depth + 1);
      else if (!hole && outTag === tag) {
        const zoom = ctx.zoom * (parseFloat(values[ZOOM]) || 1) / (parseFloat(ctx.values[ZOOM]) || 1);
        const next = { ...ctx, values: childValues, ns, svg: svgEl || ctx.svg, masked, zoom,
          editable: ctx.editable || (ns === XHTML && el.isContentEditable && tag !== 'html' && tag !== 'body') };
        if (tag === 'textarea') out += text((el.value || '').replace(/[^\n]/g, '*').slice(0, 4000));
        else if (tag === 'select' || tag === 'option' || tag === 'optgroup') {
          if (tag === 'option') {
            const label = el.textContent || '';
            out += text(masked || privacy?.full || (privacy?.check && label.length >= 3 && privacy.check(label)?.length) ? label.replace(/\S/gu, '\u2022') : label);
          } else for (const n of el.children) element(n, next, depth + 1);
        } else if (tag !== 'img' && tag !== 'input' && tag !== 'br' && tag !== 'hr' && tag !== 'wbr') children(el, next, depth);
      }
      for (const piece of after) join(piece, ctx);
      if (block) breakRun();
      out += scrolled + '</' + outTag + '>';
      if (out.length > LIMITS.bytes) throw new SnapshotError('size');
    }

    function nestedFrame(el) {
      const f = opts.frame?.(el);
      if (!f) return null;
      let doc = null;
      try { doc = el.contentDocument; } catch { doc = null; }
      return doc?.documentElement && doc.defaultView ? { doc, opts: f } : null;
    }

    // The markup of one document under its viewport. It is kept until the caller's key for it changes.
    function documentUnit(doc, f, parent, depth) {
      const root = doc.documentElement;
      const inherited = parent.slice(0, NI).join('\u0001');
      const kept = units.get(doc);
      // A kept document directly under the picture is written as a reference; one inside another is part of it.
      const place = (unit) => {
        if (unitDepth) { for (const c of unit.used) used.add(c); return unit.body; }
        unit.css ??= text([...unit.used].map(c => rules.get(c) + '\n').join(''));
        shown.set(unit.id, unit);
        return '\u0001U' + unit.id + '\u0002';
      };
      if (f.key != null && kept && kept.key === f.key && kept.epoch === epoch && kept.inherited === inherited && !opts.trace) {
        for (const k of Object.keys(kept.stats)) stats[k] += kept.stats[k];
        stats.reused++;
        if (stats.nodes > LIMITS.nodes) throw new SnapshotError('size');
        return place(kept);
      }
      const outer = { out, used, texts, run, counts: { ...stats } };
      out = ''; used = new Set(); texts = []; run = null; // another document is not part of the text around its frame
      unitDepth++;
      let unit = null;
      const range = doc.createRange();
      const ctx = { values: parent, ns: XHTML, svg: false, masked: false, editable: false, zoom: 1, privacy: f.privacy || null, range,
        frame: { root, body: doc.body, overflowVisible: false } };
      let body;
      try {
        element(root, ctx, depth, doc.defaultView.getComputedStyle(root).display === 'block' ? 'display:flow-root;' : '');
        endRun();
        body = resolve(out);
      } finally {
        range.detach?.();
        const inner = used;
        unitDepth--;
        out = outer.out; used = outer.used; texts = outer.texts; run = outer.run;
        if (body != null && f.key != null) {
          const own = {};
          for (const k of Object.keys(stats)) own[k] = stats[k] - outer.counts[k];
          unit = { id: ++unitIds, key: f.key, epoch, inherited, body, css: null, used: inner, stats: own };
          units.set(doc, unit);
        } else {
          units.delete(doc);
          for (const c of inner) used.add(c);
        }
      }
      return unit ? place(unit) : body;
    }

    function frameHtml(doc, f, w, h, parent, depth) {
      stats.frames++;
      const win = doc.defaultView, root = doc.documentElement;
      const hs = win.getComputedStyle(root);
      const pick = (!CLEAR.test(hs.backgroundColor) || hs.backgroundImage !== 'none' || !doc.body) ? hs : win.getComputedStyle(doc.body);
      const background = 'background-color:' + (CLEAR.test(pick.backgroundColor) ? '#fff' : pick.backgroundColor) + ';' +
        (pick.backgroundImage !== 'none' ? 'background-image:' + safeUrls(pick.backgroundImage, state) + ';background-size:' + pick.backgroundSize +
          ';background-repeat:' + pick.backgroundRepeat + ';background-position:' + pick.backgroundPosition + ';' : '');
      // A decoded image draws no scrollbars. The page was laid out beside them, so the scrolling box leaves the same
      // room and the track is drawn as a plain strip.
      const scroller = doc.scrollingElement || root;
      let barW = Math.min(40, Math.max(0, win.innerWidth - scroller.clientWidth));
      const barH = Math.min(40, Math.max(0, win.innerHeight - scroller.clientHeight));
      // A stable gutter keeps its room even where scrollbars overlay the page.
      if (!barW && hs.scrollbarGutter.includes('stable')) {
        const gutter = win.innerWidth - root.offsetWidth - (parseFloat(hs.marginLeft) || 0) - (parseFloat(hs.marginRight) || 0);
        if (gutter > 1 && gutter < 40) barW = gutter;
      }
      const x = f.scroll?.x ?? win.scrollX, y = f.scroll?.y ?? win.scrollY;
      // The outer box holds fixed boxes in place, the inner one scrolls and holds the absolutely positioned ones.
      const bars = barW || barH;
      return (bars ? '<div style="display:block;width:' + px(w) + ';height:' + px(h) + ';overflow:hidden;background:#fcfcfc;">' : '') +
        '<div style="display:block;width:' + px(w - barW) + ';height:' + px(h - barH) + ';overflow:hidden;contain:layout;position:relative;">' +
        '<div style="display:block;position:relative;box-sizing:border-box;width:100%;height:100%;overflow:hidden;' + background + '">' +
        documentUnit(doc, f, parent, depth) + marker(x, y, y > 0 && f.scroll?.y == null ? '100%' : '1px') + '</div></div>' + (bars ? '</div>' : '');
    }

    const doc = root.ownerDocument;
    const W = Math.max(1, Math.round(opts.width)), H = Math.max(1, Math.round(opts.height));
    const none = PROPS.map(() => null);
    let body;
    if (root === doc.documentElement) body = frameHtml(doc, { privacy: opts.privacy, key: opts.key, scroll: opts.scroll }, W, H, none, 0);
    else {
      const range = doc.createRange();
      try {
        element(root, { values: none, ns: XHTML, svg: false, masked: false, editable: false, zoom: 1, privacy: opts.privacy || null, range, frame: null }, 0,
          'position:absolute!important;left:0!important;top:0!important;margin:0!important;');
        endRun();
        out = resolve(out);
      } finally { range.detach?.(); }
      body = '<div style="display:block;position:relative;width:' + W + 'px;height:' + H + 'px;overflow:hidden;contain:layout;">' + out + '</div>';
    }
    let css = '';
    for (const c of used) css += rules.get(c) + '\n';
    const pieces = ['<svg xmlns="' + SVG + '" width="' + W + '" height="' + H + '">' +
      '<foreignObject x="0" y="0" width="' + W + '" height="' + H + '"><div xmlns="' + XHTML + '"><style>', FONTS, text(css)];
    for (const id of shown.keys()) pieces.push(2 * id + 1);
    const parts = ('</style>' + body + '</div></foreignObject></svg>').split(PIECE);
    for (let i = 0; i < parts.length; i++) pieces.push(i % 2 ? 2 * Number(parts[i]) : parts[i]);
    stats.bytes = 0;
    for (const p of pieces) stats.bytes += typeof p === 'string' ? p.length : p === FONTS ? 0 : p % 2 ? shown.get((p - 1) / 2).css.length : shown.get(p / 2).body.length;
    if (stats.bytes > LIMITS.bytes) throw new SnapshotError('size');
    // The picture in pieces, for a caller that sends a page's markup once; `svg` is the same picture as one string.
    return { pieces, units: shown, width: W, height: H, stats, get svg() { return assemble(this, fontCss); } };
  }

  return { render, close() { baseline?.close(); baseline = null; classes = new Map(); rules = new Map(); units = new WeakMap(); } };
}

// The extension's own fonts as data URLs. A decoded SVG image loads nothing, so the faces the composition uses
// travel inside it. Only files of this extension are read; a page's fonts are never fetched.
export async function inlineFontFaces(doc) {
  let css = '';
  for (const sheet of doc.styleSheets) {
    let rules;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of rules) {
      if (rule.type !== 5) continue;
      const src = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(rule.style.getPropertyValue('src'));
      if (!src) continue;
      const url = new URL(src[1], sheet.href || doc.baseURI);
      if (url.origin !== doc.defaultView.location.origin || !/\.woff2$/.test(url.pathname)) continue;
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      css += '@font-face{font-family:' + rule.style.getPropertyValue('font-family') + ';font-weight:' + (rule.style.getPropertyValue('font-weight') || 'normal') +
        ';font-style:' + (rule.style.getPropertyValue('font-style') || 'normal') + ';src:url(data:font/woff2;base64,' + btoa(binary) + ') format("woff2")}\n';
    }
  }
  return css;
}

// One picture with no state kept between calls, as one SVG string.
export function snapshot(root, opts = {}) {
  const s = createSnapshotter({ host: opts.baselineHost });
  try { const shot = s.render(root, opts); return { ...shot, svg: assemble(shot, opts.fontCss) }; } finally { s.close(); }
}
