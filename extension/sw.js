// Offview service worker: recording control, the 'abx' port protocol (ack + idempotent gzip writes),
// tab lifecycle, navigation steps, session summary, storage management and the toolbar.
import './shared/privacy.js';
import './shared/recorder.js';
import './shared/words.js';
import './shared/detect.js';
import './shared/sanitize.js';
import './shared/blank.js';
import './shared/styles.js';
import './shared/diag.js';
import { sweepVideoSpools } from './core/video-spool-files.js';
import * as dbm from './db.js';
import {
  openDB, get, put, editSessionRecord, getAllBySession, countBySession, writeChunk, writeSharedChunk, gzip, recount, tabChunkCounts,
  listSessions, loadSession, dumpSession, createSession, deleteSession, trimSession, compactSession, hasBlob, txDone, CHUNK_GRACE_MS as GRACE_MS,
  finalizeReplaySource, editReplaySource, writeChatRows,
} from './db.js';
import { navStep, navLabel, createNavDeduper } from './core/routes.js';
import { planCleanup, sessionBytes, diskScale } from './core/storage.js';
import { autoName } from './core/naming.js';
import { sessionHealth, taskPageGap, vanishedTabs, mergeVanished } from './core/health.js';
import { summarize, hostOf } from './core/summary.js';
import { CONTENT_FILES, CONTENT_MATCHES, excludeMatchesFor, tabStatus } from './core/inject.js';
import { isEligibleTab } from './core/eligible.js';
import { SCOPE_MODES, normalizeScope, inScope, registersForAllPages, withTab, withoutTab, validGroupId, preexistingTab } from './core/scope.js';
import { createActiveSessions, normalizeAutopilot, stopDeadline, videoChoiceFields, withFirstTab, withOccupancy, afterRestart } from './core/active-sessions.js';
import { normalizeMembership, memberOf, owns, admitsTab, followOpener, pinMember, forgetMember, replaceMember, orphaned, preexisting, inBaseline, withBaseline } from './core/session-membership.js';
import { discardReturn, cacheReturn } from './core/tab-return.js';
import { sharedSettings, sameMembers, emptyRecord, pageOf, openEpoch, epochOf, startEpoch, closeEpochs, admits, admitted, typedByMember } from './core/capture-epochs.js';
import { recentRecordings, isAccidental, recordingSummary } from './core/recordings.js';
import { buildSession, stepText, privateModel } from './core/session.js';
import { buildSopMarkdown } from './core/sop.js';
import { recordingSkill } from './core/studio-sop.js';
import { buildHandoff } from './handoff/export.js';
import { chatMid, planMark, CHAT_PER_RECORDING, codingRow, studioOnly } from './core/conversation.js';
import { traceFacts } from './core/trace-facts.js';
import { changeReader } from './core/code-changes.js';
import { withoutFailedPages } from './core/export-scenes.js';
import { learnedNames, sopOptions } from './core/names.js';
import { installAgent, bridge } from './agent/sw-agent.js';
import { cancelHelperWait, delegatePage, helperCompletion, joinDelegate } from './agent/aside-delegation.js';
import { importAside, fromStudio } from './agent/aside-chat.js';
import { AgentError, BRIDGE_KEY } from './agent/protocol.js';
import { asideConsent, codingConsent, getConsent } from './agent/consent.js';
import { answerCoding, readCodingTask, recordCoding } from './agent/coding-record.js';
import { answerAside, promptAside, recordAside, TURN_MS } from './agent/aside-record.js';
import { keyTag, grantHandle, HANDLE_RE } from './core/authority.js';
import { createSafe } from './safe/store.js';
import { createBackup } from './safe/backup.js';
import { agentVideoRunner } from './agent/video.js';
import { exportTabs } from './agent/export-tabs.js';
import { installAgentMedia } from './agent/media-sw.js';
import { createPurges, runPurge } from './core/purges.js';
import { configureAutoExport, autoExportOnStop, resumeAutoExports, autoExportAlarm, AUTO_EXPORT_AGENT } from './agent/auto-export.js';
import { installScreen, screenCommand, SCREEN_CMDS, addMarker as addScreenMarker, laneSummary, trimScreens, startShare, stopShare, takeApp, liveScreenActivity, windowCapture } from './screen/sw-screen.js';
import { screenPort, stopWindows } from './screen/native-capture.js';
import { windowReceipt } from './core/window-coverage.js';
import { createTelemetry } from './core/telemetry-sender.js';
import { grantedTo, editGrants, joinSources, movedGrants } from './core/grants.js';

const P = globalThis.ABX.privacy;
const SUMMARY_MS = 10000;
const COLLAPSE_MS = 1000;        // duplicate lifecycle signals from content + tabs API
const SCRIPT_ID = 'abx';
const RED = '#D92D20';
const ICONS = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png', 48: 'icons/icon-48.png' };
const REC_ICONS = { 16: 'icons/rec-16.png', 32: 'icons/rec-32.png', 48: 'icons/rec-48.png' };

let dbp = null;
const db = () => (dbp || (dbp = openDB()));
// Deletes owed by a store that has not finished them (core/purges.js).
const purges = createPurges(chrome.storage.local);
// The second copy of every recording, outside IndexedDB (safe/store.js).
const backup = createBackup({ bridge, db, safe: () => safe, log: (event, data) => diag(event, data) });
const safe = createSafe({
  db, mirror: backup,
  bootId: async () => (await chrome.storage.session.get('abxBoot').catch(() => ({}))).abxBoot || '',
  liveIds: async () => new Set([(await getState()).recording ? (await getState()).sessionId : null, ...(await registry.list()).map((a) => a.sessionId)].filter(Boolean)),
  // a row the journal took before typed text could be removed from it keeps its site and nothing typed
  coarsen: (row) => ({ ...row, ...fallbackMeta(row.url), ...('label' in row ? { label: row.verb || '', target: '', context: '' } : {}) }),
  log: (event, data) => diag(event, data),
  exclusive: (fn) => storageOp(fn),
  trim: (id, t) => storageOp(() => replayTrim(id, t)),
});

// ---------- optional usage analytics (off by default; core/telemetry.js, docs/TELEMETRY.md) ----------
// Reads the diagnostics entries below; while the switch is off it does nothing and makes no request.
const telemetry = createTelemetry({ storage: chrome.storage.local, fetch: (url, init) => fetch(url, init), version: () => chrome.runtime.getManifest().version, nav: self.navigator });
chrome.storage.onChanged.addListener((changes, area) => telemetry.onChanged(changes, area));

// ---------- diagnostics (local ring buffer, see shared/diag.js) ----------
const DG = globalThis.ABX.diag;
let diagDbp = null;
let diagPending = [];
let diagTimer = null;
let diagChain = Promise.resolve();
const diagStats = { written: 0, duplicate: 0, failed: 0, events: 0, raw: 0, stored: 0, since: Date.now() };
function diagDb() {
  if (!diagDbp) diagDbp = new Promise((res, rej) => {
    const r = indexedDB.open(DG.DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('log', { autoIncrement: true });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return diagDbp;
}
function diag(type, data, src = 'sw') {
  const e = DG.sanitize(Object.assign({ t: Date.now() }, data || {}, { src, type }), src);
  if (!e) return;
  telemetry.observe(e);
  diagPending.push(e);
  if (diagPending.length >= 100) flushDiag();
  else if (!diagTimer) diagTimer = setTimeout(flushDiag, 2000);
}
function flushDiag() {
  if (diagTimer) { clearTimeout(diagTimer); diagTimer = null; }
  if (!diagPending.length) return diagChain;
  const batch = diagPending;
  diagPending = [];
  diagChain = diagChain.then(async () => {
    const d = await diagDb();
    const tx = d.transaction('log', 'readwrite');
    const st = tx.objectStore('log');
    for (const e of batch) st.add(e);
    const count = await new Promise((res) => { const r = st.count(); r.onsuccess = () => res(r.result); r.onerror = () => res(0); });
    const extra = DG.trimCount(count);
    if (extra) {
      const keys = await new Promise((res) => { const r = st.getAllKeys(null, extra); r.onsuccess = () => res(r.result); r.onerror = () => res([]); });
      if (keys.length) st.delete(IDBKeyRange.upperBound(keys[keys.length - 1]));
    }
    await new Promise((res) => { tx.oncomplete = res; tx.onerror = res; tx.onabort = res; });
  }).catch(() => {});
  return diagChain;
}
function diagChunks(force) {
  const s = diagStats;
  if (!s.written && !s.duplicate && !s.failed) return;
  if (!force && Date.now() - s.since < 30000) return;
  diag('chunks', { written: s.written, duplicate: s.duplicate, failed: s.failed, eventCount: s.events, rawBytes: s.raw, storedBytes: s.stored, ms: Date.now() - s.since });
  Object.assign(s, { written: 0, duplicate: 0, failed: 0, events: 0, raw: 0, stored: 0, since: Date.now() });
}
async function diagExport() {
  diagChunks(true);
  await flushDiag();
  const d = await diagDb();
  const entries = await new Promise((res, rej) => { const r = d.transaction('log').objectStore('log').getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const settings = await getSettings();
  const state = await getState();
  const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => ({})) : {};
  const sessions = await listSessions(await db()).catch(() => []);
  const ag = await chrome.storage.session.get(BRIDGE_KEY).catch(() => ({}));
  const agentSet = await getConsent().catch(() => ({}));
  return {
    kind: 'offview-diagnostics', v: 1, exportedAt: Date.now(), version: chrome.runtime.getManifest().version,
    userAgent: navigator.userAgent, recording: !!state.recording,
    settings: { quality: settings.quality, strictPrivacy: !!settings.strictPrivacy, strictSites: (settings.strictSites || []).length, exclusions: (settings.exclusions || []).length,
      presets: settings.presets || [], recordCanvas: !!settings.recordCanvas, recordIframes: settings.recordIframes !== false, recordScope: settings.recordScope, blur: !!(settings.blur && settings.blur.enabled), cleanup: settings.cleanup, clickToRecord: false },
    storage: { usage: est.usage || 0, quota: est.quota || 0, sessions: sessions.length, sessionsBytes: sessions.reduce((a, x) => a + sessionBytes(x), 0) },
    agentControl: { enabled: !!agentSet.enabled, allowRaw: !!agentSet.allowRaw, allowLoosen: !!agentSet.allowLoosen, allowExport: !!agentSet.allowExport, bridge: (ag[BRIDGE_KEY] && ag[BRIDGE_KEY].state) || 'off' },
    maxEntries: DG.MAX_ENTRIES, entries,
  };
}
async function diagClear() {
  diagPending = [];
  const d = await diagDb();
  await new Promise((res) => { const tx = d.transaction('log', 'readwrite'); tx.objectStore('log').clear(); tx.oncomplete = res; tx.onerror = res; });
  diag('diag.cleared');
  return { ok: true };
}
DG.hookErrors(self, (type, data) => diag(type, data), null);

// ---------- state + settings ----------
let stateCache = null;
let settingsCache = null;
async function getState() {
  if (!stateCache) stateCache = (await chrome.storage.local.get('afrState')).afrState || { recording: false };
  return stateCache;
}
async function setState(next) {
  stateCache = next;
  await chrome.storage.local.set({ afrState: next });
}
async function getSettings() {
  if (!settingsCache) settingsCache = P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]);
  return settingsCache;
}
async function saveSettings(next) {
  settingsCache = P.withDefaults(next);
  await chrome.storage.local.set({ [P.SETTINGS_KEY]: settingsCache });
  return settingsCache;
}

// ---------- session records (serialized read-modify-write) ----------
const getSession = async (id) => get(await db(), 'sessions', id);
async function updateSession(id, patch, options) {
  const row = await editSessionRecord(await db(), id, 'sessions', id,
    (cur) => Object.assign({}, cur, typeof patch === 'function' ? patch(cur) : patch), options);
  safe.touch(id);
  return row;
}
const ending = new Map();
const deleting = new Set();
const blockedSession = (id) => deleting.has(id) || !!ending.get(id)?.error;
async function sessionAccepts(sessionId) {
  if (!sessionId || blockedSession(sessionId)) return null;
  const s = await getSession(sessionId);
  if (!s || s.sealedAt) return null;
  const end = s.endedAt || ending.get(sessionId)?.endedAt;
  if (!end || Date.now() - end < GRACE_MS) return s;
  return null;
}

// ---------- per-session runtime (rebuilt from IndexedDB after a SW restart) ----------
let rt = null;
const runtimes = new Map();
const runtimeOf = (id) => runtimes.get(id);
const getReplayPages = async id => getAllBySession(await db(), 'replayPages', id);
const savedTabs = async session => session?.indexedReplay
  ? new Set((await getReplayPages(session.id)).filter(p => Number.isFinite(p.firstFull)).map(p => p.tabId)) : null;
async function ensureRuntime(sessionId, manual = true) {
  const existing = runtimeOf(sessionId);
  if (existing) {
    if (manual) rt = existing;
    await existing.ready;
    return existing;
  }
  const r = {
    id: sessionId, bytesRaw: 0, bytesStored: 0, chunkCount: 0, tabChunks: new Map(), fullTabs: new Set(), blobs: new Set(),
    evWindow: [], lastBatchAt: 0, life: new Map(), excludedLogged: new Set(), ports: new Map(),
    tabs: new Map(), aliases: {}, favicons: new Map(), captures: new Map(), strictSelf: new Set(),
    writes: new Map(), writeFailed: new Map(), repairs: new Map(), settings: null,
  };
  if (manual && rt && !ending.has(rt.id)) runtimes.delete(rt.id);
  runtimes.set(sessionId, r);
  if (manual) rt = r;
  r.ready = (async () => {
    const d = await db();
    const [s, c] = await Promise.all([getSession(sessionId), recount(d, sessionId)]);
    r.aliases = Object.assign({}, (s && s.aliases) || {});
    r.settings = (s && s.settings) || null;
    r.fullTabs = await savedTabs(s);
    r.bytesRaw += c.bytesRaw; r.bytesStored += c.bytesStored; r.chunkCount += c.chunkCount;
    for (const [k, v] of c.tabChunks) r.tabChunks.set(k, (r.tabChunks.get(k) || 0) + v);
    for (const t of await getAllBySession(d, 'tabs', sessionId)) r.tabs.set(t.tabId, t);
  })().catch((e) => console.warn('Offview: runtime init', e));
  await r.ready;
  return r;
}
const logical = (tabId) => {
  let id = tabId;
  for (let i = 0; rt && rt.aliases[id] != null && i < 10; i++) id = rt.aliases[id];
  return id;
};

// Strict privacy also covers page titles and URLs (Gmail puts the account address in the title).
// Self identifiers (REVIEW 8.9): account emails seen in titles and URLs during this recording teach their local
// part, so a strict tab's x.com/<handle> is redacted too. Memory only: never stored, never in diagnostics.
function strictText(url, text, settings = settingsCache, self) {
  if (!text || !settings || !globalThis.ABX.detect || !P.strictFor(url || '', settings)) return text;
  const b = settings.blur || {};
  return ABX.detect.redactText(String(text), { amounts: true, names: b.names !== false, terms: b.terms || [], self });
}
// Typed text in Offview's own records (REVIEW 8.12): tab URLs and titles, step URLs, titles and labels. A search
// submitted by GET puts the query in the address and often the title; the session's keyed tags find it there, in
// any encoding, before anything is stored. Memory: the key and tags of the last few sessions.
const typedMem = new Map();
const typedLoading = new Map();
async function ensureTyped(sessionId) {
  if (!sessionId || typedMem.has(sessionId)) return typedMem.get(sessionId) || null;
  if (!typedLoading.has(sessionId)) typedLoading.set(sessionId, (async () => {
    const d = await db();
    const [session, key] = await Promise.all([get(d, 'sessions', sessionId), get(d, 'abxEchoKeys', sessionId)]);
    const m = session && typeof key === 'string'
      ? { key, h: new Set(session.typed?.h || []), overflow: session.typed?.overflow === true } : null;
    if (m) {
      m.longOpts = { key, h: m.h };
      m.opts = { names: false, typed: { key, h: m.h } };
    }
    typedMem.set(sessionId, m);
    for (const id of typedMem.keys()) {
      if (typedMem.size <= 32) break;
      if (!runtimes.has(id)) typedMem.delete(id);
    }
    return m;
  })().finally(() => typedLoading.delete(sessionId)));
  return typedLoading.get(sessionId);
}
function noteTyped(sessionId, list, overflow) {
  const m = typedMem.get(sessionId);
  if (!m) return;
  const added = [];
  for (const tag of list) {
    if (m.h.has(tag)) continue;
    if (m.h.size >= TYPED_MAX) { overflow = true; break; }
    m.h.add(tag);
    added.push(tag);
  }
  const changed = overflow && !m.overflow;
  if (changed) m.overflow = true;
  if (added.length || changed) for (const { port } of runtimeOf(sessionId)?.ports.values() || []) {
    safePost(port, { type: 'typedTags', m: sessionId, h: added, overflow: m.overflow });
  }
}
function typedScrub(sessionId, text, strict = false) {
  const m = typedMem.get(sessionId);
  if (!m || (!m.h.size && !m.overflow) || typeof text !== 'string' || !text || !ABX.detect?.findAll) return text;
  if (ABX.detect.redactLongTyped) {
    m.longOpts.overflow = strict && m.overflow;
    text = ABX.detect.redactLongTyped(text, m.longOpts);
  }
  const ms = ABX.detect.findAll(text, m.opts).filter((x) => x.kind === 'typed');
  if (!ms.length) return text;
  let out = '', last = 0;
  for (const x of ms) { out += text.slice(last, x.start) + '[typed]'; last = x.end; }
  return out + text.slice(last);
}
// A recording started with Strict privacy keeps it for its own tab and step rows, whatever the live setting says.
const rowSettings = (sessionId, url) => {
  const own = runtimeOf(sessionId)?.settings;
  return own && !P.strictFor(url || '', settingsCache) ? own : undefined;
};
const scrubEnc = (v, fn) => (globalThis.ABX.sanitize && ABX.sanitize.scrubEncoded ? ABX.sanitize.scrubEncoded(v, fn) : fn(v));
function strictFields(o, url, settings, sessionId = null, self = runtimeOf(sessionId)?.strictSelf || new Set()) {
  if (globalThis.ABX.detect && ABX.detect.selfIdentifiers) for (const t of ABX.detect.selfIdentifiers([o.title, o.url])) self.add(t);
  const out = Object.assign({}, o);
  const overflow = typedMem.get(sessionId)?.overflow;
  const strict = P.strictFor(url, settings || settingsCache);
  if (overflow && ('url' in out || 'title' in out)) Object.assign(out, fallbackMeta(out.url));
  for (const k of META_FIELDS) {
    if (typeof out[k] !== 'string' || !out[k]) continue;
    const v = k === 'url' || (k === 'title' && /^https?:\/\//i.test(out[k])) ? P.redactUrl(out[k]) : out[k];
    const skipTyped = !sessionId || (overflow && k === 'url');
    out[k] = skipTyped ? v : scrubEnc(v, (t) => typedScrub(sessionId, t, strict && k !== 'url'));
    if (k === 'title' || k === 'url') out[k] = scrubEnc(out[k], (t) => strictText(url, t, settings, self));
  }
  if (out.title?.length > 300) out.title = '';
  return out;
}
const META_FIELDS = ['url', 'title', 'label', 'target', 'context', 'verb'];
const META_LOOKBACK_MS = 6000;
function fallbackMeta(url) {
  try {
    const u = new URL(url);
    if (/^https?:$/.test(u.protocol)) return { url: u.origin + '/', title: '' };
  } catch (e) { /* no web origin */ }
  return { url: '', title: '' };
}
function projectedMeta(meta, url) {
  const safe = fallbackMeta(url);
  if (!meta || !safe.url) return safe;
  return {
    url: fallbackMeta(meta.url).url === safe.url ? meta.url : safe.url,
    title: typeof meta.title === 'string' ? meta.title : '',
  };
}
async function documentMeta(sessionId, tabId, documentId, url, eventAt) {
  const fallback = fallbackMeta(url);
  if (!fallback.url || !documentId || runtimeOf(sessionId)?.captures.get(tabId)?.documentId !== documentId) return fallback;
  const getFrame = () => chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
  const matches = (frame) => frame?.documentId === documentId &&
    (eventAt ? fallbackMeta(frame.url).url === fallback.url : frame.url === url);
  let timer;
  try {
    if (eventAt && !matches(await getFrame())) return fallback;
    const meta = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: 'abx.metadata', sessionId, ...(eventAt ? { href: url, at: eventAt } : {}) }, { documentId }),
      new Promise((resolve) => { timer = setTimeout(resolve, 400); }),
    ]);
    if (!meta) return fallback;
    return matches(await getFrame()) ? projectedMeta(meta, url) : fallback;
  } catch (e) { return fallback; }
  finally { clearTimeout(timer); }
}

async function revisitMetadata(d, sessionId, tabId, at) {
  const since = at - META_LOOKBACK_MS;
  const tx = d.transaction(['tabs', 'steps'], 'readwrite');
  const tabs = tx.objectStore('tabs');
  const scrub = (row, update) => {
    const patch = {};
    const overflow = typedMem.get(sessionId)?.overflow;
    const fallback = overflow && fallbackMeta(row.url);
    for (const k of META_FIELDS) if (row[k]) {
      const clean = fallback && (k === 'url' || k === 'title') ? fallback[k] : scrubEnc(row[k], (t) => typedScrub(sessionId, t));
      if (clean !== row[k]) patch[k] = clean;
    }
    if (Object.keys(patch).length) return update({ ...row, ...patch });
  };
  let updatedTab;
  tabs.get([sessionId, tabId]).onsuccess = ({ target: { result: row } }) => {
    if (row?.lastSeen >= since) scrub(row, (next) => { updatedTab = next; tabs.put(next); });
  };
  const recent = tx.objectStore('steps').index('session').openCursor(IDBKeyRange.only(sessionId), 'prev');
  recent.onsuccess = () => {
    const c = recent.result;
    if (!c || !(c.value.writtenAt >= since)) return;
    if (c.value.tabId === tabId && c.value.ts >= since) scrub(c.value, (next) => c.update(next));
    c.continue();
  };
  await txDone(tx);
  const r = runtimeOf(sessionId);
  if (updatedTab?.iconId != null && r) updatedTab = await get(d, 'tabs', [sessionId, tabId]);
  if (updatedTab && r && updatedTab.lastSeen >= (r.tabs.get(tabId)?.lastSeen ?? 0)) r.tabs.set(tabId, updatedTab);
}

function gapChange(tab, open, at) {
  const history = tab.captureGaps || [];
  const last = history.at(-1);
  if (open) return last && last.to === null ? null : { captureGaps: [...history, { from: Math.max(last?.to || 0, at), to: null }] };
  return last && last.to === null ? { captureGaps: [...history.slice(0, -1), { from: last.from, to: Math.max(last.from, at) }] } : null;
}
async function putTab(sessionId, tabId, patch) {
  if (deleting.has(sessionId)) return;
  await ensureTyped(sessionId).catch(() => null);
  const rec = await editSessionRecord(await db(), sessionId, 'tabs', [sessionId, tabId], (cur) => {
    const base = cur || { sessionId, tabId, url: '', title: '', favicon: '', firstSeen: Date.now(), status: 'live', aliases: [] };
    const next = typeof patch === 'function' ? patch(base, cur) : patch;
    if (!next) return;
    const now = Date.now();
    const inactive = ['discarded', 'excluded', 'unsupported', 'frozen', 'closed'].includes(next.status);
    return Object.assign(base, inactive && gapChange(base, false, now), strictFields(next, next.url || base.url, rowSettings(sessionId, next.url || base.url), sessionId), { lastSeen: now });
  }, { recordingWrite: true });
  if (rec) runtimeOf(sessionId)?.tabs.set(tabId, rec);
  safe.touch(sessionId);
  return rec;
}

async function addStep(sessionId, step) {
  if (deleting.has(sessionId)) return;
  await ensureTyped(sessionId).catch(() => null);
  const row = await editSessionRecord(await db(), sessionId, 'steps', null, () => ({
    sessionId, ...strictFields(step, step.url || '', rowSettings(sessionId, step.url), sessionId), writtenAt: Date.now(),
  }), { recordingWrite: true });
  safe.touch(sessionId);
  return row;
}

// Lifecycle steps from the content script and the tabs API collapse within 1 s.
const FROZEN_CONFIRM_MS = 400;
const LIFE_LABELS = { frozen: 'Frozen by the browser', resumed: 'Resumed', discarded: 'Discarded by the browser', restored: 'Reloaded after discard' };
async function lifeStep(sessionId, tabId, kind, ts = Date.now()) {
  const r = runtimeOf(sessionId);
  if (!r) return false;
  const key = tabId + ':' + kind;
  const prev = r.life.get(key) || 0;
  if (Math.abs(ts - prev) < COLLAPSE_MS) return false;
  r.life.set(key, ts);
  diag('tab.' + kind, { tabId });
  const tab = r.tabs.get(tabId) || {};
  await addStep(sessionId, { tabId, ts, kind, verb: LIFE_LABELS[kind], target: '', context: '', label: LIFE_LABELS[kind], url: tab.url || '', title: tab.title || '' });
  // the time the browser kept the tab asleep is a gap in its recording, with the reason
  if (kind === 'discarded' || kind === 'frozen') await openLifeGap(sessionId, tabId, kind, ts).catch(warn);
  else await closeLifeGap(sessionId, tabId, ts).catch(warn);
  healthLast.delete(sessionId);
  const status = kind === 'frozen' ? 'frozen' : kind === 'discarded' ? 'discarded' : 'live';
  const patch = { status };
  if (kind === 'frozen') patch.wasFrozen = true;
  if (kind === 'discarded') patch.wasDiscarded = true;
  await putTab(sessionId, tabId, (cur) => cur.status === 'uncaptured' && kind !== 'discarded' && kind !== 'frozen'
    ? { ...patch, status: 'uncaptured' } : patch);
  return true;
}

async function logExcluded(sessionId, tabId, ts = Date.now()) {
  const tab = await putTab(sessionId, tabId, (cur) => cur.navAt > ts ? null : {
    status: 'excluded', url: '', title: '', favicon: '', navAt: ts,
  });
  if (!tab) return;
  const r = runtimeOf(sessionId);
  if (!r || r.excludedLogged.has(tabId)) return;
  r.excludedLogged.add(tabId);
  diag('tab.excluded', { tabId });
  await addStep(sessionId, { tabId, ts, kind: 'excluded', verb: 'Excluded site', target: '', context: '', label: 'Excluded site', url: '', title: '' });
}

// A tab that went away, or a recording that stopped, before one chunk of the tab was stored for that recording: the
// row says so (status 'uncaptured' with a reason), one step says so, and nothing is ever back-filled. Decided only
// when it is certain: for a closed tab after its last writes have settled, for a stop when the grace window is over.
// Only tabs that were on a web page and that the recording meant to record (not excluded, asleep or removed).
const EARLY_LABELS = { closed_early: 'Closed before recording could start', stopped_early: 'Recording stopped before this tab was recorded' };
const CLOSE_SETTLE_MS = 800;
const gone = (row) => !!row && (row.status === 'closed' || !!row.closedAt);
async function flagUncaptured(sessionId, { ids = null, final = false, endedAt = Date.now() } = {}) {
  const r = runtimeOf(sessionId) || (final ? await ensureRuntime(sessionId, false) : null);
  if (!r) return [];
  const flagged = [];
  for (const row of [...r.tabs.values()]) {
    if (ids && !ids.includes(row.tabId)) continue;
    if (row.uncapturedReason || !row.url || row.leftAt || (r.fullTabs || r.tabChunks).has(row.tabId)) continue;
    const reason = row.closedAt ? (row.closedFrom === 'live' || row.closedFrom === 'uncaptured' ? 'closed_early' : null)
      : final && row.status === 'live' ? 'stopped_early' : null;
    if (!reason) continue;
    const rec = await putTab(sessionId, row.tabId, (cur) => (cur.uncapturedReason ? null : { status: 'uncaptured', uncapturedReason: reason }));
    if (!rec) continue;
    const label = EARLY_LABELS[reason];
    await addStep(sessionId, { tabId: row.tabId, ts: row.closedAt || endedAt, kind: 'uncaptured', reason, verb: label, target: '', context: '', label, url: rec.url || '', title: rec.title || '' });
    diag('tab.uncaptured', { tabId: row.tabId, reason });
    flagged.push({ tabId: row.tabId, reason });
  }
  if (flagged.some((x) => x.reason === 'closed_early')) {
    // health keeps it for the rest of the recording and on the record after it (see healthOf)
    healthLast.delete(sessionId);
    await updateSession(sessionId, (cur) => ({ health: {
      state: cur.health?.state === 'failing' ? 'failing' : 'degraded',
      problems: [...new Set([...(cur.health?.problems || []), 'tab_closed_uncaptured'])], at: Date.now(),
    } })).catch(warn);
  }
  return flagged;
}
async function settleClosed(physId, members) {
  await new Promise((res) => setTimeout(res, CLOSE_SETTLE_MS));
  const prefix = '[' + physId + ',';
  await Promise.allSettled([...inflight].filter(([key]) => key.startsWith(prefix)).map(([, job]) => job));
  for (const [sessionId, tabId] of members) await flagUncaptured(sessionId, { ids: [tabId] });
}

// ---------- port protocol ----------
function safePost(port, msg) {
  try { port.postMessage(msg); } catch (e) { /* port closed */ }
}
const discardPort = (port) => safePost(port, { type: 'stop', discard: true });
const movedWindows = new Map();
const groupFacts = new Map();    // tabId -> the group Chrome last reported (a port's sender.tab is a connect-time copy)
const tabFacts = (tab) => {
  let t = tab;
  if (movedWindows.has(tab.id)) t = { ...t, windowId: movedWindows.get(tab.id) };
  if (groupFacts.has(tab.id)) t = { ...t, groupId: groupFacts.get(tab.id) };
  return t;
};

