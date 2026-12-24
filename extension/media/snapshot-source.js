// Frame source v2 for agent media: the real page layout instead of text rows.
// The recorded lane is replayed in a hidden, offline frame of the media page with the same replayer and mask rules
// Studio uses, scanned by the Studio privacy scanner (stage/blur.js), serialised by core/dom-snapshot.js into one
// self-contained SVG (bars where text was marked, no URL that loads, no script), decoded in the background
// renderer's sandboxed decoder page, and read back through a random mark before it is used. Nothing here paints a window or captures a screen, so it runs in the offscreen
// document and in the inactive-tab fallback alike.
//
// Stricter than a person's export, as the text-row source was: names are always scanned, typed-text matching is
// strict, URLs in page text are barred, inline raster images are left out while blur is on, and a site the person keeps private is not
// replayed at all. Companies are always scanned; prices and amounts follow the recording's blur choice from Studio
// (core/studio-page.js agentAmounts), as the agent's step text and video do.
// A frame that cannot be staged, scanned, serialised, decoded or verified is reported as omitted, never shown.
import '../shared/privacy.js';
import '../shared/detect.js';
import { createSnapshotter, inlineFontFaces, SnapshotError } from '../core/dom-snapshot.js';
import { createBlur } from '../stage/blur.js';
import { defaultCreateReplayer } from '../stage/stage.js';
import { picturesIn } from '../stage/replay-scroll.js';
import { recordedCanvasPng } from '../stage/replay-canvas.js';
import { applyReplayPolicy } from '../stage/replay-policy.js';
import { EV, MI, SRC, buildReplayStage, frameScan, hasPlace, upperBound, urlAt } from '../core/session.js';
import { deadline } from './deadline.js';
import { omitted } from './omissions.js';

const WINDOW_MS = 120_000;
const KEEP = 2;            // replayed pages held at once (each is a whole document)
const MARK = 32, CELL = MARK / 4;
const SIDE_MAX = 4096;
const LIMITS = { readMs: 30_000, stageMs: 3000, scanMs: 10_000, decodeMs: 8000, setupMs: 5000, againMs: 30_000 };
// Marked elements (avatars, name fields, click-to-blur) get the export's look, not the viewer's softer one.
const HARD_CSS = '::highlight(abx-blur){color:transparent !important;text-shadow:none !important;background-color:#D8D1C4 !important}\n' +
  '[data-abx-blur="text"],[data-abx-blur="text"] *{color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:none !important;background-color:#D8D1C4 !important;border-radius:3px}\n' +
  '[data-abx-blur]:not([data-abx-blur="text"]){filter:blur(18px) !important}';
