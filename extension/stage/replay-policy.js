import '../shared/privacy.js';
import '../shared/styles.js';

const P = globalThis.ABX.privacy;
const PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
export const OFFLINE_IMAGE_RULE = 'img[data-abx-offline-image] { background-color: #eae7e2 !important; }';
const POLICY = "default-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline' data: blob:; object-src 'none'; frame-src about:; base-uri 'none'; form-action 'none'";

export function isReplayOffline(settings) {
  return typeof settings?.replayOffline === 'boolean' ? settings.replayOffline : P.DEFAULT_SETTINGS.replayOffline;
}

export function applyReplayPolicy(doc) {
  if (doc.head.querySelector('#abx-replay-policy')) return;
  const meta = doc.createElement('meta');
  meta.id = 'abx-replay-policy';
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = POLICY;
  doc.head.prepend(meta);
}

const remote = url => /^\s*(?:https?:)?\/\//i.test(url);
const offlineCss = css => globalThis.ABX.styles.assetCss(css, url => remote(url) ? '' : null);

// The picture that stands for one the recording does not have, such as a lazy picture the page never came near. A page
// keeps the room of its width and height attributes for it, so the stand-in has their shape: one pixel wide, because
// without a size in the styles the page gave it no room at all.
const side = value => /^\s*\d+(?:\.\d+)?(?![\d.]*\s*%)/.test(value ?? '') ? parseFloat(value) : 0;
function standIn({ width, height }) {
  const w = side(width), h = side(height);
  if (!w || !h) return PLACEHOLDER;
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="${h / w}"/>`);
}

function offlineAttributes(tag, attributes, snapshot, shape) {
  let a = attributes;
  const edit = () => a === attributes ? (a = { ...attributes }) : a;
  const unset = (...names) => {
    for (const key of Object.keys(a)) {
      if (!names.includes(key.toLowerCase())) continue;
      if (snapshot) delete edit()[key];
      else edit()[key] = null;
    }
  };
  if (tag === 'link') unset('href', 'rel', 'imagesrcset');
  if (tag === 'meta') unset('http-equiv');
  if (tag === 'iframe' || tag === 'frame') unset('src', 'srcdoc');
  unset('ping', 'attributionsrc');
  for (const name of ['background', 'poster']) if (a[name] && remote(a[name])) unset(name);
  if (tag === 'image' || tag === 'use') {
    for (const name of ['href', 'xlink:href']) if (a[name] && remote(a[name])) unset(name);
  }
  for (const key of ['style', '_cssText']) {
    const css = offlineCss(a[key]);
    if (css !== a[key]) edit()[key] = css;
  }
  // a stored picture (shared/styles.js applyPageAssets) is inline already: only addresses that would load are cut
  if ((tag === 'img' || tag === 'source') && !/^\s*data:image\//i.test(a.srcset || '')) unset('srcset');
  if (tag === 'img') for (const k of ['width', 'height']) if (Object.hasOwn(a, k)) shape[k] = a[k];
  if (tag === 'img' && (a.rr_dataURL || Object.hasOwn(attributes, 'src') || Object.hasOwn(attributes, 'srcset'))) {
    const src = a.rr_dataURL || a.src;
    const local = /^data:image\//i.test(src || '');
    if (!local && /logo/i.test(String(src || '').split(/[?#]/)[0].split('/').pop())) edit()['data-abx-logo'] = '';
    shape.missing = !local;
    edit().src = local ? src : standIn(shape);
    if (local) {
      if (snapshot) delete a['data-abx-offline-image'];
      else a['data-abx-offline-image'] = null;
    } else a['data-abx-offline-image'] = '';
    unset('rr_dataurl');
  } else if (tag === 'img' && shape.missing && (Object.hasOwn(a, 'width') || Object.hasOwn(a, 'height'))) edit().src = standIn(shape);
  return a;
}

export function offlineEvents(events) {
  const tags = new Map();
  const shapes = new Map(); // <img> -> its width and height attributes, and whether its picture is missing
  const shapeOf = (id) => {
    if (tags.get(id) !== 'img') return null;
    if (!shapes.has(id)) shapes.set(id, {});
    return shapes.get(id);
  };
  const node = (n, parentTag) => {
    if (!n) return n;
    if (n.tagName) tags.set(n.id, n.tagName.toLowerCase());
    if (n.isStyle || (parentTag === 'style' && n.type === 3)) {
      tags.set(n.id, '#style');
      const textContent = offlineCss(n.textContent);
      if (textContent !== n.textContent) return { ...n, textContent };
    }
    const attributes = n.attributes && offlineAttributes(tags.get(n.id), n.attributes, true, shapeOf(n.id));
    const childNodes = n.childNodes && n.childNodes.map(child => node(child, tags.get(n.id)));
    if (attributes === n.attributes && (!childNodes || childNodes.every((child, i) => child === n.childNodes[i]))) return n;
    return { ...n, ...(attributes ? { attributes } : {}), ...(childNodes ? { childNodes } : {}) };
  };
  return events.map((e) => {
    if (e.type === 2) {
      tags.clear();
      shapes.clear();
      return { ...e, data: { ...e.data, node: node(e.data.node) } };
    }
    if (e.type !== 3) return e;
    if (e.data?.source === 8 && e.data.adds) {
      const adds = e.data.adds.map(a => ({ ...a, rule: offlineCss(a.rule) }));
      return { ...e, data: { ...e.data, adds } };
    }
    if (e.data?.source === 13 && e.data.set) {
      const set = { ...e.data.set, value: offlineCss(e.data.set.value) };
      return { ...e, data: { ...e.data, set } };
    }
    if (e.data?.source !== 0) return e;
    const data = { ...e.data };
    if (data.adds) data.adds = data.adds.map((add) => ({ ...add, node: node(add.node, tags.get(add.parentId)) }));
    if (data.texts) data.texts = data.texts.map(t => tags.get(t.id) === '#style' ? { ...t, value: offlineCss(t.value) } : t);
    if (data.attributes) data.attributes = data.attributes.map((a) => ({
      ...a, attributes: offlineAttributes(tags.get(a.id), a.attributes, false, shapeOf(a.id)),
    }));
    return { ...e, data };
  });
}
