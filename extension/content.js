// Offview content script. Injected only while a recording is active (registered + executeScript on Start).
// Records the page with the capture library, batches events every second (or 200 events) through the
// 'abx' port, keeps every batch until the service worker acks it and resends after a reconnect.
// After Stop it removes every listener and stops the capture library; nothing keeps running in the page.
// One recorder runs per document however many recordings cover the tab: the service worker names the
// recordings (members) of each epoch, every batch carries the epoch it was built in, and a recording that
// joins gets a fresh full snapshot. This script never decides who receives a batch.
(() => {
  const ABX = globalThis.ABX || {};
  if (window.__abxActive) return;
  const R = ABX.rec;
  const L = ABX.labels;
  const P = ABX.privacy;
  if (!R || !L || !P || typeof rrwebRecord !== 'function') return;
  const capture = rrwebRecord;
  const token = {};
  window.__abxActive = token;

  const FLUSH_MS = 1000;
  const DRAIN_MS = 20000;
  const RESEND_MS = 3000;
  const MEMBERS_WAIT_MS = 10000; // a page no recording claims stops itself
  const BEAT_MS = 10000;
  const BLANK_BEAT_MS = 2000;
  const INPUT_SIGNAL_MS = 10000;
  const ACTIVITY = ['mousemove', 'mousedown', 'pointerdown', 'click', 'keydown', 'input', 'scroll', 'wheel', 'focusin', 'touchstart'];

  let state = null;            // { settings }: the capture profile of the current members (most private of them)
  let epoch = 0;               // the service worker's membership epoch; 0 until it has named the members
  let settings = null;         // live abxSettings (privacy fields are applied live)
  let pageId = null;
  let queue = null;
  let port = null;
  let stopCapture = null;
  let waitingForDocument = false;
  let canvasUpdates = null;
  let preset = null;
  let strictOn = false;
  let timer = null;
  let stopping = false;
  let finished = false;
  let idle = false;
  let wakeObserver = null;
  let lastActivity = Date.now();
  let lastTick = 0;
  let lastMutationAt = 0;      // the page changed after this; while idle the capture library holds such changes until a tick
  let lastStepAt = 0;
  let lastResend = Date.now();
  let reconnectTimer = null;
  let cachedAt = 0; // pagehide said the browser may keep this page (back/forward cache); 0 while it is shown
  let restoredAt = null;
  let connects = 0;
  let droppedSeen = 0;
  let unhookErrors = null;
  const lastTyped = new WeakMap();
  // Typed values are never stored: on commit (change, focus leaving, submit, Enter, page hide, Stop) each edited
  // field's value becomes keyed tags (detect.typedHashes) with the session key the service worker sends.
  // One key per member recording; a tag is only ever sent for the member whose key made it.
  const typedKeys = new Map(); // member -> { key, h: Set<tag>, overflow, opts, longOpts }
  let typedOverflow = false;   // any member's tag budget is spent: redaction only ever increases
  const dirty = new Set();
  const typedEls = new Set(); // fields typed into on this page (Strict scrubs their values wherever the page shows them)
  let sanitizer = null; // ABX.sanitize: every event passes it before the queue (REVIEW 8.12)
  let membersReady = null;
  let inputAt = 0;
  let inputSignalAt = 0;
  let lastBeat = 0;
  let lastBlank = false;
  let editedAt = 0;
  const sensitiveEls = new Set();
  let settledPath = '';
  let omitLinkDestinations = false;
  // Diagnostics go to the service worker over the port; it sanitizes and stores them (shared/diag.js).
  const D = ABX.diag;
  const dlog = D ? D.createClient('content', (entries) => post({ type: 'diag', entries })).log : () => {};

  const alive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } };
  const isMutation = (ev) => ev.type === 3 && ev.data && ev.data.source === 0;

  // ---------- port ----------
  function connect() {
    if (port || finished || !alive()) return port;
    try {
      port = chrome.runtime.connect({ name: 'abx' });
    } catch (e) { port = null; scheduleReconnect(); return null; }
    const mine = port;
    port.onMessage.addListener((msg) => { if (port === mine) onPortMessage(msg); });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port !== mine) return; // a port this page already gave up (it came back from the back/forward cache)
      port = null;
      if (!alive()) return finish();
      if (!finished && (!stopping || (queue && queue.unackedCount))) scheduleReconnect();
    });
    // wasDiscarded: the browser threw this tab's page away and has just loaded it again; the worker may have slept
    // through that. restored: this same document is back from the back/forward cache (see onPageShow).
    const hello = { type: 'hello', http: loadStatus(), pageId, epoch, ts: Date.now(), frozen: false, reconnects: connects++, wasDiscarded: document.wasDiscarded === true };
    if (restoredAt) { hello.restored = 'bfcache'; hello.cachedAt = restoredAt.cachedAt; hello.shownAt = restoredAt.shownAt; restoredAt = null; }
    post(hello);
    resend();
    lastResend = Date.now();
    return port;
  }
  function scheduleReconnect() {
    if (reconnectTimer || finished) return;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 250);
  }
  function post(msg) {
    if (!port) { scheduleReconnect(); return false; }
    try { port.postMessage(msg); return true; } catch (e) { port = null; scheduleReconnect(); return false; }
  }
  function resend(gapsOnly = false) {
    for (const m of queue.pendingMessages()) {
      if (m.type === 'gap') post({ ...m, type: 'batch', seq: m.fromSeq });
      else if (!gapsOnly) post(m);
    }
  }
  // The HTTP status of the navigation that produced this document (Chrome 109+); 0 when the browser does not say.
  function loadStatus() {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      return nav && Number.isInteger(nav.responseStatus) ? nav.responseStatus : 0;
    } catch (e) { return 0; }
  }
  function onPortMessage(msg) {
    if (!msg) return;
    if (msg.type === 'ack' && msg.pageId === pageId) {
      queue.ack(msg.seq);
      if (stopping && !queue.unackedCount) finish();
    } else if (msg.type === 'stop') {
      if (msg.discard) {
        if (stopping) finish();
        else stop(true);
      } else stop();
    } else if (msg.type === 'ping') {
      // the worker's watchdog: a message is answered at once even where a hidden page's timers are throttled
      if (!stopping) { sampleScroll(Date.now()); beat(Date.now()); }
    } else if (msg.type === 'flush') {
      if (waitingForDocument && !stopping && (document.readyState !== 'loading' ||
          ABX.blank.classify(ABX.blank.statsOfDocument(document, state.taskOpening)) === 'ok')) documentReady();
      // the worker's batch clock for a hidden page, whose own timers may run once a minute: what waits leaves now
      if (!stopping) sendWaiting(Date.now());
    } else if (msg.type === 'members') {
      onMembers(msg);
    } else if (msg.type === 'typedTags') {
      // a member's tags from its other pages: what was typed there is recognised when this page shows it back
      const t = typedKeys.get(msg.m);
      if (!t) return;
      if (Array.isArray(msg.h)) for (const x of msg.h) if (typeof x === 'string') t.h.add(x);
      if (msg.overflow === true) t.overflow = typedOverflow = true;
    } else if (msg.type === 'style' && msg.pageId === pageId) {
      onStyleAnswer(msg);
    } else if (msg.type === 'asset' && msg.pageId === pageId) {
      onAssetAnswer(msg);
    }
  }

  // ---------- members (epochs) ----------
  const profileOf = (s) => (s ? [s.quality, !!s.strictPrivacy, !!s.recordCanvas, s.recordIframes !== false, !!s.saveImages, (s.strictSites || []).join()].join('|') : '');
  function onMembers(msg) {
    if (finished || !Number.isSafeInteger(msg.epoch) || msg.epoch < epoch || !Array.isArray(msg.keys)) return;
    const next = new Map();
    const joined = [];
    for (const k of msg.keys) {
      if (!k || typeof k.m !== 'string' || typeof k.key !== 'string') continue;
      const cur = typedKeys.get(k.m);
      const t = cur && cur.key === k.key ? cur : { key: k.key, h: new Set(), overflow: false };
      if (t !== cur) {
        t.opts = { names: false, typed: { key: t.key, h: t.h } };
        t.longOpts = { key: t.key, h: t.h };
        joined.push(k.m);
      }
      if (Array.isArray(k.h)) for (const x of k.h) if (typeof x === 'string') t.h.add(x);
      if (k.overflow === true) t.overflow = true;
      next.set(k.m, t);
    }
    if (!next.size) return;
    const first = !epoch;
    const changed = msg.epoch !== epoch;
    // what is buffered was captured for the old members: it leaves under the old epoch, with their tags
    if (changed && !first && !stopping) { hashTyped(); canvasUpdates?.sample(Date.now(), true); flush(); }
    epoch = msg.epoch;
    typedKeys.clear();
    for (const [m, t] of next) { typedKeys.set(m, t); if (t.overflow) typedOverflow = true; }
    const before = profileOf(state && state.settings);
    state = { settings: msg.settings || (state && state.settings) || null, taskOpening: first && msg.taskOpening === true };
    if (membersReady) { membersReady(); membersReady = null; }
    if (first || !changed || stopping || !timer) return;
    if (msg.snapshot && queue) { queue.sentBlobs.clear(); resetAssets(); } // a joining recording needs every blob its snapshot references, and the pictures again
    if (profileOf(state.settings) !== before) {
      endCapture();
      startCapture(); // new full snapshot under the new members' capture options
    } else if (msg.snapshot && stopCapture) {
      try { capture.takeFullSnapshot(true); } catch (e) { /* not recording */ }
    }
    // fields typed into before a recording joined are tagged under its key too (their echoes are in its snapshot)
    if (joined.length && typedEls.size) {
      for (const el of typedEls) if (el.isConnected) dirty.add(el);
      hashTyped();
    }
    flush();
  }

  // ---------- batching ----------
  let lastFlush = 0;
  function flush(unconfirmed) {
    if (!queue || finished || !epoch) return;
    lastFlush = Date.now();
    if (!stopping && P.excludedBy(location.href, settings)) { stop(true); return; }
    const msg = queue.build({ pageId, epoch, meta: metadata(), metaAt: lastFlush, inputAt, ...(waitingForDocument && { preliminary: true }),
      ...(Array.isArray(unconfirmed) && unconfirmed.length && { unconfirmed }) });
    if (msg) post(msg);
    if (queue.dropped > droppedSeen) { dlog('queue.dropped', { batches: queue.dropped - droppedSeen, unacked: queue.unackedCount }); droppedSeen = queue.dropped; }
    if (queue.takeSnapshotRequest() && stopCapture) { try { capture.takeFullSnapshot(true); } catch (e) { /* not recording */ } }
  }
  function onEmit(ev) {
    if (!queue || stopping) return;
    if (ev.type === 5 && ev.data?.tag === 'abx-drain') return;
    if (!sanitizer) return; // fail closed: nothing is queued unless it can be sanitised
    if (!omitLinkDestinations && ev.type === 2) omitLinkDestinations = hasExistingSearchInput();
    sanitizer.event(ev, omitLinkDestinations);
    canvasUpdates?.observe(ev);
    stripTitle(ev);
    noteStyles(ev);
    noteParts(ev);
    // the capture library unfreezes itself before any non-mutation event; mirror that here
    if (idle && !isMutation(ev) && ev.type !== 2 && !(ev.type === 5 && ev.data && ev.data.tag === 'abx-tick')) idle = false;
    // page URLs inside the stream (Meta events) lose secret query and fragment parameters, like steps and tabs
    if (ev.type === 4 && ev.data && typeof ev.data.href === 'string') ev.data.href = metadata(ev.data.href).url;
    // a full snapshot leaves at once, not on the batch timer: until it is stored the recording has nothing of this
    // page, and a tab that closes in its first second would leave nothing behind
    const full = queue.push(ev);
    if (ev.type === 2) assetCheckpoint(ev.timestamp);
    if (full || ev.type === 2) flush();
    // a hidden page's timers are throttled (down to one a minute): its own events keep the batches going
    else if (document.visibilityState === 'hidden' && epoch && !stopping && Date.now() - lastFlush >= ((preset && preset.flushMs) || FLUSH_MS)) flush();
    // what a full snapshot does not carry (adopted stylesheets, the pictures the page shows) follows it at once, in
    // the same batch order
    if (ev.type === 2 && !inParts) checkParts(true);
  }

  // ---------- page styles the capture library could not inline (shared/styles.js) ----------
  // The library puts a stylesheet's rules into the recording when it serializes the <link>, if the page can read
  // them then. A sheet that had not loaded yet is read here once it has (no request is made). A sheet the page
  // cannot read at all (another origin, no CORS) is asked from the service worker, which may fetch that one address
  // under its own rules; the text comes back over the port and is never put into the page. Either way the text
  // leaves as one 'abx-style' event in this page's stream, naming the <link> by its node id (an @import by its address).
  // A sheet that could not be had is reported, so the recording can say its styles are missing.
  const ST = ABX.styles || null;
  const styleKeys = new Set();
  const localChunks = new Set();
  const chunksPerSlot = 32;
  const chunkLimit = ST?.SHEET_MAX / chunksPerSlot;
  let sharedSlot = false;
  let styleState = new Map();    // 'n' + a link's node id, or an @import's address -> 'asked' | 'done' | 'missing' (since the last full snapshot)
  let styleLinks = new Map();    // node id -> { id, href } of the links the recording has as an address
  const styleWaiting = new WeakSet();
  const wantStyles = () => captureSettings().captureStyles !== false;
  const linkKey = (item) => 'n' + item.id;
  // url: the sheet's real address, which only the worker's count of distinct missing sheets uses
  function styleMissing(key, why, url) {
    if (styleState.get(key) === 'missing') return;
    styleState.set(key, 'missing');
    post({ type: 'style-missing', pageId, key: String(key).slice(0, 2048), url: String(url || '').slice(0, 2048), why });
  }
  function styleEmit(key, text, item) {
    if (!stopCapture || stopping) return;
    styleState.set(key, 'done');
    try { capture.addCustomEvent(ST.STYLE_TAG, item ? { id: item.id, href: item.href, _cssText: text } : { href: key, _cssText: text }); } catch (e) { /* capture stopped */ }
    // an @import of another origin left in a sheet that was read here: its text is asked for as well
    for (const i of ST.imports(text)) if (i.url) styleAsk(i.url, ST.importAddress(i.url, item ? item.href : key, location.href));
  }
  function styleRoom(key) {
    if (styleKeys.has(key)) return true;
    if (styleKeys.size >= ST.DOCUMENT_SHEETS_MAX) return false;
    styleKeys.add(key);
    return true;
  }
  function styleAsk(key, url, item) {
    if (styleState.has(key)) return;
    if (!ST.isHttp(url) || !/^https?:$/.test(location.protocol)) return styleMissing(key, 'address', url);
    if (!styleRoom(key)) return styleMissing(key, 'many', url);
    styleState.set(key, item ? { item } : 'asked');
    post({ type: 'style', pageId, key: String(key).slice(0, 2048), url: String(url).slice(0, 2048) });
  }
  function onStyleAnswer(msg) {
    const state = typeof msg.key === 'string' ? styleState.get(msg.key) : null;
    if (state !== 'asked' && !(state && state.item)) return;
    if (typeof msg.text === 'string') {
      styleEmit(msg.key, msg.text, state.item || null);
      cssFromText(msg.key, msg.text, state.item ? state.item.href : msg.key);
    } else styleState.set(msg.key, 'missing'); // the worker has it on the record
  }
  // The rules of a sheet the page can read, as text: imports it can read are put in place, the others stay as
  // @import with their full address. null: the page cannot read this sheet.
  function sheetText(sheet, depth = 0, chunk = false) {
    let rules;
    try { rules = sheet.cssRules; } catch (e) { return null; }
    if (!rules) return null;
    let out = '';
    for (const rule of rules) {
      if (chunk && rule.type === 3) return null;
      if (rule.type === 3 && rule.styleSheet && depth < 4) { // CSSImportRule
        const cond = (typeof rule.layerName === 'string' ? (rule.layerName ? 'layer(' + rule.layerName + ') ' : 'layer ') : '') +
          (rule.supportsText ? 'supports(' + rule.supportsText + ') ' : '') + ((rule.media && rule.media.mediaText) || '');
        const inner = sheetText(rule.styleSheet, depth + 1);
        const block = inner != null ? ST.wrap(inner, cond) : null;
        out += block != null ? block : '@import url("' + (rule.styleSheet.href || rule.href) + '") ' + cond.trim() + ';';
      } else out += rule.cssText;
      // too large: the sheet itself is counted as missing by the caller; an imported one answers "cannot be read",
      // so its @import line stays, is asked for and is counted (never dropped in silence)
      if (out.length > (chunk ? chunkLimit : ST.SHEET_MAX)) return depth ? null : '';
    }
    return depth ? out : ST.absolutize(out, sheet.href || location.href);
  }
  function localChunk(item, node, sheet) {
    return ST.isHttp(item.href) && item.href === node.href && item.href === sheet.href &&
      new URL(item.href).origin === location.origin && node.ownerDocument === document;
  }
  function fitsChunk(text) {
    return text && text.length <= chunkLimit && !/@import/i.test(text) && new TextEncoder().encode(text).length <= chunkLimit;
  }
  function styleOfLink(item) {
    const key = linkKey(item);
    if (!stopCapture || stopping || styleState.has(key)) return;
    let node = null;
    try { node = capture.mirror.getNode(item.id); } catch (e) { node = null; }
    if (!node || node.localName !== 'link' || !node.isConnected) return;
    const sheet = node.sheet;
    if (!sheet) { // not loaded yet (or never will be): looked at again when it has
      if (styleWaiting.has(node)) return;
      styleWaiting.add(node);
      node.addEventListener('load', () => { styleWaiting.delete(node); styleOfLink(item); }, { once: true });
      return;
    }
    // a print sheet or a switched-off sheet shows nothing on screen: not wanted and not missing (looked at again
    // if that changes)
    if (/^\s*print\s*$/i.test(node.media || '') || node.disabled || sheet.disabled) return;
    const url = sheet.href || node.href;
    if (!wantStyles()) return styleMissing(key, 'off', url);
    if (!styleRoom(key)) {
      if (!sharedSlot || !styleLinks.has(item.id) || (!localChunks.has(key) && localChunks.size >= chunksPerSlot - 1) ||
          !localChunk(item, node, sheet)) return styleMissing(key, 'many', url);
      const chunk = sheetText(sheet, 0, true);
      if (!fitsChunk(chunk)) return styleMissing(key, 'many', url);
      localChunks.add(key);
      return styleEmit(key, chunk, item);
    }
    const text = sheetText(sheet);
    if (text === null) return styleAsk(key, url, item);
    if (!text && sheet.cssRules.length) return styleMissing(key, 'size', url);
    if (!sharedSlot && localChunk(item, node, sheet) && fitsChunk(text) &&
        !Array.prototype.some.call(sheet.cssRules, rule => rule.type === 3)) sharedSlot = true;
    styleEmit(key, text, item);
  }
  function noteStyles(ev) {
    if (!ST || (ev.type !== 2 && !isMutation(ev))) return;
    const found = { links: [], imports: [] };
    if (ev.type === 2) { sharedSlot = false; styleState = new Map(); styleLinks = new Map(); ST.pending(ev.data.node, found); }
    else {
      for (const a of ev.data.adds || []) ST.pending(a.node, found);
      // a sheet that was for print or switched off and no longer is
      if (styleLinks.size) for (const a of ev.data.attributes || []) {
        if (a && a.attributes && ('media' in a.attributes || 'disabled' in a.attributes) && styleLinks.has(a.id)) found.links.push(styleLinks.get(a.id));
      }
    }
    if (!found.links.length && !found.imports.length) return;
    for (const item of found.links) if (styleLinks.size < ST.DOCUMENT_SHEETS_MAX) styleLinks.set(item.id, item);
    // after this event has been queued (the answer must come after the nodes it belongs to)
    setTimeout(() => {
      if (!stopCapture || stopping) return;
      for (const item of found.links) styleOfLink(item);
      // (the key is the address as the sheet has it, which is where the text is put back; "//host/a.css" is asked for with the page's scheme)
      for (const url of found.imports) { if (wantStyles()) styleAsk(url, ST.importAddress(url, null, location.href)); else styleMissing(url, 'off', url); }
    }, 0);
  }

  // ---------- pictures and fonts the page loaded (shared/styles.js) ----------
  // A picture from another origin cannot be read out of the page (the browser refuses its pixels to a canvas), and
  // a font never can. The recorder names the addresses this page itself has loaded (its resource timeline: images,
  // and what its stylesheets pulled in) and the service worker fetches each once, without cookies or referrer; the
  // bytes come back over the port and leave as one 'abx-asset' event in this page's stream. A picture the fetch
  // cannot get (it may need the site's cookies) is read from the page where the page may read it; one that cannot
  // be had either way is reported, so the recording can say what is missing. Off with "Save pictures and fonts".
  const assetState = new Map();
  const assetPending = new Set();
  let assetBlock = '.rr-block';
  let resourceWatch = null;
  let assetPolicy;
  function wantAssets() {
    if (settings.saveImages === false || state?.settings?.saveImages === false) return false;
    if (assetPolicy?.url !== location.href || assetPolicy.settings !== settings) {
      assetPolicy = { url: location.href, settings, ok: !P.excludedBy(location.href, settings) && !P.privateFor(location.href, settings) };
    }
    return assetPolicy.ok;
  }
  function resetAssets() {
    assetState.clear();
    assetPending.clear();
  }
  function assetCheckpoint(timestamp) {
    if (!assetState.size || !wantAssets()) return;
    for (const [url, record] of assetState) {
      if (!record.hash) continue;
      const key = scrubUrlTyped(url);
      if (key) queue.push({ type: 5, timestamp, data: { tag: ST.ASSET_TAG, payload: { url: key, _data: R.BLOB_PREFIX + record.hash } } });
    }
  }
  function recordedElement(el) {
    if (!el?.isConnected || !(capture.mirror.getId(el) > 0)) return false;
    for (let p = el; p; p = p.getRootNode().host || p.ownerDocument.defaultView?.frameElement) {
      if (p.closest(assetBlock) || (p.ownerDocument !== document && P.excludedBy(p.ownerDocument.URL, settings))) return false;
    }
    return true;
  }
  function assetMissing(url, why) {
    assetPending.delete(url);
    assetState.set(url, 'missing');
    post({ type: 'asset-missing', pageId, url: url.slice(0, 2048), why });
  }
  function assetEmit(url, data) {
    if (!stopCapture || stopping || !wantAssets()) return;
    const key = scrubUrlTyped(url);
    if (!key) return assetMissing(url, 'address');
    assetState.set(url, { hash: R.blobHash(data) });
    try { capture.addCustomEvent(ST.ASSET_TAG, { url: key, _data: data }); } catch (e) { /* capture stopped */ }
  }
  function assetLocalReady(url, data) {
    const bytes = ST.assetBytes(data);
    if (bytes > ST.ASSET_MAX) return assetMissing(url, 'size');
    assetState.set(url, { local: data });
    post({ type: 'asset', pageId, url, local: { hash: R.blobHash(data), bytes } });
  }
  function assetLoaded(raw) {
    if (!ST || !stopCapture || stopping || !wantAssets()) return;
    const url = raw.startsWith('blob:') ? raw : ST.assetKey(raw);
    if (!url || assetState.has(url)) return;
    assetPending.delete(url);
    if (url.length > 2048) return assetMissing(url, 'address');
    if (assetState.size >= ST.DOCUMENT_ASSETS_MAX) return assetMissing(url, 'many');
    if (url.startsWith('blob:')) {
      const data = pictureFromPage(url);
      return data ? assetLocalReady(url, data) : assetMissing(url, 'page');
    }
    assetState.set(url, 'asked');
    assetLocal(url).then((result) => {
      if (stopping || assetState.get(url) !== 'asked') return;
      if (result?.data) assetLocalReady(url, result.data);
      else if (result?.reason === 'size') assetMissing(url, 'size');
      else post({ type: 'asset', pageId, url });
    });
  }
  // A picture or font of the page's own origin is read from the browser's cache in the page's own name, so no
  // request leaves ("only-if-cached" answers from the cache or not at all). The worker's request cannot do that: the
  // browser keeps its cache per site, and the worker is not the page's site. What is not in the cache, or is of
  // another origin, goes to the worker.
  function assetLocal(url) {
    let own = false;
    try { own = new URL(url).origin === location.origin; } catch (e) { own = false; }
    if (!own) return Promise.resolve(null);
    return fetch(url, { cache: 'only-if-cached', mode: 'same-origin', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' }).then(ST.readAsset).catch(() => null);
  }
  function onAssetAnswer(msg) {
    const current = assetState.get(msg.url);
    if (current !== 'asked' && !current?.local) return;
    if (msg.local && current.local) return assetEmit(msg.url, current.local);
    if (['off', 'excluded', 'private'].includes(msg.missing)) return assetState.set(msg.url, 'missing');
    if (current.local || ['size', 'full', 'many'].includes(msg.missing)) return assetMissing(msg.url, msg.missing);
    if (typeof msg.data === 'string') return assetEmit(msg.url, msg.data);
    const data = pictureFromPage(msg.url);
    if (data) assetLocalReady(msg.url, data);
    else if (data === '') assetState.set(msg.url, 'missing');
    else assetMissing(msg.url, typeof msg.missing === 'string' ? msg.missing : 'network');
  }
  let pictureCanvas = null;
  // The picture as the page has it: a data: URL, null when the page may not read it (or shows it nowhere), '' when
  // every <img> that has this address is broken in the page too.
  function pictureFromPage(url) {
    let broken = false;
    for (const r of pageRoots()) {
      for (const image of r.querySelectorAll('img')) {
        const src = image.currentSrc || image.src;
        if (!src || (src !== url && ST.assetKey(src) !== url)) continue;
        if (!image.complete || !recordedElement(image)) continue;
        if (!image.naturalWidth) { broken = true; continue; }
        pictureCanvas ||= document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
        const scale = Math.min(1, 2560 / image.naturalWidth, 2560 / image.naturalHeight);
        pictureCanvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        pictureCanvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        try {
          const context = pictureCanvas.getContext('2d');
          context.clearRect(0, 0, pictureCanvas.width, pictureCanvas.height);
          context.drawImage(image, 0, 0, pictureCanvas.width, pictureCanvas.height);
          return pictureCanvas.toDataURL();
        } catch (e) { return null; /* another origin without CORS */ }
      }
    }
    return broken ? '' : null;
  }
  const resources = new WeakMap();
  function resourceSeen(doc, entry) {
    if (entry.responseStatus >= 400 || !/^(img|image|input|css|link|other|video)$/.test(entry.initiatorType)) return;
    const url = ST.assetKey(entry.name);
    if (!url) return;
    let loaded = resources.get(doc);
    if (!loaded) resources.set(doc, loaded = new Set());
    loaded.add(url);
    cssLoads.add(url);
    cssDirty = true;
  }
  function watchResources(view) {
    try {
      const doc = view.document;
      const seen = new view.PerformanceObserver((list) => { for (const e of list.getEntries()) resourceSeen(doc, e); });
      seen.observe({ type: 'resource', buffered: true });
      const loaded = (ev) => {
        if (ev.target?.localName === 'img') collectImage(ev.target);
        cssDirty = true;
      };
      doc.addEventListener('load', loaded, true);
      doc.fonts?.addEventListener('loadingdone', loaded);
      return () => { seen.disconnect(); doc.removeEventListener('load', loaded, true); doc.fonts?.removeEventListener('loadingdone', loaded); };
    } catch (e) { return () => {}; }
  }
  const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s][^)]*?))\s*\)/gi;
  const cssEntries = new WeakMap(); // readable sheet -> { n, rules, faces }
  const cssFetched = new Map();     // key of a fetched sheet -> { n, rules, faces }
  let cssScanAt = 0, cssDirty = true, cssGeneration = 0;
  const cssLoads = new Set();
  const cssName = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').toLowerCase();
  const cssWeight = (v) => { const w = cssName(v); return w === 'normal' || !w ? '400' : w === 'bold' ? '700' : w; };
  const faceKey = (family, weight, style, range) => [cssName(family), cssWeight(weight), cssName(style) || 'normal', (cssName(range) || 'u+0-10ffff').replace(/\s+/g, '')].join('|');
  function cssUrls(text, base) {
    const out = [];
    if (typeof text !== 'string' || text.indexOf('url(') < 0) return out;
    for (const m of text.matchAll(CSS_URL)) {
      const raw = (m[1] != null ? m[1] : m[2] != null ? m[2] : m[3] || '').trim();
      if (!raw || /^(?:data:|about:|#)/i.test(raw)) continue;
      try { out.push(new URL(raw, base || document.baseURI).href); } catch (e) { /* not an address */ }
    }
    return out;
  }
  function cssCollect(list, base, out, depth) {
    for (const rule of list) {
      if (out.rules.length + out.faces.length >= 20000) return;
      if (rule.type === 5 && rule.style) { // @font-face
        const d = rule.style;
        const family = cssName(d.getPropertyValue('font-family'));
        const src = d.getPropertyValue('src');
        const urls = cssUrls(src, base);
        if (family) out.faces.push({ family, urls, single: urls.length === 1 && !/local\(|data:|blob:/i.test(src), key: faceKey(family, d.getPropertyValue('font-weight'), d.getPropertyValue('font-style'), d.getPropertyValue('unicode-range')) });
        continue;
      }
      if (rule.styleSheet) { // @import the page can read
        let inner = null;
        try { inner = rule.styleSheet.cssRules; } catch (e) { inner = null; }
        if (inner && depth < 4) cssCollect(inner, rule.styleSheet.href || base, out, depth + 1);
        continue;
      }
      if (typeof rule.selectorText === 'string' && rule.style) {
        const text = rule.style.cssText;
        if (text.indexOf('url(') >= 0) out.rules.push({ sel: rule.selectorText, urls: cssUrls(text, base).map(url => ST.assetKey(url)).filter(Boolean), scanned: new WeakMap() });
      }
      if (rule.cssRules && rule.cssRules.length && depth < 12) cssCollect(rule.cssRules, base, out, depth + 1);
    }
  }
  function cssEntryOf(sheet, root) {
    let rules;
    try { rules = sheet.cssRules; } catch (e) { return null; }
    let entry = cssEntries.get(sheet);
    if (entry && entry.n === rules.length) return entry;
    entry = { n: rules.length, rules: [], faces: [] };
    try { cssCollect(rules, sheet.href || baseOf(sheet.ownerNode || root), entry, 0); } catch (e) { /* a rule this cannot read */ }
    cssEntries.set(sheet, entry);
    return entry;
  }
  function cssFromText(key, text, base) {
    const entry = { n: text.length, rules: [], faces: [] };
    if (text.indexOf('url(') >= 0) {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(text);
        cssCollect(sheet.cssRules, base || document.baseURI, entry, 0);
      } catch (e) { /* not parsed: nothing of it is wanted */ }
    }
    cssFetched.set(key, entry);
    cssGeneration++;
    cssDirty = true;
  }
  let patternProbe;
  function decodedImage(el, property, url) {
    try {
      const images = el.computedStyleMap().getAll(property);
      for (const image of images) {
        if (!(image instanceof el.ownerDocument.defaultView.CSSImageValue) || ST.assetKey(cssUrls(String(image))[0]) !== url) continue;
        patternProbe ||= document.createElement('canvas').getContext('2d');
        if (patternProbe.createPattern(image, 'no-repeat')) return true;
      }
    } catch (e) { /* no decoded image available */ }
    return false;
  }
  const imageProperties = ['background-image', 'mask-image', 'list-style-image', 'border-image-source', 'content'];
  function cssImages(el, pseudo = null) {
    if (!recordedElement(el) || !el.getClientRects().length) return;
    const doc = el.ownerDocument;
    const computed = doc.defaultView.getComputedStyle(el, pseudo);
    for (const prop of imageProperties) {
      const value = computed.getPropertyValue(prop);
      for (const raw of cssUrls(value, doc.baseURI)) {
        const url = ST.assetKey(raw);
        if (!url || assetState.has(url)) continue;
        if (resources.get(doc)?.has(url) || (!pseudo && decodedImage(el, prop, url))) assetLoaded(url);
        else if (!value.includes('image-set(')) assetPending.add(url);
      }
    }
  }
  function cssUse(entry, root, faces) {
    for (const r of entry.rules) {
      if (r.urls.every((url) => assetState.has(url))) continue;
      if (r.scanned.get(root) === cssGeneration && !r.urls.some(url => cssLoads.has(url))) continue;
      r.scanned.set(root, cssGeneration);
      const pseudo = r.sel.match(/::?(?:before|after)$/i)?.[0];
      const sel = pseudo ? r.sel.slice(0, -pseudo.length) : r.sel;
      let matches;
      try { matches = sel === ':host' && root.host ? [root.host] : root.querySelectorAll(sel || '*'); } catch (e) { continue; }
      for (const el of matches) {
        cssImages(el, pseudo);
        if (r.urls.every((url) => assetState.has(url))) break;
      }
    }
    for (const f of entry.faces) {
      const group = faces.get(f.key) || new Set();
      group.add(f);
      faces.set(f.key, group);
    }
  }
  function collectImage(el) {
    if (!stopCapture || !recordedElement(el)) return;
    if (el.localName === 'img') {
      if (el.complete && el.naturalWidth && el.currentSrc) assetLoaded(el.currentSrc);
      return;
    }
    const raw = el.localName === 'video' ? el.getAttribute('poster') : el.href?.baseVal || el.getAttribute('src');
    const url = ST.assetKey(raw, el.baseURI);
    if (!url || assetState.has(url)) return;
    if (resources.get(el.ownerDocument)?.has(url)) assetLoaded(url);
    else assetPending.add(url);
  }
  function textUsesFont(doc, family) {
    for (const root of pageRoots()) {
      if ((root.ownerDocument || root) !== doc) continue;
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const el = n.parentElement;
        if (!el || !n.data.trim() || !el.getClientRects().length || !recordedElement(el)) continue;
        if (doc.defaultView.getComputedStyle(el).fontFamily.split(',').some(name => cssName(name) === family)) return true;
      }
    }
    return false;
  }
  function collectFonts(doc, faces) {
    const used = new Map();
    for (const f of doc.fonts || []) {
      if (f.status !== 'loaded') continue;
      const group = faces.get(faceKey(f.family, f.weight, f.style, f.unicodeRange));
      if (!group) continue;
      for (const face of group) {
        const urls = face.urls.map(url => ST.assetKey(url)).filter(Boolean);
        if (urls.every(url => assetState.has(url) || (assetPending.has(url) && !cssLoads.has(url)))) continue;
        if (!used.has(face.family)) used.set(face.family, textUsesFont(doc, face.family));
        if (!used.get(face.family)) continue;
        const exact = urls.filter(url => resources.get(doc)?.has(url));
        if (exact.length) exact.forEach(assetLoaded);
        else if (group.size === 1 && face.single) assetLoaded(urls[0]);
        else if (urls.length) assetPending.add(urls[0]);
      }
    }
  }
  function cssScan(force) {
    if (!ST || !stopCapture || stopping || !wantAssets()) return;
    const now = Date.now();
    if (!force && (!cssDirty || now - cssScanAt < 1500)) return;
    cssScanAt = now;
    cssDirty = false;
    if (force) cssGeneration++;
    const documents = new Map();
    for (const r of pageRoots()) {
      const doc = r.ownerDocument || r;
      if (!doc.defaultView) continue;
      const faces = documents.get(doc) || new Map();
      documents.set(doc, faces);
      for (const el of r.querySelectorAll('img, image, video[poster], input[type="image"]')) collectImage(el);
      for (const el of r.querySelectorAll('[style*="url(" i]')) cssImages(el);
      let sheets = [];
      try { sheets = [...(r.styleSheets || []), ...(r.adoptedStyleSheets || [])]; } catch (e) { sheets = []; }
      for (const sheet of sheets) { const entry = cssEntryOf(sheet, r); if (entry) cssUse(entry, r, faces); }
    }
    for (const entry of cssFetched.values()) cssUse(entry, document, documents.get(document));
    for (const [doc, faces] of documents) collectFonts(doc, faces);
    cssLoads.clear();
  }

  // ---------- parts of a page the capture library does not follow ----------
  // The library runs in the extension's own world, so it does not see what the page's scripts do to objects that
  // are not nodes: a shadow root attached to an element the recording already has (a web component that is
  // defined after it was added), rules put into a stylesheet from script (CSS-in-JS), and constructed stylesheets a
  // document or a shadow root adopts. They are looked for after each change and once a second, and written as the
  // library's own events, so every reader replays them: the root through the library's change buffer (the local
  // patch syncShadow), new rules as StyleSheetRule events, adopted sheets as <style> nodes at the end of their root,
  // numbered from ADOPTED_ID so they never meet an id the library gives.
  const ADOPTED_ID = 0x40000000;
  const PARTS_WAIT_MS = 120;
  let adoptedNext = ADOPTED_ID;
  let styleEls = new Map();        // node id -> { el, texts }: a <style> and the rules the recording has of it, in order
  let cssRoots = new Map();        // owner node id (a document's root element, a shadow host) -> { root, shadow, sig, ids }
  let knownShadow = new WeakSet(); // shadow roots the recording has
  let picked = new WeakMap();      // an <img> the browser chose a candidate for -> that address
  const sheetTexts = new WeakMap(); // constructed sheet -> { n, text, serial }
  let sheetSerial = 0, passSerial = 0, partsTimer = null, inParts = false, rootsNextAt = 0, rulesNextAt = 0;
  function* pageRoots() { yield document; for (const r of cssRoots.values()) if (r.root !== document) yield r.root; }
  function resolvePoster(id, attrs) {
    if (!attrs?.poster || typeof attrs.poster !== 'string' || !ST) return;
    const absolute = ST.assetKey(attrs.poster, baseOf(capture.mirror.getNode(id)));
    if (absolute) attrs.poster = absolute;
  }
  function partsNode(n) {
    if (!n) return;
    if (n.tagName === 'video') resolvePoster(n.id, n.attributes);
    if (n.type === 0 || n.isShadowHost || (n.tagName === 'style' && n.id < ADOPTED_ID)) {
      let live = null;
      try { live = capture.mirror.getNode(n.id); } catch (e) { live = null; }
      if (live && n.type === 0) {
        let id = -1;
        try { id = live.documentElement ? capture.mirror.getId(live.documentElement) : -1; } catch (e) { id = -1; }
        if (id > 0) cssRoots.set(id, { root: live, shadow: false, sig: '', ids: [] });
      } else if (live && n.isShadowHost && live.shadowRoot) {
        knownShadow.add(live.shadowRoot);
        cssRoots.set(n.id, { root: live.shadowRoot, shadow: true, sig: '', ids: [] });
      }
      if (live && n.tagName === 'style') { cssDirty = true; styleEls.set(n.id, { el: live, texts: rulesOf(live) || [] }); }
    }
    for (const c of n.childNodes || []) partsNode(c);
  }
  // A rule as the recording keeps it. The browser gives a url() back as it was written, and one written without a
  // site ("img/a.png") means something else in the document that replays it: it is made whole here, against the
  // address the page resolves it by (the document's base: a <style> and a constructed sheet have no address of
  // their own), as the capture library does for the text it writes itself.
  const baseOf = (node) => { try { return (node && node.baseURI) || document.baseURI; } catch (e) { return location.href; } };
  function ruleText(rule, base) {
    const text = rule.cssText;
    return ST && text.indexOf('url(') >= 0 ? ST.absolutize(text, base) : text;
  }
  function rulesOf(el) {
    let rules = null;
    try { rules = el.sheet && el.sheet.cssRules; } catch (e) { rules = null; }
    if (!rules) return null;
    const out = [], base = baseOf(el);
    for (const rule of rules) out.push(ruleText(rule, base));
    return out;
  }
  function rulesOfText(text, base) {
    if (typeof text !== 'string' || text.length > 500000 || /@import/i.test(text)) return null;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      const out = [];
      for (const rule of sheet.cssRules) out.push(ruleText(rule, base));
      return out;
    } catch (e) { return null; }
  }
  // The text of a <style> changed and the recording has that change. When the library wrote the new text from the
  // sheet's rules (a text node that is the element's only child), the recording has the rules as the page has them
  // now. Otherwise it has the text as written (asWritten), and a rule a script put into the sheet after writing the
  // text, in the same task, is not in it: the rules are counted from the text, so the next look writes that rule.
  function styleRewritten(id, asWritten) {
    const s = styleEls.get(id);
    if (s) s.texts = (asWritten ? rulesOfText(s.el.textContent, baseOf(s.el)) : null) || rulesOf(s.el) || [];
  }
  function noteParts(ev) {
    if (ev.type === 2) {
      styleEls = new Map(); cssRoots = new Map(); knownShadow = new WeakSet(); picked = new WeakMap();
      partsNode(ev.data.node);
    } else if (isMutation(ev)) {
      for (const a of ev.data.adds || []) partsNode(a.node);
      for (const a of ev.data.attributes || []) resolvePoster(a.id, a.attributes);
      if (ev.data.adds?.some(a => a.node?.type === 2) || ev.data.attributes?.some(a => a.attributes && ('class' in a.attributes || 'style' in a.attributes || 'id' in a.attributes))) cssGeneration++;
      cssDirty = true;
      if (styleEls.size && !inParts) {
        const touched = new Map(); // a <style>'s node id -> the recording has its text as written
        for (const r of ev.data.removes || []) if (styleEls.has(r.parentId)) touched.set(r.parentId, true);
        for (const t of ev.data.texts || []) {
          let parent = -1;
          try { const node = capture.mirror.getNode(t.id); parent = node && node.parentNode ? capture.mirror.getId(node.parentNode) : -1; } catch (e) { parent = -1; }
          if (styleEls.has(parent)) touched.set(parent, true);
        }
        for (const a of ev.data.adds || []) {
          const s = styleEls.get(a.parentId);
          if (s) touched.set(a.parentId, !(a.node && a.node.type === 3 && s.el.childNodes.length === 1));
        }
        for (const [id, asWritten] of touched) styleRewritten(id, asWritten);
      }
      if (!inParts && partsTimer === null) partsTimer = setTimeout(checkParts, Math.max(PARTS_WAIT_MS, rootsNextAt - Date.now()));
    }
  }
  // deep: read the rules again though their count is the same (a rule's own style, or replaceSync, changes a sheet
  // without changing its count). A sheet whose text changed gets a new serial, so every root that adopts it is
  // written again.
  function sheetTextOf(sheet, deep, base) {
    let rules;
    try { rules = sheet.cssRules; } catch (e) { return { n: -1, text: '', serial: 0 }; }
    let t = sheetTexts.get(sheet);
    if (t && t.n === rules.length && !deep) return t;
    if (t && t.read === passSerial) return t; // read in this pass already (one sheet is adopted by many roots)
    let text = '';
    for (const rule of rules) text += ruleText(rule, base);
    if (t && t.text === text) { t.read = passSerial; return t; }
    t = { n: rules.length, text, serial: ++sheetSerial, read: passSerial };
    sheetTexts.set(sheet, t);
    cssEntries.delete(sheet);
    cssDirty = true;
    return t;
  }
  // The candidate the browser chose for an <img> with a srcset or inside a <picture>: only the page knows it (it
  // depends on the screen), so it is written down for the reader, with the <source>s it overrules.
  function pickScan() {
    if (!ST || !wantAssets()) return;
    const picks = [];
    for (const r of pageRoots()) {
      for (const el of r.querySelectorAll('img[srcset], picture > img')) {
        const src = el.currentSrc;
        if (!src || !el.complete || !el.naturalWidth || picked.get(el) === src || !recordedElement(el)) continue;
        let id = -1;
        try { id = capture.mirror.getId(el); } catch (e) { id = -1; }
        if (!(id > 0)) continue;
        picked.set(el, src);
        assetLoaded(src);
        const sources = [];
        if (el.parentNode && el.parentNode.localName === 'picture') for (const s of el.parentNode.children) {
          if (s.localName !== 'source') continue;
          let sid = -1;
          try { sid = capture.mirror.getId(s); } catch (e) { sid = -1; }
          if (sid > 0) sources.push(sid);
        }
        // its size as the page laid it out (a "2x" candidate is half its pixels wide), for an <img> with no size of its own
        const key = scrubUrlTyped(ST.assetKey(src) || src);
        if (key) picks.push([id, key, sources, el.naturalWidth, el.naturalHeight]);
        if (picks.length >= 2000) break;
      }
    }
    if (picks.length) { try { capture.addCustomEvent(ST.ASSET_TAG, { picks }); } catch (e) { /* capture stopped */ } }
  }
  function lateShadowRoots() {
    if (typeof capture.syncShadow !== 'function') return;
    const found = [];
    for (const r of [...pageRoots()]) {
      for (const el of r.querySelectorAll('*')) if (el.shadowRoot && !knownShadow.has(el.shadowRoot)) found.push(el);
    }
    for (const el of found) {
      let id = -1;
      try { id = capture.mirror.getId(el); } catch (e) { id = -1; }
      if (!(id > 0)) continue; // not in the recording yet: its root goes with it when it is added
      knownShadow.add(el.shadowRoot);
      cssRoots.set(id, { root: el.shadowRoot, shadow: true, sig: '', ids: [] });
      try { capture.syncShadow(el); } catch (e) { dlog('shadow.sync', { error: String(e && e.message).slice(0, 120) }); }
    }
  }
  // The look for late roots walks every element; on a very large page it is spaced so it takes at most a tenth of
  // the time (measured on a synthetic page of 40,000 elements and 635 hosts: 9 ms a look).
  function checkParts(force) {
    if (partsTimer !== null) { clearTimeout(partsTimer); partsTimer = null; }
    if (!stopCapture || stopping || !queue || inParts) return;
    inParts = true;
    try {
      const began = Date.now();
      if (force === true || began >= rootsNextAt) {
        const t0 = performance.now();
        lateShadowRoots();
        rootsNextAt = began + Math.min(5000, (performance.now() - t0) * 10);
      }
      // after the roots were written: what follows names them as parents, and events are replayed in time order
      const now = Date.now();
      // A rule count that changed is seen at once. Rules that changed with the same count are found by reading
      // every sheet again, which costs more: spaced to a twentieth of the time, at least a second apart.
      const deep = force === true || began >= rulesNextAt;
      const r0 = performance.now();
      passSerial++;
      for (const [id, s] of styleEls) {
        if (!s.el.isConnected) { styleEls.delete(id); continue; }
        let rules = null;
        try { rules = s.el.sheet && s.el.sheet.cssRules; } catch (e) { rules = null; }
        if (!rules || (!deep && rules.length === s.texts.length)) continue;
        const old = s.texts, cur = [];
        const base = baseOf(s.el);
        for (const rule of rules) cur.push(ruleText(rule, base));
        // the rules both have at the start and at the end stay; what is between them is taken out and put in
        let head = 0, tail = 0;
        const most = Math.min(old.length, cur.length);
        while (head < most && old[head] === cur[head]) head++;
        while (tail < most - head && old[old.length - 1 - tail] === cur[cur.length - 1 - tail]) tail++;
        s.texts = cur;
        const removes = [], adds = [];
        for (let i = old.length - tail - 1; i >= head; i--) removes.push({ index: i });
        for (let i = head; i < cur.length - tail; i++) adds.push({ rule: cur[i], index: i });
        if (removes.length || adds.length) { cssEntries.delete(s.el.sheet); cssDirty = true; }
        if (removes.length) onEmit({ type: 3, timestamp: now, data: { source: 8, id, removes } });
        if (adds.length) onEmit({ type: 3, timestamp: now, data: { source: 8, id, adds } });
      }
      for (const [id, r] of cssRoots) {
        const owner = r.shadow ? r.root.host : r.root.documentElement;
        if (!owner || !owner.isConnected) { if (r.root !== document) cssRoots.delete(id); continue; }
        let sheets = null;
        try { sheets = r.root.adoptedStyleSheets; } catch (e) { sheets = null; }
        if (!sheets || (!sheets.length && !r.ids.length)) continue;
        const texts = [];
        let sig = '';
        for (const sheet of sheets) { const t = sheetTextOf(sheet, deep, baseOf(owner)); sig += t.serial + ':' + t.n + ','; if (t.text) texts.push(t.text); }
        if (sig === r.sig) continue;
        r.sig = sig;
        const removes = r.ids.map((old) => ({ parentId: id, id: old, ...(r.shadow && { isShadow: true }) }));
        r.ids = [];
        const adds = texts.map((text) => {
          const node = { type: 2, tagName: 'style', attributes: { 'data-abx-adopted': '', _cssText: text }, childNodes: [], id: adoptedNext++ };
          if (r.shadow) node.isShadow = true;
          r.ids.push(node.id);
          return { parentId: id, nextId: null, node };
        });
        onEmit({ type: 3, timestamp: now, data: { source: 0, texts: [], attributes: [], removes, adds } });
      }
      if (deep) rulesNextAt = began + Math.max(1000, Math.min(10000, (performance.now() - r0) * 20));
      pickScan();
    } finally { inParts = false; }
    cssScan(force === true);
  }

  // ---------- pages that are not painted ----------
  // A document that gets no rendering updates fires no scroll event when it is scrolled from script, and a hidden
  // one has its timers throttled. An agent working in a background tab still scrolls: the position is sampled (on
  // the tick, on the page's own mutations and on the worker's ping) and written as the recorder's scroll event
  // plus a step. The page's own word for it (visibilityState) is not relied on: an agent browser can drive a tab
  // that says "visible" and is not painted. A page that is painted reports its scrolling within a frame, so a
  // position seen here on a page that says "visible" is written only if no scroll event has covered it a moment later.
  // Scrolling a page that is painted is a step only in a recording an agent started (the worker drops it for the
  // person's own recording, where scrolling was never a step): an agent that reads a page by scrolling it has done
  // something, and live in Aside its tabs are painted, so the sampler never saw them.
  const SCROLL_STEP_MS = 1500;
  const SCROLL_WAIT_MS = 250;
  let seenScroll = null, lastScrollStep = 0, sampling = false, unreported = null, lastMutationLook = 0;
  // A timer started from a timer's own callback is held back far longer in a background tab than one started from
  // any other task, so the second look is started from a task of its own.
  function lookAgain() {
    const again = () => setTimeout(() => sampleScroll(Date.now()), SCROLL_WAIT_MS);
    try {
      const hop = new MessageChannel();
      hop.port1.onmessage = () => { hop.port1.close(); again(); };
      hop.port2.postMessage(0);
    } catch (e) { again(); }
  }
  function scrollPos() {
    const el = document.scrollingElement || document.documentElement;
    return { x: Math.round(window.scrollX || (el && el.scrollLeft) || 0), y: Math.round(window.scrollY || (el && el.scrollTop) || 0) };
  }
  function sampleScroll(now) {
    if (sampling || !stopCapture || stopping || !queue) return;
    const pos = scrollPos();
    if (!seenScroll) { seenScroll = pos; return; }
    if (pos.x === seenScroll.x && pos.y === seenScroll.y) { unreported = null; return; }
    if (document.visibilityState !== 'hidden') {
      if (!unreported || unreported.x !== pos.x || unreported.y !== pos.y) {
        unreported = { x: pos.x, y: pos.y, at: now };
        lookAgain();
        return;
      }
      if (now - unreported.at < SCROLL_WAIT_MS) return;
    }
    unreported = null;
    seenScroll = pos;
    let id = -1;
    try { id = capture.mirror.getId(document); } catch (e) { id = -1; }
    if (!(id > 0)) return;
    sampling = true;
    try {
      onActivity();
      onEmit({ type: 3, data: { source: 3, id, x: pos.x, y: pos.y }, timestamp: now });
      if (now - lastScrollStep >= SCROLL_STEP_MS) {
        lastScrollStep = now;
        step({ kind: 'scroll', verb: 'Scrolled', target: 'the page', context: '', label: 'Scrolled the page' });
      }
    } finally { sampling = false; }
  }
  function stripTitle(ev) {
    function walk(node, inTitle = false) {
      if (!node) return;
      inTitle ||= node.tagName === 'title';
      if (inTitle && typeof node.textContent === 'string') node.textContent = '';
      for (const child of node.childNodes || []) walk(child, inTitle);
    }
    if (ev.type === 2) walk(ev.data?.node);
    if (!isMutation(ev)) return;
    for (const { node, parentId } of ev.data.adds || []) {
      walk(node, capture.mirror.getNode(parentId)?.localName === 'title');
    }
    for (const change of ev.data.texts || []) {
      if (capture.mirror.getNode(change.id)?.parentElement?.localName === 'title') change.value = '';
    }
  }
  // Words the person typed, shown back by the page (a greeting, a chat line, a button), leave step text before it
  // is stored: matched through the session's keyed tags, replaced by the [typed] placeholder.
  function scrubTyped(text) {
    if (typeof text !== 'string' || !text || !typedKeys.size || !ABX.detect || typeof ABX.detect.findAll !== 'function') return text;
    const ph = (ABX.detect.PLACEHOLDER && ABX.detect.PLACEHOLDER.typed) || '[typed]';
    // every member's tags apply (the union): what one recording must not keep, the shared stream does not carry
    for (const t of typedKeys.values()) {
      if (!t.h.size) continue;
      const ms = ABX.detect.findAll(text, t.opts).filter((m) => m.kind === 'typed');
      if (!ms.length) continue;
      let out = '', last = 0;
      for (const m of ms) { out += text.slice(last, m.start) + ph; last = m.end; }
      text = out + text.slice(last);
    }
    return text;
  }
  // Live previews (REVIEW 8.12): text the page shows while the person types is replaced before it is stored.
  // Fields still being typed into (not yet committed) count in every mode; in Strict, every field typed on this page.
  let liveVals = [], liveAt = 0;
  function liveValues() {
    const now = Date.now();
    if (now - liveAt < 40) return liveVals;
    liveAt = now;
    const vals = new Set();
    for (const el of strictOn ? typedEls : dirty) {
      if (!el.isConnected) { if (!dirty.has(el)) typedEls.delete(el); continue; }
      const v = isInputOrTextarea(el) ? el.value : (el.textContent || '');
      const t = String(v).trim().toLowerCase(); // whole value: a long note is matched in full
      if (t.length >= 3) vals.add(t);
    }
    liveVals = [...vals];
    return liveVals;
  }
  function scrubLive(text) {
    if ((!dirty.size && !(strictOn && typedEls.size)) || typeof text !== 'string' || !text) return text;
    const vals = liveValues();
    return vals.length ? ABX.sanitize.scrubPrefixes(text, vals) : text;
  }
  function scrubBeforeStrict(text, overflow = false) {
    let clean = scrubLive(text);
    if (ABX.detect?.redactLongTyped) {
      for (const t of typedKeys.values()) {
        if (!t.h.size && !overflow) continue;
        t.longOpts.overflow = overflow;
        clean = ABX.detect.redactLongTyped(clean, t.longOpts);
      }
    }
    return scrubTyped(clean);
  }
  function routeDuringEdit(u, at) {
    const path = u.origin + u.pathname;
    const fallback = path === settledPath ? path : u.origin + '/';
    if (at && at < editedAt) return fallback;
    const hash = /^#!?\/?[\w-]+(?:\/[\w-]+)*$/.test(u.hash) ? u.hash : '';
    const normalize = (text) => text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
    const words = (text) => normalize(text).match(/[\p{L}\p{N}]+/gu) || [];
    let decoded = u.pathname + hash;
    for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(decoded); i++) {
      try { decoded = decodeURIComponent(decoded); } catch (e) { return fallback; }
    }
    if (/%[0-9a-f]{2}/i.test(decoded)) return fallback;
    const parts = words(decoded);
    const compact = parts.join('');
    for (const el of new Set([...typedEls, ...sensitiveEls])) {
      if (!el.isConnected) {
        if (dirty.has(el) || sensitiveEls.has(el)) return fallback;
        continue;
      }
      const value = isInputOrTextarea(el) ? el.value : el.textContent;
      const tokens = words(value || '');
      const joined = tokens.join('');
      if (joined.length < 4) {
        if (dirty.has(el) || sensitiveEls.has(el)) return fallback;
        continue;
      }
      if (compact.includes(joined) || tokens.some((token) => token.length >= 4 && compact.includes(token)) ||
          parts.some((part) => part.length >= 4 && tokens.some((token) => token.startsWith(part)))) return u.origin + '/';
    }
    return path + hash;
  }
  function metadata(href = location.href, at) {
    if (P.excludedBy(href, settings)) return { url: '', title: '' };
    let u;
    try { u = new URL(href); } catch (e) { return { url: '', title: '' }; }
    if (u.origin !== location.origin) return { url: '', title: '' };
    const origin = u.origin + '/';
    if (!typedKeys.size || typedOverflow || !ABX.sanitize?.scrubEncoded) return { url: origin, title: '' };
    const strict = P.strictFor(href, settings);
    const title = u.href === location.href ? document.title : '';
    const self = strict && ABX.detect.selfIdentifiers?.([document.title, href]);
    const b = settings.blur || {};
    const scrub = (v) => ABX.sanitize.scrubEncoded(v, (t) => {
      const clean = scrubBeforeStrict(t);
      return strict ? ABX.detect.redactText(clean, { amounts: true, names: b.names !== false, terms: b.terms || [], self }) : clean;
    });
    const path = u.origin + u.pathname;
    if (sensitiveEls.size || dirty.size || Date.now() - editedAt < 5000) return { url: scrub(routeDuringEdit(u, at)), title: '' };
    settledPath = path;
    return { url: scrub(P.redactUrl(href)), title: scrub(/^https?:\/\//i.test(title) ? P.redactUrl(title) : title) };
  }
  function onMetadataRequest(msg, _sender, respond) {
    if (msg?.type !== 'abx.metadata' || !typedKeys.has(msg.sessionId) || stopping || finished) return;
    respond(metadata(msg.href, msg.at));
  }
  function step(s) {
    if (!s || !queue || stopping) return;
    for (const k of ['label', 'target', 'context']) if (typeof s[k] === 'string') {
      s[k] = ABX.sanitize.scrubEncoded(s[k], (t) => scrubBeforeStrict(t, strictOn && typedOverflow));
    }
    if (dirty.size && s.kind !== 'type') hashTyped();
    lastStepAt = Date.now();
    queue.addStep(Object.assign({ ts: lastStepAt }, s));
  }

  function tick() {
    // Fewer, larger batches: each stored record costs ~1 KB of IndexedDB overhead on disk.
    // Page hide, tab switch, Stop and a full queue still flush at once.
    const now = Date.now();
    if (queue?.unackedCount && now - lastResend >= (stopping ? FLUSH_MS : RESEND_MS)) {
      lastResend = now;
      resend();
    }
    if (!stopping) canvasUpdates?.sample(now);
    if (!stopping && !idle) checkParts();
    if (!stopping && now - lastFlush >= ((preset && preset.flushMs) || FLUSH_MS)) flush();
    if (!stopping && now - lastBeat >= (lastBlank ? BLANK_BEAT_MS : BEAT_MS)) beat(now);
    if (!stopping) sampleScroll(now);
    if (stopping || !stopCapture || !preset || !preset.idleAfterMs) return;
    try {
      if (!idle && now - lastActivity >= preset.idleAfterMs) {
        capture.freezePage();
        idle = true;
        lastTick = now;
      } else if (idle && now - lastTick >= preset.tickMs) {
        idleTick(now);
      }
    } catch (e) { /* capture stopped */ }
  }

  // Liveness for the worker's per-recording health: counts and sizes only, never content.
  function beat(now) {
    lastBeat = now;
    let vis;
    try { vis = ABX.blank && typeof ABX.blank.statsOfDocument === 'function' ? ABX.blank.statsOfDocument(document) : undefined; } catch (e) { vis = undefined; }
    try { lastBlank = !!vis && ABX.blank.classify(vis) === 'blank'; } catch (e) { lastBlank = false; }
    post({ type: 'beat', pageId, epoch, ts: now, inputAt, capturing: !!stopCapture, hidden: document.visibilityState === 'hidden', vis });
  }

  // Hand over what the page holds: changes an idle page coalesced since its last tick, and the queued batch.
  function sendWaiting(now) {
    canvasUpdates?.sample(now);
    const work = R.waitingWork({ idle: idle && !!stopCapture, changedAt: lastMutationAt, lastTick, lastFlush, now, minMs: FLUSH_MS });
    if (work.tick) { try { idleTick(now); } catch (e) { /* capture stopped */ } }
    if (work.flush) flush();
  }
  function idleTick(now) {
    capture.addCustomEvent('abx-tick', {}); // non-mutation event: flushes the coalesced mutations first
    capture.freezePage();
    lastTick = now;
  }
  // Hidden tabs get one timer wake-up a minute, so an idle page that keeps changing is also ticked from its own
  // mutations (not throttled): the 4 s cadence holds in background tabs. Only a time check runs per mutation batch.
  function onPageMutation() {
    lastMutationAt = Date.now();
    if (!stopping) {
      // a page that does not call itself hidden may still be unpainted: look there too, a few times a second at most
      const at = Date.now();
      if (document.visibilityState === 'hidden') sampleScroll(at);
      else if (at - lastMutationLook >= SCROLL_WAIT_MS) { lastMutationLook = at; sampleScroll(at); }
    }
    if (!idle || stopping || !stopCapture || !preset || !preset.tickMs) return;
    const now = Date.now();
    if (now - lastTick < preset.tickMs) return;
    try { idleTick(now); } catch (e) { return; }
    if (now - lastFlush >= ((preset && preset.flushMs) || FLUSH_MS)) flush();
  }

  // ---------- interaction + steps ----------
  function onActivity(e) {
    if (e && e.type === 'scroll' && (e.target === document || e.target === document.scrollingElement)) {
      seenScroll = scrollPos();
      if (stopCapture && Date.now() - lastScrollStep >= SCROLL_STEP_MS) {
        lastScrollStep = Date.now();
        step({ kind: 'scroll', verb: 'Scrolled', target: 'the page', context: '', label: 'Scrolled the page', agentOnly: true });
      }
    }
    lastActivity = inputAt = Date.now();
    if (canvasUpdates && ['click', 'keydown', 'input'].includes(e?.type)) canvasUpdates.request();
    // timers are throttled in hidden tabs; the idle clock of an agent's recording hears of input from the event itself
    if (inputAt - inputSignalAt >= INPUT_SIGNAL_MS && epoch && !stopping) { inputSignalAt = inputAt; post({ type: 'beat', pageId, epoch, ts: inputAt, inputAt, capturing: !!stopCapture }); }
    if (idle) {
      idle = false;
      // end throttling now: emits the coalesced mutations before the interaction is recorded
      try { capture.addCustomEvent('abx-tick', { wake: true }); } catch (e) { /* capture stopped */ }
    }
  }
  // Strict privacy: the stream's page URLs go through the detectors like the stored tab URLs (sw.js strictText),
  // with the account email in this page's title as a self identifier (x.com/<handle>).
  // URL-bearing text (hrefs, src, form actions, the page address): typed text in any encoding leaves before storage;
  // in Strict the detectors also read a decoded copy ("%40" does not hide an address).
  function scrubUrlTyped(u) {
    if (typeof u !== 'string' || !u || !ABX.sanitize || !ABX.sanitize.scrubEncoded) return u;
    if (typedOverflow) return '';
    const det = strictOn && ABX.detect && typeof ABX.detect.redactText === 'function' ? strictDetect() : null;
    return ABX.sanitize.scrubEncoded(u, (t) => { const x = scrubBeforeStrict(t); return det ? det(x) : x; });
  }
  function strictDetect() {
    const b = settings.blur || {};
    const opts = { amounts: true, names: b.names !== false, terms: b.terms || [] };
    return (t) => ABX.detect.redactText(t, opts);
  }
  function labelOpts() {
    if (!strictOn || !ABX.detect || typeof ABX.detect.redactText !== 'function') return undefined;
    const redact = strictDetect();
    return { redact: (t) => ABX.sanitize.scrubEncoded(String(t), (s) => redact(scrubBeforeStrict(s, typedOverflow))) };
  }
  const isInputOrTextarea = (el) => el?.localName === 'input' || el?.localName === 'textarea';
  const isToggleInput = (el) => el?.localName === 'input' && /^(checkbox|radio)$/.test(el.type);
  function markRegion(el) {
    if (!stopCapture || stopping || !(el instanceof Element)) return;
    let r = null;
    try { r = R.regionOf(el, { withNode: true }); if (r) rrwebRecord.addCustomEvent('abx-roi', r); } catch (e) { return; /* geometry only; never blocks a step */ }
    if (!r || !r.node) return;
    // a result appended after the action (a "Saved" banner) grows the container: record its new size once
    const node = r.node;
    setTimeout(() => {
      if (!stopCapture || stopping) return;
      try {
        const g = R.regionAgain(node);
        if (g && (Math.abs(g.h - r.h) > 8 || Math.abs(g.w - r.w) > 8 || Math.abs(g.y - r.y) > 8)) rrwebRecord.addCustomEvent('abx-roi', Object.assign(g, { grow: 1 }));
      } catch (e) { /* ignore */ }
    }, 900);
  }
  function onFocusIn(e) {
    const el = e.target;
    if (isInputOrTextarea(el) || el?.isContentEditable) markRegion(el);
  }
  const nativeEnterControl = 'button, a[href], input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], summary';
  function onClick(e) {
    markRegion(e.target);
    const t = e.target;
    if (isToggleInput(t)) return; // reported by 'change'
    if (t?.nodeType === 1) {
      const lab = t.closest('label');
      if (lab && lab.control && isToggleInput(lab.control)) return;
    }
    step(L.stepFor(t, 'click', null, labelOpts()));
  }
  function onChange(e) {
    const el = e.target;
    onCommit(e);
    if (isToggleInput(el)) step(L.stepFor(el, 'toggle', { checked: el.checked }, labelOpts()));
    else if (el?.localName === 'select') step(L.stepFor(el, 'select', null, labelOpts()));
  }
  // ---------- typed values -> keyed tags ----------
  const TEXT_TYPES = /^(?:|text|search|email|tel|url|number)$/;
  function typedField(el) {
    if (el?.localName === 'textarea') return true;
    if (el?.localName === 'input') return TEXT_TYPES.test((el.getAttribute('type') || '').toLowerCase()) && el.type !== 'password';
    return !!el?.isContentEditable;
  }
  function hasExistingSearchInput() {
    for (const el of document.querySelectorAll('input, textarea, [contenteditable]')) {
      if (!typedField(el)) continue;
      const search = el.matches('input[type="search" i], [role="searchbox"]') || el.closest('search, [role="search"]');
      if (isInputOrTextarea(el)) {
        if (el.value && (search || el.value !== el.defaultValue)) return true;
      } else if (search && el.textContent?.trim()) return true;
    }
    return false;
  }
  // What the page shows as this field's name: its labels, aria-label, aria-labelledby and placeholder. Used only to
  // decide whether the field may be hashed; never stored.
  function fieldLabelText(el) {
    const parts = [];
    try { if (el.labels) for (const l of el.labels) parts.push(l.textContent || ''); } catch (e) { /* not labelable */ }
    parts.push(el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || '', el.getAttribute('title') || '');
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    for (const id of ids) { const n = el.ownerDocument.getElementById(id); if (n) parts.push(n.textContent || ''); }
    return parts.join(' ').replace(/\s+/g, ' ').slice(0, 300);
  }
  function hashTyped() {
    if (!typedKeys.size || !queue || !ABX.detect || typeof ABX.detect.typedHashes !== 'function' || !dirty.size) return;
    editedAt = Date.now();
    const keys = [...typedKeys].filter(([, t]) => !t.overflow);
    if (!keys.length) { dirty.clear(); return; }
    const tags = [];
    for (const el of dirty) {
      const ok = ABX.detect.typedFieldAllowed({
        type: el.getAttribute('type') || (el.type || ''), autocomplete: el.getAttribute('autocomplete'), name: el.getAttribute('name'), id: el.id,
        label: fieldLabelText(el), inputmode: el.getAttribute('inputmode'), maxlength: el.getAttribute('maxlength'),
      });
      if (!ok || (el.localName === 'input' && el.type === 'password')) {
        sensitiveEls.add(el);
        continue;
      }
      const v = isInputOrTextarea(el) ? el.value : el.innerText;
      let hashed = false;
      for (const [m, t] of keys) {
        const hashes = ABX.detect.typedHashes(t.key, v);
        if (hashes.length) hashed = true;
        for (const x of hashes) if (!t.h.has(x)) { t.h.add(x); tags.push(m + ':' + x); }
      }
      if (v?.trim() && !hashed) sensitiveEls.add(el);
    }
    dirty.clear();
    if (tags.length) {
      queue.addTyped(tags);
      flush();
    }
  }
  function onCommit(e) {
    const el = e.target;
    if (el?.nodeType === 1 && dirty.size) {
      const root = el.closest('[contenteditable]') || el;
      if (e.type === 'submit' || dirty.has(root) || dirty.has(el)) hashTyped();
    }
    if (e.type === 'submit') flush(); // the page is about to go
  }

  function onInput(e) {
    const el = e.target;
    if (isToggleInput(el) || el?.localName === 'select') return;
    const key = el?.nodeType === 1 ? (el.closest('[contenteditable]') || el) : null;
    if (!key) return;
    if (typedField(el) || key.isContentEditable) {
      dirty.add(key); typedEls.add(key); liveAt = 0;
    }
    const now = Date.now();
    const prev = lastTyped.get(key) || 0;
    lastTyped.set(key, now);
    if (now - prev > 4000) step(L.stepFor(el, 'type', null, labelOpts())); // never the typed value
  }
  function onMetadataEdit(e) {
    const el = e.composedPath()[0];
    const isTypedField = typedField(el);
    const isPassword = el?.localName === 'input' && el.type === 'password';
    if (isTypedField || isPassword) omitLinkDestinations = true;
    if (isTypedField) {
      editedAt = Date.now();
      typedEls.add(el.closest('[contenteditable]') || el);
    }
    if (isPassword) sensitiveEls.add(el);
  }
  function onKey(e) {
    if (e.key === 'Enter' || e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Enter') hashTyped();
      if (e.key === 'Enter' && e.target?.closest?.(nativeEnterControl)) return;
      step(L.stepFor(e.target, 'key', { key: e.key }, labelOpts()));
    }
  }

  // ---------- lifecycle ----------
  function onFreeze() {
    flush();
    // a page going into the back/forward cache is frozen too; that is a navigation, not the tab being frozen
    if (cachedAt) return;
    post({ type: 'life', pageId, epoch, ts: Date.now(), state: 'frozen' });
  }
  function onResume() {
    if (cachedAt) return; // back from the cache: onPageShow reconnects and the worker asks for the snapshot
    post({ type: 'life', pageId, epoch, ts: Date.now(), state: 'resumed' });
    try { capture.takeFullSnapshot(true); } catch (e) { /* not recording */ }
    flush();
  }
  let visibilityTimer = null;
  function onVisibility() {
    seenScroll = scrollPos(); // what the recorder's own scroll events covered while the page was shown
    // A page also turns hidden while it unloads; that is not a tab going to the background, and nothing is added
    // to its last batch for it. The event is written once the page is still there a moment later.
    clearTimeout(visibilityTimer);
    const state = document.visibilityState;
    visibilityTimer = setTimeout(() => {
      if (!stopCapture || stopping || document.visibilityState !== state) return;
      try { capture.addCustomEvent('abx-visibility', { state }); } catch (e) { /* capture stopped */ }
    }, 400);
    flush();
  }
  function drainCapture() {
    if (!stopCapture) return;
    try { capture.addCustomEvent('abx-drain', {}); } catch (e) { /* capture stopped */ }
    canvasUpdates?.sample(Date.now(), true);
    if (wantAssets() && assetPending.size) {
      flush([...assetPending].map(url => url.slice(0, 2048)));
      assetPending.clear();
    }
    idle = false;
  }
  function onPageHide(e) {
    hashTyped();
    drainCapture();
    flush();
    if (queue?.dropped) resend(true);
    // the browser may keep this page in the back/forward cache and show it again; Chrome closes the port meanwhile
    if (e && e.persisted === true) cachedAt = Date.now();
  }
  // Back from the back/forward cache: the same document, its recorder intact, but its port was closed by the browser
  // without a disconnect event here, and no new document loads, so nothing would inject again. Connect anew and say
  // so; the worker starts a new epoch for this page, and its first batch is a fresh full snapshot (no back-fill).
  function onPageShow(e) {
    if (!e || e.persisted !== true || !cachedAt) return;
    restoredAt = { cachedAt, shownAt: Date.now() };
    cachedAt = 0;
    if (finished || stopping) return;
    const old = port;
    port = null;
    if (old) { try { old.disconnect(); } catch (err) { /* already closed */ } }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    lastBeat = 0;
    connect();
  }

  // ---------- capture ----------
  function captureSettings() {
    const snap = P.withDefaults((state && state.settings) || settings);
    return Object.assign({}, snap, {
      maskAllInputs: true, strictPrivacy: !!(settings.strictPrivacy || snap.strictPrivacy), strictSites: settings.strictSites, blur: settings.blur,
    });
  }
  function frameActions() {
    const roots = new WeakMap();
    const onLoad = ({ target }) => {
      const doc = target.contentDocument;
      if (!doc || stopping || !stopCapture || !target.isConnected) return;
      if (roots.has(doc)) {
        if (roots.get(doc) === doc.documentElement) return;
        drainCapture();
        endCapture();
        startCapture();
        return;
      }
      try { capture.takeFullSnapshot(true); } catch (e) { }
    };
    return { observer(_, view) {
      if (view === window) return () => {};
      roots.set(view.document, view.document.documentElement);
      const frame = view.frameElement;
      frame?.addEventListener('load', onLoad);
      const detach = listenForActions(view);
      const unwatch = watchResources(view); // what the frame's own document loads
      return () => { frame?.removeEventListener('load', onLoad); detach(); unwatch(); };
    } };
  }
  function trackCanvases() {
    const known = new Map();
    const maxPixels = 4096 * 4096;
    const samplePixels = 1920 * 1080;
    const maxBytes = 256 * 1024;
    let next = 0, scheduled = false, deferred = null;
    function miss(entry, why) {
      if (entry.missing) return;
      entry.missing = true;
      post({ type: 'asset-missing', pageId, url: `canvas:${pageId}:${entry.id}`, why });
    }
    function read(entry, node, budget) {
      if (!node?.isConnected || !node.ownerDocument.defaultView || node.localName !== 'canvas') return;
      const area = node.width * node.height;
      if (!area || !settings.recordCanvas || !recordedElement(node) || node.closest('[contenteditable]:not([contenteditable="false"])')) return;
      if (area > maxPixels) return miss(entry, 'canvas-pixels');
      if (area > budget.pixels && budget.used) return null;
      budget.used = true;
      budget.pixels -= area;
      let png;
      try { png = node.toDataURL('image/png'); } catch { return miss(entry, 'canvas-read'); }
      if (!png.startsWith('data:image/png;base64,')) return miss(entry, 'canvas-read');
      const hash = R.blobHash(png);
      if (hash === entry.hash) return;
      if (!entry.hash) {
        const blank = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
        blank.width = node.width;
        blank.height = node.height;
        if (blank.toDataURL() === png) { entry.hash = hash; return; }
      }
      if (png.length > budget.bytes) return png.length > maxBytes ? miss(entry, 'canvas-size') : null;
      entry.hash = hash;
      budget.bytes -= png.length;
      return png;
    }
    function visit(node, budget) {
      if (!node) return;
      if (node.tagName === 'canvas' && node.attributes && !node.attributes.rr_width) {
        const entry = { id: node.id };
        known.set(node.id, entry);
        const png = read(entry, capture.mirror.getNode(node.id), budget);
        if (png === null) miss(entry, 'canvas-budget');
        else if (png) node.attributes.rr_dataURL = png;
      }
      node.childNodes?.forEach(child => visit(child, budget));
    }
    function observe(event) {
      const budget = { pixels: maxPixels, bytes: 8 * 1024 * 1024 };
      if (event.type === 2) {
        known.clear();
        visit(event.data.node, budget);
      } else if (isMutation(event)) {
        for (const { id } of event.data.removes || []) known.delete(id);
        for (const { node } of event.data.adds || []) visit(node, budget);
      }
    }
    function cancel() {
      if (deferred !== null) clearTimeout(deferred);
      deferred = null;
    }
    function sample(now, final = false) {
      if (!stopCapture || stopping || !known.size || !settings.recordCanvas) return;
      if (P.excludedBy(location.href, settings)) return;
      if (!final && now < next) {
        if (deferred === null) deferred = setTimeout(() => {
          deferred = null;
          sample(Date.now());
        }, next - now + 1);
        return;
      }
      cancel();
      next = now + FLUSH_MS;
      const attributes = [];
      const budget = { pixels: samplePixels, bytes: maxBytes };
      let left = Math.min(known.size, 64);
      for (const [id, entry] of known) {
        if (!left-- || budget.pixels <= 0) break;
        const node = capture.mirror.getNode(id);
        if (!node?.isConnected) { known.delete(id); continue; }
        const png = read(entry, node, budget);
        if (png === null) break;
        known.delete(id);
        known.set(id, entry);
        if (png) attributes.push({ id, attributes: { rr_dataURL: png } });
      }
      if (attributes.length) onEmit({ type: 3, timestamp: now, data: { source: 0, attributes, adds: [], removes: [], texts: [] } });
    }
    function request() {
      if (!known.size) return;
      if (scheduled || deferred !== null) return;
      scheduled = true;
      const hop = new MessageChannel();
      hop.port1.onmessage = () => {
        hop.port1.close();
        scheduled = false;
        if (canvasUpdates?.sample === sample) sample(Date.now());
      };
      hop.port2.postMessage(0);
      hop.port2.close();
    }
    return { observe, sample, request, cancel };
  }
  // The capture library keeps each node's id on the node itself and counts from 1 every time it is injected. In a
  // document an earlier recorder already numbered, those old ids would be mixed with the new ones (two nodes with
  // one id, and a replay that puts changes on the wrong node), so this recorder's first capture forgets them. The
  // earlier recorder is no longer capturing: a new one starts only after it has stopped. Same-origin frames and
  // open shadow trees are part of the snapshot, so they are walked too.
  let numbered = false;
  function forgetNodeIds(root) {
    const todo = [root];
    while (todo.length) {
      const n = todo.pop();
      if (n.__sn) delete n.__sn;
      if (n.shadowRoot) todo.push(n.shadowRoot);
      if (n.localName === 'iframe') { try { if (n.contentDocument) todo.push(n.contentDocument); } catch (e) { /* another origin */ } }
      for (let c = n.firstChild; c; c = c.nextSibling) todo.push(c);
    }
  }
  function hasOpeningBody() {
    if (!document.body) return false;
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let heading = false, body = false;
    for (let i = 0, node; i < 128 && (node = walk.nextNode()); i++) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const el = node.parentElement;
      if (!el?.matches('h1,h2,h3,p,li,td') ||
          el.closest('[hidden],[inert],[aria-hidden="true"],[aria-busy="true"],[role="status"],[role="progressbar"],[contenteditable]')) continue;
      if (!el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) continue;
      const length = node.substringData(0, 128).trim().length;
      if (el.matches('h1,h2,h3')) heading ||= length > 0;
      else body ||= length >= 24;
      if (heading && body) return true;
    }
    return false;
  }
  function documentReady(event) {
    if (event && document.readyState === 'loading') return;
    document.removeEventListener('readystatechange', documentReady);
    waitingForDocument = false;
    if (!stopCapture) return startCapture(true);
    if (!stopping && !finished) {
      try { capture.takeFullSnapshot(true); } catch (e) { }
    }
  }
  function startCapture(allowParsing = false, taskOpening = false) {
    if (!epoch || stopping || finished || stopCapture) return;
    const s = captureSettings();
    strictOn = !!(s.strictPrivacy || P.strictFor(location.href, s));
    if (document.readyState === 'loading' && allowParsing !== true) {
      waitingForDocument = true;
      document.addEventListener('readystatechange', documentReady);
      if (!taskOpening || !hasOpeningBody()) return;
      allowParsing = true;
    }
    if (!numbered) {
      numbered = true;
      if (document.__sn) forgetNodeIds(document);
    }
    const detect = ABX.detect && typeof ABX.detect.redactText === 'function' ? ABX.detect : null;
    const cfg = R.captureConfig(s, { strict: strictOn, detect });
    // Strict: text the person typed and the page shows back is replaced at capture too
    const base = cfg.record.maskTextFn;
    const strictRedact = base ? (t) => base(scrubBeforeStrict(t, typedOverflow)) : (t) => String(t).replace(/\S/g, '*');
    if (base) cfg.record.maskTextFn = strictRedact;
    sanitizer = ABX.sanitize && typeof ABX.sanitize.createSanitizer === 'function'
      ? ABX.sanitize.createSanitizer({
        strict: strictOn, redactText: strictRedact, scrubText: scrubLive, scrubUrl: scrubUrlTyped,
        scrubLinkText: (t) => scrubBeforeStrict(t, typedOverflow),
      })
      : null;
    preset = cfg.preset;
    idle = false;
    lastActivity = Date.now();
    const plugins = s.recordIframes ? [frameActions()] : [];
    assetBlock = ['.rr-block', cfg.record.blockSelector].filter(Boolean).join(',');
    if (!resourceWatch) resourceWatch = watchResources(window);
    canvasUpdates = s.recordCanvas ? trackCanvases() : null;
    stopCapture = capture(Object.assign({ emit: onEmit }, cfg.record, { recordCanvas: false, plugins, allowParsing: allowParsing === true })) || null;
    if (stopCapture) checkParts(true);
    // the full snapshot just taken holds the position the page is at: a scroll made before the first look counts from here
    seenScroll = scrollPos();
    unreported = null;
    if (stopCapture && preset.tickMs && !wakeObserver) {
      wakeObserver = new MutationObserver(onPageMutation);
      wakeObserver.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
    }
  }
  function endCapture() {
    waitingForDocument = false;
    document.removeEventListener('readystatechange', documentReady);
    canvasUpdates?.cancel();
    canvasUpdates = null;
    if (wakeObserver) { wakeObserver.disconnect(); wakeObserver = null; }
    if (partsTimer !== null) { clearTimeout(partsTimer); partsTimer = null; }
    if (!stopCapture) return;
    try { stopCapture(); } catch (e) { /* ignore */ }
    stopCapture = null;
    idle = false;
  }

  function onStorage(changes, area) {
    if (area !== 'local') return;
    if (changes[P.SETTINGS_KEY] && !stopping) {
      settings = P.withDefaults(changes[P.SETTINGS_KEY].newValue);
      if (P.excludedBy(location.href, settings)) return stop(true);
      const s = captureSettings();
      const strict = !!(s.strictPrivacy || P.strictFor(location.href, s));
      if (strict !== strictOn) {
        flush();
        endCapture();
        startCapture(); // new full snapshot with the new privacy options
      }
    }
  }

  const docEvents = [['change', onChange], ['input', onInput], ['keydown', onKey], ['focusin', onFocusIn], ['focusout', onCommit], ['submit', onCommit]];
  function listenForActions(view) {
    const controller = new AbortController();
    const opts = { capture: true, signal: controller.signal };
    view.addEventListener('beforeinput', onMetadataEdit, opts);
    view.addEventListener('input', onMetadataEdit, opts);
    for (const [t, f] of docEvents) view.document.addEventListener(t, f, opts);
    for (const t of ACTIVITY) view.addEventListener(t, onActivity, { ...opts, passive: true });
    view.addEventListener('click', onClick, opts);
    return () => controller.abort();
  }
  let stopActions;
  function addListeners() {
    stopActions = listenForActions(window);
    window.addEventListener('beforeunload', onPageHide, true);
    document.addEventListener('freeze', onFreeze);
    document.addEventListener('resume', onResume);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    chrome.storage.onChanged.addListener(onStorage);
    chrome.runtime.onMessage.addListener(onMetadataRequest);
  }
  function removeListeners() {
    stopActions?.();
    window.removeEventListener('beforeunload', onPageHide, true);
    document.removeEventListener('freeze', onFreeze);
    document.removeEventListener('resume', onResume);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    try { chrome.storage.onChanged.removeListener(onStorage); } catch (e) { /* context gone */ }
    try { chrome.runtime.onMessage.removeListener(onMetadataRequest); } catch (e) { /* context gone */ }
  }

  // Stop capturing at once; keep the port only until every batch is acked (or DRAIN_MS).
  function stop(discard) {
    if (stopping) return;
    discard ||= !!P.excludedBy(location.href, settings);
    if (!discard) { hashTyped(); drainCapture(); }
    stopping = true;
    endCapture();
    if (!discard) flush();
    if (!discard && queue?.dropped) resend(true);
    removeListeners();
    if (window.__abxActive === token) window.__abxActive = null; // a new recording may inject a fresh instance
    if (discard || !queue || !queue.unackedCount) return finish();
    lastResend = Date.now();
    setTimeout(finish, DRAIN_MS);
  }
  function finish() {
    if (finished) return;
    finished = true;
    if (!stopping) { stopping = true; endCapture(); removeListeners(); }
    if (timer) clearInterval(timer);
    timer = null;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (unhookErrors) { unhookErrors(); unhookErrors = null; }
    if (resourceWatch) { resourceWatch(); resourceWatch = null; }
    if (port) { try { port.disconnect(); } catch (e) { /* ignore */ } }
    port = null;
    queue = null;
    if (window.__abxActive === token) window.__abxActive = null;
  }

  async function boot() {
    const r = await chrome.storage.local.get(P.SETTINGS_KEY);
    settings = P.withDefaults(r[P.SETTINGS_KEY]);
    if (P.excludedBy(location.href, settings)) {
      finished = true;
      if (window.__abxActive === token) window.__abxActive = null;
      return;
    }
    pageId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    queue = R.createQueue();
    if (D) unhookErrors = D.hookErrors(window, dlog, (f) => f.startsWith(chrome.runtime.getURL('')));
    connect();
    addListeners();
    // Nothing is captured until the service worker has named this document's recordings: their keys and tags come
    // with it, so typed text in this page's address (a search submitted by GET) and, in Strict, in its text is
    // recognised from the first event. A page no recording claims is told to stop, or stops itself.
    if (!epoch) {
      await new Promise((res) => { membersReady = res; setTimeout(res, MEMBERS_WAIT_MS); });
      membersReady = null;
    }
    if (finished || stopping) return;
    if (!epoch) return finish();
    startCapture(false, state.taskOpening);
    // the worker counts a blank page from the first heartbeat that says so: say it once the document has loaded,
    // and while it stays blank say it often, so a page that fills in late is not called blank for a whole interval
    if (document.readyState === 'complete') beat(Date.now());
    else {
      lastBeat = Date.now();
      window.addEventListener('load', () => { if (!finished && !stopping) beat(Date.now()); }, { once: true });
    }
    timer = setInterval(tick, FLUSH_MS);
  }
  boot().catch(() => { if (window.__abxActive === token) window.__abxActive = null; });
})();
