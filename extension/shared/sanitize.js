// One place where captured events are made safe before they are queued, compressed or stored.
// Classic script: exposes globalThis.ABX.sanitize. Loaded into recorded pages (core/inject.js) and by tests.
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
  const LETTER = /[\p{L}\p{N}]/u;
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
      if (i > 0 && LETTER.test(text[i - 1])) continue;
      if (!LETTER.test(text[i])) continue;
      let best = 0;
      for (const v of values) {
        let k = 0;
        while (k < v.length && i + k < low.length && low[i + k] === v[k]) k++;
        if (k < Math.min(min, v.length)) continue;
        if (i + k < text.length && LETTER.test(text[i + k]) && LETTER.test(text[i + k - 1])) continue; // ends inside a word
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

  // Typed text hidden by an encoding (a search suggestion's href held the query as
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
  // ---------- passwords shown again ----------
  // A page can repeat a password it was given: in its text, an attribute, an address, its title. What password fields
  // held is remembered here, in memory only, and taken out of whatever is about to be stored. Other pages and the
  // worker get marks instead of the password: its length and two keyed hashes, with a key that is never stored.
  // A password that is an ordinary word, a short number or under four characters is hidden only where the words before
  // it name a password ("Your password is summer") or where the page mirrors the field: it would blank out ordinary
  // text elsewhere. Letters count as they were typed, so "michael" leaves the name Michael alone.
  const HIDDEN = '••••••••';
  const CUE = '(?:pass(?:word|code|phrase|wort)?|pwd?|kennwort|pin|contrase[nñ]a|clave|mot de passe|senha|wachtwoord|has[lł]o|parola|[sş]ifre|парол[ья]|密码|密碼|パスワード|비밀번호|암호|كلمة (?:المرور|السر))';
  const CUE_WORD = new RegExp('^' + CUE + 's?$', 'iu');
  const NOT_IN_WORD = '(?<![\\p{L}\\p{N}])';
  const SAYS = '(?:\\b(?:is|was|as|ist|lautet|est|(?:set|changed|reset) to)\\b|(?<!\\p{L})(?:es|é|è)(?!\\p{L})|[:=]|→|->)';
  const NAMED = new RegExp(CUE + '(?!\\p{L})[^.!?\\n]{0,30}' + SAYS + '[\\s"\'“”„«»‘’`([]*$', 'iu');
  const NEXT_TO = new RegExp(NOT_IN_WORD + CUE + '[\\s"\'“”„«»‘’`:=,([]*$', 'iu');
  const SAID = /[:="'“”„«‘`]\s*$/;
  const BEFORE = 60;
  const MARKS_MAX = 60;
  const SHORTEST = 4, INSIDE = 8; // from eight characters on a password is found inside other words too
  // 2: a word that names passwords itself, 1: ordinary text, 0: neither
  function ordinaryText(v, site, common = root.ABX.commonWords) {
    if (CUE_WORD.test(v)) return 2;
    if (v.length < SHORTEST || /^\d{1,7}$/.test(v)) return 1;
    const words = v.toLowerCase().split(/[\s_-]+/).filter(Boolean);
    return words.length < 3 && words.every((w) => common?.has(w) || site?.has(w)) ? 1 : 0;
  }
  function hideable(text, s, e, weak, before) {
    const joined = (LETTER.test(text[s]) && LETTER.test(text[s - 1] || ' ')) || (LETTER.test(text[e - 1]) && LETTER.test(text[e] || ' '));
    if (joined && (weak || e - s < INSIDE)) return false;
    if (!weak) return true;
    const pre = ((s < BEFORE ? before || '' : '') + text.slice(Math.max(0, s - BEFORE), s)).slice(-BEFORE);
    return NAMED.test(pre) || (weak !== 2 && NEXT_TO.test(pre));
  }
  function cutOut(text, spans) {
    if (!spans.length) return text;
    spans.sort((a, b) => a[0] - b[0]);
    let out = '', at = 0;
    for (const [s, e] of spans) { if (s >= at) out += text.slice(at, s) + HIDDEN; at = Math.max(at, e); }
    return out + text.slice(at);
  }
  // The keyed side: { base, tag } for one key.
  const keyed = new Map();
  function marker(key) {
    let k = keyed.get(key);
    if (!k) {
      const mac = root.ABX.detect.hmacFor(key), b = mac('base');
      k = { base: (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) | 1, tag: (s) => String.fromCharCode(...mac('p:' + s).subarray(0, 12)) };
      if (keyed.size > 4) keyed.clear();
      keyed.set(key, k);
    }
    return k;
  }
  const rollOf = (k, s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (Math.imul(h, k.base) + s.charCodeAt(i)) | 0; return h; };
  function findMarks(text, marks, key, before, spans) {
    if (!marks.length || !root.ABX.detect?.hmacFor) return;
    const k = marker(key), lengths = new Map();
    for (const m of marks) if (m.n <= text.length) { if (!lengths.has(m.n)) lengths.set(m.n, []); lengths.get(m.n).push(m); }
    for (const [n, list] of lengths) {
      const rolls = new Map(list.map((m) => [m.r, m]));
      let out = 1;
      for (let i = 0; i < n; i++) out = Math.imul(out, k.base);
      let h = 0;
      for (let i = 0; i < text.length; i++) {
        h = (Math.imul(h, k.base) + text.charCodeAt(i)) | 0;
        if (i >= n) h = (h - Math.imul(text.charCodeAt(i - n), out)) | 0;
        if (i < n - 1 || !rolls.has(h)) continue;
        const s = i - n + 1, tag = k.tag(text.slice(s, i + 1)), m = list.find((x) => x.r === h && x.h === tag);
        if (m && hideable(text, s, i + 1, m.w, before)) spans.push([s, i + 1]);
      }
    }
  }
  function hideMarks(text, marks, key, before = '') {
    if (typeof text !== 'string' || !text || !marks?.length) return text;
    return scrubEncoded(text, (t) => { const spans = []; findMarks(t, marks, key, before, spans); return cutOut(t, spans); });
  }
  // Where they stand, in order and without overlap, for a text that is stored in pieces.
  function markSpans(text, marks, key) {
    const spans = [], out = [];
    findMarks(text, marks, key, '', spans);
    for (const [s, e] of spans.sort((a, b) => a[0] - b[0])) { const last = out.at(-1); if (last && s < last[1]) last[1] = Math.max(last[1], e); else out.push([s, e]); }
    return out;
  }
  const validMark = (m) => !!m && Number.isSafeInteger(m.n) && m.n > 0 && m.n <= 1000 && Number.isSafeInteger(m.r) && typeof m.h === 'string' && m.h.length === 12 && [0, 1, 2].includes(m.w);

  const PICTURE = /^data:(?:image|font|audio|video)\//i;
  // The text just before this node, a few steps back through the page: a label in the cell beside it counts. glue is
  // what stands between two pieces of it.
  function textBefore(node, max = BEFORE, glue = ' ') {
    let out = '', n = node, up = 0;
    for (let i = 0; n && i < 40 && out.length < max; i++) {
      if (!n.previousSibling) {
        n = n.parentNode;
        if (!n || ++up > 4 || n.nodeType !== 1 || /^(?:body|html|main|form)$/.test(n.localName)) break;
        continue;
      }
      n = n.previousSibling;
      while (n.nodeType === 1 && n.lastChild && !/^(?:script|style|template|noscript)$/.test(n.localName)) n = n.lastChild;
      if (n.nodeType === 3) out = n.data.slice(-max).trimEnd() + glue + out;
    }
    return out.slice(-max);
  }

  // ---------- what gives control of a browser or a task ----------
  // A handoff code, the private browser address and the task token never enter a recording, whoever writes them: a
  // message, or a page that shows the answer of a start. They are known by their form. Page text that is still
  // being written may hold the first part of one, and a page may split one over elements: before is the text in front.
  const HEX = '[a-f0-9]';
  const ACCESS = [
    ['[private handoff]', new RegExp('ovj-' + HEX + '{32}', 'gi')],
    ['[private address]', new RegExp('(?:\\b(?:wss?|https?):\\/\\/)?(?:127\\.0\\.0\\.1|localhost):\\d{2,5}\\/(?:' + HEX + '{64}[^\\s"\'`<>\\\\]*|' + HEX + '{16,63}$)', 'gi')],
    ['[private token]', new RegExp('(?<=OFFVIEW_TASK_TOKEN[^a-f0-9\\r\\n]{1,8})(?:' + HEX + '{64}\\b|' + HEX + '{16,63}$)', 'gi')],
    ['[private token]', new RegExp('(?<=\\btoken["\'\\\\]{0,4}\\s{0,4}[:=]\\s{0,4}["\'\\\\]{0,4})' + HEX + '{64}\\b|(?<="token\\\\?"\\s{0,4}:\\s{0,4}\\\\?")' + HEX + '{16,63}$', 'gi')],
  ];
  const MAY_CONTROL = /[a-f0-9]{16}|ovj-/i;
  function hideControl(text, before) {
    for (const [name, re] of ACCESS) {
      const full = before + text, from = before.length;
      let out = '', at = 0;
      for (const m of full.matchAll(re)) {
        const s = m.index - from, e = s + m[0].length;
        if (e <= 0) continue;
        out += text.slice(at, Math.max(0, s)) + (s >= 0 ? name : '…');
        at = e;
      }
      if (at) text = out + text.slice(at);
    }
    return text;
  }
  const hideAccess = (text) => (typeof text === 'string' && MAY_CONTROL.test(text) ? scrubEncoded(text, (t) => hideControl(t, '')) : text);
  function hideAccessAfter(text, textBefore) {
    if (typeof text !== 'string' || (!MAY_CONTROL.test(text) && !/^\s*[a-f0-9]+(?![\p{L}\p{N}])/iu.test(text))) return text;
    const before = textBefore();
    return MAY_CONTROL.test(text) || /[a-f0-9]{8}$/i.test(before) ? scrubEncoded(text, (t) => hideControl(t, before)) : text;
  }

  // Whether a text node of the page, with the text in front of it, shows any of these.
  const showsAccess = (node) => hideAccessAfter(node.data, () => textBefore(node, 200, '')) !== node.data;

  // Every text of a stored row or event, in place. near(id, text): the text of a page's node.
  function eachText(o, hide, near) {
    if (Array.isArray(o)) { o.forEach((v, i) => { if (typeof v === 'string') o[i] = hide(v); else if (v && typeof v === 'object') eachText(v, hide, near); }); return; }
    if (ArrayBuffer.isView(o)) return;
    if (o.type === 3 && typeof o.textContent === 'string') { o.textContent = near(o.id, o.textContent); return; }
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (typeof v === 'string') { if (!NAMES.has(k)) o[k] = hide(v, k + '='); }
      else if (k === 'texts' && Array.isArray(v)) { for (const t of v) if (typeof t?.value === 'string') t.value = near(t.id, t.value); }
      else if (v && typeof v === 'object') eachText(v, hide, near);
    }
  }
  const NAMES = new Set(['tagName', 'tag', 'kind', 'src', 'role', 'mid', 'pw', 'pageId', 'sessionId', 'id', 'hash', 'run', 'call', 'z', 'cleaning']);
  // For what an older version stored: the same in a row or a page's events, in place. Says whether anything was found.
  function hideAccessIn(value) {
    let found = false, last = '';
    const hide = (t) => { if (PICTURE.test(t)) return t; const x = hideAccess(t); found ||= x !== t; return x; };
    eachText(value, hide, (id, t) => { const x = hideAccessAfter(t, () => last); found ||= x !== t; last = (last + t.trimEnd()).slice(-200); return x; });
    return found;
  }
  // For what was stored before the password was typed (a one-time code the page showed first, a message that names it):
  // changes the row or events in place and says whether anything was found.
  function hideMarksIn(value, marks, key) {
    let found = false, last = '';
    const hide = (t, before) => { if (PICTURE.test(t)) return t; const x = hideMarks(t, marks, key, before); found ||= x !== t; return x; };
    eachText(value, hide, (id, t) => { const x = hide(t, last); last = (last + ' ' + t).slice(-BEFORE); return x; });
    return found;
  }
  // Whether this text may hold one at all, whatever the words around it.
  const mayHoldMarks = (text, marks, key) => hideMarks(text, marks.map((m) => ({ ...m, w: 0 })), key) !== text;

  // version changes with what marksFor() gives. watch(field) keeps what it holds from now on; read() looks at them all.
  function createPasswords({ now = Date.now } = {}) {
    const fields = new Map(); // field -> { cur, peak, at } of what is being typed into it
    const values = new Map(); // password -> 0 | 1 | 2 (ordinaryText)
    const LIVE_MS = 5000;
    let foreign = [], foreignKey = '', version = 0, site = null, common;
    const add = (v) => {
      if (!v || values.has(v)) return;
      values.set(v, ordinaryText(v, site, common));
      if (values.size > MARKS_MAX) values.delete(values.keys().next().value);
    };
    function read(el) {
      const f = fields.get(el), v = el.value;
      if (!f || v === f.cur) return;
      version++;
      // typing goes on where one value begins with the other; anything else is a new password, and the old one stays known
      if (!v || !(v.startsWith(f.cur) || f.cur.startsWith(v))) { add(f.cur); add(f.peak); f.peak = ''; }
      f.cur = v; f.at = now();
      if (v.length > f.peak.length) f.peak = v;
    }
    const known = () => { const all = new Map(values); for (const f of fields.values()) for (const v of [f.cur, f.peak]) if (v && !all.has(v)) all.set(v, ordinaryText(v, site, common)); return all; };
    let cache = null, cachedAt = -1;
    const list = () => {
      if (cachedAt === version) return cache;
      cache = [];
      for (const [v, w] of known()) { cache.push([v, w]); const j = JSON.stringify(v).slice(1, -1); if (j !== v) cache.push([j, w]); }
      cachedAt = version;
      return cache;
    };
    function plain(text, before) {
      const spans = [];
      for (const f of fields.values()) {
        // what the page mirrors while the field is typed into, from the first character on
        if (!f.cur || now() - f.at > LIVE_MS) continue;
        if (text.trim() === f.cur) return text.replace(f.cur, () => HIDDEN);
        for (let i = text.indexOf(f.cur); i >= 0; i = text.indexOf(f.cur, i + 1)) {
          const e = i + f.cur.length;
          if (!LETTER.test(text[e] || ' ') && SAID.test((i ? '' : before) + text.slice(0, i))) spans.push([i, e]);
        }
      }
      for (const [v, w] of list()) for (let i = text.indexOf(v); i >= 0; i = text.indexOf(v, i + 1)) if (hideable(text, i, i + v.length, w, before)) spans.push([i, i + v.length]);
      findMarks(text, foreign, foreignKey, before, spans);
      return cutOut(text, spans);
    }
    const again = () => { for (const v of values.keys()) values.set(v, ordinaryText(v, site, common)); version++; };
    const any = () => values.size > 0 || foreign.length > 0 || [...fields.values()].some((f) => f.cur || f.peak);
    function hide(text, before = '') {
      return shown(PICTURE.test(text) ? text : hideAccess(text), before);
    }
    function shown(text, before) {
      if (typeof text !== 'string' || !text || !any() || PICTURE.test(text)) return text;
      return scrubEncoded(text, (t) => plain(t, before));
    }
    // One event of the page's stream, in place. nodeOf(id): the page's node.
    function event(ev, nodeOf) {
      if (ev.data && typeof ev.data === 'object') eachText(ev.data, hide, (id, text) => { const node = nodeOf(id), t = hideAccessAfter(text, () => textBefore(node, 200, '')); return any() ? shown(t, textBefore(node)) : t; });
      return ev;
    }
    return {
      hide, event,
      watch(el) { if (!fields.has(el)) fields.set(el, { cur: '', peak: '', at: 0 }); read(el); },
      read() { for (const el of fields.keys()) { read(el); if (!el.isConnected && !el.value) fields.delete(el); } },
      get watching() { return fields.size > 0; },
      // the words of the page's own address, and the common words, which the page has no list of until it needs one
      site(words) { site = words; again(); },
      words(list) { common = new Set(list); again(); },
      get hasWords() { return !!common; },
      learn(marks, key) { foreign = (marks || []).filter(validMark); foreignKey = key; },
      get version() { return version; },
      marksFor(key) {
        const k = marker(key), out = [];
        for (const [v, w] of list()) if (v.length > 2 && v.length <= 1000) out.push({ n: v.length, r: rollOf(k, v), h: k.tag(v), w });
        return out.slice(-MARKS_MAX);
      },
    };
  }

  const URL_ATTRS = /^(?:href|src|action|formaction|poster|cite|background|ping|xlink:href|data|srcset)$|^data-/;
  const LINK_DEST_ATTRS = /^(?:[^:]+:)?href$|^(?:ping|attributionsrc|download)$/i;

  // ---------- payment card fields ----------
  // A card number, security code or expiry date is never kept. autocomplete names such a field for certain; many forms
  // leave it out, so the field's own name, id and visible label are read too, in several languages, and at last the
  // value: a complete, valid card number in a field nothing else explains. Order numbers, phone numbers, postcodes
  // and gift or membership cards are ordinary text. Names are compared without accents and in lower case.
  const plain = (s) => String(s || '').normalize('NFD').replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1').normalize('NFC').toLowerCase().replace(/ı/g, 'i');
  const wordsOf = (s) => plain(String(s || '').replace(/([a-z\d])([A-Z])/g, '$1 $2')).replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  const AC_CARD = /(?:^|\s)cc-(?:number|csc|cvc|cvv|exp|exp-month|exp-year)(?:\s|$)/i;
  // what a page says the field is instead: then neither its name nor its value makes it a card field
  const AC_OTHER = /(?:^|\s)(?:tel(?:-[a-z-]+)?|postal-code|email|url|username|one-time-code|bday(?:-[a-z]+)?|(?:honorific-|given-|family-|additional-|nick)?name|organization|street-address|address-[a-z\d-]+|country(?:-name)?|cc-(?:name|given-name|family-name|type)|transaction-[a-z]+)(?:\s|$)/i;
  const CARD = '(?:cc|(?:credit|debit|bank|payment|visa|mastercard|amex) ?card|card|(?:kredit|debit|bank|zahlungs)?karten?|carte(?: (?:bancaire|de credit|bleue|de paiement))?|tarjeta(?: de (?:credito|debito))?|carta(?: di credito| di debito)?|cartao(?: de (?:credito|debito))?|(?:credit|betaal|bank)kaart|kart[ayi]?|kredi karti)';
  const NUM = '(?:number|num|no|nr|nummer|numero|n|numer|numarasi)';
  const CARD_NUMBER = new RegExp('(?:^| )(?:' + CARD + ' ?' + NUM + '|' + NUM + ' (?:(?:de|della|da|do|du|van|of|la|votre|your|tu|su|sua) )*' + CARD + '|(?:kredit|bank)?kartennummer|(?:credit|bank)?kaartnummer)(?: |$)|(?:номер|№) (?:банковской )?карты|卡号|卡號|カード番号|카드 ?번호|رقم (?:ال)?بطاقة|رقم البطاقة|कार्ड (?:नंबर|संख्या)|کارڈ نمبر', 'u');
  const NOT_PAYMENT = /(?:^| )(?:gift|loyalty|member(?:ship)?|library|identity|ident|id|student|health|insurance|sim|reward|rewards|bonus|bonuskarten?|store|report|business|travel|green|residence|geschenkkarten?|kundenkarten?|personalausweis|gesundheitskarten?|versicherten?karten?|cadeau|fidelite|identite|vitale|grise|regalo|identidad|fidelidad|sanitaria|identita|fedelta|presente|cadeaukaart|klantenkaart|hediye|kimlik|podarunkowa)(?: |$)|(?:geschenk|kunden|bonus|mitglieds|gesundheits)karte|подарочн|身份证|礼品卡|会员卡/u;
  const otherCard = (t) => NOT_PAYMENT.test(t) && /card|kart|carte|carta|cartao|tarjeta|kaart|карт|卡|证/u.test(t);
  const CARD_CODE = /(?:^| )(?:(?:cc|card)? ?(?:cvv2?|cvc2?|cvn2?|csc)(?: (?:code|number|nr|no))?|(?:cc|card) (?:security |verification |validation )?code|card (?:security|verification|validation) (?:code|number|value)|(?:karten)?prufnummer|kartenprufziffer|cryptogramme(?: visuel)?)(?: |$)|(?:^| )(?:cvv|cvc|csc)\d?(?: |$)/u;
  // a code or a date is a card's only beside a card number (a passport has an expiry date, a sign-in a security code)
  const CODE_NEAR = /(?:^| )(?:security (?:code|number)|sicherheitscode|code de securite|codigo de (?:seguridad|seguranca)|codice di sicurezza|(?:beveiligings|veiligheids)code|guvenlik (?:kodu|numarasi)|kod (?:zabezpieczajacy|bezpieczenstwa))(?: |$)|код безопасности|安全码|安全碼|セキュリティ ?コード|보안 ?코드|رمز (?:الأمان|الامان)|सुरक्षा कोड|سیکیورٹی کوڈ/u;
  // these words are used for a code sent by text message as well: only a field for three or four digits counts
  const CODE_SHORT = /(?:^| )(?:verification (?:code|value|number)|code de verification|codigo de verificac(?:ion|ao)|codice di verifica|prufziffer)(?: |$)|رمز التحقق|验证码|確認コード/u;
  const EXPIRY = /(?:^| )(?:exp|expiry|expire|expires|expiration|exp(?:iry|iration)?(?: ?(?:date|month|year|mm|yy|yyyy|m|y))+|valid (?:thru|through|until|to)|good thru|gultig bis|gultigkeit(?:sdatum)?|ablaufdatum|verfallsdatum|expire (?:le|a fin)|(?:date )?d expiration|date de validite|(?:fecha de )?(?:caducidad|vencimiento|expiracion)|(?:data di )?scadenza|(?:data de )?(?:validade|vencimento|expiracao)|vervaldatum|geldig tot|son kullanma(?: tarihi)?|data waznosci|wazna do)(?: |$)|срок действия|действительна до|有效期|有効期限|유효 ?기간|تاريخ (?:ال)?انتهاء|समाप्ति|میعاد/u;
  const CARD_EXPIRY = new RegExp('(?:^| )' + CARD + ' ?(?:exp|valid)|^exp(?:iry|iration)? (?:date )?mm yy(?:yy)?$', 'u');
  const MMYY = /^\s*(?:mm|m|tt|jj)\s*[/.\-]\s*(?:yy|aa|jj|gg|yyyy|aaaa|jjjj)\s*$/i;
  const OTHER = /(?:^| )(?:order|invoice|tracking|shipment|parcel|booking|reservation|reference|ref|ticket|account|customer|phone|telephone|mobile|cell|fax|tel|whatsapp|zip|zipcode|postcode|postal|imei|serial|isbn|ean|upc|gtin|sku|bestell(?:ung|nummer|nr)?|auftrags(?:nummer|nr)?|rechnungs(?:nummer|nr)?|sendungs(?:nummer|nr)?|kunden(?:nummer|nr)?|telefon(?:nummer|nr)?|plz|postleitzahl|commande|facture|suivi|telephone|pedido|factura|seguimiento|telefono|celular|ordine|fattura|spedizione|encomenda|fatura|rastreio|telefone|bestelnummer|factuur(?:nummer)?|telefoonnummer|siparis|kargo|zamowienia|faktura)(?: |$)|заказ|телефон|订单|電話|电话|注文|주문|전화|طلب|هاتف|ऑर्डर|फ़ोन|آرڈر|فون/u;

  // f: { type, maxlength, autocomplete, name, id, label (the text that names it), placeholder, near (text just before a field with
  // no label: it may be about something else, so it never overrules the field's own words) }.
  // Returns 'number' | 'code' | 'expiry' (a card field), 'code?' | 'expiry?' (one if the form has a card number),
  // 'other' (the page says it is something else) or ''.
  function cardKind(f) {
    const ac = String(f.autocomplete || '');
    const cc = /(?:^|\s)cc-(number|csc|cvc|cvv|exp)/i.exec(ac);
    if (cc && AC_CARD.test(ac)) return { number: 'number', exp: 'expiry' }[cc[1].toLowerCase()] || 'code';
    if (AC_OTHER.test(ac)) return 'other';
    if (/^(?:email|url|search|date|month|week|time|datetime-local|range|color|checkbox|radio|button|submit|reset|image|hidden|file)$/.test(f.type || '')) return f.type === 'month' && EXPIRY.test(wordsOf(f.label)) ? 'expiry?' : 'other';
    let kind = '';
    const texts = [f.name, f.id, f.label, f.placeholder].map(wordsOf).filter(Boolean);
    if (texts.some(otherCard)) return 'other'; // a gift card's field may well be called card_number
    const near = wordsOf(f.near);
    if (near && !(CARD_NUMBER.test(near) && otherCard(near))) texts.push(near);
    else if (near && !texts.some((t) => CARD_NUMBER.test(t))) return 'other';
    for (const t of texts) {
      if (CARD_NUMBER.test(t)) return 'number';
      if (CARD_CODE.test(t)) return 'code';
      if (CARD_EXPIRY.test(t)) return 'expiry';
      if (CODE_NEAR.test(t) || (/^[34]$/.test(f.maxlength || '') && CODE_SHORT.test(t))) kind ||= 'code?';
      else if (EXPIRY.test(t)) kind ||= 'expiry?';
      else if (OTHER.test(t)) kind ||= 'other';
    }
    return kind || (MMYY.test(f.placeholder || '') ? 'expiry?' : '');
  }

  // A value made of one card number and nothing else: the lengths and first digits the card networks use, and a right
  // check digit. partial: it may still become one (more than its first six digits are there).
  const digitsOf = (v) => (/^\s*\d(?:[ -]?\d)*\s*$/.test(v) ? v.replace(/\D/g, '') : '');
  const NETWORKS = [[/^4/, [13, 16, 19]], [/^(?:5[1-5]|2(?:22[1-9]|2[3-9]|[3-6]|7[01]|720))/, [16]], [/^3[47]/, [15]], [/^3(?:0[0-5]|[689])/, [14, 16]],
    [/^6(?:011|4[4-9]|5)/, [16, 19]], [/^35(?:2[89]|[3-8])/, [16, 19]], [/^62/, [16, 17, 18, 19]], [/^(?:50|5[6-9]|6[037])/, [16, 18, 19]], [/^220[0-4]/, [16, 19]], [/^9792/, [16]]];
  function luhn(d) {
    let sum = 0;
    for (let i = 0; i < d.length; i++) { let n = d.charCodeAt(d.length - 1 - i) - 48; if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
    return sum % 10 === 0;
  }
  function cardValue(v) {
    const d = typeof v === 'string' && v.length <= 40 ? digitsOf(v) : '';
    if (d.length < 7) return '';
    const network = NETWORKS.filter(([re]) => re.test(d));
    if (network.some(([, lengths]) => lengths.includes(d.length)) && luhn(d)) return 'card';
    return network.some(([, lengths]) => d.length < Math.max(...lengths)) ? 'partial' : '';
  }

  function editableAttr(v) { return v !== undefined && v !== null && String(v).toLowerCase() !== 'false'; }
  function mask(s) { return String(s).replace(/\S/g, '*'); }
  function isLink(tag) { return tag === 'a' || tag === 'area'; }

  // opts: { strict, redactText(text) -> text } (redactText is used in Strict on accessibility attributes),
  // secrets: the WeakSet of fields seen as a password or card field. Such a field stays one when the page shows it as
  // text, so the caller keeps the set for as long as the document lives.
  // isCard(field): whether the page's form makes this a card field; held(field): its value may be a card number that is
  // still being typed, and is left out for now.
  // strictDocument(id): whether the frame document with this node id is captured as Strict though the page is not. The
  // capture library masks a page as a whole, so everything in such a frame is redacted here. renamed(from, to): an
  // address in such a frame was stored redacted. leftOut(id): whether the capture leaves this element's content out.
  function createSanitizer(opts) {
    const o = opts || {};
    const strict = !!o.strict;
    const redact = typeof o.redactText === 'function' ? o.redactText : null;
    const live = typeof o.scrubText === 'function' ? o.scrubText : null; // typed text the page shows back live
    const urlFn = typeof o.scrubUrl === 'function' ? o.scrubUrl : null; // the same, for URL-bearing attributes
    const linkText = typeof o.scrubLinkText === 'function' ? o.scrubLinkText : null;
    const isCard = typeof o.isCard === 'function' ? o.isCard : null;
    const strictDocument = typeof o.strictDocument === 'function' ? o.strictDocument : () => false;
    const isStrict = (info) => strict || !!info?.strict;
    const leftOut = typeof o.leftOut === 'function' ? o.leftOut : () => true;
    const held = typeof o.held === 'function' ? o.held : () => false;
    let nodes = new Map(); // id -> { tag, type, parent, editable }
    const sensitive = o.secrets || new WeakSet();

    function originalField(info) {
      return !isStrict(info) && !info?.blocked && !info?.protected && (info?.tag === 'input' || info?.tag === 'textarea');
    }

    function protect(info, attrs, id) {
      if (!info || !attrs || (info.tag !== 'input' && info.tag !== 'textarea' && info.tag !== 'select')) return;
      if (info.tag === 'input' && attrs.type !== undefined) info.type = String(attrs.type || '').toLowerCase();
      const field = o.field?.(id);
      if (field?.type === 'password') o.password?.(field);
      if (/^(?:hidden|password|file)$/.test(info.type) ||
          field?.type === 'password' || sensitive.has(field) ||
          /(?:^|\s)(?:current-password|new-password)(?:\s|$)/i.test(attrs.autocomplete ?? field?.getAttribute('autocomplete')) ||
          AC_CARD.test(attrs.autocomplete ?? field?.getAttribute('autocomplete') ?? '') || (field && isCard?.(field))) {
        info.protected = true;
        if (field && info.type !== 'hidden') sensitive.add(field);
      }
    }

    function scrubber(info, omitLinkDestinations) {
      return omitLinkDestinations && linkText && (!info || info.inLink) ? linkText : live;
    }

    function cleanAttrs(info, attrs, omitLinkDestinations, incremental, id) {
      if (!attrs || typeof attrs !== 'object') return;
      if (omitLinkDestinations && (!info || isLink(info.tag))) {
        for (const k of Object.keys(attrs)) {
          if (!LINK_DEST_ATTRS.test(k)) continue;
          if (incremental) attrs[k] = null;
          else delete attrs[k];
        }
      }
      if (incremental) { delete attrs.rr_width; delete attrs.rr_height; }
      if ('value' in attrs) {
        const keep = info && ((info.tag === 'input' && KEEP_VALUE_TYPES.test(info.type)) || (info.tag !== 'input' && info.tag !== 'textarea' && KEEP_VALUE_TAGS.test(info.tag)));
        if (info?.protected || (!keep && !originalField(info)) || held(o.field?.(id))) delete attrs.value;
      }
      if (info?.strict && info.tag === 'select') delete attrs.value;
      if (isStrict(info) && 'srcdoc' in attrs) delete attrs.srcdoc; // the frame's own document is recorded, redacted
      if (info?.list?.protected || info?.list?.strict) { delete attrs.selected; if (incremental) for (const k of ['value', 'label']) delete attrs[k]; }
      if (urlFn) {
        for (const k of Object.keys(attrs)) {
          const v = attrs[k];
          if (typeof v !== 'string' || !v || !URL_ATTRS.test(k)) continue;
          const clean = info?.strict && redact ? (u) => {
            const from = urlFn(u), to = scrubEncoded(from, redact);
            if (from !== to) o.renamed?.(from, to);
            return to;
          } : urlFn;
          attrs[k] = k === 'srcset' ? v.split(',').map((c) => { const m = c.match(/^(\s*)(\S+)(.*)$/); return m ? m[1] + clean(m[2]) + m[3] : c; }).join(',') : clean(v);
        }
      }
      const scrub = scrubber(info, omitLinkDestinations);
      if ((isStrict(info) && redact) || scrub) {
        for (const k of Object.keys(attrs)) {
          const v = attrs[k];
          if (typeof v !== 'string' || !v || !TEXT_ATTRS.test(k) || (urlFn && URL_ATTRS.test(k))) continue;
          let t = scrub ? scrub(v) : v;
          if (isStrict(info) && redact) t = redact(t);
          attrs[k] = t;
        }
      }
    }

    function textInfo(parentInfo) {
      return { tag: '#text', type: '', parent: parentInfo, editable: !!parentInfo?.editable, blocked: !!parentInfo?.blocked, inLink: !!parentInfo?.inLink, strict: !!parentInfo?.strict };
    }
    function cleanText(text, info, omitLinkDestinations) {
      if (typeof text !== 'string' || !text) return text;
      if (info?.blocked || info?.parent?.blocked || info?.parent?.protected || (isStrict(info) && info?.parent?.tag === 'textarea')) return '';
      if (isStrict(info) && (info?.editable || info?.parent?.editable)) return mask(text);
      const scrub = scrubber(info, omitLinkDestinations);
      const t = scrub ? scrub(text) : text;
      return info?.strict && redact && info.parent?.tag !== 'style' ? redact(t) : t;
    }

    function walk(n, parentInfo, omitLinkDestinations) {
      if (!n || typeof n !== 'object') return;
      if (n.type === EL) {
        const tag = String(n.tagName || '').toLowerCase();
        const attrs = n.attributes || {};
        const info = {
          tag, type: tag === 'input' ? String(attrs.type || '').toLowerCase() : '', parent: parentInfo,
          inLink: isLink(tag) || !!parentInfo?.inLink, strict: !!parentInfo?.strict,
          editable: !!(parentInfo && parentInfo.editable) || editableAttr(attrs.contenteditable),
          // a blocked element (Strict blocks editors) is stored as an empty box; the capture library still emits
          // text added inside it later
          blocked: !!(parentInfo && parentInfo.blocked) || ((attrs.rr_width !== undefined || attrs.rr_height !== undefined) && leftOut(n.id)),
        };
        // the library's own marks for an empty box: on any other element the page wrote them
        if (!info.blocked) { delete attrs.rr_width; delete attrs.rr_height; }
        protect(info, attrs, n.id);
        if (tag === 'option') info.list = parentInfo?.tag === 'optgroup' ? parentInfo.parent : parentInfo; // the menu it belongs to
        if (typeof n.id === 'number') nodes.set(n.id, info);
        cleanAttrs(info, n.attributes, omitLinkDestinations, false, n.id);
        if (Array.isArray(n.childNodes)) for (const c of n.childNodes) walk(c, info, omitLinkDestinations);
        return;
      }
      if (n.type === TEXT) {
        const info = textInfo(parentInfo);
        if (typeof n.id === 'number') nodes.set(n.id, info);
        if (!n.isStyle) n.textContent = cleanText(n.textContent, info, omitLinkDestinations);
        return;
      }
      let docInfo = parentInfo;
      if (n.type === DOC) {
        const info = { tag: '#document', type: '', parent: null, editable: false, strict: !strict && strictDocument(n.id) };
        if (typeof n.id === 'number') nodes.set(n.id, info);
        docInfo = info.strict ? info : null;
      }
      if (Array.isArray(n.childNodes)) for (const c of n.childNodes) walk(c, docInfo, omitLinkDestinations);
    }

    function mutation(d, omitLinkDestinations) {
      if (Array.isArray(d.removes)) for (const r of d.removes) if (r && typeof r.id === 'number') nodes.delete(r.id);
      if (Array.isArray(d.adds)) for (const a of d.adds) if (a && a.node) walk(a.node, nodes.get(a.parentId) || null, omitLinkDestinations);
      for (const a of d.attributes || []) if (a) protect(nodes.get(a.id), a.attributes, a.id);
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
          if (info && a.attributes.contenteditable !== undefined) info.editable = !!(info.parent && info.parent.editable) || editableAttr(a.attributes.contenteditable);
          cleanAttrs(info, a.attributes, omitLinkDestinations, true, a.id);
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
          protect(info, {}, d.id);
          if (info?.protected || info?.strict || (info?.tag !== 'select' && !originalField(info)) || held(o.field?.(d.id))) d.text = '';
        }
      }
      return ev;
    }

    // whether the recording holds this node as a password or card field (always empty)
    const secret = (id) => !!nodes.get(id)?.protected;
    return { event, secret, get size() { return nodes.size; } };
  }

  root.ABX = root.ABX || {};
  root.ABX.sanitize = { createSanitizer, createPasswords, hideAccess, hideAccessIn, showsAccess, hideMarksIn, mayHoldMarks, hideMarks, markSpans, validMark, scrubPrefixes, scrubEncoded, scrubUrl, decodeEntities, cardKind, cardValue, TEXT_ATTRS, URL_ATTRS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
