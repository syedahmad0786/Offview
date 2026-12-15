#!/usr/bin/env node
// Counts what a recording holds of its pages, without opening a viewer: per tab and per segment (the stretch from
// one full snapshot to the next), the component hosts and how many have shadow content at the segment's start and
// end, the shadow-tree nodes the snapshot held and the ones added as changes, stylesheets linked against stored, and
// pictures shown against stored. An added node whose parent the recording does not have at that moment is counted by
// what it is (a frame's document, an adopted stylesheet, a shadow-tree node, an element, text) and by what became of
// its parent (taken out earlier, with what the parent was; added later in the same change or in a later one; never
// in the recording). Numbers only: no text, address or title of the recording is printed.
// Input: a session file with page content as recorded ("offview export ID --raw --out FILE", or Export JSON in the
// Library). A redacted export keeps too little to count from.
// Usage: node scripts/recording-counters.mjs FILE [--json]
import fs from 'node:fs';

const file = process.argv[2];
if (!file || file.startsWith('--')) { console.error('usage: node scripts/recording-counters.mjs FILE [--json]'); process.exit(2); }
const dump = JSON.parse(fs.readFileSync(file, 'utf8'));
const root = dump.dump && dump.dump.chunks ? dump.dump : dump;
if (!Array.isArray(root.chunks)) { console.error('not a session file: no chunks'); process.exit(2); }

const byTab = new Map();
for (const c of root.chunks) {
  if (!Array.isArray(c.events)) continue;
  if (!byTab.has(c.tabId)) byTab.set(c.tabId, []);
  for (const e of c.events) byTab.get(c.tabId).push(e);
}

// The page as the recording has it at one moment: id -> { parent, tag, host, shadow, kids, sheet, stored, img, saved }
function emptyPage() { return { nodes: new Map(), components: 0, gone: new Map(), first: new Map(), at: 0 }; }
function put(page, n, parent, counts) {
  if (!n || typeof n.id !== 'number') return;
  const a = n.attributes || {};
  const tag = n.type === 2 ? String(n.tagName || '').toLowerCase() : '';
  const rel = String(a.rel || '').toLowerCase();
  page.nodes.set(n.id, { parent, tag, host: n.isShadowHost === true, shadow: n.isShadow === true, kids: new Set(),
    sheet: tag === 'link' && (/\bstylesheet\b/.test(rel) || '_cssText' in a), stored: typeof a._cssText === 'string',
    img: tag === 'img', saved: tag === 'img' && (typeof a.rr_dataURL === 'string' || /^data:/i.test(String(a.src || ''))) });
  if (tag.includes('-')) page.components++;
  if (!page.first.has(n.id)) page.first.set(n.id, page.at);
  page.gone.delete(n.id);
  const p = page.nodes.get(parent);
  if (p) p.kids.add(n.id);
  if (counts) { counts.added++; if (n.isShadow === true) counts.shadowAdded++; if (n.isShadowHost === true) counts.hostsAdded++; }
  for (const c of n.childNodes || []) put(page, c, n.id, counts);
}
function drop(page, id) {
  const n = page.nodes.get(id);
  if (!n) return;
  for (const k of n.kids) drop(page, k);
  const p = page.nodes.get(n.parent);
  if (p) p.kids.delete(id);
  if (n.tag.includes('-')) page.components--;
  page.gone.set(id, n.tag === 'iframe' || n.tag === 'frame' ? 'frame' : n.host ? 'host' : n.shadow ? 'shadow-node' : n.tag ? 'element' : 'other');
  page.nodes.delete(id);
}
function measure(page) {
  let components = 0, hosts = 0, filled = 0, shadowNodes = 0, sheets = 0, sheetsStored = 0, images = 0, imagesSaved = 0;
  for (const n of page.nodes.values()) {
    if (n.shadow) shadowNodes++;
    if (n.tag.includes('-')) components++;
    if (n.sheet) { sheets++; if (n.stored) sheetsStored++; }
    if (n.img) { images++; if (n.saved) imagesSaved++; }
    let own = 0;
    for (const k of n.kids) if (page.nodes.get(k)?.shadow) own++;
    if (n.host || own) { hosts++; if (own) filled++; }
  }
  return { nodes: page.nodes.size, components, hosts, hostsFilled: filled, hostsEmpty: hosts - filled, shadowNodes, sheets, sheetsStored, images, imagesSaved };
}

