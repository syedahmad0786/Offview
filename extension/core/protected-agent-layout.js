import { ProtectedSceneError } from './protected-agent-scene.js';

export class ProtectedChecksumError extends Error {
  constructor() { super('Protected frame checksum could not be verified.'); this.name = 'ProtectedChecksumError'; }
}

const HEAD = /^(?:title|meta|base|script|noscript|template)$/i;
const MEDIA = /^(?:iframe|frame|object|embed|img|picture|source|video|audio|canvas|svg|math)$/i;
const CONTROL = /^(?:input|textarea|select|option|datalist|output)$/i;
const LAYOUT_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const CSS_MAX = 750_000;
const NODES_MAX = 30_000;
const visibleRect = (rect, w, h) => rect.x >= 0 && rect.y >= 0 && rect.right <= w && rect.bottom <= h &&
  rect.width >= 1 && rect.height >= 1;
const color = (v) => /^rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)$/.test(v) ? v : null;
const escapeXml = (s) => s.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
const knownTag = (tag) => /^[a-z][a-z\d-]{0,99}$/.test(tag);
const stylesheetUnsafe = (css) => /@import|data-abx-layout-/i.test(css);

function inertSelector(selector, omitted) {
  let out = '', last = 0, quote = '';
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (quote) { if (quote === c) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c !== '[') continue;
    const rest = selector.slice(i + 1);
    if (/^\s*(?:[-\w]+|\*)?\|(?![=])/.test(rest)) return null;
    const m = /^(\s*)([-\w]+)(?=\s*[\]~|^$*=])/.exec(rest);
    const key = m?.[2].toLowerCase();
    if (!key || !omitted.has(key)) continue;
    if (key === 'value' && !/^\s*\]/.test(rest.slice(m[0].length))) return null;
    out += selector.slice(last, i + 1) + m[1] + `data-abx-layout-${key}`;
    last = i + 1 + m[0].length;
  }
  return out + selector.slice(last);
}