// ---------- live recordings ----------
// The person's own recording is afrState, one at a time as always. Agent recordings are keyed logical sessions in
// the registry: any number run beside it, each with its own scope, settings snapshot, tabs, steps and stop. Every
// one of them is an ordinary row in the IndexedDB `sessions` store.
const ACTIVE_KEY = 'abxActiveSessions';
const registry = createActiveSessions({
  read: async () => (await chrome.storage.local.get(ACTIVE_KEY))[ACTIVE_KEY],
  write: (states) => chrome.storage.local.set({ [ACTIVE_KEY]: states }),
});
const isKeyed = (s) => (typeof s?.startedBy?.callerKey === 'string' && !!s.startedBy.callerKey) || s?.startedBy?.keyed === true;
// Synchronous once `initialized` has resolved (afrState and the registry are both in memory by then).
function controls() {
  const out = [];
  const st = stateCache;
  if (st?.recording && !ending.has(st.sessionId)) out.push({ id: st.sessionId, manual: true, state: st });
  for (const a of registry.snapshot()) if (!ending.has(a.sessionId)) out.push({ id: a.sessionId, manual: false, state: a });
  return out;
}
const controlOf = (id) => controls().find((c) => c.id === id) || null;
const aliasOf = (r, tabId) => {
  let id = tabId;
  for (let i = 0; r && r.aliases[id] != null && i < 10; i++) id = r.aliases[id];
  return id;
};
// The person's recording covers what its scope says. An agent recording covers the tabs it owns, nothing else.
// A recording an agent started without a key is still an agent's: it leaves alone a tab a keyed agent recording
// owns, unless the person allowed joint recording of that recording's tabs (an unkeyed caller has no key to grant).
function covers(ctl, tab) {
  if (!ctl.manual) return owns(ctl.state.scope, tab.id);
  if (!inScope(scopeOf(ctl.state), tabFacts(tab), aliasOf(runtimeOf(ctl.id), tab.id))) return false;
  if (!ctl.state.startedBy) return true;
  if (openingReserved(tab.id, ctl.id)) return false;
  return primaryOwners(tab.id).every((a) => grantedTo(a, null, tab.id));
}
// A tab of this recording that was open before the recording started (an agent claimed it by its id).
const wasOpenBefore = (ctl, tab) => (ctl.manual ? preexistingTab(scopeOf(ctl.state), tabFacts(tab), aliasOf(runtimeOf(ctl.id), tab.id)) : preexisting(ctl.state.scope, tab.id));
// Offview's own pages (an agent's command tab, Studio, Settings) are never lanes or tabs of a recording. The agent
// page a task claims with open is owned by id and gets its row when it reaches the web page.
const ownPage = (tab) => String((tab && (tab.url || tab.pendingUrl)) || '').startsWith(chrome.runtime.getURL(''));
// The live agent recordings that own a tab. One at most, unless its owner let another one join.
const agentOwners = (tabId, except = null) => registry.snapshot().filter((a) => a.sessionId !== except && !ending.has(a.sessionId) && owns(a.scope, tabId));
// ---------- the owner's proof ----------
// A keyed recording keeps startedBy.keyed and startedBy.keyTag, an HMAC of its key under a secret that never leaves
// this browser's extension storage. Files carry no key (core/authority.js), so after a restore from the crash-safe
// copy the tag is how the original key proves itself; without the secret the tag says nothing about the key.
const KEY_SECRET = 'abxKeySecret';
let keySecret = null;
function secretKey() {
  keySecret ||= (async () => {
    let raw = (await chrome.storage.local.get(KEY_SECRET).catch(() => ({})))[KEY_SECRET];
    if (typeof raw !== 'string' || raw.length < 40) {
      raw = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
      await chrome.storage.local.set({ [KEY_SECRET]: raw });
    }
    return crypto.subtle.importKey('raw', Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  })().catch((e) => { keySecret = null; throw e; });
  return keySecret;
}
async function keyTagOf(key) {
  if (typeof key !== 'string' || !key) return null;
  return keyTag(await secretKey(), key);
}
async function handleOf(key) {
  if (typeof key !== 'string' || !key) return null;
  return grantHandle(await secretKey(), key);
}
// What a keyed record keeps of its key: the marker, the tag (proof for the key after a restore) and the public
// handle other tasks' owners grant to.
async function keyProof(key) {
  const [keyTag, handle] = await Promise.all([keyTagOf(key), handleOf(key)]).catch((e) => { warn(e); return []; });
  return { keyed: true, ...(keyTag ? { keyTag } : {}), ...(handle ? { handle } : {}) };
}
// ---------- joint capture ----------
// A tab a keyed agent recording owns is that task's alone. Another task records it too only when the owner granted
// that task by its public handle (tabs.grant; never by its key), or the person allowed joint recording of the owner's
// tabs in the panel; the joiner's own share flag only asks. A joiner notes where each joined tab came from
// (state.joined: tabId -> owner ids, or 'unkeyed' for a tab it joined beside the recording an agent started without a
// key, when that recording held it in its own right). The recording an agent started without a key notes the tabs it
// holds only by a keyed owner's leave in state.sharedTabs. A grant can be revoked, and it ends with the owner's
// recording; either way the tabs it let in leave the joiner. All of it follows a tab the browser replaces.
// The grants themselves, where joins come from and how they follow a replaced tab: core/grants.js.
const handleIn = (s) => s?.startedBy?.handle || null;
// the recordings that own a tab in their own right: not through a grant, nor beside a holder that is still live
const liveSource = (x) => (x === 'unkeyed' ? !!(stateCache?.recording && stateCache.startedBy && !ending.has(stateCache.sessionId))
  : registry.snapshot().some((a) => a.sessionId === x && !ending.has(x)));
const primaryOwners = (tabId, except = null) => agentOwners(tabId, except).filter((a) => !(a.joined?.[tabId] || []).some(liveSource));
function mayJoin(tabId, handle, except = null) {
  const owners = primaryOwners(tabId, except);
  return { owners, ok: owners.every((o) => grantedTo(o, handle, tabId)) };
}
// The tabs that came into other recordings from ownerId and that keep(joiner, tabId) no longer allows, leave them.
async function dropJoined(ownerId, keep = () => false) {
  for (const j of registry.snapshot()) {
    for (const [raw, from] of Object.entries(j.joined || {})) {
      const tabId = Number(raw);
      if (!from.includes(ownerId) || keep(j, tabId)) continue;
      const next = await registry.edit(j.sessionId, (s) => {
        const joined = { ...(s.joined || {}) };
        const rest = (joined[raw] || []).filter((x) => x !== ownerId);
        if (rest.length) { joined[raw] = rest; return { ...s, joined }; }
        delete joined[raw];
        return { ...s, joined, scope: forgetMember(s.scope, tabId) };
      });
      if (!next) continue;
      await updateSession(j.sessionId, { scope: next.scope }).catch(warn);
      if (owns(next.scope, tabId)) continue;
      healthLast.delete(j.sessionId);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab) await refreshMembership(tab).catch(warn);
      await syncTab(tabId).catch(warn);
      diag('tab.grant_ended', { tabId });
    }
  }
  await dropBorrowed(ownerId, (tabId) => keep({ startedBy: stateCache?.startedBy || null }, tabId));
}
// The same for the recording an agent started without a key: a tab it holds only by ownerId's leave leaves it, and
// one it pinned for that leave is taken out of its scope again. A hold by its own rule outlives the leave.
async function dropBorrowed(ownerId, keep) {
  const st = await getState();
  if (!st.recording || !st.startedBy) return;
  for (const [raw, entry] of Object.entries(st.sharedTabs || {})) {
    const tabId = Number(raw);
    if (!Array.isArray(entry?.from) || !entry.from.includes(ownerId) || keep(tabId)) continue;
    const cur = await getState();
    const borrowed = { ...(cur.sharedTabs || {}) };
    const rest = entry.from.filter((x) => x !== ownerId);
    if (rest.length) borrowed[raw] = { ...entry, from: rest }; else delete borrowed[raw];
    await setState({ ...cur, sharedTabs: borrowed });
    if (rest.length) continue;
    if (entry.pinned && await chrome.tabs.get(tabId).catch(() => null)) await setTabNow(tabId, false, { via: 'agent' }).catch(warn);
    healthLast.delete(cur.sessionId);
    await syncTab(tabId).catch(warn);
    diag('tab.grant_ended', { tabId, keyed: false });
  }
}
// The owner's grants: add or take back one that names another task's public handle, for some of its tabs or all.
async function grantTabsNow({ sessionId = null, callerKey = null, to = '', tabIds = null, revoke = false } = {}) {
  const state = ownedState({ sessionId, callerKey });
  if (!state) return null;
  const handle = typeof to === 'string' && HANDLE_RE.test(to) ? to : '';
  if (!handle || handle === handleIn(state)) return { error: 'bad_to' };
  const ids = Array.isArray(tabIds) ? [...new Set(tabIds.map(Number).filter(Number.isSafeInteger))] : null;
  // only tabs this recording owns can be granted (a revoke may name any it granted before)
  if (ids && !revoke && !ids.every((id) => owns(state.scope, id))) return { error: 'not_owned' };
  const next = await registry.edit(state.sessionId, (s) => {
    const grants = editGrants(s.grants || [], handle, ids, revoke);
    return grants === s.grants ? s : { ...s, grants };
  });
  if (!next) return null;
  if (revoke) await dropJoined(next.sessionId, (j, tabId) => grantedTo(next, handleIn(j), tabId));
  const g = (next.grants || []).find((x) => x.to === handle);
  diag(revoke ? 'tab.grant_revoked' : 'tab.granted', { tabs: ids ? ids.length : null });
  return { sessionId: next.sessionId, granted: !!g, tabIds: g ? g.tabIds : [], ...(g?.except?.length ? { except: g.except } : {}) };
}
// Records made before keyed records carried their proof: one this browser still knows the key of (its store row, a
// live recording) gets the marker, tag and handle now, and its crash-safe copy is sealed again with them. One without
// (restored from a copy the old writer made, which kept no key and no marker) stays closed to every agent caller.
const KEY_PROOF_DONE = 'abxKeyProofV1';
async function backfillKeyProof(agents) {
  for (const a of agents) {
    if (!a.startedBy?.callerKey || a.startedBy.handle) continue;
    const proof = await keyProof(a.startedBy.callerKey);
    await registry.edit(a.sessionId, (s) => ({ ...s, startedBy: { ...s.startedBy, ...proof } }));
  }
  if ((await chrome.storage.local.get(KEY_PROOF_DONE))[KEY_PROOF_DONE]) return;
  for (const s of await listSessions(await db())) {
    const by = s.startedBy;
    if (!by?.callerKey || (by.keyed === true && by.keyTag && by.handle)) continue;
    await updateSession(s.id, { startedBy: { ...by, ...(await keyProof(by.callerKey)) } });
  }
  await chrome.storage.local.set({ [KEY_PROOF_DONE]: true });
}
// The control panel's own top-level document (the toolbar popup, or popup.html opened as a page), as the browser names
// the sender: the person's side. Another Offview page (the agent page an agent drives) is not.
function fromPanel(sender) {
  try {
    if (!sender || sender.id !== chrome.runtime.id || !sender.url || (sender.frameId != null && sender.frameId !== 0)) return false;
    if (sender.documentLifecycle != null && sender.documentLifecycle !== 'active') return false;
    const u = new URL(sender.url), own = new URL(chrome.runtime.getURL(ACTION_POPUP));
    return u.origin === own.origin && u.pathname === own.pathname;
  } catch (e) {
    return false;
  }
}
// The person, in the panel: let other tasks record this agent recording's tabs too, or stop that.
async function personGrantNow(sessionId, on) {
  const next = await registry.edit(sessionId, (s) => ({ ...s, personGrant: on === true }));
  if (!next) return { ok: false };
  if (on !== true) await dropJoined(sessionId, (j, tabId) => grantedTo(next, handleIn(j), tabId));
  if (stateCache?.recording && stateCache.startedBy) await syncTabs((await chrome.tabs.query({})).map((t) => t.id)).catch(warn);
  diag('tab.person_grant', { on: on === true });
  return { ok: true, personGrant: next.personGrant === true };
}
// The unkeyed agent recording (the one an agent started without a session key) holds this tab by its scope rule.
function heldUnkeyed(tab) {
  const st = stateCache;
  return !!tab && !!st?.recording && !!st.startedBy && !ending.has(st.sessionId) && covers({ id: st.sessionId, manual: true, state: st }, tab);
}
// The live recordings that would record this tab's current page right now: [{ id, tabId, ctl }], where tabId is
// the id that recording knows the tab by.
// After a worker restart a recorder can speak before every recording's runtime is back (or while it is still being
// read: runtimeOf hands it out at once). The runtime holds the aliases, so without it a tab the browser re-created
// under a new id (a discard) would be filed under that new id.
async function ensureRuntimes() {
  for (const ctl of controls()) await ensureRuntime(ctl.id, ctl.manual);
}
function desiredMembers(tab, settings) {
  const url = tab?.url || '';
  if (!tab || tab.discarded || !/^https?:/i.test(url) || P.excludedBy(url, settings)) return [];
  const out = [];
  for (const ctl of controls()) if (covers(ctl, tab)) out.push({ id: ctl.id, tabId: aliasOf(runtimeOf(ctl.id), tab.id), ctl });
  return out;
}

// ---------- agent tabs stay loaded ----------
// Memory Saver discards background tabs, and an agent's tabs are background tabs. While an agent recording holds a
// tab the browser is told not to discard it by itself; what the tab had before comes back when the recording stops
// or the tab leaves it. The person's own recording changes nothing here. One idempotent pass, run after anything
// that changes who holds what; the previous values live in chrome.storage.session.
const AWAKE_KEY = 'abxKeepAwake';
let awakeRun = Promise.resolve();
let awakeHeld = true; // unknown until the first pass after this worker started
function moveAwake(added, removed) {
  awakeRun = awakeRun.then(async () => {
    const stored = (await chrome.storage.session.get(AWAKE_KEY))[AWAKE_KEY] || {};
    if (!Object.hasOwn(stored, removed)) return;
    stored[added] = stored[removed];
    delete stored[removed];
    await chrome.storage.session.set({ [AWAKE_KEY]: stored });
  }).catch(warn);
  return awakeRun;
}
function syncAwake() {
  const agents = () => controls().filter((c) => !c.manual || c.state.startedBy);
  if (!awakeHeld && !agents().length) return awakeRun;
  awakeRun = awakeRun.then(async () => {
    const stored = (await chrome.storage.session.get(AWAKE_KEY))[AWAKE_KEY] || {};
    const held = agents();
    const next = {};
    if (held.length || Object.keys(stored).length) {
      for (const tab of await chrome.tabs.query({})) {
        const had = Object.hasOwn(stored, tab.id);
        if (held.some((c) => covers(c, tab))) {
          next[tab.id] = had ? stored[tab.id] : tab.autoDiscardable !== false;
          if (tab.autoDiscardable !== false) await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
        } else if (had && stored[tab.id] === true) await chrome.tabs.update(tab.id, { autoDiscardable: true }).catch(() => {});
      }
    }
    awakeHeld = Object.keys(next).length > 0;
    if (awakeHeld || Object.keys(stored).length) await chrome.storage.session.set({ [AWAKE_KEY]: next });
  }).catch(warn);
  return awakeRun;
}

// ---------- one recorder per tab document ----------
// phys: the attached recorder of each tab (its port and what it last reported). The epoch record of each tab
// (core/capture-epochs.js) lives in chrome.storage.session and is written before a page hears of a new epoch.
const phys = new Map();
// A document the browser will not let any extension script (the Web Store, a browser page, an error page): there is
// nothing to retry. tab -> { documentId, url }, forgotten when the tab shows another document.
const refused = new Map();
const REFUSAL = /cannot be scripted|Cannot access|error page|ExtensionsSettings/i;
const captureRecords = new Map();
const tabJobs = new Map();
const recordKey = (tabId) => 'abxCap:' + tabId;
// Membership decisions for one tab run one at a time (hello, sync and epoch changes never interleave).
function tabJob(tabId, run) {
  const op = (tabJobs.get(tabId) || Promise.resolve()).then(run, run);
  const tail = op.catch(() => {});
  tabJobs.set(tabId, tail);
  tail.then(() => { if (tabJobs.get(tabId) === tail) tabJobs.delete(tabId); });
  return op;
}
async function captureRecord(tabId) {
  if (!captureRecords.has(tabId)) {
    const key = recordKey(tabId);
    const stored = (await chrome.storage.session.get(key).catch(() => ({})))[key];
    if (!captureRecords.has(tabId)) captureRecords.set(tabId, stored || emptyRecord());
  }
  return captureRecords.get(tabId);
}
async function saveRecord(tabId, record) {
  await chrome.storage.session.set({ [recordKey(tabId)]: record });
  captureRecords.set(tabId, record);
}
function forgetRecord(tabId) {
  captureRecords.delete(tabId);
  chrome.storage.session.remove(recordKey(tabId)).catch(() => {});
}
// Each recording's view of the recorder: r.captures (physical tab -> document) and r.ports (page -> port).
function bindViews(tabId, ph, members) {
  for (const r of runtimes.values()) {
    r.captures.delete(tabId);
    for (const [pageId, v] of r.ports) if (v.physicalId === tabId) r.ports.delete(pageId);
  }
  for (const m of members || []) {
    const r = runtimeOf(m.id);
    if (!r) continue;
    r.captures.set(tabId, { documentId: ph.documentId, port: ph.port, pageId: ph.pageId });
    r.ports.set(ph.pageId, { port: ph.port, tabId: m.tabId, physicalId: tabId });
  }
}
function dropCapture(tabId) {
  if (phys.has(tabId)) detachedAt.set(tabId, Date.now());
  phys.delete(tabId);
  bindViews(tabId, null, []);
}
// Starts the next epoch of an attached recorder for `want` and tells the page. Members without a typed-value key
// are left out (fail closed): a recording never receives a stream its tags cannot scrub.
async function issueEpoch(tabId, ph, want, { floor = 0, running = false, force = false } = {}) {
  const keys = [];
  const members = [];
  for (const m of want) {
    const mem = await ensureTyped(m.id).catch(() => null);
    if (!mem) continue;
    members.push(m);
    keys.push({ m: m.id, key: mem.key, h: [...mem.h], overflow: mem.overflow === true });
  }
  if (!members.length) return { epoch: null, joined: [], members };
  const { record, epoch, joined } = startEpoch(await captureRecord(tabId), {
    pageId: ph.pageId, documentId: ph.documentId, members, at: Date.now(), floor, running, force,
  });
  await saveRecord(tabId, record);
  ph.epoch = epoch.n;
  bindViews(tabId, ph, members);
  safePost(ph.port, {
    type: 'members', epoch: epoch.n, snapshot: running && joined.length > 0, keys,
    taskOpening: !running && members.every(m => !m.ctl.manual),
    settings: sharedSettings(members.map((m) => m.ctl.state.settings)),
  });
  diag('capture.epoch', { tabId, epoch: epoch.n, members: members.length, joined: joined.length });
  return { epoch, joined, members };
}
// A recorder whose stream a member cannot use yet (no snapshot since it joined, or an epoch this worker does not
// know) gets a new epoch with a fresh snapshot, at most once every few seconds.
function resnapshot(tabId, force = false) {
  const ph = phys.get(tabId);
  if (!ph || Date.now() - (ph.resnapAt || 0) < 5000) return;
  ph.resnapAt = Date.now();
  tabJob(tabId, async () => {
    if (phys.get(tabId) !== ph || disconnectedPorts.has(ph.port)) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    await ensureRuntimes();
    const want = desiredMembers(tab, await getSettings());
    if (want.length) await issueEpoch(tabId, ph, want, { floor: ph.epoch || 0, running: true, force });
  }).catch(warn);
}

// Keyed tags of typed values (REVIEW 8.9): the content script sends only 64-bit HMAC tags, never a value.
// Up to TYPED_MAX tags stay on the session; the key lives separately in abxEchoKeys.
const TYPED_MAX = 5000;
const TYPED_TAG = /^[A-Za-z0-9_-]{11}$/;
function storeTyped(sessionId, tags, overflow) {
  if (!tags.length && !overflow) return null;
  return updateSession(sessionId, (cur) => {
    const t = cur.typed;
    if (!t) return {};
    const h = new Set(t.h || []);
    overflow ||= t.overflow === true;
    for (const x of tags) {
      if (h.has(x)) continue;
      if (h.size >= TYPED_MAX) { overflow = true; break; }
      h.add(x);
    }
    return { typed: { v: t.v || 1, h: [...h], ...(overflow ? { overflow: true } : {}) } };
  }, { recordingWrite: true });
}

// One physical batch, written once for every recording of its epoch. Each member is judged on its own (sealed,
// grace, scope, exclusions) and gets its own steps and tags; the events and blobs are gzipped once.
function memberBlocked(m, session, tab, url) {
  if (blockedSession(m.id) || P.excludedBy(url, settingsCache)) return true;
  const ctl = controlOf(m.id);
  const t = { ...tabFacts(tab), url };
  if (ctl) return !covers(ctl, t);
  const scope = ending.get(m.id)?.scope || session.scope;
  return isKeyed(session) ? !memberOf(scope, t) : !inScope(normalizeScope(scope, session.windowId), t, m.tabId);
}
// A batch that names one recording and no epoch (the protocol before shared capture) is judged by that recording's
// own rules alone. Only the person's recording can be addressed this way; agent recordings are reached through
// epochs only.
async function soleMember(sessionId, physId) {
  const session = await getSession(sessionId);
  if (!session || isKeyed(session)) return null;
  return { n: 0, members: [{ id: sessionId, tabId: aliasOf(runtimeOf(sessionId) || { aliases: session.aliases || {} }, physId) }] };
}
const inflight = new Map();
async function writeBatch(port, msg) {
  const sender = port.sender;
  const tab = sender.tab;
  const physId = tab.id;
  const [record, settings] = await Promise.all([captureRecord(physId), getSettings()]);
  const ph = phys.get(physId);
  const bound = !!ph && ph.port === port && ph.pageId === msg.pageId;
  const single = msg.epoch === undefined && typeof msg.sessionId === 'string';
  const epoch = single ? await soleMember(msg.sessionId, physId) : epochOf(record, msg.pageId, Number(msg.epoch));
  if (!epoch) {
    diag('chunk.unclaimed', { tabId: physId, seq: msg.seq });
    if (bound) resnapshot(physId, true);
    return bound ? 'drop' : 'discard';
  }
  const senderUrl = sender.url || tab.url || '';
  const frame = bound || (single && controlOf(msg.sessionId)) ? await chrome.webNavigation.getFrame({ tabId: physId, frameId: 0 }).catch(() => null) : null;
  const current = !!frame?.documentId && frame.documentId === sender.documentId;
  const url = current ? frame.url || senderUrl : senderUrl;
  if (!fallbackMeta(url).url || fallbackMeta(url).url !== fallbackMeta(senderUrl).url) return 'discard';
  if (P.excludedBy(url, settings) || P.excludedBy(senderUrl, settings)) {
    if (current && (await chrome.tabs.get(physId).catch(() => null))?.url === url) {
      for (const m of epoch.members) if (controlOf(m.id)) await logExcluded(m.id, m.tabId);
    }
    return 'discard';
  }
  const d = await db();
  const typed = typedByMember(msg.typed, TYPED_MAX);
  const targets = [];
  let starved = false;
  for (const m of epoch.members) {
    const session = await sessionAccepts(m.id);
    if (!session) continue;
    const live = !!controlOf(m.id);
    if (!live && !session.endedAt && !ending.has(m.id)) continue;
    if (!live && (P.excludedBy(url, session.settings) || P.excludedBy(senderUrl, session.settings))) continue;
    if (!admits(epoch, m.id, msg)) { starved = true; continue; }
    const blocked = () => memberBlocked(m, session, tab, url);
    if (blocked()) continue;
    await ensureTyped(m.id).catch(() => null);
    const t = typed.get(m.id);
    if (t) noteTyped(m.id, t.tags, t.overflow);
    targets.push({ m, session, live, blocked, typed: t, r: runtimeOf(m.id) });
  }
  if (starved && bound) resnapshot(physId);
  if (!targets.length) {
    if (!bound) return 'discard';
    syncTab(physId).catch(warn);
    return 'drop';
  }
  const { z, raw } = await gzip(String(msg.json || '[]'));
  const blobs = [];
  for (const b of Array.isArray(msg.blobs) ? msg.blobs : []) {
    if (!b || typeof b.hash !== 'string' || typeof b.text !== 'string') continue;
    let needed = false;
    for (const t of targets) {
      if (t.r ? t.r.blobs.has(b.hash) : await hasBlob(d, t.m.id, b.hash)) continue;
      needed = true;
      break;
    }
    if (!needed) continue;
    const g = await gzip(b.text);
    blobs.push({ hash: b.hash, z: g.z, raw: g.raw });
  }
  const meta = projectedMeta(msg.meta, url);
  const writtenAt = Date.now();
  const chunk = {
    tabId: physId, pageId: String(msg.pageId), seq: Number(msg.seq),
    t0: Number(msg.t0) || 0, t1: Number(msg.t1) || 0, n: Number(msg.n) || 0, full: Number(msg.full) || 0, raw, z,
  };
  if (chunk.full && Number.isFinite(msg.checkpoint) && msg.checkpoint >= chunk.t0 && msg.checkpoint <= chunk.t1) chunk.checkpoint = msg.checkpoint;
  if (chunk.full && msg.preliminary === true) chunk.preliminary = true;
  const members = targets.map((t) => ({
    sessionId: t.m.id, tabId: t.m.tabId, blocked: t.blocked,
    // a step marked agentOnly (scrolling a painted page) is written only for a recording an agent started
    steps: (Array.isArray(msg.steps) ? msg.steps : []).filter((s) => s && (s.agentOnly !== true || !!t.session.startedBy)).map((s) => ({
      sessionId: t.m.id, tabId: t.m.tabId, pageId: msg.pageId, ts: Number(s.ts) || msg.t1,
      kind: String(s.kind || 'click'), label: String(s.label || ''), verb: s.verb || '', target: s.target || '',
      context: s.context || '', ...meta, writtenAt,
      ...(s.kind === 'gap' ? { from: s.from ?? s.ts, to: s.to ?? (Number(s.ts) + (Number(s.ms) || 0)), n: s.n, fromSeq: s.fromSeq, toSeq: s.toSeq } : {}),
    })).map((s) => strictFields(s, url, P.strictFor(url, settingsCache) ? settingsCache : t.session.settings, t.m.id)),
  }));
  // one transaction for every member; each row carries the tab id its own recording knows the tab by
  let results;
  try {
    // the bytes go to each recording's file first; the rows then only point at them
    await safe.place(chunk, members, blobs, GRACE_MS);
    results = await writeSharedChunk(d, chunk, members, blobs, GRACE_MS);
  } catch (e) {
    safe.chunk(chunk, members, blobs, null);
    for (const t of targets) if (t.r) t.r.writeFailed.set(t.m.tabId, Date.now());
    throw e;
  }
  safe.chunk(chunk, members, blobs, results);
  let accepted = 0;
  const admittedNow = [];
  for (const t of targets) {
    const res = results.get(t.m.id);
    if (!res?.accepted) continue;
    accepted++;
    const { r, m } = t;
    if (!res.inserted) diagStats.duplicate++;
    if (res.inserted) {
      diagStats.written++; diagStats.events += chunk.n; diagStats.raw += res.raw + res.blobRaw; diagStats.stored += res.stored + res.blobBytes;
      if (Array.isArray(msg.unconfirmed) && msg.unconfirmed.length) {
        await noteAssetMisses(m.id, m.tabId, msg.unconfirmed);
      }
      if (t.live && current && bound && Number.isFinite(chunk.checkpoint) && r?.captures.get(physId)?.port === port) {
        healthLast.delete(m.id);
        await closeAttachmentGap(m.id, m.tabId, chunk.checkpoint).catch(warn);
      }
      if (r) {
        if (Number.isFinite(chunk.checkpoint) && chunk.n > 0) r.fullTabs?.add(m.tabId);
        for (const b of blobs) r.blobs.add(b.hash);
        r.bytesRaw += res.raw + res.blobRaw;
        r.bytesStored += res.stored + res.blobBytes;
        r.chunkCount++;
        r.tabChunks.set(m.tabId, (r.tabChunks.get(m.tabId) || 0) + 1);
        r.evWindow.push([Date.now(), chunk.n]);
      }
    }
    if (t.typed && (t.typed.tags.size || t.typed.overflow)) {
      const stored = await storeTyped(m.id, [...t.typed.tags], t.typed.overflow);
      if (stored?.typed?.overflow) noteTyped(m.id, [], true);
      await revisitMetadata(d, m.id, m.tabId, Math.min(writtenAt, Number(msg.metaAt) || writtenAt));
    }
    if (r && current && r.captures.get(physId)?.port === port) {
      const metaAt = Math.min(writtenAt, Number(msg.metaAt) || 0);
      await putTab(m.id, m.tabId, (cur) => cur.navAt > metaAt || cur.metaAt > metaAt ||
        cur.status === 'excluded' || gone(cur) || (cur.url === meta.url && cur.title === meta.title)
        ? null : { ...meta, metaAt });
    }
    if (r) {
      r.lastBatchAt = Date.now();
      r.writes.set(m.tabId, r.lastBatchAt);
      r.writeFailed.delete(m.tabId);
    }
    if (m.fresh) admittedNow.push(m.id);
    if (t.live && !t.session.endedAt) noteActivity(m.id, Math.max(Number(msg.inputAt) || 0, members.find((x) => x.sessionId === m.id).steps.some((s) => s.kind !== 'gap') ? writtenAt : 0));
  }
  if (admittedNow.length) {
    tabJob(physId, async () => saveRecord(physId, admitted(await captureRecord(physId), msg.pageId, epoch.n, admittedNow))).catch(warn);
  }
  if (bound) {
    ph.writeAt = writtenAt;
    if (chunk.n) ph.eventAt = writtenAt;
    if (chunk.full) ph.fullAt = writtenAt;
  }
  if (!current) diag('chunk.late', { tabId: physId, seq: msg.seq });
  return accepted ? 'ack' : 'drop';
}
async function handleBatch(port, msg) {
  if (typeof msg.pageId !== 'string' || !msg.pageId || !Number.isSafeInteger(msg.seq) || msg.seq < 0) return;
  const tabId = port.sender.tab.id;
  const key = JSON.stringify([tabId, msg.pageId, msg.seq]);
  let job = inflight.get(key);
  const first = !job;
  if (first) {
    job = writeBatch(port, msg).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  diagChunks(false);
  try {
    if (await job === 'discard') discardPort(port);
    else {
      safePost(port, { type: 'ack', pageId: msg.pageId, seq: msg.seq });
      const ph = phys.get(tabId);
      if (ph?.port === port && Number(msg.n) > 0) ph.eventAt = Date.now();
    }
  } catch (e) {
    if (!first) return;
    diagStats.failed++;
    diag('chunk.failed', { tabId, seq: Number(msg.seq), quota: isQuota(e), error: (e && e.name) || 'Error', message: e && e.message });
    if (isQuota(e)) await onQuota();
    else console.warn('Offview: write failed', e);
  }
}

// A recorder announces itself (new page, reconnect, or a worker restart). The worker answers with the members of
// its epoch, or tells it to stop when no live recording covers the page.
function onHello(port, msg) {
  const sender = port.sender;
  const tabId = sender.tab.id;
  if (typeof msg.pageId !== 'string' || !msg.pageId || msg.pageId.length > 64) return discardPort(port);
  return tabJob(tabId, async () => {
    if (disconnectedPorts.has(port)) return;
    const [current, frame, settings, record] = await Promise.all([
      chrome.tabs.get(tabId).catch(() => null), chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null),
      getSettings(), captureRecord(tabId),
    ]);
    const known = pageOf(record, msg.pageId);
    const senderUrl = sender.url || sender.tab.url || '';
    if (!current || !frame?.documentId || frame.documentId !== sender.documentId) {
      // not the tab's current document (unloading, or kept in the back/forward cache): it may still deliver its tail
      if (!known) discardPort(port);
      return;
    }
    const url = frame.url || senderUrl;
    const cached = msg.restored === 'bfcache';
    diag('page.hello', { tabId, url: fallbackMeta(url).url, reconnects: Number(msg.reconnects) || 0, frozen: !!msg.frozen, live: true, wasDiscarded: msg.wasDiscarded === true, restored: cached });
    if (!fallbackMeta(url).url || fallbackMeta(url).url !== fallbackMeta(senderUrl).url) return discardPort(port);
    const page = { ...current, url };
    if (P.excludedBy(url, settings) || P.excludedBy(senderUrl, settings)) {
      discardPort(port);
      if (current.url === url) for (const ctl of controls()) if (covers(ctl, page)) await logExcluded(ctl.id, aliasOf(runtimeOf(ctl.id), tabId));
      return;
    }
    await ensureRuntimes();
    const want = desiredMembers(page, settings);
    if (!want.length) return safePost(port, { type: 'stop', discard: !known });
    const old = phys.get(tabId);
    const ph = old && old.pageId === msg.pageId ? Object.assign(old, { port, documentId: frame.documentId })
      : { port, pageId: msg.pageId, documentId: frame.documentId, attachedAt: Date.now() };
    ph.helloAt = ph.beatAt = Date.now();
    ph.http = Number.isInteger(msg.http) && msg.http >= 100 && msg.http <= 599 ? msg.http : 0;
    phys.set(tabId, ph);
    detachedAt.delete(tabId);
    const open = known && known.documentId === ph.documentId ? openEpoch(record, msg.pageId) : null;
    const pageEpoch = Number.isSafeInteger(msg.epoch) && msg.epoch > 0 ? msg.epoch : 0;
    let members = want;
    // a document back from the back/forward cache always starts a new epoch with a full snapshot
    if (open && open.n === pageEpoch && sameMembers(open.members, want) && !cached) {
      // the same epoch goes on (a reconnect): the page only needs the members' current tags
      ph.epoch = open.n;
      bindViews(tabId, ph, want);
      const keys = [];
      for (const m of want) { const mem = await ensureTyped(m.id).catch(() => null); if (mem) keys.push({ m: m.id, key: mem.key, h: [...mem.h], overflow: mem.overflow === true }); }
      safePost(port, { type: 'members', epoch: open.n, snapshot: false, keys, settings: sharedSettings(want.map((m) => m.ctl.state.settings)) });
    } else {
      ({ members } = await issueEpoch(tabId, ph, want, { floor: pageEpoch, running: pageEpoch > 0, force: cached }));
      if (!members.length) { dropCapture(tabId); return discardPort(port); }
    }
    await confirmMembers(tabId, ph, members, current, Number(msg.ts) || Date.now());
    // `known`: the worker has heard from this document before (its record survives a worker restart)
    if (cached || msg.wasDiscarded === true) await noteReturn(members, msg, !known).catch(warn);
    injections.get(tabId)?.hello(ph.documentId);
    refreshCaptureHealth().catch(warn);
  });
}
// The page says it came back: restored from the back/forward cache, or loaded again after the browser discarded
// the tab. Discards normally reach the worker as tab events; this covers the ones it missed (core/tab-return.js).
async function noteReturn(members, msg, first) {
  const now = Date.now();
  await loadGaps();
  for (const m of members) {
    const r = runtimeOf(m.id);
    if (!r || !controlOf(m.id)) continue;
    const id = m.tabId;
    const back = cacheReturn({ restored: msg.restored, shownAt: Number(msg.shownAt), now });
    if (back) {
      diag('tab.bfcache', { tabId: id, ms: Math.max(0, now - (Number(msg.shownAt) || now)), gap: !!back.gap });
      if (back.gap) await recordGap(m.id, { tabId: id, ...back.gap });
    }
    if (msg.wasDiscarded !== true) continue;
    const openGap = healthGaps.get(m.id)?.get(id) || null;
    const recentGap = (closedGaps.get(m.id) || []).filter((g) => g.tabId === id && g.reason === 'discarded').at(-1) || null;
    let plan = discardReturn({ wasDiscarded: true, first, openGap, recentGap, now });
    if (plan && !plan.close) {
      // nobody saw it go: count from the last chunk stored for this tab, or from when the tab it replaces closed
      let lastStoredAt = r.writes.get(id) ?? null;
      if (lastStoredAt == null && (r.tabChunks.get(id) || 0) > 0) {
        const pages = await getAllBySession(await db(), 'replayPages', m.id).catch(() => []);
        lastStoredAt = pages.filter((x) => x.tabId === id && Number.isFinite(x.t1)).reduce((t, x) => Math.max(t, x.t1), 0) || null;
      }
      const row = r.tabs.get(id);
      const before = lastStoredAt == null && row?.url ? [...r.tabs.values()].filter((x) => x.tabId !== id && x.closedFrom === 'discarded' &&
        Number.isFinite(x.closedAt) && now - x.closedAt < 60000 && fallbackMeta(x.url).url === fallbackMeta(row.url).url) : [];
      plan = discardReturn({ wasDiscarded: true, first, openGap, recentGap, lastStoredAt, predecessorClosedAt: before.length === 1 ? before[0].closedAt : null, now });
    }
    if (!plan) continue;
    diag('tab.returned', { tabId: id, close: plan.close, gap: !!plan.gap });
    if (plan.gap) {
      await recordGap(m.id, { tabId: id, ...plan.gap });
      await putTab(m.id, id, { wasDiscarded: true });
    }
    if (plan.step) await lifeStep(m.id, id, 'restored', now);
  }
}
// The recorder of this tab's current document now feeds these recordings: their tab rows say so.
async function confirmMembers(tabId, ph, members, current, ts) {
  if (!members.length) return;
  const settings = await getSettings();
  const confirmedAt = Date.now();
  const status = tabStatus(current, (u) => !!P.excludedBy(u, settings));
  const meta = await documentMeta(members[0].id, tabId, ph.documentId, current.url);
  for (const m of members) {
    const r = runtimeOf(m.id);
    if (!r) continue;
    const prev = r.tabs.get(m.tabId);
    await putTab(m.id, m.tabId, (rec) => {
      if (r.captures.get(tabId)?.port !== ph.port || !controlOf(m.id)) return null;
      const close = gapChange(rec, false, confirmedAt);
      if (rec.navAt > ts || rec.metaAt > ts) return rec.status === 'uncaptured' ? { ...close, status } : close;
      return { ...close, windowId: current.windowId, ...meta, metaAt: ts, status, favicon: rec.favicon || '' };
    });
    if (!prev || !prev.favicon) refreshFavicon(m.id, m.tabId, current.url);
    await noteLoad(m.id, m.tabId, tabId, ph, ts).catch(warn);
  }
}
// A document that answered with an error status (a 404 page) is recorded like any page, and flagged: on the tab
// (loadError for the current document; errorOnly while every document the tab loaded in this recording failed) and
// as one 'loaderror' step per failed document. An unknown status counts as a page that loaded.
async function noteLoad(sessionId, tabId, physId, ph, ts) {
  const r = runtimeOf(sessionId);
  if (!r || r.captures.get(physId)?.port !== ph.port) return;
  const status = ph.http >= 400 ? ph.http : 0;
  const noted = ph.loadNoted ||= new Set();
  const first = !noted.has(sessionId);
  noted.add(sessionId);
  await putTab(sessionId, tabId, (rec) => {
    if (status) return rec.loadError?.status === status && !first ? null : { loadError: { status, at: ts }, errorOnly: !rec.loadedOk };
    return rec.loadError || rec.errorOnly || !rec.loadedOk ? { loadError: null, errorOnly: false, loadedOk: true } : null;
  });
  if (status && first) {
    const label = 'Page failed to load (' + status + ')';
    await addStep(sessionId, { tabId, ts, kind: 'loaderror', verb: 'Page failed to load', target: '(' + status + ')', context: '', label, status, url: '', title: '' });
  }
}
// Brings the attached recorder of a tab in line with the recordings that cover it now: a new epoch when they
// changed, Stop when none is left. Returns what a caller needs to decide about injecting.
function syncTab(tabId) { return tabJob(tabId, () => syncTabNow(tabId)); }
async function syncTabNow(tabId) {
  const [tab, documentId, settings] = await Promise.all([chrome.tabs.get(tabId).catch(() => null), currentDocument(tabId), getSettings(), ensureRuntimes()]);
  const want = desiredMembers(tab, settings);
  const ph = phys.get(tabId);
  if (!ph || !documentId || ph.documentId !== documentId || disconnectedPorts.has(ph.port)) return { tab, documentId, want, attached: false };
  const record = await captureRecord(tabId);
  const open = openEpoch(record, ph.pageId);
  if (!want.length) {
    if (open) await saveRecord(tabId, closeEpochs(record, Date.now()));
    dropCapture(tabId);
    safePost(ph.port, { type: 'stop', discard: !!(tab?.url && P.excludedBy(tab.url, settings)) });
    return { tab, documentId, want, attached: false };
  }
  if (!open || !sameMembers(open.members, want)) {
    const { joined, members } = await issueEpoch(tabId, ph, want, { floor: ph.epoch || 0, running: true });
    if (!members.length) {
      dropCapture(tabId);
      safePost(ph.port, { type: 'stop', discard: true });
      return { tab, documentId, want: [], attached: false };
    }
    await confirmMembers(tabId, ph, members.filter((m) => joined.includes(m.id)), tab, Date.now());
  }
  return { tab, documentId, want, attached: true };
}
// A recording that just ended leaves its recorders. Returns the ports of the pages that were told to stop (it was
// their last member): they stay connected until their last batch is acknowledged.
async function releaseRecorders(r) {
  const views = [...r.ports.values()];
  await syncTabs(views.map((v) => v.physicalId));
  return views.filter((v) => phys.get(v.physicalId)?.port !== v.port).map((v) => v.port);
}
async function syncTabs(ids) {
  await Promise.all([...new Set(ids)].map((id) => syncTab(id).catch(warn)));
}

