// Agent text output policy (status, tabs, list, get, SOP). The same detectors and options Studio uses for Blur and
// Copy SOP: placeholders such as [email] (ABX.detect.placeholderText) with the person's blur terms, the session's
// self identifiers and site words, and its typed-echo tags, so text the person sees hidden in Studio is
// hidden from agents too. Addresses are reduced to their origin structurally. Steps on "Blur all text" (private)
// sites say only what kind of action happened. Session files use the closed projection in export.js instead.
// Pure: takes the detector and privacy modules as arguments.
import { leftUnfinished } from '../core/password-cleaning.js';
import { originOf } from './export.js';
import { autoExportSummary } from './auto-export.js';
import { asideSummary } from './aside-tabs.js';
import { CHAT_HIDDEN, protectedStep } from '../core/conversation.js';
import { chatReport } from '../core/chat-lane.js';
import { interactionTime, recordingTime } from '../core/summary.js';
import { countSteps } from '../core/session.js';
import { agentAmounts, handWords, settingsAmounts, uncovered } from '../core/studio-page.js';

export function detectorOptions(settings, { texts = [], urls = [], typed = null, knownNames = null, self: selfExtra = null, session = null } = {}, detect) {
  const b = (settings && settings.blur) || {};
  const self = (detect && detect.selfIdentifiers ? detect.selfIdentifiers(texts.concat(urls)) : []).concat(selfExtra || []);
  const site = detect && detect.siteWords ? detect.siteWords(urls.filter(Boolean)) : new Set();
  const opts = { amounts: session ? agentAmounts(settings, session) : settingsAmounts(settings), names: b.names !== false, companies: b.names !== false, terms: [...(Array.isArray(b.terms) ? b.terms : []), ...handWords(session)], self, site };
  if (typed && typed.key && Array.isArray(typed.h) && typed.h.length) opts.typed = { key: typed.key, h: new Set(typed.h), agents: true };
  if (knownNames && knownNames.length && opts.names) opts.knownNames = knownNames.slice();
  return opts;
}

// Returns { on, opts, text(s), url(u) }. raw === true returns the identity.
export function textRedactor(detect, settings, ctx = {}, raw = false) {
  if (raw) return { on: false, opts: null, text: (s) => (s == null ? s : String(s)), url: (u) => (u == null ? u : String(u)) };
  const origin = (u) => (u ? originOf(u) || '' : u);
  if (!detect || !detect.placeholderText) {
    // Without detectors nothing can be told apart: hide all text rather than leak it.
    return { on: true, opts: null, text: (s) => (s == null || s === '' ? s : '[hidden]'), url: (u) => (u ? origin(u) && '[hidden]' : u) };
  }
  // bare: the recording leaves without blur, only with what the person hid by hand (ctx.bare: the single items)
  const opts = ctx.bare ? uncovered(detectorOptions(settings, ctx, detect), ctx.bare) : detectorOptions(settings, ctx, detect);
  const cache = new Map();
  return {
    on: true, opts,
    // addresses are cut to their origin, and the origin itself goes through the detectors (an IP becomes [ip])
    url(u) { return u ? this.text(origin(u)) : u; },
    text(s) {
      if (s == null || s === '') return s;
      s = String(s);
      if (cache.has(s)) return cache.get(s);
      const r = detect.placeholderText(opts.typed && detect.redactLongTyped ? detect.redactLongTyped(s, opts.typed) : s, opts);
      if (cache.size < 5000) cache.set(s, r);
      return r;
    },
  };
}

export function sessionContext(session, tabs, steps = []) {
  const texts = [], urls = [];
  for (const t of tabs || []) { if (t.title) texts.push(t.title); if (t.url) urls.push(t.url); }
  for (const s of steps || []) { if (s.title) texts.push(s.title); if (s.url) urls.push(s.url); }
  if (session && session.name) texts.push(session.name);
  return { texts, urls, typed: session && session.typed, session: session || null };
}

const n = (x) => (Number.isFinite(x) ? x : 0);

export function sessionSummary(s, R, { activeId = null, now = Date.now(), steps } = {}) {
  const recording = activeId != null && s.id === activeId && s.endedAt == null;
  const time = recordingTime(s, recording, now);
  return {
    id: s.id,
    name: leftUnfinished(s) ? '' : R.text(s.name || ''), // named after its pages
    ...time, recording,
    ...(steps && { interactionTime: interactionTime(steps, time) }),
    keep: !!s.keep,
    quality: s.quality || (s.settings && s.settings.quality) || null,
    strict: !!(s.settings && s.settings.strictPrivacy),
    scope: s.scope ? s.scope.mode || null : null,
    startedBy: s.startedBy ? { agent: s.startedBy.agent || null, via: s.startedBy.via || null } : null,
    imported: !!s.imported,
    ...(s.chatTruncated && { chatTruncated: true }),
    ...(s.chatSource && { chat: chatReport(s, { now }) }),
    // steps: the number Studio and the Library show (core/session.js countSteps), counted from the rows when the
    // caller has them; a recording saved before that number was kept says how many rows it has
    tabs: n(s.tabCount), capturedTabs: n(s.capturedTabs), steps: n(steps?.length ? countSteps(steps, s) : s.stepsShown ?? s.stepCount), interactions: n(s.interactions),
    ...(s.helperCompletion && { helperCompletion: {
      issued: n(s.helperCompletion.issued), finished: n(s.helperCompletion.finished), unfinished: n(s.helperCompletion.unfinished),
      partial: s.helperCompletion.unfinished > 0,
    } }),
    ...(s.asideReport && { aside: asideSummary(s, (x) => R.text(x)) }),
    bytesStored: n(s.bytesStored),
    sites: (s.hosts || []).slice(0, 12).map((h) => ({ host: R.text(h.host || ''), name: R.text(h.name || ''), interactions: n(h.interactions), tabs: n(h.tabs) })),
    ...(s.autoExport ? { autoExport: autoExportSummary(s.autoExport) } : {}),
    ...interruption(s),
    ...(s.damaged && typeof s.damaged === 'object' ? { damaged: { chunks: n(s.damaged.chunks), all: s.damaged.all === true } } : {}),
  };
}

