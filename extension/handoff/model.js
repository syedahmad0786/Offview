import { maskText, projectEvents } from '../agent/export.js';
import { agentTrace, sourceLabel } from '../core/agent-trace.js';
import { asideSpans, hideHome, hidePaths } from '../core/aside-display.js';
import { asideTranscript, chatHidden, taskLabel } from '../core/conversation.js';
import { exportPrivacyIssue } from '../core/export-privacy.js';
import { inlineContext, inlineText } from '../core/inline-text.js';
import { withoutScreens } from '../core/screen-model.js';
import { privateModel, stepText } from '../core/session.js';
import { problemRule, traceProblems } from '../core/trace-problems.js';
import { pointerReplayEvents } from '../stage/replay-pointer.js';

function documentStreams(tab, chunks) {
  if (!chunks || !tab.spans || tab.spans.length < 2) return snapshotRuns(tab.events);
  const pages = new Map();
  const own = chunks.filter(c => c?.tabId === tab.tabId).sort((a, b) => a.t0 - b.t0 || (a.seq || 0) - (b.seq || 0));
  for (const { pageId, events } of own) {
    if (!Array.isArray(events)) return snapshotRuns(tab.events);
    if (!pages.has(pageId)) pages.set(pageId, []);
    const page = pages.get(pageId);
    for (const e of events) page.push(e);
  }
  return [...pages.values()].map(events => globalThis.ABX.styles.applyPageStyles(events));
}

function snapshotRuns(events) {
  if (events.findIndex(e => e.type === 2) === events.findLastIndex(e => e.type === 2)) return [events];
  const runs = [], kinds = new Map();
  function conflicts(node) {
    if (!node) return false;
    if (node.id > 0) {
      const kind = node.type === 2 ? String(node.tagName).toLowerCase() : node.type;
      if (kinds.has(node.id) && kinds.get(node.id) !== kind) return true;
      kinds.set(node.id, kind);
    }
    return node.childNodes?.some(conflicts);
  }
  let start = 0;
  for (const [i, { type, data }] of events.entries()) {
    if (type === 3 && data.source === 0) for (const add of data.adds || []) conflicts(add.node);
    if (type !== 2 || !conflicts(data.node)) continue;
    runs.push(events.slice(start, i));
    start = i;
    kinds.clear();
    conflicts(data.node);
  }
  runs.push(events.slice(start));
  return runs;
}

function coveredNodes(events, selected, detect) {
  const covered = new Set(selected), children = new Map();
  const mark = (id, a) => {
    if (a && (a.email != null || a['data-hovercard-id'] != null || a['data-hovercard-owner-id'] != null ||
      a['data-name'] != null || a.itemprop === 'name' || /^From:/i.test(a['aria-label']) ||
      a.contenteditable != null || (a.href && detect.profileHandle(a.href)))) covered.add(id);
  };
  const visit = (node, parent) => {
    if (!node) return;
    if (parent != null) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(node.id);
    }
    if (/^(textarea|script|style|head|noscript|template|title)$/i.test(node.tagName)) covered.add(node.id);
    mark(node.id, node.attributes);
    for (const child of node.childNodes || []) visit(child, node.id);
  };
  for (const { type, data } of events) {
    if (type === 2) visit(data.node);
    if (type !== 3 || data.source !== 0) continue;
    for (const add of data.adds || []) visit(add.node, add.parentId);
    for (const a of data.attributes || []) mark(a.id, a.attributes);
  }
  for (const id of covered) for (const child of children.get(id) || []) covered.add(child);
  return covered;
}