async function handlePort(port, msg) {
  if (!msg || typeof msg !== 'object') return;
  const sender = port.sender || {};
  const tab = sender.tab;
  if (!tab) return;
  if (msg.type === 'diag') {
    for (const e of (Array.isArray(msg.entries) ? msg.entries : []).slice(0, 100)) diag(String(e && e.type), Object.assign({}, e, { tabId: tab.id, origin: sender.url || tab.url }), 'content');
    return;
  }
  if (msg.type === 'hello') return onHello(port, msg);
  if (msg.type === 'batch') return handleBatch(port, msg);
  const ph = phys.get(tab.id);
  if (!ph || ph.port !== port || ph.pageId !== msg.pageId) return;
  if (msg.type === 'style') return onStyleAsk(port, tab, ph, msg);
  if (msg.type === 'asset') return onAssetAsk(port, tab, ph, msg);
  if (msg.type === 'asset-missing') return assetsMissing(tab.id, ph, typeof msg.url === 'string' ? msg.url : '', typeof msg.why === 'string' ? msg.why.slice(0, 20) : 'page');
  if (msg.type === 'style-missing') return stylesMissing(tab.id, ph, typeof msg.url === 'string' && msg.url ? msg.url : msg.key, STYLE_WHY.includes(msg.why) ? msg.why : 'page');
  if (msg.type === 'beat') {
    ph.beatAt = Date.now();
    ph.capturing = msg.capturing !== false;
    ph.hidden = msg.hidden === true;
    if (msg.vis && typeof msg.vis === 'object') {
      ph.vis = msg.vis; ph.visAt = ph.beatAt;
      // blank since the first heartbeat that said so (not since somebody first asked): counts from the page, no paint needed
      ph.blankAt = globalThis.ABX.blank.classify(msg.vis) === 'blank' ? (ph.blankAt || ph.beatAt) : null;
    }
    const inputAt = Number(msg.inputAt) || 0;
    if (inputAt > (ph.inputAt || 0)) {
      ph.inputAt = inputAt;
      for (const r of runtimes.values()) if (r.captures.get(tab.id)?.port === port) noteActivity(r.id, inputAt);
    }
  } else if (msg.type === 'life') {
    const kind = msg.state === 'frozen' ? 'frozen' : msg.state === 'resumed' ? 'resumed' : null;
    if (!kind) return;
    for (const r of [...runtimes.values()]) {
      const view = r.ports.get(ph.pageId);
      if (view?.port === port && controlOf(r.id)) await lifeStep(r.id, view.tabId, kind, Number(msg.ts) || Date.now());
    }
  }
}

// ---------- page styles the page could not read (shared/styles.js) ----------
// A stylesheet from another origin without CORS cannot be read in the page, so the capture library leaves its
// <link> as an address and offline replay has nothing to show. The recorder asks for the text of that one address
// and the worker may fetch it: only http(s), the browser's cache first, no credentials, no referrer, no headers of
// our own, 8 s, 16 MB at most, and only if what comes back is a stylesheet. The only other fetch is its twin for
// pictures and fonts below. Never for
// an excluded or blur-all-text page, nor when "Capture page styles" is off for any recording of the tab. The text
// goes back to the recorder (never into the page) and comes in again as an ordinary event of that page's stream.
// Each request is listed in the local diagnostics by site (the address cut to its origin) and size.
// A sheet that cannot be had is counted on the tab's row, so health, Studio and exports can say styles are missing.
const ST = globalThis.ABX.styles;
const STYLE_TIMEOUT_MS = 8000;
// One address is fetched for one document of one recording once, and once more if the worker no longer has its text.
const STYLE_TRIES_KEY = 'abxStyleTries', STYLE_TRIES_MAX = 2;
const STYLE_ASK_FETCHES = 30;    // requests one stylesheet may cause, its imports included
const STYLE_WHY = ['off', 'many', 'size', 'address', 'page'];
const styleTexts = ST.createTextCache(ST.TEXT_CACHE_MAX); // document + address -> text, for the next full snapshot
const styleFailed = new Map();   // document + address -> reason word
const styleInflight = new Map(); // document + address -> promise
const styleHash = (s) => ABX.rec.blobHash(s);
let styleTriesRun = Promise.resolve();
function styleTry(ctx, url) {
  const run = styleTriesRun.then(async () => {
    const tries = (await chrome.storage.session.get(STYLE_TRIES_KEY))[STYLE_TRIES_KEY] || {};
    const keys = ctx.ids.map((id) => styleHash(id + '\n' + ctx.pageId + '\n' + url));
    if (keys.every((k) => (tries[k] || 0) >= STYLE_TRIES_MAX)) return false;
    for (const k of keys) tries[k] = (tries[k] || 0) + 1;
    const all = Object.keys(tries);
    if (all.length > 4000) for (const old of all.slice(0, 1000)) delete tries[old];
    await chrome.storage.session.set({ [STYLE_TRIES_KEY]: tries });
    return true;
  }).catch(() => false);
  styleTriesRun = run;
  return run;
}
async function fetchStyle(ctx, url, depth) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), STYLE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: 'force-cache', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'follow', signal: ctl.signal });
    const from = res.url || url;
    if (!ST.isHttp(from)) return { reason: 'address' };
    if (!res.ok || !res.body) return { reason: 'http' };
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > ST.SHEET_MAX) { ctl.abort(); return { reason: 'size' }; }
      parts.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
    const type = res.headers.get('content-type') || '';
    let decoder;
    try { decoder = new TextDecoder((/charset=["']?([\w-]+)/i.exec(type) || [])[1] || 'utf-8'); } catch (e) { decoder = new TextDecoder(); }
    const text = decoder.decode(bytes);
    if (!ST.looksLikeCss(text, type)) return { reason: 'type' };
    let css = ST.absolutize(text, from);
    // the sheets it imports, the same way (a few, two levels deep); one that cannot be had stays an @import, which
    // replay never loads
    if (depth < ST.IMPORT_DEPTH && css.includes('@import')) {
      const found = new Map();
      for (const i of ST.imports(css).slice(0, 20)) {
        if (!ST.isHttp(i.url) || found.has(i.url)) continue;
        found.set(i.url, (await styleText(ctx, i.url, depth + 1)).text ?? null);
      }
      css = ST.inlineImports(css, (u) => found.get(u) ?? null, 1);
    }
    if (css.length > ST.SHEET_MAX) return { reason: 'size' };
    return { text: css };
  } catch (e) {
    return { reason: e && e.name === 'AbortError' ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}
// The text of one address for one document: from memory, else fetched. { text } or { reason }.
function styleText(ctx, url, depth = 0) {
  const k = ctx.pageId + '\n' + url;
  const have = styleTexts.take(k);
  if (have !== undefined) return Promise.resolve({ text: have });
  if (styleFailed.has(k)) return Promise.resolve({ reason: styleFailed.get(k) });
  if (styleInflight.has(k)) return styleInflight.get(k);
  const run = (async () => {
    if (ctx.left-- <= 0) return { reason: 'many' };
    if (!(await styleTry(ctx, url))) return { reason: 'tried' };
    const t0 = Date.now();
    const r = await fetchStyle(ctx, url, depth);
    diag('style.fetch', { url, ok: r.text != null, reason: r.reason || null, bytes: r.text != null ? r.text.length : 0, ms: Date.now() - t0, depth });
    if (r.text != null) styleTexts.put(k, r.text);
    else {
      if (styleFailed.size > 2000) styleFailed.clear();
      styleFailed.set(k, r.reason);
    }
    return r;
  })().finally(() => styleInflight.delete(k));
  styleInflight.set(k, run);
  return run;
}
const styleMembers = (tabId, port) => [...runtimes.values()].filter((r) => r.captures.get(tabId)?.port === port && controlOf(r.id));
// One more stylesheet of this document that a recording does not have: once per address, on the tab row of every
// recording the document is in. The row keeps a count and, to count an address once, a hash of it salted with the
// recording's id (never the address).
async function stylesMissing(tabId, ph, address, why) {
  if (typeof address !== 'string' || !address) return;
  address = address.slice(0, 2048);
  ph.styleMissing ||= new Map();
  let told = ph.styleMissing.get(address);
  if (!told) {
    if (ph.styleMissing.size >= 200) return;
    ph.styleMissing.set(address, told = new Set());
  }
  const members = styleMembers(tabId, ph.port).filter((r) => !told.has(r.id));
  if (!members.length) return;
  diag('style.missing', { tabId, why });
  for (const r of members) {
    told.add(r.id);
    const at = Date.now();
    const h = styleHash(r.id + '\n' + address);
    await putTab(r.id, aliasOf(r, tabId), (cur) => {
      const keys = Array.isArray(cur.stylesMissingKeys) ? cur.stylesMissingKeys : [];
      if (keys.includes(h) || keys.length >= 200) return null;
      return { stylesMissing: keys.length + 1, stylesMissingKeys: [...keys, h], stylesMissingAt: cur.stylesMissingAt || at };
    }).catch(warn);
    healthLast.delete(r.id);
  }
}
async function onStyleAsk(port, tab, ph, msg) {
  const key = typeof msg.key === 'string' ? msg.key.slice(0, 2048) : '';
  const url = typeof msg.url === 'string' ? msg.url.slice(0, 2048) : '';
  if (!key) return;
  const answer = (out) => { if (phys.get(tab.id) === ph && ph.port === port) safePost(port, { type: 'style', pageId: ph.pageId, key, ...out }); };
  const refuse = async (why) => { await stylesMissing(tab.id, ph, url || key, why); answer({ missing: why }); };
  const members = styleMembers(tab.id, port);
  if (!members.length) return;
  const [settings, now] = await Promise.all([getSettings(), chrome.tabs.get(tab.id).catch(() => null)]);
  // the document that asks, by the address it was loaded from and the one it shows now
  const pages = [...new Set([port.sender && port.sender.url, now && now.url].filter(Boolean))];
  const every = [settings, ...members.map((r) => controlOf(r.id)?.state.settings).filter(Boolean)];
  if (!ST.isHttp(url) || !pages.length || !pages.every(ST.isHttp)) return refuse('address');
  if (pages.some((page) => every.some((s) => P.excludedBy(page, s)))) return refuse('excluded');
  if (pages.some((page) => every.some((s) => P.privateFor(page, s)))) return refuse('private');
  if (every.some((s) => s.captureStyles === false)) return refuse('off');
  ph.styleKeys ||= new Set();
  if (!ph.styleKeys.has(key) && ph.styleKeys.size >= ST.DOCUMENT_SHEETS_MAX) return refuse('many');
  ph.styleKeys.add(key);
  if (members.some((r) => (r.styleBytes || 0) >= ST.RECORDING_MAX)) return refuse('full');
  const got = await styleText({ pageId: ph.pageId, ids: members.map((r) => r.id), left: STYLE_ASK_FETCHES }, url);
  if (got.text == null) return refuse(got.reason || 'network');
  for (const r of members) {
    r.styleUrls ||= new Set();
    if (r.styleUrls.has(url)) continue;
    r.styleUrls.add(url);
    r.styleBytes = (r.styleBytes || 0) + got.text.length;
  }
  answer({ text: got.text });
}

// ---------- pictures and fonts a recorded page loaded (shared/styles.js) ----------
// The twin of the stylesheet fetch above, under the same rules: only an http(s) address the recorded page itself has
// loaded (the recorder names it from the page's resource timeline; one of the page's own origin that is in the browser's
// cache is read there by the recorder and never reaches this worker), no credentials, no
// referrer, no headers of our own, 8 s, 12 MB at most, and only if the bytes are a picture or a font. Never for an
// excluded or blur-all-text page, nor when "Save pictures and fonts" is off for any recording of the tab. The bytes
// go back to the recorder as a data: URL (never into the page) and come in again as an ordinary event of that page's
// stream. Each request is listed in the local diagnostics by site and size. One that cannot be had (it may need the
// site's cookies) is counted on the tab's row once the page could not read it either, so health can say so.
const assetData = ST.createTextCache(ST.ASSET_CACHE_MAX); // address -> data: URL
const assetFailed = new Map();   // address -> reason word
const assetInflight = new Map(); // address -> promise
async function fetchAsset(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), STYLE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: 'force-cache', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: ctl.signal });
    if (!ST.isHttp(res.url || url)) return { reason: 'address' };
    return await ST.readAsset(res);
  } catch (e) {
    return { reason: e && e.name === 'AbortError' ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}
function assetOf(pageId, url) {
  const key = pageId + '\n' + url;
  const have = assetData.take(key);
  if (have !== undefined) return Promise.resolve({ data: have });
  if (assetFailed.has(key)) return Promise.resolve({ reason: assetFailed.get(key) });
  if (assetInflight.has(key)) return assetInflight.get(key);
  const run = (async () => {
    const t0 = Date.now();
    const r = await fetchAsset(url);
    diag('asset.fetch', { url, ok: r.data != null, reason: r.reason || null, bytes: r.bytes || 0, ms: Date.now() - t0 });
    if (r.data != null) assetData.put(key, r.data);
    else {
      if (assetFailed.size > 4000) assetFailed.clear();
      assetFailed.set(key, r.reason);
    }
    return r;
  })().finally(() => assetInflight.delete(key));
  assetInflight.set(key, run);
  return run;
}
// One more picture or font of this document that a recording does not have: once per address, on the tab row of
// every recording the document is in (a count and, to count an address once, a salted hash of it; never the address).
async function assetsMissing(tabId, ph, address, why) {
  if (typeof address !== 'string' || !address) return;
  address = address.slice(0, 2048);
  ph.assetMissing ||= new Map();
  let told = ph.assetMissing.get(address);
  if (!told) {
    if (ph.assetMissing.size >= 4000) return;
    ph.assetMissing.set(address, told = new Set());
  }
  const members = styleMembers(tabId, ph.port).filter((r) => !told.has(r.id));
  if (!members.length) return;
  diag('asset.missing', { tabId, why });
  for (const r of members) {
    told.add(r.id);
    await noteAssetMisses(r.id, aliasOf(r, tabId), [address]);
  }
}
async function noteAssetMisses(id, tabId, addresses) {
  const hashes = addresses.filter(url => typeof url === 'string' && url).map(url => styleHash(id + '\n' + url));
  await putTab(id, tabId, (cur) => {
    const keys = new Set(cur.assetsMissingKeys || []);
    const before = keys.size;
    for (const h of hashes) keys.add(h);
    if (keys.size === before) return null;
    return { assetsMissing: (cur.assetsMissing || before) + keys.size - before, assetsMissingKeys: [...keys].slice(0, 400), assetsMissingAt: cur.assetsMissingAt || Date.now() };
  }).catch(warn);
  healthLast.delete(id);
}
async function onAssetAsk(port, tab, ph, msg) {
  const url = typeof msg.url === 'string' ? msg.url.slice(0, 2048) : '';
  if (!url) return;
  const answer = (out) => { if (phys.get(tab.id) === ph && ph.port === port) safePost(port, { type: 'asset', pageId: ph.pageId, url, ...out }); };
  const members = styleMembers(tab.id, port);
  if (!members.length) return;
  const [settings, now] = await Promise.all([getSettings(), chrome.tabs.get(tab.id).catch(() => null)]);
  const pages = [...new Set([port.sender && port.sender.url, now && now.url].filter(Boolean))];
  const every = [settings, ...members.map((r) => controlOf(r.id)?.state.settings).filter(Boolean)];
  if ((!ST.isHttp(url) && !(msg.local && url.startsWith('blob:'))) || !pages.length || !pages.every(ST.isHttp)) return answer({ missing: 'address' });
  if (pages.some((page) => every.some((s) => P.excludedBy(page, s)))) return answer({ missing: 'excluded' });
  if (pages.some((page) => every.some((s) => P.privateFor(page, s)))) return answer({ missing: 'private' });
  if (every.some((s) => s.saveImages === false)) return answer({ missing: 'off' });
  ph.assetKeys ||= new Set();
  if (!ph.assetKeys.has(url) && ph.assetKeys.size >= ST.DOCUMENT_ASSETS_MAX) return answer({ missing: 'many' });
  ph.assetKeys.add(url);
  if (msg.local) {
    const missing = ST.admitAsset(members, msg.local.hash, msg.local.bytes);
    return answer(missing ? { missing } : { local: true });
  }
  const got = await assetOf(ph.pageId, url);
  if (got.data == null) return answer({ missing: got.reason || 'network' });
  const missing = ST.admitAsset(members, styleHash(got.data), ST.assetBytes(got.data));
  answer(missing ? { missing } : { data: got.data });
}

const disconnectedPorts = new WeakSet();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'abx') return;
  if (!port.sender || !port.sender.tab || port.sender.frameId) { port.disconnect(); return; }
  const portTab = port.sender.tab.id;
  diag('port.connect', { tabId: portTab });
  port.onMessage.addListener((msg) => {
    initialized.then(() => handlePort(port, msg)).catch((e) => console.warn('Offview: port message', e));
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    disconnectedPorts.add(port);
    diag('port.disconnect', { tabId: portTab });
    if (phys.get(portTab)?.port !== port) return;
    dropCapture(portTab);
    setTimeout(() => {
      if (!phys.has(portTab)) injectOnNavigation(portTab).catch(warn);
    }, 500);
  });
});

// ---------- tab + navigation listeners (only while recording) ----------
const navDedupe = createNavDeduper(2000);
// The live recordings this tab event belongs to, each with its runtime and the id it knows the tab by. A tab that
// is already gone (tab: null) still reaches the person's recording, as before, and any agent recording with its row.
async function recordingTabs(tabId, known) {
  await initialized;
  const ctls = controls();
  if (!ctls.length) return [];
  let tab = known || null;
  if (!tab) try { tab = await chrome.tabs.get(tabId); } catch (e) { tab = null; }
  const out = [];
  for (const ctl of ctls) {
    const r = await ensureRuntime(ctl.id, ctl.manual);
    const id = aliasOf(r, tabId);
    if (tab && ownPage(tab)) continue; // Offview's own pages are never tabs of a recording
    if (tab ? !covers(ctl, tab) : !ctl.manual && !r.tabs.has(id)) continue;
    out.push({ ctl, state: ctl.state, sid: ctl.id, r, tab, tabId: id });
  }
  return out;
}
// Agent recordings follow their scope live: a tab that enters it (joins the group, matches the pattern, is opened
// from a member tab) gets a row and an "Added" step; one that leaves gets "Removed". Its content before it joined
// or after it left never reaches the recording (the recorder's epochs see to that, see syncTab).
async function refreshMembership(tab, options) {
  if (!tab || tab.id == null) return;
  if (!registry.snapshot().length) return;
  return tabJob(tab.id, () => refreshMembershipNow(tab, options));
}
async function refreshMembershipNow(tab, { opened = false } = {}) {
  const settings = await getSettings();
  for (const ctl of controls()) {
    if (ctl.manual) continue;
    const r = await ensureRuntime(ctl.id, false);
    if (!owns(ctl.state.scope, tab.id)) {
      if (ownPage(tab)) continue;
      const facts = tabFacts(tab);
      ctl.state = await registry.edit(ctl.id, (s) => {
        if (owns(s.scope, tab.id) || agentOwners(tab.id, s.sessionId).length || openingReserved(tab.id, s.sessionId)) return s;
        const target = openingTargets.get(tab.id);
        let scope = target?.ownerId === s.sessionId && s.joined?.[target.openerId] == null
          ? followOpener(s.scope, tab, target.openerId) : s.scope;
        if (scope === s.scope && !heldUnkeyed(tab) && admitsTab(s.scope, facts, P.patternMatches)) scope = pinMember(s.scope, tab.id);
        return scope === s.scope ? s : { ...withFirstTab(s, Date.now()), scope, hadTab: true };
      }) || ctl.state;
      if (owns(ctl.state.scope, tab.id)) {
        const target = openingTargets.get(tab.id);
        if (target?.documentId) startOpeningScript(tab.id, target.documentId);
        await updateSession(ctl.id, { scope: ctl.state.scope }).catch(warn);
      }
    }
    const id = aliasOf(r, tab.id);
    const row = r.tabs.get(id);
    const member = covers(ctl, tab);
    const active = !!row && !row.leftAt && !gone(row);
    const ts = Date.now();
    if (member && !active && ownPage(tab)) continue; // owned by id; its row starts when it reaches a web page
    if (member && !active) {
      const status = tabStatus(tab, (u) => !!P.excludedBy(u, settings));
      const url = tab.url || tab.pendingUrl || '';
      const hidden = status === 'excluded' || status === 'unsupported';
      await putTab(ctl.id, id, { windowId: tab.windowId, status: status === 'unsupported' && !url ? 'live' : status, leftAt: null, ...fallbackMeta(hidden ? '' : url) });
      if (status === 'excluded') await logExcluded(ctl.id, id);
      await addStep(ctl.id, opened
        ? { tabId: id, ts, kind: 'open', verb: 'Opened', target: 'a new tab', context: '', label: 'Opened new tab', url: '', title: '' }
        : { tabId: id, ts, kind: 'scope', verb: 'Added', target: 'to the recording', context: '', label: 'Added to the recording', url: '', title: '' });
      if (!hidden) refreshFavicon(ctl.id, id, url);
      noteActivity(ctl.id, ts);
      noteOccupancy(ctl.id);
      healthLast.delete(ctl.id); // its list of tabs changed: the next health request looks again
    } else if (!member && active) {
      healthLast.delete(ctl.id);
      await putTab(ctl.id, id, (rec) => ({ ...gapChange(rec, false, ts), leftAt: ts }));
      await addStep(ctl.id, { tabId: id, ts, kind: 'scope', verb: 'Removed', target: 'from the recording', context: '', label: 'Removed from the recording', url: '', title: '' });
      noteOccupancy(ctl.id);
    }
  }
  syncAwake();
}