const tabs = [];
let index = 0;
for (const events of byTab.values()) {
  events.sort((x, y) => (x.timestamp || 0) - (y.timestamp || 0));
  const segments = [];
  let page = null, seg = null;
  // an add without a recorded parent: what the node is, and what became of the parent
  const kindOf = (n) => (n.type === 0 ? 'frame-document' : n.attributes && 'data-abx-adopted' in n.attributes ? 'adopted-style' : n.isShadow === true ? 'shadow-node' : n.type === 2 ? 'element' : n.type === 3 ? 'text' : 'other');
  const settle = () => {
    if (!seg || !seg.missing) return;
    const kinds = {};
    for (const m of seg.missing) {
      const later = page.first.get(m.parent);
      const fate = m.gone ? 'parent-taken-out-earlier(' + m.gone + ')' : later === undefined ? 'parent-never-recorded' : later === m.at ? 'parent-later-in-same-change' : 'parent-in-a-later-change';
      const key = m.kind + ' / ' + fate;
      kinds[key] = (kinds[key] || 0) + 1;
    }
    seg.changes.parentMissingKinds = kinds;
    delete seg.missing;
  };
  const close = (until) => { settle(); if (seg) { seg.ms = Math.max(0, until - seg.from); seg.end = measure(page); delete seg.from; segments.push(seg); } };
  const assets = new Set();
  let styleEvents = 0, assetEvents = 0;
  for (const e of events) {
    if (!e) continue;
    if (e.type === 2 && e.data && e.data.node) {
      close(e.timestamp);
      page = emptyPage();
      put(page, e.data.node, 0, null);
      const start = measure(page);
      seg = { from: e.timestamp, start, changes: { added: 0, shadowAdded: 0, hostsAdded: 0, removed: 0, parentMissing: 0 } };
      seg.peakComponents = page.components;
      continue;
    }
    if (!page || !seg) continue;
    page.at++;
    if (e.type === 3 && e.data && e.data.source === 0) {
      for (const r of e.data.removes || []) { if (page.nodes.has(r.id)) seg.changes.removed++; drop(page, r.id); }
      for (const a of e.data.adds || []) {
        if (!a || !a.node) continue;
        if (!page.nodes.has(a.parentId)) { seg.changes.parentMissing++; (seg.missing || (seg.missing = [])).push({ parent: a.parentId, at: page.at, kind: kindOf(a.node), gone: page.gone.get(a.parentId) || '' }); }
        put(page, a.node, a.parentId, seg.changes);
      }
      if (page.components > seg.peakComponents) seg.peakComponents = page.components;
      for (const a of e.data.attributes || []) {
        const n = a && page.nodes.get(a.id);
        if (!n || !a.attributes) continue;
        if (typeof a.attributes._cssText === 'string') n.stored = true;
        if (n.img && (typeof a.attributes.rr_dataURL === 'string' || /^data:/i.test(String(a.attributes.src || '')))) n.saved = true;
      }
    } else if (e.type === 5 && e.data && e.data.tag === 'abx-style') {
      styleEvents++;
      const n = page.nodes.get(e.data.payload && e.data.payload.id);
      if (n) n.stored = true;
    } else if (e.type === 5 && e.data && e.data.tag === 'abx-asset') {
      assetEvents++;
      if (e.data.payload && typeof e.data.payload.url === 'string') assets.add(e.data.payload.url);
    }
  }
  close(events.length ? events[events.length - 1].timestamp || 0 : 0);
  const row = (root.tabs || []).find((t) => t.tabId === [...byTab.keys()][index]) || {};
  tabs.push({ tab: ++index, events: events.length, segments, styleEvents, assetEvents, assetsStored: assets.size,
    stylesMissing: row.stylesMissing || 0, assetsMissing: row.assetsMissing || 0 });
}

const total = { tabs: tabs.length, segments: 0, shellFirst: 0, shellFirstFilledLater: 0, hostsEmptyAtEnd: 0, hostsAtEnd: 0, shadowInSnapshots: 0, shadowAdded: 0, added: 0, parentMissing: 0, decayed: 0 };
for (const t of tabs) for (const s of t.segments) {
  total.segments++;
  // a page caught as a shell: at its snapshot it had fewer than half of the components it went on to have, or
  // hardly one of its components had its content yet
  s.shellFirst = s.peakComponents >= 4 && (s.start.components * 2 < s.peakComponents || s.start.hostsFilled * 4 < s.start.components);
  if (s.shellFirst) { total.shellFirst++; if (s.end.hostsFilled * 2 >= s.end.components) total.shellFirstFilledLater++; }
  // a page that began well and lost its component content on the way
  s.decayed = s.start.hosts >= 4 && s.start.hostsFilled * 4 >= s.start.hosts * 3 && s.end.hosts >= 4 && s.end.hostsFilled * 2 < s.end.hosts;
  if (s.decayed) total.decayed++;
  total.hostsEmptyAtEnd += s.end.hostsEmpty; total.hostsAtEnd += s.end.hosts;
  total.shadowInSnapshots += s.start.shadowNodes; total.shadowAdded += s.changes.shadowAdded; total.added += s.changes.added; total.parentMissing += s.changes.parentMissing;
  for (const [k, n] of Object.entries(s.changes.parentMissingKinds || {})) { total.parentMissingKinds ||= {}; total.parentMissingKinds[k] = (total.parentMissingKinds[k] || 0) + n; }
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ total, tabs }));
else {
  console.log('total ' + JSON.stringify(total));
  for (const t of tabs) {
    console.log('tab ' + t.tab + ': ' + t.events + ' events, ' + t.segments.length + ' segments, styles stored by event ' + t.styleEvents + ', missing ' + t.stylesMissing + ', pictures and fonts stored ' + t.assetsStored + ', missing ' + t.assetsMissing);
    t.segments.forEach((s, i) => console.log('  segment ' + (i + 1) + ' ' + Math.round(s.ms / 1000) + ' s' + (s.shellFirst ? ' shell-first' : '') + (s.decayed ? ' decayed' : '') +
      ': components ' + s.start.components + '→' + s.end.components + ', hosts filled ' + s.start.hostsFilled + '/' + s.start.hosts + '→' + s.end.hostsFilled + '/' + s.end.hosts +
      ', shadow nodes ' + s.start.shadowNodes + '→' + s.end.shadowNodes + ' (added as changes ' + s.changes.shadowAdded + ' of ' + s.changes.added + ')' +
      ', sheets stored ' + s.end.sheetsStored + '/' + s.end.sheets + ', pictures saved ' + s.end.imagesSaved + '/' + s.end.images + ', adds with no recorded parent ' + s.changes.parentMissing + (s.changes.parentMissing ? ' ' + JSON.stringify(s.changes.parentMissingKinds) : '')));
  }
}
