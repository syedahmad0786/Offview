import '../shared/detect.js';
import '../shared/privacy.js';
import { EV, MI, SRC, frameScan, hasPlace, urlAt } from './session.js';

const STATIC = new Set(['script', 'style', 'link', 'meta', 'head', 'base', 'template', 'noscript', 'title']);
const OMIT = new Set(['iframe', 'frame', 'object', 'embed', 'img', 'picture', 'source', 'video', 'audio', 'canvas', 'svg', 'math', 'slot', 'area']);
const CONTROLS = new Set(['input', 'textarea', 'select', 'option', 'datalist', 'output']);
const BLOCK = new Set(['address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'header', 'hgroup', 'legend', 'li', 'main', 'nav', 'p', 'pre', 'section', 'summary', 'table', 'tr']);
const HEAD = /^h[1-6]$/;
const HIDDEN_CLASSES = /(?:^|\s)(?:hidden|invisible|sr-only|visually-hidden|d-none)(?=\s|$)/i;
const HIDDEN_STYLE = /(?:^|;)\s*(?:(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?|content-visibility\s*:\s*hidden)(?=\s|!|;|$))/i;
const SAFE_ATTR = /^(?:id|class|style|hidden|inert|open|dir|lang|role|title|alt|name|align|width|height|colspan|rowspan|start|reversed|type|disabled|checked|selected|aria-[a-z-]+|data-[a-z0-9-]+)$/i;
const FLAG_KEYS = ['style', 'class', 'hidden', 'inert', 'aria-hidden', 'type', 'contenteditable', 'role', 'open', 'href', 'data-private',
  'email', 'data-hovercard-id', 'data-hovercard-owner-id', 'data-name', 'itemprop', 'aria-label'];
const CONTROL_ROLE = /^(?:textbox|searchbox|combobox|listbox|spinbutton|password)$/i;
const REDACT = '[redacted]';
const CHARS_MAX = 400_000;
const NODES_MAX = 100_000;
const EVENTS_MAX = 160_000;
const dimension = (n, limit = 8192) => Number.isFinite(n) && n > 0 && n <= limit;
const nodeId = (id) => Number.isSafeInteger(id) && id > 0;
const finite = (n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000;
const own = (o, k) => Object.hasOwn(o, k);
const normalized = (s) => s.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, c => /\s/u.test(c) ? ' ' : '').replace(/\s+/gu, ' ');

export class ProtectedSceneError extends Error {
  constructor(message = 'Recorded page content could not be verified for protected export.') {
    super(message);
    this.name = 'ProtectedSceneError';
  }
}

const requireScene = (ok) => { if (!ok) throw new ProtectedSceneError(); };

function flags(container, attrs) {
  if (attrs == null) return;
  requireScene(typeof attrs === 'object' && !Array.isArray(attrs));
  for (const k of FLAG_KEYS) {
    if (!own(attrs, k)) continue;
    const value = attrs[k];
    if (value == null) { delete container[k]; continue; }
    if (k === 'href') container[k] = typeof value === 'string' && !!globalThis.ABX.detect.profileHandle(value);
    else if (k === 'style') container[k] = typeof value === 'string' && HIDDEN_STYLE.test(value);
    else if (k === 'class') container[k] = typeof value === 'string' && HIDDEN_CLASSES.test(value);
    else if (k === 'type') container[k] = String(value).toLowerCase() === 'hidden';
    else if (k === 'role') container[k] = CONTROL_ROLE.test(String(value));
    else if (k === 'aria-hidden') container[k] = String(value).toLowerCase() === 'true';
    else if (k === 'contenteditable') container[k] = String(value).toLowerCase() !== 'false';
    else if (k === 'itemprop') container[k] = String(value).toLowerCase() === 'name';
    else if (k === 'aria-label') container[k] = /^from:/i.test(String(value));
    else container[k] = true;
  }
}

function rememberLayout(entry, attrs) {
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === '_cssText') {
      if (typeof value === 'string') entry.css = value;
      else if (value == null) entry.css = undefined;
      continue;
    }
    if (entry.tag === 'link' && key === 'rel') entry.stylesheet = /\bstylesheet\b/i.test(String(value));
    const href = key === 'href' && entry.tag === 'a' && typeof value === 'string' &&
      !/^\s*(?!https?:)[a-z][-\w+.]*:/i.test(value.replace(/[\p{Cc}]/gu, ''));
    if (!SAFE_ATTR.test(key) && !href) {
      if (value == null) entry.omitted.delete(key.toLowerCase());
      else entry.omitted.set(key.toLowerCase(), key === 'value' ? null : String(value));
      continue;
    }
    entry.omitted.delete(key.toLowerCase());
    if (value == null) { delete entry.layoutAttrs[key]; if (key === 'style') entry.styleDelta?.clear(); }
    else if (typeof value === 'string' && value.length <= 65536) {
      entry.layoutAttrs[key] = value;
      if (key === 'style') entry.styleDelta?.clear();
    }
    else if (key === 'style' && typeof value === 'object' && !Array.isArray(value)) {
      entry.styleDelta ??= new Map();
      for (const [p, v] of Object.entries(value)) {
        if (!/^(?:--)?[a-z][a-z\d-]*$/i.test(p) || (v !== false && typeof v !== 'string' &&
          !(Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && v[1] === 'important'))) entry.badStyle = true;
        else entry.styleDelta.set(p, v);
      }
    } else if (key === 'style') entry.badStyle = true;
  }
}

