import { upperBound } from '../core/session.js';

function webPage(url, blocked) {
  try {
    const site = new URL(url);
    if (/^https?:$/.test(site.protocol) && !site.username && !site.password && !blocked(url)) return site;
  } catch {}
  return null;
}

export function pageWindows(tab, steps, end, blocked, splitReload = false) {
  const changes = steps.filter(s => s.tabId === tab.tabId && (s.kind === 'nav' || s.kind === 'excluded' || s.kind === 'spa'));
  for (const e of tab.events) {
    if (e.type === 4) changes.push({ ts: e.timestamp, url: e.data.href });
    if (e.type === 2) changes.push({ ts: e.timestamp, snapshot: true });
  }
  changes.sort((a, b) => a.ts - b.ts);
  const origins = new Set(), windows = [];
  let target, meta, active, split = false;
  const close = ts => {
    if (active) active.until = ts;
    active = null;
  };
  for (const change of changes) {
    const { ts, url } = change;
    if (ts > end) break;
    if (!change.kind && change.snapshot) {
      if (!meta?.origin || active || (target && target.origin !== meta.origin)) continue;
      if (target?.href ? target.href !== meta.href : target?.outgoing === meta.href) continue;
      active = { ts, until: end + 1, meta: meta.ts, since: target?.ts ?? meta.ts, origin: meta.origin };
      windows.push(active);
      continue;
    }
    const site = change.kind === 'excluded' ? null : webPage(url, blocked), origin = site?.origin;
    const href = change.urlPartial || site?.href === origin + '/' ? null : site?.href;
    if (change.kind === 'spa' && origin && !target?.excluded) {
      if (!active && target?.origin === origin && change.documentId && change.documentId === target.documentId) {
        target.href = href;
      }
      continue;
    }
    origins.add(origin);
    if (change.kind) target = { ts, origin, href, documentId: change.documentId, excluded: !origin, outgoing: active && meta?.href };
    if (!origin || change.kind === 'spa' || origin !== meta?.origin || (change.kind && active && (splitReload || site.href !== meta.href))) {
      if (active) split = true;
      close(ts);
      meta = null;
    }
    if (!change.kind) meta = { ts, origin, href: site?.href };
  }
  return !split && origins.size === 1 && !origins.has(undefined) ? null : windows;
}

export function playbackPages(tab, events, { steps, start, end, blocked, redact }) {
  const windows = pageWindows(tab, steps, end, blocked);
  if (!windows) return { events };
  const visible = [], views = [];
  for (const w of windows) {
    const ts = Math.max(w.ts, start);
    if (ts >= w.until) continue;
    let full = upperBound(events, ts, 'timestamp') - 1;
    while (full >= 0 && events[full].timestamp === ts && events[full].type !== 2) full--;
    if (events[full]?.type !== 2 || events[full].timestamp !== ts) continue;
    let from = full - 1;
    while (from >= 0 && events[from].type !== 4) from--;
    if (events[from]?.timestamp !== Math.max(start, w.meta)) continue;
    const offset = visible.length;
    visible.push(events[from]);
    for (let i = full; i < events.length && events[i].timestamp < w.until; i++) visible.push(events[i]);
    views.push({ ts, until: w.until, since: Math.max(start, w.since), offset, limit: visible.length,
      label: redact(new URL(w.origin).hostname) });
  }
  const gaps = [...tab.life, ...tab.failed].map(g => [Math.max(start, g.t0), Math.min(end + 1, g.open ? end + 1 : g.t1)]);
  if (tab.closedAt) gaps.push([Math.max(start, tab.closedAt), end + 1]);
  return { events: visible, views, gaps: gaps.filter(([from, to]) => from < to), label: 'Not shown' };
}