// The texts that need the words around them. A well-known place: "Mr. <b>Porto</b>" is a person although its second text
// alone is not. A password or a code whose label stands in the element before it, and digits, an amount or an
// address split over elements.
// Keyed by node and text; returns (text, id) -> { lead, text, tail } or undefined. more: only to hide more.
function textContexts(events, detect) {
  const nodes = new Map(), found = new Map();
  if (!detect.mentionsPlace) return () => undefined;
  let fresh = [];
  const textOf = (n, depth = 0) => n.type === 3 ? n.text : depth > 6 ? '' : n.kids.map(k => textOf(k, depth + 1)).join('').slice(0, 240);
  // where a node stands among its siblings; counted again only when they changed, a page can have thousands in a row
  const place = n => {
    const { kids } = n.parent;
    if (kids[n.at] !== n) kids.forEach((k, i) => { k.at = i; });
    return n.at;
  };
  const nav = {
    parent: n => n.parent, tag: n => n.type === 3 ? '#text' : n.type === 2 ? n.tag : '', text: textOf,
    sibling: (n, dir) => n.parent?.kids[place(n) + dir],
  };
  // what is read before a text, also in the cell or the paragraph before its own
  const before = n => {
    for (let at = n, i = 0; at?.parent && i < 8; i++) {
      const kids = at.parent.kids;
      for (let k = place(at) - 1; k >= 0; k--) { const text = textOf(kids[k]); if (text.trim()) return text; }
      at = at.parent;
    }
    return '';
  };
  const secretContext = n => {
    const digits = /^\s*[\d -]{1,19}\s*$/.test(n.text);
    // a card number, a code or a key written over several elements is read as one word
    if (digits || /[\w-]{6}$|^[\w-]{6}/.test(n.text)) {
      const lead = inlineText(n, -1, nav), tail = inlineText(n, 1, nav);
      if (digits ? /\d\s*$/.test(lead) || /^\s*\d/.test(tail) : /\w$/.test(lead) && /^\w/.test(n.text) || /\w$/.test(n.text) && /^\w/.test(tail)) return { lead, text: n.text, tail, more: true };
    }
    const split = detect.runsOn(n.text, () => ({ lead: inlineText(n, -1, nav), tail: inlineText(n, 1, nav) }));
    if (split) return { ...split, more: true };
    if (!/\d/.test(n.text)) return null;
    const last = before(n), label = detect.currencyOnly(last) && /^\s*\d/.test(n.text) ? last.trim() + ' ' : detect.secretLabel(n.text, last);
    return label ? { lead: label, text: n.text, tail: '', more: true } : null;
  };
  const put = (node, parent, nextId) => {
    if (!node) return;
    const n = { type: node.type, tag: String(node.tagName || '').toLowerCase(), text: String(node.textContent || ''), parent, kids: [] };
    nodes.set(node.id, n);
    const next = parent && nextId != null ? parent.kids.indexOf(nodes.get(nextId)) : -1;
    if (parent) parent.kids.splice(next < 0 ? parent.kids.length : next, 0, n);
    if (n.type === 3) fresh.push([node.id, n]);
    for (const child of node.childNodes || []) put(child, n);
  };
  for (const { type, data } of events) {
    if (type === 2) { nodes.clear(); put(data.node, null); }
    else if (type === 3 && data.source === 0) {
      for (const { id } of data.removes || []) { const n = nodes.get(id); if (n?.parent) n.parent.kids = n.parent.kids.filter(k => k !== n); }
      for (const { node, parentId, nextId } of data.adds || []) put(node, nodes.get(parentId), nextId);
      for (const { id, value } of data.texts || []) { const n = nodes.get(id); if (n) { n.text = String(value || ''); fresh.push([id, n]); } }
    } else continue;
    for (const [id, n] of fresh) {
      const context = detect.mentionsPlace(n.text) ? inlineContext(n, nav) : secretContext(n);
      if (context) found.set(id + ':' + n.text, context);
    }
    fresh = [];
  }
  return (text, id) => found.get(id + ':' + text);
}

function patchStyle(style, changes) {
  const declarations = (style || '').split(';').filter(d => d && !Object.hasOwn(changes, d.split(':', 1)[0]));
  for (const [property, value] of Object.entries(changes)) {
    if (value === false) continue;
    declarations.push(property + ':' + (Array.isArray(value) ? value[0] + '!important' : value));
  }
  return declarations.join(';');
}

