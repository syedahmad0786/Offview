// The person's agent-control consent: { enabled, allowRaw, allowLoosen, allowExport }. Everything is off while Agent
// control is off; once it is on, "Agents can export" (allowExport) defaults to on and the other two to off.
// Kept in a file in the extension's Origin Private File System (settings-v1/consent.abx), not chrome.storage.local:
// content scripts run in the web page's origin and can reach neither the extension's files nor its IndexedDB.
// The file, unlike IndexedDB, is not deleted when Chromium
// throws away a damaged IndexedDB store after an unclean shutdown (safe/store.js), so the person's switches are not
// lost with it. It is one checksummed record: a file that is missing or does not read back whole means everything
// off. An earlier build kept the record in IndexedDB (database abxAgent); it is moved here once and removed there.
// Only the service worker reads and writes it; Settings changes it through the 'agent.consent.set' message, which
// the worker accepts only from the Settings page. Where there is no such file system (tests), IndexedDB is used.
import { encodeRecord, scan } from '../core/safe-format.js';
import { available, writeRecords, openFile } from '../safe/files.js';

const DIRECTORY = 'settings-v1';
const FILE = 'consent.abx';
async function directory(create) {
  const root = await navigator.storage.getDirectory();
  try { return await root.getDirectoryHandle(DIRECTORY, create ? { create: true } : undefined); } catch (e) { if (e && e.name === 'NotFoundError') return null; throw e; }
}
// 'none': no file; 'bad': a file that does not read back whole; otherwise the record
async function readFile() {
  const dir = await directory(false);
  const file = dir && await openFile(dir, FILE);
  if (!file) return 'none';
  let value = null;
  const summary = await scan(file.read, file.size, ({ header: { t, v } }) => { if (t === 'consent') value = v; });
  return summary.ended && !summary.damaged && value && typeof value === 'object' ? value : 'bad';
}
async function writeFile(value) {
  await writeRecords(await directory(true), FILE, [encodeRecord({ t: 'consent', v: value, w: Date.now() }), encodeRecord({ t: 'end', n: 1 })]);
}

const DB = 'abxAgent';
let dbp = null;
function open() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => { r.result.onclose = () => { dbp = null; }; res(r.result); };
    r.onerror = () => { dbp = null; rej(r.error); };
  });
  return dbp;
}
// Stored record: { enabled, allowRaw, allowLoosen, exportChoice? }. exportChoice is written only when the person sets
// "Agents can export" in Settings, so turning Agent control on starts with exports on, and a person's "off" survives
// turning Agent control off and on again. Raw and loosening are dropped whenever Agent control is turned off.
// (A stored allowExport field, written by a short-lived build from the cleaned view, is ignored.)
// Autopilot defaults the person sets for agents' recordings, all off unless chosen and kept across Agent control
// toggles: autoExportVideo and autoExportSop (export when an agent's recording stops), autoStopMinutes (stop after
// that many idle minutes, 0 = off).
export const AUTO_STOP_MAX = 240;
const CODING_VERSION = 2;
const minutes = (x) => (Number.isInteger(x) && x >= 0 && x <= AUTO_STOP_MAX ? x : null);
export function mergeConsent(stored, patch = {}) {
  const cur = stored || {};
  const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled === true;
  const pick = (k) => enabled && (typeof patch[k] === 'boolean' ? patch[k] : cur[k] === true);
  const choice = typeof patch.allowExport === 'boolean' ? patch.allowExport : typeof cur.exportChoice === 'boolean' ? cur.exportChoice : undefined;
  const keep = (k) => (typeof patch[k] === 'boolean' ? patch[k] : cur[k] === true);
  const stop = minutes(patch.autoStopMinutes) ?? minutes(cur.autoStopMinutes) ?? 0;
  // "Agents can view frames" and "Agents can edit" follow the same rule as exports: on with Agent control
  // unless the person said no, and the person's choice survives turning Agent control off and on.
  const kept = (patchKey, storedKey) => (typeof patch[patchKey] === 'boolean' ? patch[patchKey] : typeof cur[storedKey] === 'boolean' ? cur[storedKey] : undefined);
  const frames = kept('allowFrames', 'framesChoice'), edit = kept('allowEdit', 'editChoice');
  const aside = kept('asideChat', 'asideChat');
  const coding = {};
  for (const kind of ['claude', 'codex']) {
    const key = kind + 'Chat', version = key + 'Version';
    const allow = kept(key, key);
    if (allow !== undefined) coding[key] = allow;
    if (allow && (patch[key] === true || cur[version] === CODING_VERSION)) coding[version] = CODING_VERSION;
  }
  const screen = kept('windowVideo', 'windowVideo'), tabs = kept('tabVideo', 'tabVideo');
  return { enabled, allowRaw: pick('allowRaw'), allowLoosen: pick('allowLoosen'), ...(choice === undefined ? {} : { exportChoice: choice }),
    ...(aside === undefined ? {} : { asideChat: aside }),
    ...coding,
    ...(aside && (patch.asideChat === true || cur.asideDetail === true) ? { asideDetail: true } : {}),
    ...(screen === undefined ? {} : { windowVideo: screen }),
    ...(tabs === undefined ? {} : { tabVideo: tabs }),
    autoExportVideo: keep('autoExportVideo'), autoExportSop: keep('autoExportSop'), autoStopMinutes: stop,
    ...(frames === undefined ? {} : { framesChoice: frames }), ...(edit === undefined ? {} : { editChoice: edit }) };
}