const L = {
  async created(tab) {
    await initialized;
    // A tab that arrives already discarded is not a new tab: the browser brought an old one back under a new id.
    if (tab.discarded) await markPreexisting(tab.id);
    await refreshMembership(tab, { opened: true });
    for (const { ctl, sid, tabId } of await recordingTabs(tab.id, tab)) {
      if (!ctl.manual) continue;
      noteOccupancy(sid);
      const settings = await getSettings();
      const status = tabStatus(tab, (u) => !!P.excludedBy(u, settings));
      const url = tab.url || tab.pendingUrl || '';
      await putTab(sid, tabId, {
        windowId: tab.windowId, status: status === 'unsupported' && !url ? 'live' : status,
        ...fallbackMeta(status === 'excluded' ? '' : url),
      });
      await addStep(sid, { tabId, ts: Date.now(), kind: 'open', verb: 'Opened', target: 'a new tab', context: '', label: 'Opened new tab', url: '', title: '' });
    }
  },
  async removed(tabId) {
    movedWindows.delete(tabId);
    groupFacts.delete(tabId);
    await initialized;
    const closed = [];
    for (const ctl of controls()) {
      const r = await ensureRuntime(ctl.id, ctl.manual);
      const id = aliasOf(r, tabId);
      const row = r.tabs.get(id);
      if (!row || (!ctl.manual && (row.leftAt || gone(row)))) continue;
      if (!gone(row)) closed.push([ctl.id, id]);
      await putTab(ctl.id, id, (cur) => ({ status: cur.uncapturedReason ? cur.status : 'closed', ...(cur.closedAt ? {} : { closedAt: Date.now(), closedFrom: cur.status }) }));
      await addStep(ctl.id, { tabId: id, ts: Date.now(), kind: 'close', verb: 'Closed', target: 'tab', context: '', label: 'Closed tab', url: '', title: '' });
      await closeLifeGap(ctl.id, id, Date.now(), true).catch(warn);
      healthLast.delete(ctl.id);
      noteActivity(ctl.id, Date.now());
      noteOccupancy(ctl.id);
    }
    navDedupe.forget(tabId);
    refused.delete(tabId);
    unsupportedSeen.delete(tabId);
    forgetRecord(tabId);
    if (closed.length) settleClosed(tabId, closed).catch(warn);
  },
  async activated({ tabId }) {
    for (const { sid, r, tab, tabId: id } of await recordingTabs(tabId)) {
      if (!tab) continue;
      const t = r.tabs.get(id);
      if (t && t.status === 'excluded') continue;
      await addStep(sid, { tabId: id, ts: Date.now(), kind: 'focus', verb: 'Switched to', target: 'this tab', context: '', label: 'Switched to this tab', url: t ? t.url : '', title: t ? t.title : '' });
    }
  },
  async updated(tabId, info, tab) {
    const ts = Date.now();
    if (info.url && !/^https?:/i.test(info.url)) {
      await L.nav({ tabId, frameId: 0, url: info.url, timeStamp: Date.now() }, 'nav');
    }
    if ('groupId' in info || info.url) await refreshMembership(tab);
    if (!('discarded' in info) && !('frozen' in info) && !info.title) return;
    // The browser also reports a tab frozen for an instant while one of its pages goes into the back/forward cache.
    // That is a navigation: only a tab that is still frozen a moment later was frozen, and only such a tab resumes.
    let frozen = info.frozen === true;
    if (frozen) {
      await new Promise((res) => setTimeout(res, FROZEN_CONFIRM_MS));
      frozen = (await chrome.tabs.get(tabId).catch(() => null))?.frozen === true;
    }
    for (const { sid, r, tab: now, tabId: id } of await recordingTabs(tabId)) {
      const rec = r.tabs.get(id);
      if (rec && rec.status === 'excluded') continue;
      if (info.discarded === true) await lifeStep(sid, id, 'discarded');
      else if (info.discarded === false) await lifeStep(sid, id, 'restored');
      if (frozen) await lifeStep(sid, id, 'frozen', ts);
      else if (info.frozen === false && rec?.status === 'frozen') await lifeStep(sid, id, 'resumed');
      if ('title' in info && rec && tab?.url === now?.url && /^https?:/.test(tab.url || '') && !P.excludedBy(tab.url, await getSettings())) {
        const documentId = await currentDocument(tabId);
        const meta = await documentMeta(sid, tabId, documentId, tab.url);
        await putTab(sid, id, (cur) => cur.status === 'excluded' || cur.status === 'unsupported' ||
          cur.navAt > ts || cur.metaAt > ts ? null : { ...meta, metaAt: ts });
      }
    }
  },
  async replaced(addedTabId, removedTabId) {
    await initialized;
    navDedupe.forget(removedTabId);
    // The browser gave a tab a new id (it does when it discards one): the same logical tab goes on under the new id
    // in every recording that had it: ownership, the row's aliases, and what the tab was allowed before we held it.
    const moved = [];
    for (const ctl of controls()) {
      const r = await ensureRuntime(ctl.id, ctl.manual);
      const target = aliasOf(r, removedTabId);
      const had = ctl.manual || r.tabs.has(target) || owns(ctl.state.scope, removedTabId);
      // ownership, what was taken out by hand, and the baseline all move to the new id: a tab that was not this
      // recording's before is not its tab now, and one that was open before the start still counts as that
      if (!ctl.manual) {
        const next = await registry.edit(ctl.id, (s) => {
          const scope = replaceMember(s.scope, removedTabId, addedTabId);
          const grants = movedGrants(s, removedTabId, addedTabId);
          return scope === s.scope && !grants ? s : { ...s, scope, ...grants };
        });
        if (next && next.scope !== ctl.state.scope) await updateSession(ctl.id, { scope: next.scope }).catch(warn);
      }
      if (!had) continue;
      r.aliases[addedTabId] = target;
      const aliases = Object.assign({}, r.aliases);
      await updateSession(ctl.id, { aliases });
      const rec = r.tabs.get(target);
      if (rec) await putTab(ctl.id, target, { aliases: [...new Set([...((rec && rec.aliases) || []), addedTabId])] });
      if (rec) moved.push([ctl.id, target]);
    }
    const st = await getState();
    if (st.recording && st.sharedTabs?.[removedTabId]) {
      const sharedTabs = { ...st.sharedTabs, [addedTabId]: st.sharedTabs[removedTabId] };
      delete sharedTabs[removedTabId];
      await setState({ ...st, sharedTabs });
    }
    forgetRecord(removedTabId);
    for (const m of [detachedAt, loadingSince, groupFacts, movedWindows, refused, unsupportedSeen]) m.delete(removedTabId);
    await moveAwake(addedTabId, removedTabId);
    // a tab discarded this way was reported under its new id before anything here knew whose it was
    const tab = await chrome.tabs.get(addedTabId).catch(() => null);
    if (tab?.discarded) for (const [sid, id] of moved) if (controlOf(sid)) await lifeStep(sid, id, 'discarded');
    syncAwake();
  },
  async nav(d, kind) {
    if (d.frameId !== 0 || (d.documentLifecycle && d.documentLifecycle !== 'active')) return;
    await initialized;
    if (!controls().length) return;
    if (kind === 'nav' && d.documentId && d.documentLifecycle === 'active' && !d.transitionQualifiers?.includes('forward_back') &&
        /^https?:/i.test(d.url) && settingsCache && !P.excludedBy(d.url, settingsCache)) {
      if (agentOwners(d.tabId).length) startOpeningScript(d.tabId, d.documentId);
      else if (openingTargets.has(d.tabId)) openingTargets.get(d.tabId).documentId = d.documentId;
    }
    const ts = Math.round(d.timeStamp || Date.now());
    const fresh = await chrome.tabs.get(d.tabId).catch(() => null);
    if (fresh) await refreshMembership(fresh);
    const list = await recordingTabs(d.tabId, fresh);
    if (!list.length) return;
    if (!navDedupe.accept(d.tabId, d.url, d.documentId, ts)) return;
    const settings = await getSettings();
    const ph = phys.get(d.tabId);
    if (kind === 'nav' && ph && ph.documentId !== d.documentId && ph.documentId !== await currentDocument(d.tabId) && phys.get(d.tabId) === ph) {
      dropCapture(d.tabId);
    }
    if (!/^https?:/i.test(d.url || '')) {
      for (const { sid, tabId } of list) await putTab(sid, tabId, (rec) => rec.navAt > ts ? null : { url: '', title: '', favicon: '', status: 'unsupported', navAt: ts });
      await syncTab(d.tabId).catch(warn);
      return refreshCaptureHealth();
    }
    if (P.excludedBy(d.url, settings)) {
      await syncTab(d.tabId).catch(warn);
      for (const { sid, tabId } of list) await logExcluded(sid, tabId, ts);
      return refreshCaptureHealth();
    }
    if (kind === 'nav' && d.documentId && phys.get(d.tabId)?.documentId !== d.documentId && fresh &&
        d.documentId === await currentDocument(d.tabId)) {
      await captureTab(fresh);
    } else {
      await syncTab(d.tabId).catch(warn);
    }
    for (const { sid, r, tab, tabId } of list) {
      const meta = await documentMeta(sid, d.tabId, d.documentId, d.url, ts);
      await ensureTyped(sid).catch(() => null);
      const { url, title } = strictFields(meta, d.url, settings, sid);
      const step = navStep(url || fallbackMeta(d.url).url, kind);
      const rec = r.tabs.get(tabId);
      if (rec && rec.status === 'excluded') r.excludedLogged.delete(tabId);
      await putTab(sid, tabId, (cur) => cur.navAt > ts ? null : {
        status: tab?.discarded ? 'discarded' : tab?.frozen ? 'frozen'
          : cur.status === 'uncaptured' && !r.captures.has(d.tabId) ? 'uncaptured' : 'live',
        navAt: ts, ...(cur.metaAt > ts ? {} : { url, title, metaAt: ts, ...(hostOf(url) !== hostOf(cur.url) ? { favicon: '' } : {}) }),
      });
      if (step) await addStep(sid, Object.assign({ tabId, ts, url, title, documentId: d.documentId }, step));
      noteActivity(sid, ts);
    }
    if (kind === 'spa' && !phys.has(d.tabId)) await injectOnNavigation(d.tabId);
  },
};
const openingScripts = new Map(), openingTargets = new Map();
function openingReserved(tabId, sessionId) {
  const target = openingTargets.get(tabId);
  if (!target || !registry.snapshot().length || agentOwners(tabId).length) return false;
  return target.pending || target.ownerId !== sessionId;
}
function startOpeningScript(tabId, documentId) {
  if (openingScripts.has(documentId)) return;
  const install = chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, injectImmediately: true, files: CONTENT_FILES,
  }).catch(() => null);
  openingScripts.set(documentId, install);
  install.finally(() => openingScripts.delete(documentId));
}
const onCommitted = (d) => {
  if (d.frameId === 0 && (!d.documentLifecycle || d.documentLifecycle === 'active') && openingTargets.get(d.tabId)?.openerId == null) {
    openingTargets.delete(d.tabId);
  }
  L.nav(d, 'nav').catch(warn);
};
const onHistory = (d) => L.nav(d, 'spa').catch(warn);
const onCreated = (t) => {
  if (!t.discarded && !ownPage(t) && !openingTargets.has(t.id)) openingTargets.set(t.id, { pending: true });
  L.created(t).catch(warn);
};
const onRemoved = (id) => {
  openingTargets.delete(id);
  dropCapture(id);
  L.removed(id).then(() => refreshCaptureHealth()).catch(warn);
};
const onActivated = (i) => L.activated(i).catch(warn);
const onUpdated = (id, info, tab) => {
  if ('groupId' in info) groupFacts.set(id, info.groupId);
  if (info.discarded) dropCapture(id);
  L.updated(id, info, tab).then(() => {
    if (info.discarded) return refreshCaptureHealth();
    if ('groupId' in info) return onGroupChanged(id, tab);
    if (info.status === 'complete' || (info.frozen === false && tab.status === 'complete')) return injectOnNavigation(id);
  }).catch(warn);
};
const onLoaded = (d) => { if (d.frameId === 0) injectOnNavigation(d.tabId).catch(warn); };
const onReplaced = (a, r) => {
  // alias at once so lifecycle events for the new id that arrive meanwhile land on the logical tab
  if (rt && stateCache?.recording && stateCache.sessionId === rt.id) rt.aliases[a] = logical(r);
  dropCapture(r);
  L.replaced(a, r).then(() => injectOnNavigation(a)).catch(warn);
};
const onDetached = (id) => {
  movedWindows.set(id, null);
  refreshCaptureHealth().catch(warn);
};
const onAttached = (id, { newWindowId }) => {
  movedWindows.set(id, newWindowId);
  ready.then(async () => {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (tab) await refreshMembership(tab);
    for (const ctl of controls()) {
      const r = await ensureRuntime(ctl.id, ctl.manual);
      const tabId = aliasOf(r, id);
      if (ctl.manual ? !inScope(scopeOf(ctl.state), tabFacts({ ...(tab || { id }), windowId: newWindowId }), tabId) : !owns(ctl.state.scope, id)) {
        if (ctl.manual) await putTab(ctl.id, tabId, (rec) => gapChange(rec, false, Date.now()));
      } else if (r.tabs.has(tabId)) await putTab(ctl.id, tabId, { windowId: newWindowId });
    }
    await injectOnNavigation(id);
  }).catch(warn);
};
// Tab group scope of the person's recording: a tab that joins the recorded group is captured from now on; one that
// leaves it stops (its recorder loses this member or stops, see syncTab).
async function onGroupChanged(id, tab) {
  await ready;
  const st = stateCache;
  if (st?.recording && rt?.id === st.sessionId && scopeOf(st).mode === 'group' && rt.tabs.has(logical(id)) &&
      !inScope(scopeOf(st), tabFacts(tab), logical(id))) {
    await putTab(st.sessionId, logical(id), (rec) => gapChange(rec, false, Date.now()));
  }
  return injectOnNavigation(id);
}
function warn(e) { console.warn('Offview:', e); }

// Registered synchronously at top level so the event that wakes a stopped worker mid-recording is not lost;
// every handler checks state.recording first, so outside a recording each event is a cheap no-op.
chrome.tabs.onCreated.addListener(onCreated);
chrome.tabs.onRemoved.addListener(onRemoved);
chrome.tabs.onActivated.addListener(onActivated);
chrome.tabs.onUpdated.addListener(onUpdated);
chrome.tabs.onReplaced.addListener(onReplaced);
chrome.tabs.onDetached.addListener(onDetached);
chrome.tabs.onAttached.addListener(onAttached);
// "Opened from" as the browser saw it: a link or window.open from an owned tab makes the new tab a descendant.
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => {
  const target = { openerId: d.sourceTabId, pending: true };
  openingTargets.set(d.tabId, target);
  initialized.then(async () => {
    if (!registry.snapshot().length) return;
    const [tab, source, settings] = await Promise.all([
      chrome.tabs.get(d.tabId).catch(() => null),
      chrome.tabs.get(d.sourceTabId).catch(() => null),
      getSettings(),
    ]);
    if (!tab || openingTargets.get(d.tabId) !== target) return;
    const owner = primaryOwners(d.sourceTabId).find(s => !s.joined?.[d.sourceTabId] &&
      (s.scope.followOpeners || admitsTab(s.scope, tabFacts(tab), P.patternMatches)));
    if (owner && isEligibleTab(source, settings)) Object.assign(target, { ownerId: owner.sessionId, pending: false });
    else openingTargets.delete(d.tabId);
    await refreshMembership(tab, { opened: true });
    return tab.id;
  }).finally(() => {
    if (openingTargets.get(d.tabId) === target) openingTargets.delete(d.tabId);
  }).then(id => id != null && injectOnNavigation(id)).catch(warn);
});
chrome.webNavigation.onCommitted.addListener(onCommitted);
chrome.webNavigation.onHistoryStateUpdated.addListener(onHistory, { url: [{ schemes: ['http', 'https'] }] });
chrome.webNavigation.onReferenceFragmentUpdated.addListener(onHistory, { url: [{ schemes: ['http', 'https'] }] });
chrome.webNavigation.onDOMContentLoaded.addListener(onLoaded, { url: [{ schemes: ['http', 'https'] }] });

// ---------- favicons (local favicon cache, no network) ----------
function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
async function faviconFor(url) {
  try {
    const res = await fetch(chrome.runtime.getURL('/_favicon/?pageUrl=' + encodeURIComponent(url) + '&size=32'));
    if (!res.ok) return '';
    const type = res.headers.get('content-type') || 'image/png';
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length) return '';
    return 'data:' + type + ';base64,' + toBase64(bytes);
  } catch (e) { return ''; }
}
async function refreshFavicon(sessionId, tabId, url) {
  const host = hostOf(url);
  const r = runtimeOf(sessionId);
  if (!host || !r) return;
  let f = r.favicons.get(host);
  if (f === undefined) { f = await faviconFor(fallbackMeta(url).url); r.favicons.set(host, f); }
  if (f) await putTab(sessionId, tabId, (cur) => hostOf(cur.url) === host ? { favicon: f } : null).catch(() => {});
}

// ---------- injection ----------
async function registerScripts(settings) {
  const base = { id: SCRIPT_ID, matches: CONTENT_MATCHES, js: CONTENT_FILES, runAt: 'document_idle', allFrames: false, persistAcrossSessions: false };
  const ex = excludeMatchesFor(P.effectivePatterns(settings));
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (existing.length) await chrome.scripting.updateContentScripts([{ ...base, excludeMatches: ex }]);
  else await chrome.scripting.registerContentScripts([{ ...base, excludeMatches: ex }]);
}
async function unregisterScripts() {
  try {
    const regs = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
    if (regs.length) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  } catch (e) { /* none registered */ }
}
const CAPTURE_ERROR = 'No tabs are being captured.';
const HELLO_TIMEOUT_MS = 2500;
async function currentDocument(tabId) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
  return frame?.documentId;
}
// Makes sure the tab's current document has its one recorder when a live recording covers it: brings an attached
// recorder's members up to date, or injects the content script and waits for its hello. When that fails, every
// recording that wanted the page marks the tab uncaptured and opens a gap.
const injections = new Map();
async function captureTab(tab) {
  const tabId = tab.id;
  const { documentId, want, attached } = await syncTab(tabId);
  if (attached) return 'active';
  if (!want.length) return 'idle';
  if (documentId && refused.get(tabId)?.documentId === documentId) return 'unsupported';
  let denied = false;
  const active = () => !!documentId && phys.get(tabId)?.documentId === documentId && !!phys.get(tabId).epoch;
  const pending = injections.get(tabId);
  if (pending && pending.documentId === documentId) return pending.result;

  let signal, timer;
  const hello = new Promise((resolve) => { signal = resolve; });
  const entry = { documentId, hello: (id) => { if (id === documentId) signal(true); } };
  injections.set(tabId, entry);
  async function install() {
    if (!documentId) return false;
    const opening = openingScripts.get(documentId);
    if (opening) {
      await opening;
      if (active()) return true;
    }
    const target = { tabId, documentIds: [documentId] };
    const injectImmediately = want.some(m => !m.ctl.manual);
    const [doc] = await chrome.scripting.executeScript({ target, injectImmediately, func: () => !globalThis.__abxActive });
    if (!doc || doc.error) return false;
    if (!doc.result || active()) return hello;
    if (injections.get(tabId) !== entry) return false;
    const results = await chrome.scripting.executeScript({ target, injectImmediately, files: CONTENT_FILES });
    return results.some((result) => !result.error) && hello;
  }
  entry.result = (async () => {
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), HELLO_TIMEOUT_MS); });
    await Promise.race([install().catch((e) => { denied = REFUSAL.test(String((e && e.message) || e)); return false; }), timeout]);
    if (active()) return 'attached';
    const [current, currentId, settings] = await Promise.all([
      chrome.tabs.get(tabId).catch(() => null), currentDocument(tabId), getSettings(),
    ]);
    if (injections.get(tabId) === entry && currentId === documentId && current?.url === tab.url) {
      const observed = Date.now();
      for (const m of desiredMembers(current, settings)) {
        await putTab(m.id, m.tabId, (rec) => {
          const ctl = controlOf(m.id);
          if (active() || injections.get(tabId) !== entry || !ctl || gone(rec) || rec.navAt > observed ||
              !covers(ctl, current) || P.excludedBy(current.url, settingsCache)) return null;
          if (denied) return { status: 'unsupported', windowId: current.windowId, ...fallbackMeta(current.url) };
          return { status: 'uncaptured', windowId: current.windowId, ...fallbackMeta(current.url),
            ...(documentId && !current.frozen && gapChange(rec, true, observed)) };
        });
        if (!denied) noteRepair(m.id, m.tabId, 'failed');
      }
      if (denied && !active()) { refused.set(tabId, { documentId, url: current.url }); diag('capture.refused', { tabId }); }
    }
    return active() ? 'attached' : denied ? 'unsupported' : 'failed';
  })().finally(() => {
    clearTimeout(timer);
    signal(false);
    if (injections.get(tabId) === entry) injections.delete(tabId);
  });
  return entry.result;
}
const scopeOf = (state) => normalizeScope(state && state.scope, state && state.windowId);
// All tabs: the content script is registered for every page. Any narrower scope (or All tabs with a tab
// removed): nothing is registered and in-scope tabs get the script on each of their own page loads. Agent
// recordings never register it: their tabs are injected one by one.
async function syncInjection(state, settings) {
  if (!state || !state.recording || !registersForAllPages(scopeOf(state))) return unregisterScripts();
  return registerScripts(settings);
}
function isCaptureTarget(state, tab, settings) {
  if (!tab?.url || !inScope(scopeOf(state),
    movedWindows.has(tab.id) ? { ...tab, windowId: movedWindows.get(tab.id) } : tab, logical(tab.id))) return false;
  const status = tabStatus(tab, (url) => !!P.excludedBy(url, settings));
  return (status === 'live' || status === 'frozen') && refused.get(tab.id)?.url !== tab.url;
}
async function injectOnNavigation(tabId) {
  await initialized;
  if (!controls().length) return;
  for (const ctl of controls()) await ensureRuntime(ctl.id, ctl.manual);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const no = refused.get(tabId);
  if (no && (!tab || no.url !== tab.url || no.documentId !== await currentDocument(tabId))) refused.delete(tabId);
  if (tab && (phys.has(tabId) || desiredMembers(tab, await getSettings()).length)) await captureTab(tab);
  syncAwake();
  await refreshCaptureHealth();
}

// The person's recording shows "No tabs are being captured." on the toolbar when none of its tabs has a recorder.
function captureHealth(state, tabs, settings, r) {
  const targets = tabs.filter((tab) => isCaptureTarget(state, tab, settings));
  const { mode } = scopeOf(state);
  return {
    targets,
    active: targets.some((tab) => r.captures.has(tab.id)),
    armed: (mode === 'all' || mode === 'window' || mode === 'group') && !targets.length,
  };
}
let healthUpdate = Promise.resolve();
function refreshCaptureHealth() {
  const r = rt;
  if (!r || r.reconciling || !stateCache?.recording || stateCache.sessionId !== r.id) return Promise.resolve();
  const run = healthUpdate.then(async () => {
    const [tabs, settings] = await Promise.all([chrome.tabs.query({}), getSettings()]);
    const state = await getState();
    if (rt !== r || r.reconciling || !state.recording || state.sessionId !== r.id) return;
    const { active, armed } = captureHealth(state, tabs, settings, r);
    if (active || armed) {
      if (state.error !== CAPTURE_ERROR) return;
      const next = { ...state };
      delete next.error;
      await setState(next);
    } else {
      if (state.error === CAPTURE_ERROR) return;
      await setState({ ...state, error: CAPTURE_ERROR });
    }
    await updateActionUi();
  });
  healthUpdate = run.catch(warn);
  return run;
}

async function reconcileOpenTabs(state, settings) {
  const r = rt;
  const tabs = await chrome.tabs.query({});
  const { targets } = captureHealth(state, tabs, settings, r);
  r.reconciling = true;
  try {
    const results = await Promise.all(targets.map((tab) => captureTab(tab)));
    return { ...captureHealth(state, await chrome.tabs.query({}), settings, r),
      injected: results.filter((result) => result === 'attached').length };
  } finally {
    r.reconciling = false;
  }
}
// Every open tab a live recording covers gets its recorder (agent start, worker restart, repair).
async function captureCovered(only) {
  const settings = await getSettings();
  const tabs = (await chrome.tabs.query({})).filter((tab) => desiredMembers(tab, settings).some((m) => !only || m.id === only));
  const results = await Promise.all(tabs.map((tab) => captureTab(tab).catch(() => 'failed')));
  return { tabs: tabs.length, attached: results.filter((x) => x === 'attached' || x === 'active').length };
}

// ---------- toolbar ----------
const ACTION_POPUP = 'popup.html';
let actionUi = Promise.resolve();
function updateActionUi() {
  const run = actionUi.then(paintActionUi);
  actionUi = run.catch(() => {});
  return run;
}
async function paintActionUi() {
  const state = await getState();
  const agents = registry.snapshot().length;
  const recording = !!state.recording;
  await chrome.action.setIcon({ path: (recording && !state.error) || (!recording && agents) ? REC_ICONS : ICONS }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ color: RED });
  const byAgent = (recording && !!state.startedBy) || (!recording && agents > 0);
  await chrome.action.setBadgeText({ text: state.error ? '!' : byAgent ? 'AI' : recording ? 'REC' : '' });
  const by = recording && state.startedBy ? 'Offview: recording, started by an agent' + (state.startedBy.agent ? ' (' + String(state.startedBy.agent).slice(0, 40) + ')' : '') + '. ' : '';
  const beside = agents ? (agents === 1 ? '1 agent recording' : agents + ' agent recordings') + ' running. ' : '';
  const title = state.error ? 'Offview: ' + state.error : by + beside + (recording
    ? 'Offview: recording. Click for the control panel' : 'Offview: open the control panel');
  await chrome.action.setTitle({ title });
}

function createMenus(settings) {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    const c = (o) => chrome.contextMenus.create(Object.assign({ contexts: ['action'] }, o), () => void chrome.runtime.lastError);
    c({ id: 'abx-studio', title: 'Open Studio' });
    c({ id: 'abx-strict', title: 'Strict privacy', type: 'checkbox', checked: !!settings.strictPrivacy });
    c({ id: 'abx-settings', title: 'Settings' });
  });
}

async function openControlPanel(tab) {
  try {
    const target = tab?.id != null ? { tabId: tab.id } : {};
    if (!await chrome.action.getPopup(target)) await chrome.action.setPopup({ ...target, popup: ACTION_POPUP });
    await chrome.action.openPopup();
  } catch (e) {
    await chrome.windows.create({ url: chrome.runtime.getURL(ACTION_POPUP), type: 'popup', width: 380, height: 620 }).catch(warn);
  }
}
// Studio (library, viewer, settings) opens in an existing tab when there is one. Starts nothing.
async function openStudio({ sessionId = null, page = 'library' } = {}) {
  const path = sessionId ? 'viewer.html?session=' + encodeURIComponent(sessionId) : page === 'settings' ? 'settings.html' : 'library.html';
  const t = await openPage(path);
  return { ok: true, url: chrome.runtime.getURL(path), tabId: t && t.id };
}
const openingPages = new Map();
function openPage(path) {
  const url = chrome.runtime.getURL(path);
  if (openingPages.has(url)) return openingPages.get(url);
  const opening = (async () => {
    const existing = (await chrome.tabs.query({})).find((t) => (t.pendingUrl || t.url) === url);
    if (!existing) return chrome.tabs.create({ url });
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    return existing;
  })().finally(() => openingPages.delete(url));
  openingPages.set(url, opening);
  return opening;
}

// ---------- start / stop ----------
const zeros = () => new Array(48).fill(0);
const UNDO_MS = 10000;           // an accidental recording can be restored this long, then its data is deleted
const NO_ELIGIBLE_TABS = 'No eligible tabs to record. Choose an open web page that is not excluded.';
const VIAS = ['popup', 'shortcut', 'icon', 'agent', 'menu', 'library', 'viewer', 'page'];
const viaOf = (v) => (VIAS.includes(v) ? v : 'page');
// Start, stop and toggle run one at a time: a double click or a held shortcut must not create two sessions.
let lifecycle = Promise.resolve();
function serial(fn) {
  const run = lifecycle.then(fn, fn);
  lifecycle = run.catch(() => {});
  return run;
}

// Turns a scope request into concrete ids. req: { mode, windowId?, tabIds? } or nothing (the shortcut and
// the icon use the last choice in the popup, recordScope, against the focused window and its active tab).
const focusedWindow = () => chrome.windows.getLastFocused({ windowTypes: ['normal'], populate: true }).catch(() => null);
const activeTabsOf = (w) => ((w && w.tabs) || []).filter((t) => t.active);
async function resolveScope(req, settings, openTabs) {
  settings ??= await getSettings();
  const r = req && typeof req === 'object' ? req : {};
  const mode = r.mode === 'group' || SCOPE_MODES.includes(r.mode) ? r.mode : r.windowId != null ? 'window' : settings.recordScope;
  if (mode === 'all') return normalizeScope({ mode });
  if (mode === 'group') return normalizeScope({ mode, groupId: r.groupId });
  const focused = (mode === 'window' && r.windowId == null) || (mode === 'tab' && !Object.hasOwn(r, 'tabIds')) ? await focusedWindow() : null;
  if (mode === 'window') {
    const w = r.windowId != null ? Number(r.windowId) : focused && focused.id;
    return normalizeScope({ mode, windowId: w });
  }
  let want = r.tabIds;
  if (!req && mode === 'tabs') {
    ({ abxScopeTabs: want } = await chrome.storage.session.get('abxScopeTabs'));
  }
  if (mode === 'tab' && !Object.hasOwn(r, 'tabIds')) want = activeTabsOf(focused).map((t) => t.id);
  openTabs ??= await chrome.tabs.query({});
  const open = new Set(openTabs.filter((t) => isEligibleTab(t, settings)).map((t) => t.id));
  let { tabIds } = normalizeScope({ mode, tabIds: want });
  tabIds = tabIds.filter((id) => open.has(id));
  if (mode === 'tab') tabIds = tabIds.slice(0, 1);
  return normalizeScope({ mode, tabIds });
}

// Agent seam (docs/ARCHITECTURE.md "Recorder API"): the popup's messages and a future command router call these.
function startRecording(opts = {}) { return serial(() => startRecordingNow(opts)); }
function stopRecording(opts = {}) { return serial(() => stopRecordingNow(opts)); }
function setTabInRecording(tabId, include, opts = {}) { return serial(() => setTabNow(Number(tabId), !!include, opts)); }