function trimStart(events, start) {
  if (!events.length || events[0].timestamp >= start) return events;
  const before = events.filter(e => e.timestamp < start);
  const after = events.slice(before.length);
  const meta = before.findLast(e => e.type === 4);
  if (!meta) return after;
  // the colour scheme the page was shown in at the cut: its last note, moved to the new start (stage/replay-scheme.js)
  const scheme = before.findLast(e => e.type === 5 && e.data?.tag === 'abx-scheme');
  const noted = scheme ? [{ ...scheme, timestamp: start }] : [];
  const first = before.findLastIndex(e => e.type === 2);
  const initial = [{ ...meta, timestamp: start }];
  if (first < 0) return initial.concat(noted, after);
  const snapshot = before[first];
  const nodes = new Map();
  function index(node) {
    nodes.set(node.id, node);
    for (const child of node.childNodes || []) index(child);
  }
  index(snapshot.data.node);
  for (const { type, data } of before.slice(first + 1)) {
    if (type !== 3) continue;
    const target = nodes.get(data.id);
    if (data.source === 4) Object.assign(meta.data, { width: data.width, height: data.height });
    if (data.source === 3 && target) {
      if (target.type === 0) snapshot.data.initialOffset = { left: data.x, top: data.y };
      else if (target.attributes) Object.assign(target.attributes, { rr_scrollLeft: data.x, rr_scrollTop: data.y });
    }
    if (data.source !== 0) continue;
    for (const { id, parentId } of data.removes) {
      const parent = nodes.get(parentId);
      if (parent?.childNodes) parent.childNodes = parent.childNodes.filter(n => n.id !== id);
    }
    for (const { node, parentId, nextId } of data.adds) {
      const siblings = nodes.get(parentId)?.childNodes;
      if (!siblings) continue;
      const next = siblings.findIndex(n => n.id === nextId);
      siblings.splice(next < 0 ? siblings.length : next, 0, node);
      index(node);
    }
    for (const { id, attributes } of data.attributes) {
      const attrs = nodes.get(id)?.attributes;
      if (!attrs) continue;
      for (const [key, value] of Object.entries(attributes)) {
        if (value == null) delete attrs[key];
        else if (key === 'style' && typeof value === 'object') attrs.style = patchStyle(attrs.style, value);
        else if (typeof value !== 'object') attrs[key] = value;
      }
    }
    for (const { id, value } of data.texts) {
      const node = nodes.get(id);
      if (node?.type === 3) node.textContent = value || '';
    }
  }
  return initial.concat({ ...snapshot, timestamp: start }, noted, after);
}

function pageNames() {
  const names = new Map();
  return key => {
    if (!names.has(key)) names.set(key, 'e' + names.size.toString(36));
    return names.get(key);
  };
}

export function projectVideoEvents(events, detect, maskedText) {
  const name = pageNames();
  return snapshotRuns(events).flatMap(stream => {
    const covered = coveredNodes(stream, [], detect);
    return projectEvents(stream, name, (s, id) => {
      if (!covered.has(id)) return s;
      maskedText?.add(id);
      return maskText(s);
    }, {
      pageUrl: href => /^https?:\/\//i.test(href) ? href : null,
      scopedStyles: true,
      videoFlex: true,
    });
  });
}

export function projectVideoChunks(chunks, trackMasks = false) {
  const pages = Map.groupBy(chunks, c => c.pageId);
  return Array.from(pages.values(), group => {
    const events = globalThis.ABX.styles.applyPageStyles(group.flatMap(c => c.events));
    const maskedText = trackMasks ? new Set() : null;
    return { ...group[0], t1: group.at(-1).t1, events: projectVideoEvents(events, globalThis.ABX.detect, maskedText),
      ...(maskedText && { maskedText }) };
  });
}

function pageEvents(tab, session, end, text, isPrivate, detect, chunks, options) {
  const full = [tab.url, tab.firstUrl, ...tab.navs.map(n => n.url)].some(isPrivate);
  const selected = (session.blurNodes || []).filter(n => n.tabId === tab.tabId).map(n => n.nodeId);
  const name = pageNames();
  const streams = full ? [tab.events] : documentStreams(tab, chunks);
  const safe = streams.flatMap(stream => {
    const events = stream.filter(e => e.timestamp >= tab.start && e.timestamp <= end);
    const covered = full ? null : coveredNodes(events, selected, detect);
    const around = full ? null : textContexts(events, detect);
    return projectEvents(events, name, (s, id) => {
      if (full || covered.has(id)) return maskText(s);
      const context = around(s, id);
      if (!context?.more) return context ? detect.redactInContext(context, options) : text(s);
      // what the text shows by itself stays hidden; the words around it can only hide more
      const alone = text(s), read = detect.redactInContext(context, options);
      return alone.replace(/[^]/g, (c, i) => (read[i] === '•' ? '•' : c));
    }, { scopedStyles: true });
  });
  if (streams.length > 1) {
    safe.sort((a, b) => a.timestamp - b.timestamp);
    if (tab.events[0]?.type === 4) safe.splice(0, safe.findIndex(e => e.type === 4));
  }
  for (const e of safe) if (e.type === 4) e.data.href = 'about:blank';
  const replay = pointerReplayEvents(safe);
  return session.trim ? trimStart(replay, session.trim.from) : replay;
}