// The view every reader gets: everything off while Agent control is off; exports on unless the person said no.
export const cleanConsent = (o) => {
  const on = !!o && o.enabled === true;
  return { enabled: on, allowRaw: on && o.allowRaw === true, allowLoosen: on && o.allowLoosen === true, allowExport: on && o.exportChoice !== false,
    autoExportVideo: on && o.autoExportVideo === true, autoExportSop: on && o.autoExportSop === true, autoStopMinutes: on ? minutes(o.autoStopMinutes) ?? 0 : 0 };
};

// The media switches, read beside the view above: both off while Agent control is off.
export const mediaConsent = (o) => {
  const on = !!o && o.enabled === true;
  return { allowFrames: on && o.framesChoice !== false, allowEdit: on && o.editChoice !== false };
};

async function readOld() {
  const d = await open();
  return new Promise((res, rej) => { const r = d.transaction('kv').objectStore('kv').get('consent'); r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error); });
}
async function writeOld(value) {
  const d = await open();
  await new Promise((res, rej) => {
    const tx = d.transaction('kv', 'readwrite');
    if (value === null) tx.objectStore('kv').delete('consent'); else tx.objectStore('kv').put(value, 'consent');
    tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
  });
}
// Changes run one at a time, so two switches flipped together both land. The one-time move from IndexedDB is a
// change too: it waits its turn and looks again, so it can never write an old record over a newer choice.
let changes = Promise.resolve();
function queued(fn) {
  const run = changes.then(fn);
  changes = run.catch(() => {});
  return run;
}
async function readStored(inTurn = false) {
  if (!available()) return readOld();
  const got = await readFile();
  if (got === 'bad') return null;
  if (got !== 'none') return got;
  // no file yet: the record of an earlier build moves here, and only then leaves IndexedDB
  const move = async () => {
    const now = await readFile();
    if (now !== 'none') return now === 'bad' ? null : now;
    const old = await readOld().catch(() => null);
    if (!old) return null;
    await writeFile(old);
    await writeOld(null).catch(() => {});
    return old;
  };
  return inTurn ? move() : queued(move);
}

// ---------- browsers Offview opened for an agent ----------
// The one question at install (agent/permission.mjs) covers recording, the launching agent's chat log and local
// exports, in these browsers only. The keeper passes the yes over its private debugging pipe at every launch
// (sw-agent.js connectKeeper) and it is held for this browser session only: without it such a browser allows nothing,
// whatever its consent file says. Unredacted text, looser privacy settings and window video
// are not part of it, and a person who turns a switch off in such a browser's Settings is still obeyed.
const PERMISSION = 'offviewAgentPermission';
const PROFILE = 'offviewManagedProfile';
const PERMITTED = Object.freeze({ enabled: true, claudeChat: true, claudeChatVersion: CODING_VERSION, codexChat: true, codexChatVersion: CODING_VERSION });
const flag = async (area, key) => (await globalThis.chrome?.storage?.[area]?.get?.(key))?.[key] === true;
export const agentBrowser = () => flag('session', PERMISSION);

// Takes this browser profile as one Offview made. It must carry the mark an earlier launch left, or have nothing in
// it yet: a profile somebody has used Offview in is a person's, and is refused.
export async function takeProfile({ permitted, used }) {
  if (!await flag('local', PROFILE)) {
    if (await used() || await hasRecord()) throw new Error('This browser profile was not made by Offview. The permission given at install does not cover it.');
    await chrome.storage.local.set({ [PROFILE]: true });
  }
  await chrome.storage.session.set({ [PERMISSION]: permitted === true });
}
async function hasRecord() {
  if (available() && await readFile() !== 'none') return true;
  return !!await readOld().catch(() => null);
}
async function inForce(inTurn) {
  const stored = await readStored(inTurn);
  if (!await flag('local', PROFILE)) return stored;
  return await agentBrowser() ? { ...PERMITTED, ...stored } : { ...stored, enabled: false };
}

export async function getConsent() {
  return cleanConsent(await inForce());
}

export async function getMediaConsent() {
  return mediaConsent(await inForce());
}

export async function asideConsent() {
  const stored = await readStored();
  if (stored?.asideChat === false) return false;
  return stored?.asideChat === true && stored.asideDetail === true ? true : null;
}

export function codingChoice(stored, kind) {
  if (!stored?.enabled || !['claude', 'codex'].includes(kind)) return false;
  const key = kind + 'Chat';
  if (stored[key] === false) return false;
  return stored[key] === true && stored[key + 'Version'] === CODING_VERSION ? true : null;
}

export async function codingConsent(kind) {
  return codingChoice(await inForce(), kind);
}

// Real video of the tabs an agent's recording owns, in this browser (screen/tab-pictures.js).
// null: the person has not been asked yet, or has not answered.
export async function tabVideoConsent() {
  const { tabVideo } = await readStored() || {};
  return typeof tabVideo === 'boolean' ? tabVideo : null;
}

export async function windowConsent() {
  return (await readStored())?.windowVideo === true;
}

export function setConsent(patch) {
  return queued(async () => {
    const next = mergeConsent(await inForce(true), patch || {});
    if (available()) await writeFile(next); else await writeOld(next);
    return cleanConsent(next);
  });
}