// A recording a crash ended (stopReason interrupted): when it was restored and the last moment that was kept.
export function interruption(s) {
  const i = s && s.interrupted;
  if (!i || typeof i !== 'object') return {};
  const at = Number(i.at), keptUntil = Number(i.keptUntil);
  return { interrupted: { at: Number.isFinite(at) ? at : null, keptUntil: Number.isFinite(keptUntil) ? keptUntil : null } };
}

export function tabSummary(t, R, isPrivate = () => false) {
  const priv = isPrivate(t.url);
  return { tabId: t.tabId, windowId: t.windowId == null ? null : t.windowId, status: t.status || null, title: priv ? '' : R.text(t.title || ''), url: R.url(t.url || ''), private: priv, firstSeen: t.firstSeen || null, lastSeen: t.lastSeen || null, ...(t.stylesMissing > 0 ? { stylesMissing: n(t.stylesMissing) } : {}), ...(t.chat && { chat: true }) };
}

const GENERIC = { click: ['Clicked', 'an item'], type: ['Typed in', 'a field'], select: ['Chose', 'an option'], toggle: ['Changed', 'a setting'], key: ['Pressed', 'a key'] };
function hostOf(u) { try { return new URL(u).hostname; } catch (e) { return ''; } }

// A step on a private site (by its own URL, else its tab's) keeps only its kind, like Studio's exports. chatHidden:
// the person hid this recording's conversation text (core/conversation.js maskChat): a message says only who and when.
export function stepSummary(st, R, start, textOf, { isPrivate = () => false, tabUrl = '', chatHidden = false } = {}) {
  st = protectedStep(st);
  if (st.kind === 'note') {
    const note = { ts: st.ts, t: Math.max(0, n(st.ts) - n(start)), tabId: Number.isInteger(st.tabId) ? st.tabId : null, kind: 'note', text: R.text(String(st.text || '')) };
    const title = st.target || st.label;
    if (title) note.title = R.text(String(title));
    if (st.agent) note.agent = R.text(st.agent);
    return note;
  }
  if (st.kind === 'chat') {
    const role = st.role === 'person' ? 'person' : 'agent';
    const msg = { ts: st.ts, t: Math.max(0, n(st.ts) - n(start)), tabId: null, kind: 'chat', role, text: chatHidden ? CHAT_HIDDEN : R.text(String(st.text || '')) };
    if (st.intent) msg.intent = String(st.intent);
    if (st.agent) msg.agent = R.text(st.agent);
    return msg;
  }
  let s = st;
  if (st.kind !== 'marker' && isPrivate(st.url || tabUrl)) {
    s = Object.assign({}, st, { context: '', title: '' });
    const g = GENERIC[st.kind];
    if (g) { s.verb = g[0]; s.target = g[1]; s.label = g[0] + ' ' + g[1]; }
    else if (st.kind === 'nav' || st.kind === 'spa') { const h = hostOf(st.url || ''); s.verb = 'Went to'; s.target = h || 'a page'; s.label = 'Went to ' + (h || 'a page'); }
  }
  const out = { ts: s.ts, t: Math.max(0, n(s.ts) - n(start)), tabId: s.tabId, kind: s.kind, text: R.text(textOf ? textOf(s) : s.label || '') };
  if (s.verb) out.verb = R.text(s.verb);
  if (s.target) out.target = R.text(s.target);
  if (s.context) out.context = R.text(s.context);
  if (s.url) out.url = R.url(s.url);
  if (s.title) out.title = R.text(s.title);
  if (s.agent) out.agent = R.text(s.agent);
  if (s !== st) out.private = true;
  return out;
}

// Settings as agents see them: client names typed under blur terms are a count.
export function publicSettings(s) {
  const b = s.blur || {};
  return {
    quality: s.quality, strictPrivacy: !!s.strictPrivacy, strictSites: (s.strictSites || []).slice(),
    exclusions: (s.exclusions || []).slice(), presets: (s.presets || []).slice(), privateSites: (s.privateSites || []).slice(),
    recordCanvas: !!s.recordCanvas, recordIframes: s.recordIframes !== false, recordScope: s.recordScope || 'all',
    openViewerOnStop: s.openViewerOnStop !== false, cleanup: Object.assign({}, s.cleanup),
    blur: { enabled: b.enabled !== false, amounts: settingsAmounts(s), names: b.names !== false, termsCount: (b.terms || []).length },
  };
}