function addTree(page, spec, parent = null, depth = 0, before = null) {
  requireScene(depth <= 180 && page.nodes.size < NODES_MAX && spec && nodeId(spec.id) && !page.nodes.has(spec.id));
  const tag = spec.type === 2 ? String(spec.tagName || '').toLowerCase() : '';
  requireScene([0, 1, 2, 3, 4, 5].includes(spec.type) && tag.length <= 120);
  const entry = { id: spec.id, tag, type: spec.type, parent, children: [], attrs: Object.create(null),
    layoutAttrs: Object.create(null), omitted: new Map(), ignored: !!spec.isShadow };
  if (tag === 'style' || (tag === 'link' && /\bstylesheet\b/i.test(String(spec.attributes?.rel))) ||
      own(spec.attributes || {}, '_cssText') || spec.attributes?.style) page.unverifiedStyle = true;
  if (spec.type === 3) {
    requireScene(typeof spec.textContent === 'string' && spec.textContent.length <= CHARS_MAX);
    entry.text = spec.textContent;
  }
  flags(entry.attrs, spec.attributes);
  rememberLayout(entry, spec.attributes);
  page.nodes.set(entry.id, entry);
  if (parent) {
    if (before) parent.children.splice(parent.children.indexOf(before), 0, entry);
    else parent.children.push(entry);
  }
  if ((STATIC.has(tag) && tag !== 'head' && tag !== 'style') || OMIT.has(tag) || entry.ignored) return entry;
  requireScene(spec.childNodes == null || Array.isArray(spec.childNodes));
  for (const child of spec.childNodes || []) addTree(page, child, entry, depth + 1);
  return entry;
}

function removeTree(page, entry) {
  if (!entry.parent) throw new ProtectedSceneError();
  const i = entry.parent.children.indexOf(entry);
  requireScene(i >= 0);
  entry.parent.children.splice(i, 1);
  const pending = [entry];
  while (pending.length) {
    const current = pending.pop();
    page.nodes.delete(current.id);
    for (const child of current.children) pending.push(child);
  }
}

