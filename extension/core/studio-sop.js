// Copy SOP: one path for Studio's button, the Library card and the control panel's recent list. Redacted Markdown
// with the recording's typed-text protection (export-privacy.js), learned names (names.js) and private-site rules
// (REVIEW 8.9). A recording not open in Studio is read the way Studio opens it.
import { buildSopMarkdown } from './sop.js';
import { modelWindowReceipt } from './window-coverage.js';
import { studioSopOptions } from './names.js';
import { exportPrivacyIssue } from './export-privacy.js';
import { buildReplayOverview, buildSession, privateModel } from './session.js';
import { withoutScreens } from './screen-model.js';
import { LONG_REPLAY_MS } from './replay-window.js';
import { withoutFailedPages } from './export-scenes.js';
import { buildSkill } from './skill.js';

// Self identifiers (REVIEW 8.9): account emails in this session's tab titles and URLs. Derived, never stored.
export function sessionSelfTerms(m, D) {
  const texts = [];
  for (const t of m.tabs) {
    texts.push(t.title, t.url, t.firstUrl);
    for (const n of t.navs || []) texts.push(n.title, n.url);
  }
  for (const s of m.steps) if (s.url || s.title) texts.push(s.url, s.title);
  return new Set(D && D.selfIdentifiers ? D.selfIdentifiers(texts) : []);
}

// Host labels of every page in the session ("google", "gemini"): never blurred as learned words (REVIEW 8.9).
export function sessionSiteWords(m, D) {
  const urls = [];
  for (const t of m.tabs) { urls.push(t.url, t.firstUrl); for (const n of t.navs || []) urls.push(n.url); }
  return D && D.siteWords ? D.siteWords(urls.filter(Boolean)) : new Set();
}

// Detector options from the privacy settings and what is known about this recording.
export function blurOptions(settings, { knownNames = [], self = [], site = new Set(), typed = null, blurNodes = [] } = {}) {
  const b = settings?.blur || { amounts: false, names: true, terms: [] };
  const picked = blurNodes.map(n => typeof n?.text === 'string' ? n.text.trim() : '').filter(t => t.length >= 2 && t.length <= 60);
  return { amounts: !!b.amounts, names: b.names !== false, terms: [...(b.terms || []), ...picked], knownNames: [...knownNames], self: [...self], site, typed };
}

export const sopStepCount = (md) => md.split('\n').filter((l) => /^\d+\. /.test(l)).length;

// state: { model, replay?, rangeSource?, db? } as Studio holds it. Throws an Error whose message is shown as is.
export async function studioSopMarkdown(state, opts, { isPrivate, D, range = null }) {
  const issue = exportPrivacyIssue(state.model.session, opts);
  if (issue) throw new Error(issue.message);
  const full = await studioSopOptions(state, opts, D);
  const pages = withoutScreens(state.model), usable = withoutFailedPages(pages);
  const md = buildSopMarkdown(privateModel(usable, isPrivate), { blur: true, detect: D, opts: full, range, capture: modelWindowReceipt(state.model) });
  return { md, steps: sopStepCount(md), failedLeftOut: usable !== pages };
}

export async function studioSkill(state, opts, { D, isPrivate, range = null }) {
  const full = await studioSopOptions(state, opts, D);
  return buildSkill(state.model, { D, isPrivate, opts: full, range });
}

// Why a finished recording cannot give its SOP yet (null when it can). Running recordings are not offered at all.
export function sopNotReady(s) {
  if (!s || s.discardedAt) return 'This recording is no longer available.';
  if (!s.endedAt) return 'Stop the recording first.';
  if (s.pendingScreenTrim || (s.indexedReplay && !s.sourceRevision)) return 'Still saving this recording. Try again in a moment.';
  return null;
}

// A recording by id, outside Studio: { dbm (db.js), settings (privacy settings with defaults), P (ABX.privacy),
// D (ABX.detect), relabel?(url, kind), lanes?(id) -> screen lane records }.
export async function recordingSopMarkdown(id, options) {
  return recordingDocument(id, options, studioSopMarkdown);
}

export async function recordingSkill(id, options) {
  return recordingDocument(id, options, studioSkill);
}

async function recordingDocument(id, { dbm, settings, P, D, relabel = null, lanes = async () => [] }, build) {
  const db = await dbm.openDB();
  try {
    const { model, replay, opts } = await recordingForExport(db, id, { dbm, settings, D, relabel, lanes });
    const isPrivate = (url) => !!(P && P.privateFor && url && P.privateFor(url, settings));
    return await build({ model, replay, db, dbm }, opts, { isPrivate, D });
  } finally { db.close(); }
}

export async function recordingForExport(db, id, { dbm, settings, D, relabel, lanes, preferIndex = false }) {
  const session = await dbm.get(db, 'sessions', id);
  const why = sopNotReady(session);
  if (why) throw new Error(why);
  const screens = lanes ? await lanes(id).catch(() => []) : [];
  const relabelOpts = relabel ? { relabel: (s) => relabel(s.url, s.kind) } : {};
  let model = null, replay = false;
  if ((preferIndex || session.endedAt - session.startedAt >= LONG_REPLAY_MS) && session.indexedReplay) {
    const index = await dbm.loadReplayIndex(db, session);
    if (index) {
      const [tabs, steps] = await Promise.all(['tabs', 'steps'].map((store) => dbm.getAllBySession(db, store, id)));
      model = buildReplayOverview(index, tabs, steps, { ...relabelOpts, screens });
      replay = true;
    }
  }
  if (!model) model = buildSession({ ...(await (dbm.loadSession || dbm.dumpSession)(db, id)), screens }, relabelOpts);
  let typed = null;
  if (Array.isArray(session.typed?.h) && session.typed.h.length) {
    const key = await dbm.get(db, 'abxEchoKeys', id);
    if (key) typed = { key, h: new Set(session.typed.h) };
  }
  const opts = blurOptions(settings, { self: sessionSelfTerms(model, D), site: sessionSiteWords(model, D), typed });
  return { model, replay, opts };
}
