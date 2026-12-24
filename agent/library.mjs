// The Offview library: one browser per account, in a profile only Offview uses, that owns every finished agent
// recording. One controller process holds its lock; keepers and commands reach it through private files and never
// get its address (it has none: the controller holds the browser's own debugging pipe).
//
//   <agent folder>/library/controller.lock   held by the one controller
//   <agent folder>/library/profile.named/    the library browser's profile
//   <agent folder>/library/ids/<id>          a recording ID, reserved before start returns
//   <agent folder>/library/inbox/<id>/       a handover package: recording.abx, private.json, manifest.json (last)
//   <agent folder>/library/tasks/<id>.json   the task file once the library has confirmed its copy ("saved")
//   <agent folder>/library/calls/<n>.json    a request from a command, answered in <n>.reply
//
// A handover: the keeper writes the package (writePackage) and waits for the task file (awaitSaved). The controller
// checks the package, sends it into the library browser, and writes the task file only after that browser has
// confirmed the recording. Then the keeper removes the agent's copy, and the controller the package. A process
// stopped at any point leaves the agent's original or the library's copy whole, and the next command finishes it.
//
// Recordings of a person's own browser and their backup folder are not read, moved or copied here: the library
// browser is given no backup folder, and only packages a keeper wrote and files a person named are taken in.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from './backup.mjs';
import { extensionURL, installedStamp, openBrowser } from './browser.mjs';
import { createPrivate } from './files.mjs';
import { browserHost } from './host-run.mjs';
import { jobFiles } from './job-files.mjs';
import { agentDir, noScreen, ownScreen, SCREEN_ENV } from './paths.mjs';
import { DatabaseSync, privateDir, privateDirs, readRecord, secret, taskRoot, writeRecord } from './tasks.mjs';
import { connectWorker } from './worker.mjs';

export const RECORDING_ID = /^s\d{13}(\d{3})?$/;
const PIECE = 3 * 1024 * 1024;
const IDLE_MS = 20000;
const CALL = /^[a-f0-9]{32}\.json$/;
const REPLY = /^[a-f0-9]{32}\.reply$/;
const JOBS_CALL = '0'.repeat(32) + '.json';
// what a saved recording answers to: reads, exports and its own removal, never capture or this browser's settings
const SAVED = /^(recording\.(get|sop|skill|export|handoff|delete|keep)|chat\.import|video\.(export|status)|media\.[a-z]+)$/;

const fail = (code, message, hint) => Object.assign(new Error(message), { code, ...(hint && { hint }) });
export function checkId(id) {
  if (typeof id !== 'string' || !RECORDING_ID.test(id)) throw fail('bad_request', 'Not a recording ID.');
  return id;
}
// The folders the library uses are looked at together, those that are there: on Windows each separate look starts
// PowerShell, and a Stop goes through all of them (agent/tasks.mjs). Each is still made where it is first needed.
export function libraryRoot(dir = agentDir()) {
  dir = path.resolve(dir);
  const root = path.join(dir, 'library');
  const others = [...['tasks', 'inbox', 'calls', 'ids', 'jobs', 'profile.named'].map(name => path.join(root, name)), path.join(dir, 'browsers')];
  privateDirs([dir, root, ...others.filter(folder => fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory())]);
  return root;
}
const sub = (root, name) => privateDir(path.join(root, name));
export const savedTaskFile = (root, id) => path.join(sub(root, 'tasks'), checkId(id) + '.json');
export const inboxFolder = (root, id) => path.join(sub(root, 'inbox'), checkId(id));
const sha256 = data => createHash('sha256').update(data).digest('hex');
const js = value => JSON.stringify(value);