function traceData(model, text, message) {
  const rows = model.traceRows || model.chat;
  const traceRows = rows.filter(m => !m.trace?.usage?.boundary).map(m => {
    if (m.trace?.usage) {
      const { usage, ...trace } = m.trace;
      m = { ...m, trace };
    }
    if (m.intent === 'thinking' || m.intent === 'checklist') return { ...m, intent: 'thinking', trace: null, text: '' };
    if (m.intent === 'trace') return { ...m, text: 'Used ' + (m.trace?.tool || m.trace?.skill || 'tool') };
    return m;
  });
  const visible = { ...model, traceRows };
  const trace = agentTrace(visible);
  if (!trace) return null;
  const source = s => ({ kind: s.kind, value: text(sourceLabel(s)), step: s.step, uses: s.uses, cited: s.cited });
  const usage = ({ name, count, first }) => ({ name: text(name), count, first });
  return {
    time: { ...trace.time, tools: trace.time.tools.map(t => ({ ...t, name: text(t.name) })) },
    steps: trace.steps.map(s => ({
      ts: s.ts, index: s.index, tabId: s.tabId, title: text(hidePaths(s.title)), group: s.group, durationMs: s.durationMs, afterMs: s.afterMs,
      sources: s.sources.map(source), tools: s.tools?.map(usage), skill: text(s.skill),
      ...(!s.reason?.hidden && s.reason && { reason: { text: text(hidePaths(s.reason.text)) } }),
    })),
    groups: trace.groups.map(g => ({ name: text(g.name), kind: g.kind, items: g.items.map(source) })),
    sources: trace.sources.map(source), tools: trace.tools.map(usage), skills: trace.skills.map(usage),
    problems: traceProblems(visible).map(p => ({
      kind: p.kind, ts: p.ts, tabId: p.tabId, title: text(hidePaths(p.title || '')), rule: problemRule(p),
    })),
    requests: trace.requests.map(message),
    replies: trace.replies.map(m => ({ ...message(m), sources: m.sources.map(source) })),
  };
}

export function handoffModel(model, { opts, isPrivate, detect, hideChat, omittedScreens, exclude = new Set() }) {
  const issue = exportPrivacyIssue(model.session, opts);
  if (issue) throw new Error(issue.message);
  const pages = withoutScreens(model);
  const tabs = pages.tabs.filter(t => !exclude.has(t.tabId) && t.start <= pages.end);
  const steps = pages.steps.filter(s => !exclude.has(s.tabId));
  const safe = privateModel({ ...pages, tabs, steps }, isPrivate);
  const { start, end, session } = safe;
  const picked = (session.blurNodes || []).map(n => n.text).filter(Boolean);
  const options = { ...opts, terms: [...(opts.terms || []), ...picked] };
  const text = s => detect.redactText(String(s ?? ''), options);
  const message = m => ({
    ts: m.ts, role: m.role, intent: m.intent,
    spans: asideSpans({ ...m, text: text(m.text) }, { across: true }).map(span => ({ ...span, text: text(span.text) })),
  });
  const hidden = hideChat || chatHidden(session);
  const chat = hidden ? [] : asideTranscript(safe.chat || []).map(message);
  const trace = hidden ? null : traceData(safe, text, message);
  const data = {
    title: hideHome(text(session.name || 'Recorded session')), recorded: session.startedAt || start, start, end,
    omittedPictures: !!(session.tabVideo || model.tabs.some(t => t.video)),
    omittedScreens: !!(omittedScreens || model.tabs.some(t => t.kind === 'screen') || session.screenLanes?.length),
    chat, trace, chatLabel: taskLabel(safe.chat), hidden: !!(hidden && safe.chat?.length),
    tabs: safe.tabs.map(t => ({ tabId: t.tabId, start: Math.max(t.start, start), label: hideHome(text(session.trim ? t.name : t.title || t.name)) })),
    steps: safe.steps.map(s => ({
      ts: s.ts, tabId: s.tabId, label: hideHome(text(stepText(s))), ...(s.kind === 'note' && { note: hideHome(text(s.text)) }),
    })),
  };
  if (!data.tabs.length && !chat.length) throw new Error('No pages or visible conversation to export. Use Video for screen recordings.');
  return { data, tabs, redact: text, project: (tab, source) => pageEvents(tab, session, end, text, isPrivate, detect, source?.chunks ?? model.raw?.chunks, options) };
}