const NO_GROUP = 'A tab group recording needs a tab group. Put the tabs in a group, or choose another scope.';
async function startRecordingNow(opts = {}) {
  const prev = await getState();
  if (prev.recording) return prev;
  const via = viaOf(opts.via);
  // agent starts may set this recording's quality and strict privacy (the snapshot in afrState.settings)
  const settings = Object.assign({}, await getSettings());
  if (['lite', 'balanced', 'full'].includes(opts.quality)) settings.quality = opts.quality;
  if (opts.strict === true) settings.strictPrivacy = true;
  // A recording an agent starts (with or without a key) is never the person's own: it has a baseline, see below.
  const agent = via === 'agent';
  const startedBy = agent && opts.startedBy ? { agent: opts.startedBy.agent || null, via: opts.startedBy.via || null, keyed: false, screen: opts.startedBy.screen || 'off' } : null;
  const autopilot = agent ? normalizeAutopilot(opts.autopilot) : null;
  const openTabs = await chrome.tabs.query({});
  let req = opts.scope || (opts.windowId != null ? { mode: 'window', windowId: opts.windowId } : null);
  // opening: the caller's own page is the tab, about to be sent to a web address (claim-and-go)
  const opening = agent && opts.opening === true;
  let claimOnly = false;
  if (agent) {
    // An agent's start never falls back to what the person last chose in the popup: with no scope it claims nothing
    // by itself. "The tab" without an id would be whichever tab the person has in front: refused.
    const mode = req && typeof req === 'object' ? req.mode : null;
    if (mode === 'tab' && !Array.isArray(req.tabIds)) return { ...NEEDS_TAB_ID };
    if (mode === 'window') req = agentWindowScope(req, opts.callerTab, openTabs);
    claimOnly = opts.claimOnly === true || !(mode === 'group' || SCOPE_MODES.includes(mode));
    if (claimOnly && !(mode === 'tab' || mode === 'tabs')) req = { mode: 'tabs', tabIds: [] };
    // ids a rule found (not ids the caller named) claim nothing: every open tab was here before the start
    if (opts.byRule === true && (mode === 'tab' || mode === 'tabs')) req = { ...req, tabIds: [] };
  }
  let scope = await resolveScope(req, settings, openTabs);
  if (scope.mode === 'group' && scope.groupId == null) return { ok: false, code: 'no-group', error: NO_GROUP };
  // The baseline: every tab open now. The scope's rule (window, group, all) covers only tabs created later; a tab
  // from the baseline is recorded only when the caller names that exact tab (tabIds here, add or open later).
  const named = agent ? ids(req && req.tabIds) : [];
  if (agent) scope = normalizeScope({ ...scope, baseline: baselineOf(openTabs, ownTabs(opts, opening ? named : [])) });
  const tabs = openTabs.filter((t) => inScope(scope, t));
  const fixedTabs = scope.mode === 'tab' || scope.mode === 'tabs';
  const noEligibleTabs = { ok: false, code: 'no-eligible-tabs', error: NO_ELIGIBLE_TABS };
  const showError = via === 'shortcut' || via === 'icon';
  // an agent's recording may start with no tab: it claims them later, or its rule waits for new ones
  const emptyOk = opening || (agent && (claimOnly || !fixedTabs));
  if ((fixedTabs || scope.mode === 'window') && !tabs.length && !emptyOk) {
    if (showError) {
      await setState({ ...prev, error: NO_ELIGIBLE_TABS });
      await updateActionUi().catch(warn);
    }
    return noEligibleTabs;
  }
  const windowId = scope.windowId;
  const startedAt = sessionStamp();
  const id = 's' + startedAt;
  const session = {
    asideChat: await asideConsent().catch(() => false),
    id, name: autoName([], startedAt), autoName: true, startedAt, endedAt: null, keep: false, version: 2,
    quality: settings.quality, settings, windowId, scope, startedBy, ...(autopilot ? { autopilot } : {}), bytesRaw: 0, bytesStored: 0, chunkCount: 0, stepCount: 0, tabCount: 0,
    capturedTabs: 0, frozenTabs: 0, discardedTabs: 0, excludedTabs: 0, hosts: [], activity: zeros(), aliases: {}, blurNodes: [],
    // per-session key for the typed-value tags (REVIEW 8.9); the tags arrive with the batches
    typed: { v: 1, h: [] },
  };
  const d = await db();
  const state = { recording: true, sessionId: id, startedAt, windowId, scope, settings, via, startedBy, ...(autopilot ? { autopilot } : {}) };
  if (agent && opts.coding && await codingConsent(opts.coding.kind) === true) state.coding = opts.coding;
  async function rollback(error) {
    await stopShare(id, Date.now()).catch(warn);
    await setState({ ...prev, recording: false, ...(error ? { error } : {}) }).catch(warn);
    await setUnkeyedIdle(null);
    await unregisterScripts();
    deleting.add(id); // nothing more is written for it; its recorders lose this member (or stop)
    await syncTabs([...(runtimeOf(id)?.captures.keys() || [])]);
    await removeSession(id).catch(warn);
    runtimes.delete(id);
    await updateActionUi().catch(warn);
  }
  try {
    await syncInjection(state, settings);
    await createSession(d, session, ABX.detect.newTypedKey());
    await startShare(agent ? { ...state, capture: agentWindow(opts, tabs) } : state).catch(warn);
    await ensureRuntime(id);
    for (const t of tabs) {
      if (ownPage(t)) continue;
      const status = tabStatus(t, (u) => !!P.excludedBy(u, settings));
      const url = t.url || t.pendingUrl || '';
      const hidden = status === 'excluded' || status === 'unsupported';
      await putTab(id, t.id, {
        windowId: t.windowId, status, firstSeen: startedAt,
        ...fallbackMeta(hidden ? '' : url),
        wasFrozen: status === 'frozen', wasDiscarded: status === 'discarded',
      });
      if (status === 'excluded') await logExcluded(id, t.id);
      if (!hidden) refreshFavicon(id, t.id, url);
    }
    await setState(state);
    await setUnkeyedIdle(state, tabs.length > 0);
    syncAwake();
    const { active, armed, injected } = await reconcileOpenTabs(state, settings);
    if (!active && !armed && !emptyOk) {
      await rollback(showError ? NO_ELIGIBLE_TABS : null);
      return noEligibleTabs;
    }
    await updateActionUi();
    if (scope.mode === 'tabs' && !agent) await chrome.storage.session.set({ abxScopeTabs: scope.tabIds }).catch(warn);
    if (unkeyedIdle) { await refreshOccupancy(id).catch(warn); await armIdle().catch(warn); }
    startSummaryTimer();
    diag('recording.start', { via, scope: scope.mode, tabs: tabs.length, injected, quality: settings.quality, strict: !!settings.strictPrivacy });
    if (!agent && session.asideChat === null) promptAside(bridge).catch(() => {});
    if (!agent || !named.length || opening) return state;
    // what became of each tab the caller named
    return { ...state, tabs: named.map((tabId) => {
      const t = tabs.find((x) => x.id === tabId);
      return { tabId, outcome: t ? 'added' : openTabs.some((x) => x.id === tabId) ? 'not_recordable' : 'not_found', ...(t && preexistingTab(scope, t) ? { preexisting: true } : {}) };
    }) };
  } catch (e) {
    await rollback('Could not start recording.');
    throw e;
  }
}

const endKey = (id) => 'abxEnd-' + id;
const finalizeAlarm = (id) => 'abx-finalize:' + id;
function libraryChanged(id) {
  chrome.runtime.sendMessage({ cmd: 'library.changed', id }).catch(() => {});
}
function scheduleFinalization(id) {
  return chrome.alarms.create(finalizeAlarm(id), { delayInMinutes: 0.5 });
}
async function persistEnd(id, pending) {
  await updateSession(id, (s) => ({
    endedAt: s.endedAt || pending.endedAt,
    ...(pending.helperCompletion && { helperCompletion: pending.helperCompletion }),
    ...(pending.error ? { sealedAt: s.sealedAt || pending.endedAt, error: pending.error } : {}),
  }));
  const tabs = await getAllBySession(await db(), 'tabs', id);
  await Promise.all(tabs.filter((tab) => tab.captureGaps?.at(-1)?.to === null).map((tab) =>
    putTab(id, tab.tabId, (rec) => gapChange(rec, false, pending.endedAt))));
}
async function finishFinalization(id, pending) {
  try {
    const session = await persistEnd(id, pending);
    if (session && !session.sealedAt && Date.now() - session.endedAt < GRACE_MS) {
      await scheduleFinalization(id);
      return;
    }
    await Promise.allSettled([...inflight.values()]);
    await flagUncaptured(id, { final: true, endedAt: session?.endedAt || pending.endedAt }).catch(warn);
    await updateSummary(id, { final: true });
    await finalizeReplaySource(await db(), id);
    await chrome.storage.local.remove(endKey(id));
    ending.delete(id);
    if (rt?.id !== id) runtimes.delete(id);
    // autopilot: a recording started with export options exports itself once it is final (agent/auto-export.js)
    const sealed = await getSession(id);
    if (sealed?.sourceRevision) libraryChanged(id);
    if (sealed?.sourceRevision && !pending.error && !sealed.error && !sealed.discardedAt) Promise.resolve().then(() => autoExportOnStop(id)).catch(warn);
  } catch (e) {
    await scheduleFinalization(id);
    throw e;
  }
}

async function stopRecordingNow({ error = null, openViewer = true, via = 'page', export: exp = null, reason = null, note = null, mark = null } = {}) {
  const state = await getState();
  if (!state.recording) return state;
  const id = state.sessionId;
  if (state.startedBy && viaOf(via) === 'agent') await applyStopExport(id, exp);
  if (reason) await updateSession(id, { stopReason: reason, ...(note ? { stopNote: note } : {}), ...mark }).catch(warn);
  const endedAt = Date.now();
  diag('recording.stop', { via: error ? 'error' : viaOf(via), ms: endedAt - (state.startedAt || endedAt), error: !!error, ...(reason ? { reason } : {}) });
  diagChunks(true);
  const next = { recording: false, sessionId: id, startedAt: state.startedAt, windowId: state.windowId, scope: state.scope, settings: state.settings };
  if (error) next.error = error;
  const pending = { endedAt, scope: state.scope, error };
  ending.set(id, pending);
  const screenDone = stopShare(id, endedAt).catch(warn);
  await chrome.storage.local.set({ [endKey(id)]: pending }).catch(warn);
  await setState(next).catch(warn);
  if (unkeyedIdle) { activity.delete(id); await setUnkeyedIdle(null); armIdle().catch(warn); }
  syncAwake();
  stopSummaryTimer();
  const r = rt?.id === id ? rt : null;
  await closeHealth(id, endedAt).catch(warn);
  // its recorders lose this member (their tails still reach it during the grace window) or stop when it was the last
  const draining = r ? await releaseRecorders(r) : [];
  await Promise.all([screenDone, unregisterScripts(), updateActionUi().catch(warn), scheduleFinalization(id).catch(warn)]);
  try {
    await persistEnd(id, pending);
  } catch (e) {
    error ||= isQuota(e) ? QUOTA_MESSAGE : 'Recording stopped, but saving the recording failed.';
    pending.error = next.error = error;
    await chrome.storage.local.set({ [endKey(id)]: pending }).catch(warn);
    await setState(next).catch(warn);
    await updateActionUi().catch(warn);
    return next;
  }
  if (error) return next;
  // let the tabs deliver their final batches (they keep resending for up to the grace window)
  const t0 = Date.now();
  while (Date.now() - t0 < 2500) {
    await new Promise((r) => setTimeout(r, 200));
    if (!r || (draining.every((port) => disconnectedPorts.has(port)) && Date.now() - r.lastBatchAt > 500 && Date.now() - t0 > 600)) break;
  }
  await saveTask(id, null, null, state.coding);
  await updateSummary(id, { final: true }).catch(warn);
  // A stray start (icon, shortcut) stopped within ~3 s with nothing done in it: discard it, with Undo.
  if (!error && viaOf(via) !== 'agent') {
    const steps = await getAllBySession(await db(), 'steps', id).catch(() => null);
    if (steps && isAccidental({ startedAt: state.startedAt, endedAt, steps })) {
      const at = Date.now();
      await updateSession(id, { discardedAt: at });
      const dropped = Object.assign({}, next, { discarded: { id, at, undoMs: UNDO_MS } });
      await setState(dropped);
      diag('recording.discarded', { ms: endedAt - state.startedAt, tabs: ((await getSession(id)) || {}).tabCount || 0 });
      setTimeout(() => purgeDiscarded().catch(warn), UNDO_MS + 500);
      return dropped;
    }
  }
  runCleanup(id).catch(warn);
  const settings = await getSettings();
  if (openViewer && settings.openViewerOnStop && !error) await openPage('viewer.html?session=' + encodeURIComponent(id)).catch(warn);
  return next;
}

// ---------- agent recordings (keyed logical sessions) ----------
// A caller key names one live recording: starting twice under the same key returns the recording that is already
// running. The key is an ownership label among honest local callers (it routes commands to "my" recording); it is
// not a secret and no boundary against another process with the same native access. Every command that names a
// session is checked against its key here, inside the serialized lifecycle chain.
const SESSION_LIMIT = 32;
let lastStamp = 0;
function sessionStamp() {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}
const publicState = (a) => ({
  recording: true, sessionId: a.sessionId, startedAt: a.startedAt, scope: publicScope(a.scope), settings: a.settings,
  startedBy: a.startedBy, autopilot: a.autopilot || null, via: 'agent', ...(a.error ? { error: a.error } : {}),
});
// Stop may say what to export (export: { video, sop, cut, zoom }); it overrides what start asked for. Written on the record
// before the recording is finalized, where agent/auto-export.js reads it.
async function applyStopExport(id, exp) {
  if (!exp || typeof exp !== 'object' || (typeof exp.video !== 'boolean' && typeof exp.sop !== 'boolean')) return;
  const cur = (await getSession(id))?.autopilot || {};
  await updateSession(id, { autopilot: {
    ...normalizeAutopilot(cur),
    exportVideo: typeof exp.video === 'boolean' ? exp.video : cur.exportVideo === true,
    exportSop: typeof exp.sop === 'boolean' ? exp.sop : cur.exportSop === true,
    ...videoChoiceFields(exp),
  } }).catch(warn);
}
// The tabs open when an agent's recording starts, by id. `own`: the agent page that starts it with open (one of
// Offview's own pages, about to become the recording's first tab) is the recording's own tab, not an old one.
const ids = (list) => [...new Set((Array.isArray(list) ? list : []).map(Number).filter((n) => Number.isSafeInteger(n) && n >= 0))];
const baselineOf = (openTabs, own = []) => openTabs.filter((t) => !(own.includes(t.id) && ownPage(t))).map((t) => t.id);
// The agent page a start comes from is the task's own tab too (it may be sent to a web page with open later), whether
// or not this start opens anything.
const ownTabs = (opts, named) => (Number.isInteger(opts.callerTab?.id) ? [...named, opts.callerTab.id] : named);

function agentWindowScope(req, caller, openTabs) {
  const windowId = req.windowId ?? caller?.windowId;
  const hint = 'Get the task windowId from tabs.list or claim individual tabs by id.';
  if (windowId == null) throw new AgentError('bad_request', 'Window scope needs a windowId outside the agent page.', hint);
  if (!openTabs.some(t => t.windowId === windowId && (req.windowId != null || (t.id === caller.id && ownPage(t))))) {
    throw new AgentError('not_found', 'The requested window or calling agent page is no longer available.', hint);
  }
  return { ...req, windowId };
}

function agentWindow(opts, tabs) {
  const by = opts.startedBy;
  // “Record this” from the agent page: the window that page is in (the one the owner started or chose the task in),
  // whichever of its tabs are named or selected, now or later.
  if (by?.workspace && by.screen === 'window' && by.via === 'page' && opts.callerTab) {
    return { windowId: opts.callerTab.windowId, callerId: opts.callerTab.id };
  }
  const request = opts.scope && typeof opts.scope === 'object' ? opts.scope : opts;
  const windowId = request.windowId ?? opts.callerTab?.windowId;
  const tabIds = ids(request.tabIds);
  if (!tabIds.length) return { windowId };
  const candidate = tabs[0]?.windowId;
  if ((windowId != null && windowId !== candidate) || (opts.callerTab && opts.callerTab.windowId !== candidate) ||
      tabIds.length !== tabs.length || !tabs.every(t => t.windowId === candidate && tabIds.includes(t.id))) return { tabIds };
  return { windowId: candidate, tabIds, callerId: opts.callerTab?.id };
}

const NEEDS_TAB_ID = Object.freeze({ ok: false, code: 'needs-tab-id', error: 'An agent recording takes an open tab only by its id. Get ids from tabs.list, or open pages through open.' });
// What the caller sees of a scope: not the list of tabs that were open before the start.
const publicScope = (scope) => { const { baseline, ...rest } = scope || {}; return rest; };
const agentView = (state) => (state && state.scope && 'baseline' in state.scope ? { ...state, scope: publicScope(state.scope) } : state);
// A tab that turned out to be an old one (the browser brought it back already discarded): no agent recording's
// rule admits it.
async function markPreexisting(tabId) {
  for (const a of registry.snapshot()) {
    const next = await registry.edit(a.sessionId, (s) => {
      const scope = withBaseline(s.scope, tabId);
      return scope === s.scope ? s : { ...s, scope };
    }).catch(warn);
    if (next && next.scope !== a.scope) await updateSession(a.sessionId, { scope: next.scope }).catch(warn);
  }
  const st = stateCache;
  if (st?.recording && Array.isArray(st.scope?.baseline) && !st.scope.baseline.includes(tabId) && !ending.has(st.sessionId)) {
    const scope = { ...st.scope, baseline: [...st.scope.baseline, tabId] };
    await setState({ ...st, scope });
    await updateSession(st.sessionId, { scope }).catch(warn);
  }
}
// The live recording a keyed command addresses. Without a session id it is the key's own recording; a session id
// must belong to the key. Unkeyed commands never reach a keyed recording.
function ownedState({ sessionId = null, callerKey = null } = {}) {
  if (!callerKey) return null;
  return registry.snapshot().find((a) => a.startedBy.callerKey === callerKey && (!sessionId || a.sessionId === sessionId) && !ending.has(a.sessionId)) || null;
}
const ownedControl = (o) => { const a = ownedState(o); return a ? { id: a.sessionId, manual: false, state: a } : null; };

async function startSessionNow(opts = {}) {
  const by = opts.startedBy || {};
  const callerKey = typeof by.callerKey === 'string' ? by.callerKey.slice(0, 200) : '';
  if (!callerKey) throw new AgentError('bad_request', 'A session key is required for a separate recording');
  const live = ownedState({ callerKey });
  // the key's recording is already running: the caller joins it (and is told so; it did not get its own)
  if (live) return { ...publicState(live), reused: true };
  if (registry.snapshot().length >= SESSION_LIMIT) return { ok: false, code: 'too-many', error: SESSION_LIMIT + ' recordings are already running. Stop one first.' };
  if (opts.asideTask && by.agent === 'aside' && by.via === 'page' && bridge.connected() && await asideConsent() === true) {
    const activeParents = registry.snapshot().filter(s => s.asideTask && s.asideChat && !s.restartedAt).map(s => s.asideTask);
    if (activeParents.length) {
      const now = Date.now();
      const link = await bridge.asideRequest({ type: 'aside-record', from: now, to: now, session: opts.asideTask, activeParents }, 2000).catch(() => null);
      if (link?.ok && link.child) throw new AgentError('conflict', 'A parent task is already recording. Do not start a helper recording. Ask it for a browser handoff before opening a work page.');
    }
  }
  const settings = Object.assign({}, await getSettings());
  if (['lite', 'balanced', 'full'].includes(opts.quality)) settings.quality = opts.quality;
  if (opts.strict === true) settings.strictPrivacy = true;
  let req = opts.scope && typeof opts.scope === 'object' ? opts.scope
    : { mode: opts.scope, windowId: opts.windowId, tabIds: opts.tabIds, groupId: opts.groupId, urls: opts.urls };
  if (req.mode === 'tab' && !Array.isArray(req.tabIds)) return { ...NEEDS_TAB_ID };
  // follow: URL patterns whose tabs join by themselves (off unless the caller asks)
  const openTabs = await chrome.tabs.query({});
  if (req.mode === 'window') req = agentWindowScope(req, opts.callerTab, openTabs);
  const opening = opts.opening === true;
  // ids a rule found (not ids the caller named) claim nothing: every open tab was here before the start
  const named = opts.byRule === true ? [] : ids(req.tabIds);
  // The baseline: every tab open now. No rule of this recording (group, window, all, URL patterns, opened-from)
  // admits one of them, now or later; only a claim of that exact tab by id does (tabIds here, add or open later).
  let scope = normalizeMembership({ ...req, tabIds: named, baseline: baselineOf(openTabs, ownTabs(opts, opening ? named : [])),
    follow: [...(Array.isArray(req.follow) ? req.follow : []), ...(Array.isArray(opts.follow) ? opts.follow : [])] }, P.normalizePattern);
  if (scope.mode === 'group' && scope.groupId == null) return { ok: false, code: 'no-group', error: 'No tab group to record. Put the task\'s tabs in a tab group, or name tabs or URL patterns.' };
  if (scope.mode === 'window' && scope.windowId == null) return { ok: false, code: 'no-window', error: 'No window to record.' };
  // The tabs it owns from the start: the ones named, nothing else. A tab another live agent recording owns stays
  // with that recording (first claim wins); the caller records it too only as claimTab allows (share, and the
  // owner's grant for this key or the person's).
  const taken = [];
  const joined = {};
  const proof = await keyProof(callerKey);
  let owned = { ...scope, tabIds: [] };
  for (const t of openTabs) {
    if (!scope.tabIds.includes(t.id)) continue;
    if (openingReserved(t.id, null)) { taken.push(t.id); continue; }
    const { owners, ok } = mayJoin(t.id, proof.handle || null);
    const unkeyed = heldUnkeyed(t);
    if ((owners.length && !(opts.share === true && ok)) || (unkeyed && opts.share !== true)) { taken.push(t.id); continue; }
    owned = pinMember(owned, t.id, opts.share === true);
    const from = joinSources(owners.map((o) => o.sessionId), unkeyed);
    if (from.length) joined[t.id] = from;
  }
  scope = owned;
  const tabs = openTabs.filter((t) => owns(scope, t.id));
  const startedAt = sessionStamp();
  const id = 's' + startedAt;
  const startedBy = { agent: by.agent ? String(by.agent).slice(0, 60) : null, via: by.via || null, callerKey, screen: by.screen || 'off', ...(by.workspace && { workspace: true }), ...proof };
  const autopilot = normalizeAutopilot(opts.autopilot);
  const session = {
    asideChat: await asideConsent().catch(() => false),
    id, name: opts.name || autoName([], startedAt), autoName: !opts.name, startedAt, endedAt: null, keep: false, version: 2,
    quality: settings.quality, settings, windowId: scope.windowId, scope, startedBy, autopilot,
    bytesRaw: 0, bytesStored: 0, chunkCount: 0, stepCount: 0, tabCount: 0,
    capturedTabs: 0, frozenTabs: 0, discardedTabs: 0, excludedTabs: 0, hosts: [], activity: zeros(), aliases: {}, blurNodes: [],
    typed: { v: 1, h: [] },
  };
  const state = { sessionId: id, startedAt, scope, settings, startedBy, autopilot, lastActivityAt: startedAt, emptySince: tabs.length ? null : startedAt, hadTab: scope.tabIds.length > 0, ...(Object.keys(joined).length ? { joined } : {}) };
  const store = await db();
  if (opts.choiceValid && !await opts.choiceValid()) throw new AgentError('conflict', 'The task choice expired or its controller changed before recording started.');
  try {
    await createSession(store, session, ABX.detect.newTypedKey());
    await startShare({ ...state, capture: agentWindow(opts, tabs) }).catch(warn);
    await ensureRuntime(id, false);
    for (const t of tabs) {
      if (ownPage(t)) continue;
      const status = tabStatus(t, (u) => !!P.excludedBy(u, settings));
      const url = t.url || t.pendingUrl || '';
      const hidden = status === 'excluded' || status === 'unsupported';
      await putTab(id, t.id, {
        windowId: t.windowId, status, firstSeen: startedAt, ...fallbackMeta(hidden ? '' : url),
        wasFrozen: status === 'frozen', wasDiscarded: status === 'discarded',
      });
      if (status === 'excluded') await logExcluded(id, t.id);
      if (!hidden) refreshFavicon(id, t.id, url);
    }
    if (opts.asideTask) {
      state.asideTask = opts.asideTask;
      state.asideChat = session.asideChat === true;
    }
    if (opts.coding && await codingConsent(opts.coding.kind) === true) state.coding = opts.coding;
    await registry.set(state);
    syncAwake();
    const { attached } = await captureCovered(id);
    await armIdle();
    startSummaryTimer();
    await updateActionUi().catch(warn);
    diag('recording.start', { via: 'agent', keyed: true, scope: scope.mode, tabs: tabs.length, injected: attached, quality: settings.quality, strict: !!settings.strictPrivacy });
    // what became of each tab the caller named, so a start never records nothing in silence
    const said = named.map((tabId) => {
      const t = openTabs.find((x) => x.id === tabId);
      const outcome = !t ? 'not_found' : taken.includes(tabId) ? 'owned' : !ownPage(t) && !isEligibleTab(t, settings) ? 'not_recordable' : 'added';
      return { tabId, outcome, ...(preexisting(scope, tabId) ? { preexisting: true } : {}) };
    });
    return { ...publicState(state), ...(taken.length ? { owned: taken } : {}), ...(said.length ? { tabs: said } : {}) };
  } catch (e) {
    await stopShare(id, Date.now()).catch(warn);
    deleting.add(id);
    await registry.remove(id).catch(warn);
    await syncTabs([...(runtimeOf(id)?.captures.keys() || [])]);
    await removeSession(id).catch(warn);
    runtimes.delete(id);
    await updateActionUi().catch(warn);
    throw e;
  }
}

async function excludeReleasedChildren(owner) {
  const children = owner.scope.descendants;
  if (!children?.length) return;
  const exclude = s => {
    const baseline = [...new Set([...(s.scope.baseline || []), ...children])];
    return baseline.length === s.scope.baseline?.length ? s : { ...s, scope: { ...s.scope, baseline } };
  };
  for (const ctl of controls()) {
    if (!ctl.state.startedBy || ctl.id === owner.sessionId) continue;
    if (ctl.manual) await setState(exclude(stateCache));
    else await registry.edit(ctl.id, exclude);
  }
}

async function stopSessionNow({ sessionId = null, callerKey = null, error = null, reason = 'agent', note = null, export: exp = null, mark = null } = {}) {
  const state = callerKey ? ownedState({ sessionId, callerKey }) : registry.snapshot().find((a) => a.sessionId === sessionId);
  if (!state) return null;
  const id = state.sessionId;
  await applyStopExport(id, exp);
  await excludeReleasedChildren(state);
  const endedAt = Date.now();
  diag('recording.stop', { via: error ? 'error' : reason, keyed: true, ms: endedAt - state.startedAt, error: !!error });
  diagChunks(true);
  const pending = { endedAt, scope: state.scope, error, reason };
  if (state.delegations?.length) pending.helperCompletion = helperCompletion(state.delegations);
  ending.set(id, pending);
  cancelHelperWait(id);
  const screenDone = stopShare(id, endedAt).catch(warn);
  await chrome.storage.local.set({ [endKey(id)]: pending }).catch(warn);
  await registry.remove(id);
  await dropJoined(id).catch(warn);
  syncAwake();
  activity.delete(id);
  const r = runtimeOf(id);
  await closeHealth(id, endedAt).catch(warn);
  const draining = r ? await releaseRecorders(r) : [];
  const next = { recording: false, sessionId: id, startedAt: state.startedAt, endedAt, scope: publicScope(state.scope), startedBy: state.startedBy, autopilot: state.autopilot || null, reason, ...(note ? { stopNote: note } : {}), ...(error ? { error } : {}) };
  stopSummaryTimer();
  await Promise.all([screenDone, updateActionUi().catch(warn), scheduleFinalization(id).catch(warn), armIdle().catch(warn)]);
  try {
    await updateSession(id, { stopReason: reason, ...(note ? { stopNote: note } : {}), ...mark });
    await persistEnd(id, pending);
  } catch (e) {
    error ||= isQuota(e) ? QUOTA_MESSAGE : 'Recording stopped, but saving the recording failed.';
    pending.error = next.error = error;
    await chrome.storage.local.set({ [endKey(id)]: pending }).catch(warn);
    return next;
  }
  if (error) return next;
  const t0 = Date.now();
  while (Date.now() - t0 < 2500) {
    await new Promise((res) => setTimeout(res, 200));
    if (!r || (draining.every((port) => disconnectedPorts.has(port)) && Date.now() - r.lastBatchAt > 500 && Date.now() - t0 > 600)) break;
  }
  if (!state.restartedAt) await saveTask(id, state.asideTask, null, state.coding);
  if (await updateSummary(id, { final: true }).catch(warn)) libraryChanged(id);
  runCleanup(id).catch(warn);
  return next;
}

// ---------- autopilot: the clocks that end an agent recording by itself ----------
// A recording started with autopilot.idleMinutes stops by itself after that long with no activity in any of its
// own tabs (input, steps, markers), or with no open tab left in its scope. Every agent recording also ends when
// it reaches its maximum duration (autopilot.maxMinutes, 480 unless asked), and two minutes after its start when
// no tab was ever claimed for it. The idle clock starts with the recording's first tab, so one that never has a
// tab ends for that reason (no_tabs) and never as idle. All of them are timestamps in the registry and the check
// runs from an alarm, so none depends on this worker staying alive. A session whose tabs all closed keeps
// recording until one of the clocks runs out.
const STOP_CLOCKS = { noTabsMs: 120000, minuteMs: 60000 };
const stopNote = (reason, a) => (reason === 'no_tabs' ? 'No tab was claimed within 2 minutes, so the recording ended.'
  : reason === 'interrupted' ? 'The browser restarted and no tab was claimed again within 2 minutes, so the recording ended.'
  : reason === 'max_duration' ? 'The recording reached its maximum duration of ' + normalizeAutopilot(a.autopilot).maxMinutes + ' minutes, so it ended.' : null);
