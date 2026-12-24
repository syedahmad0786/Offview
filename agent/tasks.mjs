import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentDir, ensureDir, IS_WIN } from './paths.mjs';
import { checkOwnerOnlyAll, uncheckedError } from './winacl.mjs';
import { codingClient } from './coding-client.mjs';

// not an import: an older Node.js would stop on it before agent/check-node.mjs can say what is needed
export const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {};
export const secret = () => randomBytes(32).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');

// The task's token from this shell. A shell that read a key file without one sets the word "undefined": that is no token.
export const givenToken = env => (/^(?:undefined|null)?$/.test(env.OFFVIEW_TASK_TOKEN || '') ? undefined : env.OFFVIEW_TASK_TOKEN);

export function identity(env = process.env, meta, agent = env.OFFVIEW_AGENT) {
  const coding = codingClient(agent, env, meta), given = givenToken(env);
  if (given) return { owner: digest('token:' + given) };
  if (coding?.log) return { owner: digest(coding.kind + ':' + coding.log) };
  const token = secret();
  return { owner: digest('token:' + token), token };
}

// Windows cannot tell who may open a folder without starting PowerShell, which takes about a third of a second
// there, and one Stop used to ask some fifty times. So a process asks about each folder once, and about several
// folders in one go. That is as good as asking every time: the list that passes is protected and names this account
// alone, so only this account or an administrator can change it afterwards. What is remembered is the folder itself
// (volume, file number and time of creation), not its path: a folder that was put in its place is asked about anew.
// A folder counts as made here only when ensureDir says its own mkdir made it, and limited it.
const known = new Map();
const itself = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const now = dir => itself(fs.lstatSync(dir, { bigint: true }));
export function privateDirs(dirs, { win = IS_WIN, check = checkOwnerOnlyAll, ensure = ensureDir, seen = known } = {}) {
  const ask = [];
  for (const dir of dirs) {
    let made = null;
    ensure(dir, { secured: stat => { made = itself(stat); } });
    if (!win) continue;
    const is = now(dir);
    if (made === is) seen.set(dir, is);
    if (seen.get(dir) !== is) ask.push([dir, is]);
  }
  if (ask.length) {
    const answers = check(ask.map(([dir]) => dir));
    // an answer counts for the folder that was there before and after the question
    const ok = ask.map(([dir, was], i) => answers[i]?.ok === true && now(dir) === was);
    ask.forEach(([dir, was], i) => { if (ok[i]) seen.set(dir, was); else seen.delete(dir); });
    const unchecked = ask.findIndex((_, i) => !ok[i] && answers[i]?.unchecked);
    if (unchecked >= 0) throw uncheckedError(ask[unchecked][0], answers[unchecked].detail);
    if (!ok.every(Boolean)) throw new Error('Offview requires an owner-only folder.');
  }
  return dirs.at(-1);
}
// check(dir) -> what checkOwnerOnly gives; given by a test, it starts from nothing remembered
export const privateDir = (dir, { win, check, seen = check ? new Map() : undefined } = {}) =>
  privateDirs([dir], { win, seen, ...(check && { check: dirs => dirs.map(check) }) });

export function taskRoot(dir = agentDir()) {
  dir = path.resolve(dir);
  return privateDirs([dir, path.join(dir, 'browsers')]);
}

export function profileFolder(root, name) {
  if (name === undefined) return privateDir(path.join(root, secret().slice(0, 32) + '.temp'));
  if (typeof name !== 'string' || !name.trim() || name.length > 120) throw new Error('Use a non-empty --profile NAME.');
  const id = digest(name);
  const existing = path.join(root, id + '.named');
  return privateDir(fs.existsSync(existing) ? existing : path.join(root, id.slice(0, 32) + '.named'));
}

const blocked = e => ['EPERM', 'EACCES', 'EBUSY'].includes(e.code);