// Two starts in the same millisecond, in two browsers, could draw the same three digits. The first to create this
// file has the ID; the other starts again.
export function reserveId(root, id) {
  try {
    fs.closeSync(fs.openSync(path.join(sub(root, 'ids'), checkId(id)), 'wx', 0o600));
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}

export function lockLibrary(root) {
  const lock = new DatabaseSync(path.join(root, 'controller.lock'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return () => lock.close();
  } catch (e) {
    lock.close();
    if (e.errcode !== 5) throw e;
    throw Object.assign(new Error('The library is in use.'), { code: 'busy' });
  }
}
function controllerRunning(root) {
  try { lockLibrary(root)(); return false; } catch (e) { if (e.code === 'busy') return true; throw e; }
}

// ---------- the package a keeper writes ----------
// read(name, offset, length) -> base64 of that part of the file the agent browser packed.
export async function writePackage(root, task, packed, read) {
  const folder = inboxFolder(root, task.id);
  fs.rmSync(folder, { recursive: true, force: true });
  privateDir(folder);
  const part = path.join(folder, 'recording.abx.part');
  const hash = createHash('sha256');
  let crc = 0, offset = 0;
  const fd = createPrivate(part);
  try {
    // two pieces are asked for at a time (the browser prepares one while the other travels), and written in order
    const asked = [];
    for (let next = 0; offset < packed.bytes;) {
      if (!asked.length) next = offset;
      while (asked.length < 2 && next < packed.bytes) {
        const piece = read(packed.name, next, PIECE);
        piece.catch(() => {});
        asked.push(piece);
        next += PIECE;
      }
      const data = Buffer.from(await asked.shift(), 'base64');
      if (!data.length) break;
      fs.writeSync(fd, data);
      hash.update(data);
      crc = crc32(data, crc);
      offset += data.length;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  if (offset !== packed.bytes || crc !== packed.crc >>> 0) throw new Error('The copy does not match the recording.');
  fs.renameSync(part, path.join(folder, 'recording.abx'));
  const secrets = path.join(folder, 'private.json');
  writeRecord(secrets, { v: 1, id: task.id, owner: task.owner, key: task.key, ...packed.private });
  const manifest = {
    v: 1, id: task.id, instance: task.instance, createdAt: Date.now(), offview: packed.version || null,
    recording: { file: 'recording.abx', bytes: packed.bytes, sha256: hash.digest('hex'), crc, records: packed.records },
    private: { file: 'private.json', sha256: sha256(fs.readFileSync(secrets)) },
    counts: packed.counts, chat: packed.chat, state: packed.state, ...(task.gap && { gap: task.gap }),
    task: {
      startedAt: task.startedAt, lastActivity: task.lastActivity, endedAt: task.endedAt, profile: task.profile,
      ...(task.chat && { chat: { ...task.chat, report: undefined } }), ...(task.video && { video: task.video }),
    },
  };
  writeRecord(path.join(folder, 'manifest.json'), manifest);
  return manifest;
}

export function readPackage(root, id) {
  const folder = inboxFolder(root, id);
  const manifest = readRecord(path.join(folder, 'manifest.json'));
  if (!manifest) return null;
  if (manifest.v > 1) throw fail('unavailable', 'This handover was written by a newer Offview. Update Offview.');
  const mismatch = () => fail('damaged', 'The handover package does not match its manifest.');
  const file = path.join(folder, 'recording.abx');
  const secrets = fs.readFileSync(path.join(folder, 'private.json'));
  if (manifest.id !== id || !/^[a-f0-9]{64}$/.test(manifest.instance) || sha256(secrets) !== manifest.private?.sha256) throw mismatch();
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (process.getuid && st.uid !== process.getuid()) || st.size !== manifest.recording?.bytes) throw mismatch();
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let at = 0, n; (n = fs.readSync(fd, buffer, 0, buffer.length, at)) > 0; at += n) hash.update(buffer.subarray(0, n));
  } finally { fs.closeSync(fd); }
  if (hash.digest('hex') !== manifest.recording.sha256) throw mismatch();
  const priv = readRecord(path.join(folder, 'private.json'));
  if (priv.id !== id || !/^[a-f0-9]{64}$/.test(priv.owner || '') || typeof priv.key !== 'string') throw mismatch();
  return { folder, file, manifest, private: priv };
}

// One call into an Offview browser's worker. An error thrown there arrives with its code and its own words.
export async function ask(control, expression, options) {
  const got = await control.evaluate(`Promise.resolve().then(() => ${expression}).then(value => ({ value }), e => ({ error: { code: typeof e?.code === 'string' ? e.code : 'internal', message: String(e?.message || e) } }))`, options);
  if (got?.error) throw fail(got.error.code, got.error.message);
  return got?.value;
}

// Work in an Offview browser that takes as long as the recording is long: packing it, taking it in, writing its
// take-away file (extension/safe/handover.js). One call has a limit of a minute, and a long recording does not fit in
// it, so the work is asked after again and again. It has failed only when it stands still: no step for stallMs. A
// worker that restarted begins the work anew, and that is allowed twice. progress({ steps, bytes, ms }) is told on
// the way. -> what the work resolves with.
export const STALL_MS = 5 * 60000;
// progress -> a note in file, at most every two seconds, for whoever waits for this work in another process: as long
// as the note is renewed the work is getting on, and the wait goes on with it.
const working = file => {
  let noted = 0;
  return ({ steps, bytes, ms }) => {
    if (Date.now() - noted < 2000) return;
    noted = Date.now();
    try { writeRecord(file, { v: 1, at: noted, steps, bytes, ms }); } catch {}
  };
};
const workingAt = file => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
export async function askLong(control, expression, { stallMs = STALL_MS, pollMs = 250, progress = () => {} } = {}) {
  let last = -1, restarts = 0;
  for (;;) {
    const got = await ask(control, expression, { repeat: true });
    if (got?.done) return got.value;
    if (!got || !Number.isFinite(got.steps)) throw fail('internal', 'The browser did not say how far it is.');
    if (got.steps < last && ++restarts > 2) throw fail('stalled', 'The browser began this work again and again.');
    last = got.steps;
    if (got.quietMs >= stallMs) throw fail('stalled', `The browser made no progress for ${Math.round(got.quietMs / 1000)} seconds.`);
    progress({ steps: got.steps, bytes: got.bytes, ms: got.ms });
    await delay(pollMs);
  }
}

// ---------- a package into the library browser ----------
// The library browser reads the package from disk itself: a page of the extension that shows nothing is given the
// file, as a file chooser would give it, and copies it into the extension's storage (extension/safe/pieces.js).
// As text through the debugging pipe the same bytes took about 60 ms for each MB, most of a long recording's Stop.
// A small package is quicker through the pipe than a page is to open. The worker checks size and checksum of what
// arrived either way. -> 'file' or 'pipe'.
const BY_FILE = 2 * PIECE;
// Every step with that page has a short limit of its own, and past it the package goes through the pipe. A newer
// browser without a window sometimes holds such a page back: it opens a second late and then answers nothing. With
// the pipe's own limit of a minute for each call, a Stop stood at "saving" for that minute. Only the copy itself may
// take longer, as long as the file is large.
const STEP_MS = 3000;
const copyMs = bytes => 5000 + Math.ceil(bytes / 1e6) * 30;
async function giveFile({ pipe, show }, file, token, stepMs = STEP_MS) {
  const url = extensionURL + 'manifest.json';
  const bytes = fs.statSync(file).size;
  const send = (method, params, sessionId, timeout = stepMs) => pipe.send(method, params, sessionId, { timeout });
  const create = options => send('Target.createTarget', { url, background: true, ...options });
  // a tab nobody sees; a browser without a window may also use an ordinary one
  const { targetId } = await create({ hidden: true }).catch(e => { if (show) throw e; return create(); });
  try {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const run = async (method, params, timeout) => {
      const { result, exceptionDetails } = await send(method, { awaitPromise: true, ...params }, sessionId, timeout);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split('\n')[0] || exceptionDetails.text);
      return result;
    };
    for (const began = Date.now(); ;) {
      if ((await run('Runtime.evaluate', { expression: `location.href === ${js(url)} && document.readyState === 'complete'`, returnByValue: true }).catch(() => null))?.value) break;
      if (Date.now() - began >= stepMs) throw new Error('The page did not open.');
      await delay(20);
    }
    const input = await run('Runtime.evaluate', { expression: `Object.assign(document.createElement('input'), { type: 'file' })` });
    await send('DOM.setFileInputFiles', { files: [file], objectId: input.objectId }, sessionId);
    const copied = await run('Runtime.callFunctionOn', {
      objectId: input.objectId, returnByValue: true, arguments: [{ value: token }],
      functionDeclaration: `function (token) { return import(${js(extensionURL + 'safe/pieces.js')}).then(m => m.copyIn(this.files[0], token)); }`,
    }, Math.max(stepMs, copyMs(bytes)));
    if (copied.value?.bytes !== bytes) throw new Error('The file was not copied whole.');
  } finally { await send('Target.closeTarget', { targetId }).catch(() => {}); }
}
export async function sendFile(browser, file, token, { above = BY_FILE, stepMs } = {}) {
  if (fs.statSync(file).size > above) {
    try {
      await giveFile(browser, file, token, stepMs);
      return 'file';
    } catch {
      await ask(browser.control, `ABX.handover.discard(${js(token)})`, { repeat: true });
    }
  }
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(PIECE);
    for (let n = 0, at = 0, got; (got = fs.readSync(fd, buffer, 0, PIECE, at)) > 0; n++, at += got) {
      await ask(browser.control, `ABX.handover.write(${js(token)}, ${n}, "${buffer.subarray(0, got).toString('base64')}")`);
    }
  } finally { fs.closeSync(fd); }
  return 'pipe';
}
async function fetchFile(control, made, file) {
  const hash = createHash('sha256');
  let crc = 0, offset = 0;
  const fd = createPrivate(file);
  try {
    while (offset < made.bytes) {
      const data = Buffer.from(await ask(control, `ABX.handover.read(${js(made.name)}, ${offset}, ${PIECE})`, { repeat: true }), 'base64');
      if (!data.length) break;
      fs.writeSync(fd, data);
      hash.update(data);
      crc = crc32(data, crc);
      offset += data.length;
    }
    fs.fsyncSync(fd);
    if (offset !== made.bytes || crc !== made.crc >>> 0) throw fail('damaged', 'The file does not match the recording.');
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  return { bytes: offset, sha256: hash.digest('hex') };
}

// The complete file of a recording in the browser behind control, written as a private file. The export jobs call this.
export async function packFile({ control, id, folder, name = checkId(id) + '.offview', progress }) {
  // under a name of its own: a file that an earlier asking made and nobody collected is never given out later
  const made = await askLong(control, `ABX.handover.exporting(${js(checkId(id))}, ${js(secret().slice(0, 24))})`, { progress });
  const file = path.join(folder, name);
  try {
    const { bytes, sha256: digest } = await fetchFile(control, made, file);
    return { file, bytes, sha256: digest, omitted: made.omitted, rawPixels: made.rawPixels, original: true };
  } finally { await ask(control, `ABX.handover.drop(${js(made.name)})`, { repeat: true }).catch(() => {}); }
}

// What the library browser may ask of this computer: to save the files of an export, a skill and spoken narration,
// as a person's own browser does. Not the backup folder, the Cloud account, Aside, a chat log or the person's
// privacy choices: those belong to the person's own browser, and a request for them is answered with a refusal.
const NOT_HERE = new Set(['backup', 'cloud', 'aside-import', 'aside-record', 'coding-record', 'privacy', 'screen', 'window-parent']);
export const libraryHost = (dir, files) => options => {
  const host = browserHost({ ...options, dir });
  return {
    ...host,
    hello: () => ({ ...host.hello(), asideAvailable: false, screenAvailable: false, screenOrigin: null }),
    onBrowser(m) {
      if (files?.take(m, options.toBrowser)) return;
      if (!NOT_HERE.has(m?.type)) return host.onBrowser(m);
      if (m.id !== undefined) options.toBrowser({ type: m.type, id: m.id, ok: false, error: 'Not available in the Offview library' });
    },
  };
};

// ---------- the controller ----------
function savedTask(root, id, owner) {
  const task = RECORDING_ID.test(String(id)) ? readRecord(savedTaskFile(root, id)) : null;
  if (task?.state !== 'saved') throw fail('not_found', 'No such recording.', 'Run "offview show --list" for the recordings of this task.');
  if (task.owner !== owner) {
    throw fail('not_found', 'This recording belongs to another agent’s session, so it is not shown here.',
      `The person can open it with: offview studio ${id}. An agent uses the session that started it, or the token that start gave it, in OFFVIEW_TASK_TOKEN.`);
  }
  if (task.v > 1) throw fail('unavailable', 'This recording was saved by a newer Offview. Update Offview.');
  return task;
}

export async function serveLibrary({ dir, idleMs = IDLE_MS, handover = false }, ready = () => {}, notify = () => {}) {
  const root = libraryRoot(dir);
  let unlock;
  try { unlock = lockLibrary(root); } catch (e) {
    if (e.code !== 'busy') throw e;
    return ready({ running: true });
  }
  const calls = sub(root, 'calls'), inbox = sub(root, 'inbox');
  const files = jobFiles();
  let browser = null, quit = false, lastWork = Date.now(), lastLook = 0, jobs = null, jobsAgain = false;
  // This process runs the files it was started from. When the installed files are replaced under it (the same new
  // fingerprint seen twice, seconds apart, so not in the middle of an install), it finishes the handover in hand,
  // leaves, and a controller from the new files takes over with the worker that belongs to them. Never while a
  // Studio window is open: a person may have unsaved edits there, so it goes on as it is until they close it.
  const startedFrom = installedStamp();
  let lastStamp = startedFrom, stampAt = Date.now(), outdated = false, replaced = false;
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const stop = () => { quit = true; };
  for (const signal of signals) process.on(signal, stop);

  async function shut() {
    const was = browser;
    browser = null;
    await was?.close();
  }
  // One browser. A window is opened only for Studio; work that needs no window uses whichever is open.
  // Handovers, calls and export jobs can ask at the same moment; they take turns, and so does closing: a browser
  // that is still starting when the library closes is closed too, not left running with the profile.
  let opening = Promise.resolve();
  const open = (show = false) => opening = opening.catch(() => {}).then(() => openNow(show));
  const close = () => opening = opening.catch(() => {}).then(shut);
  async function openNow(show) {
    if (browser && (browser.show || !show)) return browser;
    await shut();
    const folder = privateDir(path.join(root, 'profile.named'));
    const opened = await openBrowser({ root: taskRoot(dir), folder, show, low: !show, notify });
    try {
      opened.control = await connectWorker(opened, dir, show, { host: libraryHost(dir, files) });
    } catch (e) {
      await opened.close();
      throw e;
    }
    opened.show = show;
    opened.exit.then(() => { if (browser === opened) browser = null; });
    browser = opened;
    return opened;
  }

  // A package with its manifest is whole. The library takes each ID in once, so doing this twice changes nothing.
  async function takeIn(id) {
    const file = savedTaskFile(root, id);
    // how long each part took, kept with the task file: what to look at when a Stop was slow
    const took = {};
    let from = Date.now();
    const part = name => { took[name] = Date.now() - from; from = Date.now(); };
    const pack = readPackage(root, id);
    if (!pack) return;
    part('check');
    const { manifest, private: priv } = pack;
    const saved = readRecord(file);
    if (saved && saved.instance !== manifest.instance) throw fail('conflict', 'The library already holds another recording with this ID.');
    if (!saved) {
      const library = await open();
      const { control } = library;
      part('browser');
      let state = await ask(control, `ABX.handover.state(${js(id)}, ${js(manifest.instance)})`, { repeat: true });
      if (state === 'new') {
        const token = secret().slice(0, 24);
        took.by = await sendFile(library, pack.file, token);
        part('send');
        ({ state } = await askLong(control, `ABX.handover.accepting(${js(id)}, ${js({
          token, bytes: manifest.recording.bytes, crc: manifest.recording.crc, instance: manifest.instance,
          key: priv.key, typed: priv.typed, typedKey: priv.typedKey, startedBy: priv.startedBy,
        })})`, { progress: working(path.join(inbox, id, 'working.json')) }));
      }
      if (state !== 'saved' && state !== 'deleted') throw fail('internal', 'The library did not confirm the recording.');
      part('accept');
      writeRecord(file, {
        v: 1, id, instance: manifest.instance, owner: priv.owner, key: priv.key, state: 'saved', ...manifest.task,
        ...(manifest.gap && { gap: manifest.gap }), ...(manifest.state === 'interrupted' && { interrupted: true }),
        counts: manifest.counts, chatSaved: manifest.chat,
        saved: { sha256: manifest.recording.sha256, bytes: manifest.recording.bytes, at: Date.now(), took },
      });
    }
    fs.rmSync(pack.folder, { recursive: true, force: true });
  }
  async function handovers() {
    let worked = false;
    for (const id of fs.readdirSync(inbox)) {
      if (!RECORDING_ID.test(id) || !fs.existsSync(path.join(inbox, id, 'manifest.json')) || fs.existsSync(path.join(inbox, id, 'refused.json'))) continue;
      worked = true;
      try { await takeIn(id); } catch (e) {
        // the keeper reads this, keeps its original and reports "failed"
        writeRecord(path.join(inbox, id, 'refused.json'), { v: 1, reason: e.code || 'error', note: String(e.message).slice(0, 300), at: Date.now() });
      }
    }
    return worked;
  }

  async function show(url, window) {
    const { pipe } = await open(window);
    const { targetInfos } = await pipe.send('Target.getTargets');
    await pipe.send('Target.createTarget', { url });
    for (const t of targetInfos) if (t.type === 'page' && t.url === 'about:blank') await pipe.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
  const ops = {
    async call({ id, owner, cmd, args }) {
      const task = savedTask(root, id, owner);
      if (typeof cmd !== 'string' || !SAVED.test(cmd)) throw fail('conflict', 'This recording is finished and saved.', 'Only reads and exports work on a saved recording.');
      const { control } = await open();
      const result = await control.client(task.key).call(cmd, { ...args, id });
      // its task file stays as the record that the library once took it in, and no longer answers to commands
      if (cmd === 'recording.delete') writeRecord(savedTaskFile(root, id), { ...task, state: 'deleted', deletedAt: Date.now() });
      return result;
    },
    // A reply that arrived after Stop: the chat source adds it to the saved recording. Never a second package.
    // whole: the chat of a log that could not be read at Stop, { kind, reply }.
    async chat({ id, owner, rows, src, agent, whole }) {
      savedTask(root, id, owner);
      const { control } = await open();
      if (whole) return ask(control, `ABX.sessions.chat.whole(${js(id)}, ${js(whole.kind)}, ${js(whole.reply)})`);
      return ask(control, `ABX.sessions.chat.append(${js(id)}, ${js({ rows, src, agent })})`);
    },
    // Each of the caller's recordings as an agent may read it, asked for with that recording's own key and masked
    // exactly as recording.get masks it by default, people's names learned from its pages included (asking without
    // steps would skip those). The others are only counted.
    async list({ owner, limit = 20 }) {
      const { control } = await open();
      const { total } = await control.evaluate('ABX.recorder.listRecordings({ limit: 1 })', { repeat: true });
      const folder = sub(root, 'tasks');
      const tasks = fs.readdirSync(folder).filter(n => n.endsWith('.json') && RECORDING_ID.test(n.slice(0, -5)))
        .map(n => readRecord(path.join(folder, n))).filter(t => t?.owner === owner && t.state === 'saved')
        .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      const recordings = [];
      let found = 0;
      for (const task of tasks) {
        const got = await control.client(task.key).call('recording.get', { id: task.id, limit: 1 }).catch(e => { if (e.code === 'not_found') return null; throw e; });
        if (!got) continue;
        found++;
        if (recordings.length < Math.max(1, Math.min(500, limit))) recordings.push(got.recording);
      }
      return { recordings, hidden: Math.max(0, total - found) };
    },
    async exportFile({ id, owner, folder, name }, progress) {
      savedTask(root, id, owner);
      const { control } = await open();
      return packFile({ control, id, folder, name, progress });
    },
    async studio({ id, file, window = true, screen }) {
      // the window belongs on the screen of the person who asks
      if (screen && !browser?.show) for (const name of SCREEN_ENV) {
        if (screen[name]) process.env[name] = screen[name];
        else if (name !== 'XDG_RUNTIME_DIR') delete process.env[name];
      }
      let opened = id;
      if (file) {
        const library = await open(window);
        const { control } = library;
        const token = secret().slice(0, 24);
        await sendFile(library, file, token);
        ({ id: opened } = await ask(control, `ABX.handover.importFile(${js(token)})`));
      }
      await show(extensionURL + (opened ? 'viewer.html?session=' + encodeURIComponent(opened) : 'library.html'), window);
      return { opened: true, ...(opened && { id: opened }), window: !!browser?.show };
    },
    // how the browser is open now, for tests and the doctor: never an address
    state: async () => ({ open: !!browser, window: !!browser?.show, pid: process.pid }),
    async close() {
      await close();
      return { closed: true };
    },
    // answered first; the loop below then ends, closes the browser and lets go of the library
    async quit() {
      quit = true;
      return { closed: true };
    },
  };
  // -> whether the request was dealt with here. The installed files are looked at for every request: a request that
  // arrives after they changed belongs to the controller that takes over, and running it here could pair the new
  // files' pages with the old worker. With a Studio window open nobody takes over yet, so the caller is told what
  // to do. Handovers are not requests: they use the worker alone and go on.
  const fingerprint = () => { try { return installedStamp(); } catch { return null; } };
  async function answer(name) {
    const file = path.join(calls, name);
    const request = readRecord(file);
    const reply = file.replace(/\.json$/, '.reply');
    const refuse = (message, hint) => {
      fs.rmSync(file, { force: true });
      writeRecord(reply, { ok: false, error: { code: 'unavailable', message, hint } });
      return true;
    };
    if (request && !['state', 'close', 'quit'].includes(request.op) && fingerprint() !== startedFrom) {
      if (!browser?.show) return false;
      return refuse('Offview was updated while its Studio window was open.', 'Close the Studio window, then run the command again.');
    }
    fs.rmSync(file, { force: true });
    if (!request) return true;
    if (!Object.hasOwn(ops, request.op)) return refuse('The installed Offview does not know this command.', 'Update Offview, then run the command again.');
    try { writeRecord(reply, { ok: true, result: await ops[request.op](request.args || {}, working(file.replace(/\.json$/, '.working'))) }); }
    catch (e) { writeRecord(reply, { ok: false, error: { code: e.code || 'internal', message: String(e.message).slice(0, 500), ...(e.hint && { hint: e.hint }) } }); }
    return true;
  }

  // Export jobs (agent/jobs.mjs) run here, one at a time, in this browser. lend(id) hands it over for one job; when
  // the browser closes or is opened again for Studio, calls on the old control fail and the job asks again.
  async function lend(id) {
    const task = readRecord(savedTaskFile(root, checkId(id)));
    if (!task) throw fail('not_found', 'No such recording.');
    const { control } = await open();
    return { control, key: task.key, stage: files.stage, release() {} };
  }
  async function runJobs() {
    if (jobs) { jobsAgain = true; return; }
    const runner = await import('./jobs.mjs').catch(e => { if (e.code === 'ERR_MODULE_NOT_FOUND') return null; throw e; });
    if (!runner?.runJobs) return;
    const controller = new AbortController();
    const run = runner.runJobs({ dir, open: lend, signal: controller.signal }).catch(e => notify('Export jobs stopped: ' + e.message))
      .finally(() => {
        jobs = null;
        if (jobsAgain && !quit) { jobsAgain = false; runJobs().catch(() => {}); }
      });
    jobs = { run, abort: () => controller.abort() };
  }

  // An answer nobody took: its caller was killed. No caller waits longer than five minutes.
  for (const name of fs.readdirSync(calls)) {
    if (!REPLY.test(name)) continue;
    const file = path.join(calls, name);
    // one that cannot be looked at or removed now never keeps the library from starting
    try { if (Date.now() - fs.statSync(file).mtimeMs > 600000) fs.unlinkSync(file); } catch {}
  }

  try {
    writeRecord(path.join(root, 'controller.json'), { v: 1, pid: process.pid, startedAt: Date.now() });
    ready({ running: true, pid: process.pid });
    // Started for a handover: the browser starts now, while the keeper still writes its package.
    if (handover) open().catch(() => {});
    await runJobs();
    while (!quit) {
      let worked = await handovers();
      for (const name of fs.readdirSync(calls).filter(n => CALL.test(n)).sort()) {
        if (name === JOBS_CALL) {
          fs.rmSync(path.join(calls, name), { force: true });
          await runJobs();
          worked = true;
        } else if (await answer(name)) worked = true;
      }
      // a Studio window keeps the library open until its last page is closed (some systems keep the browser running)
      if (browser?.show && Date.now() - lastLook >= 2000) {
        lastLook = Date.now();
        const pages = await browser.pipe.send('Target.getTargets').then(r => r.targetInfos.filter(t => t.type === 'page').length, () => 0);
        if (!pages) await close();
      }
      if (Date.now() - stampAt >= 3000) {
        stampAt = Date.now();
        // files that are being replaced right now cannot be read whole: that sample counts as "not settled yet"
        let now = null;
        try { now = installedStamp(); } catch {}
        outdated = now !== null && now === lastStamp ? now !== startedFrom : outdated;
        lastStamp = now;
      }
      if (outdated && !browser?.show) {
        replaced = true;
        break;
      }
      if (worked || jobs || browser?.show) lastWork = Date.now();
      else if (Date.now() - lastWork >= idleMs) break;
      await delay(worked ? 0 : 100);
    }
  } finally {
    jobs?.abort();
    for (const signal of signals) process.off(signal, stop);
    await close().catch(() => {});
    fs.rmSync(path.join(root, 'controller.json'), { force: true });
    unlock();
    if (replaced) {
      const { launchDetached } = await import('./keeper.mjs');
      await launchDetached({ library: true, dir: path.resolve(dir), root: taskRoot(dir) }, () => {}).catch(() => {});
    }
    // a job added while the browser was closing found this controller still running
    else if (!quit && fs.existsSync(path.join(calls, JOBS_CALL))) await ensureLibrary(dir).catch(() => {});
  }
}

// ---------- what keepers and commands call ----------
// Makes sure the one controller is running. It leaves by itself when it has had nothing to do for a while.
// A start that is under way is waited for, not made a second time: its process holds no lock yet.
// handover: a recording is about to be handed over, so the library may open its browser at once.
const starting = new Map();
export async function ensureLibrary(dir = agentDir(), { handover = false } = {}) {
  const root = libraryRoot(dir);
  if (starting.has(root)) return starting.get(root);
  if (controllerRunning(root)) return;
  const start = import('./keeper.mjs')
    .then(({ launchDetached }) => launchDetached({ library: true, dir: path.resolve(dir), root: taskRoot(dir), ...(handover && { handover }) }, () => {}))
    .then(() => {}).finally(() => starting.delete(root));
  starting.set(root, start);
  return start;
}
// Tells the controller that a job was added (agent/jobs.mjs).
export async function wakeJobs(dir = agentDir()) {
  writeRecord(path.join(sub(libraryRoot(dir), 'calls'), JOBS_CALL), { v: 1, op: 'jobs' });
  await ensureLibrary(dir);
}

async function request(dir, op, args, { signal, timeoutMs = 120000 } = {}) {
  const root = libraryRoot(dir);
  const file = path.join(sub(root, 'calls'), secret().slice(0, 32) + '.json');
  const reply = file.replace(/\.json$/, '.reply'), note = file.replace(/\.json$/, '.working');
  let deadline = Date.now() + timeoutMs, noted = 0;
  try {
    await ensureLibrary(dir);
    writeRecord(file, { v: 1, op, args });
    for (let i = 1; ; i++) {
      // work on a long recording takes its time: while the library says it is getting on, the wait goes on
      const at = i % 10 === 0 ? workingAt(note) : noted;
      if (at !== noted) { noted = at; deadline = Date.now() + timeoutMs; }
      const answer = readRecord(reply);
      if (answer) {
        if (answer.ok) return answer.result;
        throw fail(answer.error.code, answer.error.message, answer.error.hint);
      }
      if (signal?.aborted) throw fail('unavailable', 'Request cancelled.');
      if (Date.now() >= deadline) throw fail('timeout', 'The Offview library did not answer.', 'Run the command again.');
      if (i % 20 === 0) await ensureLibrary(dir);
      await delay(50);
    }
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(reply, { force: true });
    fs.rmSync(note, { force: true });
  }
}

// Waits for the library's confirmation of one handover. -> the saved task file, or throws what the library said.
// While the library notes that it is getting on (working.json beside the package), the wait goes on with it.
export async function awaitSaved(dir, task, { timeoutMs = 600000, progress = () => {} } = {}) {
  const root = libraryRoot(dir);
  const refused = path.join(inboxFolder(root, task.id), 'refused.json'), file = savedTaskFile(root, task.id);
  const note = path.join(inboxFolder(root, task.id), 'working.json');
  let deadline = Date.now() + timeoutMs, noted = 0;
  for (let i = 0; ; i++) {
    if (i % 10 === 0 && workingAt(note) !== noted) {
      noted = workingAt(note);
      deadline = Date.now() + timeoutMs;
      try { progress(readRecord(note) || {}); } catch {}
    }
    const saved = readRecord(file);
    if (saved) {
      if (saved.instance !== task.instance) throw fail('conflict', 'The library already holds another recording with this ID.');
      return saved;
    }
    const no = readRecord(refused);
    if (no) throw fail(no.reason, no.note);
    if (Date.now() >= deadline) throw fail('timeout', 'The library did not confirm the recording in time.');
    if (i % 10 === 0) await ensureLibrary(dir, { handover: true });
    await delay(100);
  }
}
export const savedRecord = (dir, id) => (RECORDING_ID.test(String(id)) ? readRecord(savedTaskFile(libraryRoot(dir), id)) : undefined);
export const packageWritten = (dir, id) => fs.existsSync(path.join(inboxFolder(libraryRoot(dir), id), 'manifest.json'));
// A refusal stays beside the package until the keeper has read it. Trying again starts from a clean folder.
export const clearPackage = (dir, id) => fs.rmSync(inboxFolder(libraryRoot(dir), id), { recursive: true, force: true });

function onlyTask(dir, owner, id) {
  if (id !== undefined && id !== null) return checkId(id);
  const folder = sub(libraryRoot(dir), 'tasks');
  const mine = fs.readdirSync(folder).filter(n => n.endsWith('.json') && RECORDING_ID.test(n.slice(0, -5)))
    .map(n => readRecord(path.join(folder, n))).filter(t => t?.owner === owner && t.state === 'saved');
  if (!mine.length) throw fail('not_found', 'No saved recording for this task.', 'Use the session that started it, or set OFFVIEW_TASK_TOKEN.');
  if (mine.length > 1) throw fail('conflict', 'Name the recording: ' + mine.map(t => t.id).sort().slice(-8).join(', ') + '.', 'Pass one of these IDs.');
  return mine[0].id;
}

// One extension command on a saved recording, with the key from its task file. The caller never sees the key.
export function callLibrary({ dir = agentDir(), owner, id }, cmd, args = {}, options) {
  return request(dir, 'call', { id: onlyTask(dir, owner, id), owner, cmd, args }, options);
}
// rows: { ts, role, text, intent, task, trace? }; src: claude, codex or post. -> { added }
export function appendChat({ dir = agentDir(), owner, id }, { rows, src, agent, whole }, options) {
  return request(dir, 'chat', { id: onlyTask(dir, owner, id), owner, rows, src, agent, whole }, options);
}
export function listRecordings({ dir = agentDir(), owner, limit }) {
  return request(dir, 'list', { owner, limit });
}
// export --as file, without a job: one complete file, readable only by this account. -> its path and details.
export async function exportFile({ dir = agentDir(), owner, id, out }, options) {
  id = onlyTask(dir, owner, id);
  const target = path.resolve(out || id + '.offview');
  if (fs.existsSync(target)) throw fail('conflict', 'That file already exists.', 'Choose another --out path.');
  const made = await request(dir, 'exportFile', { id, owner, folder: path.dirname(target), name: path.basename(target) }, options);
  return { ...made, note: 'This file is the complete, unblurred original. Hand it only to the person you are working for.' };
}
// offview studio [ID | FILE]: the library in a window. A file is added first, as untrusted data, then opened.
export function openStudio({ dir = agentDir(), id, file, window = true }) {
  if (id !== undefined && id !== null) checkId(id);
  if (window && noScreen()) {
    throw fail('needs_person', 'Opening Studio needs a screen, and this session has none.',
      `Run it in a desktop session on this computer. Exports need no screen: offview export ${id || 'ID'}`);
  }
  if (file !== undefined && file !== null) {
    file = path.resolve(file);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw fail('not_found', 'No such file: ' + file);
  }
  return request(dir, 'studio', { id, file, window, ...(window && { screen: ownScreen() }) }, { timeoutMs: 300000 });
}
export const libraryState = (dir = agentDir()) => (controllerRunning(libraryRoot(dir)) ? request(dir, 'state', {}) : { open: false, window: false });
// Ends the controller and its browser, and returns once both are gone. A package or a job in hand is taken up again by
// the next controller.
export async function endLibrary(dir = agentDir(), { timeoutMs = 60000 } = {}) {
  const root = libraryRoot(dir), deadline = Date.now() + timeoutMs;
  if (controllerRunning(root)) await request(dir, 'quit', {}, { timeoutMs });
  while (controllerRunning(root)) {
    if (Date.now() >= deadline) throw fail('timeout', 'The Offview library did not close.', 'Close its window, then run the command again.');
    await delay(100);
  }
}
export const closeLibrary = (dir = agentDir()) => (controllerRunning(libraryRoot(dir)) ? request(dir, 'close', {}) : { closed: true });