const IDLE_ALARM = 'abx-idle';
const UNKEYED_IDLE_KEY = 'abxUnkeyedIdle';
const activity = new Map();
// The recording an agent started without a key has the same two clocks, kept beside afrState:
// { sessionId, startedAt, autopilot, lastActivityAt, emptySince }.
let unkeyedIdle = null;
const idleStates = () => {
  const st = stateCache;
  const own = unkeyedIdle && st?.recording && st.sessionId === unkeyedIdle.sessionId && !ending.has(st.sessionId) ? [unkeyedIdle] : [];
  return [...registry.snapshot(), ...own];
};
const idleStateOf = (sessionId) => idleStates().find((x) => x.sessionId === sessionId) || null;
async function idleEdit(sessionId, change) {
  if (unkeyedIdle?.sessionId !== sessionId) return registry.edit(sessionId, change);
  const next = change(unkeyedIdle);
  if (next && next !== unkeyedIdle) {
    unkeyedIdle = next;
    await chrome.storage.local.set({ [UNKEYED_IDLE_KEY]: next }).catch(warn);
  }
  return next;
}
async function setUnkeyedIdle(state, hadTab = false) {
  unkeyedIdle = state?.autopilot
    ? { sessionId: state.sessionId, startedAt: state.startedAt, autopilot: state.autopilot, lastActivityAt: Date.now(), emptySince: null, hadTab } : null;
  if (unkeyedIdle) await chrome.storage.local.set({ [UNKEYED_IDLE_KEY]: unkeyedIdle }).catch(warn);
  else await chrome.storage.local.remove(UNKEYED_IDLE_KEY).catch(warn);
}
function noteActivity(sessionId, at) {
  if (!at) return;
  const a = idleStateOf(sessionId);
  if (!a) return;
  let cur = activity.get(sessionId);
  if (!cur) activity.set(sessionId, cur = { at: a.lastActivityAt || a.startedAt, savedAt: 0, timer: null });
  at = Math.min(at, Date.now());
  if (at <= cur.at) return;
  cur.at = at;
  const save = () => {
    cur.timer = null;
    cur.savedAt = Date.now();
    idleEdit(sessionId, (s) => (cur.at > (s.lastActivityAt || 0) ? { ...s, lastActivityAt: cur.at } : s)).catch(warn);
  };
  if (Date.now() - cur.savedAt >= 10000) save();
  else if (!cur.timer) cur.timer = setTimeout(save, 10000);
}
// "No open tab left": the empty clock starts when the last tab of the recording goes and is cleared by the next one,
// so a moment with no tab (one closes, the next opens) never stops anything.
async function refreshOccupancy(sessionId) {
  const ctl = controlOf(sessionId);
  if (!ctl || !idleStateOf(sessionId)) return;
  const [tabs, screen] = await Promise.all([chrome.tabs.query({}), liveScreenActivity(sessionId)]);
  const open = !!screen || tabs.some((t) => covers(ctl, t) && !(ctl.manual && ownPage(t))) ||
    !!ctl.state.coding && await codingConsent(ctl.state.coding.kind) === true;
  const now = Date.now();
  await idleEdit(sessionId, (s) => {
    const next = withOccupancy(s, open, screen ? Math.min(now, screen.first) : now);
    const last = screen && Math.min(now, screen.last);
    return last > (next?.lastActivityAt || 0) ? { ...next, lastActivityAt: last } : next;
  });
}
// The recording has a tab now (claimed, added, or admitted by its rule): the "no tab was ever claimed" clock is off.
// Its first tab starts the idle clock, which may now run out before the alarm that was set for the two minutes.
const noteHadTab = (sessionId) => idleEdit(sessionId, (s) => withFirstTab(s, Date.now())).then(armIdle).catch(warn);
function noteOccupancy(sessionId) { if (idleStateOf(sessionId)) refreshOccupancy(sessionId).then(armIdle).catch(warn); }
function touchScreen(id) {
  safe.touch(id);
  const state = idleStateOf(id);
  if (state && (!state.hadTab || state.emptySince)) noteOccupancy(id);
}
const stopDue = (a) => stopDeadline({ ...a, lastActivityAt: Math.max(a.lastActivityAt || 0, activity.get(a.sessionId)?.at || 0) }, STOP_CLOCKS);
// A recording a browser restart left without a tab, ended by its clock: marked like one a crash ended, kept up to
// its last stored page data. Written with its stop reason, in one change.
async function interruptedMark(id, at) {
  const { lastAt } = await recount(await db(), id);
  return { interrupted: { at, keptUntil: lastAt || at } };
}
async function armIdle() {
  const deadlines = idleStates().map((a) => stopDue(a)?.at).filter((x) => x != null);
  if (!deadlines.length) return chrome.alarms.clear(IDLE_ALARM);
  return chrome.alarms.create(IDLE_ALARM, { when: Math.max(Date.now() + 1000, Math.min(...deadlines)) });
}
function checkIdle() {
  return serial(async () => {
    const stopped = [];
    for (const a of idleStates()) {
      await refreshOccupancy(a.sessionId);
      const now = idleStateOf(a.sessionId);
      if (!now) continue;
      const due = stopDue(now);
      if (!due || Date.now() < due.at) continue;
      const { reason } = due;
      const note = stopNote(reason, now);
      diag(reason === 'idle' ? 'recording.idle' : 'recording.ended', { keyed: now !== unkeyedIdle, reason, empty: !!now.emptySince, minutes: now.autopilot?.idleMinutes ?? null });
      const mark = reason === 'interrupted' ? await interruptedMark(a.sessionId, now.restartedAt).catch((e) => { warn(e); return null; }) : null;
      if (now === unkeyedIdle) {
        await stopRecordingNow({ via: 'agent', openViewer: false, reason, note, mark });
      } else await stopSessionNow({ sessionId: a.sessionId, reason, note, mark });
      stopped.push(a.sessionId);
    }
    await armIdle();
    return stopped;
  });
}

// ---------- repair bookkeeping (health) ----------
function noteRepair(sessionId, tabId, result) {
  const r = runtimeOf(sessionId);
  if (!r) return;
  let cur = r.repairs.get(tabId) || { attempts: 0 };
  if (cur.done) cur = { attempts: 0 }; // the last trouble ended; this is a new one
  r.repairs.set(tabId, { attempts: cur.attempts + 1, lastAt: Date.now(), result, ...(result === 'ok' ? { done: true } : {}) });
}

// ---------- capture health (core/health.js) ----------
// What each live recording knows about its tabs, classified by core/health.js: tab ids, times and fixed wording,
// never a URL, title or page text. A watchdog alarm checks every recording twice a minute: it pings recorders that
// went quiet (a hidden page's timers are throttled, its message port is not), attaches or refreshes the ones that
// need it (bounded, with backoff), and keeps each recording's gaps and its session.health on the record.
const HEALTH_ALARM = 'abx-health';
const HEALTH_GAPS_KEY = 'abxHealthGaps';
const PING_AFTER_MS = 12000, PING_WAIT_MS = 2000, HEALTH_FRESH_MS = 5000;
const GAP_STATES = ['not_attached', 'stale', 'blank', 'unsupported'];
const UNSUPPORTED_AFTER_MS = 5000; // a claimed tab may pass through a blank or browser page on its way
const unsupportedSeen = new Map(); // physical tab -> { url, at }
const healthSeen = new Map();   // sessionId -> Map(tabId -> { state, since })
const healthGaps = new Map();   // sessionId -> Map(tabId -> { from, reason }): gaps still open
const healthLast = new Map();   // sessionId -> { at, health, key }
const closedGaps = new Map();   // sessionId -> [{ tabId, from, to, reason }] (this worker's lifetime, newest 50)
const detachedAt = new Map();   // physical tab -> when its recorder went away
const loadingSince = new Map(); // physical tab -> at
let gapsLoaded = null;
function loadGaps() {
  return gapsLoaded ||= chrome.storage.session.get(HEALTH_GAPS_KEY).then((x) => {
    for (const [sid, list] of Object.entries(x[HEALTH_GAPS_KEY] || {})) {
      if (!healthGaps.has(sid)) healthGaps.set(sid, new Map((Array.isArray(list) ? list : []).map((g) => [g.tabId, { from: g.from, reason: g.reason }])));
    }
  }).catch(warn);
}
function saveGaps() {
  const out = {};
  for (const [sid, m] of healthGaps) if (m.size) out[sid] = [...m].map(([tabId, g]) => ({ tabId, from: g.from, reason: g.reason }));
  return chrome.storage.session.set({ [HEALTH_GAPS_KEY]: out }).catch(warn);
}
function armHealth() {
  if (!controls().length) return chrome.alarms.clear(HEALTH_ALARM).catch(warn);
  return chrome.alarms.get(HEALTH_ALARM).then((a) => { if (!a) chrome.alarms.create(HEALTH_ALARM, { periodInMinutes: 0.5 }); }).catch(warn);
}
// The facts core/health.js classifies, for one open tab of one recording.
function tabHealthInput(ctl, r, tab, settings, now) {
  const id = aliasOf(r, tab.id);
  const url = tab.url || tab.pendingUrl || '';
  const row = r.tabs.get(id);
  const rep = r.repairs.get(id);
  const base = { tabId: id, open: true, prev: healthSeen.get(ctl.id)?.get(id),
    repair: rep ? (rep.done ? { attempts: 0, lastAt: rep.lastAt, result: rep.result } : rep) : undefined,
    ...(wasOpenBefore(ctl, tab) ? { preexisting: true } : {}), ...(row?.stylesMissing > 0 ? { stylesMissing: row.stylesMissing } : {}),
    ...(row?.assetsMissing > 0 ? { assetsMissing: row.assetsMissing } : {}) };
  // A page no extension can record, in a tab this recording was given by name (claimed, named, or its group): said
  // plainly, never repaired. In a recording of "all tabs" or a window such pages are simply not part of it.
  const claimed = !ctl.manual || (!!ctl.state.startedBy && ['tab', 'tabs', 'group'].includes(scopeOf(ctl.state).mode));
  const cannot = url && (!/^https?:/i.test(url) || refused.get(tab.id)?.url === url);
  if (cannot && claimed) {
    let seen = unsupportedSeen.get(tab.id);
    if (!seen || seen.url !== url) unsupportedSeen.set(tab.id, seen = { url, at: now });
    if (now - seen.at >= UNSUPPORTED_AFTER_MS || refused.has(tab.id)) return { ...base, unsupported: true, unsupportedSince: seen.at };
    return { ...base, excluded: true };
  }
  unsupportedSeen.delete(tab.id);
  if (cannot || !/^https?:/i.test(url) || P.excludedBy(url, settings) || row?.status === 'excluded') return { ...base, excluded: true };
  if (tab.discarded || tab.frozen) return { ...base, discarded: true };
  const ph = phys.get(tab.id);
  const attached = !!ph && !!ph.epoch && r.captures.get(tab.id)?.port === ph.port;
  const loading = !attached && tab.status === 'loading';
  if (loading) { if (!loadingSince.has(tab.id)) loadingSince.set(tab.id, now); } else loadingSince.delete(tab.id);
  const blank = attached && ph.vis ? globalThis.ABX.blank.classify(ph.vis) : 'unknown';
  return {
    ...base, attached, loading, loadingSince: loadingSince.get(tab.id),
    lastHeartbeatAt: attached ? ph.beatAt : undefined, lastEventAt: attached ? ph.eventAt : undefined, attachedAt: attached ? ph.helloAt : undefined,
    detachedAt: detachedAt.get(tab.id) ?? row?.firstSeen,
    lastWriteAt: r.writes.get(id), lastWriteError: r.writeFailed.has(id), writeErrorAt: r.writeFailed.get(id),
    blank, blankSince: blank === 'blank' ? ph.blankAt || ph.visAt : undefined,
    loadFailed: attached && !!row?.loadError, loadFailedAt: row?.loadError?.at,
  };
}
function healthOf(ctl, r, tabs, settings, now) {
  const inputs = tabs.filter((tab) => !ownPage(tab) && covers(ctl, tab)).map((tab) => tabHealthInput(ctl, r, tab, settings, now));
  const open = [...(healthGaps.get(ctl.id) || [])].map(([tabId, g]) => ({ tabId, from: g.from, to: null, reason: g.reason }));
  const closedUncaptured = [...r.tabs.values()].filter((row) => row.uncapturedReason === 'closed_early').map((row) => row.tabId);
  const pageGap = inputs.length ? null : taskPageGap(ctl.state, r.tabs.values(), now);
  return sessionHealth({ sessionId: ctl.id, recording: true, tabs: inputs, gaps: [...(closedGaps.get(ctl.id) || []), ...open], closedUncaptured, pageGap }, now);
}
// A finished gap: kept for health and written as the recording's gap step row.
async function recordGap(sessionId, gap) {
  const list = closedGaps.get(sessionId) || [];
  list.push(gap);
  closedGaps.set(sessionId, list.slice(-50));
  await addStep(sessionId, { tabId: gap.tabId, ts: gap.from, kind: 'gap', verb: 'Recording gap', target: '', context: '', label: 'Recording gap', url: '', title: '', from: gap.from, to: gap.to, reason: gap.reason }).catch(warn);
}
async function closeGap(sessionId, tabId, to) {
  const open = healthGaps.get(sessionId);
  const g = open?.get(tabId);
  if (!g) return;
  open.delete(tabId);
  await recordGap(sessionId, { tabId, from: g.from, to: Math.max(g.from, to), reason: g.reason });
}
async function closeAttachmentGap(sessionId, tabId, checkpoint) {
  await loadGaps();
  const gap = healthGaps.get(sessionId)?.get(tabId);
  if (gap?.reason !== 'not_attached' || checkpoint < gap.from || checkpoint > Date.now()) return;
  healthSeen.get(sessionId)?.delete(tabId);
  await closeGap(sessionId, tabId, checkpoint);
  await saveGaps();
}
// The browser put a tab to sleep (discarded or froze it): a gap from the browser's own events, not from the watchdog.
const LIFE_REASONS = new Set(['discarded', 'frozen']);
async function openLifeGap(sessionId, tabId, reason, at) {
  await loadGaps();
  const open = healthGaps.get(sessionId) || new Map();
  healthGaps.set(sessionId, open);
  const g = open.get(tabId);
  if (g?.reason === reason) return;
  if (g) await closeGap(sessionId, tabId, at);
  open.set(tabId, { from: at, reason });
  await saveGaps();
}
async function closeLifeGap(sessionId, tabId, at, any = false) {
  await loadGaps();
  const g = healthGaps.get(sessionId)?.get(tabId);
  if (!g || (!any && !LIFE_REASONS.has(g.reason))) return;
  await closeGap(sessionId, tabId, at);
  await saveGaps();
}
// Stop: the gaps still open end with the recording.
async function closeHealth(sessionId, at) {
  await loadGaps();
  for (const tabId of [...(healthGaps.get(sessionId)?.keys() || [])]) await closeGap(sessionId, tabId, at);
  healthGaps.delete(sessionId); healthSeen.delete(sessionId); healthLast.delete(sessionId); closedGaps.delete(sessionId);
  await saveGaps();
  armHealth();
}
// Keeps what the check found: gap rows for periods a tab was not recorded, and the recording's health summary.
async function recordHealth(ctl, r, h) {
  const seen = new Map();
  const open = healthGaps.get(ctl.id) || new Map();
  healthGaps.set(ctl.id, open);
  let changed = false;
  for (const t of h.tabs) {
    seen.set(t.tabId, { state: t.state, since: t.since });
    const bad = GAP_STATES.includes(t.state) && h.problems.some((p) => p.tabId === t.tabId);
    const g = open.get(t.tabId);
    const asleep = !!g && LIFE_REASONS.has(g.reason) && t.state === 'discarded'; // ends with the browser's own event
    if (g && !asleep && (!bad || g.reason !== t.state)) { await closeGap(ctl.id, t.tabId, bad ? t.since : h.checkedAt); changed = true; }
    if (bad && !open.has(t.tabId)) {
      const quiet = Math.max(t.lastHeartbeatAt ?? -Infinity, t.lastEventAt ?? -Infinity);
      open.set(t.tabId, { from: t.state === 'stale' && Number.isFinite(quiet) ? quiet : t.since, reason: t.state });
      changed = true;
    }
    const rep = r.repairs.get(t.tabId);
    if (rep && !rep.done && t.state === 'ok') r.repairs.set(t.tabId, { ...rep, result: 'ok', done: true });
  }
  for (const tabId of [...open.keys()]) if (!seen.has(tabId)) { await closeGap(ctl.id, tabId, h.checkedAt); changed = true; } // closed: a normal end
  healthSeen.set(ctl.id, seen);
  if (changed) await saveGaps();
  const codes = [...new Set(h.problems.map((p) => p.code))];
  const key = h.state + ':' + codes.join(',');
  if (healthLast.get(ctl.id)?.key !== key) await updateSession(ctl.id, { health: { state: h.state, problems: codes, at: h.checkedAt } }).catch(warn);
  healthLast.set(ctl.id, { at: h.checkedAt, health: h, key });
}
let healthRun = Promise.resolve();
// One round for every live recording: ping, classify, record, repair. Resolves with Map(sessionId -> health).
function checkHealth({ repair = true } = {}) {
  const run = healthRun.then(async () => {
    await ready;
    await loadGaps();
    const out = new Map();
    if (!controls().length) { armHealth(); return out; }
    const t0 = Date.now();
    const quiet = [...phys.values()].filter((ph) => t0 - (ph.beatAt || 0) > PING_AFTER_MS);
    for (const ph of quiet) safePost(ph.port, { type: 'ping' });
    while (quiet.some((ph) => (ph.beatAt || 0) < t0) && Date.now() - t0 < PING_WAIT_MS) await new Promise((res) => setTimeout(res, 100));
    let [tabs, settings] = await Promise.all([chrome.tabs.query({}), getSettings()]);
    if (await closeVanished(tabs)) tabs = await chrome.tabs.query({});
    const fix = new Map(); // physical tab -> { tab, state, members: [[sessionId, tabId]] }
    for (const ctl of controls()) {
      const r = await ensureRuntime(ctl.id, ctl.manual);
      const h = healthOf(ctl, r, tabs, settings, Date.now());
      await recordHealth(ctl, r, h);
      out.set(ctl.id, h);
      for (const t of h.tabs) {
        if (t.action !== 'reinject') continue;
        const tab = tabs.find((x) => aliasOf(r, x.id) === t.tabId && covers(ctl, x));
        if (!tab) continue;
        const f = fix.get(tab.id) || { tab, state: t.state, members: [] };
        f.members.push([ctl.id, t.tabId]);
        fix.set(tab.id, f);
      }
    }
    if (repair && fix.size) {
      await Promise.all([...fix.values()].map(async ({ tab, state, members }) => {
        diag('health.repair', { tabId: tab.id, state });
        if (state === 'not_attached') {
          // a failed attach is counted by captureTab itself, for every recording waiting on the tab
          const result = await captureTab(tab).catch(() => 'failed');
          if (result === 'attached' || result === 'active') for (const [sid, id] of members) noteRepair(sid, id, 'ok');
        } else {
          // attached but silent, or showing nothing: ask the page for a fresh full snapshot under a new epoch
          for (const [sid, id] of members) noteRepair(sid, id, 'resnapshot');
          await resnapshot(tab.id, true);
        }
      }));
      const tabsNow = await chrome.tabs.query({});
      for (const ctl of controls()) {
        const r = runtimeOf(ctl.id);
        if (!r || !out.has(ctl.id)) continue;
        const h = healthOf(ctl, r, tabsNow, settings, Date.now());
        await recordHealth(ctl, r, h);
        out.set(ctl.id, h);
      }
    }
    return out;
  });
  healthRun = run.catch(warn);
  return run;
}
// A recorded tab that no longer exists, though no tabs.onRemoved reached this worker (Aside's last window closed while
// its process stayed up, or the event was lost), is closed here as that event would have closed it: the close step,
// the row, the empty-tab clock. Each tab is asked for by id first, so one opened after the list was read is not
// taken for closed. true: something was closed.
async function closeVanished(tabs) {
  const lost = [];
  for (const ctl of controls()) {
    const r = await ensureRuntime(ctl.id, ctl.manual);
    lost.push(...vanishedTabs([...r.tabs.values()], r.aliases, tabs.map((t) => t.id), { keyed: !ctl.manual }));
  }
  let closed = false;
  for (const ids of mergeVanished(lost)) {
    const found = await Promise.all(ids.map((id) => chrome.tabs.get(id).then(() => true, () => false)));
    if (found.some(Boolean)) continue;
    diag('tab.vanished', { tabId: ids.at(-1) });
    for (const id of ids) dropCapture(id);
    await L.removed(ids.at(-1));
    closed = true;
  }
  if (closed) await refreshCaptureHealth().catch(warn);
  return closed;
}
// The health of one recording, for its owner. Unkeyed: the recording the control panel drives (or, from Offview's
// own pages, any live recording by id). A caller key reaches only its own recording.
async function healthNow({ sessionId = null, callerKey = null, internal = false } = {}) {
  await ready;
  const st = stateCache;
  const ctl = callerKey ? ownedControl({ sessionId, callerKey })
    : internal && sessionId ? controlOf(sessionId)
      : st?.recording && !ending.has(st.sessionId) && (!sessionId || sessionId === st.sessionId) ? { id: st.sessionId, manual: true, state: st } : null;
  if (!ctl) {
    const health = sessionHealth({ sessionId: callerKey || internal ? sessionId : null, recording: false }, Date.now());
    // a recording that ended when the browser stopped without warning: when, and up to when it was kept
    const s = sessionId && (callerKey || internal) ? await getSession(sessionId).catch(() => null) : callerKey ? await lastInterrupted(callerKey).catch(() => null) : null;
    // (found for the caller without an id: the answer names it)
    if (s?.interrupted && (internal || s.startedBy?.callerKey === callerKey)) { health.sessionId = s.id; health.interrupted = { at: s.interrupted.at, keptUntil: s.interrupted.keptUntil }; }
    return health;
  }
  const last = healthLast.get(ctl.id);
  // a page that has said it is blank becomes a problem by the clock alone: no remembered answer while that runs
  const settling = last && last.health.tabs.some((t) => t.state !== 'blank' && phys.get(t.tabId)?.blankAt);
  const health = last && !settling && Date.now() - last.at < HEALTH_FRESH_MS ? last.health
    : (await checkHealth()).get(ctl.id) || sessionHealth({ sessionId: ctl.id, recording: false }, Date.now());
  if (!callerKey || !health.tabs.length) return health;
  const r = runtimeOf(ctl.id);
  const views = new Map();
  if (r) for (const [id, view] of r.captures) views.set(aliasOf(r, id), { id, view });
  const tabs = await Promise.all(health.tabs.map(async row => {
    const capture = views.get(row.tabId);
    const pageReady = row.state === 'ok' && !!capture && await savedCurrentPage(ctl.id, r, capture).catch(() => false);
    return { ...row, pageReady };
  }));
  return { ...health, tabs };
}

async function savedCurrentPage(sessionId, runtime, { id, view }) {
  const page = await get(await db(), 'replayPages', [sessionId, view.pageId]);
  if (!Number.isFinite(page?.firstFull) || page.preliminary) return false;
  const [tab, doc] = await Promise.all([chrome.tabs.get(id), currentDocument(id)]);
  const member = openEpoch(captureRecords.get(id), view.pageId)?.members.find(m => m.id === sessionId);
  return !!member && !member.fresh && member.tabId === page.tabId && view.documentId === doc &&
    runtime.captures.get(id) === view && !disconnectedPorts.has(view.port) && !tab.pendingUrl && !tab.frozen &&
    desiredMembers(tab, settingsCache).some(m => m.id === sessionId);
}

// Claims a tab for an agent recording. A tab belongs to one live agent recording: the first claim wins and a later
// one is answered 'owned'. It records the tab too only when it asks (share) and the owner granted its key, or the
// person allowed joint recording of the owner's tabs (both then record it, through the one shared recorder).
// Beside the recording an agent started without a key, share alone is enough, as before (no key to isolate).
// The person's own recording may always overlap. Runs inside the registry's serialized edit.
async function claimTab(sessionId, tab, share = false, delegation = null) {
  let outcome = 'added';
  const state = await registry.edit(sessionId, (s) => {
    const delegations = delegation && joinDelegate(s, delegation.digest, tab.id);
    if (owns(s.scope, tab.id)) { outcome = 'already'; return s; }
    if (openingReserved(tab.id, sessionId)) { outcome = 'owned'; return s; }
    const { owners, ok } = mayJoin(tab.id, handleIn(s), sessionId);
    const unkeyed = heldUnkeyed(tab);
    if ((owners.length && !(share && ok)) || (unkeyed && !share)) { outcome = 'owned'; return s; }
    const from = joinSources(owners.map((o) => o.sessionId), unkeyed);
    return { ...withFirstTab(s, Date.now()), scope: pinMember(s.scope, tab.id, share), hadTab: true, ...(delegations && { delegations }),
      ...(from.length ? { joined: { ...(s.joined || {}), [tab.id]: from } } : {}) };
  });
  if (!state) return 'not_found';
  if (outcome === 'added') await updateSession(sessionId, { scope: state.scope }).catch(warn);
  return outcome;
}
// The same claim for the recording an agent started without a key (it has a scope rule, not a list of owned tabs).
async function claimUnkeyed(tab, share = false) {
  const st = await getState();
  if (!st.recording || !st.startedBy) return 'not_found';
  if (heldUnkeyed(tab)) return 'already';
  if (openingReserved(tab.id, st.sessionId)) return 'owned';
  const owners = primaryOwners(tab.id);
  const pinned = !inScope(scopeOf(st), tabFacts(tab), logical(tab.id));
  if (owners.length) {
    if (!share || !mayJoin(tab.id, null).ok) return 'owned';
    await setState({ ...st, sharedTabs: { ...(st.sharedTabs || {}), [tab.id]: { from: owners.map((o) => o.sessionId), pinned } } });
  }
  if (pinned) await setTabNow(tab.id, true, { via: 'agent' });
  healthLast.delete(st.sessionId);
  await noteHadTab(st.sessionId);
  return 'added';
}
// Adds open tabs to an agent recording by id. Per tab: { tabId, outcome: added | already | owned | not_found |
// preexisting, capturing, preexisting? }. byRule: the ids were found by a rule (a URL pattern), not named by the
// caller. A rule never takes a tab that was open before the recording started: such a tab is answered with the
// outcome 'preexisting' and stays out. Named by the caller it is claimed, and its row says preexisting: true.
async function addTabsNow({ sessionId = null, callerKey = null, tabIds = [], share = false, byRule = false } = {}) {
  const state = callerKey ? ownedState({ sessionId, callerKey }) : null;
  const unkeyed = !callerKey ? await getState() : null;
  if (!state && !(unkeyed?.recording && unkeyed.startedBy && (!sessionId || unkeyed.sessionId === sessionId))) return null;
  const id = state ? state.sessionId : unkeyed.sessionId;
  const out = [];
  for (const raw of Array.isArray(tabIds) ? tabIds : []) {
    const tabId = Number(raw);
    const tab = Number.isSafeInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
    if (!tab) { out.push({ tabId: raw, outcome: 'not_found' }); continue; }
    const ctl = () => controlOf(id);
    if (byRule === true && ctl() && !covers(ctl(), tab) && (state ? inBaseline(ctl().state.scope, tabId) : (scopeOf(ctl().state).baseline || []).includes(logical(tabId)))) {
      out.push({ tabId, outcome: 'preexisting' });
      continue;
    }
    const outcome = state ? await claimTab(id, tab, share === true) : await claimUnkeyed(tab, share === true);
    if (outcome === 'owned' || outcome === 'not_found') { out.push({ tabId, outcome }); continue; }
    if (state) await refreshMembership(tab);
    const result = await captureTab(tab).catch(() => 'failed');
    noteActivity(id, Date.now());
    out.push({ tabId, outcome, capturing: result === 'attached' || result === 'active', ...(isEligibleTab(tab, await getSettings()) ? {} : { reason: 'not_recordable' }),
      ...(ctl() && wasOpenBefore(ctl(), tab) ? { preexisting: true } : {}) });
  }
  return { sessionId: id, tabs: out };
}
// Takes tabs out of an agent recording. What it recorded of them stays; nothing more is added.
async function removeTabsNow({ sessionId = null, callerKey = null, tabIds = [] } = {}) {
  const state = ownedState({ sessionId, callerKey });
  if (!state) return null;
  const out = [];
  for (const raw of Array.isArray(tabIds) ? tabIds : []) {
    const tabId = Number(raw);
    if (!Number.isSafeInteger(tabId) || !owns(ownedState({ sessionId: state.sessionId, callerKey }).scope, tabId)) { out.push({ tabId: raw, outcome: 'not_found' }); continue; }
    const next = await registry.edit(state.sessionId, (s) => ({ ...s, scope: forgetMember(s.scope, tabId) }));
    if (next) await updateSession(state.sessionId, { scope: next.scope }).catch(warn);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) await refreshMembership(tab);
    await syncTab(tabId).catch(warn);
    out.push({ tabId, outcome: 'removed' });
  }
  return { sessionId: state.sessionId, tabs: out };
}
// Claim-and-go: the calling tab becomes the recording's, then goes to the address. The tab id is the browser's
// own record of the caller (sender.tab), never an argument; only http(s) addresses are opened. The caller is the
// page in that very tab, so the answer goes out first and the tab is sent on its way a moment later.
const OPEN_DELAY_MS = 150;
async function openTabNow({ sessionId = null, callerKey = null, callerTab = null, url = '', share = false, delegation = null } = {}) {
  const state = callerKey ? ownedState({ sessionId, callerKey }) : null;
  const unkeyed = !callerKey ? await getState() : null;
  if (!state && !(unkeyed?.recording && unkeyed.startedBy && (!sessionId || unkeyed.sessionId === sessionId))) return { ok: false, code: 'not-recording', error: 'This caller is not recording.' };
  const id = state ? state.sessionId : unkeyed.sessionId;
  let target = null;
  try { target = new URL(String(url)); } catch (e) { target = null; }
  if (!target || !/^https?:$/.test(target.protocol)) return { ok: false, code: 'bad-url', error: 'Only http and https addresses can be opened.' };
  const tabId = Number(callerTab?.id);
  const tab = Number.isSafeInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (!tab) return { ok: false, code: 'no-tab', error: 'The calling tab is not open.' };
  const sameCaller = async () => (await chrome.runtime.getContexts({ contextTypes: ['TAB'], tabIds: [tabId], frameIds: [0],
    documentIds: [delegation.documentId] })).length === 1;
  if (delegation) {
    if (!state || !ownPage(tab) || !await sameCaller()) throw new AgentError('conflict', 'The helper tab changed before it could be claimed.');
    if (tab.active) throw new AgentError('conflict', 'Open the handoff in a new inactive helper tab.');
    if (target.username || target.password || P.excludedBy(target.href, await getSettings())) throw new AgentError('forbidden', 'This helper destination cannot be recorded.');
  }
  const outcome = state ? await claimTab(id, tab, share === true, delegation) : await claimUnkeyed(tab, share === true);
  if (outcome === 'owned') return { ok: false, code: 'owned', sessionId: id, tabId, error: 'Another task\'s recording holds this tab.' };
  if (outcome === 'not_found') return { ok: false, code: 'not-recording', error: 'This caller is not recording.' };
  if (state) await refreshMembership(tab);
  noteActivity(id, Date.now());
  setTimeout(async () => {
    if (delegation && (!await sameCaller().catch(() => false) || !owns(ownedState({ sessionId: id, callerKey })?.scope, tabId))) return;
    await chrome.tabs.update(tabId, { url: target.href }).catch(warn);
  }, OPEN_DELAY_MS);
  const ctl = controlOf(id);
  return { ok: true, sessionId: id, tabId, outcome, ...(ctl && wasOpenBefore(ctl, tab) ? { preexisting: true } : {}) };
}

// Undo for a discarded recording: it comes back as an ordinary recording (only within the undo window).
async function undoDiscard(id) {
  const s = await getSession(id);
  if (!s || !s.discardedAt) throw new Error('That recording is already deleted');
  await updateSession(id, { discardedAt: null });
  const st = await getState();
  if (st.discarded && st.discarded.id === id) { const n = Object.assign({}, st); delete n.discarded; await setState(n); }
  diag('recording.restored', { ms: Date.now() - s.discardedAt });
  runCleanup().catch(warn);
  return { ok: true, id };
}

// Deletes discarded recordings once their undo window is over; deleteSession frees every chunk, blob, tab and step.
function purgeDiscarded() {
  return storageOp(async () => {
    const d = await db();
    let freedBytes = 0;
    const ids = [];
    for (const s of await listSessions(d)) {
      if (!s.discardedAt || Date.now() - s.discardedAt < UNDO_MS) continue;
      const r = await removeSession(s.id);
      freedBytes += r.freedBytes || 0;
      ids.push(s.id);
    }
    if (ids.length) {
      diag('recording.purged', { count: ids.length, freedBytes });
      const st = await getState();
      if (st.discarded && ids.includes(st.discarded.id)) { const n = Object.assign({}, st); delete n.discarded; await setState(n); }
    }
    return { deleted: ids, freedBytes };
  });
}