function retryBlocked(run) {
  for (let attempt = 0; ; attempt++) {
    try { return run(); } catch (e) {
      if (attempt === 4 || !blocked(e)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

// A record is one line of JSON. The last complete line counts, so a line still being added is never read.
export function readRecord(file) {
  let text;
  try { text = retryBlocked(() => fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return;
  }
  const lines = text.split('\n').filter(Boolean);
  for (let i = lines.length - 1; i > 0; i--) {
    try { return JSON.parse(lines[i]); } catch {}
  }
  return JSON.parse(lines[0] ?? '');
}

function save(file, flags, text) {
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function replace(file, text) {
  const tmp = file + '.' + secret();
  try {
    save(tmp, 'wx', text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

// Windows refuses to replace a file that another process holds open, for up to seconds at a time, but still lets it
// grow. A refused replacement adds the record as a new last line instead, and the next replacement drops the old ones.
export function writeRecord(file, record) {
  const text = JSON.stringify(record);
  retryBlocked(() => {
    try { return replace(file, text); } catch (e) {
      if (!blocked(e)) throw e;
      try { save(file, fs.constants.O_WRONLY | fs.constants.O_APPEND, '\n' + text + '\n'); }
      catch (grow) { throw grow.code === 'ENOENT' ? e : grow; }
    }
  });
}

export function lockProfile(folder) {
  const lock = new DatabaseSync(path.join(folder, 'writer.lock'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return () => lock.close();
  } catch (e) {
    lock.close();
    if (e.errcode !== 5) throw e;
    let id;
    try { id = readRecord(path.join(folder, 'active.json'))?.id; } catch {}
    throw Object.assign(new Error('Profile in use' + (id ? ` by recording ${id}` : '') + '.'), { code: 'busy' });
  }
}

// unreadable(folder) is told of a task file that is damaged or cannot be opened, so that it does not block the others.
export function activeTasks(root, unreadable = () => {}) {
  const tasks = [];
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^(?:[a-f0-9]{32}){1,2}\.(temp|named)$/.test(item.name)) continue;
    const folder = path.join(root, item.name);
    try {
      const task = readRecord(path.join(folder, 'active.json'));
      if (task) tasks.push({ folder, task });
    } catch { unreadable(folder); }
  }
  return tasks;
}

export function selectTask(tasks, owner, id) {
  const matches = tasks.filter(({ task }) => task.owner === owner && (!id || task.id === id));
  if (!matches.length) throw new Error('No matching task. Use the starting session or set OFFVIEW_TASK_TOKEN.');
  if (matches.length !== 1) throw new Error('Name the recording ID to stop.');
  return matches[0];
}

// How far the saving of an ended recording has come, from the task file's handover note: { part, steps, mb, words }.
export function savingNote(handover) {
  if (!handover?.stage || handover.stage === 'confirmed') return null;
  const part = handover.doing === 'library' ? 'the library is taking it in' : handover.stage === 'packed' ? 'handed to the library' : handover.stage === 'packing' ? 'packing' : 'ended, about to be packed';
  const steps = Number.isFinite(handover.steps) ? handover.steps : null, mb = Number.isFinite(handover.bytes) && handover.bytes > 0 ? +(handover.bytes / 1e6).toFixed(1) : null;
  return { part, ...(steps !== null && { steps }), ...(mb !== null && { mb }), words: part + (steps ? `, ${steps} parts` : '') + (mb ? `, ${mb} MB` : '') };
}
// A full disk, as a failed hand-over names it: the system's own code, or the browser's words for its storage.
export const fullDisk = failure => ['ENOSPC', 'EDQUOT'].includes(failure?.reason) || /storage quota|no space left/i.test(failure?.note || '');
export function publicStatus({ id, startedAt, lastActivity, state, gap, chat, terminal, failure, handover, tabVideo }) {
  const saving = ['saving', 'closing', 'interrupted'].includes(state) && !failure ? savingNote(handover) : null;
  // a recording that was not saved is kept where it was recorded; its owner's stop saves it
  const next = state === 'failed' && failure?.reason !== 'conflict'
    ? (fullDisk(failure) ? 'The disk was full. Make room, then run' : 'Not saved yet. Run') + ` "offview stop ${id}" once more.` : null;
  return { id, name: '[masked]', ageMs: Date.now() - startedAt, lastActivity, state: state === 'closing' ? 'saving' : state,
    ...(saving && { saving }), ...(next && { next }), ...(state === 'recording' && tabVideo && { tabVideo }),
    ...(chat?.report && { chat: chat.report }), ...(terminal && { terminal }), ...(gap && { gap }), ...(failure && { failure }) };
}
