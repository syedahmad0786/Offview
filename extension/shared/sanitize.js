// One place where captured events are made safe before they are queued, compressed or stored (REVIEW 8.12).
// Classic script: exposes globalThis.ABX.sanitize. Loaded into recorded pages (core/inject.js) and by tests.
// The capture library masks most typed text itself; this pass removes what it leaves behind in the stored stream:
// - the value attribute of every input that is not a button (snapshots, added nodes and attribute mutations;
//   a page that syncs a field's value to its attribute emits the typed text as an attribute mutation);
// - the text of a textarea's children (a textarea's initial or synced text is a child text node);
// - the text inside editable regions (contenteditable), masked to the same length;
// - the text of input events (only a select's chosen option and a checkbox's state are kept);
// - in Strict, accessibility and tooltip attributes (aria-label, title, alt, placeholder, data-*) pass through
//   the same text detectors as visible text.
// The node map holds tag names and ids only, never text.
(function (root) {
  'use strict';
  const KEEP_VALUE_TYPES = /^(?:button|submit|reset)$/;
  const KEEP_VALUE_TAGS = /^(?:option|button|li|meter|progress|param|data|select)$/;
  const TEXT_ATTRS = /^(?:aria-label|aria-description|aria-valuetext|aria-placeholder|aria-roledescription|title|alt|placeholder|label|summary)$|^data-/;
  const EL = 2, TEXT = 3, DOC = 0;
  const FULL = 2, INC = 3;
  const MUTATION = 0, INPUT = 5;

  // Text a page shows while the person types (a live preview, a counter, suggestions), given the current values of
  // the fields being typed into (lower case, whole values, no length cap):
  // - every word-start run that is a prefix of a value (at least `min` characters, or the whole value) and ends at a
  //   word end is replaced;
  // - every run of 3+ consecutive words that also occur consecutively in a value is replaced (a long note shown in
  //   part, from its middle, or cut short).
  // Matching happens here, in memory; no fingerprint is made of a value or its prefixes.
  const WORDCH = /[\p{L}\p{N}]/u;
  const WORD_RE = /[\p{L}\p{N}]+/gu;
  const RUN = 3;
  const gramCache = new WeakMap();
  function gramsOf(values) {
    let sets = gramCache.get(values);
    if (sets) return sets;
    sets = values.map((v) => {
      const g = new Set();
      const w = v.match(WORD_RE) || [];
      for (let i = 0; i + RUN <= w.length; i++) g.add(w.slice(i, i + RUN).join(' '));
      return g;
    }).filter((g) => g.size);
    gramCache.set(values, sets);
    return sets;
  }
  function scrubPrefixes(text, values, min = 4) {
    if (typeof text !== 'string' || !text || !values || !values.length) return text;
    const low = text.toLowerCase();
    const spans = [];
    for (let i = 0; i < text.length; i++) {
      if (i > 0 && WORDCH.test(text[i - 1])) continue;
      if (!WORDCH.test(text[i])) continue;
      let best = 0;
      for (const v of values) {
        let k = 0;
        while (k < v.length && i + k < low.length && low[i + k] === v[k]) k++;
        if (k < Math.min(min, v.length)) continue;
        if (i + k < text.length && WORDCH.test(text[i + k]) && WORDCH.test(text[i + k - 1])) continue; // ends inside a word
        if (k > best) best = k;
      }
      if (best) { spans.push([i, i + best]); i += best - 1; }
    }
    // runs of the value's words
    const toks = [];
    for (const m of low.matchAll(WORD_RE)) toks.push([m.index, m.index + m[0].length, m[0]]);
    if (toks.length >= RUN) {
      const sets = gramsOf(values);
      if (sets.length) {
        const hit = (i) => { const k = toks[i][2] + ' ' + toks[i + 1][2] + ' ' + toks[i + 2][2]; return sets.some((g) => g.has(k)); };
        for (let i = 0; i + RUN <= toks.length; i++) {
          if (!hit(i)) continue;
          let j = i;
          while (j + 1 + RUN <= toks.length && hit(j + 1)) j++;
          spans.push([toks[i][0], toks[j + RUN - 1][1]]);
          i = j + RUN - 1;
        }
      }
    }
    if (!spans.length) return text;
    spans.sort((a, b) => a[0] - b[0]);
    let out = '', last = 0;
    for (const [s0, e0] of spans) {
      const s1 = Math.max(s0, last);
      if (e0 <= s1) continue;
      out += text.slice(last, s1) + '•'.repeat(e0 - s1);
      last = e0;
    }
    return out + text.slice(last);
  }

  // Typed text hidden by an encoding (REVIEW 8.12, Aside round 3: a search suggestion's href held the query as
  // "Zebulon+Quarterfield+zq.offview.test%40example.net"). `fn` scrubs plain text; it is also applied to decoded
  // copies (percent-encoding, '+' for space, HTML entities). A URL is rebuilt part by part (path segments, query
  // values, fragment) so only what matched changes; other strings that matched only once decoded are stored decoded
  // and scrubbed.
  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  function decodeEntities(t) {
    return t.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
      const v = ENTITIES[e.toLowerCase()]; return v === undefined ? m : v;
    });
  }
  function pct(t, plus) {
    const x = plus ? t.replace(/\+/g, ' ') : t;
    try { return decodeURIComponent(x); } catch (e) { return x.replace(/%([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))); }
  }
  const ENCODED = /%[0-9a-f]{2}|\+|&(?:#x?[0-9a-f]+|[a-z]{2,6});/i;
  const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
  const BASE = 'abx-base://relative/';
  function scrubUrl(u, fn) {
    let url;
    try { url = new URL(u, BASE); } catch (e) { return null; }
    let changed = false;
    const part = (raw, plus, under) => {
      let d = pct(raw, plus);
      if (under) d = d.replace(/_/g, ' '); // wiki-style paths: underscores for spaces
      const t = fn(d);
      if (t !== d) { changed = true; return { t, hit: true }; }
      return { t: raw, hit: false };
    };
    const enc = (t) => encodeURIComponent(t).replace(/(?:%E2%80%A2)+/g, '%E2%80%A2');
    const segs = url.pathname.split('/').map((seg) => { const r = part(seg, false, true); return r.hit ? enc(r.t) : seg; });
    const q = url.search ? url.search.slice(1).split('&').map((kv) => {
      const i = kv.indexOf('='); const k = i < 0 ? kv : kv.slice(0, i); const v = i < 0 ? '' : kv.slice(i + 1);
      const rk = part(k, true), rv = part(v, true);
      return (rk.hit ? enc(rk.t) : k) + (i < 0 ? '' : '=' + (rv.hit ? enc(rv.t) : v));
    }).join('&') : '';
    const h = url.hash ? part(url.hash.slice(1), true) : null;
    if (!changed) return u;
    const tail = segs.join('/') + (q ? '?' + q : '') + (h ? '#' + (h.hit ? enc(h.t) : url.hash.slice(1)) : '');
    if (!SCHEME.test(u) && !u.startsWith('//')) return tail;
    if (/^(?:mailto|tel|sms):/i.test(u)) return url.protocol + tail;
    return url.origin + tail;
  }
  function scrubEncoded(v, fn) {
    if (typeof v !== 'string' || !v || typeof fn !== 'function') return v;
    const plain = fn(v);
    if (!ENCODED.test(v)) return plain;
    const ent = decodeEntities(v);
    const dec = [pct(ent, true), pct(ent, false), ent].filter((d) => d !== v);
    let matched;
    for (const d of dec) {
      const cleaned = fn(d);
      if (cleaned !== d) { matched = cleaned; break; }
    }
    if (matched === undefined) return plain;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|\?|#|\.)/i.test(ent) || /[?&][^=&]+=/.test(ent)) {
      const r = scrubUrl(ent, fn);
      if (r !== null) {
        const r2 = fn(r);
        if (![pct(r2, true), pct(r2, false)].some((d) => fn(d) !== d)) return r2;
      }
    }
    return matched;
  }
  const URL_ATTRS = /^(?:href|src|action|formaction|poster|cite|background|ping|xlink:href|data|srcset)$|^data-/;
  const LINK_DEST_ATTRS = /^(?:[^:]+:)?href$|^(?:ping|attributionsrc|download)$/i;

  function editableAttr(v) { return v !== undefined && v !== null && String(v).toLowerCase() !== 'false'; }
  function mask(s) { return String(s).replace(/\S/g, '*'); }
  function isLink(tag) { return tag === 'a' || tag === 'area'; }

  // opts: { strict, redactText(text) -> text } (redactText is used in Strict on accessibility attributes)
  function createSanitizer(opts) {
    const o = opts || {};
    const strict = !!o.strict;
    const redact = typeof o.redactText === 'function' ? o.redactText : null;
    const live = typeof o.scrubText === 'function' ? o.scrubText : null; // typed text the page shows back live
    const urlFn = typeof o.scrubUrl === 'function' ? o.scrubUrl : null; // the same, for URL-bearing attributes
    const linkText = typeof o.scrubLinkText === 'function' ? o.scrubLinkText : null;
    let nodes = new Map(); // id -> { tag, type, parent, editable }

    function scrubber(info, omitLinkDestinations) {
      return omitLinkDestinations && linkText && (!info || info.inLink) ? linkText : live;
    }

    function cleanAttrs(info, attrs, omitLinkDestinations, incremental) {
      if (!attrs || typeof attrs !== 'object') return;
      if (omitLinkDestinations && (!info || isLink(info.tag))) {
        for (const k of Object.keys(attrs)) {
          if (!LINK_DEST_ATTRS.test(k)) continue;
          if (incremental) attrs[k] = null;
          else delete attrs[k];
        }
      }
      if ('value' in attrs) {
        const keep = info && ((info.tag === 'input' && KEEP_VALUE_TYPES.test(info.type)) || (info.tag !== 'input' && info.tag !== 'textarea' && KEEP_VALUE_TAGS.test(info.tag)));
        if (!keep) delete attrs.value;
      }
      if (urlFn) {
        for (const k of Object.keys(attrs)) {
          const v = attrs[k];
          if (typeof v !== 'string' || !v || !URL_ATTRS.test(k)) continue;
          attrs[k] = k === 'srcset' ? v.split(',').map((c) => { const m = c.match(/^(\s*)(\S+)(.*)$/); return m ? m[1] + urlFn(m[2]) + m[3] : c; }).join(',') : urlFn(v);
        }
      }
      const scrub = scrubber(info, omitLinkDestinations);
      if ((strict && redact) || scrub) {
        for (const k of Object.keys(attrs)) {
          const v = attrs[k];
          if (typeof v !== 'string' || !v || !TEXT_ATTRS.test(k) || (urlFn && URL_ATTRS.test(k))) continue;
          let t = scrub ? scrub(v) : v;
          if (strict && redact) t = redact(t);
          attrs[k] = t;
        }
      }
    }

    function textInfo(parentInfo) {
      return { tag: '#text', type: '', parent: parentInfo, editable: !!parentInfo?.editable, blocked: !!parentInfo?.blocked, inLink: !!parentInfo?.inLink };
    }
    function cleanText(text, info, omitLinkDestinations) {
      if (typeof text !== 'string' || !text) return text;
      if (info?.parent?.tag === 'textarea' || info?.blocked || info?.parent?.blocked) return '';
      if (info?.editable || info?.parent?.editable) return mask(text);
      const scrub = scrubber(info, omitLinkDestinations);
      return scrub ? scrub(text) : text;
    }

    function walk(n, parentInfo, omitLinkDestinations) {
      if (!n || typeof n !== 'object') return;
      if (n.type === EL) {
        const tag = String(n.tagName || '').toLowerCase();
        const attrs = n.attributes || {};
        const info = {
          tag, type: tag === 'input' ? String(attrs.type || '').toLowerCase() : '', parent: parentInfo,
          inLink: isLink(tag) || !!parentInfo?.inLink,
          editable: !!(parentInfo && parentInfo.editable) || editableAttr(attrs.contenteditable),
          // a blocked element (Strict blocks editors) is stored as an empty box; the capture library still emits
          // text added inside it later
          blocked: !!(parentInfo && parentInfo.blocked) || attrs.rr_width !== undefined || attrs.rr_height !== undefined,
        };
        if (typeof n.id === 'number') nodes.set(n.id, info);
        cleanAttrs(info, n.attributes, omitLinkDestinations, false);
        if (Array.isArray(n.childNodes)) for (const c of n.childNodes) walk(c, info, omitLinkDestinations);
        return;
      }
      if (n.type === TEXT) {
        const info = textInfo(parentInfo);
        if (typeof n.id === 'number') nodes.set(n.id, info);
        if (!n.isStyle) n.textContent = cleanText(n.textContent, info, omitLinkDestinations);
        return;
      }
      if (n.type === DOC && typeof n.id === 'number') nodes.set(n.id, { tag: '#document', type: '', parent: null, editable: false });
      const docInfo = n.type === DOC ? null : parentInfo;
      if (Array.isArray(n.childNodes)) for (const c of n.childNodes) walk(c, docInfo, omitLinkDestinations);
    }

    function mutation(d, omitLinkDestinations) {
      if (Array.isArray(d.removes)) for (const r of d.removes) if (r && typeof r.id === 'number') nodes.delete(r.id);
      if (Array.isArray(d.adds)) for (const a of d.adds) if (a && a.node) walk(a.node, nodes.get(a.parentId) || null, omitLinkDestinations);
      if (Array.isArray(d.texts)) {
        for (const t of d.texts) {
          if (!t || typeof t.value !== 'string' || !t.value) continue;
          t.value = cleanText(t.value, nodes.get(t.id), omitLinkDestinations);
        }
      }
      if (Array.isArray(d.attributes)) {
        for (const a of d.attributes) {
          if (!a || !a.attributes) continue;
          const info = nodes.get(a.id) || null;
          if (info && a.attributes.type !== undefined && info.tag === 'input') info.type = String(a.attributes.type || '').toLowerCase();
          if (info && a.attributes.contenteditable !== undefined) info.editable = !!(info.parent && info.parent.editable) || editableAttr(a.attributes.contenteditable);
          cleanAttrs(info, a.attributes, omitLinkDestinations, true);
        }
      }
    }

    function event(ev, omitLinkDestinations = false) {
      if (!ev || typeof ev !== 'object' || !ev.data) return ev;
      if (ev.type === FULL) {
        nodes = new Map();
        walk(ev.data.node, null, omitLinkDestinations);
      } else if (ev.type === INC) {
        const d = ev.data;
        if (d.source === MUTATION) mutation(d, omitLinkDestinations);
        else if (d.source === INPUT && typeof d.text === 'string') {
          const info = nodes.get(d.id);
          if (!(info && info.tag === 'select')) d.text = '';
        }
      }
      return ev;
    }

    return { event, get size() { return nodes.size; } };
  }

  root.ABX = root.ABX || {};
  root.ABX.sanitize = { createSanitizer, scrubPrefixes, scrubEncoded, scrubUrl, decodeEntities, TEXT_ATTRS, URL_ATTRS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