async function setTabNow(tabId, include, { via = 'page' } = {}) {
  const st = await getState();
  if (!st.recording) throw new Error('Not recording');
  await ensureRuntime(st.sessionId);
  const tab = await chrome.tabs.get(tabId);
  const lid = logical(tabId);
  const scope0 = scopeOf(st);
  const was = inScope(scope0, tab, lid);
  if (was === include) return { tabId, inScope: was, changed: false, scope: scope0 };
  const scope = include ? withTab(scope0, tab, lid) : withoutTab(scope0, tab, lid);
  const next = Object.assign({}, st, { scope });
  await setState(next);
  await updateSession(st.sessionId, { scope });
  const settings = await getSettings();
  const sid = st.sessionId;
  const ts = Date.now();
  if (include) {
    const status = tabStatus(tab, (u) => !!P.excludedBy(u, settings));
    const url = tab.url || tab.pendingUrl || '';
    const hidden = status === 'excluded' || status === 'unsupported';
    await putTab(sid, lid, { windowId: tab.windowId, status, ...fallbackMeta(hidden ? '' : url) });
    if (status === 'excluded') await logExcluded(sid, lid);
    await addStep(sid, { tabId: lid, ts, kind: 'scope', verb: 'Added', target: 'to the recording', context: '', label: 'Added to the recording', url: '', title: '' });
    if (status === 'live' || status === 'frozen' || status === 'discarded') refreshFavicon(sid, lid, url);
  } else {
    await syncTab(tabId).catch(warn);
    await putTab(sid, lid, (rec) => gapChange(rec, false, ts));
    if (rt.tabs.has(lid)) await addStep(sid, { tabId: lid, ts, kind: 'scope', verb: 'Removed', target: 'from the recording', context: '', label: 'Removed from the recording', url: '', title: '' });
  }
  await syncInjection(next, settings).catch(warn);
  if (include) await injectOnNavigation(tabId);
  else await refreshCaptureHealth();
  diag(include ? 'scope.add' : 'scope.remove', { via: viaOf(via), mode: scope.mode, tabId });
  return { tabId, inScope: include, changed: true, scope };
}

function toggle(via) {
  return serial(async () => ((await getState()).recording ? stopRecordingNow({ via }) : startRecordingNow({ via })));
}

async function listRecordings({ limit = 3 } = {}) {
  const state = await getState();
  const activeId = state.recording ? state.sessionId : null;
  const all = await listSessions(await db());
  const live = activeId ? all.find((s) => s.id === activeId) : null;
  return {
    recording: live ? recordingSummary(live, activeId) : null,
    recent: recentRecordings(all, { limit, activeId }).map((s) => recordingSummary(s, activeId)),
    total: all.filter((s) => !s.discardedAt).length,
  };
}

// Agent marker: a 'marker' step on the given tab, else the active recorded tab, else the recording as a whole (tab 0).
// With a caller key the marker goes to that caller's own recording; without one, to the person's recording.
async function addMarker({ label, tabId = null, agent = null, sessionId = null, callerKey = null } = {}) {
  const state = await getState();
  const ctl = callerKey ? ownedControl({ sessionId, callerKey }) : state.recording ? { id: state.sessionId, manual: true, state } : null;
  if (!ctl) return null;
  const r = await ensureRuntime(ctl.id, ctl.manual);
  const scope = ctl.state.scope || {};
  const usable = (id) => { const t = r.tabs.get(id); return !!t && !t.leftAt && t.status !== 'excluded' && t.status !== 'unsupported' && !gone(t); };
  const covered = async (rawId) => { try { return covers(ctl, await chrome.tabs.get(rawId)); } catch (e) { return false; } };
  let id = null;
  if (tabId != null && Number(tabId) === 0) {
    id = 0; // the recording as a whole: Studio and the SOP place it on the tab that was live then
  } else if (tabId != null) {
    id = aliasOf(r, tabId);
    if (!usable(id) || !(await covered(tabId))) return null;
  } else if (!ctl.manual) {
    id = 0; // an agent's marker belongs to its recording unless it names a tab (its own page is not a recorded tab)
  } else {
    try {
      const q = scope.mode === 'window' && scope.windowId != null ? { active: true, windowId: scope.windowId } : { active: true, lastFocusedWindow: true };
      const [active] = await chrome.tabs.query(q);
      if (active && usable(aliasOf(r, active.id)) && covers(ctl, active)) id = aliasOf(r, active.id);
    } catch (e) { /* no focused window */ }
    // not on a recorded tab right now (an agent calling from its own page): the marker belongs to the recording
    // as a whole and is shown on whichever tab was recording then, never filed under an unrelated tab
    if (id == null) id = 0;
  }
  const t = r.tabs.get(id) || {};
  const text = String(label).slice(0, 200);
  const step = { tabId: id, ts: Date.now(), kind: 'marker', verb: 'Marker', target: text, context: '', label: text, url: t.url || '', title: t.title || '', agent: agent ? String(agent).slice(0, 60) : '' };
  await addStep(ctl.id, step);
  noteActivity(ctl.id, step.ts);
  return Object.assign(step, { sessionId: ctl.id });
}

// Agent note: longer narration (what the task is, what was decided, the result) at this moment. The agent's own
// chat is not a web page and cannot be recorded, so the agent says it here. A note belongs to the recording as a
// whole (tab 0, shown on whichever tab was being recorded then: core/screen-model.js) unless a tab is named.
const NOTE_MAX = 4000, NOTE_TITLE_MAX = 120;
async function addNote({ text, title = '', tabId = null, agent = null, sessionId = null, callerKey = null } = {}) {
  const state = await getState();
  const ctl = callerKey ? ownedControl({ sessionId, callerKey }) : state.recording ? { id: state.sessionId, manual: true, state } : null;
  if (!ctl) return null;
  const r = await ensureRuntime(ctl.id, ctl.manual);
  const body = String(text ?? '').trim().slice(0, NOTE_MAX);
  if (!body) return null;
  let id = 0;
  if (tabId != null && Number(tabId) !== 0) {
    id = aliasOf(r, Number(tabId));
    const t = r.tabs.get(id);
    if (!t || t.status === 'excluded' || t.status === 'unsupported') return null;
  }
  const head = String(title || '').trim().slice(0, NOTE_TITLE_MAX) || 'Note';
  // the same typed-value scrub the other step text gets (addStep covers label and target; the body is done here)
  await ensureTyped(ctl.id).catch(() => null);
  const scrubbed = scrubEnc(body, (t) => typedScrub(ctl.id, t));
  const step = { tabId: id, ts: Date.now(), kind: 'note', verb: 'Note', target: head, context: '', label: head, text: scrubbed, url: '', title: '', agent: agent ? String(agent).slice(0, 60) : '' };
  const stored = await addStep(ctl.id, step);
  if (stored) noteActivity(ctl.id, stored.ts);
  return stored ? { ok: true, sessionId: ctl.id, ts: stored.ts, tabId: stored.tabId } : null;
}

// The conversation lane (core/conversation.js): turns the router has placed on the recording's clock. Their text
// gets the typed-value scrub every other step text gets (and Strict privacy's replacement when the recording is
// strict) before it is stored. A live recording takes them like any step (journalled from writtenAt); a stopped one
// in the worker's storage queue, after which its summary is counted again and its sealed file written again.
const automaticChat = src => src === 'aside' || src === 'claude' || src === 'codex';
async function prepareChat(session, rows, src, agent, preview = false) {
  const sessionId = session.id;
  const typed = await ensureTyped(sessionId).catch(() => null);
  if (preview && !typed) throw new Error('Typed-text protection is unavailable.');
  // keyed like the typed-value tags, with the recording's own key (a recording without one gets no mark)
  const mac = src === 'post' && typed?.key && ABX.detect?.hmacFor ? ABX.detect.hmacFor(typed.key) : null;
  // Strict privacy for the whole recording (its own setting at the start, or the live one): a chat has no site
  const settings = session.settings?.strictPrivacy ? session.settings : settingsCache;
  const strict = !!settings?.strictPrivacy;
  const self = preview ? new Set(runtimeOf(sessionId)?.strictSelf) : runtimeOf(sessionId)?.strictSelf;
  const by = agent ? String(agent).slice(0, 60) : '';
  const clean = (value, kind) => {
    value = value.replace(/ovj-[a-f0-9]{32}/gi, '[private handoff]');
    if (kind === 'page') return strictFields({ url: value }, value, settings, sessionId, self).url;
    let text = scrubEnc(value, (t) => typedScrub(sessionId, t, strict));
    if (strict && globalThis.ABX.detect) { const b = (settings && settings.blur) || {}; text = ABX.detect.redactText(String(text), { amounts: true, names: b.names !== false, terms: b.terms || [], self }); }
    return text;
  };
  const occurrences = new Map();
  const automatic = automaticChat(src);
  const readChange = changeReader(clean);
  return rows.map((r) => {
    const text = clean(r.text);
    const trace = automatic && r.task && traceFacts(r.trace, clean);
    const change = r.change && codingRow({ src, task: r.task }) && readChange(r.change);
    const head = r.role === 'person' ? 'Person' : 'Agent';
    const mid = chatMid(r.role, r.ts, r.text);
    const occurrence = occurrences.get(mid) || 0;
    if (r.task) occurrences.set(mid, occurrence + 1);
    return { tabId: 0, ts: r.ts, kind: 'chat', role: r.role, ...(r.intent ? { intent: r.intent } : {}), ...(r.task ? { task: r.task } : {}), ...(automatic && r.opening ? { opening: true } : {}), text, verb: head, target: '', context: '', label: head, url: '', title: '', agent: r.role === 'agent' ? by : '', src, mid: occurrence ? mid + '-' + occurrence : mid,
      // the mark of the words as the agent sent them, before any masking: what "the same plan" is decided on (db.js)
      ...(automatic && r.actor && { actor: r.actor }), ...(trace && { trace }), ...(change && { change }), ...(mac && r.role === 'agent' ? { pw: planMark(r.text, mac) } : {}) };
  });
}

async function addChat({ sessionId, rows, src = 'post', replace = false, live = false, agent = null, sameText = false, guard = null, reconcileAside = false } = {}) {
  const session = await getSession(sessionId);
  if (!session || deleting.has(sessionId)) return { ok: false, code: 'not_found', message: 'No such recording.' };
  if (live && session.endedAt) live = false;
  if (live && replace) return { ok: false, code: 'conflict', message: 'replace works on a stopped recording.', hint: 'Import without replace; messages already there are not added twice.' };
  const automatic = automaticChat(src);
  const prepared = await prepareChat(session, rows, src, agent);
  const write = async () => {
    const res = await writeChatRows(await db(), sessionId, prepared, { replace, live, limit: CHAT_PER_RECORDING, oncePlan: src === 'post', sameText, guard, reconcileAside });
    if (!res) return { ok: false, code: 'not_found', message: 'No such recording.' };
    if (res.changed) return { ok: false, code: 'conflict', changed: true, message: 'The recording changed meanwhile; nothing was added.' };
    if (res.full) return { ok: false, code: 'conflict', message: 'This recording can keep ' + CHAT_PER_RECORDING + ' messages; these would pass that, so none of them was added.', hint: 'Import fewer messages, or use replace to swap earlier imported ones.' };
    return { ok: true, ...res };
  };
  if (live || (automatic && ending.has(sessionId) && !session.sourceRevision)) {
    const res = await write();
    if (res.ok && (res.added || res.removed)) {
      safe.touch(sessionId);
      if (!automatic) noteActivity(sessionId, Date.now());
    }
    return res;
  }
  return storageOp(async () => {
    const res = await write();
    if (res.ok && (res.added || res.removed)) {
      agentVideos.invalidate(sessionId);
      // the rows are stored: the sealed copy is brought up to date even when the summary cannot be counted
      try { await updateSummary(sessionId, { final: true }); } finally { safe.reconcile().catch(warn); }
    }
    return res;
  });
}

let asideQueue = Promise.resolve();
function queueAside(read) {
  const result = asideQueue.then(read);
  asideQueue = result.catch(() => {});
  return result;
}
function saveTask(id, task, checkpoint = null, coding = null) {
  return queueAside(async () => {
    if (checkpoint && !controlOf(id)) return;
    const session = await getSession(id);
    const result = coding ? await recordCoding(session, bridge, addChat, coding) : await recordAside(session, bridge, addChat, task, { checkpoint });
    if (checkpoint || !result) return;
    const { log, helperProof, ...summary } = result;
    diag('chat.record', summary);
    if (result.linked && (session.stopReason === 'agent' || coding && !session.stopReason)) {
      const name = turnPrefix + id;
      await chrome.storage.session.set({ [name]: { task, endedAt: session.endedAt, ...(coding && { coding: { ...coding, log, helperProof } }) } });
      await chrome.alarms.create(name, { periodInMinutes: 0.5 });
      scheduleAsideTurn(name);
    }
  }).catch(() => { if (!checkpoint) diag('chat.record', { code: 'unavailable' }); });
}

let checkingAside = false;
async function checkpointAside() {
  if (checkingAside) return;
  checkingAside = true;
  try {
    if (await asideConsent() !== true) return;
    for (const { id, state } of controls()) {
      const runtime = runtimeOf(id);
      if (runtime && !state.restartedAt && !state.coding) await saveTask(id, state.asideTask, runtime);
    }
  } finally { checkingAside = false; }
}

const turnPrefix = 'abx-aside-turn:';
const readingTurns = new Set();
const turnTimers = new Map();
function scheduleAsideTurn(name) {
  clearTimeout(turnTimers.get(name));
  turnTimers.set(name, setTimeout(() => readAsideTurn(name), 5000));
}
async function readAsideTurn(name) {
  if (readingTurns.has(name)) return;
  clearTimeout(turnTimers.get(name));
  turnTimers.delete(name);
  readingTurns.add(name);
  const id = name.slice(turnPrefix.length);
  let pending;
  try {
    const entry = (await chrome.storage.session.get(name))[name];
    const session = entry && await getSession(id);
    if (!session || session.endedAt !== entry.endedAt) return;
    const rendering = () => agentMedia.media.rendering(id) || agentVideos.rendering(id);
    if (rendering()) { pending = true; return; }
    pending = Date.now() < entry.endedAt + TURN_MS;
    const write = opts => addChat({ ...opts, guard: s => !rendering() && opts.guard(s) });
    const result = await queueAside(() => entry.coding ? recordCoding(session, bridge, write, entry.coding, true) : recordAside(session, bridge, write, entry.task, { tail: true }));
    pending = result?.pending;
    if (result?.added) chrome.runtime.sendMessage({ cmd: 'aside.turn', id }).catch(() => {});
  } catch {
    diag('chat.turn', { code: 'unavailable' });
  } finally {
    readingTurns.delete(name);
    if (pending) scheduleAsideTurn(name);
    else {
      await chrome.alarms.clear(name).catch(warn);
      await chrome.storage.session.remove(name).catch(warn);
    }
  }
}

// The person's import of an Aside task's chat (agent/aside-chat.js, docs/CONVERSATION.md): from Studio's Conversation
// pane or "offview aside-import" at a terminal, never from an agent command. The recording comes from this store; the
// bridge's own window is where the person picks the task and says yes. One at a time; diagnostics get counts only.
let asideRunning = false;
async function asideImport(sessionId, via) {
  if (asideRunning) return { state: 'skipped', code: 'busy', reason: 'An import window is already open. Answer it first.', added: 0, duplicates: 0, found: 0 };
  asideRunning = true;
  const t0 = Date.now();
  try {
    let s = sessionId ? await getSession(sessionId) : null;
    // just stopped: seal it now (as an export does), so the import binds to the stored recording's generation
    if (s && s.endedAt && !s.sourceRevision && !s.discardedAt && !s.pendingScreenTrim) {
      const grace = s.endedAt + GRACE_MS - Date.now();
      if (!s.sealedAt && grace > 0) await new Promise((r) => setTimeout(r, Math.min(grace, GRACE_MS)));
      await finalizeReplaySource(await db(), sessionId).catch(warn);
      s = await getSession(sessionId);
    }
    const r = await importAside(s, { connected: () => bridge.connected(), call: (dest, ms) => bridge.asideImport(dest, ms), getSession: (id) => getSession(id), addChat: (o) => addChat(o) });
    diag('chat.aside', { via, state: r.state, code: r.code || null, found: r.found, added: r.added, duplicates: r.duplicates, ms: Date.now() - t0 });
    return r;
  } finally {
    asideRunning = false;
  }
}
// The CLI's recording: an id, else the latest one (live or not).
async function asideStart(ref) {
  let id = ref && ref !== 'latest' ? ref : null;
  if (!id) id = (await listSessions(await db())).filter((s) => !s.discardedAt).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0]?.id || null;
  if (!id) return { state: 'failed', code: 'not_found', reason: 'No such recording.', added: 0, duplicates: 0, found: 0 };
  return asideImport(id, 'cli');
}
function isQuota(e) {
  return !!e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || ''));
}
const QUOTA_MESSAGE = 'Storage is full. Recording stopped; free space in the library.';
// The disk is full for every recording at once: each live one stops with the same message.
function onQuota() {
  diag('quota.full');
  return serial(async () => {
    const state = await getState();
    if (state.recording) await stopRecordingNow({ error: QUOTA_MESSAGE, openViewer: false });
    for (const a of registry.snapshot()) await stopSessionNow({ sessionId: a.sessionId, error: QUOTA_MESSAGE, reason: 'error' }).catch(warn);
  });
}

// ---------- summary ----------
// While anything records, every recorder is also asked every FLUSH_ASK_MS to hand over what it holds. A page in a
// background tab may run its own timers only once a minute (a port message is not held back), so without this a
// quiet tab's last changes could wait that long in the page and be lost if the browser quit.
const FLUSH_ASK_MS = 8000;
let summaryTimer = null;
let flushAskTimer = null;
function startSummaryTimer() {
  armHealth();
  if (summaryTimer) return;
  summaryTimer = setInterval(() => {
    for (const ctl of controls()) updateSummary(ctl.id).catch(warn);
    checkpointAside().catch(warn);
  }, SUMMARY_MS);
  flushAskTimer = setInterval(() => {
    for (const ph of phys.values()) if (ph.port) safePost(ph.port, { type: 'flush' });
  }, FLUSH_ASK_MS);
}
function stopSummaryTimer() {
  if (controls().length) return;
  if (summaryTimer) clearInterval(summaryTimer);
  if (flushAskTimer) clearInterval(flushAskTimer);
  summaryTimer = flushAskTimer = null;
}

async function updateSummary(id, { final = false, finishRangeTrim = false } = {}) {
  const d = await db();
  const session = await getSession(id);
  if (!session) return null;
  const [tabs, steps] = await Promise.all([getAllBySession(d, 'tabs', id), getAllBySession(d, 'steps', id)]);
  let counts;
  let bytes;
  const r = runtimeOf(id);
  if (final || !r) {
    const c = await recount(d, id);
    counts = c.tabChunks;
    bytes = { bytesRaw: c.bytesRaw, bytesStored: c.bytesStored, chunkCount: c.chunkCount };
    if (r) Object.assign(r, bytes, { tabChunks: new Map(c.tabChunks) });
  } else {
    counts = r.tabChunks;
    bytes = { bytesRaw: r.bytesRaw, bytesStored: r.bytesStored, chunkCount: r.chunkCount };
  }
  const favicons = r ? r.favicons : new Map();
  const fullTabs = final || !r ? await savedTabs(session) : r.fullTabs;
  const sum = summarize({ session, tabs, steps, chunkCounts: counts, fullTabs, favicons, now: Date.now() });
  const patch = Object.assign({}, bytes, {
    stepCount: sum.stepCount, tabCount: sum.tabCount, capturedTabs: sum.capturedTabs, frozenTabs: sum.frozenTabs,
    discardedTabs: sum.discardedTabs, excludedTabs: sum.excludedTabs, unsupportedTabs: sum.unsupportedTabs,
    interactions: sum.interactions, activity: sum.activity,
    codingMessages: steps.filter(s => s.kind === 'chat' && codingRow(s) && !studioOnly(s)).length,
    hosts: sum.hosts.map((h) => ({ host: h.host, name: h.name, favicon: h.favicon, interactions: h.interactions, tabs: h.tabs })),
  });
  Object.assign(patch, await laneSummary(id, finishRangeTrim));
  if (finishRangeTrim) patch.pendingScreenTrim = null;
  if (final) patch.summarizedAt = Date.now();
  return updateSession(id, (cur) => (cur.autoName !== false ? Object.assign(patch, { name: autoName(sum.hosts, cur.startedAt) }) : patch));
}

// ---------- storage management ----------
// Compaction, trim, delete and cleanup rewrite the same records; they run one at a time.
let storageChain = Promise.resolve();
function storageOp(fn) {
  const run = storageChain.then(fn, fn);
  storageChain = run.catch(() => {});
  return run;
}

async function removeSession(id) {
  const st = await getState();
  if ((st.recording && st.sessionId === id) || registry.snapshot().some((a) => a.sessionId === id)) throw new Error('Stop the recording before deleting it');
  agentVideos.invalidate(id);
  deleting.add(id);
  try {
    // the delete is owed from here until every store has said it is done (core/purges.js)
    await purges.begin(id);
    const result = await purgeStores(id);
    ending.delete(id);
    if (rt?.id !== id) runtimes.delete(id);
    await chrome.storage.local.remove(endKey(id)).catch(warn);
    await chrome.alarms.clear(finalizeAlarm(id)).catch(warn);
    return result;
  } finally {
    deleting.delete(id);
  }
}
const PURGE_ALARM = 'abx-purge';
async function purgeStores(id) {
  const result = await runPurge(purges, id, {
    primary: async () => { await safe.removing(id); return deleteSession(await db(), id); },
    safe: () => safe.removed(id),
    media: async () => { await agent.forgetEditJob(id).catch(warn); await agentMedia.forget(id); },
  }, warn);
  if (result.pending) {
    diag('recording.purgePending', { stores: result.pending });
    chrome.alarms.create(PURGE_ALARM, { delayInMinutes: 10 });
  }
  return result;
}
// Deletes a worker did not finish, or a store refused: at every start, with the daily cleanup and 10 minutes
// after a store failed. A recording with an owed delete is never live, so none is skipped.
function retryPurges() {
  return storageOp(async () => {
    const owed = await purges.pending();
    let done = 0;
    for (const { id } of owed) {
      deleting.add(id);
      try { if (!(await purgeStores(id)).pending) done++; } catch (e) { warn(e); } finally { deleting.delete(id); }
    }
    if (owed.length) diag('recording.purgeRetried', { owed: owed.length, done });
    return { owed: owed.length, done };
  });
}
// A trim the lost store had already made, made again on the restored recording (safe/store.js): rows, screen
// video and summary, like session.trim. One left half done is finished from where it stopped.
async function replayTrim(id, { dropIdleTabs = false, range = null } = {}) {
  const d = await db();
  const session = await get(d, 'sessions', id);
  if (!session) return;
  agentVideos.invalidate(id);
  const pending = session.pendingScreenTrim || null;
  if (!pending) await trimSession(d, id, { dropIdleTabs, range });
  const cut = pending || range;
  if (cut) await trimScreens(id, cut);
  await updateSummary(id, { final: true, finishRangeTrim: !!cut });
}
function runCleanup(protectId) { return storageOp(() => runCleanupNow(protectId)); }
async function runCleanupNow(protectId) {
  const settings = await getSettings();
  const state = await getState();
  const d = await db();
  const sessions = await listSessions(d);
  let scale = 1;
  try { const est = await navigator.storage.estimate(); scale = diskScale(est.usage, sessions.reduce((a, x) => a + sessionBytes(x), 0)); } catch (e) { /* model only */ }
  const liveIds = new Set(registry.snapshot().map((a) => a.sessionId));
  const eligible = sessions.map((s) => (s.id === protectId || ending.has(s.id) || liveIds.has(s.id) ? { ...s, keep: true } : s));
  const viewer = chrome.runtime.getURL('viewer.html') + '?';
  const openIds = new Set((await chrome.tabs.query({})).flatMap(({ url, pendingUrl }) => [url, pendingUrl]
    .filter((address) => address?.startsWith(viewer))
    .map((address) => new URL(address).searchParams.get('session'))));
  const plan = planCleanup(eligible, settings.cleanup, { activeId: state.recording ? state.sessionId : null, openIds, scale });
  let freedBytes = 0;
  for (const id of plan.ids) {
    const r = await removeSession(id);
    freedBytes += r.freedBytes;
  }
  diag('cleanup', { deleted: plan.ids.length, freedBytes, sessions: sessions.length });
  return { deleted: plan.ids, freedBytes };
}

async function storageInfo() {
  const est = (navigator.storage && navigator.storage.estimate) ? await navigator.storage.estimate() : {};
  const sessions = await listSessions(await db());
  const owed = await purges.pending().catch(() => []);
  return { usage: est.usage || 0, quota: est.quota || 0, sessionsBytes: sessions.reduce((a, s) => a + sessionBytes(s), 0), count: sessions.length, pendingDeletes: owed.length };
}

// The person's recording by default. With a caller key: that caller's agent recording, live or just stopped.
async function stats({ sessionId = null, callerKey = null } = {}) {
  const state = callerKey ? await keyedState({ sessionId, callerKey }) : await getState();
  const empty = { total: 0, captured: 0, live: 0, frozen: 0, discarded: 0, excluded: 0, unsupported: 0, uncaptured: 0 };
  if (!state.sessionId) return { state, session: null, tabs: empty, steps: 0, bytesRaw: 0, bytesStored: 0, durationMs: 0, eventsPerMin: 0 };
  const d = await db();
  const session = await getSession(state.sessionId);
  if (!session) return { state, session: null, tabs: empty, steps: 0, bytesRaw: 0, bytesStored: 0, durationMs: 0, eventsPerMin: 0 };
  const r = runtimeOf(session.id);
  const active = state.recording && !!r;
  const tabsRecs = await getAllBySession(d, 'tabs', session.id);
  const captured = active ? r.fullTabs || r.tabChunks : await savedTabs(session) ||
    await tabChunkCounts(d, session.id, tabsRecs.map((t) => t.tabId));
  const tabs = Object.assign({}, empty, { total: tabsRecs.length });
  for (const t of tabsRecs) {
    if (tabs[t.status] != null) tabs[t.status]++;
    if (captured instanceof Set ? captured.has(t.tabId) : captured.get(t.tabId) > 0) tabs.captured++;
  }
  let eventsPerMin = 0;
  if (active) {
    const cut = Date.now() - 60000;
    r.evWindow = r.evWindow.filter((e) => e[0] >= cut);
    eventsPerMin = r.evWindow.reduce((a, e) => a + e[1], 0);
  }
  return {
    state, session, tabs,
    health: active ? await healthNow(callerKey ? { sessionId: session.id, callerKey } : { sessionId: session.id, internal: true }).catch(() => null) : null,
    steps: await countBySession(d, 'steps', session.id),
    bytesRaw: active ? r.bytesRaw : session.bytesRaw || 0,
    bytesStored: active ? r.bytesStored : session.bytesStored || 0,
    chunkCount: active ? r.chunkCount : session.chunkCount || 0,
    durationMs: (session.endedAt || Date.now()) - session.startedAt,
    eventsPerMin,
  };
}

// A keyed caller's view of its recording: the live state, or what is left of one that stopped. A session id that
// is not the caller's is "not found", never somebody else's state.
const INTERRUPTED_NEWS_MS = 24 * 60 * 60 * 1000;
async function lastInterrupted(callerKey) {
  const list = (await listSessions(await db())).filter((s) => s.interrupted && !s.discardedAt && s.startedBy?.callerKey === callerKey && Date.now() - s.interrupted.at < INTERRUPTED_NEWS_MS);
  return list[0] || null;
}
async function keyedState({ sessionId = null, callerKey = null } = {}) {
  await initialized;
  const live = ownedState({ sessionId, callerKey });
  if (live) return publicState(live);
  if (!callerKey) return { recording: false };
  // without an id: the caller's recording that the browser cut short, so the agent that comes back learns of it
  const s = sessionId ? await getSession(sessionId) : await lastInterrupted(callerKey);
  if (!sessionId && !s) return { recording: false };
  if (!s || s.discardedAt || s.startedBy?.callerKey !== callerKey) return { recording: false };
  return { recording: false, sessionId: s.id, startedAt: s.startedAt, endedAt: s.endedAt || ending.get(s.id)?.endedAt || null, scope: publicScope(s.scope), startedBy: s.startedBy, autopilot: s.autopilot || null, reason: s.stopReason || null, ...(s.stopNote ? { stopNote: s.stopNote } : {}),
    ...(s.interrupted ? { interrupted: { at: s.interrupted.at, keptUntil: s.interrupted.keptUntil } } : {}), ...(s.error ? { error: s.error } : {}) };
}

function hostPattern(url) {
  try { return P.normalizePattern(new URL(url).hostname); } catch (e) { return P.normalizePattern(url); }
}

async function siteExclude(url) {
  const p = hostPattern(url);
  if (!p) throw new Error('Not a web address');
  const s = await getSettings();
  if (!s.exclusions.includes(p)) s.exclusions.push(p);
  const next = await saveSettings(s);
  const state = await getState();
  if (state.recording) {
    await syncInjection(state, next).catch(warn);
  }
  for (const ctl of controls()) {
    const r = runtimeOf(ctl.id);
    for (const { tabId, physicalId } of r ? [...r.ports.values()] : []) {
      const t = r.tabs.get(tabId);
      if (t && t.url && P.excludedBy(t.url, next)) {
        await syncTab(physicalId).catch(warn);
        await logExcluded(ctl.id, tabId);
      }
    }
  }
  await refreshCaptureHealth();
  return next;
}
async function siteStrict(url, on) {
  const p = hostPattern(url);
  if (!p) throw new Error('Not a web address');
  const s = await getSettings();
  s.strictSites = s.strictSites.filter((x) => P.normalizePattern(x) !== p);
  if (on) s.strictSites.push(p);
  return saveSettings(s);
}

// The live agent recordings, for Offview's own pages: the control panel lists them with their health and the person
// can stop any of them there. The reply names the agent and the recording; no caller key is part of it.
async function agentRecordings() {
  await ready;
  const recordings = [];
  for (const a of registry.snapshot()) {
    if (ending.has(a.sessionId)) continue;
    const health = await healthNow({ sessionId: a.sessionId, internal: true }).catch(() => null);
    const rows = Array.isArray(health?.tabs) ? health.tabs : [];
    recordings.push({
      sessionId: a.sessionId, agent: a.startedBy?.agent || null, via: a.startedBy?.via || null, startedAt: a.startedAt,
      // keyed: other tasks may be let in; shared: the person let every other task record its tabs too
      keyed: !!a.startedBy?.callerKey, shared: a.personGrant === true,
      // open tabs of the recording, and how many of them were open before it started (claimed by id)
      tabs: rows.length, preexisting: rows.filter((t) => t.preexisting === true).length, health,
    });
  }
  return { recordings };
}
async function stopAgentRecording(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return { ok: false };
  const r = await serial(() => stopSessionNow({ sessionId, reason: 'person' }));
  return { ok: !!r, ...(r?.error ? { error: r.error } : {}) };
}

async function watchRecording({ cmd, sessionId: id, stamp }, sender) {
  if (typeof id !== 'string' || !/^s\d+$/.test(id) || sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
      !sender.tab || sender.url !== chrome.runtime.getURL('live.html?session=' + id)) return { status: 'unavailable' };
  if (cmd === 'watch.stop') {
    await serial(async () => {
      const ctl = controlOf(id);
      if (!ctl) return;
      if (ctl.manual) await stopRecordingNow({ openViewer: false, via: 'viewer', reason: 'person' });
      else await stopSessionNow({ sessionId: id, reason: 'person' });
    });
  }
  const ctl = controlOf(id);
  if (!ctl) {
    await lifecycle;
    const saved = await getSession(id);
    if (saved?.discardedAt) return { status: 'discarded' };
    return { status: saved?.endedAt ? 'saved' : 'unavailable' };
  }
  const { coding, restartedAt } = ctl.state;
  if (!coding) return { status: 'live', aside: await asideConsent() === true };
  const session = await getSession(id);
  const view = { status: 'live', kind: coding.kind };
  if (restartedAt || session?.chatHidden) return view;
  const result = await readCodingTask(session, bridge, coding, { preview: true, stamp }).catch(() => ({ code: 'unavailable' }));
  if (!result?.rows) return { ...view, unchanged: result?.unchanged, code: result?.code };
  const rows = await prepareChat(session, result.rows, coding.kind, coding.kind, true);
  if (!controlOf(id)) return { status: 'saving' };
  return { ...view, rows, stamp: result.stamp, truncated: result.truncated };
}

