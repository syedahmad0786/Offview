// Before the replay library fills an element during a jump, it takes the element's children out and notes where each of
// them was scrolled. Reading that lays the page out again, once per changed element, which on a long table is nearly all
// the time a jump takes. Only elements the recording scrolled can have a position, so only those are looked at.
import { SRC, EV } from '../core/session.js';

const known = new WeakMap(); // a tab's events -> { seen, ids }: the ids of every element with a recorded scroll position

function collect(node, ids) {
  if (!node) return;
  if (node.attributes && (node.attributes.rr_scrollTop || node.attributes.rr_scrollLeft)) ids.add(node.id);
  for (const c of node.childNodes || []) collect(c, ids);
}
export function scrolledIds(events) {
  let k = known.get(events);
  if (!k) known.set(events, k = { seen: 0, ids: new Set() });
  for (; k.seen < events.length; k.seen++) {
    const e = events[k.seen];
    if (e.type === EV.FullSnapshot) collect(e.data?.node, k.ids);
    else if (e.type === EV.Incremental && e.data?.source === SRC.Scroll) k.ids.add(e.data.id);
    else if (e.type === EV.Incremental && e.data?.source === SRC.Mutation) for (const a of e.data.adds || []) collect(a.node, k.ids);
  }
  return k.ids;
}

export function lightState(replayer, events) {
  const store = replayer.storeState;
  if (typeof store !== 'function') return;
  let inside = false;
  replayer.storeState = function (el) {
    if (el?.nodeType !== 1) return;
    // A <style> that is filled itself gets new text, and its rules come from that text. The rules it had (none, when
    // the page just added it) would be put back over them.
    if (!inside && el.localName === 'style') return;
    const own = el.localName === 'style' || el.getElementsByTagName('style').length > 0;
    if (!own && ![...scrolledIds(events)].some(id => { const n = this.getMirror().getNode(id); return !!n && el.contains(n); })) return;
    const outer = inside;
    inside = true;
    try { store.call(this, el); } finally { inside = outer; }
  };
}

// A step in a paused replay takes the pause class off the page's root and puts it back. The class is unchanged, but its
// rule is about every element, so the browser works out the style of the whole page again: on a long page this is
// most of the cost of a step. A step within a paused page leaves the class alone.
const PAUSED = 'rrweb-paused';
export function steadyPause(replayer) {
  const pause = replayer.pause;
  if (typeof pause !== 'function') return;
  replayer.pause = function (t) {
    const root = this.iframe?.contentDocument?.documentElement;
    if (typeof t !== 'number' || !root?.classList.contains(PAUSED)) return pause.call(this, t);
    const list = root.classList, but = names => names.filter(n => n !== PAUSED);
    Object.defineProperty(root, 'classList', { configurable: true, value: { add: (...n) => list.add(...but(n)), remove: (...n) => list.remove(...but(n)), contains: n => list.contains(n), toggle: (...n) => list.toggle(...n) } });
    try { return pause.call(this, t); } finally {
      delete root.classList;
      if (!list.contains(PAUSED)) list.add(PAUSED); // the page's own class was written over it
    }
  };
}