function mutate(page, data) {
  for (const k of ['removes', 'adds', 'attributes', 'texts']) requireScene(data[k] == null || Array.isArray(data[k]));
  for (const r of data.removes || []) {
    const entry = page.nodes.get(r.id);
    if (entry) removeTree(page, entry);
  }
  let pending = data.adds || [];
  while (pending.length) {
    const defer = [];
    for (const add of pending) {
      const parent = page.nodes.get(add.parentId);
      if (!parent) { defer.push(add); continue; }
      if (add.isAttachIframe || (STATIC.has(parent.tag) && parent.tag !== 'head' && parent.tag !== 'style') || OMIT.has(parent.tag) || parent.ignored || add.node?.isShadow) continue;
      const before = page.nodes.get(add.nextId);
      if (nodeId(add.nextId) && !before) { defer.push(add); continue; }
      requireScene(!before || before.parent === parent);
      addTree(page, add.node, parent, 0, before);
    }
    if (defer.length === pending.length) {
      // A missing parent can belong to an omitted iframe/shadow tree. An unresolved insertion under a known
      // parent has ambiguous ordering; do not encode potentially incomplete redaction across adjacent nodes.
      requireScene(!defer.some(a => page.nodes.has(a.parentId)));
      break;
    }
    pending = defer;
  }
  for (const a of data.attributes || []) {
    const entry = page.nodes.get(a.id);
    if (entry?.tag === 'link' && own(a.attributes || {}, 'rel')) page.unverifiedStyle = true;
    if (own(a.attributes || {}, '_cssText') || a.attributes?.style) page.unverifiedStyle = true;
    if (entry) { flags(entry.attrs, a.attributes); rememberLayout(entry, a.attributes); }
  }
  for (const t of data.texts || []) {
    const entry = page.nodes.get(t.id);
    if (!entry || entry.type !== 3) continue;
    requireScene(typeof t.value === 'string' && t.value.length <= CHARS_MAX);
    entry.text = t.value;
  }
  page.version++;
}

function applyEvent(page, e) {
  const data = e.data;
  (page.frames ??= frameScan()).see(e);
  if (e.type === EV.Meta) {
    const url = typeof data?.href === 'string' ? data.href : '';
    if (page.metaURL !== url) page.root = null;
    page.metaURL = url;
    if (dimension(data?.width) && dimension(data?.height)) { page.size = [data.width, data.height]; page.version++; }
    return;
  }
  if (e.type === EV.FullSnapshot) {
    requireScene(data?.node?.type === 0);
    page.nodes.clear();
    page.unverifiedStyle = false;
    page.unknownRules = false;
    page.root = addTree(page, data.node);
    page.scroll = finite(data.initialOffset?.top) ? Math.max(0, data.initialOffset.top) : 0;
    page.scrollLeft = finite(data.initialOffset?.left) ? data.initialOffset.left : 0;
    page.scrollById = new Map();
    page.point = null;
    page.click = null;
    page.version++;
    return;
  }
  if (!page.root || e.type !== EV.Incremental || !data) return;
  if (data.source === SRC.Mutation) mutate(page, data);
  else if ([8, 13, 15].includes(data.source)) page.unknownRules = page.unverifiedStyle = true;
  else if (data.source === SRC.ViewportResize && dimension(data.width) && dimension(data.height)) { page.size = [data.width, data.height]; page.version++; }
  else if (data.source === SRC.Scroll && finite(data.y)) {
    const target = page.nodes.get(data.id);
    const x = finite(data.x) ? data.x : 0;
    if (target && (target === page.root || target.tag === 'html' || target.tag === 'body')) {
      page.scroll = Math.max(0, data.y);
      page.scrollLeft = x;
    } else if (target) page.scrollById.set(target.id, [x, data.y]);
    page.scrolledAt = e.timestamp;
    page.version++;
  } else if (data.source === SRC.MouseInteraction && finite(data.x) && finite(data.y) && hasPlace(data)) {
    page.point = page.frames.of(data.id) ? null : { x: data.x, y: data.y }; // a place inside a frame is not one on the page
    if (page.point && [MI.Click, MI.DblClick, MI.TouchEnd].includes(data.type)) page.click = { ...page.point, ts: e.timestamp };
  } else if ((data.source === SRC.MouseMove || data.source === SRC.TouchMove) && Array.isArray(data.positions)) {
    const point = data.positions.at(-1);
    if (finite(point?.x) && finite(point?.y)) page.point = page.frames.of(point.id) ? null : { x: point.x, y: point.y };
  }
}

