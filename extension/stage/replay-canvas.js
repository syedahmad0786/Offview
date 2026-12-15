import { EV, SRC } from '../core/session.js';

const CANVAS_MUTATION = 9;
const pictures = new WeakMap();

export const recordedCanvasPng = canvas => pictures.get(canvas);

function paint(canvas, png) {
  pictures.set(canvas, png);
  canvas.style.content = `url("${png}")`;
}

export function showRecordedCanvases(replayer) {
  const mirror = replayer.getMirror();
  const pending = new Set();
  const bitmapStreams = new WeakSet();

  function update(node, attributes, initial = false) {
    const canvas = replayer.fragmentParentMap?.get(node) || node;
    if (canvas?.localName !== 'canvas' || !attributes) return;
    const png = attributes.rr_dataURL;
    if (typeof png === 'string' && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(png)) {
      pending.delete(canvas);
      if (!initial) bitmapStreams.add(canvas);
      paint(canvas, png);
    } else if (pictures.has(canvas)) {
      if ('width' in attributes || 'height' in attributes) {
        bitmapStreams.delete(canvas);
        redraw(canvas);
      } else if ('style' in attributes) paint(canvas, pictures.get(canvas));
    }
  }

  function snapshot(node) {
    if (node.tagName === 'canvas') update(mirror.getNode(node.id), node.attributes, true);
    node.childNodes?.forEach(snapshot);
  }

  function flush() {
    for (const c of pending) {
      if (!c.isConnected) continue;
      try { paint(c, c.toDataURL()); } catch { pictures.delete(c); c.style.removeProperty('content'); }
    }
    pending.clear();
  }

  function redraw(canvas) {
    if (canvas?.localName !== 'canvas' || bitmapStreams.has(canvas)) return;
    if (!pending.size) queueMicrotask(flush);
    pending.add(canvas);
  }

  replayer.on('fullsnapshot-rebuilded', event => snapshot(event.data.node));
  replayer.on('event-cast', ({ type, data }) => {
    if (type !== EV.Incremental) return;
    if (data.source === CANVAS_MUTATION) redraw(mirror.getNode(data.id));
    if (data.source !== SRC.Mutation) return;
    for (const { parentId, node } of data.adds) {
      const fragment = mirror.getNode(parentId);
      const parent = replayer.fragmentParentMap?.get(fragment);
      if (parent?.localName === 'canvas') {
        replayer.restoreRealParent(fragment, parent);
        replayer.fragmentParentMap.delete(fragment);
      }
      snapshot(node);
    }
    for (const { id, attributes } of data.attributes) update(mirror.getNode(id), attributes);
  });
}
