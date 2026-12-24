import '../shared/words.js';
import '../shared/given-names.js';
import '../shared/place-names.js';
import '../shared/detect.js';
import '../shared/privacy.js';
import { agentTrace, sourceLabel } from './agent-trace.js';
import { asideSpans } from './aside-display.js';
import { chatHidden } from './conversation.js';
import { exportPrivacyIssue } from './export-privacy.js';
import { privateModel, stepText } from './session.js';
import { handWords } from './studio-page.js';
import { blurOptions, sessionSelfTerms, sessionSiteWords } from './studio-sop.js';
import { pageSource } from './trace-facts.js';
import { validTime } from './format.js';

const { detect, privacy } = globalThis.ABX;
const visits = new Set(['open', 'visit', 'nav', 'spa']);
const masked = /•+|\[(?:email|name|phone|number|card|address|amount|id|secret|handle|ip|typed|hidden|local file)\]/gi;

export function groupOf(ts, now = Date.now()) {
  if (!validTime(ts)) return 'Earlier';
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days = (today.getTime() - ts) / 86400000;
  return days <= 0 ? 'Today' : days <= 1 ? 'Yesterday' : days <= 6 ? 'This week' : 'Earlier';
}

export function displayName(s) {
  const n = String(s.name || '').trim();
  if (!n) return 'Untitled recording';
  return s.autoName ? n.replace(/\s+·\s+[^·]*\d[^·]*$/, '') || n : n;
}

const dateFormats = [{ day: 'numeric', month: 'long', year: 'numeric' }, { month: 'short', day: 'numeric' },
  { weekday: 'long' }, { hour: '2-digit', minute: '2-digit' }].map(opts => new Intl.DateTimeFormat([], opts));

function dates(ts) {
  if (!validTime(ts)) return '';
  const d = new Date(ts);
  return [groupOf(ts), ...dateFormats.map(f => f.format(d)), d.toISOString().slice(0, 10)].join(' ');
}

export function conceal(text, opts) {
  return detect.redactText(detect.redactLongTyped(String(text || ''), opts.typed), opts)
    .replace(masked, '•••').replace(/\s+/g, ' ').trim();
}

function maskFragments(parts, opts) {
  const mask = text => detect.redactLongTyped(text, opts.typed) === text
    ? detect.redactText(text, opts) : '•'.repeat(text.length);
  const joined = mask(parts.join(''));
  const separated = mask(parts.join(' '));
  let offset = 0;
  return parts.map((part, index) => {
    let out = '';
    for (let i = 0; i < part.length; i++, offset++) {
      out += separated[offset + index] === '•' ? '•' : joined[offset];
    }
    return out;
  });
}

function fragmentLabel(parts) {
  return parts.join('').replace(/(?<=[\p{L}\p{N}_])(?=•)|(?<=•)(?=[\p{L}\p{N}_])/gu, ' ');
}

export function maskedMessage(message, opts) {
  const parts = asideSpans(message).map(span => span.text);
  return conceal(parts.length > 1 ? fragmentLabel(maskFragments(parts, opts)) : parts[0], opts);
}

