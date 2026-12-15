import '../shared/privacy.js';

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

function offlineAttributes(tag, attributes, snapshot) {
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
  // a stored picture (shared/styles.js applyPageAssets) is inline already: only addresses that would load are cut
  if ((tag === 'img' || tag === 'source') && !/^\s*data:image\//i.test(a.srcset || '')) unset('srcset');
  if (tag === 'img' && (a.rr_dataURL || Object.hasOwn(attributes, 'src') || Object.hasOwn(attributes, 'srcset'))) {
    const src = a.rr_dataURL || a.src;
    const local = /^data:image\//i.test(src || '');
    edit().src = local ? src : PLACEHOLDER;
    if (local) {
      if (snapshot) delete a['data-abx-offline-image'];
      else a['data-abx-offline-image'] = null;
    } else a['data-abx-offline-image'] = '';
    unset('rr_dataurl');
  }
  return a;
}

export function offlineEvents(events) {
  const tags = new Map();
  const node = (n) => {
    if (!n) return n;
    if (n.tagName) tags.set(n.id, n.tagName.toLowerCase());
    const attributes = n.attributes && offlineAttributes(tags.get(n.id), n.attributes, true);
    const childNodes = n.childNodes && n.childNodes.map(node);
    if (attributes === n.attributes && (!childNodes || childNodes.every((child, i) => child === n.childNodes[i]))) return n;
    return { ...n, ...(attributes ? { attributes } : {}), ...(childNodes ? { childNodes } : {}) };
  };
  return events.map((e) => {
    if (e.type === 2) {
      tags.clear();
      return { ...e, data: { ...e.data, node: node(e.data.node) } };
    }
    if (e.type !== 3 || e.data?.source !== 0) return e;
    const data = { ...e.data };
    if (data.adds) data.adds = data.adds.map((add) => ({ ...add, node: node(add.node) }));
    if (data.attributes) data.attributes = data.attributes.map((a) => ({
      ...a, attributes: offlineAttributes(tags.get(a.id), a.attributes, false),
    }));
    return { ...e, data };
  });
}
