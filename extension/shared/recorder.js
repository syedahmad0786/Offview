// Capture-side helpers shared by the content script, the service worker, db.js and node:test.
// Classic script (no imports): exposes globalThis.ABX.rec.
//  - hash53 / blobHash: fast sync string hash for content-addressed blobs
//  - encodeEvents: stringify a batch once, replacing large strings by "\u0000abx:<hash>" references
//  - resolveJson: put the blob text back into a stored JSON string (read path)
//  - createQueue: per-page send queue (seq, ack, resend, 32 MB bound with a gap step)
//  - createFieldWatch: which form fields hold another value than the recording shows
//  - createScrollSampler: when each scrolled panel of a page is written, under one limit for all of them
//  - PRESETS / captureConfig: quality presets and the capture options derived from settings
(function (root) {
  'use strict';

  const BLOB_PREFIX = '\u0000abx:';
  const BLOB_MIN = 2048;     // any string this long or longer becomes a blob
  const CSS_MIN = 64;        // inlined stylesheet text (_cssText) becomes a blob from this length
  const REF_RE = /"\\u0000abx:([0-9a-z-]+)"/g;

  // cyrb53: 53-bit string hash, fast and synchronous.
  function hash53(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0, ch; i < str.length; i++) {
      ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
  }
  const blobHash = (s) => hash53(s).toString(36) + '-' + s.length.toString(36);

  const isBlobCandidate = (key, v) => typeof v === 'string' && (v.length >= BLOB_MIN || (key === '_cssText' && v.length >= CSS_MIN) || (key === '_data' && v.startsWith('data:')));

  // Full snapshots (type 2), DOM mutations (type 3, source 0) and stored stylesheet text ('abx-style',
  // shared/styles.js) carry the big strings; other events are stringified without a replacer. 'sent' is the per-page set of hashes already sent.
  function encodeEvents(events, sent) {
    const blobs = [];
    let full = 0;
    const replacer = (k, v) => {
      if (!isBlobCandidate(k, v)) return v;
      const h = blobHash(v);
      if (!sent.has(h)) { sent.add(h); blobs.push({ hash: h, text: v }); }
      return BLOB_PREFIX + h;
    };
    const parts = new Array(events.length);
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e && e.type === 2) full++;
      const big = e && (e.type === 2 || (e.type === 3 && e.data && e.data.source === 0) || (e.type === 5 && e.data && (e.data.tag === 'abx-style' || e.data.tag === 'abx-asset')));
      parts[i] = big ? JSON.stringify(e, replacer) : JSON.stringify(e);
    }
    return { json: '[' + parts.join(',') + ']', blobs, full };
  }

  function refsIn(json) {
    const out = new Set();
    for (const m of String(json).matchAll(REF_RE)) out.add(m[1]);
    return [...out];
  }

  // getText(hash) -> string | undefined. Unknown references are left in place.
  function resolveJson(json, getText) {
    if (json.indexOf('\\u0000abx:') < 0) return json;
    return json.replace(REF_RE, (whole, h) => {
      const t = getText(h);
      return typeof t === 'string' ? JSON.stringify(t) : whole;
    });
  }

  // Per-page send queue. The content script pushes events and steps, builds a batch every second
  // (or at 200 events), keeps every batch until the SW acks it, resends all unacked batches after a
  // reconnect. Over maxBytes the oldest event payloads become gap retries under their original batch keys.
  function createQueue(opts) {
    const o = Object.assign({ maxBytes: 32 * 1024 * 1024, maxEvents: 200, now: () => Date.now() }, opts || {});
    let seq = 0;
    let events = [];
    let steps = [];
    let typed = [];            // keyed tags of typed values (never the values), see detect.typedHashes
    const sent = new Set();
    const unacked = [];
    let bytes = 0;
    const retries = new Map();
    let needSnapshot = false;
    let recovering = false;
    let dropped = 0;

    const sizeOf = (msg) => {
      let n = msg.json.length + 256;
      for (const b of msg.blobs) n += b.text.length + 32;
      for (const s of msg.steps) n += 160 + String(s.label || '').length;
      if (msg.typed) n += msg.typed.length * 16;
      return n;
    };

    function dropOldest() {
      const d = unacked.shift();
      bytes -= d.size;
      if (d.msg.n) {
        dropped++;
        const { seq, t0, t1, n, steps, checkpoint, ...rest } = d.msg;
        const gap = { kind: 'gap', ts: t0, verb: 'Recording gap', target: '', context: '',
          label: 'Recording gap (' + Math.max(1, Math.round((t1 - t0) / 1000)) + ' s)', from: t0, to: t1, n, fromSeq: seq, toSeq: seq };
        d.msg = { ...rest, type: 'gap', fromSeq: seq, t0, t1, n: 0, full: 0, json: '[]', steps: [gap, ...steps] };
        d.size = sizeOf(d.msg);
        needSnapshot = true;
      }
      retries.set(d.seq, d);
      bytes += d.size;
    }

    return {
      push(ev) { events.push(ev); return ev.type !== 4 && events.length >= o.maxEvents; },
      addStep(step) { steps.push(step); },
      addTyped(tags) { for (const t of tags || []) typed.push(t); },
      get buffered() { return events.length + steps.length; },
      get unackedCount() { return unacked.length + retries.size; },
      get unackedBytes() { return bytes; },
      get nextSeq() { return seq; },
      get dropped() { return dropped; },
      get sentBlobs() { return sent; },
      // Build the next batch from the buffer. meta: { sessionId, pageId, url, title }.
      build(meta) {
        if (!events.length && !steps.length && !typed.length && !meta?.unconfirmed?.length) return null;
        const evs = events;
        const sts = steps;
        const tys = typed;
        events = [];
        steps = [];
        typed = [];
        const enc = encodeEvents(evs, sent);
        const now = o.now();
        const t0 = evs.length ? evs[0].timestamp : (sts.length ? sts[0].ts : now);
        const t1 = evs.length ? evs[evs.length - 1].timestamp : (sts.length ? sts[sts.length - 1].ts : now);
        const msg = Object.assign({ type: 'batch' }, meta, {
          seq: seq++, t0, t1, n: evs.length, full: enc.full, json: enc.json, steps: sts, blobs: enc.blobs,
        });
        if (enc.full) msg.checkpoint = evs.find((e) => e.type === 2).timestamp;
        if (tys.length) msg.typed = tys;
        const size = sizeOf(msg);
        unacked.push({ seq: msg.seq, msg, size });
        bytes += size;
        while (bytes > o.maxBytes && unacked.length > 1) dropOldest();
        if (enc.full) needSnapshot = false;
        return msg;
      },
      ack(s) {
        const retry = retries.get(s);
        if (retry) {
          bytes -= retry.size;
          retries.delete(s);
          if (!retries.size) recovering = false;
          return true;
        }
        const i = unacked.findIndex((u) => u.seq === s);
        if (i < 0) return false;
        bytes -= unacked[i].size;
        unacked.splice(i, 1);
        return true;
      },
      pendingMessages() { return [...retries.values(), ...unacked].map((u) => u.msg); },
      takeSnapshotRequest() {
        if (!needSnapshot || recovering) return false;
        needSnapshot = false;
        recovering = retries.size > 0;
        return true;
      },
    };
  }

  // Quality presets. Times in ms; idleAfterMs 0 = no idle throttling.
  // Frames of these other sites only, by the start of their address: a page must not be able to hide a frame of its own.
  const framesOf = (...sites) => sites.flatMap((s) => ['https:', 'http:', ''].map((p) => 'iframe[src^="' + p + '//' + s + '"]'));
  const PLAYERS = ['video', 'audio', ...framesOf('www.youtube.com/embed/', 'www.youtube-nocookie.com/embed/', 'player.vimeo.com/')];
  const ADS = framesOf('googleads.g.doubleclick.net/', 'securepubads.g.doubleclick.net/', 'ad.doubleclick.net/');
  const PRESETS = Object.freeze({
    lite: Object.freeze({ mousemove: 150, scroll: 300, idleAfterMs: 3000, tickMs: 8000, flushMs: 6000, checkoutMs: 20 * 60000, block: PLAYERS.concat(ADS), slimDOM: 'all' }),
    balanced: Object.freeze({ mousemove: 100, scroll: 200, idleAfterMs: 5000, tickMs: 4000, flushMs: 3000, checkoutMs: 15 * 60000, block: PLAYERS.slice(), slimDOM: 'all' }),
    full: Object.freeze({ mousemove: 50, scroll: 100, idleAfterMs: 0, tickMs: 0, flushMs: 1000, checkoutMs: 10 * 60000, block: [], slimDOM: { script: true, comment: true } }),
  });

  // What a page hands over when the worker asks (it asks every few seconds; a hidden page's own timers may run once a
  // minute): a tick when an idle page changed since its last one (the capture library holds such changes until a
  // tick), and the batch when the last one left at least minMs ago (the batch may be empty, and then nothing is sent).
  function waitingWork({ idle, changedAt, lastTick, lastFlush, now, minMs }) {
    return { tick: !!idle && changedAt > lastTick, flush: now - lastFlush >= minMs };
  }

  // settings: abxSettings (withDefaults applied). ctx: { strict, detect } where detect is ABX.detect or null.
  // Returns { preset, record } where record is the capture options without 'emit'.
  const EDITABLE = '[contenteditable]:not([contenteditable="false"])';

  function captureConfig(settings, ctx) {
    const s = settings || {};
    const c = ctx || {};
    const preset = PRESETS[s.quality] || PRESETS.balanced;
    const block = preset.block.slice();
    if (s.recordIframes === false) block.push('iframe');
    // The capture library leaves out, masks or ignores elements with a class of its own naming. A page could give itself
    // that class, so each capture uses a name no page can know, and nothing is ever given it.
    const nobody = 'off-' + [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(36)).join('');
    const record = {
      blockClass: nobody,
      ignoreClass: nobody,
      maskTextClass: nobody,
      sampling: { mousemove: preset.mousemove, scroll: preset.scroll, ...(c.strict && { input: 'last' }) },
      checkoutEveryNms: preset.checkoutMs,
      slimDOMOptions: preset.slimDOM,
      inlineStylesheet: true,
      inlineImages: false,
      collectFonts: false,
      recordCanvas: !!s.recordCanvas,
      maskAllInputs: !!c.strict,
      maskInputOptions: { password: true },
    };
    if (c.strict) {
      const blur = s.blur || {};
      const opts = { amounts: true, names: blur.names !== false, terms: Array.isArray(blur.terms) ? blur.terms : [] };
      const detect = c.detect && typeof c.detect.redactText === 'function' ? c.detect : null;
      record.maskTextSelector = '*';
      block.push(EDITABLE);
      // without the detectors every text character is masked (the capture library's default)
      if (detect) record.maskTextFn = (text) => detect.redactText(text, opts);
    }
    if (block.length) record.blockSelector = block.join(', ');
    return { preset, record };
  }

  // Form fields whose value, tick or choice the page's own script sets. The recorder runs in a script world of its own, where the
  // page's assignments to .value or .checked fire no event and reach no setter, so the values are read back and compared with
  // what the recording shows. touch() marks a field someone typed into: those are compared at every look. All others
  // wait until the time a whole pass took has been repaid (at most a twentieth of the time, never more often than
  // every FIELDS_MIN_MS, unless an action asks for a look), so a page with thousands of fields stays cheap.
  const FIELDS_MIN_MS = 900;
  const TOGGLE = /^(?:checkbox|radio)$/;
  // a list with several choices is left out: the capture library's input event holds one
  const NOT_FOLLOWED = /^(?:button|file|hidden|image|reset|select-multiple|submit)$/;
  const isToggle = (el) => el.localName === 'input' && TOGGLE.test(el.type);
  // An input event names a choice by its value, which the replay gives to the first option that has it. Where the
  // chosen option is a later one with the same value and nothing says the replay shows another value, it is left alone.
  const sharesValue = (el) => el.localName === 'select' && [...el.options].findIndex((o) => o.value === el.value) !== el.selectedIndex;
  const stateOf = (el) => (isToggle(el) ? el.checked : el.value);
  function createFieldWatch(opts) {
    const clock = (opts && opts.clock) || (() => performance.now());
    let shown = new Map(); // field -> the value (a tick: true or false) the recording shows, undefined when that is not known
    const touched = new Set();
    let allAt = 0, repaidAt = 0;
    return {
      get size() { return shown.size; },
      has(el) { return shown.has(el); },
      reset() { shown = new Map(); allAt = repaidAt = 0; },
      note(el, value) { if (!NOT_FOLLOWED.test(el.type)) shown.set(el, value); },
      sync(el) { if (shown.has(el)) shown.set(el, stateOf(el)); },
      touch(el) { if (shown.has(el)) touched.add(el); },
      // [field, what an input event says of it] for every field looked at that shows something else in the recording
      changed(all, action) {
        const began = clock();
        const whole = all === true || began >= (action ? repaidAt : allAt);
        const out = [];
        for (const el of whole ? shown.keys() : touched) {
          if (!el.isConnected || !shown.has(el)) { shown.delete(el); touched.delete(el); continue; }
          if (el.type === 'password' || NOT_FOLLOWED.test(el.type)) continue; // the type may have changed since it was noted
          const state = stateOf(el);
          if (state === shown.get(el)) continue;
          if (shown.get(el) === undefined && sharesValue(el)) shown.set(el, state);
          else out.push([el, { text: typeof state === 'string' ? state : el.value, isChecked: state === true }]);
        }
        if (whole) { const end = clock(); repaidAt = end + (end - began) * 20; allAt = Math.max(end + FIELDS_MIN_MS, repaidAt); }
        return out;
      },
    };
  }

  // One limit for all panels of a document and the page itself: every waitMs the panel that scrolled last is written.
  // A panel that has come to rest since is written then too, so each one's final position is kept while a page that
  // scrolls many panels without pause still adds one event every waitMs. write(panel) reads the position itself.
  function createScrollSampler({ waitMs, write, now = () => Date.now(), later = setTimeout, cancel = clearTimeout }) {
    const waiting = new Map(); // panel -> when it scrolled last, the latest at the end
    let writtenAt = -Infinity, timer = null;
    function look() {
      timer = null;
      const t = now(), due = [];
      let left = waiting.size;
      for (const [panel, at] of waiting) if (!--left || t - at >= waitMs / 2) due.push(panel);
      writtenAt = t;
      for (const panel of due) { waiting.delete(panel); write(panel); }
      if (waiting.size) timer = later(look, waitMs);
    }
    return {
      scrolled(panel) {
        const t = now();
        waiting.delete(panel);
        waiting.set(panel, t);
        if (timer !== null) return;
        if (t - writtenAt >= waitMs || t < writtenAt) look();
        else timer = later(look, waitMs - (t - writtenAt));
      },
      // what still waits is written now
      flush() {
        const due = [...waiting.keys()];
        waiting.clear();
        for (const panel of due) write(panel);
      },
      stop() { if (timer !== null) cancel(timer); timer = null; waiting.clear(); },
    };
  }

  // Region of interest for the replay camera: the nearest meaningful container of an action's target (never the
  // target itself)
  // (form, dialog, card, table, landmark, or any boxed element), in viewport px. Geometry only, never content.
  // A small container gives way to a boxed parent of similar size (a form inside its card), or to any parent
  // while it is too small to frame on its own.
  const SEMANTIC = /^(FORM|DIALOG|TABLE|FIELDSET|ARTICLE|SECTION|ASIDE|NAV|MAIN|HEADER|FOOTER|UL|OL)$/;
  const ROLES = /^(dialog|alertdialog|form|region|navigation|main|complementary|grid|table|listbox|menu|toolbar|tabpanel)$/;
  function boxed(n, view) {
    const cs = view.getComputedStyle(n);
    if (cs.boxShadow && cs.boxShadow !== 'none') return true;
    const bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderLeftWidth);
    if (bw > 0 && !/rgba\(.*,\s*0\)|transparent/.test(cs.borderTopColor)) return true;
    return parseFloat(cs.borderTopLeftRadius) > 0 && !/rgba\(.*,\s*0\)|transparent/.test(cs.backgroundColor);
  }
  function regionOf(target, opts) {
    const o = opts || {};
    const view = o.view || globalThis;
    const doc = (target && target.ownerDocument) || view.document;
    const vw = o.vw || view.innerWidth, vh = o.vh || view.innerHeight;
    const maxArea = 0.85 * vw * vh, smallArea = 0.05 * vw * vh;
    const cands = [];
    for (let n = target && target.parentElement; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
      const r = n.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > maxArea) break;
      if (r.width < 120 || r.height < 48) continue;
      const role = n.getAttribute('role') || '';
      if (SEMANTIC.test(n.tagName) || ROLES.test(role)) cands.push({ r, n, area, boxed: boxed(n, view) });
      else if (boxed(n, view)) cands.push({ r, n, area, boxed: true });
    }
    if (!cands.length) return null;
    let i = 0;
    while (i + 1 < cands.length && (cands[i].area < smallArea || (cands[i + 1].boxed && !cands[i].boxed && cands[i + 1].area <= 1.6 * cands[i].area))) i++;
    const rect = clipRect(cands[i].r, vw, vh);
    if (!rect) return null;
    if (o.withNode) Object.defineProperty(rect, 'node', { value: cands[i].n, enumerable: false });
    return rect;
  }
  function clipRect(r, vw, vh) {
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    const x1 = Math.min(vw, r.right), y1 = Math.min(vh, r.bottom);
    if (x1 - x < 8 || y1 - y < 8) return null;
    return { x: Math.round(x), y: Math.round(y), w: Math.round(x1 - x), h: Math.round(y1 - y) };
  }
  // The same container's rectangle again (it may have grown after the action), or null if it is gone.
  function regionAgain(node, view) {
    const v = view || globalThis;
    if (!node || !node.isConnected) return null;
    return clipRect(node.getBoundingClientRect(), v.innerWidth, v.innerHeight);
  }

  const api = { BLOB_PREFIX, BLOB_MIN, CSS_MIN, hash53, blobHash, encodeEvents, refsIn, resolveJson, createQueue, createFieldWatch, createScrollSampler, PRESETS, captureConfig, regionOf, regionAgain, waitingWork };
  root.ABX = root.ABX || {};
  root.ABX.rec = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