function sensitiveRanges(text, opts) {
  const ranges = globalThis.ABX.detect.findAll(text, opts).concat(globalThis.ABX.detect.namesNearEmails(text));
  for (const m of text.matchAll(/(?:\b[a-z][-a-z0-9+.]*:\/\/|\b(?:mailto|data|javascript|blob|file):|\/\/(?=\w)|\bwww\.)[^\s<>"'`]+|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+(?=[:/?#])[^ \t\r\n<>"'`]*/giu)) {
    ranges.push({ start: m.index, end: m.index + m[0].length });
  }
  for (const m of ranges) requireScene(Number.isInteger(m.start) && Number.isInteger(m.end) && m.start >= 0 && m.end > m.start && m.end <= text.length);
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const union = [];
  for (const r of ranges) {
    const prev = union.at(-1);
    if (prev && prev.end >= r.start) prev.end = Math.max(prev.end, r.end);
    else union.push({ start: r.start, end: r.end });
  }
  return union;
}

function bodyRows(page, opts, masks) {
  let body;
  for (const n of page.root.children) {
    if (n.tag === 'html') body = n.children.find(c => c.tag === 'body');
    if (body) break;
  }
  requireScene(body);
  if (masks.has(page.root.id) || masks.has(body.parent.id)) return [];
  const rows = [];
  let line = '', style = 'body', rawLength = 0;
  const flush = () => { if (line.trim()) rows.push({ style, text: line.trim() }); line = ''; };
  const visit = (entry, depth = 0) => {
    requireScene(depth <= 180);
    const a = entry.attrs, tag = entry.tag;
    if (entry.ignored || STATIC.has(tag) || OMIT.has(tag) || a.hidden || a.inert || a['aria-hidden'] || a.style || a.class || a.type) return;
    if (masks.has(entry.id) || a.contenteditable || a.role || a['data-private'] || CONTROLS.has(tag) || a.href || a.email || a['data-hovercard-id'] ||
        a['data-hovercard-owner-id'] || a['data-name'] || a.itemprop || a['aria-label']) { line += REDACT; return; }
    if (entry.type === 3) {
      rawLength += entry.text.length;
      requireScene(rawLength <= CHARS_MAX && !entry.text.includes('\0abx:'));
      line += normalized(entry.text);
      return;
    }
    if (tag === 'br' || tag === 'hr') { flush(); return; }
    const previous = style;
    if (BLOCK.has(tag) || HEAD.test(tag) || tag === 'button') flush();
    if (HEAD.test(tag)) style = 'heading';
    if (tag === 'li') style = 'list';
    if (tag === 'button') style = 'button';
    if (tag === 'nav') style = 'nav';
    for (const child of entry.children) {
      if (tag === 'details' && !a.open && child.tag !== 'summary') continue;
      visit(child, depth + 1);
      if (child.tag === 'td' || child.tag === 'th') line += '  ';
    }
    if (BLOCK.has(tag) || HEAD.test(tag) || tag === 'button') flush();
    style = previous;
  };
  visit(body);
  flush();
  // Scan the whole flowing body, including adjacent inline text nodes and cross-row terms.
  const text = rows.map(r => r.text).join('\n');
  requireScene(text.length <= CHARS_MAX);
  if (globalThis.ABX.detect.redactLongTyped(text, opts.typed) !== text ||
      rows.some(r => globalThis.ABX.detect.redactLongTyped(r.text, opts.typed) !== r.text)) {
    return rows.map(row => Object.freeze({ style: row.style, text: REDACT }));
  }
  const ranges = sensitiveRanges(text, opts);
  let off = 0, ri = 0;
  return rows.map(row => {
    const end = off + row.text.length;
    let cursor = off, safe = '';
    while (ri < ranges.length && ranges[ri].end <= off) ri++;
    for (let i = ri; i < ranges.length && ranges[i].start < end; i++) {
      const match = ranges[i];
      safe += text.slice(cursor, Math.max(cursor, match.start)) + REDACT;
      cursor = Math.min(end, match.end);
    }
    safe += text.slice(cursor, end);
    off = end + 1;
    return Object.freeze({ style: row.style, text: safe });
  });
}

function hostCue(raw, settings, opts) {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !/^[a-z\d.-]{1,253}$/i.test(url.hostname)) return null;
  if (globalThis.ABX.privacy.privateFor(raw, settings) || globalThis.ABX.privacy.excludedBy(raw, settings)) return false;
  const host = url.hostname;
  const label = /^[\d.]+$/.test(host) || sensitiveRanges(host.replace(/[.-]/g, ' '), opts).length ? 'Recorded site' : host;
  return { origin: url.origin, label };
}

export function createProtectedSceneWindow(chunks, tab, settings, blur, captureSettings, blurNodes = [], measure) {
  requireScene(Array.isArray(chunks) && tab && tab.kind !== 'screen' && settings && blur && globalThis.ABX.detect?.findAll &&
    globalThis.ABX.privacy?.privateFor);
  requireScene(Array.isArray(blurNodes));
  const masks = new Set(), terms = new Set(blur.terms || []), requireExisting = new Set();
  for (const mask of blurNodes) {
    const picked = typeof mask?.text === 'string' && mask.text.trim().length >= 2;
    if (picked) terms.add(mask.text);
    if (mask?.tabId !== tab.tabId) continue;
    requireScene(nodeId(mask.nodeId));
    masks.add(mask.nodeId);
    if (!picked) requireExisting.add(mask.nodeId);
  }
  const opts = { ...blur, terms, names: true, companies: true, amounts: !!blur.amounts, typedStrict: true };
  const pages = new Map();
  let count = 0;
  for (const chunk of chunks) {
    requireScene(chunk.tabId === tab.tabId && (typeof chunk.pageId === 'string' || Number.isSafeInteger(chunk.pageId)) && Array.isArray(chunk.events));
    let page = pages.get(chunk.pageId);
    if (!page) {
      page = { id: chunk.pageId, queue: [], index: 0, nodes: new Map(), version: 0, scroll: 0, size: [1280, 800] };
      pages.set(chunk.pageId, page);
    }
    for (const e of chunk.events) {
      requireScene(e && Number.isFinite(e.timestamp) && ++count <= EVENTS_MAX);
      page.queue.push(e);
    }
  }
  for (const page of pages.values()) {
    page.queue.sort((a, b) => a.timestamp - b.timestamp);
    page.first = page.queue.find(e => e.type === EV.FullSnapshot)?.timestamp ?? Infinity;
  }
  let last = -Infinity, cached = null;
  return (t) => {
    requireScene(Number.isFinite(t) && t >= last);
    last = t;
    let page;
    for (const p of pages.values()) if (p.first <= t && (!page || p.first >= page.first)) page = p;
    if (!page) return { coverage: 'unavailable', site: '', rows: [] };
    while (page.index < page.queue.length && page.queue[page.index].timestamp <= t) applyEvent(page, page.queue[page.index++]);
    const currentURL = urlAt(tab, t);
    const meta = hostCue(page.metaURL, settings, opts);
    const current = hostCue(currentURL, settings, opts);
    const recordedMeta = captureSettings ? hostCue(page.metaURL, captureSettings, opts) : meta;
    const recordedCurrent = captureSettings ? hostCue(currentURL, captureSettings, opts) : current;
    if ([meta, current, recordedMeta, recordedCurrent].includes(false)) {
      return { coverage: 'masked', site: '', rows: [] };
    }
    if (!page.root || (!measure && page.unverifiedStyle) || page.unknownRules || [...requireExisting].some(id => !page.nodes.has(id)) ||
      !meta || !current || meta.origin !== current.origin || !recordedMeta || !recordedCurrent) {
      return { coverage: measure ? 'unsupported' : 'masked', site: '', rows: [] };
    }
    if (cached?.page !== page || cached.version !== page.version || (measure && cached.scroll !== page.scroll)) {
      const rows = measure ? measure(page, opts, masks, sensitiveRanges) : bodyRows(page, opts, masks);
      cached = { page, version: page.version, scroll: page.scroll, rows: Object.freeze(rows || []), masked: !rows };
    }
    if (cached.masked) return { coverage: measure ? 'unsupported' : 'masked', site: '', rows: [] };
    return {
      coverage: 'page', site: current.label, ...(measure ? { raster: cached.rows } : { rows: cached.rows }),
      scroll: page.scroll, width: page.size[0], height: page.size[1],
      point: page.point, click: page.click && t - page.click.ts < 400 ? page.click : null,
      scrolling: t - page.scrolledAt < 250,
    };
  };
}
