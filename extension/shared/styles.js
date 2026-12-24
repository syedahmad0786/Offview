// Page styles the capture library could not put into the recording (pure; content script, service worker, model).
// The library inlines a stylesheet's rules when it serializes the <link>, if the page can read them at that
// moment. It cannot when the sheet comes from another origin without CORS, and it does not when the sheet had not
// loaded yet; such a <link> stays { rel, href } and offline replay has nothing to show. The recorder then stores
// the text in one custom event of the page's own stream,
//   { type: 5, data: { tag: 'abx-style', payload: { id, href, _cssText } } }
// where id is the <link>'s node id in that page's stream (href, as stored, is there for the reader only), or with
// no id and href the address of an @import left in an inlined sheet. The model puts the text into the <link> (or
// in place of the @import) when a recording is loaded for replay. Nothing is loaded at replay. A link is matched
// by its node, not by its address: stored addresses are scrubbed (Strict masks digits, secret parameters are cut),
// so two sheets can have one stored address. The text is treated like a stylesheet the library inlined: same
// storage, same scrub (none, in Strict too: shared/sanitize.js leaves _cssText and <style> text as they are).
(function (root) {
  'use strict';
  const STYLE_TAG = 'abx-style';
  // Bounds far above real pages (a commerce admin adds 50 to 160 stylesheets to one document); what passes one is
  // counted on the tab's row and said in the recording's health, never dropped in silence.
  const SHEET_MAX = 16 * 1024 * 1024;      // text of one stylesheet, its imports included
  const DOCUMENT_SHEETS_MAX = 4096;        // stylesheets handled per document
  const RECORDING_MAX = 512 * 1024 * 1024; // fetched text per recording
  const TEXT_CACHE_MAX = 64 * 1024 * 1024; // the worker's memory of fetched text
  // Pictures and fonts the page loaded (the twin of the stylesheet fetch): one custom event per address,
  //   { type: 5, data: { tag: 'abx-asset', payload: { url, _data } } }
  // where _data is a data: URL of the bytes. The model puts it wherever the page's events name that address (an
  // image's src or srcset, a url() in a stylesheet or a style attribute), so replay and exports load nothing.
  const ASSET_TAG = 'abx-asset';
  const ASSET_MAX = 12 * 1024 * 1024;          // bytes of one picture or font
  const DOCUMENT_ASSETS_MAX = 4096;            // pictures and fonts handled per document
  const ASSETS_RECORDING_MAX = 1024 * 1024 * 1024; // fetched bytes per recording
  const ASSET_CACHE_MAX = 96 * 1024 * 1024;    // the worker's memory of fetched pictures and fonts (as data: URLs)
  const IMPORT_DEPTH = 2;

  // @import url("x") media;  |  @import "x" media;
  const IMPORT_RE = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)|"([^"]*)"|'([^']*)')\s*([^;{}]*);?/gi;
  const URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s][^)]*?))\s*\)/gi;
  const isHttp = (u) => { try { return /^https?:$/.test(new URL(u).protocol); } catch (e) { return false; } };

  // An @import written without a scheme ("//host/a.css") has the scheme of the sheet it is in. sheet: that sheet's
  // address when it is known; a sheet with no http(s) address of its own (a <style>, a sheet the capture library put
  // in place) has the page's. Any other address is returned as it is.
  function importAddress(url, sheet, page) {
    const v = String(url || '');
    if (!/^\/\/[^/]/.test(v)) return v;
    for (const base of [sheet, page]) {
      try { const scheme = new URL(String(base)).protocol; if (/^https?:$/.test(scheme)) return scheme + v; } catch (e) { /* no address: the next one */ }
    }
    return v;
  }

  // Every url(...) and @import "..." made absolute against the stylesheet's own address, as the capture library does
  // for the sheets it inlines (at replay the page policy blocks them all the same).
  function absolutize(css, base) {
    const abs = (u) => {
      const v = String(u || '').trim();
      if (!v || /^(?:data:|blob:|about:|#)/i.test(v)) return v;
      try { return new URL(v, base).href; } catch (e) { return v; }
    };
    return String(css)
      .replace(/@import\s+(?:"([^"]*)"|'([^']*)')/gi, (m, a, b) => '@import url("' + abs(a != null ? a : b) + '")')
      .replace(URL_RE, (m, a, b, c) => 'url("' + abs(a != null ? a : b != null ? b : c) + '")');
  }

  // The @import rules in a text: [{ url, media, text }] (url as written), never one inside a comment. leading: the
  // text is a stylesheet as served, where the browser loads only the @imports before any other rule (after @charset
  // and @layer statements); text this code wrote can have a leftover @import after rules it put in place.
  const COMMENT_RE = /\/\*[\s\S]*?(?:\*\/|$)/g;
  const LEAD_RE = /(?:\s|<!--|-->|@charset\s*(?:"[^"]*"|'[^']*')\s*;|@layer\s+[^;{}]+;)*/y;
  function imports(css, leading = false) {
    const out = [];
    const text = String(css).replace(COMMENT_RE, ' ');
    const add = (m) => out.push({ url: [m[1], m[2], m[3], m[4], m[5]].find((x) => x != null) || '', media: String(m[6] || '').trim(), text: m[0] });
    if (!leading) {
      for (const m of text.matchAll(IMPORT_RE)) add(m);
      return out;
    }
    const one = new RegExp(IMPORT_RE.source, 'iy');
    for (let at = 0; ;) {
      LEAD_RE.lastIndex = at;
      LEAD_RE.exec(text);
      one.lastIndex = LEAD_RE.lastIndex;
      const m = one.exec(text);
      if (!m || (!m[0].endsWith(';') && text.slice(one.lastIndex).trim())) return out;
      add(m);
      at = one.lastIndex;
    }
  }
  // The rules of an imported sheet under the conditions of its @import ("layer(a) supports(display: grid) screen"),
  // written as blocks. null: a condition this cannot read, so the @import is better left as it is.
  function wrap(body, cond) {
    let rest = String(cond || '').trim();
    let open = '', close = '';
    const layer = /^layer(?:\(\s*([\w.-]+)\s*\))?(?=\s|$)/i.exec(rest);
    if (layer) { open += '@layer ' + (layer[1] ? layer[1] + ' ' : '') + '{'; close += '}'; rest = rest.slice(layer[0].length).trim(); }
    if (/^supports\(/i.test(rest)) {
      let depth = 0, end = -1;
      for (let i = 8; i < rest.length; i++) {
        if (rest[i] === '(') depth++;
        else if (rest[i] === ')' && --depth === 0) { end = i; break; }
      }
      if (end < 0) return null;
      const inner = rest.slice(9, end).trim();
      open += '@supports ' + (/^[\w-]+\s*:/.test(inner) ? '(' + inner + ')' : inner) + ' {'; close += '}';
      rest = rest.slice(end + 1).trim();
    }
    if (/\b(?:layer|supports)\s*\(/i.test(rest)) return null;
    if (rest) { open += '@media ' + rest + ' {'; close += '}'; }
    return open + body + close;
  }
  // Each @import whose text is known (get(url) -> css or null) is replaced by that text, under its conditions.
  function inlineImports(css, get, depth) {
    const left = depth == null ? IMPORT_DEPTH + 1 : depth;
    return String(css).replace(IMPORT_RE, (text, a, b, c, d, e, cond) => {
      const url = [a, b, c, d, e].find((x) => x != null) || '';
      const found = left > 0 ? get(url) : null;
      if (typeof found !== 'string') return text;
      const out = wrap(inlineImports(found, get, left - 1), cond);
      return out == null ? text : out;
    });
  }

  // Is this a stylesheet and not something else served at that address (an error page, a login page, a script)?
  function looksLikeCss(text, contentType) {
    const t = String(text || '');
    const type = String(contentType || '').toLowerCase();
    if (/<\s*(?:!doctype|html|head|body|script|iframe)\b/i.test(t.slice(0, 4096)) || /^\s*</.test(t)) return false;
    if (/^text\/css\b/.test(type)) return true;
    if (type && !/^(?:text\/plain|application\/octet-stream|binary\/octet-stream)\b/.test(type)) return false;
    return /[^{}]+\{[^{}]*\}/.test(t) || /^\s*(?:@charset|@import|\/\*)/.test(t);
  }

  const relOf = (attrs) => String((attrs && attrs.rel) || '').toLowerCase().split(/\s+/);
  const isSheetLink = (n) => !!n && String(n.tagName || '').toLowerCase() === 'link' && !!n.attributes && relOf(n.attributes).includes('stylesheet');
  // In serialized nodes (a full snapshot's tree, or the node of an addition): the stylesheet links the library left
  // as an address, and the @import addresses left inside the sheets it did inline (a <link>'s or a <style>'s).
  function pending(node, out) {
    const found = out || { links: [], imports: [] };
    const walk = (n) => {
      if (!n) return;
      const a = n.attributes;
      if (a) {
        if (isSheetLink(n) && typeof a.href === 'string' && a.href && typeof a._cssText !== 'string') found.links.push({ id: n.id, href: a.href, media: String(a.media || '').trim().toLowerCase() });
        if (typeof a._cssText === 'string' && a._cssText.includes('@import')) for (const i of imports(a._cssText)) if (i.url) found.imports.push(i.url);
      }
      if (n.isStyle === true && typeof n.textContent === 'string' && n.textContent.includes('@import')) for (const i of imports(n.textContent, true)) if (i.url) found.imports.push(i.url);
      for (const c of n.childNodes || []) walk(c);
    };
    walk(node);
    return found;
  }

  // An address as the asset map keys it: absolute, without its fragment. '' when it is not http(s).
  function assetKey(url, base) {
    if (typeof url !== 'string' || /^\s*(?:#|$)/.test(url)) return '';
    try { const u = new URL(url, base); if (!/^https?:$/.test(u.protocol)) return ''; u.hash = ''; return u.href; } catch (e) { return ''; }
  }
  // What the bytes are, by their first bytes (the server's word is not trusted): a MIME type, or null when they are
  // neither a picture nor a font.
  function assetType(bytes) {
    const b = bytes || [];
    const at = (i, text) => { for (let k = 0; k < text.length; k++) if (b[i + k] !== text.charCodeAt(k)) return false; return true; };
    if (b[0] === 0x89 && at(1, 'PNG')) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (at(0, 'GIF8')) return 'image/gif';
    if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
    if (at(4, 'ftyp') && (at(8, 'avif') || at(8, 'avis'))) return 'image/avif';
    if (at(0, 'BM')) return 'image/bmp';
    if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return 'image/x-icon';
    if (at(0, 'wOF2')) return 'font/woff2';
    if (at(0, 'wOFF')) return 'font/woff';
    if (at(0, 'OTTO')) return 'font/otf';
    if ((b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) || at(0, 'true') || at(0, 'ttcf')) return 'font/ttf';
    let head = '';
    for (let i = 0; i < Math.min(b.length, 2048); i++) head += String.fromCharCode(b[i]);
    if (/^(?:\xef\xbb\xbf)?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
    return null;
  }
  function dataUrl(type, bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return 'data:' + type + ';base64,' + btoa(binary);
  }
  async function readAsset(res) {
    if (!res.ok || !res.body) return { reason: 'http' };
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > ASSET_MAX) { await reader.cancel(); return { reason: 'size' }; }
      parts.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
    const type = assetType(bytes);
    return type ? { data: dataUrl(type, bytes), bytes: size } : { reason: 'type' };
  }
  function assetBytes(data) {
    const start = data.indexOf(',') + 1;
    return start ? (data.length - start) * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) : 0;
  }
  function admitAsset(members, key, bytes) {
    if (typeof key !== 'string' || !/^[a-z0-9]+-[a-z0-9]+$/.test(key) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > ASSET_MAX) return 'size';
    const fresh = members.filter((r) => !r.assetHashes?.has(key));
    if (fresh.some((r) => (r.assetBytes || 0) + bytes > ASSETS_RECORDING_MAX)) return 'full';
    for (const r of fresh) {
      r.assetHashes ||= new Set();
      r.assetHashes.add(key);
      r.assetBytes = (r.assetBytes || 0) + bytes;
    }
    return null;
  }
  // The stored pictures and fonts of one page's events put where their addresses are. keep(url) -> data or null.
  function assetLookup(map) {
    const seen = new Map();
    return (raw) => {
      const v = String(raw || '').trim();
      if (!v || /^(?:data:|about:|#)/i.test(v)) return null;
      if (seen.has(v)) return seen.get(v);
      let out = null;
      const hash = v.indexOf('#');
      const key = assetKey(v);
      if (key && map.has(key)) out = map.get(key) + (hash >= 0 ? v.slice(hash) : '');
      else if (map.has(v)) out = map.get(v);
      if (seen.size < 20000) seen.set(v, out);
      return out;
    };
  }
  function assetCss(css, get) {
    if (css && typeof css === 'object') {
      let out = css;
      for (const [key, entry] of Object.entries(css)) {
        const value = Array.isArray(entry) ? entry[0] : entry;
        if (typeof value !== 'string') continue;
        const next = assetCss(value, get);
        if (next === value) continue;
        if (out === css) out = { ...css };
        out[key] = Array.isArray(entry) ? [next, entry[1]] : next;
      }
      return out;
    }
    if (typeof css !== 'string' || !/url\(/i.test(css)) return css;
    return css.replace(URL_RE, (m, a, b, c) => {
      const raw = a ?? b ?? c, d = get(raw);
      if (d == null) return m;
      const logo = !d.includes('#') && /logo/i.test(String(raw).split(/[?#]/)[0].split('/').pop());
      return 'url("' + d + (logo ? '#abx-logo' : '') + '")';
    });
  }
  // srcset -> the candidate the recording has ('' when none): the page chose it, so it is the one that was shown
  function assetSrcset(value, get) {
    for (const part of String(value || '').split(/,\s+|,(?=https?:)/)) {
      const url = part.trim().split(/\s+/)[0];
      const d = url ? get(url) : null;
      if (d) return d;
    }
    return '';
  }
  function assetAttributes(tag, attributes, get, snapshot) {
    let a = attributes;
    const edit = () => (a === attributes ? (a = { ...attributes }) : a);
    const drop = (k) => { if (snapshot) delete edit()[k]; else edit()[k] = null; };
    for (const k of ['src', 'poster', 'href', 'xlink:href', 'background']) {
      if (typeof a[k] !== 'string' || !a[k] || ((k === 'href' || k === 'xlink:href') && tag !== 'image')) continue;
      const d = get(a[k]);
      if (d) edit()[k] = d;
    }
    if (typeof a.srcset === 'string' && a.srcset) {
      const d = assetSrcset(a.srcset, get);
      if (d && tag === 'img') { edit().src = d; drop('srcset'); if ('sizes' in a) drop('sizes'); }
      else if (d) edit().srcset = d;
    }
    for (const k of ['style', '_cssText']) {
      const css = assetCss(a[k], get);
      if (css !== a[k]) edit()[k] = css;
    }
    if (tag === 'img' && a.src !== attributes.src) {
      if (/logo/i.test(String(attributes.srcset || attributes.src || '').split(/[?#]/)[0].split('/').pop())) edit()['data-abx-logo'] = '';
      else if (!snapshot) drop('data-abx-logo');
    }
    return a;
  }
  function applyPageAssets(events) {
    let map = null;
    for (const e of events || []) {
      if (!e || e.type !== 5 || !e.data || e.data.tag !== ASSET_TAG) continue;
      const p = e.data.payload;
      if (p && typeof p.url === 'string' && typeof p._data === 'string' && /^data:/i.test(p._data)) (map || (map = new Map())).set(p.url, p._data);
    }
    if (!map) return events;
    const get = assetLookup(map);
    const tags = new Map();
    const sized = new Set(); // elements the page gave a width or a height attribute
    const node = (n, parentTag) => {
      if (!n) return n;
      if (n.tagName) tags.set(n.id, String(n.tagName).toLowerCase());
      if (n.attributes && (n.attributes.width != null || n.attributes.height != null)) sized.add(n.id);
      const attributes = n.attributes ? assetAttributes(tags.get(n.id), n.attributes, get, true) : n.attributes;
      let textContent = n.textContent;
      if (n.isStyle === true || (parentTag === 'style' && n.type === 3)) {
        tags.set(n.id, '#style');
        textContent = assetCss(textContent, get);
      }
      const childNodes = n.childNodes && n.childNodes.map(child => node(child, tags.get(n.id)));
      if (attributes === n.attributes && textContent === n.textContent && (!childNodes || childNodes.every((c, i) => c === n.childNodes[i]))) return n;
      return { ...n, ...(attributes ? { attributes } : {}), ...(textContent !== n.textContent ? { textContent } : {}), ...(childNodes ? { childNodes } : {}) };
    };
    const tagged = (e) => !!e && e.type === 5 && !!e.data && e.data.tag === ASSET_TAG;
    const picks = (e) => tagged(e) && !!e.data.payload && Array.isArray(e.data.payload.picks);
    const carried = (e) => tagged(e) && !picks(e);
    // in time order, so an attribute change finds the tag its node was added with
    const ordered = events.filter((e) => !carried(e));
    const order = ordered.map((e, i) => i).sort((x, y) => ((ordered[x] && ordered[x].timestamp) || 0) - ((ordered[y] && ordered[y].timestamp) || 0) || x - y);
    const out = ordered.slice();
    for (const i of order) {
      const e = ordered[i];
      if (!e || !e.data) continue;
      if (e.type === 2) { tags.clear(); sized.clear(); const root = node(e.data.node); if (root !== e.data.node) out[i] = { ...e, data: { ...e.data, node: root } }; continue; }
      if (picks(e)) { // the candidate the browser chose for an <img> (srcset, <picture>): shown from then on
        const attributes = [];
        for (const pick of e.data.payload.picks) {
          const d = Array.isArray(pick) && Number.isInteger(pick[0]) ? get(pick[1]) : null;
          if (!d) continue;
          const size = !sized.has(pick[0]) && pick[3] > 0 && pick[4] > 0 && pick[3] <= 65535 && pick[4] <= 65535 ? { width: String(pick[3]), height: String(pick[4]) } : null;
          attributes.push({ id: pick[0], attributes: { src: d, srcset: null, sizes: null, ...size } });
          for (const s of Array.isArray(pick[2]) ? pick[2] : []) if (Number.isInteger(s)) attributes.push({ id: s, attributes: { srcset: null } });
        }
        out[i] = attributes.length ? { type: 3, timestamp: e.timestamp, data: { source: 0, texts: [], attributes, removes: [], adds: [] } } : null;
        continue;
      }
      if (e.type !== 3) continue;
      const d = e.data;
      if (d.source === 0) {
        let changed = false;
        const adds = Array.isArray(d.adds) ? d.adds.map((a) => { const x = a && node(a.node, tags.get(a.parentId)); if (!a || x === a.node) return a; changed = true; return { ...a, node: x }; }) : d.adds;
        const attributes = Array.isArray(d.attributes) ? d.attributes.map((a) => {
          if (!a || !a.attributes) return a;
          const x = assetAttributes(tags.get(a.id), a.attributes, get, false);
          if (x === a.attributes) return a;
          changed = true; return { ...a, attributes: x };
        }) : d.attributes;
        const texts = Array.isArray(d.texts) ? d.texts.map((t) => {
          if (!t || tags.get(t.id) !== '#style') return t;
          const v = assetCss(t.value, get);
          if (v === t.value) return t;
          changed = true; return { ...t, value: v };
        }) : d.texts;
        if (changed) out[i] = { ...e, data: { ...d, adds, attributes, texts } };
      } else if (d.source === 8 && Array.isArray(d.adds)) {
        let changed = false;
        const adds = d.adds.map((a) => { const r = a && typeof a.rule === 'string' ? assetCss(a.rule, get) : null; if (r == null || r === a.rule) return a; changed = true; return { ...a, rule: r }; });
        if (changed) out[i] = { ...e, data: { ...d, adds } };
      } else if (d.source === 13 && d.set && typeof d.set.value === 'string') {
        const v = assetCss(d.set.value, get);
        if (v !== d.set.value) out[i] = { ...e, data: { ...d, set: { ...d.set, value: v } } };
      }
    }
    return out.filter(Boolean);
  }

  // One page's events (any order) with the stored style text put where the address was, and without the events
  // that carried it (a reader needs the text once). Events are not changed in place; an event that needs no change
  // is returned as it is. Stored pictures and fonts (applyPageAssets) are then put where their addresses are.
  function applyPageStyles(events) { return applyPageAssets(applySheetText(events)); }
  function applySheetText(events) {
    let styles = null, links = null;
    for (const e of events || []) {
      if (!e || e.type !== 5 || !e.data || e.data.tag !== STYLE_TAG) continue;
      const p = e.data.payload;
      if (!p || typeof p._cssText !== 'string') continue;
      if (Number.isInteger(p.id)) (links || (links = new Map())).set(p.id, p._cssText);
      else if (typeof p.href === 'string') (styles || (styles = new Map())).set(p.href, p._cssText);
    }
    if (!styles && !links) return events;
    styles = styles || new Map(); links = links || new Map();
    const get = (url) => (styles.has(url) ? styles.get(url) : null);
    const node = (n) => {
      if (!n) return n;
      let attributes = n.attributes;
      if (attributes) {
        if (isSheetLink(n) && typeof attributes._cssText !== 'string' && links.has(n.id)) {
          const { rel, href, ...rest } = attributes;
          attributes = { ...rest, _cssText: inlineImports(links.get(n.id), get) };
        } else if (typeof attributes._cssText === 'string' && attributes._cssText.includes('@import')) {
          const text = inlineImports(attributes._cssText, get);
          if (text !== attributes._cssText) attributes = { ...attributes, _cssText: text };
        }
      }
      if (n.isStyle === true && typeof n.textContent === 'string' && n.textContent.includes('@import')) {
        const text = inlineImports(n.textContent, get);
        return text === n.textContent ? n : { ...n, textContent: text };
      }
      const childNodes = n.childNodes && n.childNodes.map(node);
      if (attributes === n.attributes && (!childNodes || childNodes.every((c, i) => c === n.childNodes[i]))) return n;
      return { ...n, ...(attributes ? { attributes } : {}), ...(childNodes ? { childNodes } : {}) };
    };
    const carried = (e) => !!e && e.type === 5 && !!e.data && e.data.tag === STYLE_TAG;
    return events.filter((e) => !carried(e)).map((e) => {
      if (!e || !e.data) return e;
      if (e.type === 2) { const root = node(e.data.node); return root === e.data.node ? e : { ...e, data: { ...e.data, node: root } }; }
      if (e.type !== 3 || e.data.source !== 0 || !Array.isArray(e.data.adds) || !e.data.adds.length) return e;
      let changed = false;
      const adds = e.data.adds.map((a) => { const x = node(a.node); if (x === a.node) return a; changed = true; return { ...a, node: x }; });
      return changed ? { ...e, data: { ...e.data, adds } } : e;
    });
  }

  // Fetched text the worker remembers, newest kept, bounded by total length. take(url) -> text or undefined.
  function createTextCache(maxBytes) {
    const max = maxBytes > 0 ? maxBytes : RECORDING_MAX;
    const map = new Map();
    let bytes = 0;
    return {
      get size() { return map.size; },
      get bytes() { return bytes; },
      take(url) {
        if (!map.has(url)) return undefined;
        const text = map.get(url);
        map.delete(url); map.set(url, text); // newest
        return text;
      },
      put(url, text) {
        if (map.has(url)) { bytes -= map.get(url).length; map.delete(url); }
        if (text.length > max) return [];
        map.set(url, text);
        bytes += text.length;
        const dropped = [];
        for (const [k, v] of map) {
          if (bytes <= max) break;
          map.delete(k); bytes -= v.length; dropped.push(k);
        }
        return dropped;
      },
    };
  }

  const api = { ASSET_TAG, ASSET_MAX, DOCUMENT_ASSETS_MAX, ASSETS_RECORDING_MAX, ASSET_CACHE_MAX, TEXT_CACHE_MAX, assetKey, assetType, dataUrl, readAsset, assetBytes, admitAsset, applyPageAssets, assetCss,
    STYLE_TAG, SHEET_MAX, DOCUMENT_SHEETS_MAX, RECORDING_MAX, IMPORT_DEPTH, isHttp, importAddress, absolutize, imports, inlineImports, looksLikeCss, isSheetLink, wrap, pending, applyPageStyles, createTextCache };
  root.ABX = root.ABX || {};
  root.ABX.styles = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
