// Blank-page evidence: bounded, content-free counts of what a document or a stored full snapshot can show, and a
// conservative verdict. Classic script: exposes globalThis.ABX.blank. Loaded into recorded pages (the recorder sends
// the stats in heartbeats), by the service worker, Studio and tests. No text, URL, attribute value or size of any
// single node leaves this file: only totals and flags.
// classify() says 'blank' only when the body exists, the walk finished inside its budget, and nothing that can paint
// content was found (text, media, form controls, frames, shadow roots, inline background images). A dark page with
// text, a canvas app, a skeleton loader with many boxes, or a truncated walk is never 'blank': that is 'ok' or
// 'unknown'. Styles from stylesheets (::before content, background images) are not inspected; time-based rules
// (a page empty for a while) belong to the caller.
// What another browser extension put into the page is not the page's content: an image, frame or background whose
// address is an extension's own (chrome-extension:, moz-extension:, ...) is not counted. A floating button that an
// installed extension adds to every page would otherwise make every empty page look filled (seen live in Aside).
(function (root) {
  'use strict';
  const MAX_NODES = 6000;
  const MAX_TEXT = 1 << 20;
  const MAX_BLANK_ELEMENTS = 40;
  const SILENT = new Set(['head', 'script', 'style', 'noscript', 'template', 'title', 'meta', 'link', 'base']);
  const MEDIA = new Set(['img', 'picture', 'video', 'audio', 'canvas', 'svg', 'image', 'object', 'embed', 'math']);
  const CONTROLS = new Set(['input', 'textarea', 'select', 'button']);
  const FRAMES = new Set(['iframe', 'frame', 'frameset', 'portal', 'fencedframe']);
  const PAINTS = /url\(|gradient\(|image-set\(|element\(/i;
  const EXTENSION = /^\s*(?:chrome|moz|ms-browser|safari-web|chromium)-extension:/i;
  const EXTENSION_URLS = /url\(\s*(['"]?)\s*(?:chrome|moz|ms-browser|safari-web|chromium)-extension:[^)]*\)/gi;
  const foreign = (src) => typeof src === 'string' && EXTENSION.test(src);

  const empty = () => ({ v: 1, nodes: 0, elements: 0, bodyElements: 0, text: 0, media: 0, controls: 0, frames: 0,
    shadow: 0, styleImages: 0, body: false, truncated: false });
  const contentOf = (s) => s.text + s.media + s.controls + s.frames + s.shadow + s.styleImages;
  const textLength = (value) => {
    if (typeof value !== 'string') return 0;
    let n = 0;
    for (let i = 0; i < value.length && n < MAX_TEXT; i++) {
      const c = value.charCodeAt(i);
      if (c > 32 && c !== 160 && c !== 0x200b && c !== 0xfeff) n++;
    }
    return n;
  };
  // src: the address the element loads (img, video, iframe, embed: src; object: data), when it has one
  function element(stats, tag, inBody, style, editable, src) {
    stats.elements++;
    if (tag === 'body') stats.body = true;
    if (!inBody) return;
    stats.bodyElements++;
    if (MEDIA.has(tag)) { if (!foreign(src)) stats.media++; }
    else if (CONTROLS.has(tag) || editable) stats.controls++;
    else if (FRAMES.has(tag)) { if (!foreign(src)) stats.frames++; }
    if (style && PAINTS.test(style.replace(EXTENSION_URLS, ''))) stats.styleImages++;
  }

  // A stored full snapshot (event type 2, its serialized node tree).
  function statsOfSnapshot(event) {
    const stats = empty();
    const node = event && event.type === 2 && event.data ? event.data.node : null;
    if (!node || node.type !== 0) { stats.truncated = true; return stats; }
    const stack = [[node, false, false]];
    while (stack.length) {
      if (++stats.nodes > MAX_NODES) { stats.truncated = true; break; }
      const [n, inBody, silent] = stack.pop();
      if (!n || typeof n !== 'object') continue;
      let body = inBody, quiet = silent;
      if (n.type === 2) {
        const tag = String(n.tagName || '').toLowerCase();
        const a = n.attributes || {};
        if (n.isShadowHost) stats.shadow++;
        if (tag === 'body' || tag === 'frameset') body = true;
        if (SILENT.has(tag)) quiet = true;
        const src = typeof a.src === 'string' ? a.src : typeof a.data === 'string' ? a.data : '';
        element(stats, tag, body && !quiet, typeof a.style === 'string' ? a.style : '',
          a.contenteditable != null && a.contenteditable !== 'false', src);
        if (body && !quiet && !foreign(src) && ((a.background && !foreign(a.background)) || a.rr_dataURL)) stats.styleImages++;
      } else if (n.type === 3) {
        if (body && !quiet && !n.isStyle) stats.text = Math.min(MAX_TEXT, stats.text + textLength(n.textContent));
      }
      const kids = n.childNodes;
      if (Array.isArray(kids)) for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], body, quiet]);
    }
    return stats;
  }

  // A live document (the recorder in the page). Open shadow roots are counted, not entered.
  function statsOfDocument(doc, skipPlaceholders = false) {
    const stats = empty();
    const body = doc && doc.body;
    if (!body) { stats.truncated = !doc; return stats; }
    if (doc.documentElement) stats.elements++;
    const stack = [body];
    while (stack.length) {
      if (++stats.nodes > MAX_NODES) { stats.truncated = true; break; }
      const n = stack.pop();
      if (n.nodeType === 1) {
        const tag = String(n.localName || n.tagName || '').toLowerCase();
        if (SILENT.has(tag)) continue;
        if (n.shadowRoot) stats.shadow++;
        const style = n.getAttribute ? n.getAttribute('style') : '';
        const attr = (name) => (n.getAttribute ? n.getAttribute(name) || '' : '');
        const src = (typeof n.src === 'string' && n.src) || (typeof n.data === 'string' && n.data) || attr('src') || attr('data');
        element(stats, tag, true, style || '', !!n.isContentEditable && n !== body, src);
        if (tag === 'body') stats.body = true;
        if (attr('background') && !foreign(attr('background'))) stats.styleImages++;
        for (let c = n.lastChild; c; c = c.previousSibling) stack.push(c);
      } else if (n.nodeType === 3) {
        if (skipPlaceholders && n.parentElement?.closest('[hidden],[inert],[aria-hidden="true"],[aria-busy="true"],[role="status"],[role="progressbar"]')) continue;
        stats.text = Math.min(MAX_TEXT, stats.text + textLength(n.data));
      }
    }
    return stats;
  }

  function classify(stats) {
    if (!stats || typeof stats !== 'object') return 'unknown';
    if (contentOf(stats) > 0) return 'ok';
    if (!stats.body || stats.truncated || !(stats.bodyElements <= MAX_BLANK_ELEMENTS)) return 'unknown';
    return 'blank';
  }

  root.ABX = root.ABX || {};
  root.ABX.blank = { statsOfDocument, statsOfSnapshot, classify, MAX_NODES, MAX_BLANK_ELEMENTS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