function interpretableStyles(doc, omitted, changedTags) {
  const win = doc.defaultView;
  const seen = [...doc.styleSheets].flatMap(sheet => [...sheet.cssRules]);
  while (seen.length) {
    const rule = seen.pop();
    if (rule.type === win.CSSRule.MEDIA_RULE && !win.matchMedia(rule.conditionText).matches) continue;
    if (rule.type === win.CSSRule.SUPPORTS_RULE && !win.CSS.supports(rule.conditionText)) continue;
    if (rule.cssRules) for (const child of rule.cssRules) seen.push(child);
    const selector = rule.selectorText;
    if (!selector || !omitted.size && !changedTags.size) continue;
    if (selector.includes('\\') && (selector.includes('[') || changedTags.size)) return false;
    const neutral = inertSelector(selector, omitted);
    if (neutral == null) return false;
    if (neutral !== selector) {
      rule.selectorText = neutral;
      if (rule.selectorText === selector) return false;
    }
    for (const m of (rule.style?.cssText || '').matchAll(/\battr\(\s*([-\w]+)/gi)) {
      const key = m[1].toLowerCase();
      if (!omitted.has(key)) continue;
      const query = neutral.replace(/::[-\w]+(?:\([^)]*\))?/g, '');
      try {
        if ([...doc.querySelectorAll(query)].some(el => !el.hasAttribute(key) && el.hasAttribute(`data-abx-layout-${key}`))) return false;
      } catch { return false; }
    }
    for (const m of selector.matchAll(/(?:^|[\s,>+~(])([a-z][-\w]*)/gi)) {
      if (changedTags.has(m[1].toLowerCase())) return false;
    }
    if (changedTags.size && /:has\(/i.test(selector) && /[+~]|:(?:empty|first-child|last-child|nth-child)\b/i.test(selector)) return false;
  }
  return true;
}

function suppressed(e, masks) {
  const a = e.attrs;
  return masks.has(e.id) || a.hidden || a.inert || a['aria-hidden'] || a.class || a.type ||
    a.contenteditable || a.role || a['data-private'] || CONTROL.test(e.tag) || a.href ||
    a.email || a['data-hovercard-id'] || a['data-hovercard-owner-id'] || a['data-name'] || a.itemprop || a['aria-label'];
}

function safePrimitives(doc, page, terms, manual, sensitiveRanges) {
  const available = [];
  const shapes = [];
  const backgrounds = [];
  const scrollers = [];
  const protectedBoxes = new WeakSet();
  const omitted = new Set(), changedTags = new Set();
  const { documentElement: html, body, head, defaultView: win } = doc;
  const [width, height] = page.size;
  let n = 0, cssBytes = 0, complete = true, allText = '';
  for (const root of [html, body, head]) for (const key of root.getAttributeNames()) root.removeAttribute(key);
  head.replaceChildren(head.querySelector('meta[http-equiv="Content-Security-Policy"]'));
  body.replaceChildren();

  const style = (css, target = head) => {
    if (!css) return;
    cssBytes += css.length;
    if (cssBytes > CSS_MAX || stylesheetUnsafe(css)) { complete = false; return; }
    const sheet = doc.createElement('style');
    sheet.textContent = css;
    target.append(sheet);
    if ([...(sheet.sheet?.cssRules || [])].some(rule => rule.type === win.CSSRule.IMPORT_RULE)) complete = false;
  };
  const attrs = (node, e) => {
    if (e.badStyle) complete = false;
    for (const [k, v] of Object.entries(e.layoutAttrs)) {
      if (k.startsWith('data-abx-layout-')) { complete = false; continue; }
      if (k === 'style' && stylesheetUnsafe(v)) { complete = false; continue; }
      node.setAttribute(k, v);
      node.setAttribute(`data-abx-layout-${k}`, v);
    }
    for (const [key, value] of e.omitted) {
      if (/^[a-z][-\w]*$/.test(key)) node.setAttribute(`data-abx-layout-${key}`, value ?? '');
      else complete = false;
    }
    for (const [p, v] of e.styleDelta || []) {
      if (v === false) node.style.removeProperty(p);
      else if (typeof v === 'string' && !stylesheetUnsafe(v)) node.style.setProperty(p, v);
      else if (Array.isArray(v) && !stylesheetUnsafe(v[0])) node.style.setProperty(p, v[0], v[1]);
      else complete = false;
    }
    if (page.scrollById.has(e.id)) scrollers.push([node, page.scrollById.get(e.id)]);
  };

  function insert(e, target, masked, depth) {
    if (++n > NODES_MAX || depth > 180 || !complete) { complete = false; return; }
    for (const name of e.omitted.keys()) omitted.add(name);
    if (e.ignored) { if (e.tag) changedTags.add(e.tag); return; }
    if (HEAD.test(e.tag)) {
      const element = doc.createElement(e.tag);
      attrs(element, e);
      target.append(element);
      return;
    }
    if (e.tag === 'style') {
      style(e.css || e.children.map(c => c.text || '').join(''), target);
      return;
    }
    if (e.tag === 'link') {
      if (e.stylesheet && !e.css) complete = false;
      else if (e.css) {
        if (!e.layoutAttrs.href) {
          const link = doc.createElement('link');
          attrs(link, e);
          target.append(link);
        }
        style(e.css, target);
      }
      return;
    }
    if (e.type === 3) {
      if (masked && target.tagName === 'TEXTAREA') return;
      if (typeof e.text !== 'string' || e.text.includes('\0abx:') || allText.length + e.text.length > 420_000) {
        complete = false; return;
      }
      // The sandbox is used only for layout; original text is never serialized to the image or attached to Studio.
      const node = doc.createTextNode(e.text);
      target.append(node);
      available.push({ node, masked, from: allText.length });
      allText += e.text + '\n';
      return;
    }
    if (e.type !== 2 || !knownTag(e.tag)) return;
    const root = e.tag === 'html' ? html : e.tag === 'head' ? head : e.tag === 'body' ? body : null;
    const omit = MEDIA.test(e.tag);
    const tag = omit && !/^(?:img|video|audio|canvas|picture|source)$/i.test(e.tag) ? 'div' : e.tag;
    if (tag !== e.tag) changedTags.add(e.tag);
    const element = root || doc.createElement(tag);
    const hidden = masked || suppressed(e, manual);
    if (hidden || omit) protectedBoxes.add(element);
    attrs(element, e);
    if (!root) target.append(element);
    if (omit) return;
    for (const child of e.children) insert(child, element, hidden, depth + 1);
  }

  for (const entry of page.root.children) insert(entry, body, manual.has(page.root.id), 0);
  if (!complete || !interpretableStyles(doc, omitted, changedTags)) return null;
  // A box that would cover a text run must participate in hit testing even when originally pointer-transparent.
  style('* { pointer-events:auto!important; animation-play-state:paused!important; transition:none!important }');
  for (const [el, [left, top]] of scrollers) el.scrollTo({ left, top, behavior: 'instant' });
  win.scrollTo({ left: page.scrollLeft, top: page.scroll, behavior: 'instant' });
  if (win.innerWidth !== width || win.innerHeight !== height) throw new ProtectedSceneError();
  const visible = new WeakMap();
  const get = el => el && win.getComputedStyle(el);
  const absolute = (s) => /^-?(?:\d+(?:\.\d+)?|\.\d+)px$/.test(s) ? parseFloat(s) : null;

  function boundsPseudo(el, st, box) {
    if (st.display === 'none' || st.visibility !== 'visible' || +st.opacity === 0) return null;
    const w = absolute(st.width), h = absolute(st.height);
    const left = absolute(st.left), right = absolute(st.right), top = absolute(st.top), bottom = absolute(st.bottom);
    const ml = absolute(st.marginLeft) || 0, mt = absolute(st.marginTop) || 0;
    if (st.transform === 'none' && w != null && h != null && (left != null || right != null) && (top != null || bottom != null)) {
      let parent = { x: 0, y: 0, right: width, bottom: height };
      if (st.position === 'absolute') {
        for (let p = el; p && p !== html; p = p.parentElement) {
          const c = get(p);
          if (c.position !== 'static' || c.transform !== 'none' || c.filter !== 'none' || c.contain !== 'none') {
            if (c.transform !== 'none' || c.filter !== 'none' || c.contain !== 'none') return { x: 0, y: 0, right: width, bottom: height };
            parent = p.getBoundingClientRect();
            break;
          }
        }
      } else if (st.position !== 'fixed') {
        parent = box;
      }
      const x = (left == null ? parent.right - right - w : parent.x + left) + ml;
      const y = (top == null ? parent.bottom - bottom - h : parent.y + top) + mt;
      const outset = 8 + (absolute(st.paddingLeft) || 0) + (absolute(st.paddingRight) || 0) +
        (absolute(st.paddingTop) || 0) + (absolute(st.paddingBottom) || 0);
      return { x: x - outset, y: y - outset, right: x + w + outset, bottom: y + h + outset };
    }
    return { x: 0, y: 0, right: width, bottom: height };
  }

  function verified(el) {
    if (!el) return false;
    if (visible.has(el)) return visible.get(el);
    const st = get(el);
    const safe = el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) &&
      st.visibility === 'visible' && +st.opacity === 1 && st.clipPath === 'none' && st.clip === 'auto' &&
      st.maskImage === 'none' && st.filter === 'none' && st.transform === 'none' && st.mixBlendMode === 'normal' &&
      st.backdropFilter === 'none' && st.contentVisibility !== 'hidden' && (!el.parentElement || verified(el.parentElement));
    visible.set(el, safe);
    return safe;
  }

  const transparent = new WeakMap();
  function inTransparentGroup(el) {
    if (!el) return false;
    if (transparent.has(el)) return transparent.get(el);
    const st = get(el);
    const zero = st.opacity === '0' && st.display !== 'contents' && st.animationName === 'none';
    const hidden = zero || inTransparentGroup(el.parentElement);
    transparent.set(el, hidden);
    return hidden;
  }

  function paintedHit(x, y) {
    const top = doc.elementFromPoint(x, y);
    if (!inTransparentGroup(top)) return top;
    return doc.elementsFromPoint(x, y).find(el => !inTransparentGroup(el));
  }

  const bg = (!protectedBoxes.has(body) && color(get(body).backgroundColor)) ||
    (!protectedBoxes.has(html) && color(get(html).backgroundColor)) || 'rgb(255, 255, 255)';
  const blockers = [];
  for (const el of body.querySelectorAll('*')) {
    if (blockers.length >= 2500) return null;
    const st = get(el);
    if (st.display === 'none' || st.visibility !== 'visible' || +st.opacity === 0) continue;
    const painted = [...el.childNodes].some(n => n.nodeType === 3 && /\S/u.test(n.data));
    const box = el.getBoundingClientRect();
    if (box.right <= 0 || box.bottom <= 0 || box.x >= width || box.y >= height || !box.width || !box.height) continue;
    if (st.animationName !== 'none' && st.animationDuration.split(',').some(time => parseFloat(time) > 0)) return null;
    if (el.matches('dialog[open], [data-abx-layout-popover]')) return null;
    if (inTransparentGroup(el)) continue;
    if (painted || st.position !== 'static' || MEDIA.test(el.localName) || st.backgroundImage !== 'none' || st.backgroundColor !== 'rgba(0, 0, 0, 0)') {
      blockers.push([el, box, false]);
    }
    const fill = color(st.backgroundColor);
    if (fill && !protectedBoxes.has(el) && verified(el) && st.backgroundImage === 'none' && st.borderRadius === '0px') {
      const x = Math.max(0, box.x), y = Math.max(0, box.y);
      const w = Math.min(width, box.right) - x, h = Math.min(height, box.bottom) - y;
      const hit = paintedHit(x + w / 2, y + h / 2);
      if (w >= 2 && h >= 2 && hit && el.contains(hit)) backgrounds.push({ x, y, w, h, color: fill });
    }
    for (const pseudo of ['::before', '::after']) {
      const ps = win.getComputedStyle(el, pseudo);
      if (ps.content !== 'none' && ps.content !== 'normal' &&
        (ps.position !== 'static' || ps.transform !== 'none' || ps.marginTop.startsWith('-') || ps.marginLeft.startsWith('-'))) {
        const rect = boundsPseudo(el, ps, box);
        if (rect) blockers.push([el, rect, true]);
      }
    }
  }
  const rows = [];
  const spans = sensitiveRanges(allText, terms);
  const adjacent = available.map(a => a.node.data).join('');
  const joinedSpans = sensitiveRanges(adjacent, terms);
  if (globalThis.ABX.detect.redactLongTyped(allText, terms.typed) !== allText ||
      globalThis.ABX.detect.redactLongTyped(adjacent, terms.typed) !== adjacent) return null;
  let index = 0, joinedIndex = 0;
  const range = doc.createRange();

  function* lines(node) {
    const end = node.length;
    range.selectNodeContents(node);
    const all = range.getClientRects();
    if (!all.length || all.length > 16) return;
    if (all.length === 1) { yield [node.data, all[0]]; return; }
    for (let from = 0; from < end;) {
      let lo = from + 1, hi = end;
      range.setStart(node, from);
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        range.setEnd(node, mid);
        if (range.getClientRects().length > 1) hi = mid - 1;
        else lo = mid;
      }
      if (lo < end && /[\ud800-\udbff]/.test(node.data[lo - 1])) return;
      range.setEnd(node, lo);
      const rects = range.getClientRects();
      if (rects.length === 1) yield [node.data.slice(from, lo), rects[0]];
      from = lo;
    }
  }

  for (let i = 0; i < available.length; i++) {
    const { node, masked, from } = available[i];
    const el = node.parentElement, value = node.data, end = from + value.length;
    const joinedFrom = from - i, joinedEnd = joinedFrom + value.length;
    while (spans[index]?.end <= from) index++;
    while (joinedSpans[joinedIndex]?.end <= joinedFrom) joinedIndex++;
    if (!value.trim() || !el || value.length > 2400 || !verified(el)) continue;
    for (const [line, r] of lines(node)) {
      if (!visibleRect(r, width, height)) continue;
      let inside = true, background = bg;
      for (let p = el; p && p !== html; p = p.parentElement) {
        const st = get(p), z = p.getBoundingClientRect(), edge = st.overflowX !== 'visible' || st.overflowY !== 'visible';
        if (st.backgroundImage !== 'none' || (edge && (r.x < z.x + p.clientLeft || r.y < z.y + p.clientTop ||
            r.right > z.x + p.clientLeft + p.clientWidth || r.bottom > z.y + p.clientTop + p.clientHeight))) {
          inside = false; break;
        }
        if (background === bg && color(st.backgroundColor)) background = st.backgroundColor;
      }
      if (!inside) continue;
      if (blockers.some(([box, v, pseudo]) => (pseudo || (box !== el && !box.contains(el))) &&
        v.x < r.right && v.right > r.x && v.y < r.bottom && v.bottom > r.y)) continue;
      const coords = [[r.x + .1, r.y + .1], [r.right - .1, r.y + .1], [r.x + .1, r.bottom - .1], [r.right - .1, r.bottom - .1],
        [r.x + r.width / 2, r.y + r.height / 2]];
      if (coords.some(([x, y]) => {
        const top = paintedHit(x, y);
        return !top || (top !== el && !top.contains(el));
      })) continue;
      const st = get(el);
      const ink = color(st.webkitTextFillColor || st.color);
      const size = parseFloat(st.fontSize), weight = Number(st.fontWeight);
      if (!ink || ink === background || !Number.isFinite(size) || size < 8 || size > 100 || !Number.isInteger(weight)) continue;
      const secret = masked || (spans[index]?.start < end) || (joinedSpans[joinedIndex]?.start < joinedEnd) ||
        sensitiveRanges(value.normalize('NFKC'), terms).length > 0;
      const box = { x: r.x, y: r.y, w: r.width, h: r.height };
      if (secret) { shapes.push({ ...box, color: 'rgb(211, 204, 193)' }); continue; }
      if (/^\s*[\p{Cf}\p{Cc}]/u.test(line)) continue;
      const cleaned = line.replace(/[\p{Cf}\p{Cc}]/gu, ' ').trim();
      if (cleaned) rows.push({ ...box, text: cleaned, ink, background, size, weight });
    }
  }
  return Object.freeze({ rows, shapes, backgrounds, background: bg });
}