export function recordingDocument(model, settings = {}, key = null) {
  const { session, start, end } = model;
  const typed = key && session.typed?.h?.length ? { key, h: new Set(session.typed.h) } : null;
  const issue = exportPrivacyIssue(session, { typed });
  if (issue) throw new Error(issue.message);
  const opts = blurOptions(settings, { typed, self: sessionSelfTerms(model, detect), site: sessionSiteWords(model, detect) });
  opts.terms = [...opts.terms, ...(session.blurNodes || []).map(b => b.text).filter(Boolean), ...handWords(session)];
  const clean = text => conceal(text, opts);
  const privateUrls = new Map();
  const safe = privateModel(model, url => {
    if (!privateUrls.has(url)) privateUrls.set(url, !!url && !!privacy.privateFor(url, settings));
    return privateUrls.get(url);
  });
  const moments = [];
  function add(kind, ts, label, tabId, change) {
    if (!Number.isFinite(ts) || ts < start || ts > end) return;
    const fragments = Array.isArray(label) ? maskFragments(label, opts) : null;
    const text = clean(fragments ? fragmentLabel(fragments) : label);
    if (text && text !== '•••') moments.push({ kind, t: ts - start, text, tabId, ...(change != null && { change }), ...(fragments && { fragments }) });
  }
  const tabs = new Map(safe.tabs.filter(t => !t.errorOnly && t.kind !== 'screen').map(t => [t.tabId, t]));
  const seen = new Set();
  function visit(tab, ts, url, title, navigation) {
    if (ts < start || ts > end) return;
    const page = pageSource(url);
    if (!page) return;
    const ref = `${tab.tabId}:${page.value}`;
    if (!navigation && seen.has(ref)) return;
    seen.add(ref);
    const label = sourceLabel(page);
    const name = title || (tab.url === url && tab.title);
    const first = !navigation && url === tab.firstUrl && tab.start >= start ? tab.start : ts;
    const line = navigation && !navigation.urlPartial ? stepText(navigation) : '';
    const detail = line && !line.includes(label) && !/https?:|[?#]/i.test(line) ? line : '';
    const parts = [label, detail];
    if (name && name !== label && !detail.includes(name)) parts.push(name);
    add('page', first, parts.filter(Boolean).join(' · '), tab.tabId);
  }
  for (const s of safe.steps) {
    const tab = tabs.get(s.tabId);
    if (tab && s.url) {
      const navigation = visits.has(s.kind);
      visit(tab, s.ts, s.url, s.title, navigation ? s : null);
      if (navigation) continue;
    }
    const label = stepText(s);
    const detail = s.kind === 'note' ? s.text : s.context;
    add('step', s.ts, detail && !label.includes(detail) ? `${label} · ${detail}` : label, s.tabId);
  }
  for (const tab of tabs.values()) {
    if (tab.start >= start) visit(tab, tab.start, tab.firstUrl || tab.url);
    for (const n of tab.navs) if (n.ts >= start && n.ts <= end) visit(tab, n.ts, n.url, n.title);
  }
  if (!chatHidden(session)) {
    const trace = agentTrace({ ...safe, chat: safe.traceRows || safe.chat, tabs: [], steps: [] });
    const toolLabels = new Set();
    for (const step of trace?.steps || []) {
      for (const s of step.sources) add(s.kind, step.ts, sourceLabel(s));
      for (const tool of step.tools || []) add('tool', step.ts, tool.name);
      if (step.tools?.length && step.title.startsWith('Used ')) toolLabels.add(step.title);
      if (step.skill) {
        add('skill', step.ts, step.skill);
        toolLabels.add(`Used ${step.skill} skill`);
      }
    }
    let change = 0;
    for (const m of safe.chat) {
      if (m.change && !session.codeHidden) {
        if (m.change.hidden !== 'sensitive') add('file', m.ts, m.change.file, undefined, change);
        change++;
      }
      const kind = m.role === 'person' ? 'request' : m.intent === 'command' ? 'command' : 'step';
      if (kind === 'step' && !['plan', 'question', 'action'].includes(m.intent)) continue;
      if (m.intent === 'action' && toolLabels.has(m.text)) continue;
      const parts = asideSpans(m).map(span => span.text);
      add(kind, m.ts, parts.length > 1 ? parts : parts[0]);
    }
  }
  const sites = (session.hosts || []).flatMap(h => [h.host, h.name]).filter(Boolean).map(clean);
  return { id: session.id, name: clean(displayName(session)), date: dates(session.startedAt), sites,
    moments: moments.sort((a, b) => a.t - b.t) };
}

export function maskLearned(doc, opts) {
  const learned = opts.knownNames?.length || opts.self?.length;
  if (learned) {
    doc.name = conceal(doc.name, opts);
    doc.sites = doc.sites.map(text => conceal(text, opts));
  }
  for (const m of doc.moments) {
    if (learned && m.fragments) m.text = fragmentLabel(maskFragments(m.fragments, opts));
    if (learned) m.text = conceal(m.text, opts);
    if (m.fragments) delete m.fragments;
  }
}

export function queryWords(query) {
  return [...new Set(query.trim().toLowerCase().split(/\s+/).map(w => w.replace(/^https?:\/\//, '').replace(/\/$/, '')).filter(Boolean))];
}

export function matchingMoments(doc, words) {
  if (!words.length || words.some(w => w.includes('•'))) return null;
  const matches = text => {
    const lower = text.toLowerCase();
    return words.every(w => lower.includes(w));
  };
  const moments = doc.moments.filter(m => matches(m.text));
  if (!moments.length && !matches([doc.name, doc.date, ...doc.sites].join(' '))) return null;
  return { id: doc.id, name: doc.name, moments, site: doc.sites.find(matches) };
}
