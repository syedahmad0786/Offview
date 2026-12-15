import { CAMERA, viewTransform } from '../core/director.js';
import { EV, SRC, grownRoiAfter, roiFor, sizeAt, upperBound } from '../core/session.js';
import { applyReplayPolicy } from './replay-policy.js';

const MAX_SEEKS = 32, MAX_NODES = 128, MAX_EVENTS = 10000;
const FIT = { left: 0, right: 1 };

export function portraitBounds(tab, { from = tab.start, to = tab.end + 1 }, measure, range, activity) {
  const inside = a => a.ts >= from && a.ts < to;
  const actions = [...tab.clicks.filter(inside), ...(tab.changes || []).filter(inside)];
  if (range && (from < range.from || to > range.to) &&
      (actions.length || activity?.some(a => a.tabId === tab.tabId && inside(a)))) return FIT;
  if (!actions.length) return null;
  if (actions.length > MAX_NODES) return FIT;
  const checks = new Map();
  let left = 1, right = 0, nodes = 0;
  function include(ts, x, width = 0) {
    const { w } = sizeAt(tab, ts);
    if (!Number.isFinite(x) || !Number.isFinite(width) || x > w || x + width < 0) return;
    left = Math.min(left, Math.max(0, (x - CAMERA.pad) / w));
    right = Math.max(right, Math.min(1, (x + width + CAMERA.pad) / w));
  }
  function check(ts, id) {
    if (id == null || id < 0) return;
    if (!checks.has(ts)) checks.set(ts, new Set());
    checks.get(ts).add(id);
    nodes++;
  }
  let first = to;
  for (const a of actions) {
    first = Math.min(first, a.ts);
    include(a.ts, a.x);
    const roi = roiFor(tab, a.ts, a.x, a.y, a.x == null ? 10000 : 1000);
    if (roi) {
      include(a.ts, roi.x, roi.w);
      const grown = grownRoiAfter(tab, a.ts, roi);
      if (grown && inside(grown)) include(grown.ts, grown.x, grown.w);
    }
    if (!roi || a.x == null) check(a.ts, a.id);
    if (checks.size > MAX_SEEKS) return FIT;
  }
  const start = upperBound(tab.events, first - 1, 'timestamp');
  for (let i = start; i < tab.events.length; i++) {
    const { type, timestamp: ts, data } = tab.events[i];
    if (ts >= to) break;
    if (i - start >= MAX_EVENTS) return FIT;
    if (type !== EV.Incremental || data?.source !== SRC.Mutation) continue;
    if (nodes + (data.removes?.length || 0) + (data.adds?.length || 0) +
        2 * ((data.texts?.length || 0) + (data.attributes?.length || 0)) > MAX_NODES) return FIT;
    for (const r of data.removes || []) check(ts, r.id);
    for (const a of data.adds || []) check(ts + 1, a.node?.id);
    for (const change of [...(data.texts || []), ...(data.attributes || [])]) {
      check(ts, change.id);
      check(ts + 1, change.id);
    }
    if (checks.size > MAX_SEEKS) return FIT;
  }
  if (checks.size && (left > 0 || right < 1)) {
    try { measure(tab, [...checks].sort(([a], [b]) => a - b), include); }
    catch { return FIT; }
  }
  return right > left ? { left, right } : FIT;
}

export function measurePortrait(tab, checks, include, create) {
  const events = tab.events;
  const end = upperBound(events, checks.at(-1)[0], 'timestamp');
  let start = upperBound(events, checks[0][0], 'timestamp') - 1;
  while (start > 0 && events[start].type !== EV.Meta && end - start <= MAX_EVENTS) start--;
  if (end - start > MAX_EVENTS) { include(checks[0][0], 0, sizeAt(tab, checks[0][0]).w); return; }
  const sample = events.slice(start, end).map(e => ({ ...e }));
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none';
  document.body.append(frame);
  let r;
  try {
    const doc = frame.contentDocument;
    applyReplayPolicy(doc);
    r = create({ events: sample }, doc.body, { offline: true });
    let remaining = MAX_NODES - checks.reduce((sum, [, ids]) => sum + ids.size, 0);
    for (const [ts, ids] of checks) {
      r.pause(ts - sample[0].timestamp);
      const mirror = r.getMirror();
      for (const id of ids) {
        const node = mirror.getNode(id);
        if (!node?.isConnected) continue;
        const control = (node.parentElement && node.nodeType === Node.TEXT_NODE ? node.parentElement : node).closest?.('button, a, [role="button"]');
        let rect = (control || node).getBoundingClientRect?.();
        if (!rect?.width || !rect.height) {
          if (node.nodeType !== Node.TEXT_NODE) {
            if (!node.firstChild || node.ownerDocument.defaultView.getComputedStyle(node).display === 'none') continue;
            const walker = node.ownerDocument.createTreeWalker(node);
            while (walker.nextNode()) if (--remaining < 0) return include(ts, 0, sizeAt(tab, ts).w);
          }
          const range = node.ownerDocument.createRange();
          range.selectNodeContents(node);
          rect = range.getBoundingClientRect();
        }
        if (rect?.width && rect.height && rect.bottom > 0 && rect.top < sizeAt(tab, ts).h) include(ts, rect.left, rect.width);
      }
    }
  } finally {
    try { r?.destroy?.(); } finally { frame.remove(); }
  }
}

export function portraitTransform(W, H, w, h, { left, right }) {
  const fit = W / w;
  const s = Math.max(fit, Math.min(H / h * CAMERA.coverVertical, fit / (right - left)));
  return viewTransform(W, H, w, h, { z: s / Math.min(fit, H / h), cx: w * (left + right) / 2, cy: h / 2 });
}