export async function createProtectedLayout(signal) {
  signal?.throwIfAborted();
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.style.cssText = 'position:fixed;left:-16000px;top:-16000px;border:0;visibility:hidden;pointer-events:none';
  frame.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${LAYOUT_CSP}"></head><body></body></html>`;
  let abort;
  try {
    const ready = new Promise((resolve, reject) => {
      frame.onload = resolve;
      abort = () => reject(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
    });
    document.body.append(frame);
    await ready;
    const doc = frame.contentDocument;
    if (!doc?.defaultView?.Element.prototype.checkVisibility) throw new ProtectedSceneError();
    return {
      measure(page, blur, masks, scan) {
        const [w, h] = page.size;
        frame.width = w; frame.height = h;
        return safePrimitives(doc, page, blur, masks, scan);
      },
      close() { frame.remove(); },
    };
  } catch (e) { frame.remove(); throw e; }
  finally { signal?.removeEventListener('abort', abort); }
}

const images = new WeakMap();
async function decodeProtectedLayout(scene) {
  const { width, height, raster } = scene;
  const ctx = new OffscreenCanvas(2, 1).getContext('2d', { alpha: false, willReadFrequently: true });
  const n = (x) => Math.round(x * 100) / 100;
  const shape = (b) => `<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" fill="${b.color}"/>`;
  const rectangles = raster.shapes.map(shape).join('');
  const text = raster.rows.map(row => {
    const bg = shape({ ...row, color: row.background });
    const font = `${row.weight} ${row.size}px/${n(row.h)}px system-ui`;
    ctx.font = font;
    const advance = ctx.measureText(row.text).width;
    const value = escapeXml(row.text);
    const run = advance > row.w
      ? `<span style="display:inline-block;transform-origin:left;transform:scaleX(${Math.floor(row.w) / Math.ceil(advance)})">${value}</span>`
      : value;
    return `${bg}<foreignObject x="${n(row.x)}" y="${n(row.y)}" width="${n(row.w)}" height="${n(row.h)}"><div xmlns="http://www.w3.org/1999/xhtml" style="font:${font};color:${row.ink};white-space:pre;overflow:hidden">${run}</div></foreignObject>`;
  }).join('');
  const content = `<rect width="${width}" height="${height}" fill="${raster.background}"/>${raster.backgrounds.map(shape).join('')}${text}${rectangles}`;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)));
  const mark = (i) => `rgb(${hash[i]},${hash[i + 1]},${hash[i + 2]})`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height + 1}" viewBox="0 0 ${width} ${height + 1}">${content}<rect y="${height}" width="1" height="1" fill="${mark(0)}"/><foreignObject x="1" y="${height}" width="1" height="1"><div xmlns="http://www.w3.org/1999/xhtml" style="width:1px;height:1px;background:${mark(3)}"></div></foreignObject></svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  try {
    await img.decode();
    ctx.drawImage(img, 0, height, 2, 1, 0, 0, 2, 1);
    const bytes = ctx.getImageData(0, 0, 2, 1).data;
    if (!bytes.every((byte, i) => byte === (i % 4 === 3 ? 255 : hash[i < 4 ? i : i - 1]))) throw new ProtectedChecksumError();
  } catch { throw new ProtectedChecksumError(); }
  return img;
}

export function prepareProtectedLayout(scene) {
  const { raster } = scene;
  if (!images.has(raster)) images.set(raster, decodeProtectedLayout(scene));
  return images.get(raster);
}

export async function paintProtectedLayout(canvas, scene) {
  const { width, height } = scene;
  const img = await prepareProtectedLayout(scene);
  const out = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  const scale = Math.min(1180 / width, 560 / height);
  out.drawImage(img, 0, 0, width, height, (canvas.width - width * scale) / 2, 115, width * scale, height * scale);
}