// ---------- messages ----------
async function onCommand(msg, sender) {
  const d = await db();
  switch (msg.cmd) {
    case 'watch.read':
    case 'watch.stop': return watchRecording(msg, sender);
    case 'start': return startRecording(Object.assign({}, msg.opts || {}, msg.scope ? { scope: msg.scope } : {}, { via: msg.via || 'page' }));
    case 'stop': return stopRecording({ via: msg.via || 'page' });
    case 'toggle': return toggle(msg.via || 'page');
    case 'stats': return stats();
    case 'health': return healthNow({ sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : null, internal: true });
    case 'agents.live': return agentRecordings();
    case 'agents.stop': return stopAgentRecording(msg.sessionId);
    // the person's grant comes only from the control panel itself, never from another Offview page (the agent page)
    case 'agents.share':
      if (!fromPanel(sender)) return { ok: false, error: 'forbidden' };
      return typeof msg.sessionId === 'string' ? serial(() => personGrantNow(msg.sessionId, msg.on === true)) : { ok: false };
    case 'capture.retry': return serial(async () => {
      const state = await getState();
      if (!state.recording) return;
      await reconcileOpenTabs(state, await getSettings());
      await refreshCaptureHealth();
      return { ok: true };
    });
    case 'sessions': return (await listSessions(d)).filter((s) => !s.discardedAt);
    case 'recent': return listRecordings({ limit: Math.min(20, Math.max(1, Number(msg.limit) || 3)) });
    case 'scope.add': return setTabInRecording(msg.tabId, true, { via: msg.via || 'page' });
    case 'scope.remove': return setTabInRecording(msg.tabId, false, { via: msg.via || 'page' });
    case 'session.undoDiscard': return undoDiscard(msg.id);
    case 'studio.open': return openStudio({ sessionId: msg.sessionId || null, page: msg.page });
    case 'session.opened': return storageOp(() => updateSession(msg.id, { openedAt: Date.now() })).then(() => ({ ok: true }));
    case 'session.rename': {
      const name = String(msg.name || '').trim().slice(0, 200);
      if (!name) throw new Error('Name is empty');
      agentVideos.invalidate(msg.id);
      return editReplaySource(d, msg.id, { name, autoName: false });
    }
    // "Hide the conversation's words" for one recording (core/conversation.js maskChat); undone the same way
    case 'session.codeHidden':
    case 'session.chatHidden': {
      agentVideos.invalidate(msg.id);
      return editReplaySource(d, msg.id, { [msg.cmd === 'session.codeHidden' ? 'codeHidden' : 'chatHidden']: msg.hidden === true });
    }
    case 'session.delete': {
      return storageOp(() => removeSession(msg.id));
    }
    case 'session.keep': return updateSession(msg.id, { keep: !!msg.keep });
    case 'session.trim': {
      const st = await getState();
      if (st.recording && st.sessionId === msg.id) throw new Error('Stop the recording before trimming it');
      const requested = msg.range;
      if (requested != null && (!Number.isFinite(requested.from) || !Number.isFinite(requested.to) || requested.to <= requested.from)) {
        throw new Error('Choose a valid range before trimming.');
      }
      return storageOp(async () => {
        const session = await get(d, 'sessions', msg.id);
        if (!session) throw new Error('Recording not found.');
        agentVideos.invalidate(msg.id);
        const pending = session.pendingScreenTrim;
        const range = requested && { from: Math.max(requested.from, session.trim?.from ?? -Infinity),
          to: Math.min(requested.to, session.trim?.to ?? Infinity) };
        const incomplete = (error, retryRange) => ({ error, partial: true, ...(retryRange && { retryRange }) });
        if (pending && (range?.from !== pending.from || range?.to !== pending.to)) {
          return incomplete('A range trim is incomplete. Retry the original range in Studio first.', pending);
        }
        if (range && range.to <= range.from) throw new Error('The selected range is outside the retained recording.');
        let result = { freedBytes: 0, droppedTabs: [], droppedChunks: 0 };
        if (!pending) {
          if (range && !session.sourceRevision && !session.sealedAt && (!session.endedAt || Date.now() - session.endedAt < GRACE_MS)) {
            return { error: 'The recording is still saving. Wait a moment, then retry the trim.' };
          }
          try {
            await safe.intend(msg.id, { dropIdleTabs: !!msg.dropIdleTabs, range });
            result = await trimSession(d, msg.id, { dropIdleTabs: !!msg.dropIdleTabs, range });
          } catch (e) {
            return { error: 'Browser data could not be trimmed. No screen video was trimmed. Try again.' };
          }
        }
        if (range) {
          try { result.freedBytes += (await trimScreens(msg.id, range)).freedBytes; }
          catch (e) {
            diag('screen.trim_failed', { error: e?.name || 'Error' });
            return incomplete('Browser data was trimmed, but screen video was not. Wait for any screen capture to finish saving, then retry the same range.', range);
          }
        }
        try {
          await updateSummary(msg.id, { final: true, finishRangeTrim: !!range });
        } catch (e) {
          return incomplete('The data was trimmed, but the recording summary could not be saved. Retry to finish.', range);
        }
        safe.reconcile().catch(warn);
        return result;
      });
    }
    case 'session.blurNodes': {
      const list = (Array.isArray(msg.blurNodes) ? msg.blurNodes : [])
        .filter((b) => b && b.nodeId != null && b.tabId != null)
        .map((b) => ({ tabId: Number(b.tabId), ...(b.pageId != null ? { pageId: String(b.pageId) } : {}), nodeId: Number(b.nodeId), text: String(b.text || '').slice(0, 200) }));
      agentVideos.invalidate(msg.id);
      return editReplaySource(d, msg.id, { blurNodes: list });
    }
    case 'storage': return storageInfo();
    case 'safe.report': return { report: await safe.report() };
    case 'safe.dismiss': await safe.dismiss(); return { ok: true };
    case 'safe.stats': return { ...safe.stats, usage: await safe.usage().then((u) => ({ bytes: u.bytes, recordings: u.recordings.size })) };
    case 'safe.touch': touchScreen(String(msg.id || '')); return { ok: true };
    case 'safe.check': { const r = await safe.check(String(msg.id || '')); if (r?.damaged) await safe.reconcile(); return r || { damaged: false, lost: 0 }; }
    case 'backup.status': return backup.status();
    case 'backup.set': return backup.set(msg, sender);
    case 'diag.log': {
      const src = ['viewer', 'library', 'settings', 'popup', 'capture'].includes(msg.src) ? msg.src : 'page';
      let flush = false;
      for (const e of (Array.isArray(msg.entries) ? msg.entries : []).slice(0, 200)) {
        diag(String(e?.type), e, src);
        if (src === 'viewer' && DG.isAgentVideoResult(e?.type, e?.via)) flush = true;
      }
      if (flush) await flushDiag();
      return { ok: true };
    }
    case 'diag.export': return diagExport();
    case 'compact': await compactPending(!!msg.force); return { ok: true };
    case 'diag.clear': return diagClear();
    case 'cleanup.run': return runCleanup();
    case 'site.exclude': return siteExclude(msg.url);
    case 'site.strict': return siteStrict(msg.url, !!msg.on);
    case 'aside.answer': return answerAside(msg, sender);
    case 'coding.answer': return answerCoding(msg, sender);
    case 'agent': return agent.onMessage(msg, sender);
    case 'agent.editJob': return agent.onEditJob(msg, sender);
    // v0.1 names, kept for older pages
    case 'dump': return dumpSession(d, msg.sessionId);
    case 'delete': return storageOp(() => removeSession(msg.sessionId));
    default: throw new Error('Unknown command: ' + msg.cmd);
  }
}

// Settings > Usage data: any Offview page may read the state and the sent log; only Settings may change the switch
// (sender.url is set by the browser).
async function telemetryMessage(msg, sender) {
  if (msg.set === undefined) return telemetry.status();
  const page = chrome.runtime.getURL('settings.html');
  const from = String((sender && sender.url) || '');
  if (!sender || sender.id !== chrome.runtime.id || !(from === page || from.startsWith(page + '#') || from.startsWith(page + '?'))) return { error: 'Only Offview Settings can change usage data sharing' };
  return telemetry.set(msg.set === true, 'panel');
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || typeof msg.cmd !== 'string') return false;
  if (sender.tab && !String(sender.url || '').startsWith(chrome.runtime.getURL(''))) return false; // pages only
  if (msg.cmd === 'aside.import') {
    if (!fromStudio(sender, chrome.runtime)) { reply({ state: 'failed', code: 'forbidden', reason: 'Only Studio can ask for this.', added: 0, duplicates: 0, found: 0 }); return false; }
    ready.then(() => asideImport(typeof msg.id === 'string' ? msg.id : null, 'studio')).then(reply, () => reply({ state: 'failed', code: 'error', reason: 'Offview could not run the import.', added: 0, duplicates: 0, found: 0 }));
    return true;
  }
  ready.then(() => (msg.cmd === 'agent.consent' ? agent.onConsent(msg, sender) : msg.cmd === 'telemetry' ? telemetryMessage(msg, sender) : msg.cmd === 'agent.media' ? agentMedia.onPerson(msg, sender) : SCREEN_CMDS.has(msg.cmd) ? screenCommand(msg, sender) : onCommand(msg, sender)))
    .finally(() => {
      if (typeof msg.id === 'string' && msg.cmd.startsWith('session.')) safe.touch(msg.id);
      if (['session.chatHidden', 'session.codeHidden', 'session.blurNodes', 'session.rename', 'session.trim', 'session.delete'].includes(msg.cmd)) {
        libraryChanged(msg.id);
      }
    }).then(reply, (e) => reply({ error: String((e && e.message) || e) }));
  return true;
});

// A click can reach the worker only if Chrome still has an empty popup override.
chrome.action.onClicked.addListener(openControlPanel);
chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-recording') ready.then(() => toggle('shortcut')).catch(warn);
  else if (command === 'add-marker') ready.then(() => addScreenMarker({ via: 'shortcut' })).catch(warn);
});
installScreen({ getState, getSession, getSteps: async (id) => getAllBySession(await db(), 'steps', id), active: () => controls().map(c => c.state), touch: touchScreen, addStep, diag, summarize: (id) => updateSummary(id, { final: true }), updateSession });

chrome.contextMenus.onClicked.addListener(async (info) => {
  try {
    if (info.menuItemId === 'abx-studio' || info.menuItemId === 'abx-library') await openStudio();
    else if (info.menuItemId === 'abx-settings') await chrome.runtime.openOptionsPage();
    else if (info.menuItemId === 'abx-strict') {
      const s = await getSettings();
      s.strictPrivacy = !!info.checked;
      await saveSettings(s);
    }
  } catch (e) { warn(e); }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.afrState) stateCache = changes.afrState.newValue || { recording: false };
  if (changes[P.SETTINGS_KEY]) {
    agentVideos.invalidate();
    const prev = settingsCache;
    settingsCache = P.withDefaults(changes[P.SETTINGS_KEY].newValue);
    chrome.contextMenus.update('abx-strict', { checked: !!settingsCache.strictPrivacy }, () => void chrome.runtime.lastError);
    const before = prev ? JSON.stringify(P.effectivePatterns(prev)) : '';
    if (before !== JSON.stringify(P.effectivePatterns(settingsCache))) {
      getState().then((s) => (s.recording ? syncInjection(s, settingsCache) : null)).catch(warn);
    }
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    await ready;
    if (alarm.name.startsWith(turnPrefix)) return await readAsideTurn(alarm.name);
    if (autoExportAlarm(alarm.name)) return;
    if (alarm.name === PURGE_ALARM) await retryPurges();
    else if (alarm.name === 'abx-cleanup') { await retryPurges(); await purgeDiscarded(); await runCleanup(); await compactPending(); await sweepVideoSpools(); await safe.reconcile(); }
    else if (alarm.name === IDLE_ALARM) await checkIdle();
    else if (alarm.name === HEALTH_ALARM) await checkHealth();
    else if (alarm.name.startsWith(finalizeAlarm(''))) {
      const id = alarm.name.slice(finalizeAlarm('').length);
      const pending = ending.get(id);
      if (pending) await finishFinalization(id, pending);
      await purgeDiscarded();
      await compactPending();
      await safe.reconcile();
    }
  } catch (e) { warn(e); }
});

// Packs every stopped, not yet compacted v2 session (see compactSession in db.js). Runs from the
// finalize alarm 30 s after Stop (after the content scripts' resend window) and from daily cleanup.
let compacting = null;
function compactPending(force = false) {
  if (compacting) return compacting;
  compacting = storageOp(async () => {
    const state = await getState();
    const d = await db();
    for (const s of await listSessions(d)) {
      if (s.compactedAt || s.version !== 2 || !s.endedAt || controlOf(s.id) || (state.recording && state.sessionId === s.id) || Date.now() - s.endedAt < (force ? GRACE_MS : 25000)) continue;
      const t0 = Date.now();
      try {
        const r = await compactSession(d, s.id, safe.on ? { place: safe.pack } : {});
        if (!r) continue;
        await updateSession(s.id, { compactedAt: Date.now() });
        // stored totals include the deduped blobs (large shared strings), which compaction leaves alone
        let blobBytes = 0;
        try { const c = await recount(d, s.id); blobBytes = Math.max(0, c.bytesStored - r.storedAfter); } catch (e) { /* chunks only */ }
        diag('compact', { recordsBefore: r.recordsBefore, recordsAfter: r.recordsAfter, storedBefore: r.storedBefore, storedAfter: r.storedAfter, blobBytes, totalBefore: r.storedBefore + blobBytes, totalAfter: r.storedAfter + blobBytes, ms: Date.now() - t0 });
        if (r.recordsAfter !== r.recordsBefore) await updateSummary(s.id, { final: true });
      } catch (e) { diag('compact.failed', { error: (e && e.name) || 'Error', message: e && e.message }); }
    }
  }).finally(() => { compacting = null; });
  return compacting;
}

async function ensureAlarms() {
  const a = await chrome.alarms.get('abx-cleanup');
  if (!a) chrome.alarms.create('abx-cleanup', { periodInMinutes: 24 * 60, delayInMinutes: 5 });
}

chrome.runtime.onInstalled.addListener(async (details) => {
  diag('ext.installed', { reason: details.reason, version: chrome.runtime.getManifest().version });
  const settings = await getSettings();
  createMenus(settings);
  await ensureAlarms();
  if (details.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('library.html?welcome=1') });
});
chrome.runtime.onStartup.addListener(async () => {
  diag('browser.startup');
  createMenus(await getSettings());
  await ensureAlarms();
});

// SW (re)start: restore the runtime and the injection while a recording is active.
const initialized = (async () => {
  await chrome.action.setPopup({ popup: ACTION_POPUP }).catch(warn);
  let state = await getState();
  let agents = await registry.list().catch((e) => { warn(e); return []; });
  // The recordings' store was lost and restored from the copies outside it: what was live then is finished now,
  // ending at its last saved moment. Nothing is live under those ids, and no recorder is attached again.
  if (await safe.start().catch((e) => { warn(e); return null; })) {
    const row = async (id) => getSession(id).catch(() => null);
    const mine = state.recording ? await row(state.sessionId) : null;
    if (state.recording && (!mine || mine.endedAt)) {
      state = { ...state, recording: false };
      await setState(state).catch(warn);
    }
    for (const a of agents) {
      const s = await row(a.sessionId);
      if (s && !s.endedAt) continue;
      if (s) await updateSession(a.sessionId, { startedBy: a.startedBy, scope: a.scope, autopilot: a.autopilot || null }).catch(warn);
      await registry.remove(a.sessionId).catch(warn);
    }
    agents = await registry.list().catch(() => []);
  }
  const kept = (await chrome.storage.local.get(UNKEYED_IDLE_KEY).catch(() => ({})))[UNKEYED_IDLE_KEY];
  unkeyedIdle = state.recording && kept?.sessionId === state.sessionId ? kept : null;
  // Tab, group and window ids die with the browser session. A recording that outlived a browser restart keeps
  // running but owns nothing until its tabs are claimed again (a stale id could name somebody else's tab).
  const { abxBoot } = await chrome.storage.session.get('abxBoot').catch(() => ({}));
  if (!abxBoot) {
    await chrome.storage.session.set({ abxBoot: crypto.randomUUID() }).catch(warn);
    const restartedAt = Date.now();
    for (const a of agents) {
      await registry.edit(a.sessionId, (s) => afterRestart({ ...s, scope: orphaned(s.scope), joined: {}, delegations: [], grants: (s.grants || []).filter((g) => !g.tabIds).map(({ except, ...g }) => g) }, restartedAt)).catch(warn);
    }
    agents = registry.snapshot();
    if (agents.length) diag('sessions.orphaned', { count: agents.length });
    // the same for the recording an agent started without a key: its baseline names tabs that no longer exist, so
    // its rule (a window, a group, every tab) would take the old tabs the browser brings back. It keeps no rule.
    if (state.recording && Array.isArray(state.scope?.baseline)) {
      state = { ...state, windowId: null, scope: { mode: 'tabs', tabIds: [], removed: [], baseline: [] }, sharedTabs: {} };
      await setState(state).catch(warn);
      await updateSession(state.sessionId, { scope: state.scope }).catch(warn);
      if (unkeyedIdle) await idleEdit(state.sessionId, (s) => afterRestart(s, restartedAt));
      diag('sessions.orphaned', { count: 1, keyed: false });
    }
  }
  await backfillKeyProof(agents).catch(warn);
  diag('sw.start', { recording: !!state.recording, restartedDuringRecording: !!state.recording || agents.length > 0, agentRecordings: agents.length });
  for (const [key, pending] of Object.entries(await chrome.storage.local.get(null))) {
    if (!key.startsWith(endKey(''))) continue;
    const id = key.slice(endKey('').length);
    ending.set(id, pending);
    await registry.remove(id).catch(warn); // a stop that this worker did not live to finish
    if (state.recording && state.sessionId === id) {
      state = { ...state, recording: false, ...(pending.error ? { error: pending.error } : {}) };
      await setState(state).catch(warn);
    }
    if (pending.error || Date.now() - pending.endedAt >= GRACE_MS) {
      await finishFinalization(id, pending).catch(warn);
    } else {
      await persistEnd(id, pending).catch(warn);
      await scheduleFinalization(id).catch(warn);
    }
  }
  return state;
})();
const ready = initialized.then(async (state) => {
  // agent recordings go on after a worker restart: their runtimes first, so every recorder finds its members
  const agents = registry.snapshot();
  for (const a of agents) await ensureRuntime(a.sessionId, false);
  if (state.recording) {
    await ensureRuntime(state.sessionId);
    startSummaryTimer();
    const settings = await getSettings();
    try {
      await syncInjection(state, settings).catch(warn);
      await reconcileOpenTabs(state, settings);
      await refreshCaptureHealth(rt);
    } catch (e) {
      warn(e);
      await stopRecordingNow({ error: 'Could not restore recording.', openViewer: false });
    }
  } else {
    await unregisterScripts();
  }
  if (agents.length) {
    startSummaryTimer();
    await captureCovered().catch(warn);
  }
  for (const a of idleStates()) await refreshOccupancy(a.sessionId).catch(warn);
  await armIdle().catch(warn);
  syncAwake();
  await updateActionUi().catch(() => {});
  safe.reconcile().catch(warn);
  retryPurges().catch(warn);
}).catch((e) => { diag('sw.init_failed', { message: e && e.message }); console.warn('Offview: init', e); });

// ---------- recorder API (agent seam) ----------
// The same functions the popup's messages call, for a command router (CLI / MCP / native messaging) to import
// or reach through globalThis.ABX.recorder. Signatures: docs/ARCHITECTURE.md, "Recorder API".
export const recorder = Object.freeze({
  start: (opts = {}) => startRecording(Object.assign({ via: 'agent' }, opts)),
  stop: (opts = {}) => stopRecording(Object.assign({ via: 'agent' }, opts)),
  addTab: (tabId, opts = {}) => setTabInRecording(tabId, true, Object.assign({ via: 'agent' }, opts)),
  removeTab: (tabId, opts = {}) => setTabInRecording(tabId, false, Object.assign({ via: 'agent' }, opts)),
  resolveScope: (req) => resolveScope(req),
  listRecordings: (opts) => listRecordings(opts),
  status: (opts) => stats(opts),
  openStudio: (opts) => openStudio(opts),
  undoDiscard: (id) => undoDiscard(id),
});
// Agent recordings (docs/ARCHITECTURE.md, "Parallel recordings"): keyed logical sessions beside the person's own.
// Every call names its caller key; start is idempotent per key and all of them run in the lifecycle chain.
export const sessions = Object.freeze({
  start: (opts = {}) => serial(() => startSessionNow(opts)),
  stop: (opts = {}) => serial(() => stopSessionNow({ sessionId: opts.sessionId, callerKey: opts.callerKey || '\u0000', export: opts.export })),
  status: (opts = {}) => keyedState(opts),
  stats: (opts = {}) => stats(opts),
  mark: (opts = {}) => addMarker(opts),
  addTabs: (opts = {}) => serial(() => addTabsNow(opts)),
  removeTabs: (opts = {}) => serial(() => removeTabsNow(opts)),
  grantTabs: (opts = {}) => serial(() => grantTabsNow(opts)),
  openTab: (opts = {}) => serial(() => openTabNow(opts)),
  health: (opts = {}) => healthNow(opts),
  checkHealth: (opts) => checkHealth(opts),
  active: () => registry.snapshot().map(publicState),
  checkIdle: () => checkIdle(),
});
globalThis.ABX.sessions = sessions;
globalThis.ABX.recorder = recorder;

// ---------- agent control (agent/, docs/AGENT-CONTROL.md): the command router over the recorder API ----------
// Names the recorded pages mark as people (core/names.js, the rules Studio's Blur uses), for the agent step log.
// Learning needs the recorded DOM, so the result is kept for the last few stopped recordings.
const agentNameCache = new Map();
async function agentNames(id) {
  const s = await get(await db(), 'sessions', id);
  const key = id + ':' + (s?.sourceRevision || s?.endedAt || 'live') + ':' + (s?.blurNodes?.length || 0);
  if (s && s.endedAt && agentNameCache.has(key)) return agentNameCache.get(key);
  const m = buildSession(await loadSession(await db(), id));
  const urls = m.tabs.flatMap((t) => [t.url, t.firstUrl, ...t.navs.map((n) => n.url)]).filter(Boolean);
  const L = learnedNames(m, globalThis.ABX.detect, { site: globalThis.ABX.detect.siteWords(urls) });
  const out = { knownNames: [...L.knownNames], self: [...L.self] };
  if (s && s.endedAt) agentNameCache.set(key, out);
  while (agentNameCache.size > 4) agentNameCache.delete(agentNameCache.keys().next().value);
  return out;
}
const agentVideos = agentVideoRunner({
  getConsent,
  openedTabs: exportTabs(),
  offline: async () => P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]).replayOffline,
  validateRevision: async (id, revision) => {
    const s = await get(await db(), 'sessions', id);
    return !!s?.endedAt && !s.discardedAt && !s.pendingScreenTrim && s.sourceRevision === revision;
  },
  prepare: async (id, wait) => {
    const d = await db();
    const row = async () => {
      const s = await get(d, 'sessions', id);
      if (!s || s.discardedAt) throw new AgentError('not_found', 'The recording is no longer available.');
      if (!s.endedAt || s.pendingScreenTrim) throw new AgentError('conflict', 'The recording has not finished saving or trimming.');
      return s;
    };
    let s = await row();
    if (!s.sourceRevision) {
      const grace = s.endedAt + GRACE_MS - Date.now();
      if (!s.sealedAt && grace > 0) await wait(grace);
      await finalizeReplaySource(d, id);
      s = await row();
    }
    if (!s.sourceRevision) throw new AgentError('conflict', 'The recording is still saving. Retry shortly.');
    return s.sourceRevision;
  },
});
const agentMedia = installAgentMedia({ db, getSettings: () => getSettings(), learnedNames: (id) => agentNames(id), files: () => agent.files, person: () => agent.router.person, log: (type, fields) => diag(type, fields) });
const agent = installAgent({
  screenPort, stopWindows,
  ...agentMedia.deps,
  telemetry,
  get version() { return chrome.runtime.getManifest().version; },
  detect: globalThis.ABX.detect,
  privacy: P,
  log: (type, fields) => diag(type, fields),
  now: () => Date.now(),
  agentSettings: () => getConsent(),
  // A caller key routes a command to that caller's own agent recording; without one the commands drive the one
  // recording the control panel also drives, as they always have.
  status: (o = {}) => (o.callerKey ? keyedState(o) : getState().then(agentView)),
  start: (o) => (o.startedBy?.callerKey ? sessions.start(o) : recorder.start({
    scope: { mode: o.scope, ...(o.windowId != null ? { windowId: o.windowId } : {}), ...(o.tabIds ? { tabIds: o.tabIds } : {}), ...(validGroupId(o.groupId) ? { groupId: Number(o.groupId) } : {}) }, quality: o.quality, strict: o.strict, startedBy: o.startedBy,
    ...(o.opening ? { opening: true } : {}), ...(o.claimOnly ? { claimOnly: true } : {}), ...(o.byRule ? { byRule: true } : {}), ...(o.autopilot ? { autopilot: o.autopilot } : {}),
    ...(o.callerTab ? { callerTab: o.callerTab } : {}),
  }).then(agentView)),
  stop: (o = {}) => (o.callerKey ? sessions.stop(o) : recorder.stop({ openViewer: false, reason: 'agent', ...(o.export ? { export: o.export } : {}) })),
  mark: (o) => addMarker(o),
  windowCapture,
  takeover: o => serial(async () => {
    const ctl = controlOf(o.sessionId);
    if (!ctl) return null;
    if (!o.release && !['window', 'app'].includes(ctl.state.startedBy?.screen)) return 'off';
    const result = await takeApp(o.sessionId, o.name, o.release, o.share);
    if (!o.release && result !== 'already-requested') await updateSession(o.sessionId, s => ({ appWindowRequests: (s.appWindowRequests || 0) + 1 }));
    if (result === 'native' || result === 'requested') await addMarker({ ...o, tabId: 0, label: 'Requested window recording: ' + o.name });
    return result;
  }),
  note: (o) => addNote(o),
  chat: (o) => addChat(o),
  asideStart: (ref) => asideStart(ref),
  addTabs: (o) => sessions.addTabs(o),
  removeTabs: (o) => sessions.removeTabs(o),
  grantTabs: (o) => sessions.grantTabs(o),
  keyTag: (key) => keyTagOf(key),
  delegatePage: (req, sender) => {
    const run = () => delegatePage(req, sender, {
      live: () => registry.snapshot().filter(s => !ending.has(s.sessionId)), edit: registry.edit,
      pages: getReplayPages, sign: keyTagOf, open: openTabNow,
    });
    return req.cmd === 'helper-status' ? run() : serial(run);
  },
  openTab: (o) => sessions.openTab(o),
  health: (o = {}) => healthNow({ sessionId: o.sessionId, callerKey: o.callerKey }),
  activeSessions: () => sessions.active(),
  queryTabs: () => chrome.tabs.query({}),
  matchUrl: (url, pattern) => { const n = P.normalizePattern(pattern); return !!n && P.patternMatches(n, url); },
  listSessions: async () => (await listSessions(await db())).filter((s) => !s.discardedAt),
  getSession: async (id) => { const s = await get(await db(), 'sessions', id); return s && !s.discardedAt ? s : null; },
  getTabs: async (id) => getAllBySession(await db(), 'tabs', id),
  getReplayPages,
  getSteps: async (id) => getAllBySession(await db(), 'steps', id),
  loadSession: async (id) => loadSession(await db(), id),
  exportDump: async (id) => dumpSession(await db(), id),
  buildHandoff: async id => buildHandoff({ db: await db(), id, omittedScreens: !!(await laneSummary(id)).screenLanes?.length }),
  echoKey: async (id) => (await get(await db(), 'abxEchoKeys', id)) || null,
  buildSkill: async id => {
    await agentMedia.prepare(id);
    return recordingSkill(id, { dbm, settings: await getSettings(), P, D: globalThis.ABX.detect, relabel: navLabel });
  },
  buildSop: async (dump, { blur, opts, isPrivate, walkthrough }) => {
    // agents get the SOP Studio exports by default: lanes and steps of pages that failed to load are left out
    const m = withoutFailedPages(buildSession(dump, { relabel: (s) => navLabel(s.url, s.kind) }));
    const screen = m.session.startedBy?.screen;
    const capture = ['window', 'app'].includes(screen) ? await windowCapture(m.session.id, screen) : windowReceipt(m.session);
    return buildSopMarkdown(blur && isPrivate ? privateModel(m, isPrivate) : m, { blur, detect: globalThis.ABX.detect, opts: blur ? sopOptions(opts, m, globalThis.ABX.detect) : opts, walkthrough, capture });
  },
  textOf: (s) => stepText(s),
  learnedNames: (id) => agentNames(id),
  deleteSession: (id) => storageOp(() => removeSession(id)),
  keepSession: (id, keep) => updateSession(id, { keep: !!keep }),
  exportVideo: agentVideos.start,
  videoStatus: agentVideos.poll,
  cancelVideoJob: agentVideos.cancel,
  cancelDeferredVideo: () => agentVideos.invalidate(),
  revokeDeferredVideo: agentVideos.revoke,
  openStudio: async ({ id = null, t = null } = {}) => {
    if (id && Number.isFinite(t)) { const path = 'viewer.html?session=' + encodeURIComponent(id) + '&t=' + Math.round(t); await openPage(path); return { url: chrome.runtime.getURL(path) }; }
    return recorder.openStudio({ sessionId: id });
  },
  getSettings: () => getSettings(),
  saveSettings: (next) => saveSettings(next),
  diagExport: () => diagExport(),
});
ready.then(() => agent.init()).catch(warn);
configureAutoExport({
  getSession, editSession: async (id, edit) => editSessionRecord(await db(), id, 'sessions', id, edit),
  listSessions: async () => listSessions(await db()), getConsent, status: () => getState(),
  exportVideo: agentVideos.start, videoStatus: agentVideos.poll, cancelVideoJob: agentVideos.cancel,
  // asked as the recording's own caller (its agent name and, for a keyed recording, its key): the router answers
  // for a recording only to the caller that started it
  sop: async (id) => {
    const by = (await getSession(id))?.startedBy || {};
    return agent.router.handle({ v: 1, id: 'autopilot', cmd: 'recording.sop', args: { id, ...(by.callerKey ? { sessionKey: by.callerKey } : {}) }, agent: by.agent || AUTO_EXPORT_AGENT }, { via: 'message' });
  },
  alarms: { create: (name, info) => chrome.alarms.create(name, info), clear: (name) => chrome.alarms.clear(name) },
  keepAlive: () => chrome.runtime.getPlatformInfo(), log: (type, fields) => diag(type, fields),
});
ready.then(() => resumeAutoExports()).catch(warn);
