// Names what a rebuilt page cannot show instead of leaving it blank: a canvas or a video without a recorded picture,
// and a frame from another site. In a replay no script runs, and a canvas is then laid out as an ordinary block; the
// words are drawn as a picture of the canvas's own size, so the page around it keeps its shape.
import { EV, SRC } from '../core/session.js';
import { recordedCanvasPng } from './replay-canvas.js';

const MARK = 'data-offview-unbuilt';
const FILL = '#ece7de', INK = '#5c564d';
const canvases = new WeakMap();
const picture = (text, w = 260, h = 20, fill = '') => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
  `${fill && `<rect width="100%" height="100%" fill="${fill}"/>`}<text x="50%" y="50%" dy="4" text-anchor="middle" font-family="system-ui,sans-serif" font-size="12" fill="${INK}">${text}</text></svg>`);
export const UNBUILT_RULES = [['video', 'Video, not rebuilt'], ['iframe', 'Frame from another site, not rebuilt']]
  .map(([tag, text]) => `${tag}[${MARK}] { background: url("${picture(text)}") center no-repeat, ${FILL} !important; }`);

export const unbuiltCanvas = (canvas) => canvases.get(canvas);

function nameCanvas(canvas) {
  if (recordedCanvasPng(canvas)) return void canvases.delete(canvas);
  const { width, height } = canvas;
  if (!width || !height) return;
  const src = picture('Canvas, not rebuilt', width, height, FILL);
  canvases.set(canvas, src);
  if (canvas.style.content !== `url("${src}")`) canvas.style.content = `url("${src}")`;
}

function unbuilt(el) {
  if (el.localName === 'video') return !el.poster && el.readyState < 2;
  return !el.contentDocument?.body?.childNodes.length;
}

// A frame of a component stands in its shadow root, where the replay's own rules do not reach.
function nameInside(root) {
  const sheet = new (root.ownerDocument.defaultView.CSSStyleSheet)();
  for (const rule of UNBUILT_RULES) sheet.insertRule(rule);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
}

export function nameUnbuilt(replayer) {
  let queued = false, roots = new Set(), named = new WeakSet(), hosts = null; // hosts: ids to look at, null: the whole page
  function collect(root) {
    roots.add(root);
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot && !roots.has(el.shadowRoot)) collect(el.shadowRoot);
  }
  function added(node, parentId) {
    if (node.isShadow) hosts.add(parentId);
    if (node.isShadowHost) hosts.add(node.id);
    for (const child of node.childNodes || []) added(child, node.id);
  }
  function mark() {
    queued = false;
    const doc = replayer.iframe?.contentDocument;
    if (!doc) return;
    if (!hosts || !roots.has(doc)) { roots = new Set(); collect(doc); }
    else for (const id of hosts) {
      const root = replayer.getMirror().getNode(id)?.shadowRoot;
      if (root && !roots.has(root)) collect(root);
    }
    hosts = new Set();
    for (const root of roots) {
      if (root !== doc && !root.isConnected) { roots.delete(root); continue; }
      for (const el of root.querySelectorAll('canvas')) nameCanvas(el);
      for (const el of root.querySelectorAll('video, iframe')) {
        if (root !== doc && !named.has(root)) { nameInside(root); named.add(root); }
        if (unbuilt(el) !== el.hasAttribute(MARK)) el.toggleAttribute(MARK);
      }
    }
  }
  const soon = () => { if (!queued) { queued = true; queueMicrotask(mark); } };
  replayer.on('fullsnapshot-rebuilded', () => { hosts = null; soon(); });
  replayer.on('event-cast', ({ type, data }) => {
    if (type === EV.Incremental && data.source === SRC.Mutation && (data.adds?.length || data.isAttachIframe || data.attributes?.length)) {
      if (hosts) for (const a of data.adds || []) added(a.node, a.parentId);
      soon();
    }
  });
}