const URL_TEXT = /(?:\b[a-z][-a-z0-9+.]*:\/\/|\b(?:mailto|data|javascript|blob|file):|\/\/(?=\w)|\bwww\.)[^\s<>"'`]+|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+(?=[:/?#])[^ \t\r\n<>"'`]*/giu;
// A picture the page carried inside itself, or that was saved with it (a PNG, JPEG, GIF or WebP), is content no detector
// has read: with blur on it is left out of agent pictures, as it was from the text rows. Vector icons and gradients
// stay. Without blur the pictures show, as in every other export, except what the person hid by hand.
const RASTER = /data:image\/(?!svg\+xml)[a-z0-9.+-]+[;,][^"')\s&\\]*/gi;
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const PAUSED = /(?:^|\s)rrweb-paused(?=\s|$)/g;

const finite = (n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000;
const task = () => new Promise((resolve) => { const c = new MessageChannel(); c.port1.onmessage = () => resolve(); c.port2.postMessage(0); });

function dataUrl(svg) {
  // A data URL keeps the canvas readable. Only the characters a URL would drop or read as syntax are escaped.
  return 'data:image/svg+xml;charset=utf-8,' + svg.replace(/[%#\t\n\r]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).padStart(2, '0'));
}

// Where a picture's markup becomes pixels. Chromium keeps each decoded SVG image, a small document of its own, until
// a full garbage collection a page cannot ask for. The background renderer's decoder page (decoder.html: sandboxed,
// no extension API, storage or network, a process of its own) is replaced every few dozen pictures, which gives that
// memory back; where it does not start, pictures are decoded in this page.
const DECODER = { pictures: 32, chars: 64e6 };
function sandboxDecoder() {
  let frame = null, port = null, ready = null, pictures = 0, chars = 0, serial = 0, pending = null;
  const close = () => {
    try { port?.close(); } catch { /* */ }
    frame?.remove();
    pending?.({ error: true });
    frame = port = ready = pending = null;
    pictures = chars = 0;
  };
  const open = () => new Promise((resolve) => {
    const f = frame = document.createElement('iframe');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.inert = true;
    f.style.cssText = 'position:fixed;left:0;top:0;z-index:-1;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
    f.onload = () => {
      if (frame !== f) return;
      const channel = new MessageChannel();
      channel.port1.onmessage = (e) => {
        if (frame !== f) { e.data?.bitmap?.close(); return; }
        if (e.data?.ready) { port = channel.port1; resolve(); }
        else if (pending && e.data?.id === serial) { const done = pending; pending = null; done(e.data); }
        else e.data?.bitmap?.close();
      };
      // The frame is sandboxed, so its origin is opaque: the message can only be addressed to the window itself.
      f.contentWindow.postMessage('abx-decoder', '*', [channel.port2]);
    };
    f.src = new URL('../decoder.html', import.meta.url).href;
    document.body.appendChild(f);
  });
  const decoder = {
    kind: 'sandbox', opened: 0, close,
    // -> { picture, release() }
    async decode(markup, width, height, signal) {
      if (frame && (pictures >= DECODER.pictures || chars >= DECODER.chars)) close();
      for (let late = 0; ; late++) {
        if (!frame) { ready = open(); decoder.opened++; }
        try { await deadline(ready, signal, decoder.opened === 1 ? LIMITS.setupMs : LIMITS.againMs, 'The picture decoder did not start.'); break; }
        catch (e) {
          close();
          // One that is late now and then, on a busy computer, costs no picture. Where none has started yet, this page decodes.
          if (signal?.aborted || late >= 2 || decoder.opened === 1) throw e;
        }
      }
      pictures++; chars += markup.length;
      const id = ++serial;
      const reply = new Promise((resolve) => { pending = resolve; });
      port.postMessage({ id, width, height, parts: [markup] });
      let answer;
      try { answer = await deadline(reply, signal, LIMITS.decodeMs, 'The page picture took too long to decode.'); }
      catch (e) { close(); throw e; }
      if (!answer.bitmap) { close(); throw new SnapshotError('decode'); }
      return { picture: answer.bitmap, release: () => answer.bitmap.close() };
    },
  };
  return decoder;
}
const pageDecoder = () => ({
  kind: 'page', opened: 0, close() {},
  async decode(markup, width, height, signal) {
    const img = new Image();
    const release = () => img.removeAttribute('src'); // let go of the decoded document at once
    try {
      img.src = dataUrl(markup);
      await deadline(img.decode(), signal, LIMITS.decodeMs, 'The page picture took too long to decode.');
    } catch (e) { release(); throw e; }
    return { picture: img, release };
  },
});

// Decodes page markup with a random mark in a strip above it, and returns the page pixels only when the mark is
// read back: the pixels are then the decoded markup of this call, not an earlier or an empty picture.
async function decodeVerified(decoder, svg, width, height, scratch, signal, page = null) {
  if (!svg.startsWith('<svg ') || !svg.endsWith('</svg>')) throw new SnapshotError('markup');
  let mark;
  do { mark = crypto.getRandomValues(new Uint16Array(1))[0]; } while (!mark || mark === 65535);
  let cells = '<rect width="' + MARK + '" height="' + MARK + '" fill="#000"/>';
  for (let i = 0; i < 16; i++) {
    if (mark & (1 << i)) cells += '<rect x="' + (i % 4) * CELL + '" y="' + (i >> 2) * CELL + '" width="' + CELL + '" height="' + CELL + '" fill="#fff"/>';
  }
  const inner = svg.slice(svg.indexOf('>') + 1, -6);
  const drawn = await decoder.decode('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + (height + MARK) + '"><g transform="translate(0 ' + MARK + ')">' +
    inner + '</g>' + cells + '</svg>', width, height + MARK, signal);
  let g;
  try {
    if (scratch.width !== width || scratch.height !== height + MARK) { scratch.width = width; scratch.height = height + MARK; }
    g = scratch.getContext('2d', { alpha: false, willReadFrequently: true });
    g.fillStyle = '#fff';
    g.fillRect(0, 0, scratch.width, scratch.height);
    g.drawImage(drawn.picture, 0, 0, width, height + MARK);
  } finally { drawn.release(); }
  const d = g.getImageData(0, 0, MARK, MARK).data;
  let bits = 0;
  for (let i = 0; i < 16; i++) {
    const at = (((i >> 2) * CELL + CELL / 2) * MARK + (i % 4) * CELL + CELL / 2) * 4;
    if (d[at] + d[at + 1] + d[at + 2] > 384) bits |= 1 << i;
  }
  if (bits !== mark) throw new SnapshotError('mark');
  if (!page) page = new OffscreenCanvas(width, height);
  else if (page.width !== width || page.height !== height) { page.width = width; page.height = height; }
  page.getContext('2d', { alpha: false }).drawImage(scratch, 0, MARK, width, height, 0, 0, width, height);
  return page;
}

// Private or excluded: false. Not a plain web address: null. Otherwise the host and the label a picture may carry.
function hostCue(raw, settings, findAll, opts) {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !/^[a-z\d.-]{1,253}$/i.test(url.hostname)) return null;
  const P = globalThis.ABX.privacy;
  if (P.privateFor(raw, settings) || P.excludedBy(raw, settings)) return false;
  const host = url.hostname;
  return { origin: url.origin, label: /^[\d.]+$/.test(host) || findAll(host.replace(/[.-]/g, ' '), opts).length ? 'Recorded site' : host };
}

// A replayed scroll is smooth, and a smooth scroll only moves on animation frames, which a hidden document does not
// get: each replay window scrolls at once instead (the background export does the same).
function instantScroll(r) {
  try {
    const win = r.iframe?.contentWindow;
    if (!win || win.__abxInstant) return;
    const instant = (fn) => function scrollTo(a, b) {
      return a && typeof a === 'object' ? fn.call(this, { ...a, behavior: 'instant' }) : fn.call(this, a, b);
    };
    win.__abxInstant = true;
    win.scrollTo = win.scroll = instant(win.scrollTo);
    win.Element.prototype.scrollTo = win.Element.prototype.scroll = instant(win.Element.prototype.scrollTo);
  } catch { /* the frame is not ready; its scrolls then stay where they started and the page key still changes */ }
}

function coveredByBars(node, privacy) {
  if (node.parentElement.closest('[data-abx-blur]')) return true;
  const spans = privacy.ranges(node);
  if (!spans?.length) return false;
  let end = 0;
  for (const [from, to] of spans) {
    if (from > end && /\S/u.test(node.data.slice(end, from))) return false;
    end = Math.max(end, to);
  }
  return !/\S/u.test(node.data.slice(end));
}

function obscuredCenter(w) {
  const masked = w.chunks[0].maskedText;
  const doc = w.r.iframe.contentDocument;
  if (!doc?.caretRangeFromPoint) return false;
  if (!w.shot.bars && (masked ? masked.size < 6 : !doc.querySelector('[contenteditable]'))) return false;
  const { innerWidth, innerHeight } = doc.defaultView;
  const seen = new Set(), bands = new Set();
  let covered = 0;
  function sample(x, y) {
    const range = doc.caretRangeFromPoint(x, y), node = range?.startContainer;
    if (node?.nodeType !== 3 || seen.has(node) || !node.parentElement?.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })) return;
    const offset = range.startOffset;
    range.setStart(node, Math.max(0, offset - 1));
    range.setEnd(node, Math.min(node.length, offset + 1));
    if (![...range.getClientRects()].some(r => r.left <= x && x < r.right && r.top <= y && y < r.bottom)) return;
    seen.add(node);
    if (node.length > 4096 || !/\S/u.test(node.data)) return;
    const hidden = masked ? masked.has(w.r.getMirror().getId(node)) && /^[•\s]+$/u.test(node.data) && node.data.includes('•')
      : node.parentElement.isContentEditable && /^[*\s]+$/u.test(node.data) && node.data.includes('*');
    if (hidden || (w.shot.bars && coveredByBars(node, w.privacy))) { covered++; bands.add(Math.floor(y * 6 / innerHeight)); }
  }
  for (let i = 0; i < 80; i++) sample(innerWidth * (0.3 + (i % 5) / 10), innerHeight * (0.1 + (i + 0.5) / 100));
  if (seen.size < 6 && doc.body) {
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT), range = doc.createRange();
    let probes = 0;
    for (let i = 0; i < 1024 && probes < 80; i++) {
      const node = walker.nextNode();
      if (!node) break;
      if (seen.has(node) || !node.length || node.length > 4096) continue;
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (!rect.width || x < innerWidth * 0.3 || x > innerWidth * 0.7 || y < innerHeight * 0.1 || y > innerHeight * 0.9) continue;
      probes++;
      sample(x, y);
    }
  }
  return covered >= 6 && covered * 5 >= seen.size * 4 && bands.size >= 3;
}

// model: replay overview; read({ from, to, tabIds }) -> { chunks }; settings, blur: as the text-row source takes them.
// Throws when this renderer cannot run here at all; the caller then uses the text-row source.
export async function openSnapshotSource({ model, settings, blur, read, signal, ownerRender = false }) {
  const D = globalThis.ABX?.detect, P = globalThis.ABX?.privacy;
  if (!D?.findAll || !P?.privateFor || typeof globalThis.rrweb?.Replayer !== 'function' || !globalThis.OffscreenCanvas || !document.body) {
    throw new SnapshotError('unavailable');
  }
  const tabs = new Map(model.tabs.filter((t) => t.kind !== 'screen').map((t) => [t.tabId, t]));
  const captureSettings = model.session?.settings || null;
  const replayCanvas = ownerRender && !!captureSettings?.recordCanvas;
  // without blur only what the person hid by hand is covered (core/studio-page.js uncovered)
  const bare = !!blur.pageBlur;
  const terms = new Set(blur.terms || []);
  const maskIds = new Map(), requireExisting = new Map();
  for (const mask of model.session?.blurNodes || []) {
    if (!tabs.has(mask?.tabId) || !Number.isSafeInteger(mask.nodeId) || mask.nodeId <= 0) continue;
    if (!maskIds.has(mask.tabId)) { maskIds.set(mask.tabId, new Set()); requireExisting.set(mask.tabId, new Set()); }
    maskIds.get(mask.tabId).add(mask.nodeId);
    if (typeof mask.text === 'string' && mask.text.trim().length >= 2) terms.add(mask.text);
    else requireExisting.get(mask.tabId).add(mask.nodeId);
  }
  const knownNames = new Set(blur.knownNames || []), selfTerms = new Set(blur.self || []);
  const scan = { ...blur, terms: [...terms], names: true, companies: true, amounts: !!blur.amounts, typedStrict: true };

  applyReplayPolicy(document);
  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.inert = true;
  stage.style.cssText = 'position:fixed;left:0;top:0;z-index:-1;width:320px;height:180px;overflow:hidden;opacity:0;pointer-events:none';
  document.body.appendChild(stage);
  const scratch = new OffscreenCanvas(MARK, MARK);
  let snapper = null, decoder = null;
  const windows = [];
  let reads = 0, closed = false, pictures = 0;
  const stats = { pages: 0, serialised: 0, decoded: 0, reused: 0, serialiseMs: 0, decodeMs: 0, maxBytes: 0, masked: 0, late: 0, holes: 0, failed: 0 };

  function drop(w) {
    try { w.b?.detach(); } catch { /* */ }
    try { w.watch?.observer.disconnect(); } catch { /* */ }
    try { w.r?.pause(); } catch { /* */ }
    try { w.r?.destroy?.(); } catch { /* */ }
    w.root?.remove();
    w.r = w.b = w.watch = w.shot = w.root = w.off = w.canvas = null;
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const w of windows.splice(0)) drop(w);
    try { snapper?.close(); } catch { /* */ }
    try { decoder?.close(); } catch { /* */ }
    stage.remove();
  }

  try {
    const fontCss = await deadline(inlineFontFaces(document), signal, LIMITS.setupMs, 'The picture fonts could not be read.');
    snapper = createSnapshotter({ host: document, fontCss });
    // Proof that a serialised page decodes to readable pixels here: a black box and its mark. The decoder page is
    // tried first; this page is the second choice.
    const proven = async (candidate) => {
      try {
        const probe = await decodeVerified(candidate, '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><foreignObject x="0" y="0" width="64" height="64">' +
          '<div xmlns="http://www.w3.org/1999/xhtml" style="width:64px;height:64px;background:#000"></div></foreignObject></svg>', 64, 64, scratch, signal);
        const px = probe.getContext('2d', { alpha: false, willReadFrequently: true }).getImageData(32, 32, 1, 1).data;
        if (px[0] + px[1] + px[2] > 96) throw new SnapshotError('probe');
        return candidate;
      } catch (e) {
        candidate.close();
        if (signal?.aborted) throw e;
        return null;
      }
    };
    decoder = await proven(sandboxDecoder()) || await proven(pageDecoder());
    if (!decoder) throw new SnapshotError('probe');
  } catch (e) { close(); throw e; }
  signal = null;

  async function windowFor(tab, t, signal) {
    const { tabId } = tab;
    let w = windows.find((x) => x.tabId === tabId && t >= x.from && t < x.to);
    if (w) windows.splice(windows.indexOf(w), 1);
    else {
      const from = model.start + Math.floor((t - model.start) / WINDOW_MS) * WINDOW_MS;
      const to = Math.min(Math.max(model.end, from + 1), from + WINDOW_MS);
      const data = await deadline(Promise.resolve(read({ from, to, tabIds: [tabId] })), signal, LIMITS.readMs, 'The recording could not be read in time.');
      reads++;
      const docs = new Map(), snapshots = [];
      for (const c of data?.chunks || []) {
        if (!docs.has(c.pageId)) docs.set(c.pageId, []);
        const chunks = docs.get(c.pageId);
        chunks.push(c);
        for (const e of c.events) if (e.type === EV.FullSnapshot) snapshots.push({ ts: e.timestamp, chunks });
      }
      snapshots.sort((a, b) => a.ts - b.ts);
      w = { tabId, from, to: Math.max(to, t + 1), snapshots };
      while (windows.length >= KEEP) drop(windows.shift());
    }
    windows.push(w);
    const chunks = w.snapshots[upperBound(w.snapshots, t) - 1]?.chunks;
    if (!chunks) return null;
    if (w.chunks === chunks) return w;
    drop(w);
    w.tab = buildReplayStage({ ...model, tabs: [tab] }, chunks, w).tabs[0];
    w.chunks = chunks;
    w.events = w.tab.events;
    resetTrack(w);
    return w;
  }
  function resetTrack(w) { w.frames = frameScan(); w.at = 0; w.meta = ''; w.point = null; w.click = null; w.scrolledAt = -Infinity; w.loaded = false; }

  // The pointer, the last click, scrolling and the address the page was recorded under, from the events up to t.
  function track(w, t) {
    if (t < w.last) resetTrack(w);
    w.last = t;
    for (; w.at < w.events.length && w.events[w.at].timestamp <= t; w.at++) {
      const e = w.events[w.at], d = e.data;
      w.frames.see(e);
      if (e.type === EV.Meta) {
        const url = typeof d?.href === 'string' ? d.href : '';
        if (url !== w.meta) w.loaded = false;
        w.meta = url;
      } else if (e.type === EV.FullSnapshot) { w.point = w.click = null; w.loaded = true; }
      else if (e.type === EV.Incremental && d) {
        if (d.source === SRC.Scroll) w.scrolledAt = e.timestamp;
        else if (d.source === SRC.MouseInteraction && finite(d.x) && finite(d.y) && hasPlace(d)) {
          w.point = w.frames.of(d.id) ? null : { x: d.x, y: d.y }; // a place inside a frame is not one on the page
          if (w.point && [MI.Click, MI.DblClick, MI.TouchEnd].includes(d.type)) w.click = { ...w.point, ts: e.timestamp };
        } else if ((d.source === SRC.MouseMove || d.source === SRC.TouchMove) && Array.isArray(d.positions)) {
          const p = d.positions.at(-1);
          if (finite(p?.x) && finite(p?.y)) w.point = w.frames.of(p.id) ? null : { x: p.x, y: p.y };
        }
      }
    }
  }

  // What the page's markup depends on besides its scroll position (the rule of the background export): any
  // mutation, every replayed event that is not a pointer move, a pointer action or a page scroll, the scanner's
  // marks and the frame size. While it is unchanged the page's markup, and its picture, are reused.
  function pageKey(w, doc, t) {
    let k = w.watch;
    if (!k || k.doc !== doc) {
      try { k?.observer.disconnect(); } catch { /* */ }
      k = w.watch = { doc, revision: (k?.revision || 0) + 1, at: 0, quiet: 0, root: null };
      const classes = (value) => (value || '').replace(PAUSED, ' ').trim().replace(/\s+/g, ' ');
      k.consume = (records) => {
        let rootClass = null;
        for (const m of records) {
          if (m.type === 'attributes' && m.attributeName === 'class' && m.target === doc.documentElement) rootClass ??= classes(m.oldValue);
          else { k.revision++; return; }
        }
        if (rootClass != null && rootClass !== classes(doc.documentElement.getAttribute('class'))) k.revision++;
      };
      k.observer = new MutationObserver(k.consume);
      k.observer.observe(doc, { childList: true, characterData: true, attributes: true, attributeOldValue: true, subtree: true });
      doc.addEventListener('load', () => { k.revision++; }, true);
      doc.fonts?.addEventListener('loadingdone', () => { k.revision++; });
      try { k.root = w.r.getMirror().getId(doc); } catch { k.root = null; }
    }
    k.consume(k.observer.takeRecords());
    for (const animation of doc.getAnimations()) {
      if (!animation.transitionProperty) continue;
      animation.finish();
      k.revision++;
    }
    if (doc.fonts?.status === 'loading') return null;
    const events = w.events;
    const end = upperBound(events, t, 'timestamp');
    if (end < k.at) { k.at = 0; k.quiet = 0; k.revision++; }
    for (; k.at < end; k.at++) {
      const e = events[k.at], d = e.data;
      if (e.type === EV.Incremental && d && (d.source === 1 || d.source === 2 || d.source === 6 || (d.source === 3 && d.id === k.root))) k.quiet++;
    }
    let before = end;
    while (before > 0 && events[before - 1].timestamp === t) before--;
    const frame = w.r.iframe;
    return [k.revision, end - k.quiet, end - before, w.b?.revision, w.b?.terms, frame.clientWidth, frame.clientHeight].join(':');
  }

  function privacyFor(b) {
    const check = (text) => {
      const found = b.check(text).map((m) => ({ start: m.start, end: m.end }));
      if (bare) return found;
      for (const m of D.namesNearEmails ? D.namesNearEmails(text) : []) found.push({ start: m.start, end: m.end });
      for (const m of text.matchAll(URL_TEXT)) found.push({ start: m.index, end: m.index + m[0].length });
      return found;
    };
    return {
      full: false, originalFields: bare, ranges: (node) => b.ranges(node), check,
      verify: (node, data) => check(data).map((m) => [m.start, m.end]),
      masked: (el) => el.hasAttribute('data-abx-blur'),
    };
  }

  function harden(doc) {
    const sheet = new doc.defaultView.CSSStyleSheet();
    sheet.replaceSync(HARD_CSS);
    const keep = () => { if (!doc.adoptedStyleSheets.includes(sheet)) doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet]; };
    keep();
    new doc.defaultView.MutationObserver(keep).observe(doc, { childList: true });
  }

  const built = (w, doc) => { try { return w.r.getMirror().getId(doc.documentElement) > 0; } catch { return false; } };

  // The replayed document of this window at t, with the scanner attached to it. null: it could not be staged.
  async function stageAt(w, t, signal) {
    if (!w.r) {
      w.root = document.createElement('div');
      w.root.style.cssText = 'position:absolute;left:0;top:0';
      stage.appendChild(w.root);
      w.r = defaultCreateReplayer(w.tab, w.root, { offline: true, speed: 1, replayCanvas });
      stats.pages++;
    }
    instantScroll(w.r);
    // The replayer applies the events strictly before its time; a frame at t shows everything up to and including t.
    const off = t - w.events[0].timestamp + 1;
    if (w.off !== off) {
      w.r.pause(off);
      w.off = off;
      // The scanner hears of replayed changes through its mutation observer: give that a turn before asking it
      // whether anything is left to check.
      await task();
      signal?.throwIfAborted();
    }
    const end = performance.now() + LIMITS.stageMs;
    let doc;
    for (;;) {
      doc = w.r.iframe?.contentDocument;
      // The frame starts as an empty document: only one the replayer has built from a snapshot is a page.
      if (doc?.body && doc.defaultView && built(w, doc)) break;
      if (performance.now() > end) return null;
      await task();
      signal?.throwIfAborted();
    }
    instantScroll(w.r);
    const pictures = picturesIn(w.r, w.pictures ||= new WeakSet());
    if (pictures) {
      await pictures;
      signal?.throwIfAborted();
    }
    if (w.b?.doc !== doc) {
      try { w.b?.detach(); } catch { /* */ }
      w.b = null;
      const ids = maskIds.get(w.tabId);
      const b = createBlur(doc, {
        opts: scan, knownNames, selfTerms, guard: true, sliceMs: 12, full: false,
        blurNodes: () => (ids ? [...ids].map((id) => w.r.getMirror().getNode(id)).filter(Boolean) : []),
      });
      b.setEnabled(true);
      harden(doc);
      w.b = b;
      w.privacy = privacyFor(b);
    }
    return doc;
  }

  async function picture(w, t, signal) {
    const until = performance.now() + LIMITS.scanMs;
    for (;;) {
      signal?.throwIfAborted();
      if (performance.now() > until) return { omission: 'scan_timeout' };
      const doc = await stageAt(w, t, signal);
      if (!doc) return { omission: 'stage' };
      const b = w.b;
      for (;;) {
        b.flush(40);
        if (b.pending === 0) break;
        if (performance.now() > until) return { omission: 'scan_timeout' };
        await task();
        signal?.throwIfAborted();
      }
      if (!b.enabled || b.doc !== w.r.iframe?.contentDocument) { await task(); continue; }
      const need = requireExisting.get(w.tabId);
      if (need?.size && [...need].some((id) => !w.r.getMirror().getNode(id))) return { omission: 'missing_mask' };
      const frame = w.r.iframe, width = frame.clientWidth, height = frame.clientHeight;
      if (!(width >= 64 && height >= 64 && width <= SIDE_MAX && height <= SIDE_MAX)) return { omission: 'viewport' };
      const stamp = b.revision;
      const key = pageKey(w, doc, t);
      const win = doc.defaultView;
      const id = key == null ? null : key + '|' + win.scrollX + ':' + win.scrollY;
      if (id != null && w.shot?.id === id) { stats.reused++; return { image: w.canvas, stamp: w.shot.stamp, width, height }; }
      const t0 = performance.now();
      let shot;
      try { shot = snapper.render(doc.documentElement, { width, height, privacy: w.privacy, key, canvas: replayCanvas ? recordedCanvasPng : undefined }); }
      catch (e) {
        if (!(e instanceof SnapshotError)) throw e;
        return { omission: 'snapshot_limit' };
      }
      if (b.pending !== 0 || b.revision !== stamp) {
        await task();
        continue;
      }
      const svg = ownerRender || bare ? shot.svg : shot.svg.replace(RASTER, BLANK);
      const t1 = performance.now();
      stats.serialised++; stats.serialiseMs += t1 - t0;
      stats.maxBytes = Math.max(stats.maxBytes, shot.stats.bytes); stats.masked += shot.stats.masked; stats.late += shot.stats.late; stats.holes += shot.stats.holes;
      if (w.shot && w.shot.svg === svg) { w.shot.id = id; stats.reused++; return { image: w.canvas, stamp: w.shot.stamp, width, height }; }
      // One canvas per replayed page holds its current picture; the stamp tells one picture from the next.
      w.shot = null;
      try { w.canvas = await decodeVerified(decoder, svg, width, height, scratch, signal, w.canvas); }
      catch (e) {
        if (signal?.aborted) throw e;
        if (e instanceof SnapshotError) return { omission: e.reason === 'decode' ? 'sandbox_decode' : 'integrity' };
        return { omission: e?.name === 'TimeoutError' ? 'decode_timeout' : 'decode' };
      }
      stats.decoded++; stats.decodeMs += performance.now() - t1;
      w.shot = { id, svg, stamp: ++pictures, bars: shot.stats.masked > 0 };
      return { image: w.canvas, stamp: w.shot.stamp, width, height };
    }
  }

  return {
    kind: 'page-layout',
    get reads() { return reads; },
    get decoder() { return decoder.kind; },
    get stats() { return { ...stats, decoders: decoder.opened, serialiseMs: Math.round(stats.serialiseMs), decodeMs: Math.round(stats.decodeMs) }; },
    // -> { coverage: 'page' | 'masked' | 'omitted', scene?, site, reason? }. scene.image is the page's own canvas:
    // paint it before the next frameAt. scene.stamp changes when the picture does.
    async frameAt(tabId, t, signal) {
      signal?.throwIfAborted();
      const tab = tabs.get(tabId);
      if (!tab || closed) return omitted('', 'lane');
      const w = await windowFor(tab, t, signal);
      if (!w?.events.length || w.events[0].timestamp > t) return omitted('', 'no_snapshot');
      track(w, t);
      if (!w.loaded) return omitted('', 'no_snapshot');
      const url = urlAt(tab, t);
      const cues = [hostCue(w.meta, settings, D.findAll, scan), hostCue(url, settings, D.findAll, scan)];
      if (captureSettings) cues.push(hostCue(w.meta, captureSettings, D.findAll, scan), hostCue(url, captureSettings, D.findAll, scan));
      if (cues.includes(false)) return { coverage: 'masked', site: '' };
      if (cues.includes(null) || cues[0].origin !== cues[1].origin) return omitted('', 'origin');
      const site = cues[1].label;
      let shot;
      try { shot = await picture(w, t, signal); }
      catch (e) {
        if (signal?.aborted) throw e;
        if (e?.name === 'TimeoutError') return omitted(site, 'layout_timeout');
        console.warn('media: page replay failed', e);
        stats.failed++;
        if (windows.includes(w)) windows.splice(windows.indexOf(w), 1);
        drop(w);
        return omitted(site, 'replay');
      }
      if (!shot.image) return omitted(site, shot.omission);
      return {
        coverage: 'page', site,
        scene: { image: shot.image, stamp: shot.stamp, width: shot.width, height: shot.height, point: w.point, click: w.click && t - w.click.ts < 400 ? w.click : null, scrolling: t - w.scrolledAt < 250,
          obscured() {
            try { return w.shot.obscured ??= obscuredCenter(w); }
            catch { return false; }
          } },
      };
    },
    close,
  };
}
